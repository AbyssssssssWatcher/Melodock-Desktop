/**
 * @file lx-runtime/main/preload-queue.ts
 * @description
 * 预加载队列（ARCHITECTURE §3.14 + §3.14.4 D-30）：提前把「下一首 / 下下首」解析好，切歌零等待。
 *
 * ## 四个硬指标
 * | 项 | 值 | 理由 |
 * | --- | --- | --- |
 * | 队列长度 | 2（`playMusic.preloadQueueSize`，**主进程读 AppConfig**） | 只覆盖下 1–2 首；再长是浪费配额 |
 * | 并发度 | **1（串行）** | wy 取址走 gdstudio 时 Cloudflare 会 403，并发必然触发 |
 * | 失败 | 只记日志 + 打标记 | 预加载失败 ≠ 播放会失败，真正播放时会重试 |
 * | 取消 | `AbortController` | 避免旧队列的请求**占着 host 串行锁** |
 *
 * ## 让位语义（D-30 / §3.14.4，**最容易写错的一段**）
 * 1. **abort 不算失败**。`cancel("preempted")` 走独立分支：不计熔断、不写 `playFailures`、
 *    不弹 Toast、只记一条 debug。`IPreloadStats` 里 `preempted` 与 `failed` **分开计数** ——
 *    这条不写清楚，后面一定有人把 abort 统计进失败率，然后去查一个不存在的 bug。
 * 2. **让位后要补回来**。被 abort 那首不会被永久排除，下一轮 `setPreloadQueue()` 会自然重新入队。
 * 3. **不做「快完成了就别 abort」的优化**：不许判断进度、不许 `if (progress > 0.8) 等它跑完`。
 *    无条件让位，简单可预测。
 *
 * ## 与解析缓存共用同一份
 * 预加载写的就是 `ResolveCache`，播放时 `resolveMusicUrl` 直接命中 —— 不做第二份缓存。
 */

import type { IResolveRequest } from "./resolve-orchestrator";
import { buildResolveCacheKey, type ResolveCache } from "./resolve-cache";

/** 预加载条目状态 */
type PreloadEntryState = "pending" | "done" | "failed" | "preempted" | "aborted";

/**
 * 取消原因。
 *
 * - 渲染侧只会传 `music-changed` / `queue-changed` / `dispose`；
 * - `preempted` 是**主进程内部态**（用户主动取址抢占），渲染侧不要传。
 */
export type PreloadCancelReason = "music-changed" | "queue-changed" | "dispose" | "preempted";

/** 诊断统计（`preempted` 与 `failed` **必须分开**） */
export interface IPreloadStats {
    /** 队列中待处理数 */
    pending: number;
    /** 成功数（累计） */
    done: number;
    /** **真失败**数（累计）；预加载失败不影响播放 */
    failed: number;
    /** 因队列变化/切歌被取消数（累计） */
    aborted: number;
    /** 被用户取址抢占数（累计）——**不是失败** */
    preempted: number;
}

/** 构造参数 */
export interface IPreloadQueueOptions {
    /**
     * 队列长度。
     * 由**主进程**从 `AppConfig` 的 `playMusic.preloadQueueSize` 读取后注入；
     * 渲染侧只传 `items/currentIndex`（T08 骨架 §6 假设 5）。
     */
    size?: number;
    /** 解析缓存（与 `resolveMusicUrl` 同一实例） */
    cache: ResolveCache;
    /**
     * 真正的解析函数（必须是"会写解析缓存"的那一个，否则预加载白跑）。
     */
    resolve: (request: IResolveRequest) => Promise<{ ok: boolean; url?: string }>;
    /** 取用户当前音质设置 */
    getQuality: () => IMusic.IQualityKey;
    /** 日志 */
    onWarn?: (message: string, extra?: unknown) => void;
    /** debug 日志（抢占只记这一条） */
    onDebug?: (message: string, extra?: unknown) => void;
    /** 单曲完成回调（诊断 UI 用） */
    onSettled?: (info: { key: string; state: PreloadEntryState; url?: string; elapsedMs: number }) => void;
}

/** 队列里的一首 */
interface IPreloadEntry {
    /** 缓存 key（也是去重 key） */
    key: string;
    /** 请求参数 */
    request: IResolveRequest;
    /** 状态 */
    state: PreloadEntryState;
    /** 取消控制器 */
    controller: AbortController;
}

/**
 * 预加载队列。
 *
 * 用法（主进程，被 IPC 驱动）：
 * ```ts
 * queue.setPreloadQueue(trackPlayer.getMusicQueue(), currentIndex);  // 每首歌开始播时调
 * queue.cancelPreload("music-changed");                              // 切歌/队列变更/dispose
 * ```
 */
export class PreloadQueue {
    private readonly size: number;

    private readonly cache: ResolveCache;

    private readonly resolve: IPreloadQueueOptions["resolve"];

    private readonly getQuality: IPreloadQueueOptions["getQuality"];

    private readonly onWarn?: IPreloadQueueOptions["onWarn"];

    private readonly onDebug?: IPreloadQueueOptions["onDebug"];

    private readonly onSettled?: IPreloadQueueOptions["onSettled"];

    /** 待处理队列（长度 ≤ size） */
    private pending: IPreloadEntry[] = [];

    /** 是否正在跑（并发恒为 1） */
    private running = false;

    /** 在途条目的 key（抢占时要知道 abort 谁） */
    private runningKey: string | null = null;

    private stats: IPreloadStats = { pending: 0, done: 0, failed: 0, aborted: 0, preempted: 0 };

    public constructor(options: IPreloadQueueOptions) {
        this.size = Math.max(1, options.size ?? 2);
        this.cache = options.cache;
        this.resolve = options.resolve;
        this.getQuality = options.getQuality;
        this.onWarn = options.onWarn;
        this.onDebug = options.onDebug;
        this.onSettled = options.onSettled;
    }

    /**
     * 整体替换预加载目标（幂等：已在队列/已有缓存的不重复加）。
     *
     * @param items 播放队列
     * @param currentIndex 当前播放下标
     */
    public setPreloadQueue(
        items: Array<{ platform?: string; id?: string; title?: string; artist?: string; duration?: number } | null>,
        currentIndex: number,
    ): void {
        const quality = this.getQuality();
        const targets: Array<{ key: string; request: IResolveRequest }> = [];

        for (let offset = 1; offset <= this.size; offset += 1) {
            const item = items?.[currentIndex + offset];
            if (!item?.platform || !item?.id) {
                continue;
            }
            const key = buildResolveCacheKey(item.platform, item.id, quality);
            targets.push({
                key,
                request: {
                    item,
                    quality,
                    whenQualityMissing: "lower",
                    crossPlatformResolve: true,
                    // R1-2：预加载失败**不计熔断**（文件头承诺）。只带 abort 还不够 ——
                    // 源真挂了时预加载会连续失败，把源打进熔断等于「后台预热把播放源打死」。
                    purpose: "preload",
                    // R2：显式 low，复用 R1 的 host-context，被首播/手动切档的 high 抢占
                    priority: "low",
                },
            });
        }

        const desiredKeys = new Set(targets.map((target) => target.key));

        // 取消不再需要的在途/排队项
        for (const entry of [...this.pending]) {
            if (!desiredKeys.has(entry.key) && entry.state === "pending") {
                entry.controller.abort();
                entry.state = "aborted";
                this.stats.aborted += 1;
            }
        }
        this.pending = this.pending.filter((entry) => entry.state === "pending" && desiredKeys.has(entry.key));

        for (const target of targets) {
            if (this.pending.some((entry) => entry.key === target.key)) {
                continue;
            }
            // 已有缓存则无需预加载（命中即"零成本"）
            if (this.cache.get(target.key)) {
                continue;
            }
            this.pending.push({
                key: target.key,
                request: target.request,
                state: "pending",
                controller: new AbortController(),
            });
        }
        while (this.pending.length > this.size) {
            const dropped = this.pending.pop();
            dropped?.controller.abort();
        }
        this.stats.pending = this.queuedCount();
        void this.drain();
    }

    /**
     * 让位：用户开始取址（或切歌/队列变更）时取消在途与排队的预加载。
     *
     * @param reason 原因（`preempted` 走"不是失败"分支）
     */
    public cancelPreload(reason: PreloadCancelReason): void {
        const isPreempt = reason === "preempted";
        for (const entry of this.pending) {
            entry.controller.abort();
            entry.state = isPreempt ? "preempted" : "aborted";
            if (isPreempt) {
                this.stats.preempted += 1;
            } else {
                this.stats.aborted += 1;
            }
        }
        this.pending = [];
        this.stats.pending = 0;
        if (isPreempt) {
            // 抢占只记 debug：不计熔断、不写 playFailures、不弹 Toast
            this.onDebug?.("预加载让位（用户取址优先）", { reason });
        } else {
            this.onWarn?.("预加载已取消", { reason });
        }
    }

    /**
     * 播放真正开始时调用：把当前曲从队列移除（若在队列）。
     *
     * @param item 当前播放曲
     */
    public consume(item: { platform?: string; id?: string }): void {
        const platform = String(item?.platform ?? "");
        const id = String(item?.id ?? "");
        if (!platform || !id) {
            return;
        }
        const key = buildResolveCacheKey(platform, id, this.getQuality());
        const index = this.pending.findIndex((entry) => entry.key === key);
        if (index >= 0) {
            this.pending.splice(index, 1);
        }
        this.stats.pending = this.queuedCount();
        void this.drain();
    }

    /**
     * 队列长度（诊断）。
     *
     * @returns 长度
     */
    public getSize(): number {
        return this.size;
    }

    /**
     * 在途条目 key（单测断言"抢占 abort 的是哪个"）。
     *
     * @returns key 或 null
     */
    public getRunningKey(): string | null {
        return this.runningKey;
    }

    /**
     * 诊断统计。
     *
     * @returns 统计（`preempted` 与 `failed` 分开）
     */
    public getStats(): IPreloadStats {
        return { ...this.stats, pending: this.queuedCount() };
    }

    /**
     * 排队中（**不含在途**）的条数。
     *
     * 在途条目仍留在 `pending[0]`（用于 `setPreloadQueue` 的去重判断），
     * 但统计上不能算"排队中"，否则 `pending` 会把正在跑的那首也算进去。
     *
     * @returns 排队条数
     */
    private queuedCount(): number {
        return Math.max(0, this.pending.length - (this.runningKey ? 1 : 0));
    }

    /**
     * 串行消费队列（并发恒为 1）。
     */
    private async drain(): Promise<void> {
        if (this.running) {
            return;
        }
        this.running = true;
        try {
            while (this.pending.length > 0) {
                const entry = this.pending[0];
                if (entry.state !== "pending" || entry.controller.signal.aborted) {
                    this.pending.shift();
                    continue;
                }
                const startedAt = Date.now();
                this.runningKey = entry.key;
                try {
                    const result = await this.resolve({ ...entry.request, signal: entry.controller.signal });
                    if (entry.controller.signal.aborted) {
                        // 让位：不是失败
                        entry.state = "preempted";
                        this.stats.preempted += 1;
                    } else if (result?.ok && result.url) {
                        entry.state = "done";
                        this.stats.done += 1;
                    } else {
                        entry.state = "failed";
                        this.stats.failed += 1;
                    }
                    this.onSettled?.({
                        key: entry.key,
                        state: entry.state,
                        url: result?.url,
                        elapsedMs: Date.now() - startedAt,
                    });
                } catch (error) {
                    if (entry.controller.signal.aborted) {
                        // 抢占导致的抛错 → preempted，不记失败
                        entry.state = "preempted";
                        this.stats.preempted += 1;
                        this.onDebug?.("预加载在途被抢占", { key: entry.key });
                    } else {
                        entry.state = "failed";
                        this.stats.failed += 1;
                        // 预加载失败只记日志：不 Toast、不写 playFailures（§3.14）
                        this.onWarn?.("预加载失败（不影响播放）", {
                            key: entry.key,
                            message: error instanceof Error ? error.message : String(error),
                        });
                    }
                } finally {
                    this.runningKey = null;
                    const index = this.pending.indexOf(entry);
                    if (index >= 0) {
                        this.pending.splice(index, 1);
                    }
                    this.stats.pending = this.queuedCount();
                }
            }
        } finally {
            this.running = false;
        }
    }
}

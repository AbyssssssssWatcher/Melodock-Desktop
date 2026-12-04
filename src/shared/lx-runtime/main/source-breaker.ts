/**
 * @file lx-runtime/main/source-breaker.ts
 * @description
 * 音源熔断（ARCHITECTURE §3.8 / §3.15，**从渲染进程下沉到主进程**）。
 *
 * ## 为什么必须在主进程
 * 「遍历源」的循环已经跑在主进程的 `resolveMusicUrl()` 里。如果熔断状态留在渲染进程，
 * 每次取址都要把"当前禁用列表"传下来、把"又失败了一次"传上去 —— 多一层状态同步，
 * 且并发取址时两边计数会打架。D-28 已裁定：**熔断跟"谁在遍历源"放在一起**。
 *
 * ## 规则
 * - 失败源：**60s 内 3 次**失败 → 熔断 60s；
 * - **按错误码分桶**（诊断用）：`4601` 一桶、`4602` 一桶、其它（`*`）一桶。
 *   `4601`（这一档给不出来）与 `4602`（后端临时故障）是不同故障模式，
 *   分开计数才能看出"这源最近是哪种病"。
 * - **合并判定**：任一桶熔断 → **该源整体跳过**（不按桶放行）。
 *   理由：同一源对同一平台只要有一种失败模式反复出现，就说明它在该平台整体不行；
 *   按桶放行会拿另一个桶继续打同一个后端，白打请求。
 * - **一次成功清空该源所有桶**（`recordSuccess`）—— 熔断只拦"连续失败"。
 * - **跨平台匹配失败、预加载让位不计熔断**（§3.12.2 / §3.14 / D-30）——
 *   前者是"没这首歌"，后者是"没请求"，都不是"源坏了"。
 */

/** 熔断参数 */
export const BREAKER_FAILURE_THRESHOLD = 3;

/** 熔断窗口 / 冷却时长（60s） */
export const BREAKER_WINDOW_MS = 60_000;

/** 单桶状态 */
interface IBucketState {
    /** 窗口内的失败时间戳 */
    failures: number[];
    /** 熔断到期时间（0 = 未熔断） */
    openUntil: number;
}

/** 一次计数结果 */
export interface IBreakerRecordResult {
    /** 该桶当前是否已熔断 */
    opened: boolean;
    /** 当前桶窗口内失败次数 */
    count: number;
    /** 熔断到期时间戳（未熔断为 0） */
    openUntil: number;
}

/**
 * 音源熔断器。
 *
 * key = `${sourceId}#${bucket}`，`bucket` 默认 `"*"`（未分类失败），
 * 有错误码时用错误码（如 `"4601"`）。
 */
export class SourceBreaker {
    private readonly buckets = new Map<string, IBucketState>();

    private readonly threshold: number;

    private readonly windowMs: number;

    private readonly now: () => number;

    /**
     * @param options 参数
     */
    public constructor(options: { threshold?: number; windowMs?: number; now?: () => number } = {}) {
        this.threshold = options.threshold ?? BREAKER_FAILURE_THRESHOLD;
        this.windowMs = options.windowMs ?? BREAKER_WINDOW_MS;
        this.now = options.now ?? (() => Date.now());
    }

    /**
     * 记一次失败。
     *
     * @param sourceId 源 id
     * @param bucket 失败分桶（建议传错误码，如 "4601"；不传为 "*"）
     * @returns 计数结果
     */
    public recordFailure(sourceId: string, bucket = "*"): IBreakerRecordResult {
        const key = `${sourceId}#${bucket}`;
        const now = this.now();
        const state = this.buckets.get(key) ?? { failures: [], openUntil: 0 };
        // 清掉窗口外的旧失败
        state.failures = state.failures.filter((timestamp) => now - timestamp < this.windowMs);
        state.failures.push(now);

        const opened = state.failures.length >= this.threshold;
        if (opened) {
            state.openUntil = now + this.windowMs;
            // 归零，下一轮重新计（避免冷却结束后立刻又被旧记录熔断）
            state.failures = [];
        }
        this.buckets.set(key, state);
        return { opened, count: opened ? this.threshold : state.failures.length, openUntil: state.openUntil };
    }

    /**
     * 记一次成功（清空该源所有桶）。
     *
     * @param sourceId 源 id
     */
    public recordSuccess(sourceId: string): void {
        for (const key of [...this.buckets.keys()]) {
            if (key.startsWith(`${sourceId}#`)) {
                this.buckets.delete(key);
            }
        }
    }

    /**
     * 判断某源当前是否可尝试。
     *
     * 只要**任一桶**在熔断期内，就整体跳过 —— 源已经明显不健康，不必再试其它桶。
     *
     * @param sourceId 源 id
     * @returns 是否可尝试
     */
    public isAvailable(sourceId: string): boolean {
        const now = this.now();
        for (const [key, state] of this.buckets.entries()) {
            if (!key.startsWith(`${sourceId}#`)) {
                continue;
            }
            if (state.openUntil > 0 && now < state.openUntil) {
                return false;
            }
            if (state.openUntil > 0 && now >= state.openUntil) {
                // 冷却结束，清掉这个桶
                this.buckets.delete(key);
            }
        }
        return true;
    }

    /**
     * 取某源的熔断剩余时间（诊断用）。
     *
     * @param sourceId 源 id
     * @returns 剩余毫秒（未熔断为 0）
     */
    public remainingMs(sourceId: string): number {
        const now = this.now();
        let remaining = 0;
        for (const [key, state] of this.buckets.entries()) {
            if (!key.startsWith(`${sourceId}#`)) {
                continue;
            }
            if (state.openUntil > now) {
                remaining = Math.max(remaining, state.openUntil - now);
            }
        }
        return remaining;
    }

    /**
     * 导出全部桶（音源管理页展示"某源近期成功率"用）。
     *
     * @returns 平坦化的桶列表
     */
    public snapshot(): Array<{ sourceId: string; bucket: string; count: number; openUntil: number }> {
        const now = this.now();
        return [...this.buckets.entries()].map(([key, state]) => {
            const [sourceId, bucket] = key.split("#");
            return {
                sourceId,
                bucket: bucket ?? "*",
                count: state.failures.filter((timestamp) => now - timestamp < this.windowMs).length,
                openUntil: state.openUntil > now ? state.openUntil : 0,
            };
        });
    }

    /** 清空全部状态（测试 / "恢复全部音源"） */
    public reset(): void {
        this.buckets.clear();
    }
}

/** 全局熔断器单例（主进程共享） */
const globalBreaker = new SourceBreaker();

/**
 * 取全局熔断器。
 *
 * @returns 熔断器
 */
export function getSourceBreaker(): SourceBreaker {
    return globalBreaker;
}

/**
 * 重置全局熔断器（"恢复全部音源" / 单测）。
 */
export function resetSourceBreaker(): void {
    globalBreaker.reset();
}

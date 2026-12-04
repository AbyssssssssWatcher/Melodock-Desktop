/**
 * @file renderer/core/media-source/social-search.ts
 * @description
 * 「跨平台搜同一首歌」的**带节流实现**（真实 `PlatformAdapter` 版）。
 *
 * ## 为什么单独一个文件
 *
 * 两处要用它：
 * 1. 社交数字（收藏 / 评论）—— `useSongSocial` 的 `deps.search`；
 * 2. 歌词跨平台兜底 —— `track-player` 需要「汽水歌映射到网易云」再取歌词。
 *
 * 节流状态必须是**进程级单例**：两处各建一份队列，等于没节流。
 *
 * ## 为什么必须节流
 *
 * 取址链路（`lx-runtime` 的跨平台兜底）本身也要**搜索网易云**。社交数字 / 歌词
 * 都是附加请求：用户快速切歌时一首接一首地搜，很容易把网易云搜索配额打满
 * （实测 `code:405 操作过于频繁`）—— 一旦限流，取址也跟着挂，
 * 用户看到的就是「所有源都无法播放」+「找不到歌词」。
 *
 * 所以这里的策略是：
 * - **按平台最小间隔**：同一个平台两次真实搜索之间至少隔 1.5s（避免 405）；
 * - **限流冷却**：撞到「频繁」后该平台 60s 内不再发请求（抛错，不缓存）；
 * - **过期放弃**：排队超过 8s 的请求说明用户早就切走了，不再浪费配额。
 *
 * ## R7：两条独立队列 + 优先级
 *
 * 以前歌词与社交数字共用**一条全局串行队列**：播放条/播放页每切一首就发几轮
 * 「收藏数 / 评论数」跨平台搜索，把队列占满，**当前曲的歌词搜索排在它们后面**，
 * 于是「切歌后要等好几秒才出词」「切走再切回才有词」。
 *
 * 现在拆成两条**互不串行**的队列：
 * - `lyric`：歌词跨平台搜索（`searchSongIdOnPlatform`）；
 * - `social`：社交数字跨平台搜索（`useSongSocial` 直接用的 `searchSongsThrottled`）。
 *
 * 两条队列各自串行、互不阻塞；**每条通道各自维护「同平台最小间隔」**（同一通道内
 * 同一平台最多 1.5s 一次真实请求）。平台**限流冷却**仍是跨通道共享的 —— 某个平台
 * 被 405 限流时，歌词与社交两条通道都应暂停问它，这是平台级事实，不是某条通道的。
 *
 * 为什么最小间隔不跨通道共享：两条通道若共用同一时间戳，会同时从它推算 wait、
 * 同一刻一起放行 → 同平台双发 → 反而更容易触发 405。各自隔离后各自节流，稳定。
 *
 * 歌词队列内部再分两档优先级：
 * - `current`：**当前正在播的歌**（`isCurrentLyricSong` 命中），插到预加载前面，
 *   并在入队时**抢占/取消**尚未开始的预加载歌词任务；
 * - `preload`：预加载歌词（下一首/下下首），可被当前曲抢占。
 *
 * 判断「是不是当前曲」不靠调用方传参（track-player 的调用点不能改），而是读
 * `lyric-source.ts` 里的「当前歌词歌曲」登记表 —— 由 `preloader.ts` 在
 * `MusicChanged` 时写入。**登记表为空时一律按 `current`（高优先）处理**，
 * 保证任何降级路径都不会把当前曲误判成预加载。
 *
 * ## 失败负缓存（R7）
 *
 * 某首歌在某个平台「搜失败 / 搜到 0 条」后，60s 内不再为同一 `平台+关键词`
 * 重新排队 —— 以前失败不缓存，切歌来回会反复超时、反复打平台配额。
 * 命中负缓存时直接返回空候选（`[]`），不抛错、不排队、不发请求。
 *
 * 失败一律**抛错**而不是返回空数组（首次）：缓存层对「成功但没匹配到」会缓存
 * 10 分钟，而限流 / 超时只是这次没问到 —— 抛错才能让下次重试；负缓存负责
 * 「别在 60s 内反复重试同一件注定失败的事」。
 */
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSong, SheetPlatform } from "@shared/platform-adapter/main/types";
import { buildSearchKeyword, pickSongMatch, type ISongSocialInput } from "./song-social";
import { isCurrentLyricSong } from "@/renderer/core/track-player/lyric-source";
import { logRunEvent } from "@/renderer/core/diagnostics/run-log";

/** 同一平台两次真实搜索的最小间隔（毫秒） */
export const SEARCH_MIN_INTERVAL_MS = 1500;
/** 平台限流后的冷却时长（毫秒） */
export const SEARCH_COOLDOWN_MS = 60_000;
/** 排队超过这么久说明用户已经切走了（毫秒） */
export const SEARCH_STALE_MS = 8_000;
/** 失败 / 空结果的负缓存时长（毫秒） */
export const SEARCH_NEGATIVE_CACHE_MS = 60_000;

/** 搜索队列通道：歌词 / 社交数字（彼此不串行） */
export type SearchLane = "lyric" | "social";

/** 歌词队列内的优先级：当前曲 / 预加载 */
export type SearchPriority = "current" | "preload";

/** 一次搜索请求的可选参数 */
export interface ISearchRequestOptions {
    /** 通道，默认 `social`（`useSongSocial` 直接调 `searchSongsThrottled` 时走这条） */
    lane?: SearchLane;
    /** 优先级，默认 `current`（仅 `lyric` 通道有意义） */
    priority?: SearchPriority;
}

/** 调度器依赖（注入以便单测，不打真实网络） */
export interface ISearchSchedulerDeps {
    /** 真正发一次平台搜索（只搜第 1 页） */
    performSearch: (platform: SheetPlatform, keyword: string) => Promise<IRemoteSong[]>;
    /** 当前时间（默认 `Date.now`，单测注入可控时钟） */
    now?: () => number;
    /** 同一平台最小搜索间隔 */
    minIntervalMs?: number;
    /** 平台限流冷却时长 */
    cooldownMs?: number;
    /** 排队过期时长 */
    staleMs?: number;
    /** 失败 / 空结果负缓存时长 */
    negativeCacheMs?: number;
    /** 运行日志（默认 `logRunEvent`；单测可传空实现） */
    onEvent?: (event: ISearchRunEvent) => void;
}

/** 调度器内部上报的事件（与 `logRunEvent` 的参数同形） */
export interface ISearchRunEvent {
    status: "ok" | "fail";
    /** 标题（如「跨平台搜索 · wy」） */
    title: string;
    /** 细节 */
    detail?: string;
    /** 耗时 */
    durationMs?: number;
}

/** 排队中的任务 */
interface IPendingTask {
    platform: SheetPlatform;
    keyword: string;
    lane: SearchLane;
    priority: SearchPriority;
    enqueuedAt: number;
    resolve: (value: IRemoteSong[]) => void;
    reject: (error: unknown) => void;
    cancelled: boolean;
}

/**
 * 是否是「平台限流」错误。
 *
 * IPC 抛回来的错误只剩 message（原型 / code 都丢了），所以按文案判断。
 * **不**匹配 `WJ-2002`：那个码也用于「接口返回其他异常」，按它冷却会误伤。
 *
 * @param error 任意错误
 * @returns 是否属于限流
 */
export function isRateLimitedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /频繁|rateLimited|too many requests/i.test(message);
}

/**
 * 按平台 + 关键词拼负缓存 key。
 *
 * @param platform 平台
 * @param keyword 关键词
 * @returns key
 */
function negativeKey(platform: SheetPlatform, keyword: string): string {
    return `${platform}::${keyword}`;
}

/**
 * 跨平台搜索调度器（可注入、可单测）。
 *
 * 两条通道各有一条串行队列；平台限流的最小间隔在两条通道之间**共享**。
 */
export class SearchScheduler {
    private readonly performSearch: (platform: SheetPlatform, keyword: string) => Promise<IRemoteSong[]>;

    private readonly now: () => number;

    private readonly minIntervalMs: number;

    private readonly cooldownMs: number;

    private readonly staleMs: number;

    private readonly negativeCacheMs: number;

    private readonly onEvent: (event: ISearchRunEvent) => void;

    /** 每条通道的待执行队列 */
    private readonly queues: Record<SearchLane, IPendingTask[]> = { lyric: [], social: [] };

    /** 每条通道是否正在跑（保证单通道串行） */
    private readonly running: Record<SearchLane, boolean> = { lyric: false, social: false };

    /**
     * 每条通道、每个平台的「上一次真实搜索时间」。
     *
     * 键是 `${lane}:${platform}`：**按通道隔离**，这样歌词通道与社交通道的
     * 最小间隔互不影响（否则两条通道同时从共享时间戳推算 wait，会在同一刻
     * 一起放行 → 同平台双发 → 打爆配额）。
     */
    private readonly lastSearchAt = new Map<string, number>();

    /** 每个平台的限流冷却截止时间 */
    private readonly cooldownUntilByPlatform = new Map<string, number>();

    /** 负缓存：key → 失效时间戳 */
    private readonly negativeCache = new Map<string, number>();

    public constructor(deps: ISearchSchedulerDeps) {
        this.performSearch = deps.performSearch;
        this.now = deps.now ?? (() => Date.now());
        this.minIntervalMs = deps.minIntervalMs ?? SEARCH_MIN_INTERVAL_MS;
        this.cooldownMs = deps.cooldownMs ?? SEARCH_COOLDOWN_MS;
        this.staleMs = deps.staleMs ?? SEARCH_STALE_MS;
        this.negativeCacheMs = deps.negativeCacheMs ?? SEARCH_NEGATIVE_CACHE_MS;
        this.onEvent =
            deps.onEvent ??
            ((event) => {
                logRunEvent({ category: "social", ...event });
            });
    }

    /**
     * 某平台还剩多少冷却时间。
     *
     * @param platform 平台 key
     * @returns 剩余毫秒（0 = 没在冷却）
     */
    private cooldownRemainingMs(platform: string): number {
        return Math.max(0, (this.cooldownUntilByPlatform.get(platform) ?? 0) - this.now());
    }

    /**
     * 入队一次搜索。
     *
     * @param platform 目标平台
     * @param keyword 关键词
     * @param options 通道 / 优先级
     * @returns 候选歌曲；失败 / 冷却 / 过期时 reject；命中负缓存时 resolve 空数组
     */
    public enqueue(
        platform: SheetPlatform,
        keyword: string,
        options: ISearchRequestOptions = {},
    ): Promise<IRemoteSong[]> {
        const lane: SearchLane = options.lane ?? "social";
        const priority: SearchPriority = options.priority ?? "current";

        // ① 负缓存：60s 内同一平台同一关键词搜过并失败 / 空 → 直接空，不排队
        //    **只对歌词通道生效**：社交数字的历史语义是「失败不缓存、下次重试」，
        //    不要因为歌词的负缓存顺带把互动数据也锁 60s。
        const negKey = negativeKey(platform, keyword);
        if (lane === "lyric") {
            const negUntil = this.negativeCache.get(negKey);
            if (negUntil != null) {
                if (this.now() < negUntil) {
                    this.onEvent({
                        status: "fail",
                        title: `跨平台搜索跳过（60s 负缓存中）· ${platform}`,
                        detail: `关键词=${keyword}；剩余 ${Math.ceil((negUntil - this.now()) / 1000)}s`,
                    });
                    return Promise.resolve([]);
                }
                this.negativeCache.delete(negKey);
            }
        }

        // ② 该平台限流冷却中 → 直接 reject（与旧行为一致）
        const remainingCooldown = this.cooldownRemainingMs(platform);
        if (remainingCooldown > 0) {
            this.onEvent({
                status: "fail",
                title: `跨平台搜索跳过（该平台限流冷却中）· ${platform}`,
                detail: `关键词=${keyword}；剩余冷却 ${Math.ceil(remainingCooldown / 1000)}s`,
            });
            return Promise.reject(new Error(`${platform} 搜索冷却中（平台限流）`));
        }

        return new Promise<IRemoteSong[]>((resolve, reject) => {
            const task: IPendingTask = {
                platform,
                keyword,
                lane,
                priority,
                enqueuedAt: this.now(),
                resolve,
                reject,
                cancelled: false,
            };
            this.insertTask(lane, task);
            // 当前曲歌词入队 → 抢占（取消）本通道里还没开始的预加载歌词
            if (lane === "lyric" && priority === "current") {
                this.cancelPendingPreloads(lane);
            }
            this.kick(lane);
        });
    }

    /**
     * 把任务按优先级插入队列：`current` 插到第一个 `preload` 之前，`preload` 追加到末尾。
     *
     * @param lane 通道
     * @param task 任务
     */
    private insertTask(lane: SearchLane, task: IPendingTask): void {
        const queue = this.queues[lane];
        if (task.priority === "preload") {
            queue.push(task);
            return;
        }
        const firstPreload = queue.findIndex((item) => item.priority === "preload");
        if (firstPreload < 0) {
            queue.push(task);
        } else {
            queue.splice(firstPreload, 0, task);
        }
    }

    /**
     * 取消本通道里所有**尚未开始**的预加载任务（当前曲抢占）。
     *
     * @param lane 通道
     */
    private cancelPendingPreloads(lane: SearchLane): void {
        const queue = this.queues[lane];
        let cancelled = 0;
        for (let index = queue.length - 1; index >= 0; index -= 1) {
            const task = queue[index];
            if (task.priority === "preload" && !task.cancelled) {
                task.cancelled = true;
                queue.splice(index, 1);
                task.reject(new Error("预加载歌词已被当前曲抢占"));
                cancelled += 1;
            }
        }
        if (cancelled > 0) {
            this.onEvent({
                status: "fail",
                title: `预加载歌词被当前曲抢占（取消 ${cancelled} 个排队任务）`,
            });
        }
    }

    /**
     * 驱动某条通道：没有在跑就取下一个任务执行。
     *
     * @param lane 通道
     */
    private kick(lane: SearchLane): void {
        if (this.running[lane]) {
            return;
        }
        const queue = this.queues[lane];
        const task = queue.shift();
        if (!task) {
            return;
        }
        this.running[lane] = true;
        void this.runTask(task).finally(() => {
            this.running[lane] = false;
            this.kick(lane);
        });
    }

    /**
     * 执行单个任务（含过期 / 冷却 / 最小间隔 / 负缓存写入）。
     *
     * @param task 任务
     */
    private async runTask(task: IPendingTask): Promise<void> {
        try {
            // 排队太久：用户已经切走了，这条请求没有价值
            if (this.now() - task.enqueuedAt > this.staleMs) {
                throw new Error("社交搜索已过期");
            }
            // 排队期间该平台也可能已经进入冷却
            if (this.cooldownRemainingMs(task.platform) > 0) {
                throw new Error(`${task.platform} 搜索冷却中（平台限流）`);
            }

            const rateKey = `${task.lane}:${task.platform}`;
            const lastAt = this.lastSearchAt.get(rateKey) ?? 0;
            const wait = lastAt + this.minIntervalMs - this.now();
            if (wait > 0) {
                await new Promise((resolve) => setTimeout(resolve, wait));
            }
            // 等最小间隔期间可能又进了冷却
            if (this.cooldownRemainingMs(task.platform) > 0) {
                throw new Error(`${task.platform} 搜索冷却中（平台限流）`);
            }
            this.lastSearchAt.set(rateKey, this.now());

            const startedAt = this.now();
            let candidates: IRemoteSong[];
            try {
                candidates = await this.performSearch(task.platform, task.keyword);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const rateLimited = isRateLimitedError(error);
                if (rateLimited) {
                    // 只冷却**这个平台**：wy 被限流不代表 tx / kw 也不可用
                    this.cooldownUntilByPlatform.set(task.platform, this.now() + this.cooldownMs);
                } else if (task.lane === "lyric") {
                    // 非限流失败（网络 / 接口异常）：歌词负缓存 60s，别反复超时
                    this.negativeCache.set(negativeKey(task.platform, task.keyword), this.now() + this.negativeCacheMs);
                }
                this.onEvent({
                    status: "fail",
                    title: `跨平台搜索失败 · ${task.platform}`,
                    detail: `关键词=${task.keyword}；${message}${
                        rateLimited
                            ? `（该平台进入 ${Math.round(this.cooldownMs / 1000)}s 冷却）`
                            : task.lane === "lyric"
                                ? "（进入负缓存）"
                                : ""
                    }`,
                    durationMs: this.now() - startedAt,
                });
                throw error;
            }

            // 搜成功但 0 条：也是「这个平台没有」，同样负缓存（仅歌词通道），避免反复搜
            if (task.lane === "lyric" && (!candidates || candidates.length === 0)) {
                this.negativeCache.set(negativeKey(task.platform, task.keyword), this.now() + this.negativeCacheMs);
            }

            this.onEvent({
                status: "ok",
                title: `跨平台搜索 · ${task.platform}`,
                detail: `关键词=${task.keyword}，候选 ${candidates?.length ?? 0} 条`,
                durationMs: this.now() - startedAt,
            });
            task.resolve(candidates ?? []);
        } catch (error) {
            task.reject(error);
        }
    }
}

/**
 * 生产环境的单例调度器：真正走 `PlatformAdapter.searchPlatform`。
 *
 * `performSearch` 里才读 `PlatformAdapter`，所以模块顶层 import 不会碰 `window`，
 * 可以在 `node:test` 里安全 import 本文件（只测注入版调度器）。
 */
const defaultScheduler = new SearchScheduler({
    performSearch: async (platform, keyword) => {
        const pages = await PlatformAdapter.searchPlatform(platform, keyword, 1);
        return pages[0]?.songs ?? [];
    },
});

/**
 * 节流后的单平台搜索（**生产入口**）。
 *
 * 默认走 `social` 通道（`useSongSocial` 直接把本函数当 `deps.search` 用）。
 * 歌词链路请用 `searchSongIdOnPlatform`，它走 `lyric` 通道并带当前曲优先级。
 *
 * @param platform 目标平台
 * @param keyword 关键词
 * @param options 通道 / 优先级（默认 `social` / `current`）
 * @returns 候选歌曲（可能为空）
 * @throws 冷却中 / 过期 / 平台限流 / 网络失败
 */
export function searchSongsThrottled(
    platform: SheetPlatform,
    keyword: string,
    options?: ISearchRequestOptions,
): Promise<IRemoteSong[]> {
    return defaultScheduler.enqueue(platform, keyword, options);
}

/**
 * 在目标平台搜同一首歌，返回匹配到的歌曲 id。
 *
 * 与社交数字共用同一套匹配判据（歌名归一化全等 + 歌手命中 + 时长接近），
 * 避免「数字来自 A 版、歌词来自 B 版」。
 *
 * **R7**：走 `lyric` 通道；如果这首歌正是当前播放的歌 → `current`（高优先，
 * 抢占预加载），否则（预加载下一首）→ `preload`（可被抢占）。
 *
 * @param input 源歌曲（歌名 / 歌手 / 时长 + 平台 / id）
 * @param platform 目标平台
 * @returns 匹配到的 id；搜不到 / 限流 / 网络失败 → `undefined`（不抛错）
 */
export async function searchSongIdOnPlatform(
    input: ISongSocialInput,
    platform: SheetPlatform,
): Promise<string | undefined> {
    const keyword = buildSearchKeyword(input);
    if (!keyword) {
        return undefined;
    }
    const priority: SearchPriority = isCurrentLyricSong(input.platform, input.id) ? "current" : "preload";
    try {
        const candidates = await searchSongsThrottled(platform, keyword, { lane: "lyric", priority });
        const matched = pickSongMatch(input, candidates);
        return matched ? String(matched.id) : undefined;
    } catch {
        // 歌词是锦上添花：冷却 / 限流 / 网络失败 / 被抢占都当作「这次没找到」
        return undefined;
    }
}

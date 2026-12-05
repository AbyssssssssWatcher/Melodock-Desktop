/**
 * @file renderer/core/home-feed/index.ts
 * @description
 * 首页 feed 的**加载入口**：平台选择 → 并发请求 → 合并去重（纯函数）→ 跨平台兜底 → 内存缓存。
 *
 * ## 数据从哪来
 * 全部走 `PlatformAdapter.getFeed(platform, kind, limit)`（`@shared/platform-adapter/renderer`）。
 * 它的约定是「**空数组 = 该平台不支持这一类或本次失败，不 reject**」，所以这里
 * 用 `Promise.allSettled` 只是防 bridge 缺失之类的意外，正常失败都以空数组形式出现。
 *
 * 实测可得性：
 * - `wy`：daily 31 / hot 100 / new 100
 * - `tx`：daily 空 / hot 100 / new 100
 * - `kg`：hot 100，new / daily 空
 *
 * ## 为什么要有缓存
 * 首页三张卡 + 点击进入 feed 页会反复请求同一批数据；来回切页签就重复打三次网络请求，
 * 既慢又容易触发平台风控。所以做一个 10 分钟内存缓存。
 *
 * **缓存键不含 size**：不同调用方（首页卡片 / feed 页）要的条数可能不同，
 * 如果按 size 分桶就是多个 key、多次请求（每个平台各打一遍 hot）。
 * 现在统一按固定上限 `FEED_FETCH_MAX` 取一份完整结果入缓存，
 * `loadFeed(kind, size)` 命中后**截断到 size 返回**，所有调用方共用同一次请求。
 *
 * 首页「换一批」调用 `clearFeedCache()` 强制失效。
 */

import PlatformAdapter from "@shared/platform-adapter/renderer";
import {
    FEED_FALLBACK_PLATFORM,
    getPreferredFeedPlatforms,
    isFeedPlatform,
    type FeedPlatform,
} from "./platforms";
import {
    FEED_SIZE,
    mergeFeedResults,
    normalizeFeedSize,
    shouldFallback,
    sliceFeedResult,
    type FeedKind,
    type IFeedBatch,
    type IFeedResult,
} from "./merge";

/** 缓存有效期：10 分钟（同一批推荐短时间内不会变，「换一批」会手动清） */
const FEED_CACHE_TTL = 10 * 60 * 1000;

/** 单平台请求上限（`getFeed` 内部也会钳制到 100） */
const MAX_PLATFORM_LIMIT = 100;

/**
 * 缓存与请求的**固定上限**。
 *
 * 因为缓存键不再含 size，缓存里存的必须是「能满足最大调用方」的那一份：
 * 所以一律按平台上限 100 取、按 100 存，调用方各自截断。
 */
export const FEED_FETCH_MAX = MAX_PLATFORM_LIMIT;

interface IFeedCacheEntry {
    /** 写入时间戳（ms） */
    at: number;
    /** 缓存结果（按 `FEED_FETCH_MAX` 条计算） */
    result: IFeedResult;
}

/** 进程内缓存：key = `${kind}:${platforms.join(",")}`（**不含 size**） */
const feedCache = new Map<string, IFeedCacheEntry>();

/**
 * 正在飞的请求：同一个缓存键**共用一个 Promise**。
 *
 * 光有缓存不够 —— 首屏 `home-view` 与其它页面可能在同一时刻用**同一个缓存键**
 * 发起请求，两边都会在缓存写入前错过命中，于是各打一遍。这里按缓存键合并请求。
 */
const inflight = new Map<string, Promise<IFeedResult>>();

/**
 * 清空 feed 缓存（首页「换一批」、导入新歌单后调用）。
 *
 * 注意：只清已完成的缓存，不影响正在飞的请求（它们完成后会自行写回）。
 */
export function clearFeedCache(): void {
    feedCache.clear();
}

/**
 * 当前缓存了多少个 key（调试 / 单测观察用）。
 */
export function getFeedCacheSize(): number {
    return feedCache.size;
}

/**
 * 构造缓存 key。
 *
 * `allowFallback === false` 必须进 key：同一批平台「允许兜底」与「禁止兜底」
 * 算出来的是两份不同结果，共用一个 key 会让「关掉兜底」读到旧缓存。
 *
 * @param kind 栏目
 * @param platforms 平台集合
 * @param allowFallback 是否允许跨平台兜底
 */
function buildCacheKey(
    kind: FeedKind,
    platforms: readonly FeedPlatform[],
    allowFallback: boolean,
): string {
    return `${kind}:${platforms.join(",")}${allowFallback ? "" : ":nofb"}`;
}

/**
 * 一次 feed 加载所需的运行时依赖。
 *
 * 抽出来是为了让单测能注入计数桩，验证「30 与 100 共用同一次请求」——
 * 否则单测一调 `loadFeed` 就会拉起 `PlatformAdapter`（window）与 Dexie（store）。
 */
export interface IFeedLoaderDeps {
    /** 平台列表提供者 */
    getPlatforms: () => FeedPlatform[];
    /** 单平台取歌函数（失败应 reject，由调用方降级成空批次） */
    fetchFeed: (
        platform: FeedPlatform,
        kind: FeedKind,
        limit: number,
    ) => Promise<IMusic.IMusicItem[]>;
    /** 当前时间戳（便于测 TTL） */
    now?: () => number;
}

/** 生产环境的依赖实现 */
const defaultDeps: IFeedLoaderDeps = {
    getPlatforms: getPreferredFeedPlatforms,
    fetchFeed: async (platform, kind, limit) =>
        (await PlatformAdapter.getFeed(platform, kind, limit)) as IMusic.IMusicItem[],
};

/**
 * 并发取各平台的 feed。
 *
 * 任何一家失败都退化成空批次 —— 首页是「三张卡各自独立」的界面，
 * 一家人挂了不能让另外两张也空掉。
 *
 * @param deps 运行时依赖
 * @param platforms 要请求的平台（顺序即结果顺序）
 * @param kind 栏目
 * @param limit 每个平台的条数上限
 * @returns 与 `platforms` 一一对应的批次数组
 */
async function fetchFeedBatches(
    deps: IFeedLoaderDeps,
    platforms: readonly FeedPlatform[],
    kind: FeedKind,
    limit: number,
): Promise<IFeedBatch[]> {
    const settled = await Promise.allSettled(
        platforms.map((platform) => deps.fetchFeed(platform, kind, limit)),
    );

    return platforms.map((platform, index) => {
        const item = settled[index];
        if (!item || item.status !== "fulfilled") {
            console.warn(
                `[home-feed] ${platform}/${kind} 请求失败`,
                item?.status === "rejected" ? item.reason : "无返回",
            );
            return { platform, songs: [] };
        }
        if (!Array.isArray(item.value)) {
            return { platform, songs: [] };
        }
        return { platform, songs: item.value };
    });
}

/**
 * 真正发请求并算出一份完整结果（`FEED_FETCH_MAX` 条），成功时写入缓存。
 *
 * **永不 reject**：失败返回空结果（且不写缓存，下次还能重试）。
 * 这一点是「请求合并」能安全用 `.finally()` 清理的前提。
 *
 * @param deps 运行时依赖
 * @param kind 栏目
 * @param platforms 平台集合
 * @param cacheKey 缓存键
 */
async function fetchFullFeed(
    deps: IFeedLoaderDeps,
    kind: FeedKind,
    platforms: readonly FeedPlatform[],
    cacheKey: string,
    allowFallback: boolean,
): Promise<IFeedResult> {
    try {
        const now = deps.now ?? Date.now;
        const batches = await fetchFeedBatches(deps, platforms, kind, FEED_FETCH_MAX);
        const primary = mergeFeedResults(kind, batches, FEED_FETCH_MAX);

        let full = primary;
        if (allowFallback && shouldFallback(platforms, primary.songs, FEED_FETCH_MAX)) {
            const fallbackBatch = (
                await fetchFeedBatches(deps, [FEED_FALLBACK_PLATFORM], kind, FEED_FETCH_MAX)
            )[0];
            // 兜底是否成功都要标记：`fallback` 的语义是「这次走了跨平台兜底」
            full = mergeFeedResults(
                kind,
                [...batches, fallbackBatch],
                FEED_FETCH_MAX,
                [FEED_FALLBACK_PLATFORM],
            );
        }

        feedCache.set(cacheKey, { at: now(), result: full });
        return full;
    } catch (error) {
        console.error(`[home-feed] 加载 ${kind} 失败`, error);
        return { kind, songs: [], platforms: [], fallback: false };
    }
}

/**
 * `loadFeed` / `loadFeedWith` 的可选参数。
 *
 * 两个字段都是给「订阅 feed 每分钟同步」用的：
 * - `platforms`：订阅源自己声明了要哪几家（`melodock://feed/daily/wy,tx/30`），
 *   不能用首页那套「按已导入歌单推断」的规则，否则订阅内容会随首页配置漂移；
 * - `bypassCache`：**跳过缓存读取**（但仍写回缓存）。`loadFeed` 有 10 分钟内存缓存，
 *   不绕过的话「每分钟同步」实际十分钟才换一次内容。
 */
export interface IFeedLoadOptions {
    /** 覆盖 `deps.getPlatforms()`（过滤掉非法平台；为空则沿用默认） */
    platforms?: FeedPlatform[];
    /** 跳过缓存读取（依然会把新结果写回缓存） */
    bypassCache?: boolean;
    /**
     * 是否允许「结果不足时补一次 `wy`」的跨平台兜底（默认 `true`，保持历史行为）。
     *
     * feed 页的「来源」窗口必须传 `false`：用户在窗口里取消勾选了网易云，
     * 兜底又把网易云补回来，等于「未勾选的平台也在发请求」。
     */
    allowFallback?: boolean;
}

/**
 * 归一调用方传入的平台列表：只保留有 feed 能力的平台并去重。
 *
 * @param platforms 原始平台列表
 * @returns 合法平台列表；一项都不合法时返回 `undefined`（调用方回落到默认规则）
 */
function normalizePlatforms(platforms?: readonly FeedPlatform[]): FeedPlatform[] | undefined {
    if (!platforms || !platforms.length) {
        return undefined;
    }
    const result: FeedPlatform[] = [];
    for (const platform of platforms) {
        if (isFeedPlatform(platform) && !result.includes(platform)) {
            result.push(platform);
        }
    }
    return result.length ? result : undefined;
}

/**
 * 加载某一类首页 feed（依赖可注入，单测用）。
 *
 * 流程：
 * 1. `options.platforms` 或 `deps.getPlatforms()` 决定用哪几家；
 * 2. 命中缓存 → 直接按 `size` 截断返回（`options.bypassCache` 为 true 时跳过这一步）；
 * 3. 否则取「正在飞的同一个请求」，没有则发起：每家并发取 `FEED_FETCH_MAX` 条，
 *    失败当空 → 轮转交织 → 去重 → 截断到 `FEED_FETCH_MAX` →
 *    结果为空或不足一半且当前平台里没有 `wy` 时补一次 `wy`（`fallback = true`）；
 * 4. 完整结果入缓存，再按调用方要的 `size` 截断返回。
 *
 * @param deps 运行时依赖
 * @param kind 栏目：`daily` 每日推荐 / `hot` 热歌 / `new` 新歌
 * @param size 目标条数（默认 30，超出 100 会被钳制）
 * @param options 可选：覆盖平台 / 跳过缓存读取（见 `IFeedLoadOptions`）
 * @returns 合并后的结果（**不会 reject**）
 */
export async function loadFeedWith(
    deps: IFeedLoaderDeps,
    kind: FeedKind,
    size: number = FEED_SIZE,
    options: IFeedLoadOptions = {},
): Promise<IFeedResult> {
    const limit = normalizeFeedSize(size);

    try {
        const platforms = normalizePlatforms(options.platforms) ?? deps.getPlatforms();
        const allowFallback = options.allowFallback !== false;
        const cacheKey = buildCacheKey(kind, platforms, allowFallback);
        const now = deps.now ?? Date.now;

        if (!options.bypassCache) {
            const cached = feedCache.get(cacheKey);
            if (cached && now() - cached.at < FEED_CACHE_TTL) {
                return sliceFeedResult(cached.result, limit);
            }
        }

        let pending = inflight.get(cacheKey);
        if (!pending) {
            pending = fetchFullFeed(deps, kind, platforms, cacheKey, allowFallback);
            inflight.set(cacheKey, pending);
            const current = pending;
            // 结束后立刻摘掉（失败也不留，下一次调用可以重新发起）
            void current.finally(() => {
                if (inflight.get(cacheKey) === current) {
                    inflight.delete(cacheKey);
                }
            });
        }

        const full = await pending;
        return sliceFeedResult(full, limit);
    } catch (error) {
        console.error(`[home-feed] 加载 ${kind} 失败`, error);
        return { kind, songs: [], platforms: [], fallback: false };
    }
}

/**
 * 加载某一类首页 feed（生产入口）。
 *
 * 缓存 10 分钟、**按 kind + 平台集合分桶（不含 size）**，
 * `clearFeedCache()` 可强制失效。
 *
 * @param kind 栏目：`daily` 每日推荐 / `hot` 热歌 / `new` 新歌
 * @param size 目标条数（默认 30，超出 100 会被钳制）
 * @param options 可选：覆盖平台 / 跳过缓存读取（订阅 feed 同步必须传 `bypassCache: true`）
 * @returns 合并后的结果（**不会 reject**）
 */
export async function loadFeed(
    kind: FeedKind,
    size: number = FEED_SIZE,
    options: IFeedLoadOptions = {},
): Promise<IFeedResult> {
    return loadFeedWith(defaultDeps, kind, size, options);
}

// 纯计算 / 常量 / 类型统一从这里透出，调用方只需要认 "@/renderer/core/home-feed" 一个入口。
export {
    collectResultPlatforms,
    collectSongPlatforms,
    FEED_KINDS,
    FEED_SIZE,
    FEED_TITLE,
    formatFeedSource,
    formatFeedSourceFromPlatforms,
    isFeedKind,
    mergeFeedResults,
    normalizeFeedSize,
    shouldFallback,
    sliceFeedResult,
} from "./merge";
export type { IFeedBatch, IFeedResult, FeedKind } from "./merge";

export {
    FEED_FALLBACK_PLATFORM,
    FEED_PLATFORMS,
    FEED_PLATFORM_LABEL,
    PSEUDO_SOURCE_PREFIX,
    getPreferredFeedPlatforms,
    isFeedPlatform,
    isPseudoSourceSheet,
    resolvePreferredFeedPlatforms,
} from "./platforms";
export type { FeedPlatform, ISubscribedSheetLike } from "./platforms";

/**
 * 「每日推荐」的全量取数（用户裁决 2026-11-11：不再限制 30 首）。
 *
 * 从这里透出而不是让调用方写 `@renderer/core/home-feed/daily-all`：
 * 首页卡片与 feed 页必须拿到**同一份**结果，走同一个入口最不容易走岔
 * （历史上就是「卡片调 account-daily、feed 页调 loadFeed」导致两处数据不一致）。
 */
export {
    appendDeduped,
    assembleDailySongs,
    clearDailyAllCache,
    hasLocalLibrary,
    loadDailyAll,
    peekDailyAllCache,
    DAILY_ALL_CACHE_TTL,
    DAILY_SOURCE_MD,
    DAILY_SOURCE_PLATFORMS,
    DEFAULT_DAILY_SOURCES,
    orderDailyPlatformsByBaseline,
} from "./daily-all";
export type { IDailyAllDeps, IDailyAllResult, ILocalLibraryStats } from "./daily-all";

/**
 * 三栏共用的「来源」配置逻辑（可选来源 / 配置键 / 勾选 / 拖动顺序）。
 */
export {
    buildFeedSourceItems,
    getFeedSourceConfigKey,
    getFeedSourceOptions,
    moveFeedSourceItem,
    normalizeFeedSources,
    readFeedSources,
    serializeFeedSourceItems,
    toFeedPlatforms,
    toggleFeedSourceItem,
} from "./feed-sources";
export type {
    FeedSourceConfigKey,
    IFeedSourceItem,
} from "./feed-sources";

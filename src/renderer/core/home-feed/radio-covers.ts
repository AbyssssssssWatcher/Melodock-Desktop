/**
 * @file renderer/core/home-feed/radio-covers.ts
 * @description
 * 首页「电台」区**无限播放卡**的封面取数 + 缓存（纯逻辑，可单测）。
 *
 * ## 为什么要单独一层
 *
 * 改造前，首页所有无限播放卡共用一张「全局预生成刷歌队列的首曲封面」——
 * 切换平台时看到的是同一张图（甚至可能是一首压根不属于该平台的歌），容易
 * 被误读成「点了这个卡就播这首歌」。
 *
 * 现在的口径：**每张无限播放卡显示「该平台自己无限播放队列的第一首歌封面」**。
 * 取数通道直接复用刷歌已有的 {@link fetchPlatformFmSongs}（内部按平台分派：
 * 汽水 / 波点走 `PlatformAdapter.getPersonalFm`，wy / tx / kg 走账号聚合器
 * `loadAccountFeed('radio')`），**不新增任何网络通道**。
 *
 * ## 缓存（避免每次回首页都打平台）
 *
 * - 缓存 key = `platform:channel`，**平台维度隔离** —— wy 的封面不可能被 QQ 卡拿到；
 * - 成功缓存 `RADIO_COVER_SUCCESS_TTL_MS`（10 分钟），失败 / 无封面缓存
 *   `RADIO_COVER_FAILURE_TTL_MS`（60 秒，网络抖一下能较快重试，又不会每次回首页
 *   都重打）；
 * - 同一 key 的并发请求合并成一条（防 React StrictMode 双挂载 / 连点重复请求）；
 * - {@link clearRadioCoverCache} 由首页「刷新」调用 → 下一次渲染重新取封面；
 * - 切平台只是换 key，各平台缓存互不影响，切回来直接命中。
 *
 * ## 兜底
 *
 * 取不到 / 失败 / 没有封面 → 返回 `undefined`。**调用方必须用主题渐变兜底**，
 * 不允许空白，也不允许拿别家平台的封面顶替。
 */

import { toCoverUrl } from "@renderer/core/cover-url";
import {
    fetchPlatformFmSongs,
    type IShuffleFmFetchOptions,
} from "@renderer/core/shuffle-fm/fetch";
import type { IShuffleFmSource, ShuffleChannel } from "@renderer/core/shuffle-fm/source";
import type { HomeOnlinePlatform } from "./platform-modules";
import type { RadioShuffleChannel } from "./radio-cards";

/** 成功取到封面的缓存时长（10 分钟；与首页 feed 缓存同一量级） */
export const RADIO_COVER_SUCCESS_TTL_MS = 10 * 60 * 1000;

/**
 * 失败 / 无封面的缓存时长（60 秒）。
 *
 * 不缓存失败会被每次回首页重复打平台（风控面变大）；缓存太久又会把一次网络抖动
 * 钉死成「这张卡永远没图」。60 秒是折中：抖动后很快能自愈，正常浏览不会连打。
 */
export const RADIO_COVER_FAILURE_TTL_MS = 60 * 1000;

/**
 * 一次向平台要几首候选。
 *
 * 只取首曲封面，但第一首可能没有 `artwork`，所以多要几首在本地挑「第一首有封面的」，
 * 不额外发请求。上限 3 首，足够覆盖个别缺图的条目。
 */
export const RADIO_COVER_FETCH_LIMIT = 3;

/** 单个缓存项 */
interface IRadioCoverCacheEntry {
    /** 归一后的封面 URL；`undefined` = 该平台暂时取不到封面 */
    cover: string | undefined;
    /** 过期时间戳（ms） */
    expiresAt: number;
}

/** 封面缓存（key = `platform:channel`） */
const coverCache = new Map<string, IRadioCoverCacheEntry>();

/** 进行中的请求（key → promise），用于合并并发 */
const inflight = new Map<string, Promise<string | undefined>>();

/** 缓存版本号：清空时自增，供 React hook 触发重取 */
let cacheVersion = 0;

/** 缓存变更订阅者（清空时通知） */
const listeners = new Set<() => void>();

/** 取数依赖（单测注入，默认走真实通道） */
export interface IRadioCoverDeps {
    /** 拉一批 FM 歌曲（默认 `fetchPlatformFmSongs`） */
    fetchFm?: (
        source: IShuffleFmSource,
        options: IShuffleFmFetchOptions,
    ) => Promise<IMusic.IMusicItem[]>;
    /** 当前时间（单测注入固定时钟） */
    now?: () => number;
}

/** {@link loadRadioCover} 的选项 */
export interface IRadioCoverOptions extends IRadioCoverDeps {
    /** 忽略缓存强制重取（首页「刷新」场景可用） */
    force?: boolean;
}

/**
 * 生成缓存 key。
 *
 * @param platform 在线平台；非法 / 空返回 `null`
 * @param channel 取歌通道；非法 / 空返回 `null`
 * @returns `platform:channel` 或 `null`
 */
export function radioCoverKeyOf(
    platform: unknown,
    channel: unknown,
): string | null {
    if (typeof platform !== "string" || platform.length === 0) {
        return null;
    }
    if (channel !== "fm" && channel !== "guessYouLike") {
        return null;
    }
    return `${platform}:${channel}`;
}

/**
 * 读缓存（不发起请求）。
 *
 * @param platform 在线平台
 * @param channel 取歌通道
 * @param now 当前时间戳（单测注入）
 * @returns `hit=false` 表示未命中（需要取数）；`hit=true` 时 `cover` 可能为 `undefined`
 *          （表示「该平台暂时没有封面」，调用方直接走渐变兜底，不要重取）
 */
export function readRadioCover(
    platform: unknown,
    channel: unknown,
    now: number = Date.now(),
): { hit: boolean; cover?: string } {
    const key = radioCoverKeyOf(platform, channel);
    if (!key) {
        return { hit: true, cover: undefined };
    }
    const entry = coverCache.get(key);
    if (!entry) {
        return { hit: false };
    }
    if (entry.expiresAt <= now) {
        coverCache.delete(key);
        return { hit: false };
    }
    return { hit: true, cover: entry.cover };
}

/**
 * 写入缓存（内部使用；不通知订阅者 —— 取数结果由调用方直接回填）。
 *
 * @param key 缓存 key
 * @param cover 归一后的封面
 * @param now 当前时间戳
 */
function writeRadioCover(key: string, cover: string | undefined, now: number): void {
    const ttl = cover ? RADIO_COVER_SUCCESS_TTL_MS : RADIO_COVER_FAILURE_TTL_MS;
    coverCache.set(key, { cover, expiresAt: now + ttl });
}

/**
 * 订阅缓存变更（`clearRadioCoverCache` 时触发）。
 *
 * @param listener 回调
 * @returns 取消订阅函数
 */
export function subscribeRadioCoverCache(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/**
 * 取当前缓存版本号（给 `useSyncExternalStore` 用）。
 *
 * @returns 版本号
 */
export function getRadioCoverCacheVersion(): number {
    return cacheVersion;
}

/**
 * 清空封面缓存（首页「刷新」/ 登录态变化时调用）。
 *
 * 清空后通知订阅者，让正在挂载的卡片重新取一次；各平台缓存全部失效，
 * 保证刷新能拿到平台最新一批 FM 的首曲封面。
 */
export function clearRadioCoverCache(): void {
    coverCache.clear();
    inflight.clear();
    cacheVersion += 1;
    for (const listener of listeners) {
        try {
            listener();
        } catch {
            // 订阅者异常不能影响其它订阅者 / 刷新主流程
        }
    }
}

/**
 * 取「某平台无限播放队列第一首歌的封面」。
 *
 * 永不抛异常：平台不支持 / 未登录 / 请求失败一律回 `undefined`（调用方走渐变兜底）。
 * 同一 key 的并发请求会合并；命中缓存不会发请求。
 *
 * @param platform 在线平台
 * @param channel 取歌通道（必须与卡片点击时用的通道一致）
 * @param options 依赖注入 / 强制重取
 * @returns 归一后的封面 URL；没有封面时为 `undefined`
 */
export async function loadRadioCover(
    platform: HomeOnlinePlatform | string | null | undefined,
    channel: RadioShuffleChannel | ShuffleChannel | null | undefined,
    options: IRadioCoverOptions = {},
): Promise<string | undefined> {
    const key = radioCoverKeyOf(platform, channel);
    if (!key) {
        return undefined;
    }

    const now = options.now ?? Date.now;

    if (!options.force) {
        const cached = readRadioCover(platform, channel, now());
        if (cached.hit) {
            return cached.cover;
        }
        const pending = inflight.get(key);
        if (pending) {
            return pending;
        }
    }

    const task = (async (): Promise<string | undefined> => {
        let cover: string | undefined;
        try {
            const fetcher = options.fetchFm ?? fetchPlatformFmSongs;
            const songs = await fetcher(
                { platform: platform as HomeOnlinePlatform, channel },
                { limit: RADIO_COVER_FETCH_LIMIT },
            );
            // 取「第一首有封面的」：平台可能把无图的条目前置，多要几首不额外花钱
            const firstWithArtwork = (songs ?? []).find((song) => Boolean(song?.artwork));
            cover = toCoverUrl(firstWithArtwork?.artwork);
        } catch {
            cover = undefined;
        }
        writeRadioCover(key, cover, now());
        inflight.delete(key);
        return cover;
    })();

    inflight.set(key, task);
    return task;
}
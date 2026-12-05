/**
 * @file renderer/core/home-feed/merge.ts
 * @description
 * 首页 feed 的**纯计算层**：多平台结果合并 → 去重 → 截断 → 兜底判定。
 *
 * ## 为什么单独一个文件（而不是塞进 `index.ts`）
 * `index.ts` 会 import `PlatformAdapter`（渲染进程桥）与 `platforms.ts`（惰性 require Dexie 侧 store），
 * 任何「想单测合并逻辑」的 node:test 进程只要 import `index.ts` 就会连带拉起这些运行时依赖。
 * 把这个纯函数拆出来，单测可以只 import 本文件 —— **零 Dexie / 零 window / 零 IPC**。
 *
 * `index.ts` 会把这些名字原样 re-export 出去，对外 API 仍然是
 * `import { FEED_SIZE, loadFeed, mergeFeedResults } from "@/renderer/core/home-feed"`。
 *
 * ## 合并为什么要「轮转交织」
 * 每家一次最多取 100 首，但首页只展示 30 首。如果直接按平台顺序拼接再截断，
 * 第一家的 30 首会把名额吃满，另外两家**一首都不剩**，
 * 「综合多平台」就成了假象（副标题也会永远只显示一家）。
 * 所以先做**轮转交织**（wy[0], tx[0], kg[0], wy[1]…），再做去重截断，
 * 让 30 个名额在平台之间尽量均分。
 */

import { dedupeByNormKey } from "@renderer/core/music-sheet/aggregate-dedupe";
import { getPlatformName } from "@/common/platform-meta";
import {
    FEED_PLATFORMS,
    FEED_PLATFORM_LABEL,
    isFeedPlatform,
    type FeedPlatform,
} from "./platforms";

/** 首页 feed 的三类栏目 */
export type FeedKind = "daily" | "hot" | "new";

/** 三类栏目的固定顺序（首页卡片顺序 = 本数组顺序） */
export const FEED_KINDS: readonly FeedKind[] = ["daily", "hot", "new"];

/** 首页每张卡片的默认歌曲数 */
export const FEED_SIZE = 30;

/** 栏目中文名（卡片标题 / feed 页标题共用） */
export const FEED_TITLE: Record<FeedKind, string> = {
    daily: "每日推荐",
    hot: "热歌速递",
    new: "新歌推荐",
};

/** 单个平台一次请求的结果（`songs` 为空 = 该平台不支持这一类或本次失败） */
export interface IFeedBatch {
    /** 请求的平台 */
    platform: FeedPlatform;
    /** 该平台返回的歌曲（可能为空数组） */
    songs: IMusic.IMusicItem[];
}

/** 一次 feed 加载的完整结果 */
export interface IFeedResult {
    /** 栏目 */
    kind: FeedKind;
    /** 最终歌曲列表（已去重、已截断） */
    songs: IMusic.IMusicItem[];
    /** 实际取到歌的平台（用于副标题「来自 网易云 · QQ音乐」），无歌时为空数组 */
    platforms: FeedPlatform[];
    /** 本次是否走了跨平台兜底（补请求了 `wy`） */
    fallback: boolean;
}

/**
 * 判断一个值是不是合法的栏目 key（路由参数校验用）。
 *
 * @param value 待判定值
 */
export function isFeedKind(value: unknown): value is FeedKind {
    return value === "daily" || value === "hot" || value === "new";
}

/**
 * 把外部传入的 size 收敛成合法正整数。
 *
 * @param size 期望条数
 * @returns 1..100 之间的整数，非法时取 `FEED_SIZE`
 */
export function normalizeFeedSize(size?: number): number {
    if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
        return FEED_SIZE;
    }
    return Math.min(100, Math.floor(size));
}

/**
 * 轮转交织多批歌曲（wy[0], tx[0], kg[0], wy[1], …）。
 *
 * 空批次会被跳过；不做任何去重（去重是下一步的事）。
 *
 * @param batches 各平台的结果（顺序即轮转顺序）
 * @returns 交织后的歌曲序列
 */
function interleaveBatches(batches: readonly IFeedBatch[]): IMusic.IMusicItem[] {
    const usable = batches.filter((batch) => batch && Array.isArray(batch.songs) && batch.songs.length > 0);
    const cursors = usable.map(() => 0);
    const result: IMusic.IMusicItem[] = [];

    let progressed = true;
    while (progressed) {
        progressed = false;
        for (let index = 0; index < usable.length; index += 1) {
            const batch = usable[index];
            const cursor = cursors[index];
            if (cursor < batch.songs.length) {
                const song = batch.songs[cursor];
                if (song) {
                    result.push(song);
                }
                cursors[index] = cursor + 1;
                progressed = true;
            }
        }
    }

    return result;
}

/**
 * 是否值得再补一次 `wy`。
 *
 * 触发条件（两者同时满足）：
 * - 当前平台集合里没有 `wy`（已经有了就不必重复请求同一个接口）；
 * - 合并结果为空，或不足目标条数的一半（说明这几家确实没什么可给的）。
 *
 * @param platforms 本次实际请求过的平台
 * @param songs 已合并的结果
 * @param size 目标条数
 */
export function shouldFallback(
    platforms: readonly FeedPlatform[],
    songs: readonly IMusic.IMusicItem[],
    size: number = FEED_SIZE,
): boolean {
    const limit = normalizeFeedSize(size);
    if (platforms.includes("wy")) {
        return false;
    }
    return songs.length === 0 || songs.length * 2 < limit;
}

/**
 * 统计一组歌里「实际出现的平台」，顺序按首次出现。
 *
 * 抽成独立函数是因为缓存命中后要按新的 size 截断，
 * 副标题的平台列表也必须跟着重算（不能沿用未截断那份）。
 *
 * @param songs 歌曲列表
 * @returns 平台列表（只含 `FEED_PLATFORMS` 里的平台）
 */
export function collectResultPlatforms(
    songs: readonly IMusic.IMusicItem[],
): FeedPlatform[] {
    const platforms: FeedPlatform[] = [];
    for (const song of songs) {
        if (song && isFeedPlatform(song.platform) && !platforms.includes(song.platform)) {
            platforms.push(song.platform);
        }
    }
    return platforms;
}

/**
 * 来源副标题里平台的固定展示顺序（含波点）。
 *
 * ⚠️ 波点**不是 feed 平台**（不在 `FEED_PLATFORMS`），但每日推荐会含波点的歌，
 * 副标题必须如实显示「波点」。所以这里单列一条「来源展示顺序」，与 `FEED_PLATFORMS` 无关。
 */
const SOURCE_PLATFORM_ORDER = ["wy", "tx", "kg", "bodian"] as const;

/**
 * 统计一组歌里「实际出现的平台」（**任意平台 key**，含波点等非 feed 平台）。
 *
 * 与 {@link collectResultPlatforms} 的区别：那个只收 `FEED_PLATFORMS`（wy/tx/kg），
 * 用于公开 feed 副标题；本函数服务于**每日推荐**——它可能只有波点的歌，若也按
 * `FEED_PLATFORMS` 收就会得到空数组，进而被 `formatFeedSource` 的三家空兜底糊弄。
 *
 * 顺序：`wy → tx → kg → bodian` 优先，其余平台按首次出现顺序。
 *
 * @param songs 歌曲列表
 * @returns 平台 key 列表（去重，保持展示顺序）
 */
export function collectSongPlatforms(songs: readonly IMusic.IMusicItem[]): string[] {
    const present = new Set<string>();
    for (const song of songs ?? []) {
        if (song && typeof song.platform === "string" && song.platform) {
            present.add(song.platform);
        }
    }
    const ordered: string[] = [];
    for (const key of SOURCE_PLATFORM_ORDER) {
        if (present.delete(key)) {
            ordered.push(key);
        }
    }
    // 其余平台按首次出现顺序附在末尾
    for (const song of songs ?? []) {
        const platform = song?.platform;
        if (typeof platform === "string" && present.delete(platform)) {
            ordered.push(platform);
        }
    }
    return ordered;
}

/**
 * 生成「来自 网易云 · QQ音乐 · 波点」副标题（**每日推荐专用**）。
 *
 * 与 {@link formatFeedSource} 的关键区别：**没有平台时返回空串，不回退成全家桶**。
 * 每日推荐不能把「仅波点」显示成「网易云·QQ·酷狗」—— 那是误导。平台名走
 * `getPlatformName`（含波点在内的通用映射），未知平台退回原 key。
 *
 * @param platforms 实际来源平台（通常来自 {@link collectSongPlatforms} 的结果）
 */
export function formatFeedSourceFromPlatforms(platforms: readonly string[]): string {
    const unique: string[] = [];
    for (const platform of platforms ?? []) {
        if (typeof platform === "string" && platform && !unique.includes(platform)) {
            unique.push(platform);
        }
    }
    if (!unique.length) {
        return "";
    }
    return `来自 ${unique.map((platform) => getPlatformName(platform)).join(" · ")}`;
}

/**
 * **纯函数**：合并多平台 feed 结果。
 *
 * 处理顺序：空批次剔除 → 轮转交织 → 归一化去重 → 截断。
 *
 * 去重口径复用 `dedupeByNormKey`（`platform + 归一化歌名/歌手`）：
 * **同平台内**同一首歌只留第一条，**跨平台**的同一首歌全部保留
 * （换源链路要用对面平台自己的 id，删掉就等于丢可播地址）。
 *
 * @param kind 栏目
 * @param batches 各平台结果（**已包含**兜底平台的结果，如果有的话）
 * @param size 目标条数
 * @param fallbackPlatforms 本次作为兜底额外补请求的平台（非空即 `fallback: true`）
 * @returns 合并结果
 *
 * @example
 * // 只有 tx 返回了 100 首，wy / kg 返回空数组
 * mergeFeedResults("hot", [
 *   { platform: "wy", songs: [] },
 *   { platform: "tx", songs: txHot },
 *   { platform: "kg", songs: [] },
 * ], 30).songs.length === 30
 */
export function mergeFeedResults(
    kind: FeedKind,
    batches: readonly IFeedBatch[],
    size: number = FEED_SIZE,
    fallbackPlatforms: readonly FeedPlatform[] = [],
): IFeedResult {
    const limit = normalizeFeedSize(size);
    const interleaved = interleaveBatches(batches ?? []);
    const deduped = dedupeByNormKey(interleaved);
    const songs = deduped.slice(0, limit);

    return {
        kind,
        songs,
        platforms: collectResultPlatforms(songs),
        fallback: (fallbackPlatforms ?? []).length > 0,
    };
}

/**
 * 把一份已算好的结果截断到 `size` 条（缓存命中时用）。
 *
 * 缓存按「固定上限」（`FEED_FETCH_MAX`）存一份完整结果，
 * 不同 size 的调用方共用同一次请求，各自截断即可。
 *
 * @param result 完整结果
 * @param size 目标条数
 * @returns 截断后的结果（不满 `size` 时原样返回同一个对象）
 */
export function sliceFeedResult(result: IFeedResult, size: number): IFeedResult {
    const limit = normalizeFeedSize(size);
    if (result.songs.length <= limit) {
        return result;
    }
    const songs = result.songs.slice(0, limit);
    return { ...result, songs, platforms: collectResultPlatforms(songs) };
}

/**
 * 生成副标题「来自 网易云 · QQ音乐」。
 *
 * 没有平台信息时退回全家桶的名称，保证卡片副标题不会空着。
 *
 * @param platforms 实际取到歌的平台
 */
export function formatFeedSource(platforms: readonly FeedPlatform[]): string {
    const labels = (platforms.length ? platforms : FEED_PLATFORMS).map(
        (platform) => FEED_PLATFORM_LABEL[platform],
    );
    return `来自 ${labels.join(" · ")}`;
}

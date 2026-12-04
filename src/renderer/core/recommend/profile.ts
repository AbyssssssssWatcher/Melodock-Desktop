/**
 * @file renderer/core/recommend/profile.ts
 * @description
 * 用户画像：把「回响」已经统计好的播放事件压成「这个人口味是什么」。
 *
 * ## 数据从哪来（**不重新采集**）
 *
 * `echo/recorder.ts` 一直在往 `playEvents` 写，页面隐藏了但记录没停。
 * 本文件只做两件事：
 * 1. 按时间窗取事件（默认滚动 30 天，不足 `PROFILE_MIN_PLAYS` 次就放宽到全部历史）；
 * 2. 一次遍历压成「歌手 / 歌曲 / 专辑 + 权重」。
 *
 * ## 复用回响的哪些东西
 *
 * - **`splitArtists`**：`"周杰伦/费玉清"` 是两个人。自己写一套分隔符必然漏
 *   （`&` `、` `feat.` `×` 全都要覆盖），权重会被算成一个人 —— 这直接毁掉画质；
 * - **`computeEchoStats`**：歌曲榜（`topSongs`）直接用它，保证「刷歌用的常听歌」
 *   与「回响页展示的常听歌」是同一份结论，用户不会看到两个答案。
 *
 * ## 为什么歌手 / 专辑要自己再聚一遍
 *
 * `computeEchoStats().topArtists` 有两个硬伤，恰好都是推荐的必需品：
 * 1. **不带 platform**（映射时写死 `platform: ""`）—— 而扩展候选时要用
 *    「该歌手最常出现的平台」去查，否则一个网易云歌手去 QQ 音乐会搜出一堆翻唱；
 * 2. **不带 artwork**，且截断在 `ECHO.TOP_ARTIST_LIMIT`(10) 条。
 *
 * 专辑更彻底：`topAlbums` 读的是 `event.album`，而**旧事件里没有这个字段**
 * （v5 起才写），所以它对这些存量数据恒为空。自己聚一遍才能拿到
 * 「专辑名 + 平台 + 封面」，且对老数据同样给出空结果（不是错误，是数据缺失）。
 *
 * 注意：这是**对同一份内存数组**的第二次遍历（不额外查库），
 * 3000 条事件 × 2 次遍历 < 5ms，换掉的是「两个榜单口径不一致」的风险。
 */

import { getNormKey, splitArtists } from "@shared/platform-adapter/main/normalize";
import { computeEchoStats } from "../echo/metrics/seventeen";
import { REC } from "./consts";
import { songKey } from "./keys";
import { getRecommendDeps } from "./runtime";
import { computeArtistWeight, computeSongWeight } from "./weight";
import type { IRecommendDeps } from "./ports";

/** 歌手权重项 */
export interface IArtistWeight {
    name: string;
    /** 归一化权重 0~1（已开方压缩 + 已乘 dislike 惩罚） */
    weight: number;
    /** 原始播放次数（展示/调试用） */
    playCount: number;
    /** 该歌手最常出现的封面（候选扩展时做占位） */
    artwork?: string;
    /**
     * 该歌手**播放次数最多的平台**（候选扩展优先用它查）。
     *
     * 为什么需要：同一歌手在不同平台的曲库差异极大。用错平台查出来的
     * 是翻唱合集，用户会觉得「推的什么玩意」。
     */
    platform?: string;
    /** 各平台播放次数（调试/明细用，键是平台 key） */
    platformCounts?: Record<string, number>;
}

/** 常听歌曲（「种子」与「已听过滤」共用） */
export interface ITopSongWeight {
    platform: string;
    musicId: string;
    title: string;
    artist: string;
    /** 归一化权重 0~1（开方压缩，**不乘** dislike 惩罚 —— 被 dislike 的歌直接过滤） */
    weight: number;
    /** 原始播放次数 */
    playCount?: number;
    /** 专辑名（可参与专辑扩展的兜底线索） */
    album?: string;
    /** 封面 */
    artwork?: string;
}

/** 常听专辑 */
export interface IAlbumWeight {
    name: string;
    artist?: string;
    /** 归一化权重 0~1 */
    weight: number;
    /** 该专辑最常出现的平台（专辑扩展要用） */
    platform?: string;
    /** 封面 */
    artwork?: string;
    /** 播放次数 */
    playCount?: number;
}

/** 画像时间窗 */
export interface IProfileWindow {
    /** 窗口起点（含） */
    fromMs: number;
    /** 窗口终点（含，= 生成时刻） */
    toMs: number;
    /** 名义天数（30） */
    days: number;
    /** 是否因为数据太少而**放宽到了全部历史** */
    widened: boolean;
}

/** 用户画像 */
export interface IUserProfile {
    /** 歌手权重，按 weight 降序 */
    artists: IArtistWeight[];
    /** 常听歌曲（用于「种子」和「已听过滤」） */
    topSongs: ITopSongWeight[];
    /** 常听专辑 */
    topAlbums: IAlbumWeight[];
    /** 总播放次数（占比分母 = 窗口内条数） */
    totalPlays: number;
    /** 全历史播放次数（探针/展示用；与 `totalPlays` 不同 = 窗口生效了） */
    allTimePlays: number;
    /** 被 dislike 的歌手及其次数 */
    dislikedArtists: Map<string, number>;
    /** 已 dislike 的歌曲键集合（"platform|musicId"） */
    dislikedSongs: Set<string>;
    /**
     * 已 dislike 歌曲的**归一化键**集合（`歌名|歌手`）。
     *
     * 为什么除了 id 还要它：用户在意的是**这首歌**，不是「网易云那一版」。
     * 只按 id 过滤的话，同一首歌在 QQ 音乐会再推一次（PRD P0-22 的双键口径）。
     */
    dislikedNormKeys: Set<string>;
    /** 画像生成时间 */
    builtAt: number;
    /** 时间窗口口径（探针会打印它） */
    window: IProfileWindow;
}

/**
 * 造空画像（冷启动）。
 *
 * 为什么不是返回 `null`：调用方（`pipeline`）要统一处理 `totalPlays === 0`，
 * 返回一个结构完整的空画像比到处判空更省事，也不会丢掉 dislike 信息。
 *
 * @param input 生成上下文
 * @returns 空画像
 */
export function createEmptyProfile(input: {
    builtAt: number;
    allTimePlays: number;
    window: IProfileWindow;
    dislikedArtists?: Map<string, number>;
    dislikedSongs?: Set<string>;
    dislikedNormKeys?: Set<string>;
}): IUserProfile {
    return {
        artists: [],
        topSongs: [],
        topAlbums: [],
        totalPlays: 0,
        allTimePlays: input.allTimePlays,
        dislikedArtists: input.dislikedArtists ?? new Map<string, number>(),
        dislikedSongs: input.dislikedSongs ?? new Set<string>(),
        dislikedNormKeys: input.dislikedNormKeys ?? new Set<string>(),
        builtAt: input.builtAt,
        window: input.window,
    };
}

/** `buildProfileFromEvents` 的入参 */
export interface IProfileBuildInput {
    /** **窗口内**的事件（按窗口取好的，不再过滤时间） */
    events: readonly IEcho.IPlayEvent[];
    /** 全历史播放次数 */
    allTimePlays: number;
    /** 时间窗口 */
    window: IProfileWindow;
    /** 歌手 → 被 dislike 次数 */
    dislikedArtists: Map<string, number>;
    /** 已 dislike 的歌曲键集合 */
    dislikedSongs: Set<string>;
    /** 已 dislike 歌曲的归一化键集合（跨平台同曲屏蔽） */
    dislikedNormKeys?: Set<string>;
    /** 生成时刻 */
    builtAt: number;
}

/** 画像里保留多少张专辑（与回响的 TOP_ALBUM_LIMIT 对齐，避免两个页面数量对不上） */
const ECHO_TOP_ALBUM_CAP = 12;

/** 歌手聚合中间态 */
interface IArtistAgg {
    name: string;
    count: number;
    playedSec: number;
    artwork?: string;
    platformCounts: Map<string, number>;
}

/** 专辑聚合中间态 */
interface IAlbumAgg {
    name: string;
    count: number;
    playedSec: number;
    artwork?: string;
    artist?: string;
    platformCounts: Map<string, number>;
}

/** 从 `platformCounts` 里取播放次数最多的平台（并列时按 key 字典序，保证确定性） */function pickTopPlatform(counts: Map<string, number>): { platform?: string; record: Record<string, number> } {
    let bestPlatform: string | undefined;
    let bestCount = 0;
    const record: Record<string, number> = {};
    for (const [platform, count] of counts) {
        record[platform] = count;
        if (
            count > bestCount ||
            (count === bestCount && bestPlatform !== undefined && platform < bestPlatform)
        ) {
            bestPlatform = platform;
            bestCount = count;
        }
    }
    return { platform: bestPlatform, record };
}

/**
 * **纯函数**：事件 → 画像（单测主入口，不碰库、不碰网络）。
 *
 * @param input 事件与上下文
 * @returns 画像（`events` 为空时是结构完整的空画像）
 */
export function buildProfileFromEvents(input: IProfileBuildInput): IUserProfile {
    const { events, allTimePlays, window, dislikedArtists, dislikedSongs, builtAt } = input;
    const dislikedNormKeys = input.dislikedNormKeys ?? new Set<string>();
    const totalPlays = events.length;

    // 冷启动：没有任何播放 → 空画像，由调用方决定回落到「我喜欢」/ 公共推荐
    if (totalPlays === 0) {
        return createEmptyProfile({
            builtAt,
            allTimePlays,
            window,
            dislikedArtists,
            dislikedSongs,
            dislikedNormKeys,
        });
    }

    // ① 歌曲榜与总时长复用回响的口径（同一份结论，不出现两个答案）
    const stats = computeEchoStats(events, {
        range: "MONTH",
        // 只是被原样带出去的标签，不参与任何时间计算（时间窗由本层自己算）
        period: `RECENT-${window.days}D`,
        now: builtAt,
        fromMs: window.fromMs,
        toMs: window.toMs,
    });

    // ② 一次遍历补出「歌手/专辑的平台分布 + 封面」（回响的榜单不带这两样）
    const artistMap = new Map<string, IArtistAgg>();
    const albumMap = new Map<string, IAlbumAgg>();

    for (const event of events) {
        const playedSec = Number.isFinite(event.playedSec) ? Math.max(0, event.playedSec) : 0;
        const platform = event.platform ?? "";
        const artwork = event.artwork;

        // 歌手：必须走 splitArtists，否则 "周杰伦/费玉清" 会被算成一个人
        for (const name of splitArtists(event.artist ?? "")) {
            const agg = artistMap.get(name);
            if (agg) {
                agg.count += 1;
                agg.playedSec += playedSec;
                agg.platformCounts.set(platform, (agg.platformCounts.get(platform) ?? 0) + 1);
                if (!agg.artwork && artwork) {
                    agg.artwork = artwork;
                }
            } else {
                artistMap.set(name, {
                    name,
                    count: 1,
                    playedSec,
                    artwork,
                    platformCounts: new Map([[platform, 1]]),
                });
            }
        }

        // 专辑：v5 起事件才写 album，老数据没有 → 这一项对老库恒为空（数据缺失，不是 bug）
        const albumName = typeof event.album === "string" ? event.album.trim() : "";
        if (albumName) {
            const agg = albumMap.get(albumName);
            if (agg) {
                agg.count += 1;
                agg.playedSec += playedSec;
                agg.platformCounts.set(platform, (agg.platformCounts.get(platform) ?? 0) + 1);
                if (!agg.artwork && artwork) {
                    agg.artwork = artwork;
                }
            } else {
                albumMap.set(albumName, {
                    name: albumName,
                    count: 1,
                    playedSec,
                    artwork,
                    artist: event.artist,
                    platformCounts: new Map([[platform, 1]]),
                });
            }
        }
    }

    // ③ 歌手权重：sqrt(占比) × dislike 惩罚
    const artists: IArtistWeight[] = [];
    for (const agg of artistMap.values()) {
        const weight = computeArtistWeight(
            agg.count,
            totalPlays,
            dislikedArtists.get(agg.name) ?? 0,
        );
        const { platform, record } = pickTopPlatform(agg.platformCounts);
        artists.push({
            name: agg.name,
            weight,
            playCount: agg.count,
            artwork: agg.artwork,
            platform,
            platformCounts: record,
        });
    }
    artists.sort((left, right) => {
        if (right.weight !== left.weight) {
            return right.weight - left.weight;
        }
        // 权重并列时按播放次数、再按名字，保证同一份数据每次排序结果一致
        if (right.playCount !== left.playCount) {
            return right.playCount - left.playCount;
        }
        return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });

    // ④ 歌曲权重：直接复用回响的 topSongs（含 count / playedSec / artwork）
    const topSongs: ITopSongWeight[] = stats.topSongs.map((song) => ({
        platform: song.platform,
        musicId: song.musicId,
        title: song.title,
        artist: song.artist,
        weight: computeSongWeight(song.count, totalPlays),
        playCount: song.count,
        album: song.album,
        artwork: song.artwork,
    }));

    // ⑤ 专辑权重
    const topAlbums: IAlbumWeight[] = [];
    for (const agg of albumMap.values()) {
        const { platform } = pickTopPlatform(agg.platformCounts);
        topAlbums.push({
            name: agg.name,
            artist: agg.artist,
            weight: computeSongWeight(agg.count, totalPlays),
            platform,
            artwork: agg.artwork,
            playCount: agg.count,
        });
    }
    topAlbums.sort((left, right) => {
        if (right.weight !== left.weight) {
            return right.weight - left.weight;
        }
        return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });

    return {
        artists: artists.slice(0, REC.PROFILE_ARTIST_LIMIT),
        topSongs,
        topAlbums: topAlbums.slice(0, ECHO_TOP_ALBUM_CAP),
        totalPlays,
        allTimePlays,
        dislikedArtists,
        dislikedSongs,
        dislikedNormKeys,
        builtAt,
        window,
    };
}

/** `buildUserProfile` 的可选项 */
export interface IBuildProfileOptions {
    /** 当前时间（默认 `Date.now()`） */
    now?: number;
    /** 窗口天数（默认 30） */
    days?: number;
    /** 窗口内播放次数低于该值时放宽到全部历史（默认 20） */
    minPlays?: number;
    /** 强制只用窗口（不放宽；调试用） */
    noWiden?: boolean;
}

/**
 * 造用户画像（**生产唯一的入口**）。
 *
 * 数据流：`playEvents(最近 30 天)` → 不足 20 次 → 放宽到全部历史 → 一次遍历 → 画像。
 *
 * @param options 时间窗与放宽策略
 * @param deps 依赖（缺省走 `runtime.getRecommendDeps()`；测试/探针可注入）
 * @returns 画像（可能为空画像，见 `totalPlays === 0`）
 */
export async function buildUserProfile(
    options: IBuildProfileOptions = {},
    deps?: IRecommendDeps,
): Promise<IUserProfile> {
    const resolved = deps ?? getRecommendDeps();
    const nowFn = resolved.now ?? ((): number => Date.now());
    const days = Number.isFinite(options.days) && (options.days as number) > 0 ? (options.days as number) : REC.PROFILE_DAYS;
    const minPlays =
        Number.isFinite(options.minPlays) && (options.minPlays as number) >= 0
            ? (options.minPlays as number)
            : REC.PROFILE_MIN_PLAYS;

    const builtAt = Number.isFinite(options.now) ? (options.now as number) : nowFn();
    const fromMs = builtAt - days * 86_400_000;

    // 窗口内的事件
    let windowEvents: IEcho.IPlayEvent[] = await resolved.events.loadEvents(fromMs, builtAt);
    let widened = false;
    /** 全量事件（只在需要放宽时取一次，避免「取全量只为了数千」） */
    let allEvents: IEcho.IPlayEvent[] | null = null;

    if (!options.noWiden && windowEvents.length < minPlays) {
        allEvents = await resolved.events.loadEvents(0, builtAt);
        if (allEvents.length > windowEvents.length) {
            windowEvents = allEvents;
            widened = true;
        }
    }

    // 全历史播放次数：能 count 就 count（不把整表拉进内存），否则复用已取到的数组
    let allTimePlays = windowEvents.length;
    if (allEvents) {
        allTimePlays = allEvents.length;
    } else if (resolved.events.countEvents) {
        const count = await resolved.events.countEvents(0, builtAt);
        allTimePlays = Number.isFinite(count) ? count : windowEvents.length;
    }

    const windowFrom = widened ? 0 : fromMs;
    const windowInfo: IProfileWindow = {
        fromMs: windowFrom,
        toMs: builtAt,
        days,
        widened,
    };

    // dislike：一次全量读，按歌手聚合 + 歌曲键集合 + 归一化键集合
    const rows = await resolved.dislikes.getAll();
    const dislikedArtists = new Map<string, number>();
    const dislikedSongs = new Set<string>();
    const dislikedNormKeys = new Set<string>();
    for (const row of rows) {
        dislikedSongs.add(songKey(row.platform, row.musicId));
        const normKey = row.normKey ?? getNormKey(row.title ?? "", row.artist ?? "");
        if (normKey) {
            dislikedNormKeys.add(normKey);
        }
        for (const name of splitArtists(row.artist ?? "")) {
            dislikedArtists.set(name, (dislikedArtists.get(name) ?? 0) + 1);
        }
    }

    return buildProfileFromEvents({
        events: windowEvents,
        allTimePlays,
        window: windowInfo,
        dislikedArtists,
        dislikedSongs,
        dislikedNormKeys,
        builtAt,
    });
}

/**
 * 取画像里某歌手的权重（不存在的歌手给 0）。
 *
 * 线性查找：画像最多 50 个歌手，比建 Map 更省（每次取一批只查 30×歌手数 次）。
 *
 * @param profile 画像
 * @param name 歌手名（`splitArtists` 的单个产出）
 * @returns 权重
 */
export function artistWeightOf(profile: IUserProfile, name: string): number {
    for (const artist of profile.artists) {
        if (artist.name === name) {
            return artist.weight;
        }
    }
    return 0;
}

/**
 * 画像里已听过的歌曲键集合（`topSongs` + 全量 `dislikedSongs` 之外的「别处能听到」）。
 *
 * 刷歌的口味是「给新的」，所以常听歌不进候选 —— 这些歌在「我喜欢」/ 歌单里随时能听。
 *
 * @param profile 画像
 * @returns 键集合（`platform|musicId`）
 */
export function topSongKeys(profile: IUserProfile): Set<string> {
    const keys = new Set<string>();
    for (const song of profile.topSongs) {
        keys.add(songKey(song.platform, song.musicId));
    }
    return keys;
}

/** 供探针/UI 展示：歌手权重的人类可读格式（`周杰伦 342 次 权重 0.53`） */
export function formatArtistWeight(artist: IArtistWeight): string {
    return `${artist.name} ${artist.playCount} 次 权重 ${artist.weight.toFixed(2)}`;
}

/**
 * 供探针/UI 展示：歌曲占比（`1.9%`）。
 *
 * @param playCount 该曲播放次数
 * @param totalPlays 总播放次数
 * @returns 占比文案（分母为 0 时 `0.0%`）
 */
export function formatPlayRatio(playCount: number, totalPlays: number): string {
    if (!Number.isFinite(totalPlays) || totalPlays <= 0) {
        return "0.0%";
    }
    return `${((playCount / totalPlays) * 100).toFixed(1)}%`;
}

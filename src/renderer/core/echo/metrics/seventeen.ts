/**
 * @file renderer/core/echo/metrics/seventeen.ts
 * @description
 * 回响 17 项指标：**一次遍历**填满（T44，ARCHITECTURE-v2 §5.5）。
 *
 * ## 为什么必须一次遍历
 * 3000 条事件 × 「每个指标查一次/扫一次」= 17 次全表扫，性能目标（MONTH ≤500ms）直接泡汤。
 * 这里只用一个 `for` 循环同时填：24 桶、日期 Map、曲目/歌手/专辑 Map、连播计数、会话游标。
 *
 * ## 为什么歌手要走 `splitArtists`
 * `"周杰伦/费玉清"` 是两个人。不切的话「不同歌手数」系统性偏少，而且**看起来完全合理**。
 *
 * ## 除数为 0 → `null`
 * 「0% 完播率」= 听了但都没听完；「—」= 这个月没听过。两者语义不同，不许混。
 */

import { splitArtists } from "@shared/platform-adapter/main/normalize";
import { ECHO } from "../consts";

/** 计算入参 */
export interface IComputeEchoOptions {
    /** 范围 */
    range: IEcho.EchoRange;
    /** 期间标识（"2026-11" / "2026" / "ALL"） */
    period: string;
    /** 生成时间 */
    now: number;
    /** 范围起点（含） */
    fromMs: number;
    /** 范围终点（含） */
    toMs: number;
    /**
     * 上期最后一个「有播放的日期」（"yyyy-MM-dd"）。
     *
     * 最长断更要把「上期末 → 本期第一个播放日」的空档算进去，否则每次跨期都会漏一段。
     */
    prevLastDay?: string;
    /** 首次播放时间查询（新发现占比用）；缺省视为全部非新发现 */
    firstSeenAt?: (key: string) => number | undefined;
    /** 范围内新增收藏数（由调用方查 favorite 歌单后传入） */
    newFavoriteCount?: number;
    /** 环比（由 report 计算后注入；缺省 `{ kind: "first" }`） */
    comparison?: IEcho.IEchoComparison;
}

/** 单曲聚合中间态 */
interface ISongAgg {
    platform: string;
    musicId: string;
    title: string;
    artist: string;
    album?: string;
    artwork?: string;
    count: number;
    playedSec: number;
    skipped: number;
    /** 完播次数（切走榜文案要用） */
    completed: number;
}

/** 歌手/专辑聚合中间态 */
interface ITagAgg {
    name: string;
    count: number;
    playedSec: number;
    artwork?: string;
    /** 首个出现的原始歌手名（专辑项展示用） */
    artist?: string;
    /** 专辑项：首个出现的平台（跳专辑详情页用） */
    platform?: string;
    /** 专辑项：首个出现的专辑 id（跳专辑详情页用） */
    albumId?: string;
}

/** 歌单聚合中间态（「常听歌单」用；名称/封面由报告层补全） */
interface ISheetAgg {
    id: string;
    title: string;
    count: number;
    playedSec: number;
    artwork?: string;
}

/** 两位补零 */
function pad(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

/**
 * 时间戳 → 本地日期键 `yyyy-MM-dd`。
 *
 * 用**本地时区**：用户看到的「今天」是他所在时区的今天，不是 UTC。
 */
export function toDayKey(ms: number): string {
    const date = new Date(ms);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** `yyyy-MM-dd` → 自 1970 起的第几天（用于算连续/断更） */
function dayOrdinal(dayKey: string): number {
    const [year, month, day] = dayKey.split("-").map((part) => Number(part));
    return Math.floor(Date.UTC(year, (month || 1) - 1, day || 1) / 86_400_000);
}

/** 降序比较：count → playedSec → 键名字典序（**保证确定性**，供独立实现对拍） */
function compareStat(
    left: { count: number; playedSec: number; key: string },
    right: { count: number; playedSec: number; key: string },
): number {
    if (right.count !== left.count) {
        return right.count - left.count;
    }
    if (right.playedSec !== left.playedSec) {
        return right.playedSec - left.playedSec;
    }
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

/**
 * 一次遍历算出 17 项指标 + 图表原料。
 *
 * @param events 范围内的事件（由调用方查库传入；本函数不碰 DB）
 * @param options 口径与上下文
 * @returns 报告
 */
export function computeEchoStats(
    events: readonly IEcho.IPlayEvent[],
    options: IComputeEchoOptions,
): IEcho.IEchoStats {
    const songMap = new Map<string, ISongAgg>();
    const artistMap = new Map<string, ITagAgg>();
    const albumMap = new Map<string, ITagAgg>();
    const sheetMap = new Map<string, ISheetAgg>();
    const dayMap = new Map<string, number>();
    const sessionMap = new Map<string, number>();
    const hourHistogram = new Array<number>(24).fill(0);
    const nightMap = new Map<string, ISongAgg>();

    let totalPlayedSec = 0;
    let completedCount = 0;

    for (const event of events) {
        const key = `${event.platform}:${event.musicId}`;
        const playedSec = Number.isFinite(event.playedSec) ? Math.max(0, event.playedSec) : 0;
        const hour = Number.isInteger(event.hour) ? event.hour : new Date(event.startedAt).getHours();

        totalPlayedSec += playedSec;
        if (event.completed) {
            completedCount += 1;
        }

        // 24 桶
        if (hour >= 0 && hour < 24) {
            hourHistogram[hour] += 1;
        }

        // 日期
        const day = toDayKey(event.startedAt);
        dayMap.set(day, (dayMap.get(day) ?? 0) + 1);

        // 会话
        const sessionId = event.sessionId ?? "";
        sessionMap.set(sessionId, (sessionMap.get(sessionId) ?? 0) + playedSec);

        // 曲目
        const albumName = (event as unknown as { album?: string }).album;
        const song = songMap.get(key);
        if (song) {
            song.count += 1;
            song.playedSec += playedSec;
            if (event.skipped) {
                song.skipped += 1;
            }
            if (event.completed) {
                song.completed += 1;
            }
            // 同一首歌的历史事件可能缺封面 / 专辑（老数据），后来的有效值补上
            if (!song.artwork && event.artwork) {
                song.artwork = event.artwork;
            }
            if (!song.album && albumName) {
                song.album = albumName;
            }
        } else {
            songMap.set(key, {
                platform: event.platform,
                musicId: event.musicId,
                title: event.title,
                artist: event.artist,
                album: albumName,
                artwork: event.artwork,
                count: 1,
                playedSec,
                skipped: event.skipped ? 1 : 0,
                completed: event.completed ? 1 : 0,
            });
        }

        // 歌手（拆多歌手）
        for (const name of splitArtists(event.artist)) {
            const artist = artistMap.get(name);
            if (artist) {
                artist.count += 1;
                artist.playedSec += playedSec;
                if (!artist.artwork && event.artwork) {
                    artist.artwork = event.artwork;
                }
            } else {
                artistMap.set(name, { name, count: 1, playedSec, artwork: event.artwork });
            }
        }

        // 专辑
        if (albumName) {
            const album = albumMap.get(albumName);
            if (album) {
                album.count += 1;
                album.playedSec += playedSec;
                if (!album.artwork && event.artwork) {
                    album.artwork = event.artwork;
                }
                if (!album.platform && event.platform) {
                    album.platform = event.platform;
                }
                if (!album.albumId && event.albumId) {
                    album.albumId = event.albumId;
                }
            } else {
                albumMap.set(albumName, {
                    name: albumName,
                    count: 1,
                    playedSec,
                    artwork: event.artwork,
                    artist: event.artist,
                    platform: event.platform,
                    albumId: event.albumId,
                });
            }
        }

        /**
         * 歌单：真实歌单（`sheet`）与推荐虚拟歌单（`recommend:daily` / `recommend:shuffle`）
         * 一起累计。返回 id 加 `recommend:` 前缀，避免和真实歌单 id 撞车；
         * 名称/封面由报告层统一补全（见 `report-singleton.sheetMeta`）。
         */
        const sheetKey =
            event.context === "sheet" && event.contextId
                ? event.contextId
                : event.context === "recommend" && event.contextId
                  ? `recommend:${event.contextId}`
                  : "";
        if (sheetKey) {
            const sheet = sheetMap.get(sheetKey);
            if (sheet) {
                sheet.count += 1;
                sheet.playedSec += playedSec;
                if (!sheet.artwork && event.artwork) {
                    sheet.artwork = event.artwork;
                }
            } else {
                sheetMap.set(sheetKey, {
                    id: sheetKey,
                    title: "",
                    count: 1,
                    playedSec,
                    artwork: event.artwork,
                });
            }
        }

        // 深夜 [0,5)
        if (hour >= ECHO.NIGHT_START_HOUR && hour < ECHO.NIGHT_END_HOUR) {
            const night = nightMap.get(key);
            if (night) {
                night.count += 1;
                night.playedSec += playedSec;
            } else {
                nightMap.set(key, {
                    platform: event.platform,
                    musicId: event.musicId,
                    title: event.title,
                    artist: event.artist,
                    count: 1,
                    playedSec,
                    skipped: 0,
                    completed: 0,
                });
            }
        }
    }

    const playCount = events.length;

    // ---- 1–5 ----
    const uniqueSongCount = songMap.size;
    const uniqueArtistCount = artistMap.size;
    const listeningDays = dayMap.size;

    // ---- 6–7 连续 / 断更 ----
    const dayOrdinals = [...dayMap.keys()].map((day) => dayOrdinal(day)).sort((a, b) => a - b);

    let longestStreakDays = 0;
    let streak = 0;
    for (let index = 0; index < dayOrdinals.length; index += 1) {
        streak = index > 0 && dayOrdinals[index] === dayOrdinals[index - 1] + 1 ? streak + 1 : 1;
        longestStreakDays = Math.max(longestStreakDays, streak);
    }

    let longestGapDays = 0;
    if (dayOrdinals.length > 0) {
        if (options.prevLastDay) {
            longestGapDays = Math.max(0, dayOrdinals[0] - dayOrdinal(options.prevLastDay) - 1);
        }
        for (let index = 1; index < dayOrdinals.length; index += 1) {
            longestGapDays = Math.max(longestGapDays, dayOrdinals[index] - dayOrdinals[index - 1] - 1);
        }
    }

    // ---- 8–9 峰值日 / 峰值时段 ----
    let peakDay: { date: string; count: number } | null = null;
    for (const [date, count] of dayMap) {
        if (!peakDay || count > peakDay.count || (count === peakDay.count && date < peakDay.date)) {
            peakDay = { date, count };
        }
    }

    let peakHour: { hour: number; count: number } | null = null;
    for (let hour = 0; hour < 24; hour += 1) {
        const count = hourHistogram[hour];
        if (count > 0 && (!peakHour || count > peakHour.count)) {
            peakHour = { hour, count };
        }
    }

    // ---- 10 专一度 ----
    const songList = [...songMap.entries()].map(([key, agg]) => ({ key, ...agg }));
    const byCount = [...songList].sort(compareStat);
    let focusSongCount = 0;
    if (playCount > 0) {
        let accumulated = 0;
        for (const item of byCount) {
            accumulated += item.count;
            focusSongCount += 1;
            if (accumulated >= playCount * ECHO.FOCUS_RATIO) {
                break;
            }
        }
    }

    // ---- 11 新发现 ----
    let discoveryCount = 0;
    if (options.firstSeenAt) {
        for (const [key, agg] of songMap) {
            const firstSeenAt = options.firstSeenAt(key);
            if (firstSeenAt !== undefined && firstSeenAt >= options.fromMs && firstSeenAt <= options.toMs) {
                discoveryCount += 1;
            }
            void agg;
        }
    }
    const newDiscovery: { count: number; ratio: number | null } = {
        count: discoveryCount,
        ratio: uniqueSongCount > 0 ? discoveryCount / uniqueSongCount : null,
    };

    // ---- 12 深夜之王 ----
    const nightList = [...nightMap.entries()].map(([key, agg]) => ({ key, ...agg })).sort(compareStat);
    const topNightSong: IEcho.ISongStat | null = nightList[0]
        ? { platform: nightList[0].platform, musicId: nightList[0].musicId, title: nightList[0].title, artist: nightList[0].artist, count: nightList[0].count }
        : null;

    // ---- 13 切走榜（≥ SKIP_MIN_PLAYS 次播放） ----
    const skipCandidates = songList
        .filter((item) => item.count >= ECHO.SKIP_MIN_PLAYS && item.skipped > 0)
        .sort((left, right) => {
            if (right.skipped !== left.skipped) {
                return right.skipped - left.skipped;
            }
            return compareStat(left, right);
        });
    const mostSkippedSong: IEcho.IEchoSkippedSong | null = skipCandidates[0]
        ? {
            platform: skipCandidates[0].platform,
            musicId: skipCandidates[0].musicId,
            title: skipCandidates[0].title,
            artist: skipCandidates[0].artist,
            // count = 被切走次数（历史语义保留）
            count: skipCandidates[0].skipped,
            // 原文案「听了 n 次, 只有 m 次听到最后」需要的两个数（一次性遍历顺手算好）
            playedTimes: skipCandidates[0].count,
            completedTimes: skipCandidates[0].completed,
        }
        : null;

    // ---- 14 单曲循环之王 ----
    const topLoopSong: IEcho.ISongStat | null = byCount[0]
        ? { platform: byCount[0].platform, musicId: byCount[0].musicId, title: byCount[0].title, artist: byCount[0].artist, count: byCount[0].count }
        : null;

    // ---- 15 完播率 ----
    const completionRate = playCount > 0 ? completedCount / playCount : null;

    // ---- 17 最长会话 ----
    let longestSessionSec = 0;
    for (const playedSec of sessionMap.values()) {
        longestSessionSec = Math.max(longestSessionSec, Math.round(playedSec));
    }

    // ---- 图表原料 ----
    const toSongStat = (agg: (typeof songList)[number]): IEcho.IEchoSongStat => ({
        platform: agg.platform,
        musicId: agg.musicId,
        title: agg.title,
        artist: agg.artist,
        count: agg.count,
        playedSec: Math.round(agg.playedSec),
        // 封面/专辑要一起带出去：回响页的 TOP 榜与舞台都靠它出图
        album: agg.album,
        artwork: agg.artwork,
    });

    const topSongs = byCount.slice(0, ECHO.TOP_SONG_LIMIT).map(toSongStat);

    const topArtists = [...artistMap.values()]
        .map((agg) => ({
            platform: "",
            musicId: "",
            title: "",
            artist: agg.name,
            count: agg.count,
            playedSec: Math.round(agg.playedSec),
            avgPlayedSec: agg.count > 0 ? agg.playedSec / agg.count : 0,
            artwork: agg.artwork,
        }))
        .sort((left, right) =>
            right.count !== left.count
                ? right.count - left.count
                : right.playedSec !== left.playedSec
                    ? right.playedSec - left.playedSec
                    : left.artist < right.artist
                        ? -1
                        : 1,
        )
        .slice(0, ECHO.TOP_ARTIST_LIMIT);

    const topAlbums = [...albumMap.values()]
        .map((agg) => ({
            platform: agg.platform ?? "",
            musicId: "",
            title: agg.name,
            /** 专辑名单独给一个字段：UI 用 `album` 判空/展示，`title` 留给通用榜单 */
            album: agg.name,
            albumId: agg.albumId,
            artist: agg.artist ?? "",
            count: agg.count,
            playedSec: Math.round(agg.playedSec),
            artwork: agg.artwork,
        }))
        .sort((left, right) =>
            right.count !== left.count
                ? right.count - left.count
                : right.playedSec !== left.playedSec
                    ? right.playedSec - left.playedSec
                    : left.title < right.title
                        ? -1
                        : 1,
        )
        .slice(0, ECHO.TOP_ALBUM_LIMIT);

    /** 常听歌单：按播放次数排序，名称/封面由报告层用 `sheets` 表补全 */
    const topSheets = [...sheetMap.values()]
        .sort((left, right) =>
            right.count !== left.count
                ? right.count - left.count
                : right.playedSec !== left.playedSec
                    ? right.playedSec - left.playedSec
                    : left.id < right.id
                        ? -1
                        : 1,
        )
        .slice(0, ECHO.TOP_SHEET_LIMIT)
        .map((agg) => ({
            id: agg.id,
            title: agg.title,
            artwork: agg.artwork,
            count: agg.count,
            playedSec: Math.round(agg.playedSec),
        }));

    const dailyHeatmap: Record<string, number> = {};
    for (const [date, count] of dayMap) {
        dailyHeatmap[date] = count;
    }

    return {
        range: options.range,
        period: options.period,
        generatedAt: options.now,
        eventCount: playCount,

        uniqueSongCount,
        playCount,
        totalPlayedSec: Math.round(totalPlayedSec),
        uniqueArtistCount,
        listeningDays,

        longestStreakDays,
        longestGapDays,
        peakDay,
        peakHour,
        focusSongCount,

        newDiscovery,
        topNightSong,
        mostSkippedSong,
        topLoopSong,
        completionRate,
        newFavoriteCount: options.newFavoriteCount ?? 0,
        longestSessionSec,

        hourHistogram,
        dailyHeatmap,
        topSongs,
        topArtists,
        topAlbums,
        topSheets,

        comparison: options.comparison ?? { kind: "first" },
    };
}

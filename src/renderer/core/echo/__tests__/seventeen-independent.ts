/**
 * @file T44 · 17 项指标的**独立实现**（只给单测对拍，不进生产 bundle）
 *
 * 唯一目的：用**另一套写法**算同一份数据，与生产实现 `metrics/seventeen.ts` 逐项比对。
 * 两套实现独立算、结果完全相等，才能证明算法对；如果只是把生产代码复制过来改个名字，
 * 那只能证明「两处写错得一样」。
 *
 * 写法差异（刻意）：
 * - 生产：一个 for 循环 + 增量 Map；
 * - 本文件：`filter / reduce / flatMap` + 数组排序，不做增量累加。
 */
import { splitArtists } from "@shared/platform-adapter/main/normalize";
import { ECHO } from "../consts";

/** 本地日期键 */
function dayKey(ms: number): string {
    const date = new Date(ms);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}

/** 日期键 → 天数序号 */
function ordinal(key: string): number {
    const parts = key.split("-");
    return Math.floor(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) / 86_400_000);
}

/** 统计排序（count desc → playedSec desc → key asc） */
function sortStats<T extends { count: number; playedSec: number }>(items: T[], keyOf: (item: T) => string): T[] {
    return [...items].sort((a, b) => {
        if (b.count !== a.count) {
            return b.count - a.count;
        }
        if (b.playedSec !== a.playedSec) {
            return b.playedSec - a.playedSec;
        }
        const ka = keyOf(a);
        const kb = keyOf(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}

/** 计算入参（与生产实现的 options 对齐） */
export interface IIndependentOptions {
    range: IEcho.EchoRange;
    period: string;
    now: number;
    fromMs: number;
    toMs: number;
    prevLastDay?: string;
    firstSeenAt?: (key: string) => number | undefined;
    newFavoriteCount?: number;
    comparison?: IEcho.IEchoComparison;
}

/**
 * 独立实现。
 *
 * @param events 事件
 * @param options 口径
 * @returns 报告
 */
export function computeIndependent(
    events: readonly IEcho.IPlayEvent[],
    options: IIndependentOptions,
): IEcho.IEchoStats {
    const playCount = events.length;
    const songKey = (event: IEcho.IPlayEvent): string => `${event.platform}:${event.musicId}`;
    const hourOf = (event: IEcho.IPlayEvent): number =>
        Number.isInteger(event.hour) ? event.hour : new Date(event.startedAt).getHours();

    // ---- 基础量（集合大小 / 求和，不做增量 Map）----
    const uniqueSongCount = new Set(events.map(songKey)).size;
    const totalPlayedSec = Math.round(events.reduce((sum, event) => sum + Math.max(0, event.playedSec || 0), 0));
    const uniqueArtistCount = new Set(events.flatMap((event) => splitArtists(event.artist))).size;

    const days = [...new Set(events.map((event) => dayKey(event.startedAt)))].sort();
    const listeningDays = days.length;
    const ordinals = days.map(ordinal);

    // ---- 连续 / 断更 ----
    let longestStreakDays = 0;
    let currentStreak = 0;
    ordinals.forEach((value, index) => {
        currentStreak = index > 0 && value === ordinals[index - 1] + 1 ? currentStreak + 1 : 1;
        longestStreakDays = Math.max(longestStreakDays, currentStreak);
    });

    const gaps: number[] = [];
    if (options.prevLastDay && ordinals.length > 0) {
        gaps.push(ordinals[0] - ordinal(options.prevLastDay) - 1);
    }
    ordinals.slice(1).forEach((value, index) => {
        gaps.push(value - ordinals[index] - 1);
    });
    const longestGapDays = gaps.length > 0 ? Math.max(0, ...gaps) : 0;

    // ---- 峰值日 / 峰值时段 ----
    const dayCounts = new Map<string, number>();
    events.forEach((event) => {
        const key = dayKey(event.startedAt);
        dayCounts.set(key, (dayCounts.get(key) ?? 0) + 1);
    });
    let peakDay: { date: string; count: number } | null = null;
    [...dayCounts.keys()].sort().forEach((date) => {
        const count = dayCounts.get(date) ?? 0;
        if (!peakDay || count > peakDay.count) {
            peakDay = { date, count };
        }
    });

    const hourHistogram = Array.from({ length: 24 }, (_unused, hour) =>
        events.filter((event) => hourOf(event) === hour).length,
    );
    let peakHour: { hour: number; count: number } | null = null;
    hourHistogram.forEach((count, hour) => {
        if (count > 0 && (!peakHour || count > peakHour.count)) {
            peakHour = { hour, count };
        }
    });

    // ---- 曲目聚合（filter + reduce，非增量）----
    const songKeys = [...new Set(events.map(songKey))];
    const songAggs = songKeys.map((key) => {
        const list = events.filter((event) => songKey(event) === key);
        const first = list[0];
        return {
            key,
            platform: first.platform,
            musicId: first.musicId,
            title: first.title,
            artist: first.artist,
            // 历史事件可能缺封面/专辑：取组内第一条有值的（与生产实现一致）
            album: list.map((event) => (event as unknown as { album?: string }).album).find(Boolean),
            artwork: list.map((event) => event.artwork).find(Boolean),
            count: list.length,
            playedSec: list.reduce((sum, event) => sum + Math.max(0, event.playedSec || 0), 0),
            skipped: list.filter((event) => event.skipped).length,
            completed: list.filter((event) => event.completed).length,
        };
    });
    const sortedSongs = sortStats(songAggs, (item) => item.key);

    // ---- 专一度 ----
    let focusSongCount = 0;
    if (playCount > 0) {
        let accumulated = 0;
        for (const item of sortedSongs) {
            accumulated += item.count;
            focusSongCount += 1;
            if (accumulated >= playCount * ECHO.FOCUS_RATIO) {
                break;
            }
        }
    }

    // ---- 新发现 ----
    let discovery = 0;
    if (options.firstSeenAt) {
        for (const key of songKeys) {
            const firstSeenAt = options.firstSeenAt(key);
            if (firstSeenAt !== undefined && firstSeenAt >= options.fromMs && firstSeenAt <= options.toMs) {
                discovery += 1;
            }
        }
    }

    // ---- 深夜 ----
    const nightAggs = songKeys
        .map((key) => {
            const list = events.filter(
                (event) =>
                    songKey(event) === key &&
                    hourOf(event) >= ECHO.NIGHT_START_HOUR &&
                    hourOf(event) < ECHO.NIGHT_END_HOUR,
            );
            if (list.length === 0) {
                return null;
            }
            const first = list[0];
            return {
                key,
                platform: first.platform,
                musicId: first.musicId,
                title: first.title,
                artist: first.artist,
                count: list.length,
                playedSec: list.reduce((sum, event) => sum + Math.max(0, event.playedSec || 0), 0),
            };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
    const nightSorted = sortStats(nightAggs, (item) => item.key);

    // ---- 切走榜 ----
    const skipCandidates = songAggs
        .filter((item) => item.count >= ECHO.SKIP_MIN_PLAYS && item.skipped > 0)
        .sort((a, b) => (b.skipped !== a.skipped ? b.skipped - a.skipped : 0));

    // ---- 歌手 / 专辑 ----
    const artistNames = [...new Set(events.flatMap((event) => splitArtists(event.artist)))];
    const artistAggs = artistNames.map((name) => {
        const list = events.filter((event) => splitArtists(event.artist).includes(name));
        return {
            artist: name,
            count: list.length,
            playedSec: list.reduce((sum, event) => sum + Math.max(0, event.playedSec || 0), 0),
            artwork: list.map((event) => event.artwork).find(Boolean),
        };
    });
    const artistSorted = sortStats(artistAggs, (item) => item.artist);

    const albumNames = [
        ...new Set(
            events
                .map((event) => (event as unknown as { album?: string }).album)
                .filter((name): name is string => Boolean(name)),
        ),
    ];
    const albumAggs = albumNames.map((name) => {
        const list = events.filter((event) => (event as unknown as { album?: string }).album === name);
        return {
            title: name,
            artist: list[0]?.artist ?? "",
            count: list.length,
            playedSec: list.reduce((sum, event) => sum + Math.max(0, event.playedSec || 0), 0),
            artwork: list.find((event) => Boolean(event.artwork))?.artwork,
        };
    });
    const albumSorted = sortStats(albumAggs, (item) => item.title);

    // ---- 常听歌单（按 contextId 聚合）----
    const sheetIds = [
        ...new Set(
            events
                .filter((event) => event.context === "sheet" && event.contextId)
                .map((event) => event.contextId as string),
        ),
    ];
    const sheetAggs = sheetIds.map((id) => {
        const list = events.filter((event) => event.context === "sheet" && event.contextId === id);
        return {
            id,
            title: "",
            artwork: list.map((event) => event.artwork).find(Boolean),
            count: list.length,
            playedSec: list.reduce((sum, event) => sum + Math.max(0, event.playedSec || 0), 0),
        };
    });
    const sheetSorted = sortStats(sheetAggs, (item) => item.id);

    // ---- 会话 ----
    const sessionIds = [...new Set(events.map((event) => event.sessionId ?? ""))];
    const longestSessionSec = sessionIds.reduce((max, id) => {
        const sum = events
            .filter((event) => (event.sessionId ?? "") === id)
            .reduce((total, event) => total + Math.max(0, event.playedSec || 0), 0);
        return Math.max(max, Math.round(sum));
    }, 0);

    const completedCount = events.filter((event) => event.completed).length;

    return {
        range: options.range,
        period: options.period,
        generatedAt: options.now,
        eventCount: playCount,

        uniqueSongCount,
        playCount,
        totalPlayedSec,
        uniqueArtistCount,
        listeningDays,

        longestStreakDays,
        longestGapDays,
        peakDay,
        peakHour,
        focusSongCount,

        newDiscovery: {
            count: discovery,
            ratio: uniqueSongCount > 0 ? discovery / uniqueSongCount : null,
        },
        topNightSong: nightSorted[0]
            ? {
                platform: nightSorted[0].platform,
                musicId: nightSorted[0].musicId,
                title: nightSorted[0].title,
                artist: nightSorted[0].artist,
                count: nightSorted[0].count,
            }
            : null,
        mostSkippedSong: skipCandidates[0]
            ? {
                platform: skipCandidates[0].platform,
                musicId: skipCandidates[0].musicId,
                title: skipCandidates[0].title,
                artist: skipCandidates[0].artist,
                count: skipCandidates[0].skipped,
                playedTimes: skipCandidates[0].count,
                completedTimes: skipCandidates[0].completed,
            }
            : null,
        topLoopSong: sortedSongs[0]
            ? {
                platform: sortedSongs[0].platform,
                musicId: sortedSongs[0].musicId,
                title: sortedSongs[0].title,
                artist: sortedSongs[0].artist,
                count: sortedSongs[0].count,
            }
            : null,
        completionRate: playCount > 0 ? completedCount / playCount : null,
        newFavoriteCount: options.newFavoriteCount ?? 0,
        longestSessionSec,

        hourHistogram,
        dailyHeatmap: Object.fromEntries(dayCounts),
        topSongs: sortedSongs.slice(0, ECHO.TOP_SONG_LIMIT).map((item) => ({
            platform: item.platform,
            musicId: item.musicId,
            title: item.title,
            artist: item.artist,
            count: item.count,
            playedSec: Math.round(item.playedSec),
            album: item.album,
            artwork: item.artwork,
        })),
        topArtists: artistSorted.slice(0, ECHO.TOP_ARTIST_LIMIT).map((item) => ({
            platform: "",
            musicId: "",
            title: "",
            artist: item.artist,
            count: item.count,
            playedSec: Math.round(item.playedSec),
            avgPlayedSec: item.count > 0 ? item.playedSec / item.count : 0,
            artwork: item.artwork,
        })),
        topAlbums: albumSorted.slice(0, ECHO.TOP_ALBUM_LIMIT).map((item) => ({
            platform: "",
            musicId: "",
            title: item.title,
            artist: item.artist,
            count: item.count,
            playedSec: Math.round(item.playedSec),
            artwork: item.artwork,
        })),
        topSheets: sheetSorted.slice(0, ECHO.TOP_SHEET_LIMIT).map((item) => ({
            id: item.id,
            title: item.title,
            artwork: item.artwork,
            count: item.count,
            playedSec: Math.round(item.playedSec),
        })),

        comparison: options.comparison ?? { kind: "first" },
    };
}

/**
 * @file renderer/components/VersionFinder/search-candidates.ts
 * @description
 * 「查找其它版本」的**纯逻辑**：关键词构造、六平台结果聚合、时长过滤、匹配级别占位。
 *
 * 这里不碰 React / IPC / 播放器，全部是可直接单测的函数；
 * 组件只负责把结果渲染出来、把点击转成命令。
 */

import type { IPlatformSearchResult, IRemoteSong, SheetPlatform } from "@shared/platform-adapter/main/types";

/** 六个平台全搜（与产品的「六个平台」口径一致，顺序仅用于展示优先级） */
export const VERSION_FINDER_PLATFORMS: SheetPlatform[] = ["wy", "tx", "kg", "kw", "qishui", "bodian"];

/** 匹配级别（R5 先占位，R3 会接真正的弱匹配打分） */
export type VersionMatchLevel = "strong" | "weak" | "unknown";

/**
 * 判断任意值是否是合法的匹配级别。
 *
 * 用途：R3 可能会把真实匹配级别直接挂在候选歌曲上（`matchLevel` 字段）。
 * 这里优先**透传**它；没有 / 不合法时才走本文件的占位规则。
 * **不硬编码** —— R3 接入后无需改这里，只要字段名是 `matchLevel` 且取值在三档内。
 */
export function isVersionMatchLevel(value: unknown): value is VersionMatchLevel {
    return value === "strong" || value === "weak" || value === "unknown";
}

/** 从候选歌曲上读取上游给出的匹配级别（如果有） */
export function readUpstreamMatchLevel(song: IRemoteSong): VersionMatchLevel | null {
    const raw = (song as unknown as { matchLevel?: unknown }).matchLevel;
    return isVersionMatchLevel(raw) ? raw : null;
}

/** 一个候选版本 */
export interface IVersionCandidate {
    /** 平台原始歌曲（含 `$raw`，取址 / 歌词需要） */
    song: IRemoteSong;
    /** 平台 key（与 `song.platform` 相同，冗余出来便于渲染） */
    platform: SheetPlatform;
    /** 匹配级别 */
    matchLevel: VersionMatchLevel;
    /** 与原曲的时长差（秒）；任一侧缺时长时为 `null` */
    durationDelta: number | null;
}

/** 时长差超过该值视为「明显异常」，直接过滤（秒） */
export const MAX_DURATION_DELTA_SECONDS = 30;

/** 搜索关键词：精确版（歌名 + 第一位歌手）与回退版（歌名） */
export interface IVersionSearchKeywords {
    /** 歌名 + 第一位歌手 */
    precise: string;
    /** 只有歌名（无结果时重试一次） */
    fallback: string;
}

/** 文本归一化：全半角、大小写、常见标点与空白统一，便于跨平台比较 */
export function normalizeSongText(text: string | undefined | null): string {
    if (!text) {
        return "";
    }
    return text
        .normalize("NFKC")
        .toLowerCase()
        // 括号里常是「Live / 伴奏 / remaster」之类版本后缀，比较时忽略（保留原文给用户看）
        .replace(/[（(【\[].*?[)）】\]]/g, " ")
        .replace(/[\s·・,，.。!！?？'"“”‘’\-—_/\\|:：;；]+/g, "")
        .trim();
}

/** 歌手串拆成数组（平台用 `/` 或 `、` 分隔） */
export function splitArtists(artist: string | undefined | null): string[] {
    if (!artist) {
        return [];
    }
    return artist
        .split(/[/、,，&]/)
        .map((item) => normalizeSongText(item))
        .filter(Boolean);
}

/**
 * 构造搜索关键词。
 *
 * 产品口径：先「歌名 + 第一位歌手」，无结果再用「歌名」重试一次。
 */
export function buildSearchKeywords(item: IMusic.IMusicItem): IVersionSearchKeywords {
    const title = (item.title ?? "").trim();
    const artists = (item.artist ?? "")
        .split(/[/、,，&]/)
        .map((part) => part.trim())
        .filter(Boolean);
    const firstArtist = artists[0] ?? "";
    const precise = [title, firstArtist].filter(Boolean).join(" ").trim();
    return {
        precise: precise || title,
        fallback: title,
    };
}

/**
 * 计算匹配级别（占位实现）。
 *
 * - `strong`：归一化歌名一致 + 至少一位歌手重合；
 * - `weak`：归一化歌名一致但歌手对不上，或歌名互相包含（长度 ≥ 2）；
 * - `unknown`：其余。
 *
 * R3 会把这里换成真正的弱匹配打分；**接口保持返回三档**，避免组件跟着改。
 */
export function resolveMatchLevel(
    original: IMusic.IMusicItem,
    candidate: IMusic.IMusicItem,
): VersionMatchLevel {
    const originalTitle = normalizeSongText(original.title);
    const candidateTitle = normalizeSongText(candidate.title);
    if (!originalTitle || !candidateTitle) {
        return "unknown";
    }
    const titleEqual = originalTitle === candidateTitle;
    const titleContains =
        !titleEqual &&
        originalTitle.length >= 2 &&
        candidateTitle.length >= 2 &&
        (originalTitle.includes(candidateTitle) || candidateTitle.includes(originalTitle));

    if (titleEqual || titleContains) {
        const originalArtists = splitArtists(original.artist);
        const candidateArtists = splitArtists(candidate.artist);
        const artistHit =
            originalArtists.length > 0 &&
            candidateArtists.length > 0 &&
            originalArtists.some((artist) => candidateArtists.includes(artist));
        if (titleEqual && artistHit) {
            return "strong";
        }
        return "weak";
    }
    return "unknown";
}

/** 时长差（秒）；任一侧缺时长返回 `null` */
export function durationDeltaOf(
    original: IMusic.IMusicItem,
    candidate: IMusic.IMusicItem,
): number | null {
    const left = typeof original.duration === "number" && original.duration > 0 ? original.duration : null;
    const right =
        typeof candidate.duration === "number" && candidate.duration > 0 ? candidate.duration : null;
    if (left === null || right === null) {
        return null;
    }
    return Math.abs(left - right);
}

const MATCH_LEVEL_ORDER: Record<VersionMatchLevel, number> = {
    strong: 0,
    weak: 1,
    unknown: 2,
};

/**
 * 把六平台的搜索结果聚合成候选列表。
 *
 * - 同平台同 id 去重（一次搜索多个结果批次时会重复）；
 * - 排除当前歌曲自身（同 `platform` + `id`）；
 * - 过滤时长差 > 30s 的明显异常；缺时长的候选保留（不拿缺失当异常）；
 * - 排序：匹配级别优先，其次时长差小者优先。
 *
 * @param original 当前歌曲（搜索关键词与比较基准）
 * @param results 各平台搜索结果（可以只包含成功平台）
 */
export function aggregateVersionCandidates(
    original: IMusic.IMusicItem,
    results: readonly IPlatformSearchResult[],
): IVersionCandidate[] {
    const originalKey = `${original.platform}:${original.id}`;
    const seen = new Set<string>();
    const candidates: IVersionCandidate[] = [];

    for (const result of results) {
        for (const song of result.songs ?? []) {
            if (!song || !song.platform || !song.id) {
                continue;
            }
            const key = `${song.platform}:${song.id}`;
            if (key === originalKey || seen.has(key)) {
                continue;
            }
            seen.add(key);

            const delta = durationDeltaOf(original, song);
            if (delta !== null && delta > MAX_DURATION_DELTA_SECONDS) {
                continue;
            }
            candidates.push({
                song,
                platform: song.platform,
                // R3 若已在候选上给出真实匹配级别则透传；否则用本地占位规则
                matchLevel: readUpstreamMatchLevel(song) ?? resolveMatchLevel(original, song),
                durationDelta: delta,
            });
        }
    }

    return candidates.sort((left, right) => {
        const levelGap = MATCH_LEVEL_ORDER[left.matchLevel] - MATCH_LEVEL_ORDER[right.matchLevel];
        if (levelGap !== 0) {
            return levelGap;
        }
        const leftDelta = left.durationDelta ?? Number.POSITIVE_INFINITY;
        const rightDelta = right.durationDelta ?? Number.POSITIVE_INFINITY;
        return leftDelta - rightDelta;
    });
}

/**
 * 判断某平台当前是否**有可用音源**（能否试听）。
 *
 * 判据刻意保守：必须存在一个**已启用**且声明支持 `musicUrl` 的源，
 * 并且源 key 与候选平台一致。没有源时不给「试听」按钮，避免点了才发现没地址。
 *
 * @param platform 候选平台
 * @param sources 音源列表（`useAllSources()` 的返回值）
 */
export function canPreviewPlatform(
    platform: string,
    sources: readonly ISource.IScriptSource[],
): boolean {
    return sources.some(
        (source) =>
            source.enabled &&
            source.sourceKey === platform &&
            Array.isArray(source.actions) &&
            source.actions.includes("musicUrl"),
    );
}
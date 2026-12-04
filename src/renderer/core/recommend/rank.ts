/**
 * @file renderer/core/recommend/rank.ts
 * @description
 * 出队排序：把候选池变成「一批有节奏的歌曲」。
 *
 * ## 为什么不是「按权重降序」
 *
 * 降序的结果是**每次都推同样那几个人**：用户刷三次，三次都是周杰伦前三首，
 * 第二周就再也不想点开这个页面了。
 * 所以核心是**加权随机**：常听的歌手出场概率更高，但顺序不确定。
 *
 * ## 三条约束（都不与加权随机冲突，冲突时按顺序放宽）
 *
 * 1. **同一歌手最多连出 2 首**：防止刷成单曲循环；
 * 2. **同一平台最多连出 2 首**：防止「前 10 首全是网易云」（跨平台打散）；
 * 3. 放宽顺序：先放松平台 → 再放松歌手 → 最后才允许任何剩余项。
 *    宁可出现 3 首同平台，也不要在最后几首时空着不填。
 *
 * ## 权重的地板
 *
 * 不在画像里的歌手权重是 0，加权抽样会**永久排除**他们 —— 候选池会越刷越窄。
 * 所以每首歌的代表权重有 `REC.WEIGHT_FLOOR` 的地板（见 `weight.representativeWeight`）。
 */

import { getNormKey, splitArtists } from "@shared/platform-adapter/main/normalize";
import { REC } from "./consts";
import { songKey } from "./keys";
import { representativeWeight, weightedPickIndex } from "./weight";

/** 排序参数 */
export interface IRankOptions {
    /** 要取多少首 */
    size: number;
    /** 歌手 → 权重（0~1，来自画像） */
    artistWeightOf: (name: string) => number;
    /** 随机源（`[0,1)`，单测注入以获得确定结果） */
    random?: () => number;
    /** 同一歌手最多连出几首（默认 2） */
    maxConsecutiveArtist?: number;
    /** 同一平台最多连出几首（默认 2） */
    maxConsecutivePlatform?: number;
}

/** 候选的预计算形态（权重与歌手集只算一次） */
interface IRankItem {
    song: IMusic.IMusicItem;
    key: string;
    platform: string;
    artists: string[];
    weight: number;
}

/**
 * 预计算每首歌的权重与歌手集合（`splitArtists` 每首歌只跑一次）。
 *
 * 去重口径（两道）：
 * 1. `platform + id` 完全相同的直接丢；
 * 2. **同平台 + 归一化键相同**（`歌名|歌手`，去掉 `(Live)` / `(Cover)` / 大小写差异）
 *    的也丢 —— 实测同一首歌在同一个平台会以两个 id 返回
 *    （`Crawl Outta Love (Lambert Piano Cover)` 就出现过两次），
 *    刷歌队列里连着播两遍的观感极差。
 *
 * 跨平台同曲**不去重**：不同音源的可播性不同，留一条备用是合理的（真播不出来还有另一条）。
 *
 * @param songs 候选
 * @param artistWeightOf 歌手权重
 * @returns 排序项
 */
function prepare(songs: readonly IMusic.IMusicItem[], artistWeightOf: (name: string) => number): IRankItem[] {
    const items: IRankItem[] = [];
    const seen = new Set<string>();
    const seenNorm = new Set<string>();
    for (const song of songs) {
        const platform = song?.platform ?? "";
        const musicId = String(song?.id ?? "");
        if (!platform || !musicId) {
            continue;
        }
        const key = songKey(platform, musicId);
        if (seen.has(key)) {
            continue;
        }
        const normKey = `${platform}::${getNormKey(song?.title ?? "", song?.artist ?? "")}`;
        if (seenNorm.has(normKey)) {
            continue;
        }
        seen.add(key);
        seenNorm.add(normKey);
        items.push({
            song,
            key,
            platform,
            artists: splitArtists(song?.artist ?? ""),
            weight: representativeWeight(song?.artist ?? "", artistWeightOf),
        });
    }
    return items;
}

/**
 * 末尾连续同值计数（用于「最多连出 N 首」的判定）。
 *
 * @param picked 已出队的项
 * @param read 取值器
 * @returns 末尾连续相同值的数量
 */
function trailingRun<T>(picked: readonly IRankItem[], read: (item: IRankItem) => T): number {
    if (picked.length === 0) {
        return 0;
    }
    const last = read(picked[picked.length - 1]);
    let run = 0;
    for (let index = picked.length - 1; index >= 0; index -= 1) {
        if (read(picked[index]) !== last) {
            break;
        }
        run += 1;
    }
    return run;
}

/**
 * 从候选里挑一批（**加权随机 + 三条约束**）。
 *
 * @param songs 候选（可含重复，会按 `platform|id` 去重）
 * @param options 参数
 * @returns 出队顺序的歌曲（长度 ≤ `size`，池子不够时有几首给几首）
 */
export function rankSongs(
    songs: readonly IMusic.IMusicItem[],
    options: IRankOptions,
): IMusic.IMusicItem[] {
    const random = options.random ?? Math.random;
    const maxArtistRun = Math.max(1, options.maxConsecutiveArtist ?? REC.MAX_CONSECUTIVE_ARTIST);
    const maxPlatformRun = Math.max(1, options.maxConsecutivePlatform ?? REC.MAX_CONSECUTIVE_PLATFORM);
    const size = Math.max(0, Math.floor(options.size) || 0);

    const pool = prepare(songs, options.artistWeightOf);
    const picked: IRankItem[] = [];
    const pickedKeys = new Set<string>();

    /**
     * 歌手连出计数：取「末尾连续出现的**任一**歌手」的连续长度。
     *
     * 为什么不按单个歌手全局计数：需求是「不要连出 3 首同一个人的歌」，
     * 而不是「一首歌最多出现 2 次」。全局计数会把 `周杰伦` 在 30 首里
     * 限死在 2 首，恰好违背「常听的更常出现」。
     */
    const artistRun = (candidate: IRankItem): number => {
        let worst = 0;
        for (const name of candidate.artists) {
            let run = 0;
            for (let index = picked.length - 1; index >= 0; index -= 1) {
                if (!picked[index].artists.includes(name)) {
                    break;
                }
                run += 1;
            }
            worst = Math.max(worst, run);
        }
        return worst;
    };

    while (picked.length < size) {
        const remaining = pool.filter((item) => !pickedKeys.has(item.key));
        if (remaining.length === 0) {
            break;
        }

        const platformRunNow = trailingRun(picked, (item) => item.platform);
        const lastPlatform = picked[picked.length - 1]?.platform;

        // 约束等级从紧到松，取第一个「还有候选」的档
        const tiers: Array<(item: IRankItem) => boolean> = [
            // ① 歌手与平台都不超上限
            (item) =>
                artistRun(item) < maxArtistRun &&
                (item.platform !== lastPlatform || platformRunNow < maxPlatformRun),
            // ② 只卡歌手（放弃平台打散 —— 跨平台打散是锦上添花，不是硬约束）
            (item) => artistRun(item) < maxArtistRun,
            // ③ 只卡平台（放弃歌手连出）
            (item) => item.platform !== lastPlatform || platformRunNow < maxPlatformRun,
            // ④ 全放开（宁可乱一点也不要空着不填）
            () => true,
        ];

        let eligible = remaining;
        for (const accept of tiers) {
            const filtered = remaining.filter(accept);
            if (filtered.length > 0) {
                eligible = filtered;
                break;
            }
        }

        const index = weightedPickIndex(eligible, (item) => item.weight, random);
        if (index < 0) {
            break;
        }
        const chosen = eligible[index];
        picked.push(chosen);
        pickedKeys.add(chosen.key);
    }

    return picked.map((item) => item.song);
}

/**
 * 统计出队的平台分布（探针/调试用）。
 *
 * @param songs 出队结果
 * @returns 平台 → 条数
 */
export function countByPlatform(songs: readonly IMusic.IMusicItem[]): Record<string, number> {
    const record: Record<string, number> = {};
    for (const song of songs) {
        const platform = song?.platform ?? "unknown";
        record[platform] = (record[platform] ?? 0) + 1;
    }
    return record;
}

/**
 * 统计出队的歌手分布（按 `splitArtists` 拆分；一首歌算给它的每个歌手，探针用）。
 *
 * @param songs 出队结果
 * @returns 歌手 → 条数（降序）
 */
export function countByArtist(songs: readonly IMusic.IMusicItem[]): Array<[string, number]> {
    const record = new Map<string, number>();
    for (const song of songs) {
        for (const name of splitArtists(song?.artist ?? "")) {
            record.set(name, (record.get(name) ?? 0) + 1);
        }
    }
    return [...record.entries()].sort((left, right) =>
        right[1] !== left[1] ? right[1] - left[1] : left[0] < right[0] ? -1 : 1,
    );
}

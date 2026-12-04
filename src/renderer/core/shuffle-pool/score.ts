/**
 * @file renderer/core/shuffle-pool/score.ts
 * @description
 * 池内歌曲打分与出池（**纯函数**，随机源可注入，单测完全确定）。
 *
 * ## 打分口径
 *
 * `score = Σ tagWeights[tag]`（权重可为负）。含义是「这首歌落在几个我喜欢的标签里」：
 * - 一首「华语(+1.8) 摇滚(+0.9)」的歌得 2.7；
 * - 一首「华语(+1.8) 说唱(-1.2)」的歌得 0.6 —— 混合口味自然被压低而不是一刀切掉。
 *
 * 为什么不用「标签命中率」或「加权平均」：歌带几个标签是**抓取偶然**（出现在
 * 三个标签的歌单里就带三个），平均会把偶然性放大成排序；求和只惩罚/奖励方向。
 *
 * ## 为什么要加 ±5% 抖动
 *
 * 完全确定性的排序会让用户每次刷到**同一批歌的同一个顺序**（尤其在池子还小的时候）。
 * 抖动幅度必须远小于权重差（一首 +2.7 的歌不该输给 +0.1 的歌），
 * 所以取相对值的 5%，并给一个绝对值下限 1 —— 否则「所有标签权重都是 0」的
 * 冷启动阶段抖动恒为 0，顺序会退化成入库顺序。
 */

import { songKeyOf } from "@renderer/core/recommend/keys";
import { POOL } from "./consts";
import type { IPoolSongRow } from "./types";

/** 池内候选（带分数与标签，便于调用方展示「为什么推这首」） */
export interface IScoredSong {
    song: IMusic.IMusicItem;
    score: number;
    tags: string[];
}

/**
 * 打分 + 过滤 + 排序。
 *
 * 过滤规则（顺序即优先级）：
 * 1. `state === "disliked"` → 直接排除（用户点过不喜欢，不再出现）；
 * 2. `exclude` 命中 → 排除（收藏 / 播放历史 / 上一批已推过的）；
 * 3. 缺 id / 歌名的行 → 排除（脏数据不该进播放队列）。
 *
 * @param rows 池内歌曲行
 * @param tagWeights 标签键 → 权重
 * @param exclude 已排除歌曲键（`songKeyOf` 口径）
 * @param random 随机源（`[0,1)`，单测注入以获得确定结果）
 * @returns 按分数降序的候选
 */
export function scorePoolSongs(
    rows: readonly IPoolSongRow[],
    tagWeights: ReadonlyMap<string, number>,
    exclude: ReadonlySet<string>,
    random: () => number = Math.random,
): IScoredSong[] {
    const out: IScoredSong[] = [];
    for (const row of rows ?? []) {
        if (!row || !row.key || row.state === "disliked") {
            continue;
        }
        if (exclude?.has(row.key)) {
            continue;
        }
        const song = row.song;
        const musicId = song?.musicId ?? song?.id;
        if (!song || !song.platform || !musicId) {
            continue;
        }
        let base = 0;
        for (const tag of row.tags ?? []) {
            const weight = tagWeights?.get(tag);
            if (Number.isFinite(weight)) {
                base += weight as number;
            }
        }
        // 抖动幅度：相对值的 5%，但下限是 5% * 1（见文件头「为什么加抖动」）
        const span = POOL.JITTER_RATIO * Math.max(1, Math.abs(base));
        const score = base + (random() * 2 - 1) * span;
        out.push({ song, score, tags: [...(row.tags ?? [])] });
    }

    out.sort((a, b) => {
        if (b.score !== a.score) {
            return b.score - a.score;
        }
        // 同分时按键升序：抖动是随机的，但**同分同序**保证单测可复现
        const ka = songKeyOf(a.song);
        const kb = songKeyOf(b.song);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return out;
}

/**
 * 按「歌手 / 平台数量上限」出池。
 *
 * 放宽顺序（宁可最后补满，也不要凑不够）：
 * 1. 每个歌手最多 `maxPerArtist` 首（默认 1）、每个平台最多 `maxPerPlatform` 首、
 *    **同一平台最多连出 `MAX_CONSECUTIVE_PLATFORM` 首**；
 * 2. 歌手放宽到 2，平台两个上限**都不放宽**；
 * 3. 连出上限放开（同平台占比已经受控，没必要再卡顺序）；
 * 4. 平台占比上限也放开（池子里某个平台就是没货了，不能再死守）；
 * 5. 全部放开，按分数补满。
 *
 * 为什么要平台上限：实测权重最高的标签集中在 QQ，`pick(100)` 前 15 首全是 tx、
 * 一批 30 首里 24 首来自 QQ —— 用户收藏横跨两个平台，这种倾斜会让人觉得
 * 「另一个平台白收藏了」。平台和歌手是两种不同的「同质化」，要分别压。
 *
 * 为什么**两个**平台约束都要：
 * - **占比上限**管「一批里某一家的总量」；
 * - **连出上限**管「开头连着几首同一家」—— 实测 `pick(100)` 总量 55 tx / 45 wy
 *   本来就没超 60% 的占比线，所以占比上限一次都不会触发，但前 15 首仍然全是 tx
 *   （tag 权重跨平台求和，粗粒度标签把 tx 歌整体顶到最前）。只有连出上限能治这个。
 *
 * ⚠️ 加了连出上限后，输出顺序**不再是严格按分数降序**：为了不连着出 3 首同平台，
 * 偶尔会让分数略低的一首提前。分数本身不变（`IScoredSong.score` 原样保留）。
 *
 * 同一歌手的判定用 `song.artist` **原串**：多歌手暂不拆分
 * （`"周杰伦/费玉清"` 与 `"周杰伦"` 视为两个不同歌手）。
 * 拆分会把「合唱」误判成主歌手独占名额，反而更容易出现同歌手连出。
 *
 * @param scored 已打分排序的候选
 * @param limit 要几首
 * @param maxPerArtist 每个歌手的初始上限（默认 1）
 * @param maxPerPlatform 每个平台的初始上限（缺省 = `ceil(limit × 0.6)`）
 * @returns 歌曲列表（顺序即出池顺序）
 */
export function pickWithArtistCap(
    scored: readonly IScoredSong[],
    limit: number,
    maxPerArtist: number = POOL.ARTIST_CAP_START,
    maxPerPlatform?: number,
): IMusic.IMusicItem[] {
    const target = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 0));
    if (target === 0) {
        return [];
    }
    const picked: IMusic.IMusicItem[] = [];
    const pickedKeys = new Set<string>();
    const artistCount = new Map<string, number>();
    const platformCount = new Map<string, number>();
    const startCap = Math.max(1, Math.floor(maxPerArtist));
    const platformCap = Math.max(
        1,
        Math.floor(
            Number.isFinite(maxPerPlatform)
                ? (maxPerPlatform as number)
                : Math.ceil(target * POOL.PLATFORM_CAP_RATIO),
        ),
    );
    /**
     * 五段放宽。`seenPass` 去重：`maxPerArtist` 本来就 ≥2 时前两段完全一样，
     * 不跳过会白扫一遍（池子几千首，扫一遍不是零成本）。
     */
    const runCap = Math.max(1, Math.floor(POOL.MAX_CONSECUTIVE_PLATFORM));
    const passes: Array<{ artist: number; platform: number; run: number }> = [
        { artist: startCap, platform: platformCap, run: runCap },
        { artist: Math.max(startCap, 2), platform: platformCap, run: runCap },
        // 连出上限先放开：占比已经受控，没必要为了顺序把候选饿死
        { artist: Math.max(startCap, 2), platform: platformCap, run: Number.POSITIVE_INFINITY },
        {
            artist: Math.max(startCap, 2),
            platform: Number.POSITIVE_INFINITY,
            run: Number.POSITIVE_INFINITY,
        },
        {
            artist: Number.POSITIVE_INFINITY,
            platform: Number.POSITIVE_INFINITY,
            run: Number.POSITIVE_INFINITY,
        },
    ];
    const seenPass = new Set<string>();

    /** 当前输出末尾的同平台连出长度 */
    let tailPlatform = "";
    let tailRun = 0;

    for (const pass of passes) {
        const signature = `${pass.artist}|${pass.platform}|${pass.run}`;
        if (seenPass.has(signature)) {
            continue;
        }
        seenPass.add(signature);
        for (const item of scored ?? []) {
            if (picked.length >= target) {
                return picked;
            }
            const key = songKeyOf(item.song);
            if (pickedKeys.has(key)) {
                continue;
            }
            const artist = item.song?.artist ?? "";
            const used = artistCount.get(artist) ?? 0;
            if (used >= pass.artist) {
                continue;
            }
            const platform = item.song?.platform ?? "";
            if ((platformCount.get(platform) ?? 0) >= pass.platform) {
                continue;
            }
            // 连出上限：已经连着出了 pass.run 首同一平台，这一首先让后面的人上
            if (platform === tailPlatform && tailRun >= pass.run) {
                continue;
            }
            pickedKeys.add(key);
            artistCount.set(artist, used + 1);
            platformCount.set(platform, (platformCount.get(platform) ?? 0) + 1);
            if (platform === tailPlatform) {
                tailRun += 1;
            } else {
                tailPlatform = platform;
                tailRun = 1;
            }
            picked.push(item.song);
        }
    }
    return picked;
}

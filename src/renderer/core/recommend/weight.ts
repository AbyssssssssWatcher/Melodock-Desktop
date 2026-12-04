/**
 * @file renderer/core/recommend/weight.ts
 * @description
 * 权重数学与加权抽样（**纯函数，单测的主战场**）。
 *
 * ## 三个口径（对应 PRD 里用户问的三件事）
 *
 * 1. 「最常听的歌占了多少次播放」→ `raw = count / totalPlays`；
 * 2. 「最常听的歌手占了多少次播放」→ 同上，但歌手要按 `splitArtists` 拆分后计数；
 * 3. 「点过不喜欢的歌手要少推」→ 乘法惩罚 `1 / (1 + n * 0.5)`。
 *
 * ## 为什么是开方压缩，不是 softmax / 指数
 *
 * 直接按占比当权重，Top1 歌手会垄断近半的出场机会（`0.45` 权重 = 45% 的下一首）。
 * softmax 会把差距**放大**，方向反了。开方压缩是唯一同时满足这四条的：
 * - 单调（听得多的一定权重高）；
 * - 有界（占比 ≤ 1 → 权重 ≤ 1）；
 * - 压缩（0.5 → 0.71、0.1 → 0.32，头部领先被削平但顺序不变）；
 * - **可解释**（用户问「为什么推这个」，一句话能说清）。
 */

import { REC } from "./consts";
import { splitArtists } from "@shared/platform-adapter/main/normalize";

/**
 * 占比 → 权重（开方压缩）。
 *
 * @param rawRatio 原始占比（`count / totalPlays`，0~1）
 * @returns 压缩后的权重（0~1）；入参非法时返回 0
 */
export function compressWeight(rawRatio: number): number {
    if (!Number.isFinite(rawRatio) || rawRatio <= 0) {
        return 0;
    }
    // 占比理论上 ≤ 1；防御非法入参（负数 / NaN / 大于 1）把权重压回 [0,1]
    return Math.sqrt(Math.min(rawRatio, 1));
}

/**
 * dislike 乘法惩罚。
 *
 * `1 / (1 + n * 0.5)`：0 次 → 1.0（不变）、1 次 → 0.67、2 次 → 0.5、3 次 → 0.4。
 *
 * **故意不归零**：合唱曲目里的歌手容易被误伤（用户不喜欢的是那首合唱，
 * 不是这个人），归零会把整条候选链打断，池子塌掉之后刷歌页就空了。
 *
 * @param dislikeCount 该歌手被点「不喜欢」的次数
 * @returns 惩罚系数（0~1]
 */
export function dislikePenalty(dislikeCount: number): number {
    const count = Number.isFinite(dislikeCount) && dislikeCount > 0 ? dislikeCount : 0;
    return 1 / (1 + count * REC.DISLIKE_PENALTY_STEP);
}

/**
 * 歌手权重：`sqrt(count / totalPlays) * dislikePenalty(n)`。
 *
 * @param playCount 该歌手播放次数（`splitArtists` 拆分后累加）
 * @param totalPlays 窗口内总播放次数（占比分母）
 * @param dislikeCount 该歌手被 dislike 的次数
 * @returns 权重（0~1）
 */
export function computeArtistWeight(
    playCount: number,
    totalPlays: number,
    dislikeCount: number,
): number {
    if (!Number.isFinite(totalPlays) || totalPlays <= 0) {
        return 0;
    }
    const weight = compressWeight(playCount / totalPlays);
    return weight * dislikePenalty(dislikeCount);
}

/**
 * 歌曲权重：`sqrt(count / totalPlays)`（歌曲不再叠加 dislike 惩罚 ——
 * 被 dislike 的歌在过滤阶段就整首剔除了，见 `expandCandidates`）。
 *
 * @param playCount 该曲播放次数
 * @param totalPlays 窗口内总播放次数
 * @returns 权重（0~1）
 */
export function computeSongWeight(playCount: number, totalPlays: number): number {
    if (!Number.isFinite(totalPlays) || totalPlays <= 0) {
        return 0;
    }
    return compressWeight(playCount / totalPlays);
}

/**
 * 取一首歌的代表权重：其**所有歌手权重里的最大值**。
 *
 * 为什么取 max 而不是平均：`周杰伦/费玉清` 这种合唱，用户显然是为了周杰伦听的；
 * 平均值会把一首高权重的歌拖到中游，反而推不出「就是这个人」的歌。
 *
 * @param artist 歌手串（`/` 分隔）
 * @param weightOf 单歌手 → 权重
 * @param fallback 歌曲没有任何可解析歌手时的兜底权重
 * @returns 代表权重（不低于 `WEIGHT_FLOOR`）
 */
export function representativeWeight(
    artist: string,
    weightOf: (name: string) => number,
    fallback: number = REC.WEIGHT_FLOOR,
): number {
    let best = 0;
    for (const name of splitArtists(artist ?? "")) {
        const weight = weightOf(name);
        if (Number.isFinite(weight) && weight > best) {
            best = weight;
        }
    }
    return best > 0 ? best : fallback;
}

/**
 * 按权重随机抽一个（**不是**按权重排序取第一个）。
 *
 * 排序取头部会导致：每次刷歌都是同样的前 N 名，用户体感是「就这几个人」。
 * 加权随机保证「常听的更容易出现」，但不是确定性顺序。
 *
 * @param items 候选（非空）
 * @param weightOf 取权重
 * @param random 随机源（[0,1)，单测注入）
 * @returns 抽中的下标；`items` 为空返回 -1
 */
export function weightedPickIndex<T>(
    items: readonly T[],
    weightOf: (item: T) => number,
    random: () => number,
): number {
    if (!items || items.length === 0) {
        return -1;
    }
    let total = 0;
    const weights: number[] = new Array(items.length);
    for (let index = 0; index < items.length; index += 1) {
        const weight = weightOf(items[index]);
        // 负权重 / NaN 一律当 0 处理，避免累加和变成 NaN 导致整个抽样失效
        const safeWeight = Number.isFinite(weight) && weight > 0 ? weight : 0;
        weights[index] = safeWeight;
        total += safeWeight;
    }
    if (total <= 0) {
        // 全员零权重（理论上被 WEIGHT_FLOOR 兜住）：退化成均匀随机，绝不返回 -1
        const index = Math.floor((random() * items.length) % items.length);
        return Math.min(Math.max(index, 0), items.length - 1);
    }
    let threshold = random() * total;
    for (let index = 0; index < weights.length; index += 1) {
        threshold -= weights[index];
        if (threshold <= 0 && weights[index] > 0) {
            return index;
        }
    }
    // 浮点误差兜底：从后往前找第一个权重非零的
    for (let index = weights.length - 1; index >= 0; index -= 1) {
        if (weights[index] > 0) {
            return index;
        }
    }
    return -1;
}

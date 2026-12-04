/**
 * @file renderer/core/shuffle-pool/feedback.ts
 * @description
 * 「喜欢 / 不喜欢」→ **相关标签权重** 的调整（纯逻辑，store 注入）。
 *
 * ## 为什么反馈打在标签上而不是给歌打标记
 *
 * 平台不给我们曲风标签，标签是我们自己从歌单推出来的。用户点「不喜欢」时，
 * 真正想表达的是「不要再给我这种**口味**」——所以调整它命中的每个标签：
 * 一首「华语(+1.6) 摇滚(+0.4)」的歌被点不喜欢后，`华语` 降到 +1.25、`摇滚` 降到 +0.05。
 * 下次同样标签的歌自然沉底，同时又不会一票否决整个「华语」。
 *
 * ## 两个步长不对称是有意的
 *
 * `+0.2 / -0.35`：不喜欢比喜欢更值得立刻生效（用户点不喜欢是强信号，
 * 而且是在「被迫听到」之后才点的）。方向对称会让负反馈永远追不上正反馈
 * —— 因为喜欢只需要点一次，不喜欢往往要点好几首才换来一次安静。
 */

import { songKeyOf } from "@renderer/core/recommend/keys";
import { POOL } from "./consts";
import { clampWeight } from "./plan";
import { splitTagKey, type IPoolStore, type PoolSongState, type ITagWeightRow } from "./types";

/**
 * 应用一次反馈：调整该歌所有标签的权重 + 标记歌曲状态。
 *
 * 找不到歌曲行时**静默返回 false**：用户可能从「我喜欢」歌单里取消一首
 * 池子外的歌，那跟我们无关，不该弹错、也不该凭空造标签。
 *
 * @param store 池子存储
 * @param song 用户点了喜欢 / 不喜欢的歌
 * @param delta `1` = 喜欢，`-1` = 不喜欢
 * @param now 时间戳（单测注入）
 * @returns 命中池子（真的改了东西）时为 true
 */
export async function applyPoolFeedback(
    store: IPoolStore,
    song: IMusic.IMusicItem,
    delta: 1 | -1,
    now: number = Date.now(),
): Promise<boolean> {
    const musicId = song?.musicId ?? song?.id;
    if (!song || !song.platform || !musicId) {
        return false;
    }
    const key = songKeyOf(song);
    const row = await store.getSong(key);
    if (!row) {
        return false;
    }

    const step = delta > 0 ? POOL.FEEDBACK_LIKE_STEP : POOL.FEEDBACK_DISLIKE_STEP;
    const state: PoolSongState = delta > 0 ? "liked" : "disliked";

    // 一次全量读，避免「一首歌带 5 个标签 → 5 次往返」
    const allWeights = (await store.getAllTagWeights()) ?? [];
    const byKey = new Map<string, ITagWeightRow>();
    for (const item of allWeights) {
        if (item?.key) {
            byKey.set(item.key, item);
        }
    }

    for (const tagKey of row.tags ?? []) {
        if (!tagKey) {
            continue;
        }
        const existing = byKey.get(tagKey);
        const base: ITagWeightRow = existing ?? fallbackTagRow(tagKey, now);
        const next: ITagWeightRow = {
            ...base,
            weight: clampWeight((Number.isFinite(base.weight) ? base.weight : 0) + step),
            // seedHits 保持原值：它记录的是「上次种子命中了多少」，
            // 反馈不改这个事实（但 seedHits === 0 且 weight !== 0 就是「只有反馈」的标志，
            // `plan.planTagWeights` 靠它保护用户反馈不被种子覆盖）。
            updatedAt: now,
        };
        byKey.set(tagKey, next);
        await store.putTagWeight(next);
    }

    await store.putSong({
        ...row,
        // 歌曲对象用传入的（可能是用户从别的页面点进来，字段更全）
        song: { ...row.song, ...song },
        state,
        firstSeenAt: row.firstSeenAt ?? now,
        updatedAt: now,
    });
    return true;
}

/**
 * 标签行不存在时的兜底行（首次反馈就命中了没被种子命中的标签）。
 *
 * 只能用 `splitTagKey` 反推：`name` 退化成 tagId（wy 的 tagId 就是中文名，
 * 可读；tx 是数字 categoryId，只有调试意义），`group` 留空由 UI 决定是否展示。
 *
 * @param tagKey 标签键
 * @param now 时间戳
 * @returns 权重为 0 的空行（调用方负责 +step）
 */
function fallbackTagRow(tagKey: string, now: number): ITagWeightRow {
    const { platform, tagId } = splitTagKey(tagKey);
    return {
        key: tagKey,
        platform,
        tagId,
        name: tagId,
        group: "",
        weight: 0,
        seedHits: 0,
        updatedAt: now,
    };
}

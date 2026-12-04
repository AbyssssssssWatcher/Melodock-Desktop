/**
 * @file renderer/core/recommend/dislike.ts
 * @description
 * 「不喜欢」记录（PRD P0-22）。刷歌页那个按钮按下去就到这一层。
 *
 * ## 三条硬规则
 *
 * 1. **双键**：`platform + musicId` 精确匹配（主键 `&id`）+ `normKey`
 *    （歌名+歌手归一化，跨平台同曲屏蔽）。只按 id 匹配的话，用户在网易云
 *    不喜欢了《晴天》，QQ 音乐那首一模一样的还会再推一次；
 * 2. **幂等**：同一个 `(platform, musicId)` 反复点只有一个结果，
 *    **`createdAt` 保留第一次**（用户问「我什么时候点的」时要答第一次）；
 * 3. **歌手可聚合**：`getDislikedArtistWeights()` 返回「歌手 → 被 dislike 次数」，
 *    画像用它做乘法降权（见 `weight.dislikePenalty`）。
 *
 * ## 为什么这张表不加 `music_id` 单独索引
 *
 * 主键 `&id` = `${platform}:${musicId}` 已经唯一。过滤时是「一次性把键集合拉进内存
 * 然后 `Set.has()`」，几百条的量级下索引零收益，反而多一个要维护的写放大。
 * 真正需要索引的是 `artist`（按歌手聚合），v5 已经补上。
 *
 * ## 存储形态
 *
 * 走 `IDislikeStore` 端口（生产实现 `singleton.ts` → Dexie `dislikeItems`），
 * 单测用内存数组。这样本文件在 Node 里可以无 IO 运行。
 */

import { getNormKey, splitArtists } from "@shared/platform-adapter/main/normalize";
import { dislikeRowId, songKey } from "./keys";
import { getRecommendDeps } from "./runtime";
import type { IDislikeStore, IRecommendDeps } from "./ports";

/**
 * 歌曲 → 数据库行。
 *
 * `normKey` 用聚合去重同一个口径（`getNormKey(title, artist)`），
 * **不含专辑** —— 同一首歌出现在精选集与原专辑里必须能一起屏蔽。
 *
 * @param song 歌曲
 * @param createdAt 记录时间
 * @returns 待写入的行
 */
export function toDislikeRow(song: IMusic.IMusicItem, createdAt: number): IRecommend.IDislikeItem {
    const platform = song?.platform ?? "";
    const musicId = String(song?.id ?? "");
    const title = song?.title ?? "";
    const artist = song?.artist ?? "";
    return {
        id: dislikeRowId(platform, musicId),
        platform,
        musicId,
        normKey: getNormKey(title, artist),
        title,
        artist,
        album: song?.album,
        createdAt,
    };
}

/**
 * 记一条「不喜欢」（幂等）。
 *
 * 已存在时**什么都不改**：保留第一次的 `createdAt` 与当时的歌名快照
 * （平台后来改了歌名，不该把用户的历史记录改写掉）。
 *
 * @param song 歌曲
 * @param deps 依赖（缺省走 `runtime`）
 */
export async function recordDislike(
    song: IMusic.IMusicItem,
    deps?: IRecommendDeps,
): Promise<void> {
    const resolved = deps ?? getRecommendDeps();
    const platform = song?.platform ?? "";
    const musicId = String(song?.id ?? "");
    if (!platform || !musicId) {
        // 没有 platform / id 的条目记了也没法匹配，直接丢弃（不抛错：按钮点了不该报错）
        return;
    }
    const id = dislikeRowId(platform, musicId);
    const existing = await resolved.dislikes.get(id);
    if (existing) {
        return;
    }
    const now = (resolved.now ?? ((): number => Date.now()))();
    await resolved.dislikes.put(toDislikeRow(song, now));
}

/**
 * 这首歌是否已被「不喜欢」。
 *
 * @param platform 音源源 key
 * @param musicId 歌曲 id
 * @param deps 依赖
 * @returns 已 dislike 返回 `true`
 */
export async function isDisliked(
    platform: string,
    musicId: string,
    deps?: IRecommendDeps,
): Promise<boolean> {
    const resolved = deps ?? getRecommendDeps();
    const row = await resolved.dislikes.get(dislikeRowId(platform, musicId));
    return Boolean(row);
}

/**
 * 全量「不喜欢」歌曲键集合（**批量过滤用**）。
 *
 * 键格式是 `platform|musicId`（`keys.songKey`），与
 * `options.exclude` / `profile.dislikedSongs` 同一口径。
 *
 * @param deps 依赖
 * @returns 键集合
 */
export async function getDislikedSet(deps?: IRecommendDeps): Promise<Set<string>> {
    const resolved = deps ?? getRecommendDeps();
    const rows = await resolved.dislikes.getAll();
    const keys = new Set<string>();
    for (const row of rows) {
        // 用字段重新拼，不解析 id 字符串（platform 里带 `:` 时解析必错）
        keys.add(songKey(row.platform, row.musicId));
    }
    return keys;
}

/**
 * 全量「不喜欢」歌曲的**归一化键**集合（`歌名|歌手`）。
 *
 * 跨平台同曲屏蔽用：用户在网易云不喜欢了《晴天》，QQ 音乐那一版也要一起挡掉。
 *
 * @param deps 依赖
 * @returns 归一化键集合
 */
export async function getDislikedNormKeys(deps?: IRecommendDeps): Promise<Set<string>> {
    const resolved = deps ?? getRecommendDeps();
    const rows = await resolved.dislikes.getAll();
    const keys = new Set<string>();
    for (const row of rows) {
        const normKey = row.normKey ?? getNormKey(row.title ?? "", row.artist ?? "");
        if (normKey) {
            keys.add(normKey);
        }
    }
    return keys;
}

/**
 * 歌手 → 被 dislike 次数（画像降权用）。
 *
 * 歌手按 `splitArtists` 拆分：用户不喜欢的是《千里之外》，
 * 但惩罚要同时落到「周杰伦」和「费玉清」身上（各 +1，而不是给合唱串 +1）。
 *
 * @param deps 依赖
 * @returns 歌手次数表
 */
export async function getDislikedArtistWeights(
    deps?: IRecommendDeps,
): Promise<Map<string, number>> {
    const resolved = deps ?? getRecommendDeps();
    const rows = await resolved.dislikes.getAll();
    const weights = new Map<string, number>();
    for (const row of rows) {
        for (const name of splitArtists(row.artist ?? "")) {
            weights.set(name, (weights.get(name) ?? 0) + 1);
        }
    }
    return weights;
}

/**
 * 撤销一条「不喜欢」（详情页「不再屏蔽」）。
 *
 * 幂等：行不存在也当成功（用户连点两次不该报错）。
 *
 * @param platform 音源源 key
 * @param musicId 歌曲 id
 * @param deps 依赖
 */
export async function clearDislike(
    platform: string,
    musicId: string,
    deps?: IRecommendDeps,
): Promise<void> {
    const resolved = deps ?? getRecommendDeps();
    await resolved.dislikes.delete(dislikeRowId(platform, musicId));
}

/**
 * 造一个内存版 dislike 存储（**单测/探针用**，不碰 Dexie）。
 *
 * @param initial 初始行
 * @returns 端口实现 + 快照读取
 */
export function createMemoryDislikeStore(
    initial: IRecommend.IDislikeItem[] = [],
): IDislikeStore & { snapshot(): IRecommend.IDislikeItem[] } {
    const rows = new Map<string, IRecommend.IDislikeItem>();
    for (const row of initial) {
        rows.set(row.id, row);
    }
    return {
        async put(row: IRecommend.IDislikeItem): Promise<void> {
            rows.set(row.id, row);
        },
        async get(id: string): Promise<IRecommend.IDislikeItem | undefined> {
            return rows.get(id);
        },
        async getAll(): Promise<IRecommend.IDislikeItem[]> {
            return [...rows.values()];
        },
        async delete(id: string): Promise<void> {
            rows.delete(id);
        },
        snapshot(): IRecommend.IDislikeItem[] {
            return [...rows.values()];
        },
    };
}

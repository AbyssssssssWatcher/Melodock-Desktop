/**
 * @file renderer/core/shuffle-pool/seeds.ts
 * @description
 * 种子的**生产来源**：收藏歌单 + 播放历史（唯一读主库的文件）。
 *
 * ## 为什么单独一个文件
 *
 * `crawler.ts` / `plan.ts` / `score.ts` 必须能在 Node 里离线单测。
 * 一旦它们 import 了 `music-sheet-db`（`new Dexie(...)` 在模块加载期执行），
 * 单测就得装 `fake-indexeddb` —— 那是新依赖，而且会把「纯逻辑单测」变成集成测试。
 *
 * 所以读主库这件事收口在这里，由 `index.ts` 注入给 crawler。
 *
 * ## 收藏和播放历史的权重口径
 *
 * - **收藏 = 1.0**：用户明确表态，比听多少次都强；
 * - **播放 = `min(1, 次数/3)`**：听 3 次封顶（详见 `plan.seedWeightOfPlayCount`）；
 * - 同一首歌两处都有 → 取**较大值**而不是相加（否则「收藏 + 循环 10 次」的歌
 *   会变成一颗权重 1.0 + 1.0 的超强种子，把画像带偏）。
 *
 * ## 为什么收藏要回 `musicStore` 取一次歌手名
 *
 * 收藏歌单的 `musicList` 只存 `{platform, id}` 引用，**没有歌手名**；
 * 而「同歌手兜底」（`plan.accumulateTagWeights` 的第二遍）需要歌手名 ——
 * 首轮池子里种子歌往往一首都没抓到，全靠兜底救活画像。
 * 所以收藏种子要 `bulkGet` 一次 `musicStore`（一天一次、几百行，可接受）；
 * 取不到的（歌已被清理）就只留 key，不影响精确匹配。
 */

import musicSheetDB from "@/renderer/core/db/music-sheet-db";
import { DEFAULT_FAVORITE_SHEET_ID } from "@/renderer/core/db/migrations/v3";
import { songKeyOf } from "@renderer/core/recommend/keys";
import { POOL } from "./consts";
import { seedWeightOfPlayCount } from "./plan";
import type { ISeedSong } from "./types";

/** 候选种子的中间形态（同 key 合并前） */
interface ISeedDraft {
    key: string;
    weight: number;
    artist: string;
}

/**
 * 收藏歌单里的 `{platform, id}` 引用。
 *
 * @returns 引用数组（失败返回空数组）
 */
async function loadFavoriteRefs(): Promise<{ platform: string; id: string }[]> {
    try {
        const sheet = await musicSheetDB.sheets.get(DEFAULT_FAVORITE_SHEET_ID);
        const list = sheet?.musicList ?? [];
        const out: { platform: string; id: string }[] = [];
        for (const item of list) {
            if (!item?.platform || !item?.id) {
                continue;
            }
            out.push({ platform: item.platform, id: item.id });
        }
        return out;
    } catch (error) {
        console.warn("[shuffle-pool] 读取收藏失败（种子为空）", error);
        return [];
    }
}

/**
 * 收藏歌单里的歌曲键（只要键，不取详情 —— 排除集用）。
 *
 * @returns 歌曲键数组（失败返回空数组）
 */
export async function loadFavoriteKeys(): Promise<string[]> {
    const refs = await loadFavoriteRefs();
    return refs.map((ref) => songKeyOf({ platform: ref.platform, id: ref.id }));
}

/**
 * 最近 `POOL.SEED_HISTORY_EVENTS` 条播放事件（按 `startedAt` 倒序）。
 *
 * 走 `startedAt` 索引的 `reverse().limit()`，不 `toArray()` 全表：
 * 老用户的历史可能有几万条，全表读会卡住首屏。
 *
 * @returns 事件数组（失败返回空数组）
 */
export async function loadRecentPlayEvents(): Promise<IEcho.IPlayEvent[]> {
    try {
        return await musicSheetDB.playEvents
            .orderBy("startedAt")
            .reverse()
            .limit(POOL.SEED_HISTORY_EVENTS)
            .toArray();
    } catch (error) {
        console.warn("[shuffle-pool] 读取播放历史失败（种子为空）", error);
        return [];
    }
}

/**
 * 最近播放历史里的歌曲键（含重复，供内部统计次数）。
 *
 * @returns 歌曲键数组（失败返回空数组）
 */
export async function loadRecentPlayKeys(): Promise<string[]> {
    const events = await loadRecentPlayEvents();
    const out: string[] = [];
    for (const event of events) {
        if (!event?.platform || !event?.musicId) {
            continue;
        }
        out.push(songKeyOf({ platform: event.platform, musicId: event.musicId }));
    }
    return out;
}

/**
 * 收藏种子（权重 1.0 + 歌手名）。
 *
 * @returns 草稿数组（失败返回空数组）
 */
async function loadFavoriteSeeds(): Promise<ISeedDraft[]> {
    const refs = await loadFavoriteRefs();
    if (refs.length === 0) {
        return [];
    }
    // 歌手名只在 musicStore 里（收藏列表只存引用）；一次 bulkGet 拿全，别逐条读
    let artists: string[] = [];
    try {
        const rows = await musicSheetDB.musicStore.bulkGet(
            refs.map((ref) => [ref.platform, ref.id] as [string, string]),
        );
        artists = refs.map((_, index) => rows[index]?.artist ?? "");
    } catch (error) {
        // 取不到歌手名只影响「同歌手兜底」，精确匹配照旧
        console.warn("[shuffle-pool] 读取收藏歌手名失败（同歌手兜底失效）", error);
        artists = refs.map(() => "");
    }
    return refs.map((ref, index) => ({
        key: songKeyOf({ platform: ref.platform, id: ref.id }),
        weight: POOL.SEED_FAVORITE_WEIGHT,
        artist: artists[index] ?? "",
    }));
}

/**
 * 播放历史种子（权重 `min(1, 次数/3)` + 歌手名）。
 *
 * @returns 草稿数组（失败返回空数组）
 */
async function loadHistorySeeds(): Promise<ISeedDraft[]> {
    const events = await loadRecentPlayEvents();
    // 事件已按 `startedAt` 倒序：第一次见到的歌手名就是「最近一次播放时」的快照
    const counts = new Map<string, number>();
    const artists = new Map<string, string>();
    for (const event of events) {
        if (!event?.platform || !event?.musicId) {
            continue;
        }
        const key = songKeyOf({ platform: event.platform, musicId: event.musicId });
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (!artists.get(key) && event.artist) {
            artists.set(key, event.artist);
        }
    }
    const out: ISeedDraft[] = [];
    for (const [key, count] of counts) {
        out.push({ key, weight: seedWeightOfPlayCount(count), artist: artists.get(key) ?? "" });
    }
    return out;
}

/**
 * 种子歌曲（收藏 + 播放历史，权重取较大值，歌手名取第一个非空的）。
 *
 * @returns 种子列表（失败返回空数组，**不抛错**）
 */
export async function loadSeedSongs(): Promise<ISeedSong[]> {
    const [favorites, history] = await Promise.all([loadFavoriteSeeds(), loadHistorySeeds()]);
    const merged = new Map<string, ISeedSong>();
    for (const draft of [...favorites, ...history]) {
        if (!draft.key || !(draft.weight > 0)) {
            continue;
        }
        const prev = merged.get(draft.key);
        if (!prev) {
            merged.set(draft.key, { key: draft.key, weight: draft.weight, artist: draft.artist });
            continue;
        }
        merged.set(draft.key, {
            key: draft.key,
            weight: Math.max(prev.weight, draft.weight),
            artist: prev.artist || draft.artist,
        });
    }
    return [...merged.values()];
}

/**
 * 排除集：收藏 + 最近播放过的歌。
 *
 * 池子的目的是「推用户**没听过**的歌」，所以出池时必须把这两类排掉。
 * 与 {@link loadSeedSongs} 分开：种子需要权重和歌手名，排除只需要键。
 *
 * @returns 歌曲键集合（失败返回空集合，**不抛错**）
 */
export async function loadSeedExclusionKeys(): Promise<Set<string>> {
    const [favoriteKeys, playKeys] = await Promise.all([loadFavoriteKeys(), loadRecentPlayKeys()]);
    const out = new Set<string>();
    for (const key of favoriteKeys) {
        out.add(key);
    }
    for (const key of playKeys) {
        out.add(key);
    }
    return out;
}

/**
 * @file renderer/core/recommend/singleton.ts
 * @description
 * 推荐引擎的**生产装配**：全项目唯一 import Dexie 与 `PlatformAdapter` 的推荐侧文件。
 *
 * ## 三个实现要点
 *
 * 1. **事件源**：直接读 `echo` 已经在写的 `playEvents`（**绝不再采集一套**）。
 *    走 `startedAt` 索引的区间查询，不 `toArray()` 全表；
 * 2. **歌手 id 反查**：复用 `core/artist` 的 `resolveArtistAllPlatforms`
 *    （`tx → kw → wy` 优先级 + 名称相关性校验都现成的），外面再包一层
 *    **进程内缓存**：刷歌每 30 首就会重新走一遍候选扩展，不缓存等于每次几十个搜索请求；
 * 3. **「我喜欢」种子**：只读 `sheets` 里 `id === "favorite"` 那一行，
 *    再按 `musicList` 的 `{platform,id}` 引用去 `musicStore` 批量取详情。
 */

import PlatformAdapter from "@shared/platform-adapter/renderer";
import musicSheetDB from "@/renderer/core/db/music-sheet-db";
import { DEFAULT_FAVORITE_SHEET_ID } from "@/renderer/core/db/migrations/v3";
import { resolveArtistAllPlatforms } from "../artist";
import type {
    IArtistIdHit,
    IDislikeStore,
    IFavoriteSource,
    IPlayEventSource,
    IRecommendAdapterPort,
    IRecommendDeps,
} from "./ports";

/** 事件源：`playEvents` 的 `startedAt` 区间查询 */
export const dexiePlayEventSource: IPlayEventSource = {
    async loadEvents(fromMs: number, toMs: number): Promise<IEcho.IPlayEvent[]> {
        return await musicSheetDB.playEvents
            .where("startedAt")
            .between(fromMs, toMs, true, true)
            .toArray();
    },
    async countEvents(fromMs: number, toMs: number): Promise<number> {
        return await musicSheetDB.playEvents.where("startedAt").between(fromMs, toMs, true, true).count();
    },
};

/** 不喜欢存储：`dislikeItems`（v3 建表，v5 补 `artist` 索引） */
export const dexieDislikeStore: IDislikeStore = {
    async put(row: IRecommend.IDislikeItem): Promise<void> {
        await musicSheetDB.dislikeItems.put(row);
    },
    async get(id: string): Promise<IRecommend.IDislikeItem | undefined> {
        return await musicSheetDB.dislikeItems.get(id);
    },
    async getAll(): Promise<IRecommend.IDislikeItem[]> {
        return await musicSheetDB.dislikeItems.toArray();
    },
    async delete(id: string): Promise<void> {
        await musicSheetDB.dislikeItems.delete(id);
    },
};

/** 「我喜欢」种子 */
export const dexieFavoriteSource: IFavoriteSource = {
    async loadFavorites(limit: number): Promise<IMusic.IMusicItem[]> {
        if (limit <= 0) {
            return [];
        }
        const sheet = await musicSheetDB.sheets.get(DEFAULT_FAVORITE_SHEET_ID);
        const refs = (sheet?.musicList ?? [])
            .slice(0, limit)
            .map((item) => [item.platform, item.id] as [string, string]);
        if (refs.length === 0) {
            return [];
        }
        const rows = await musicSheetDB.musicStore.bulkGet(refs);
        return rows.filter(Boolean) as IMusic.IMusicItem[];
    },
};

/** 歌手名 → 平台 id 的进程内缓存（含「确认查不到」的空数组） */
const artistIdCache = new Map<string, IArtistIdHit[]>();

/**
 * 歌手名 → 平台 id 的**带缓存**反查。
 *
 * 缓存「确认查不到」的结果（`[]`）：否则用户反复刷到同一个没有歌手页的冷门歌手，
 * 每次都重新打三个平台的搜索请求。
 *
 * @param name 歌手名
 * @returns 各平台命中（查不到返回空数组，不抛错）
 */
async function resolveArtistIds(name: string): Promise<IArtistIdHit[]> {
    const keyword = name?.trim();
    if (!keyword) {
        return [];
    }
    const cached = artistIdCache.get(keyword);
    if (cached) {
        return cached;
    }
    try {
        const hits = await resolveArtistAllPlatforms(keyword);
        const mapped: IArtistIdHit[] = hits.map((hit) => ({
            platform: hit.platform,
            id: hit.id,
            name: hit.name,
        }));
        artistIdCache.set(keyword, mapped);
        return mapped;
    } catch {
        // 网络失败不缓存（下次还有机会），但也不要抛给上层
        return [];
    }
}

/** 「歌手反查」单例（一次会话内共享缓存） */
const platformArtistResolver = { resolve: resolveArtistIds };

/**
 * 造生产依赖。
 *
 * `adapter` 直接传 `PlatformAdapter`：端口签名与它一一对应（见 `ports.ts`）。
 *
 * @returns 依赖
 */
export function createProductionRecommendDeps(): IRecommendDeps {
    return {
        events: dexiePlayEventSource,
        adapter: PlatformAdapter as IRecommendAdapterPort,
        artistIds: platformArtistResolver,
        favorites: dexieFavoriteSource,
        dislikes: dexieDislikeStore,
    };
}

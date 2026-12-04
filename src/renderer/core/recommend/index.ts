/**
 * @file renderer/core/recommend/index.ts
 * @description
 * 刷歌推荐引擎的**唯一对外入口**（UI 只 import 这里）。
 *
 * ## 只暴露 `nextShuffleBatch`
 *
 * 画像、候选扩展、排序都是内部实现：
 * - UI 需要「下一批」就调 `nextShuffleBatch(size, { exclude })`；
 * - 点了「不喜欢」就调 `recordDislike(song)`（同目录 `dislike.ts` 也会在这里再导出一遍）；
 * - 想知道「凭什么推这些」就调 `getUserProfile()`（读缓存，不重复扫库）。
 *
 * 为什么不把 `expandCandidates` / `rankSongs` 也暴露出去：
 * 一旦 UI 自己拼装「先扩展再排序」，`MAX_CONSECUTIVE_ARTIST` 这类约束就会被绕过，
 * 线上出现「连着 5 首周杰伦」时没人知道是谁的锅。
 *
 * ## 画像缓存
 *
 * 一次刷歌 30 首，用户会反复点「下一批」。每次重扫 `playEvents` 是浪费
 * （3000 条约 10~30ms，加上 dislike 全量读）。这里做 **60 秒 TTL** 缓存：
 * - 播放/不喜欢的变化最迟 1 分钟后生效；
 * - 想让改动立刻生效（如刚点了不喜欢）：调 `invalidateProfileCache()`。
 */

import { REC } from "./consts";
import { buildUserProfile } from "./profile";
import type { IUserProfile } from "./profile";
import { runNextBatch } from "./pipeline";
import type { INextBatchOptions, IRecommendBatch } from "./pipeline";
import { getRecommendDeps, setRecommendDeps } from "./runtime";
import { createProductionRecommendDeps } from "./singleton";
import type { IRecommendDeps } from "./ports";

/**
 * 生产依赖装配：模块被 import 时注册一次。
 *
 * 为什么放在 `index.ts` 而不是各模块自己 import Dexie：本层要能在 Node 里
 * 单测/跑探针（项目没有 `fake-indexeddb`），所以「谁碰 Dexie」必须只有这一处
 * 由入口决定。测试与探针直接 import 子模块，不会触发这段装配。
 */
setRecommendDeps(createProductionRecommendDeps());

/** 画像缓存（`null` = 没有缓存） */
let cachedProfile: IUserProfile | null = null;

/** 缓存时间戳 */
let cachedAt = 0;

/**
 * 清空画像缓存（点完「不喜欢」后调用，让降权立刻生效）。
 */
export function invalidateProfileCache(): void {
    cachedProfile = null;
    cachedAt = 0;
}

/**
 * 取当前用户画像（带 60 秒缓存；UI 展示「依据你的口味」时用）。
 *
 * @param force 跳过缓存强制重算
 * @returns 画像（`totalPlays === 0` 表示冷启动）
 */
export async function getUserProfile(force = false): Promise<IUserProfile> {
    const deps = getRecommendDeps();
    const now = (deps.now ?? ((): number => Date.now()))();
    if (!force && cachedProfile && now - cachedAt < REC.PROFILE_CACHE_TTL_MS) {
        return cachedProfile;
    }
    const profile = await buildUserProfile({}, deps);
    cachedProfile = profile;
    cachedAt = now;
    return profile;
}

/**
 * 取下一批刷歌候选（**给 UI 的唯一入口**）。
 *
 * @param size 条数（默认 30）
 * @param options `exclude` = 需要排除的歌曲键集合（`platform|musicId`，调用方传当前队列）；
 *                `familiarPool` + `familiarRatio` = 这三档刷歌模式（熟悉/均衡/探索）的全部差异，
 *                池子由渲染层查库拼好后传进来
 * @returns 一批歌曲 + 用到的歌手 + 实际掺进多少首熟悉歌曲
 */
export async function nextShuffleBatch(
    size: number = REC.DEFAULT_BATCH_SIZE,
    options: INextBatchOptions = {},
): Promise<IRecommendBatch> {
    const profile = options.profile ?? (await getUserProfile());
    return await runNextBatch(getRecommendDeps(), size, { ...options, profile });
}

/** 测试/探针用：替换依赖（会同时清空画像缓存） */
export function __setRecommendDepsForTest(deps: IRecommendDeps): void {
    setRecommendDeps(deps);
    invalidateProfileCache();
}

export type { IRecommendBatch, INextBatchOptions } from "./pipeline";
/**
 * 熟悉歌曲配比（三档刷歌模式的唯一差异）。
 *
 * UI 只 import 本入口（约定见文件头），所以 `IFamiliarRatio` / `isFamiliarSlot`
 * 必须在这里再导出一遍 —— 否则渲染层就得直接摸 `pipeline` 子模块。
 */
export type { IFamiliarRatio } from "./pipeline";
export { isFamiliarSlot } from "./pipeline";
export type { IUserProfile, IArtistWeight, ITopSongWeight, IAlbumWeight, IProfileWindow } from "./profile";
export type {
    IPlayEventSource,
    IRecommendAdapterPort,
    IArtistIdResolver,
    IArtistIdHit,
    IFavoriteSource,
    IDislikeStore,
    IRecommendDeps,
} from "./ports";
export {
    recordDislike,
    isDisliked,
    getDislikedSet,
    getDislikedArtistWeights,
    clearDislike,
} from "./dislike";
export { REC } from "./consts";
export { buildUserProfile } from "./profile";
export { expandCandidates, expandCandidatesDetailed } from "./candidates";
export type { ICandidateExpansion } from "./candidates";
export { rankSongs } from "./rank";
export type { IRankOptions } from "./rank";

/**
 * @file renderer/core/shuffle-pool/index.ts
 * @description
 * 隐藏候选池的**对外 API**（也全项目唯一 import Dexie / `PlatformAdapter` 的池子文件）。
 *
 * ## 这个模块是什么
 *
 * 平台不提供「每首歌的曲风 / 语种」，但提供**歌单分类广场**。于是：
 *
 * ```
 * 收藏 + 播放历史（种子）
 *      ↓ 找种子出现在哪些标签的歌单里
 * 标签权重（-2 ~ 2，喜欢 +0.2 / 不喜欢 -0.35 立刻调整）
 *      ↓ 给池内每首歌打分（Σ 标签权重）+ 歌手上限
 * 一批「没听过、没收藏」的歌
 * ```
 *
 * ## 为什么池子对用户不可见
 *
 * 它不是「歌单」：没有封面、没有标题、不该出现在侧栏。它只是一个**候选集**，
 * 供刷歌推荐从中抽样。做成歌单会被用户当成「我的收藏」去点进去看，
 * 然后发现里面全是没听过的杂歌 —— 那是 bug 观感。
 *
 * ## 三条硬规则
 *
 * 1. **绝不抛错**：启动时会 `void syncShufflePoolIfDue()`，任何 reject
 *    都会变成控制台里的随机红字。所有网络失败一律降级成空结果；
 *    数据库打不开则降级成**内存版存储**（见 `pool-store.ts`）—— 刷歌照常能跑，
 *    只是本次运行不落盘，并由 UI 提供「重建索引」入口；
 * 2. **不阻塞启动**：同步在后台跑（`void`），首屏拿到的是**上一次**的统计；
 * 3. **不超预算**：单轮 ≤ 120 张歌单（每日后台任务，不是全量爬虫）。
 */

import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSheet, SheetPlatform } from "@shared/platform-adapter/main/types";
import { buildSheetUrl } from "@renderer/core/music-sheet/sheet-url";
import { POOL } from "./consts";
import { crawlShufflePool, type ICrawlResult } from "./crawler";
import { describeShuffleFailure } from "./diagnostics";
import { applyPoolFeedback } from "./feedback";
import {
    getActivePoolStore,
    getPoolStoreStatus,
    getReadyPoolStore,
    poolStoreStatusStore,
    readPoolSnapshot,
    rebuildPoolStore,
    reportShufflePoolFailure,
} from "./pool-store";
import { pickWithArtistCap, scorePoolSongs } from "./score";
import { loadSeedExclusionKeys, loadSeedSongs } from "./seeds";
import { resolveRunBudget, resolveSyncBasis } from "./sync";
import type { IPoolSource, IPoolStore } from "./types";

export type {
    ICrawlOptions,
    ICrawlResult,
} from "./crawler";
export { resolveRunBudget, resolveSyncBasis } from "./sync";
export type { ISyncBasisInput } from "./sync";
export type {
    IPoolPlaylistRow,
    IPoolSnapshot,
    IPoolSongRow,
    IPoolSource,
    IPoolStore,
    ISeedSong,
    ITagWeightRow,
    PoolSongState,
} from "./types";
export type { IScoredSong } from "./score";
export { POOL } from "./consts";
export { playlistKeyOf, tagKeyOf } from "./types";
export { scorePoolSongs, pickWithArtistCap } from "./score";
/**
 * 降级 / 重建相关的对外面（UI 与 controller 只从这里拿）：
 *
 * - `poolStoreStatusStore` / `getPoolStoreStatus`：提示条订阅「现在能不能落盘」；
 * - `rebuildShufflePoolIndex`：一键删库重建；
 * - `describeShuffleFailure`：把异常翻成一句人话（**不暴露 `UnknownError` 原文**）；
 * - `reportShufflePoolFailure`：把刷歌链路上的异常结构化写进主进程日志。
 */
export {
    describeShuffleFailure,
    getPoolStoreStatus,
    poolStoreStatusStore,
    reportShufflePoolFailure,
};
export {
    accumulateTagWeights,
    normalizeTagWeights,
    planTagWeights,
    seedWeightOfPlayCount,
} from "./plan";

/** 对外统计（UI 的「候选池」卡片直接展示这五项） */
export interface IShufflePoolStats {
    /** 池内歌曲数 */
    songs: number;
    /** 抓过的歌单数 */
    playlists: number;
    /** 有记录的标签数 */
    tags: number;
    /**
     * 上次同步的时间（从未同步过为 `null`）。
     *
     * ⚠️ 语义是「上次同步**进展**」，不是「上次同步完整结束」：
     * 一轮跑到一半用户退出应用时，歌单 / 歌曲行已经落库，但结尾的 `lastRunAt` 没写。
     * 这时返回的是「第一张歌单落地的时刻」，再退化用池内最新 `updatedAt`
     * （详见 `sync.ts` 文件头的真机事故）。否则 UI 会永远显示「从未同步」，
     * 而启动逻辑会把它当冷启动反复跑满预算。
     */
    lastRunAt: number | null;
    /** 上次同步净新增的歌曲数（给「本次发现 N 首」文案用） */
    lastRunAdded: number;
}

/**
 * 取歌单**全量曲目**（生产实现）。
 *
 * ## 为什么走 `parseSheet` 而不是 `getSheetDetail`
 *
 * 渲染进程的桥**没有** `getSheetDetail(platform, id)` —— 那是主进程适配器的内部方法，
 * 没接到 bridge 上。桥只暴露 `getSheetTags` / `getSheetSquare` / `searchSheets` /
 * `parseSheet`。所以取曲目的唯一可行路径是：拼**规范链接** → `parseSheet` →
 * 取 `parsed.sheet`（`kind === "sheet"`）。
 *
 * 拼链接用 `buildSheetUrl`（`core/music-sheet/sheet-url.ts`）而不是在这里写 switch：
 * 那个文件是全项目唯一「平台 + id → 可解析链接」的实现（它存在的理由见文件头：
 * 曾经手拼链接把 kg / kw 的歌单拼成 QQ 音乐，同步时整份覆盖用户歌单）。
 *
 * ⚠️ `parseSheet` **会抛错**（`WJ-2001` 系列 / 网络异常），而歌单广场那两个不抛。
 * 端口约定失败返回 `null`：调用方（crawler）据此计一次失败，不当成「0 首歌的成功」。
 *
 * @param platform 平台
 * @param id 歌单 id
 * @returns 歌单；拼不出链接 / 解析失败 / 结果不是歌单时返回 null
 */
async function fetchSheet(platform: SheetPlatform, id: string): Promise<IRemoteSheet | null> {
    const url = buildSheetUrl(platform, id);
    if (!url) {
        return null;
    }
    try {
        const parsed = await PlatformAdapter.parseSheet(url);
        if (parsed?.kind === "sheet" && parsed.sheet) {
            return parsed.sheet;
        }
        return null;
    } catch (error) {
        console.warn(`[shuffle-pool] 歌单详情解析失败 ${platform}:${id}`, error);
        return null;
    }
}

/** 生产用平台数据源（端口签名与 `PlatformAdapter` 一一对应） */
const platformPoolSource: IPoolSource = {
    async getTagGroups(platform: SheetPlatform) {
        // 适配器保证失败返回空数组、不抛错；这里再兜一层防 undefined
        return (await PlatformAdapter.getSheetTags(platform)) ?? [];
    },
    async getSquare(platform: SheetPlatform, tagId: string, limit: number) {
        const page = await PlatformAdapter.getSheetSquare(platform, { tagId, page: 1, limit });
        return page?.sheets ?? [];
    },
    async getSheet(platform: SheetPlatform, id: string) {
        return await fetchSheet(platform, id);
    },
};

/** 单轮同步是否在跑（模块级标志：并发调用直接复用，不叠加请求） */
let running = false;

/** 排除集缓存（每次刷歌都扫 300 条播放事件没必要，60s 内复用） */
let excludeCache: { at: number; keys: Set<string> } | null = null;

/** 空统计（库不可用时的兜底） */
function emptyStats(): IShufflePoolStats {
    return { songs: 0, playlists: 0, tags: 0, lastRunAt: null, lastRunAdded: 0 };
}

/**
 * 一键重建刷歌候选池索引（用户可见的**自我修复**入口）。
 *
 * ## 为什么要删库重建
 *
 * 1.1.5 真机上 `melodock-shuffle-pool` 打不开
 * （`Internal error opening backing store for indexedDB.open.`）。
 * 池子是**纯派生数据**：删掉只是「下次重新爬一遍」，不涉及任何用户资产
 * （收藏 / 歌单 / 播放历史都在主库 `musicSheetDB`，一行都不动）。
 *
 * 所以这里走「删 → 重开」而不是「改库名」：改库名等于把老用户已有的池子丢掉，
 * 还把真因藏起来（下次换了名字照样坏）。
 *
 * 重建成功后**顺手补一小轮抓取**（`REBUILD_WARMUP_PLAYLISTS` 张歌单）：
 * 否则池子会一直是空的，用户以为「重建没生效」。补抓是后台的（不 await）。
 *
 * @returns 是否重建成功（失败时仍在内存降级态，调用方应提示用户）
 */
export async function rebuildShufflePoolIndex(): Promise<boolean> {
    const rebuilt = await rebuildPoolStore();
    if (!rebuilt) {
        return false;
    }
    // 池子换了新库：排除集 / 冷却基准都失效了，缓存必须作废
    excludeCache = null;
    void runShufflePoolNow({ maxPlaylists: POOL.REBUILD_WARMUP_PLAYLISTS });
    return true;
}

/**
 * 取「不该推给用户」的歌曲键集合（收藏 + 最近播放）。
 *
 * 带 60s 缓存：刷歌每批都要调一次，用户刚听过的歌最多延迟 60s 才进排除集，
 * 这个延迟可以接受（且比每次扫 300 条事件 + 读收藏列表便宜得多）。
 *
 * @returns 排除集（失败时返回上次缓存或空集，**不抛错**）
 */
async function loadExclusions(): Promise<Set<string>> {
    const now = Date.now();
    if (excludeCache && now - excludeCache.at < POOL.EXCLUDE_CACHE_MS) {
        return excludeCache.keys;
    }
    try {
        const keys = await loadSeedExclusionKeys();
        excludeCache = { at: now, keys };
        return keys;
    } catch (error) {
        console.warn("[shuffle-pool] 读取排除集失败（沿用上次结果）", error);
        return excludeCache?.keys ?? new Set<string>();
    }
}

/**
 * 从池子里挑 `limit` 首歌。
 *
 * 流程：读全池 → 打分（Σ 标签权重 + ±5% 抖动）→ 排除（disliked / 收藏 /
 * 历史 / 调用方给的 `exclude`）→ 歌手上限（1 → 2 → 补满）。
 *
 * @param limit 要几首
 * @param exclude 调用方自己的排除集（如「本批已推过的」）
 * @returns 歌曲列表（失败返回空数组，**不抛错**）
 */
export async function pickPoolSongs(
    limit: number,
    exclude: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[]> {
    const target = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 0));
    if (target === 0) {
        return [];
    }
    try {
        const store = await getReadyPoolStore();
        const [rows, weightRows, seedKeys] = await Promise.all([
            store.getAllSongs(),
            store.getAllTagWeights(),
            loadExclusions(),
        ]);
        if (!rows || rows.length === 0) {
            return [];
        }
        const weights = new Map<string, number>();
        for (const row of weightRows ?? []) {
            if (row?.key && Number.isFinite(row.weight)) {
                weights.set(row.key, row.weight);
            }
        }
        /**
         * 一条标签权重都没有 = 没有任何口味信号（全新安装 / 用户清过数据）。
         *
         * 这时候池子里的歌跟用户毫无关系，打出来的分只剩 `scorePoolSongs` 里
         * 那 ±5% 的随机抖动 —— 出池等于「随机抽 30 首」。
         * 返回空，让调用方的空状态兜底（平台日推 / 热歌）接手，
         * 而不是往首页塞一堆随机歌。
         */
        if (weights.size === 0) {
            return [];
        }
        // 调用方的 exclude 与「收藏 / 历史」取并集：池子的目的是推**没听过**的歌
        const merged = new Set<string>(exclude ?? []);
        for (const key of seedKeys) {
            merged.add(key);
        }
        const scored = scorePoolSongs(rows, weights, merged);
        return pickWithArtistCap(scored, target);
    } catch (error) {
        console.warn("[shuffle-pool] 出池失败（返回空列表）", error);
        return [];
    }
}

/** 池子现状 + 冷却基准 + 上轮统计 */
interface IPoolContext {
    snapshot: {
        songs: number;
        playlists: number;
        tags: number;
        latestSongUpdatedAt: number | null;
    };
    /** 冷却基准（见 `sync.resolveSyncBasis`） */
    basis: number | null;
    lastStats: ICrawlResult | undefined;
}

/**
 * 读一次池子现状（统计 / 冷却基准 / 上轮结果）。
 *
 * @returns 上下文（库不可用时全 0 / null，**不抛错**）
 */
async function readPoolContext(): Promise<IPoolContext> {
    // 先等「打开 / 降级」这件事落地，再并发读：否则首次调用会拿到一个还没打开的 Dexie
    const store = await getReadyPoolStore();
    const [snapshot, lastRunAt, lastProgressAt, lastStats] = await Promise.all([
        readPoolSnapshot(),
        store.getMeta<number>("lastRunAt"),
        store.getMeta<number>("lastProgressAt"),
        store.getMeta<ICrawlResult>("lastStats"),
    ]);
    const basis = resolveSyncBasis({
        lastRunAt,
        lastProgressAt,
        latestSongUpdatedAt: snapshot.latestSongUpdatedAt,
        songs: snapshot.songs,
    });
    return { snapshot, basis, lastStats };
}

/**
 * 上下文 → 对外统计。
 *
 * @param context 池子上下文
 * @returns 统计
 */
function statsOf(context: IPoolContext): IShufflePoolStats {
    const added = context.lastStats?.added;
    return {
        songs: context.snapshot.songs,
        playlists: context.snapshot.playlists,
        tags: context.snapshot.tags,
        lastRunAt: context.basis,
        lastRunAdded: Number.isFinite(added) ? Math.max(0, added as number) : 0,
    };
}

/**
 * 取当前统计（**不触发同步**）。
 *
 * @returns 统计（库不可用时全 0）
 */
export async function getShufflePoolStats(): Promise<IShufflePoolStats> {
    try {
        return statsOf(await readPoolContext());
    } catch (error) {
        console.warn("[shuffle-pool] 读取统计失败", error);
        return emptyStats();
    }
}

/**
 * 真的跑一轮同步（**等待完成**）。
 *
 * 给「手动刷新」按钮 / 测试用。启动路径请用 {@link syncShufflePoolIfDue}（不阻塞）。
 *
 * @param options 预算等选项
 * @returns 本轮结果（异常时 `failed: true`，**不抛错**）
 */
export async function runShufflePoolNow(
    options: { maxPlaylists?: number } = {},
): Promise<ICrawlResult> {
    const startedAt = Date.now();
    if (running) {
        // 已有同步在跑：不叠加请求，直接给一个「本轮没做事」的结果
        return {
            playlists: 0,
            songsTouched: 0,
            added: 0,
            tags: 0,
            tagWeights: 0,
            removed: 0,
            aborted: false,
            failed: false,
            lastRunAt: null,
            durationMs: 0,
        };
    }
    running = true;
    try {
        const store = await getReadyPoolStore();
        const result = await crawlShufflePool(store, platformPoolSource, {
            maxPlaylists: options.maxPlaylists,
            loadSeeds: loadSeedSongs,
        });
        // 用户在同步期间听了歌 → 排除集可能过期，直接作废缓存
        excludeCache = null;
        return result;
    } catch (error) {
        console.warn("[shuffle-pool] 同步异常（已忽略）", error);
        return {
            playlists: 0,
            songsTouched: 0,
            added: 0,
            tags: 0,
            tagWeights: 0,
            removed: 0,
            aborted: false,
            failed: true,
            lastRunAt: null,
            durationMs: Math.max(0, Date.now() - startedAt),
        };
    } finally {
        running = false;
    }
}

/**
 * 启动时调用：距上次同步 < 22h 直接返回，否则**后台**跑一轮。
 *
 * 返回的是**当前**（同步前）的统计：同步可能要跑 1~2 分钟，
 * 启动路径不能等它 —— UI 下次读 `getShufflePoolStats()` 就能看到新数字。
 *
 * ## 冷却判断的三个信号（见 `sync.ts`）
 *
 * 只看 `lastRunAt` 会踩坑：上一轮中途被杀（用户退出应用）时 `lastRunAt` 根本没写，
 * 于是每次启动都被判成冷启动、反复跑满预算。所以用
 * `max(lastRunAt, lastProgressAt)`，两者都没有但池里有歌时再用池内最新
 * `updatedAt` 兜底。
 *
 * 预算同理：**只有池子真的空（songs === 0）才给冷启动预算**，
 * 「有歌但没 lastRunAt」是异常退出，不是冷启动。
 *
 * @param options `force` 忽略 22h 冷却；`maxPlaylists` 单轮预算
 * @returns 当前统计（**不抛错**）
 */
export async function syncShufflePoolIfDue(
    options: { force?: boolean; maxPlaylists?: number } = {},
): Promise<IShufflePoolStats> {
    try {
        const context = await readPoolContext();
        if (!options.force && context.basis !== null) {
            const age = Date.now() - context.basis;
            if (age >= 0 && age < POOL.SYNC_INTERVAL_MS) {
                return statsOf(context);
            }
        }
        const maxPlaylists = resolveRunBudget({
            songs: context.snapshot.songs,
            requested: options.maxPlaylists,
        });
        // **不 await**：启动路径不阻塞（异常已在 runShufflePoolNow 内部吞掉）
        void runShufflePoolNow({ maxPlaylists });
        return statsOf(context);
    } catch (error) {
        console.warn("[shuffle-pool] 后台同步调度失败（已忽略）", error);
        return emptyStats();
    }
}

/**
 * 喜欢 / 不喜欢：调整该歌**所有标签**的权重，并标记歌曲状态。
 *
 * `+1` → 每个标签 +0.2、`state = "liked"`；
 * `-1` → 每个标签 -0.35、`state = "disliked"`（下一次出池就排除它）。
 * 权重钳在 [-2, 2]。池子里没有这首歌时**静默返回**（不是错误）。
 *
 * @param song 歌曲
 * @param delta `1` = 喜欢，`-1` = 不喜欢
 */
export async function recordPoolFeedback(
    song: IMusic.IMusicItem,
    delta: 1 | -1,
): Promise<void> {
    try {
        await applyPoolFeedback(await getReadyPoolStore(), song, delta);
    } catch (error) {
        // 反馈失败不该影响用户操作（喜欢按钮已经点下去了，主库那边也记了）
        console.warn("[shuffle-pool] 反馈写入失败（已忽略）", error);
    }
}

/**
 * 供测试 / 调试：拿**当前生效**的存储端口（不要用它绕开上面的 API 写数据）。
 *
 * 降级态下返回的是内存版 —— 这正是「刷歌在库坏掉时仍然能跑」的实现细节，
 * 调试入口（`window.__shufflePool`）看到的就是真实生效的那一份。
 *
 * @returns 存储端口
 */
export function getPoolStore(): IPoolStore {
    return getActivePoolStore();
}

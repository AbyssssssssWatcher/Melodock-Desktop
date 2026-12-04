/**
 * @file renderer/core/music-sheet/aggregate-refresh.ts
 * @description
 * **聚合订阅歌单的「按源重算」**（依赖注入，零 Dexie / 零 React）。
 *
 * ## 语义边界（用户原话）
 * - 聚合**为收藏**（`aggregateMode` 缺省 / `"snapshot"`）：本地快照，用户可增删歌曲，
 *   只在「新建 / 手动刷新」时算一次；
 * - 聚合**为订阅**（`aggregateMode === "subscribe"`）：跟随来源歌单持续同步、只读。
 *   来源订阅歌单每次同步到新内容后，这张聚合必须**重算**，否则用户会看到「源歌单多了一首，
 *   聚合里没有」。
 *
 * ## 为什么必须和「新建聚合」用同一套口径
 * `components/Modal/templates/CreateAggregateSheet` 用的是
 * `flattenSheetSongs` + `mergeAggregateMusicList(..., { preferPlatforms: AGGREGATE_PREFER_PLATFORMS })`。
 * 同步重算只要有一处口径不同（比如忘了 `preferPlatforms`、或者跳过水合直接读 thin refs），
 * 就会出现「刚新建是 512 首，一分钟后变成 777 首」这种自己打自己的现象。
 *
 * ## ⚠️ 输入必须先水合
 * 库里 `musicList` 只有 `{platform, id}`，直接喂给去重会全部落到「空身份」→ 一条都合并不掉。
 * 所以这里只接受 `getSheetSongsForMerge`（内部 `bulkGet` `musicStore`）的结果。
 *
 * ## 空结果：来源真被清空 vs 来源不见了
 * - **来源歌单还在、但一首歌都没有** → 聚合确实该空（`allowEmpty: true`）；
 * - **来源歌单找不到（已取消订阅 / 已删除）** → 不能据此清空聚合，
 *   那只是「这一份数据没读到」，一律记进 `aggregateFailedSources` 并保留原内容。
 *
 * ## 本文件**不发任何网络请求**（用户原话 d）
 *
 * > 聚合歌单的同步不根据链接来同步，而是根据本地记录的订阅歌单来同步。……数据直接读取
 * > 当前已经订阅的歌单内容就行。
 *
 * 这里的全部依赖都是本地的：`getAllSheets`（内存快照）、`getSheetSongsForMerge`
 * （Dexie `bulkGet` `musicStore`）、`replaceSheetMusicList` / `updateAggregateMeta`（Dexie 写）。
 * **不要**在这里引入 `PlatformAdapter.parseSheet` / `loadFeed` / 任何 http 客户端 ——
 * 聚合订阅的重算速度与平台风控都不该被它影响。想改远端内容，是「来源订阅歌单」的职责，
 * 它同步成功后由 `sync/index.ts` 级联到这里。
 */

import {
    AGGREGATE_PREFER_PLATFORMS,
    mergeAggregateMusicList,
} from "./aggregate-dedupe";
import { flattenSheetSongs, type ISheetSongsGroup } from "./aggregate-hydrate";
import type { IReplaceSheetMusicListResult } from "./backend/write-service";

/** 聚合重算依赖 */
export interface IAggregateRefreshDeps {
    /** 全量歌单（同步读内存快照） */
    getAllSheets: () => readonly IMusic.IDBMusicSheetItem[];
    /** 批量取歌单完整曲目（`MusicSheet.frontend.getSheetSongsForMerge`） */
    getSheetSongsForMerge: (ids: readonly string[]) => Promise<unknown[]>;
    /** 整体替换歌单内容（唯一内容写入入口） */
    replaceSheetMusicList: (
        sheetId: string,
        list: IMusic.IMusicItem[],
        options: unknown,
    ) => Promise<IReplaceSheetMusicListResult>;
    /** 更新聚合元信息（来源 / 失败来源） */
    updateAggregateMeta: (sheetId: string, patch: unknown) => Promise<boolean>;
    /** 当前时间戳 */
    now?: () => number;
}

/** 聚合重算结果 */
export interface IAggregateRefreshResult {
    /** 是否成功（内容写入成功） */
    ok: boolean;
    /** 写入后的歌曲数 */
    total: number;
    /**
     * 内容是否真的变了（有歌进 / 有歌出）。
     *
     * 供 UI 区分「已同步最新内容」与「已是最新」：聚合重算每次都写一遍内容，
     * 但绝大多数时候差集为空 —— 用户点了「更新」却看到「已更新」会以为白点了。
     */
    changed?: boolean;
    /**
     * 未成功的诊断 key：
     * - `notAggregateSubscribe` 不是「聚合订阅」歌单
     * - `noSourceSheets` 一个来源都没找到（**不清空内容**，等下次）
     * - `replaceFailed` 内容写入失败（歌单被删 / 事务异常）
     */
    reason?: string;
}

/**
 * 聚合重算的**单飞锁**（同一个聚合同一时刻只允许一条重算路径）。
 *
 * ## 为什么需要
 * 聚合订阅的重算有两类入口：
 * 1. 用户打开聚合歌单 / 点页头「更新」→ `syncSheetNow(id, reason)` 走本地重算；
 * 2. 某张来源订阅歌单同步到新内容后，级联重算引用它的聚合。
 *
 * 两条路的去重集合原本各自独立，于是「来源刚变 + 用户恰好在看这张聚合」时
 * 会并发重算同一张聚合。结果幂等（连跑两次逐条相同、Dexie 事务串行），
 * 但白烧 CPU 与写盘，而聚合重算要 `bulkGet` 上千行 `musicStore`，并不便宜。
 *
 * 所以把「正在重算的 sheetId」提升成**两条路共享**的集合，
 * 谁先拿到谁跑，另一条直接跳过（跳过不算失败；宿主的界面会提示「正在刷新」）。
 *
 * ⚠️ 聚合订阅**不再有独立的分钟级调度**（原「每分钟一拍」已删除，见 `sync/index.ts`）：
 * 它的内容只在「用户点开 / 点更新」与「来源同步到新内容」两个时刻重算。
 */
export interface IAggregateRefreshLock {
    /**
     * 尝试取得独占权。
     *
     * @param sheetId 聚合歌单 id
     * @returns `true` = 拿到（调用方**必须**在 `finally` 里 `release`）；
     *   `false` = 另一条路径正在重算这张聚合
     */
    tryAcquire(sheetId: string): boolean;
    /** 释放独占权 */
    release(sheetId: string): void;
    /** 是否正在重算 */
    isBusy(sheetId: string): boolean;
    /** 当前在重算的聚合 id（诊断 / 单测观察用） */
    busyIds(): string[];
}

/**
 * 创建一个单飞锁（生产在 `sync/index.ts` 里做成模块级单例，测试可各自新建）。
 *
 * @returns 锁实例
 *
 * @example
 * const lock = createAggregateRefreshLock();
 * if (!lock.tryAcquire(id)) {
 *     // 另一条路径正在重算，跳过本次（结果幂等，重复跑只是浪费）
 * } else {
 *     try { await refreshAggregateSheet(id, deps); } finally { lock.release(id); }
 * }
 */
export function createAggregateRefreshLock(): IAggregateRefreshLock {
    const busy = new Set<string>();
    return {
        tryAcquire(sheetId: string): boolean {
            if (!sheetId || busy.has(sheetId)) {
                return false;
            }
            busy.add(sheetId);
            return true;
        },
        release(sheetId: string): void {
            busy.delete(sheetId);
        },
        isBusy(sheetId: string): boolean {
            return busy.has(sheetId);
        },
        busyIds(): string[] {
            return [...busy];
        },
    };
}

/**
 * 把 `getSheetSongsForMerge` 的返回值收敛成 `ISheetSongsGroup[]`。
 *
 * deps 里声明为 `unknown[]`（避免本文件依赖 backend 的导出结构），
 * 生产实现返回的就是 `ISheetSongsGroup[]`；这里做一次防御性校验，
 * 免得某天 backend 改了返回结构，聚合被静默算成空。
 *
 * @param raw 原始返回
 */
function normalizeGroups(raw: unknown[]): ISheetSongsGroup[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const groups: ISheetSongsGroup[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") {
            continue;
        }
        const group = item as ISheetSongsGroup;
        if (typeof group.sheetId !== "string" || !group.sheetId) {
            continue;
        }
        groups.push({
            sheetId: group.sheetId,
            songs: Array.isArray(group.songs) ? group.songs : [],
            hydratedCount: typeof group.hydratedCount === "number" ? group.hydratedCount : 0,
            albumMissingCount:
                typeof group.albumMissingCount === "number" ? group.albumMissingCount : 0,
            error: typeof group.error === "string" ? group.error : undefined,
        });
    }
    return groups;
}

/**
 * 按来源重算一张聚合订阅歌单。
 *
 * 步骤：
 * 1. 校验歌单存在且是 `type === "aggregate" && aggregateMode === "subscribe"`；
 * 2. 用 `aggregateSources` 的 `(source, sourceListId)` 反查本地 `subscribed` 歌单拿 sheetId；
 *    找不到的来源记进 `aggregateFailedSources`；
 * 3. 水合 → 拼接 → 无界口径合并去重（与「新建聚合」同一套）；
 * 4. `replaceSheetMusicList(..., { allowEmpty: true, syncState: { status: "ok", syncedAt } })`；
 * 5. `updateAggregateMeta` 回写来源的 `lastFetchedAt` 与失败来源。
 *
 * @param sheetId 聚合歌单 id
 * @param deps 依赖
 * @returns 结果（`ok: false` 时 `reason` 说明原因）
 *
 * @example
 * // 来源订阅歌单同步到新歌后
 * const r = await refreshAggregateSheet(aggregateId, deps);
 * if (!r.ok) console.warn("聚合未刷新", r.reason);
 */
export async function refreshAggregateSheet(
    sheetId: string,
    deps: IAggregateRefreshDeps,
): Promise<IAggregateRefreshResult> {
    const now = deps.now ?? Date.now;
    const allSheets = deps.getAllSheets() ?? [];
    const sheet = allSheets.find((item) => item?.id === sheetId);

    if (!sheet || sheet.type !== "aggregate" || sheet.aggregateMode !== "subscribe") {
        return { ok: false, total: 0, reason: "notAggregateSubscribe" };
    }

    const timestamp = now();
    const sources = Array.isArray(sheet.aggregateSources) ? sheet.aggregateSources : [];
    const sourceSheetIds: string[] = [];
    const nextSources: ISheet.IAggregateSourceMeta[] = [];
    const failedSources: ISheet.IAggregateFailedSource[] = [];

    for (const meta of sources) {
        if (!meta || typeof meta.sourceListId !== "string" || !meta.sourceListId) {
            continue;
        }
        const matched = allSheets.find(
            (item) =>
                item?.type === "subscribed" &&
                item.sourcePlatform === meta.source &&
                item.sourceListId === meta.sourceListId,
        );
        if (!matched) {
            // 来源被取消订阅 / 删除：把它从「可用来源」里剔掉，但**不清空聚合内容**
            failedSources.push({
                source: meta.source,
                sourceListId: meta.sourceListId,
                reason: "未找到对应的订阅歌单（可能已被取消订阅或删除）",
                failedAt: timestamp,
            });
            nextSources.push(meta);
            continue;
        }
        sourceSheetIds.push(matched.id);
        nextSources.push({ ...meta, lastFetchedAt: timestamp });
    }

    if (!sourceSheetIds.length) {
        // 一个来源都找不到：这次没有任何新信息，保留现有内容，只把失败来源记下来
        await deps.updateAggregateMeta(sheetId, {
            aggregateSources: nextSources,
            aggregateFailedSources: failedSources,
        });
        return { ok: false, total: 0, reason: "noSourceSheets" };
    }

    const groups = normalizeGroups(await deps.getSheetSongsForMerge(sourceSheetIds));
    for (const group of groups) {
        if (group.error) {
            // 歌单在「找到 → 水合」之间被删了（弹窗/同步并发）：同样不能当成「空歌单」
            failedSources.push({
                source:
                    (allSheets.find((item) => item?.id === group.sheetId)?.sourcePlatform ??
                        "wy") as ISheet.IAggregateFailedSource["source"],
                sourceListId:
                    allSheets.find((item) => item?.id === group.sheetId)?.sourceListId ??
                    group.sheetId,
                reason: group.error,
                failedAt: timestamp,
            });
        }
    }

    const songs = flattenSheetSongs(groups);
    const merged = mergeAggregateMusicList(songs, {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });
    if (!merged.hydrated) {
        // 没水合成功 = 去重等于没做（条数会偏多），必须留痕
        console.warn(
            `[music-sheet:aggregate-refresh] 聚合 ${sheetId} 曲目未水合：` +
                `${merged.unmergeable}/${merged.total} 条缺身份信息，去重可能失效`,
        );
    }

    const replace = await deps.replaceSheetMusicList(sheetId, merged.musicList, {
        // 聚合的空是合法的：来源歌单可能真被清空了
        allowEmpty: true,
        syncState: { status: "ok", syncedAt: timestamp },
    });

    await deps.updateAggregateMeta(sheetId, {
        aggregateSources: nextSources,
        aggregateFailedSources: failedSources,
    });

    if (!replace.ok) {
        return { ok: false, total: replace.total, reason: replace.reason ?? "replaceFailed" };
    }
    return { ok: true, total: replace.total, changed: replace.changed };
}

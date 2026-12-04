/**
 * 歌单写入服务内核（T13）
 *
 * 本文件只做两件事：**算差集** + **在调用方给的 DB 上执行事务**。
 * 不含 Dexie 实例、不含内存缓存、不含 i18n —— 这样它可以在 Node 里被单测直接 import，
 * 而不需要拉起整个 Electron 渲染进程（`backend/index.ts` 会 import `default-sheet` → i18n → `window`）。
 *
 * 不可破坏的不变式（ARCHITECTURE §8.2 / T04 迁移已固化）：
 * 1. 任何改 `musicList` 的写入必须走差集（removed 减 `$$ref` / added 加 `$$ref`），
 *    **禁止「先删光再插入」** —— 那会把仍被其它歌单引用的歌从 `musicStore` 删掉；
 * 2. 一次写入 = 一个 `transaction("rw", sheets, musicStore)`，中途失败整体回滚；
 * 3. `updateAt` 只在**内容真的变化**时更新；`lastSyncedAt / syncStatus` 每次同步都写。
 */

import { musicRefSymbol, sortIndexSymbol, timeStampSymbol } from "@/common/constant";
import {
    evaluateSyncShrink,
    type IShrinkGuardItem,
} from "../sync/shrink-guard";

/** 歌单内的一首歌的引用（`musicList` 里只存主键） */
export interface ISheetMusicRef {
    platform: string;
    id: string;
}

/** 同步状态补丁（`syncedAt` 会落到 `lastSyncedAt` 字段） */
export interface ISheetSyncStatePatch {
    /** 展示态：idle / ok / failed（列表页角标用） */
    status?: SheetSyncStatus;
    /** 面向用户的失败原因 */
    error?: string;
    /** 诊断用的失败类型（HTTP verdict 或解析层业务态） */
    errorKind?: SheetSyncErrorKind;
    /** 本次同步动作的时间（落 `lastSyncedAt`） */
    syncedAt?: number;
}

/** `replaceSheetMusicList` 的选项 */
export interface IReplaceSheetMusicListOptions {
    /**
     * 允许把歌单清空（默认 false）
     *
     * 上游解析失败时经常返回空数组，此时**绝不能**清空用户已有歌单（PRD 硬要求）。
     * 只有确认「远端歌单确实是空的」（如 `declaredTotal === 0`）时才显式传 true。
     */
    allowEmpty?: boolean;
    /** 无条件更新 `updateAt`（「立即同步」按钮用） */
    force?: boolean;
    /** 同步状态补丁（与内容写入同一次事务提交） */
    syncState?: ISheetSyncStatePatch;
    /**
     * **同步减少保护**（W5，仅订阅同步会传）。
     *
     * 传了它，且「平台返回非空、本地非空、被删条目数 >= threshold」时，
     * 本次写入**一行都不写**，返回 `reason: "shrinkBlocked"`，
     * 由上层弹窗让用户确认是「本地保留」还是「按平台删除」。
     *
     * 不传（导入 / 聚合 / 拖动排序等其它调用方）→ 行为与改造前逐字节一致。
     */
    shrinkGuard?: {
        /** 触发阈值；`<= 0` 表示关闭保护 */
        threshold: number;
    };
}

/** 失败原因 */
export type ReplaceSheetMusicListReason =
    | "sheetNotFound"
    | "emptyBlocked"
    | "shrinkBlocked"
    | "error";

/** 写入结果 */
export interface IReplaceSheetMusicListResult {
    ok: boolean;
    reason?: ReplaceSheetMusicListReason;
    /** 集合是否变化（有歌进/出）—— 决定是否更新 `updateAt` */
    changed: boolean;
    /** 顺序是否变化（集合不变、仅位置不同）—— 只影响 `musicList` 落库顺序 */
    orderChanged: boolean;
    /** 新增引用条数 */
    added: number;
    /** 移除引用条数 */
    removed: number;
    /** 保留（本来就在）的条数 */
    kept: number;
    /** 因重复被丢弃的条数 */
    deduped: number;
    /** 写入后的歌曲总数 */
    total: number;
    /**
     * **仅 `shrinkBlocked`**：被本次同步删掉的本地条目（带标题，供弹窗展示）。
     *
     * 命中减少保护时写入层不落任何内容，但会先把 `removedRefs` 对应的
     * `musicStore` 行一次 `bulkGet` 出来，供 UI 列给用户看。
     */
    removedItems?: IShrinkGuardItem[];
    /** **仅 `shrinkBlocked`**：本地合法引用条数 */
    localCount?: number;
    /** **仅 `shrinkBlocked`**：平台返回去重后的条数 */
    remoteCount?: number;
}

/** 差集计划（纯函数产出，便于单测） */
export interface ISheetMusicReplacePlan {
    /** 去重后的目标引用序列（保序） */
    nextRefs: ISheetMusicRef[];
    /** 需要减引用的旧引用 */
    removedRefs: ISheetMusicRef[];
    /** 需要加引用的歌曲（带完整信息，用于建行） */
    addedItems: IMusic.IMusicItem[];
    /**
     * **集合**是否变化（有歌进/出）。决定是否更新 `updateAt`。
     * 纯顺序变化不算内容变化（见 `orderChanged`）：`updateAt` 语义是「歌单里有哪些歌变了」。
     */
    changed: boolean;
    /** 顺序是否变化（集合不变，仅位置不同）。只影响 `musicList` 的落库顺序，不动 `updateAt`。 */
    orderChanged: boolean;
    /** 被去重丢弃的条数 */
    deduped: number;
}

/**
 * 写入服务依赖的最小 Dexie 子集。
 * 生产传 `musicSheetDB`，单测传内存实现（见 `__tests__/replace-sheet-music-list.test.ts`）。
 */
export interface ISheetMusicStoreLike {
    sheets: {
        get(id: string): Promise<IMusic.IDBMusicSheetItem | undefined>;
        update(id: string, changes: Record<string, unknown>): Promise<unknown>;
        toArray(): Promise<IMusic.IDBMusicSheetItem[]>;
    };
    musicStore: {
        bulkGet(keys: Array<[string, string]>): Promise<Array<Record<string, any> | undefined>>;
        bulkPut(items: Array<Record<string, any>>): Promise<unknown>;
        bulkDelete(keys: Array<[string, string]>): Promise<unknown>;
    };
    transaction(
        mode: "rw" | "r",
        tables: unknown[],
        scope: () => Promise<unknown>,
    ): Promise<unknown>;
}

/** 引用 key（与 `getMediaPrimaryKey` 同口径，分隔符用 \u0000 避免与 id 内容冲突） */
export function refKey(item: { platform: string; id: string }): string {
    return `${item.platform}\u0000${item.id}`;
}

/**
 * 计算「把歌单内容替换为 newMusicList」所需的差集（**纯函数，无副作用**）。
 *
 * 去重策略：同一首歌出现多次时**保留第一次出现的位置**，后续重复丢弃。
 * 理由：订阅同步时上游偶发重复，「保序」比「保留最后一次」更符合用户对歌单顺序的预期；
 * 且丢弃位置确定的项不会造成「同一首歌在列表里跳来跳去」。
 *
 * @param oldRefs 当前歌单的引用序列
 * @param newMusicList 目标歌曲列表
 */
export function planSheetMusicReplace(
    oldRefs: IMedia.IMediaBase[],
    newMusicList: IMusic.IMusicItem[],
): ISheetMusicReplacePlan {
    const nextRefs: ISheetMusicRef[] = [];
    const addedItems: IMusic.IMusicItem[] = [];
    const seenNewKeys = new Set<string>();
    const oldKeySet = new Set<string>();

    for (const ref of oldRefs ?? []) {
        if (ref && ref.platform !== undefined && ref.id !== undefined) {
            oldKeySet.add(refKey(ref));
        }
    }

    for (const item of newMusicList ?? []) {
        if (!item || item.platform === undefined || item.id === undefined) {
            continue;
        }
        const key = refKey(item);
        if (seenNewKeys.has(key)) {
            continue;
        }
        seenNewKeys.add(key);
        nextRefs.push({ platform: item.platform, id: item.id });
        if (!oldKeySet.has(key)) {
            addedItems.push(item);
        }
    }

    const removedRefs = (oldRefs ?? []).filter(
        (ref) => ref && !seenNewKeys.has(refKey(ref)),
    );

    // 「内容变化」= 集合变化（有歌进 / 有歌出），而不是顺序变化。
    // 理由：`updateAt` 供「最近更新排序」与「有更新」角标使用，纯重排不该触发提醒；
    // 用户主动拖拽排序走 `updateSheetMusicOrder`，那边显式写 `updateAt`。
    const changed = removedRefs.length > 0 || addedItems.length > 0;

    const oldKeysOrdered = (oldRefs ?? []).map((ref) => refKey(ref));
    const newKeysOrdered = nextRefs.map((ref) => refKey(ref));
    const orderChanged =
        !changed &&
        oldKeysOrdered.some((key, index) => key !== newKeysOrdered[index]);

    const deduped = Math.max(0, (newMusicList ?? []).length - nextRefs.length);

    return {
        nextRefs,
        removedRefs: removedRefs.map((ref) => ({ platform: ref.platform, id: ref.id })),
        addedItems,
        changed,
        orderChanged,
        deduped,
    };
}

/**
 * 把同步状态补丁翻译成入库字段（`syncedAt` → `lastSyncedAt`）。
 *
 * 语义约束：
 * - `status: "ok"` 时**必须清掉**上一次的失败痕迹，否则列表角标会一直挂红点；
 * - `status: "failed"` 时必须有 `errorKind`，缺失则落 `"unknown"`。
 *
 * @param patch 状态补丁
 */
export function toSyncStatePatch(patch?: ISheetSyncStatePatch): Record<string, unknown> {
    if (!patch) {
        return {};
    }
    const result: Record<string, unknown> = {};
    if (patch.status !== undefined) {
        result.syncStatus = patch.status;
    }
    if (patch.syncedAt !== undefined) {
        result.lastSyncedAt = patch.syncedAt;
    }
    if (patch.status === "failed") {
        result.syncError = patch.error ?? "同步失败";
        result.syncErrorKind = patch.errorKind ?? "unknown";
    } else if (patch.status === "ok" || patch.status === "shrinkSkipped") {
        // `shrinkSkipped`（同步被减少保护拦下、按本地保留）不是失败态：
        // 清掉上一次的失败痕迹，列表角标不要再挂着红点。
        result.syncError = undefined;
        result.syncErrorKind = undefined;
    }
    return result;
}

/** 差集写入的事务结果 */
export interface IExecuteReplaceOutput {
    result: IReplaceSheetMusicListResult;
    /** 写入后的 `musicList`（供调用方同步内存缓存；未写入时为 undefined） */
    musicList?: IMedia.IMediaBase[];
    /** 实际提交的歌单字段补丁（供调用方同步内存缓存） */
    sheetPatch?: Record<string, unknown>;
}

/**
 * 差集写入的执行体（**事务边界在这里**）。
 *
 * 读与写全部在同一个 `transaction("rw", sheets, musicStore)` 内完成，
 * 因此并发调用会被 Dexie 串行化，不会出现「两次写入各自基于过期快照」把 `$$ref` 算成负数。
 *
 * @param db Dexie 子集（生产传 `musicSheetDB`）
 * @param sheetId 歌单 id
 * @param newMusicList 目标列表
 * @param options 选项
 * @param now 当前时间戳（注入以便测试）
 */
export async function executeSheetMusicReplace(
    db: ISheetMusicStoreLike,
    sheetId: string,
    newMusicList: IMusic.IMusicItem[],
    options: IReplaceSheetMusicListOptions = {},
    now: number = Date.now(),
): Promise<IExecuteReplaceOutput> {
    const raw = await db.transaction("rw", [db.sheets, db.musicStore], async () => {
        const sheet = await db.sheets.get(sheetId);
        if (!sheet) {
            return {
                result: {
                    ok: false,
                    reason: "sheetNotFound" as ReplaceSheetMusicListReason,
                    changed: false,
                    orderChanged: false,
                    added: 0,
                    removed: 0,
                    kept: 0,
                    deduped: 0,
                    total: 0,
                },
            } as IExecuteReplaceOutput;
        }

        const oldRefs = (sheet.musicList ?? []) as IMedia.IMediaBase[];
        const plan = planSheetMusicReplace(oldRefs, newMusicList);

        // —— 空结果保护：不清空内容，只把「解析结果是空」记成失败态 ——
        if ((newMusicList ?? []).length === 0 && !options.allowEmpty) {
            const failedPatch = toSyncStatePatch({
                status: "failed",
                error: options.syncState?.error ?? "未获取到任何歌曲，已保留原歌单内容",
                errorKind: options.syncState?.errorKind ?? "emptyResult",
                /**
                 * ⚠️ 这里**不传 `syncedAt`**。
                 *
                 * `syncedAt` 会落到 `lastSyncedAt`，而该字段的语义是「最近一次**成功**同步」。
                 * 空结果保护是**失败态**（内容没拿到、原样保留），推进 `lastSyncedAt`
                 * 会让 UI 显示「刚刚同步成功」，而歌单其实一首都没更新 —— 而且下次到期
                 * 判断也会被这个错误的时间戳带偏。
                 *
                 * 注意：调用方 `upsertSubscribedSheet` 传的是 `{ status: "ok", syncedAt }`，
                 * 所以 `options.syncState?.syncedAt` 在这条路径上**是有值的**，
                 * 不能靠「调用方不传」来兜底，必须在这里主动丢弃。
                 */
            });
            await db.sheets.update(sheetId, failedPatch);
            return {
                result: {
                    ok: false,
                    reason: "emptyBlocked" as ReplaceSheetMusicListReason,
                    changed: false,
                    orderChanged: false,
                    added: 0,
                    removed: 0,
                    kept: oldRefs.length,
                    deduped: 0,
                    total: oldRefs.length,
                },
                sheetPatch: failedPatch,
            } as IExecuteReplaceOutput;
        }

        // —— 1.5) 减少保护（W5）：平台非空但本地被删太多 —— 不写任何一行 ——
        //
        // 必须在「空结果保护」之后：空列表是 `emptyBlocked` 的语义（本次没拿到内容），
        // 而这里处理的是「拿到了，但比本地少很多」—— 平台接口抖动 / 风控半截列表 /
        // 账号切错都会长这样。只有调用方显式传 `shrinkGuard` 才可能命中，
        // 因此导入 / 聚合 / 排序等其它写入路径的行为完全不变。
        if (options.shrinkGuard) {
            const guard = evaluateSyncShrink({
                localItems: oldRefs as unknown as IShrinkGuardItem[],
                remoteItems: newMusicList as unknown as IShrinkGuardItem[],
                threshold: options.shrinkGuard.threshold,
            });
            if (guard.shrink) {
                // 复用「减引用」本来就要做的 bulkGet，只为把标题带进弹窗；
                // 这里**不写**任何内容 / 状态，事务提交时等于什么都没发生。
                const removedRows = await db.musicStore.bulkGet(
                    guard.removed.map(
                        (ref) => [ref.platform, ref.id] as [string, string],
                    ),
                );
                const removedItems = guard.removed.map((ref, index) => {
                    const row = removedRows[index];
                    const title =
                        typeof row?.title === "string" && row.title
                            ? row.title
                            : ref.title;
                    const artist =
                        typeof row?.artist === "string" && row.artist
                            ? row.artist
                            : ref.artist;
                    return {
                        platform: ref.platform,
                        id: ref.id,
                        ...(title ? { title } : {}),
                        ...(artist ? { artist } : {}),
                    };
                });
                return {
                    result: {
                        ok: false,
                        reason: "shrinkBlocked" as ReplaceSheetMusicListReason,
                        changed: false,
                        orderChanged: false,
                        added: 0,
                        removed: removedItems.length,
                        kept: oldRefs.length,
                        deduped: 0,
                        total: oldRefs.length,
                        removedItems,
                        localCount: guard.localCount,
                        remoteCount: guard.remoteCount,
                    },
                } as IExecuteReplaceOutput;
            }
        }

        // —— 1) 减引用：removed 的 $$ref 减 1，归零才删行 ——
        const toDelete: Array<[string, string]> = [];
        const toPut: Array<Record<string, any>> = [];
        if (plan.removedRefs.length) {
            const removedRows = await db.musicStore.bulkGet(
                plan.removedRefs.map((ref) => [ref.platform, ref.id] as [string, string]),
            );
            for (const row of removedRows) {
                if (!row) {
                    // 行已不存在（历史脏数据）：跳过，不让它把整次写入搞挂
                    continue;
                }
                const nextRef = (row[musicRefSymbol] ?? 0) - 1;
                if (nextRef <= 0) {
                    toDelete.push([row.platform, row.id]);
                } else {
                    row[musicRefSymbol] = nextRef;
                    toPut.push(row);
                }
            }
        }

        // —— 2) 加引用：存在则 +1，不存在则以 $$ref=1 建行 ——
        if (plan.addedItems.length) {
            const addedKeys = plan.addedItems.map(
                (item) => [item.platform, item.id] as [string, string],
            );
            const existingRows = await db.musicStore.bulkGet(addedKeys);
            const existingByKey = new Map<string, Record<string, any>>();
            for (const row of existingRows) {
                if (row) {
                    existingByKey.set(refKey(row as unknown as ISheetMusicRef), row);
                }
            }
            for (const item of plan.addedItems) {
                const row = existingByKey.get(refKey(item));
                if (row) {
                    row[musicRefSymbol] = (row[musicRefSymbol] ?? 0) + 1;
                    toPut.push(row);
                } else {
                    // 完整歌曲信息只在这里写一次；之后 musicStore 已有行就不再重复写
                    toPut.push({ ...item, [musicRefSymbol]: 1 });
                }
            }
        }

        if (toDelete.length) {
            await db.musicStore.bulkDelete(toDelete);
        }
        if (toPut.length) {
            await db.musicStore.bulkPut(toPut);
        }

        // —— 3) 重组 musicList：顺序 = 传入顺序；只刷新位置符号，不动 $$ref ——
        const oldRefByKey = new Map<string, IMedia.IMediaBase>();
        for (const ref of oldRefs) {
            if (ref) {
                oldRefByKey.set(refKey(ref), ref);
            }
        }
        const addedKeySet = new Set(plan.addedItems.map((item) => refKey(item)));
        const musicList = plan.nextRefs.map((ref, index) => {
            const key = refKey(ref);
            const oldRef = oldRefByKey.get(key);
            const entry: Record<string | symbol, any> = {
                platform: ref.platform,
                id: ref.id,
                // 位置符号按最终顺序刷新（纯顺序变化只影响它）
                [sortIndexSymbol]: index,
            };
            const oldTimestamp = oldRef?.[timeStampSymbol];
            if (typeof oldTimestamp === "number") {
                entry[timeStampSymbol] = oldTimestamp;
            } else if (addedKeySet.has(key)) {
                entry[timeStampSymbol] = now;
            }
            return entry;
        });

        // —— 4) 更新歌单：内容变化（或 force）才动 updateAt ——
        const sheetPatch: Record<string, unknown> = { musicList };
        if (plan.changed || options.force) {
            sheetPatch.updateAt = now;
        }
        const lastItem = newMusicList.length ? newMusicList[newMusicList.length - 1] : undefined;
        if (lastItem?.artwork) {
            sheetPatch.artwork = lastItem.artwork;
        }
        Object.assign(sheetPatch, toSyncStatePatch(options.syncState));
        await db.sheets.update(sheetId, sheetPatch);

        return {
            result: {
                ok: true,
                changed: plan.changed,
                orderChanged: plan.orderChanged,
                added: plan.addedItems.length,
                removed: plan.removedRefs.length,
                kept: plan.nextRefs.length - plan.addedItems.length,
                deduped: plan.deduped,
                total: plan.nextRefs.length,
            },
            musicList: musicList as unknown as IMedia.IMediaBase[],
            sheetPatch,
        } as IExecuteReplaceOutput;
    });

    return raw as IExecuteReplaceOutput;
}

/**
 * 只更新同步状态的执行体（**绝不碰 `musicList`**）。
 *
 * 单独抽出来的价值在类型层面：这里能写的字段只有
 * `syncStatus / syncError / syncErrorKind / lastSyncedAt`，
 * 想「顺手改内容」都没有入口。
 *
 * @param db Dexie 子集
 * @param sheetId 歌单 id
 * @param patch 状态补丁
 * @returns 提交的字段补丁（未写入时为 null）
 */
export async function executeUpdateSyncState(
    db: ISheetMusicStoreLike,
    sheetId: string,
    patch: ISheetSyncStatePatch,
): Promise<Record<string, unknown> | null> {
    const sheetPatch = toSyncStatePatch(patch);
    if (Object.keys(sheetPatch).length === 0) {
        return null;
    }
    const affected = await db.sheets.update(sheetId, sheetPatch);
    if (!affected) {
        return null;
    }
    return sheetPatch;
}

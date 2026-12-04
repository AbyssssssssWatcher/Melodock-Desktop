/**
 * 备份采集与恢复（Dexie 侧，T04）
 *
 * 纯粹的「格式 / 白名单 / 脱敏 / 组装」逻辑在 `./backup-schema.ts`（可在 Node 里单测），
 * 本文件只负责读写数据库，因此**不能**把业务规则写在这里。
 *
 * 恢复入口仍走 `src/renderer/core/backup-resume/index.ts`（保持向后兼容老备份文件）。
 */

import musicSheetDB from "./music-sheet-db";
import {
    buildBackupPayload,
    type IBackupPayload,
} from "./backup-schema";

export {
    BACKUP_SCHEMA_VERSION,
    BACKUP_SENSITIVE_FIELDS,
    BACKUP_TABLE_WHITELIST,
    buildBackupPayload,
    findSensitiveHits,
    pickAccountFields,
    sanitizeAiConfigForBackup,
} from "./backup-schema";
export type { IBackupPayload, IBackupSource } from "./backup-schema";

/**
 * 采集备份数据（白名单式）。
 *
 * 流程：
 * 1. 歌单：读 `sheets`，再按 `[platform+id]` 批量 join `musicStore` 拿歌曲详情；
 * 2. 其余白名单表直接 `toArray()`；
 * 3. 交给 `buildBackupPayload` 做脱敏与组装。
 *
 * @returns 可直接 `JSON.stringify` 的备份对象
 */
export async function collectBackupPayload(): Promise<IBackupPayload> {
    const [
        sheets,
        localMusicStore,
        playEvents,
        playPositions,
        playFirstSeen,
        recommendSnapshots,
        recommendQueue,
        dislikeItems,
        platformAccounts,
        aiConfig,
    ] = await Promise.all([
        musicSheetDB.sheets.toArray(),
        musicSheetDB.localMusicStore.toArray(),
        musicSheetDB.playEvents.toArray(),
        musicSheetDB.playPositions.toArray(),
        musicSheetDB.playFirstSeen.toArray(),
        musicSheetDB.recommendSnapshots.toArray(),
        musicSheetDB.recommendQueue.toArray(),
        musicSheetDB.dislikeItems.toArray(),
        musicSheetDB.platformAccounts.toArray(),
        musicSheetDB.aiConfig.get("default"),
    ]);

    // 歌单内联歌曲详情：musicList 里只有 { platform, id }
    const sheetMusicDetails: IMusic.IMusicItem[][] = [];
    for (const sheet of sheets) {
        const refs = (sheet.musicList ?? []).map(
            (item) => [item.platform, item.id] as [string, string],
        );
        const details = refs.length ? await musicSheetDB.musicStore.bulkGet(refs) : [];
        sheetMusicDetails.push((details.filter(Boolean) ?? []) as IMusic.IMusicItem[]);
    }

    return buildBackupPayload({
        sheets,
        sheetMusicDetails,
        localMusicStore,
        playEvents,
        playPositions,
        playFirstSeen,
        recommendSnapshots,
        recommendQueue,
        dislikeItems,
        platformAccounts,
        aiConfig: aiConfig ?? null,
    });
}

/** 恢复结果（供 UI 展示「恢复了哪些数据」） */
export interface IRestoreExtraResult {
    /** 成功写入的表名 → 行数 */
    restored: Record<string, number>;
    /** 被跳过的段（老备份文件没有这些段属正常） */
    skipped: string[];
}

/**
 * 恢复「除歌单以外」的数据段。
 *
 * 歌单由 `backup-resume` 走既有 `addSheet / addMusicToSheet` 流程，
 * 以保持 `$$ref` 引用计数正确（直接 bulkPut sheets 会导致引用计数错乱）。
 *
 * 幂等策略：一律 `bulkPut`（按主键覆盖），反复恢复不会产生重复行。
 *
 * @param payload 备份对象（老备份只有 `musicSheets`，其余段全部容忍缺失）
 */
export async function restoreExtraTables(payload: IBackupPayload): Promise<IRestoreExtraResult> {
    const restored: Record<string, number> = {};
    const skipped: string[] = [];

    /** 通用写入：数据为空则记为 skipped（老备份的常态） */
    const write = async (
        name: string,
        rows: unknown[] | undefined,
        put: (data: unknown[]) => Promise<unknown>,
    ): Promise<void> => {
        if (!Array.isArray(rows) || rows.length === 0) {
            skipped.push(name);
            return;
        }
        await put(rows);
        restored[name] = rows.length;
    };

    await musicSheetDB.transaction(
        "rw",
        [
            musicSheetDB.localMusicStore,
            musicSheetDB.playEvents,
            musicSheetDB.playPositions,
            musicSheetDB.playFirstSeen,
            musicSheetDB.recommendSnapshots,
            musicSheetDB.recommendQueue,
            musicSheetDB.dislikeItems,
            musicSheetDB.platformAccounts,
            musicSheetDB.aiConfig,
        ],
        async () => {
            await write("localMusicStore", payload.localMusicStore, (rows) =>
                musicSheetDB.localMusicStore.bulkPut(rows as any),
            );
            await write("playEvents", payload.playEvents, (rows) =>
                musicSheetDB.playEvents.bulkPut(rows as IEcho.IPlayEvent[]),
            );
            await write("playPositions", payload.playPositions, (rows) =>
                musicSheetDB.playPositions.bulkPut(rows as IEcho.IPlayPosition[]),
            );
            await write("playFirstSeen", payload.playFirstSeen, (rows) =>
                musicSheetDB.playFirstSeen.bulkPut(rows as IEcho.IPlayFirstSeen[]),
            );
            await write("recommendSnapshots", payload.recommendSnapshots, (rows) =>
                musicSheetDB.recommendSnapshots.bulkPut(rows as IRecommend.IRecommendSnapshot[]),
            );
            await write("recommendQueue", payload.recommendQueue, (rows) =>
                musicSheetDB.recommendQueue.bulkPut(rows as IRecommend.IRecommendQueue[]),
            );
            await write("dislikeItems", payload.dislikeItems, (rows) =>
                musicSheetDB.dislikeItems.bulkPut(rows as IRecommend.IDislikeItem[]),
            );
            // 凭证不跨机 → 恢复后一律 guest，由启动校验（T23）决定是否重新扫码
            await write(
                "platformAccounts",
                payload.platformAccounts?.map((account) => ({
                    ...account,
                    status: "guest" as const,
                    lastError: undefined,
                })),
                (rows) => musicSheetDB.platformAccounts.bulkPut(rows as IAccount.IPlatformAccount[]),
            );
            if (payload.aiConfig) {
                await musicSheetDB.aiConfig.put({
                    ...payload.aiConfig,
                    // 句柄不跟着备份走，恢复后需用户重填 Key
                    secretRef: "",
                });
                restored.aiConfig = 1;
            } else {
                skipped.push("aiConfig");
            }
        },
    );

    return { restored, skipped };
}

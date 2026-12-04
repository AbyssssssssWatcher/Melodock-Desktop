/**
 * Dexie v1.1 → v3 迁移定义（T04）
 *
 * 设计约束（ARCHITECTURE §6.2）：
 * 1. **跳号升级**：Dexie 允许 `1.1 → 3`，不需要造 v2；
 * 2. **`upgrade()` 只做内存字段赋值**：事务内超时会整体回滚，所以不做网络、不做聚合、不读别的表；
 * 3. **幂等**：所有赋值都前置 `if (!x)`，连续启动多次结果一致；
 * 4. 唯一需要动存量数据的地方是「老歌单补 `type` / `updateAt`」，逻辑抽成本文件的**纯函数**，
 *    这样迁移可以在无 IndexedDB 环境下被脚本直接验证（见 `scripts/spike-db-migration.ts`）。
 */

import type { Transaction } from "dexie";

/**
 * 「我喜欢」歌单的固定 id —— **故意独立于 `constant.FAVORITE_SHEET_ID`**。
 *
 * 迁移脚本里的值必须**冻结在「当时的历史」**：它要能正确识别老库里那批数据，
 * 跟着业务常量漂移反而会把历史数据认错。当前与 `constant.FAVORITE_SHEET_ID` 同值，
 * 这是「故意的同值」，不是「漏改的重复」—— 改那边**不要顺手改这里**。
 */
export const DEFAULT_FAVORITE_SHEET_ID = "favorite";

/** 合法的歌单类型集合（用于迁移时的防御性归一） */
const VALID_SHEET_TYPES: SheetType[] = ["local", "favorite", "subscribed", "aggregate"];

/**
 * Dexie v3 的完整 schema（**必须与 ARCHITECTURE §6.2 完全一致**，共 14 张表）
 *
 * 索引设计要点：
 * - `sheets` 加 `type` 索引：「我的」页按类型分组查询；
 * - `musicStore` **不加 `normKey` 索引**：加索引要回填存量行，回填失败会让歌曲「消失」，
 *   而聚合去重每次全量拉取后在内存算，索引零收益（架构硬约束）；
 * - 新表全部独立，与 `sheets` 无索引关联，可单独清空。
 */
export const SHEET_DB_V3_STORES: Record<string, string> = {
    sheets: "&id, title, artist, createAt, $$sortIndex, type",

    musicStore: "[platform+id], title, artist, album",
    localMusicStore: "[platform+id], title, artist, album, $$localPath",

    // —— 播放与回响（P0-8 / P0-9 / P1-4）——
    playEvents: "&id, startedAt, [platform+musicId]",
    playPositions: "&key, updatedAt",
    playFirstSeen: "&key, firstPlayedAt",
    playMonthlySummary: "&month",

    // —— 平台账号（P0-17 / P0-18）——
    platformAccounts: "&platform, status",
    platformCredentials: "&platform, secretRef",

    // —— 推荐（P0-19 / P0-21 / P0-22）——
    recommendSnapshots: "&id, [platform+date], fetchedAt",
    recommendQueue: "&id, updatedAt",
    dislikeItems: "&id, normKey, createdAt",

    // —— AI（P2-9）——
    aiConfig: "&id",
    aiInsightCache: "&month",
};

/** v3 应有的表名列表（供自检与测试断言） */
export const SHEET_DB_V3_TABLE_NAMES: string[] = Object.keys(SHEET_DB_V3_STORES);

/** v1.1 的历史 schema（**必须保留声明**，否则 Dexie 无法识别老库版本、会直接删库重建） */
export const SHEET_DB_V1_STORES: Record<string, string> = {
    sheets: "&id, title, artist, createAt, $$sortIndex",
    musicStore: "[platform+id], title, artist, album",
    localMusicStore: "[platform+id], title, artist, album, $$localPath",
};

/** 迁移时可以安全处理的最小歌单形态（不依赖 IMusic 命名空间的完整性） */
export interface IMigratableSheet {
    id?: string;
    type?: string | null;
    createAt?: number | null;
    updateAt?: number | null;
    [key: string]: unknown;
}

/**
 * 补齐单个歌单的 v3 字段（**纯函数、幂等**）。
 *
 * 规则：
 * - `type` 缺失或非法 → `id === "favorite"` 时 `favorite`，否则 `local`；
 * - `updateAt` 缺失 → 用 `createAt` 兜底，再兜底 `now`；
 * - 已存在的合法值一律不覆盖（幂等的关键）。
 *
 * @param sheet 歌单对象（会被就地修改）
 * @param now 当前时间戳（注入以便测试）
 * @returns 是否发生了修改
 */
export function migrateSheetToV3(sheet: IMigratableSheet, now: number = Date.now()): boolean {
    if (!sheet || typeof sheet !== "object") {
        return false;
    }
    let changed = false;

    const currentType = sheet.type as SheetType | null | undefined;
    if (!currentType || !VALID_SHEET_TYPES.includes(currentType)) {
        sheet.type = sheet.id === DEFAULT_FAVORITE_SHEET_ID ? "favorite" : "local";
        changed = true;
    }

    if (!sheet.updateAt) {
        sheet.updateAt = typeof sheet.createAt === "number" && sheet.createAt > 0 ? sheet.createAt : now;
        changed = true;
    }

    return changed;
}

/**
 * Dexie `.upgrade()` 的实现体。
 *
 * ⚠️ 事务内**只允许**读改写 `sheets` 一张表，不允许发请求、不允许跨表聚合
 * （跨表操作会拉长事务时间，超时回滚等于用户数据没升级）。
 *
 * @param tx Dexie 升级事务
 * @param now 当前时间戳（注入以便测试）
 */
export async function upgradeSheetsToV3(tx: Transaction, now: number = Date.now()): Promise<void> {
    await tx
        .table("sheets")
        .toCollection()
        .modify((sheet: IMigratableSheet) => {
            migrateSheetToV3(sheet, now);
        });
}

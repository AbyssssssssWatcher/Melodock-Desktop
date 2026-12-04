/**
 * @file renderer/core/db/migrations/v4.ts
 * @description
 * Dexie v4：新增 `playFailures` 表（播放失败记录，ARCHITECTURE §3.15 / §6.7）。
 *
 * ## 三条纪律（违反任一条都会造成"新表永远建不出来且不报错"）
 * 1. **必须新开 `version(4)`**。改 `version(3)` 的 `stores()` 对已经跑过 v3 的用户库
 *    **完全不生效** —— `Table playFailures does not exist` 只在首次写入时抛，控制台无任何提示。
 * 2. **不给 v4 写 `upgrade()`**。新表本来就是空的，`upgrade()` 里做任何事都是多余风险。
 * 3. **`version(1.1)` / `version(3)` 一个字不动**。删了 = 老用户库被当成未知版本 → 删库重建，数据全丢。
 *
 * ## 为什么 `id` 是主键、只索引 `failedAt`
 * `id = ${platform}:${musicId}`（`makeFailureId`），本身已含 platform，
 * 按平台筛选在 UI 侧对 50 条做内存过滤即可，不必多建一个索引。
 */

/** v4 的 store 定义：主键 id + failedAt 索引（列表按 failedAt 倒序） */
export const SHEET_DB_V4_STORES: Record<string, string> = {
    playFailures: "&id, failedAt",
};

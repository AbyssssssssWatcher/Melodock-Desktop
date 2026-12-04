/**
 * @file renderer/core/db/migrations/v5.ts
 * @description
 * Dexie v5：给 `dislikeItems` 补 `artist` 索引（刷歌推荐引擎的降权依据）。
 *
 * ## 为什么要改这张表而不是新建 `dislike` 表
 *
 * v3 已经把「不喜欢黑名单」建好了（`dislikeItems`，主键 `&id` = `${platform}:${musicId}`），
 * 而且它已经在备份白名单里。再建一张 `dislike` 表等于同一件事有两份真相：
 * 备份要同步两处、过滤要查两张表、早晚会出现「点过不喜欢但还在推」。
 * 所以本轮只做**补字段 + 补索引**。
 *
 * ## 三条纪律（与 v4 一致）
 *
 * 1. **必须新开 `version(5)`**：改 `version(3)` 的 `stores()` 对已经跑过 v3 的库完全不生效；
 * 2. **不写 `upgrade()`**：加索引 Dexie 会自己回填（行里没有 `artist` 的行不进索引，
 *    读取侧一律走 `toArray()` 内存聚合，不依赖索引完整性）。
 *    存量行数为 0~几百，回填成本可忽略；
 * 3. **`version(1.1)` / `version(3)` / `version(4)` 一个字不动** —— 删了老用户库会被当成未知版本而删库重建。
 *
 * ## 为什么加 `artist` 索引
 *
 * 「不喜欢」的惩罚是**按歌手**生效的（`getDislikedArtistWeights()`）。
 * 黑名单规模在几百条量级，全表 `toArray()` 也能跑，但索引让
 * 「某个歌手被点了几次不喜欢」能走 `where("artist").equals(name)` 的单键查询，
 * 后续做「不喜欢管理页」按歌手分组时不必再全表扫。
 */

/**
 * v5 的 store 定义。
 *
 * ⚠️ Dexie 的 `stores()` 是**整表覆盖**语义：这里必须把 `dislikeItems` 的
 * 全部索引重新列一遍，少写一个就等于删掉那个索引。
 */
export const SHEET_DB_V5_STORES: Record<string, string> = {
    // `&id` 主键 = `${platform}:${musicId}`；`artist` 供「按歌手聚合降权」
    dislikeItems: "&id, normKey, artist, createdAt",
};

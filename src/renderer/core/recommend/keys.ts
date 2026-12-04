/**
 * @file renderer/core/recommend/keys.ts
 * @description
 * 歌曲键的唯一构造口径（**纯函数，不 import 任何运行时依赖**）。
 *
 * ## 为什么必须收口成一个函数
 *
 * 同一件事在项目里已经有两套分隔符：
 * - `echo/recorder.ts` 的首次播放键、`seventeen.ts` 的曲目聚合键：`${platform}:${musicId}`；
 * - 数据库主键 `IRecommend.IDislikeItem.id`：`${platform}:${musicId}`；
 * - 而**刷歌层对外的集合键**（`options.exclude` / `dislikedSongs`）用 `|` 更好读，
 *   也避免与 id 里的 `:` 混淆。
 *
 * 两套并存必然出事（`wy|123` 与 `wy:123` 各自为政 → 「点过不喜欢还在推」）。
 * 所以这里把两件事都写死：
 * - `songKey()`：**刷歌层**内部与对外的集合键（`platform|musicId`）；
 * - `dislikeRowId()`：**数据库行主键**（`platform:musicId`，沿用 v3 既有约定，
 *   已经在备份白名单里，不改它就不会让老备份失配）。
 *
 * 读取 dislike 行时**永远用 `row.platform` + `row.musicId` 重新拼**，
 * 不解析 id 字符串 —— 解析是这类 bug 的最大来源（platform 里带 `:` 就劈错）。
 */

/**
 * 刷歌层歌曲键（集合/Set 用）。
 *
 * @param platform 音源源 key
 * @param musicId 歌曲 id
 * @returns `"platform|musicId"`
 */
export function songKey(platform: string, musicId: string): string {
    return `${platform ?? ""}|${musicId ?? ""}`;
}

/**
 * 从歌曲对象取刷歌层键。
 *
 * @param song 歌曲（`id` 或 `musicId` 任一存在即可）
 * @returns `"platform|musicId"`
 */
export function songKeyOf(song: {
    platform?: string;
    id?: string;
    musicId?: string;
}): string {
    const musicId = song?.musicId ?? song?.id ?? "";
    return songKey(song?.platform ?? "", musicId);
}

/**
 * 数据库行主键（`IRecommend.IDislikeItem.id` 的既有约定：`platform:musicId`）。
 *
 * @param platform 音源源 key
 * @param musicId 歌曲 id
 * @returns `"platform:musicId"`
 */
export function dislikeRowId(platform: string, musicId: string): string {
    return `${platform ?? ""}:${musicId ?? ""}`;
}

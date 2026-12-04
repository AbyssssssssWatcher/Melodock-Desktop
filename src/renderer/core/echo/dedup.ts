/**
 * @file renderer/core/echo/dedup.ts
 * @description
 * 「同一段播放」的重复行去重（**纯函数 / 非破坏性**）。
 *
 * ## 背景
 * `recorder.flush()` 的早期版本在「自然播完」这一条同步事件级联里被调用 3 次，
 * 三次都从 `PlayedTimer.onEnd()` 读到同一份 `accumulatedMs`，于是同一段播放
 * 写出 3 条 `id`（nanoid）不同、其余关键字段完全相同的 `playEvents` 行。
 * 写入端修复后，用户库里**已经存在的**重复行不能删（不改写 IndexedDB），
 * 只能在取数时按「同一段播放」合并，否则回响页仍会把一次播放显示成 3 次。
 *
 * ## 判据
 * `platform + musicId + startedAt + playedSec` 四元组完全相同 = 同一段播放。
 *
 * - **不含 `id`**：重复行仅 `id` 不同；
 * - **不含 `endedAt` / `sessionId`**：重复行各自取 `now()`、各自算会话，
 *   可能差几毫秒或生成不同 sessionId，纳入判据会漏合并；
 * - **不含 `title` / `artist` / `album` / `artwork`**：这些是快照，可能后来被
 *   `enrichEvents` 补全过，纳入判据同样会漏合并。
 *
 * 真实的两次播放 `startedAt`（墙钟毫秒）必然不同，因此不会被误合并；
 * 两首不同的歌 `musicId` 不同，也不会。
 *
 * 本文件不 import Dexie / track-player，可离线单测。
 */

/**
 * 生成「同一段播放」的判据键。
 *
 * 用 `JSON.stringify` 拼四元组而不是字符串分隔符：`platform` / `musicId`
 * 是音源插件给的原始 id，理论上可能包含任何字符，JSON 编码可避免拼接歧义。
 *
 * @param event 单条播放事件
 * @returns 判据键
 */
export function playSegmentKey(event: IEcho.IPlayEvent): string {
    return JSON.stringify([event.platform, event.musicId, event.startedAt, event.playedSec]);
}

/**
 * 按「同一段播放」去重，**保留首次出现的那条**（按输入顺序）。
 *
 * 只做过滤，不修改、不删除、不排序任何事件对象；返回的是新数组。
 * `loadEvents` 应在 `enrichEvents` 之前调用它，减少无谓的补全查询。
 *
 * @param events 原始事件（只读）
 * @returns 去重后的事件数组
 */
export function dedupPlayEvents(
    events: readonly IEcho.IPlayEvent[],
): IEcho.IPlayEvent[] {
    const seen = new Set<string>();
    const out: IEcho.IPlayEvent[] = [];
    for (const event of events) {
        if (!event) {
            continue;
        }
        const key = playSegmentKey(event);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push(event);
    }
    return out;
}

/**
 * @file components/MusicList/drop-target.ts
 * @description 拖拽排序的**纯逻辑**：落点边 → 插入下标 → 新数组（无 React / 无 DOM，可单测）。
 *
 * ## 为什么要抽出来
 *
 * P0 把「拖拽接收器塞进 `<tr>` 当额外 `<td>`」改成**行级 drag 事件**后，
 * 「指针落在行的上半 / 下半 → 插到第几位」这条映射从两个接收器组件的
 * `rowIndex` / `rowIndex + 1` 挪到了代码里。它是排序功能唯一的行为契约，
 * 必须可测（单测里没法真拖 DOM，但可以钉住数学）。
 *
 * ## 语义（与旧实现逐位一致）
 *
 * - `position="top"`（旧）等价于「本行上半」→ `insertIndex = rowIndex`
 * - `position="bottom"`（旧）等价于「本行下半」→ `insertIndex = rowIndex + 1`
 * - `moveListItemTo` 的 splice 口径与 `MusicList` 原来的 `_onDrop` 完全一致：
 *   `from > insert` 时插到 `insert`（往前移），否则插到 `insert - 1`（往后移）。
 *   `from === insert` 是「没有移动」，返回 `null`。
 */

import type { MusicListDropEdge } from "./row";

/**
 * 本列表拖拽的 `dataTransfer.itemTag` **值**（跨组件约定值，只此一份）。
 *
 * ⚠️ 注意区分两件事：
 * - **format（键）** 会被规范强制转小写（`setData("itemTag", …)` 之后 `types` 里是
 *   `"itemtag"`），比较 format 时必须**大小写无关**（见 {@link hasMusicListDragPayload}）；
 * - **value（值）** 原样保存，`getData` 拿回来仍是 `"musiclist"`，可以直接 `===` 比较。
 *
 * 上一版把 format 当值比（`types.includes("itemTag")`），`dragover` 永远早退 ——
 * 插入指示线因此**从不显示**（QA 复审 D1）。
 */
export const MUSIC_LIST_DRAG_TAG = "musiclist";

/** `startDrag` 写入的 format（键）：规范统一小写，这里直接用小写，避免再踩一次大小写 */
export const DRAG_FORMAT_ITEM_INDEX = "itemindex";

/** `startDrag` 写入的 tag format（键）；小写同上 */
export const DRAG_FORMAT_ITEM_TAG = "itemtag";

/**
 * 判断 `dataTransfer.types` 里有没有「本应用拖拽」的载荷。
 *
 * ## 为什么必须归一化大小写
 *
 * HTML 规范规定：`setData(format, value)` 的 `format` 会被**转成小写 ASCII**，
 * 于是 `setData("itemTag", …)` 之后 `dataTransfer.types` 是 `["itemindex","itemtag"]`。
 * 直接 `types.includes("itemTag")` 恒 `false` —— `dragover` 提前 return、
 * 插入指示线永不出现（排序能成功只是因为别处还有一段无条件的 `preventDefault`，
 * 属于「碰巧能用」）。
 *
 * 这里对**每个** type 做 `toLowerCase()` 再比，所以大小写两种写法都能命中；
 * `dragover` / `drop` 等所有判定都只走这一个函数，不会再出现「一处大写一处小写」。
 *
 * @param types `event.dataTransfer.types`（可能为 `null` / 未知结构）
 * @returns 是否是本应用的拖拽载荷
 */
export function hasMusicListDragPayload(
    types: readonly string[] | null | undefined,
): boolean {
    if (!types || typeof types.length !== "number") {
        return false;
    }
    for (let index = 0; index < types.length; index += 1) {
        const value = types[index];
        if (typeof value === "string" && value.toLowerCase() === DRAG_FORMAT_ITEM_TAG) {
            return true;
        }
    }
    return false;
}

/**
 * 判断 `getData("itemTag")` 拿到的**值**是不是本列表的拖拽。
 *
 * 值不会被规范化成小写，但仍做一次 trim + 大小写无关比较：tag 常量将来若改成
 * 大写（`"MusicList"`），这里不会静默失效。
 *
 * @param tag `getData` 读到的值（可能为空串 / null）
 * @param expected 期望值（缺省 {@link MUSIC_LIST_DRAG_TAG}）
 * @returns 是否属于本列表
 */
export function isMusicListDragTag(
    tag: string | null | undefined,
    expected: string = MUSIC_LIST_DRAG_TAG,
): boolean {
    if (typeof tag !== "string" || typeof expected !== "string") {
        return false;
    }
    return tag.trim().toLowerCase() === expected.trim().toLowerCase();
}

/**
 * 落点边 → 插入下标（`0 ... length`）。
 *
 * @param rowIndex 指针所在行的下标（行模型下标）
 * @param edge 指针落在行的上边缘还是下边缘
 * @returns 插入下标；行下标非法时返回 `-1`
 */
export function resolveDropInsertIndex(
    rowIndex: number,
    edge: MusicListDropEdge,
): number {
    if (!Number.isInteger(rowIndex) || rowIndex < 0) {
        return -1;
    }
    return edge === "top" ? rowIndex : rowIndex + 1;
}

/**
 * 把 `fromIndex` 那一条移到 `insertIndex` 位置，返回**新数组**。
 *
 * @param list 原列表（不修改）
 * @param fromIndex 被拖动条目的下标
 * @param insertIndex 插入位置（`0 ... list.length`）
 * @returns 新数组；**没有移动**（下标越界 / `from === insert`）时返回 `null`
 */
export function moveListItemTo<T>(
    list: readonly T[],
    fromIndex: number,
    insertIndex: number,
): T[] | null {
    if (!Array.isArray(list)) {
        return null;
    }
    if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= list.length) {
        return null;
    }
    if (!Number.isInteger(insertIndex) || insertIndex < 0 || insertIndex > list.length) {
        return null;
    }
    if (fromIndex === insertIndex) {
        return null;
    }

    const next = list.slice(0, fromIndex).concat(list.slice(fromIndex + 1));
    next.splice(fromIndex > insertIndex ? insertIndex : insertIndex - 1, 0, list[fromIndex]);
    return next;
}
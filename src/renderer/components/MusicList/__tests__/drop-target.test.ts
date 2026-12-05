/**
 * @file components/MusicList/__tests__/drop-target.test.ts
 * @description 拖拽排序的**行为契约**（`../drop-target.ts`）：
 * 落点边 → 插入下标 → 重排后的列表。
 *
 * ## 为什么需要这份单测
 *
 * P0 把「拖拽接收器塞进 `<tr>` 当额外 `<td>`」改成**行级 drag 事件**，
 * 插入位置的映射从「两个接收器组件的 rowIndex / rowIndex+1」挪进了代码。
 * 单测没法真的拖 DOM，但可以把这条**数学契约**钉死：
 * - 上半 = 插到本行**之前**，下半 = 插到本行**之后**；
 * - 上移 / 下移两个方向的 splice 口径与旧实现完全一致；
 * - 没有移动时返回 `null`（调用方据此不落库，不会白写一次顺序）。
 *
 * 运行：`npx tsx --test src/renderer/components/MusicList/__tests__/drop-target.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    DRAG_FORMAT_ITEM_TAG,
    MUSIC_LIST_DRAG_TAG,
    hasMusicListDragPayload,
    isMusicListDragTag,
    moveListItemBefore,
    moveListItemTo,
    resolveDropInsertIndex,
} from "../drop-target";

/** 四条数据，便于肉眼核对顺序 */
const LIST = ["a", "b", "c", "d"];

test("[边→下标] 上半 = 本行之前；下半 = 本行之后（与旧 DragReceiver 的 top/bottom 等价）", () => {
    assert.equal(resolveDropInsertIndex(0, "top"), 0, "第 1 行上半 → 插到最前");
    assert.equal(resolveDropInsertIndex(0, "bottom"), 1);
    assert.equal(resolveDropInsertIndex(3, "top"), 3);
    assert.equal(resolveDropInsertIndex(3, "bottom"), 4, "最后一行下半 → 插到末尾");
});

test("[边→下标] 非法行下标 → -1（调用方直接放弃，不会误插）", () => {
    assert.equal(resolveDropInsertIndex(-1, "top"), -1);
    assert.equal(resolveDropInsertIndex(Number.NaN, "bottom"), -1);
    assert.equal(resolveDropInsertIndex(1.5, "top"), -1);
});

test("[重排] 往后移：把第 1 条插到第 3 行之前 → b 移到 a 前面", () => {
    // from=0, insert=2（第 3 行上半）：原实现 splice(from>to? to : to-1)=1
    assert.deepEqual(moveListItemTo(LIST, 0, 2), ["b", "a", "c", "d"]);
});

test("[重排] 往下拖到自己的下半 → 顺序不变但仍是「有移动」的新数组", () => {
    // from=1, insert=2：与旧实现一致，onDragEnd 拿到同顺序新数组（落库幂等）
    assert.deepEqual(moveListItemTo(LIST, 1, 2), ["a", "b", "c", "d"]);
});

test("[重排] 往前移：把第 4 条插到最前", () => {
    assert.deepEqual(moveListItemTo(LIST, 3, 0), ["d", "a", "b", "c"]);
});

test("[重排] 把第 1 条拖到最后一行下半 → 移到末尾", () => {
    assert.deepEqual(moveListItemTo(LIST, 0, 4), ["b", "c", "d", "a"]);
});

test("[重排] 拖到自己所在行的上半 → 没有移动（返回 null，不落库）", () => {
    assert.equal(moveListItemTo(LIST, 2, 2), null);
});

test("[重排] 下标越界一律 null（不产生新数组、不丢元素）", () => {
    assert.equal(moveListItemTo(LIST, -1, 0), null);
    assert.equal(moveListItemTo(LIST, 4, 0), null);
    assert.equal(moveListItemTo(LIST, 0, -1), null);
    assert.equal(moveListItemTo(LIST, 0, 5), null);
});

test("[重排] 不修改入参，且任何一次重排都**不丢元素、不造新元素**", () => {
    const original = [...LIST];
    const moved = moveListItemTo(LIST, 0, 3);

    assert.deepEqual(LIST, original, "入参必须保持不变");
    assert.notEqual(moved, LIST, "返回的是新数组");
    assert.equal(moved?.length, LIST.length, "长度必须一致（丢歌 = 数据事故）");
    assert.deepEqual([...(moved ?? [])].sort(), [...LIST].sort(), "元素集合必须一致");
});

test("[重排] 单元素列表：拖到自己 → null", () => {
    assert.equal(moveListItemTo(["x"], 0, 0), null);
    assert.deepEqual(moveListItemTo(["x"], 0, 1), ["x"], "插到末尾仍然是同一条");
});

test("[重排] 过滤态语义：只重排传入的可见子集（隐藏项不参与、也不会被删）", () => {
    // 调用方（Body）传给 MusicList 的是「过滤后的可见列表」，
    // 由 `applyLikedDisplayOrder` 把可见子集的新顺序套回完整列表。
    const visible = ["a", "c"]; // b / d 被搜索过滤掉
    const reordered = moveListItemTo(visible, 0, 2);

    assert.deepEqual(reordered, ["c", "a"], "只调整可见的两条");
    assert.equal(reordered?.length, visible.length, "不会把隐藏项带进来，也不会丢掉可见项");
});
/* ------------------------------------------------------------------ */
/* D1 回归：dragover 的 tag 判定必须**大小写无关**                     */
/* ------------------------------------------------------------------ */

test("[D1] `setData` 的 format 被规范转小写：types = [\"itemindex\",\"itemtag\"] 必须命中", () => {
    // 这就是 QA 复审实测到的真实形态；上一版 `types.includes("itemTag")` 在这里恒 false
    assert.equal(hasMusicListDragPayload(["itemindex", "itemtag"]), true);
    assert.equal(DRAG_FORMAT_ITEM_TAG, "itemtag", "format 常量本身必须是全小写");
});

test("[D1] 万一浏览器不规范化大小写，也要命中（逐项 toLowerCase 比较）", () => {
    assert.equal(hasMusicListDragPayload(["itemIndex", "itemTag"]), true);
    assert.equal(hasMusicListDragPayload(["ITEMTAG"]), true);
});

test("[D1] 没有本列表载荷时不命中（不会把外部拖拽当成排序）", () => {
    assert.equal(hasMusicListDragPayload([]), false);
    assert.equal(hasMusicListDragPayload(["text/plain"]), false);
    assert.equal(hasMusicListDragPayload(["files"]), false);
    assert.equal(hasMusicListDragPayload(["itemindex"]), false, "只有 itemindex、缺 itemtag 不算");
    assert.equal(hasMusicListDragPayload(null), false);
    assert.equal(hasMusicListDragPayload(undefined), false);
});

test("[D1] drop 阶段比较的是**值**：itemTag 的值大小写/空白都不敏感，但别的 tag 不认", () => {
    assert.equal(isMusicListDragTag(MUSIC_LIST_DRAG_TAG), true);
    assert.equal(isMusicListDragTag("  musiclist  "), true);
    assert.equal(isMusicListDragTag("MusicList"), true);
    assert.equal(isMusicListDragTag("platform-like-order"), false);
    assert.equal(isMusicListDragTag(""), false);
    assert.equal(isMusicListDragTag(null), false);
});

/* ------------------------------------------------------------------ */
/* 需求「移动歌曲 → 移到第 N 首之前」（moveListItemBefore）             */
/* ------------------------------------------------------------------ */

test("[移动歌曲] 第 N 首之前 → 插入位 = N-1：把第 2 条移到第 1 首之前", () => {
    // from=1, beforeN=1 → insertIndex=0 → 移到最前
    assert.deepEqual(moveListItemBefore(LIST, 1, 1), ["b", "a", "c", "d"]);
});

test("[移动歌曲] 把第 1 条移到第 4 首之前（下移）→ 落在第 3 位、仍在第 4 首之前", () => {
    // from=0, beforeN=4 → insertIndex=3 → splice(2) → b,c,a,d
    assert.deepEqual(moveListItemBefore(LIST, 0, 4), ["b", "c", "a", "d"]);
});

test("[移动歌曲] 移到最末首之前：把第 4 条移到第 2 首之前（上移）", () => {
    // from=3, beforeN=2 → insertIndex=1 → splice(1) → a,d,b,c
    assert.deepEqual(moveListItemBefore(LIST, 3, 2), ["a", "d", "b", "c"]);
});

test("[移动歌曲] 等价 no-op：beforeN 指向当前项自身 → null（不落库）", () => {
    // from=2, beforeN=3 → insertIndex=2 → moveListItemTo 返回 null（from===insert）
    assert.equal(moveListItemBefore(LIST, 2, 3), null);
});

test("[移动歌曲] 等价 no-op：把当前项移到「它的下一项之前」→ 顺序不变 → null", () => {
    // from=1, beforeN=3 → insertIndex=2 → moveListItemTo 返回同序新数组 → 判等价为 null
    assert.equal(moveListItemBefore(LIST, 1, 3), null);
});

test("[移动歌曲] 非法入参一律 null（越界 / NaN / 小数 / 非数组，不产生新数组）", () => {
    assert.equal(moveListItemBefore(LIST, -1, 1), null);
    assert.equal(moveListItemBefore(LIST, 4, 1), null);
    assert.equal(moveListItemBefore(LIST, 0, 0), null);
    assert.equal(moveListItemBefore(LIST, 0, 5), null, "beforeN 超过 length 视为非法");
    assert.equal(moveListItemBefore(LIST, 0, 1.5), null);
    assert.equal(moveListItemBefore(LIST, Number.NaN, 1), null);
    assert.equal(moveListItemBefore(null as unknown as string[], 0, 1), null);
});

test("[移动歌曲] 过滤态：只在可见子集上移动，隐藏项不参与也不丢", () => {
    const visible = ["a", "c"]; // b / d 被搜索过滤掉
    assert.deepEqual(moveListItemBefore(visible, 1, 1), ["c", "a"]);
    assert.equal(moveListItemBefore(visible, 0, 1), null, "移到自身之前 = no-op");
});

test("[移动歌曲] 不修改入参，元素集合守恒（丢歌 = 数据事故）", () => {
    const original = [...LIST];
    const moved = moveListItemBefore(LIST, 0, 3);
    assert.deepEqual(LIST, original, "入参必须保持不变");
    assert.equal(moved?.length, LIST.length);
    assert.deepEqual([...(moved ?? [])].sort(), [...LIST].sort());
});
/**
 * @file components/DragReceiver/__tests__/auto-scroll.test.ts
 * @description 拖拽边缘自动滚动的**纯数学**单测（`../auto-scroll.ts`）。
 *
 * ## 守的是什么
 *
 * 边缘自动滚动最核心、最容易写错的是「按距离比例的线性速度 + 上下方向 + 边界夹取」。
 * 这里直接跑生产实现 {@link calcAutoScrollDelta}，覆盖：
 * - 指针在中间（距两侧都 >= band）→ 0；
 * - 贴近上/下边缘 → 方向正确、速度随距离线性变化；
 * - 越过边缘（落在容器外）→ 夹到最大速度；
 * - 恰好距 band → 0（连续，无突跳）。
 *
 * ## 为什么不用 DOM
 *
 * 仓库没有 jsdom。{@link beginDragAutoScroll} 依赖真实 `window` / `getComputedStyle` /
 * `requestAnimationFrame` / 事件派发，只能真机或 Electron 冒烟验证；但真正会算错的
 * 「速度/方向」逻辑被抽成了纯函数，可在这里确定性地锁死。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { calcAutoScrollDelta, EDGE_BAND, MAX_SPEED_PER_FRAME } from "../auto-scroll";

const TOP = 100;
const BOTTOM = 700; // 高度 600
const BAND = 72;
const MAX = 18;

test("指针在容器中部: 不滚动", () => {
    assert.equal(calcAutoScrollDelta(400, TOP, BOTTOM, BAND, MAX), 0);
});

test("指针恰好距上/下边缘 = band: 边界为 0（连续，无突跳）", () => {
    // 距上边缘 = band → 0
    assert.equal(calcAutoScrollDelta(TOP + BAND, TOP, BOTTOM, BAND, MAX), 0);
    // 距下边缘 = band → 0
    assert.equal(calcAutoScrollDelta(BOTTOM - BAND, TOP, BOTTOM, BAND, MAX), 0);
});

test("贴近上边缘: 向上滚, 且越近越快(负值)", () => {
    // 指针正好在上边缘 → 最大向上速度
    assert.equal(calcAutoScrollDelta(TOP, TOP, BOTTOM, BAND, MAX), -MAX);
    // 距上边缘 band/2 → 约一半速度
    const half = calcAutoScrollDelta(TOP + BAND / 2, TOP, BOTTOM, BAND, MAX);
    assert.ok(half < 0);
    assert.equal(half, -Math.round(MAX * 0.5));
});

test("贴近下边缘: 向下滚, 且越近越快(正值)", () => {
    assert.equal(calcAutoScrollDelta(BOTTOM, TOP, BOTTOM, BAND, MAX), MAX);
    const half = calcAutoScrollDelta(BOTTOM - BAND / 2, TOP, BOTTOM, BAND, MAX);
    assert.ok(half > 0);
    assert.equal(half, Math.round(MAX * 0.5));
});

test("越过边缘(指针在容器外): 夹到最大速度", () => {
    // 指针远在容器顶部之上 → 最大向上
    assert.equal(calcAutoScrollDelta(TOP - 500, TOP, BOTTOM, BAND, MAX), -MAX);
    // 指针远在容器底部之下 → 最大向下
    assert.equal(calcAutoScrollDelta(BOTTOM + 500, TOP, BOTTOM, BAND, MAX), MAX);
});

test("速度随距离单调递增(上/下)", () => {
    const upNear = calcAutoScrollDelta(TOP + 4, TOP, BOTTOM, BAND, MAX);
    const upFar = calcAutoScrollDelta(TOP + 60, TOP, BOTTOM, BAND, MAX);
    // 都是负值：越靠近边缘(越小距离)绝对值越大
    assert.ok(Math.abs(upNear) >= Math.abs(upFar));

    const downNear = calcAutoScrollDelta(BOTTOM - 4, TOP, BOTTOM, BAND, MAX);
    const downFar = calcAutoScrollDelta(BOTTOM - 60, TOP, BOTTOM, BAND, MAX);
    assert.ok(downNear >= downFar);
});

test("非法入参: 返回 0（NaN 指针 / 非正 band/maxSpeed）", () => {
    assert.equal(calcAutoScrollDelta(Number.NaN, TOP, BOTTOM, BAND, MAX), 0);
    assert.equal(calcAutoScrollDelta(TOP, TOP, BOTTOM, 0, MAX), 0);
    assert.equal(calcAutoScrollDelta(TOP, TOP, BOTTOM, BAND, 0), 0);
});

test("常量取值符合需求口径(band≈72, 最大速度≈18px/帧)", () => {
    assert.equal(EDGE_BAND, 72);
    assert.equal(MAX_SPEED_PER_FRAME, 18);
});

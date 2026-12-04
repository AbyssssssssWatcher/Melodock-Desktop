/**
 * @file main/__tests__/window-animate.test.ts
 * @description
 * 窗口变形动画的纯函数单测。
 *
 * 守的是三件事：
 * 1. **端点精确**：progress 0 / 1 必须等于起点 / 终点 —— 差 1px 就会让
 *    「退出后窗口比原来小一圈」，而且逐次进出会累积；
 * 2. **clamp**：超界的进度（负数 / >1）不能把窗口甩到屏幕外；
 * 3. **缓动曲线**：ease-out cubic 的端点必须是 0 / 1（否则首尾帧会跳）。
 *
 * 运行：`npx tsx --test src/main/__tests__/window-animate.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { easeOutCubic, interpolateBounds } from "../window-animate";

/** 起点：横屏主窗口 */
const FROM: Electron.Rectangle = { x: 100, y: 120, width: 1050, height: 700 };
/** 终点：居中后的竖屏卡片 */
const TO: Electron.Rectangle = { x: 640, y: 60, width: 640, height: 960 };

test("progress = 0 等于起点，progress = 1 等于终点", () => {
    assert.deepEqual(interpolateBounds(FROM, TO, 0), FROM);
    assert.deepEqual(interpolateBounds(FROM, TO, 1), TO);
});

test("progress = 0.5 各字段落在两端中间（取整误差 ≤ 1）", () => {
    const mid = interpolateBounds(FROM, TO, 0.5);
    for (const key of ["x", "y", "width", "height"] as const) {
        const expected = (FROM[key] + TO[key]) / 2;
        assert.ok(
            Math.abs(mid[key] - expected) <= 1,
            `${key} 不是中间值：${mid[key]}（期望约 ${expected}）`,
        );
    }
});

test("越界进度被 clamp 到 0 / 1", () => {
    assert.deepEqual(interpolateBounds(FROM, TO, -0.5), FROM);
    assert.deepEqual(interpolateBounds(FROM, TO, 1.5), TO);
    // NaN 也不能让 setBounds 收到 NaN
    assert.deepEqual(interpolateBounds(FROM, TO, Number.NaN), FROM);
});

test("插值结果永远是整数（setBounds 只接受整数）", () => {
    for (let step = 0; step <= 10; step += 1) {
        const bounds = interpolateBounds(FROM, TO, step / 10);
        for (const key of ["x", "y", "width", "height"] as const) {
            assert.ok(
                Number.isInteger(bounds[key]),
                `progress=${step / 10} 的 ${key} 不是整数：${bounds[key]}`,
            );
        }
    }
});

test("easeOutCubic 端点精确、中点约 0.875", () => {
    assert.equal(easeOutCubic(0), 0);
    assert.equal(easeOutCubic(1), 1);
    assert.ok(Math.abs(easeOutCubic(0.5) - 0.875) < 1e-9);
    // 前段必须比线性快（ease-out 的定义），后段比线性慢
    assert.ok(easeOutCubic(0.25) > 0.25);
    assert.ok(easeOutCubic(0.75) < 1);
});

test("easeOutCubic 也做 clamp", () => {
    assert.equal(easeOutCubic(-1), 0);
    assert.equal(easeOutCubic(2), 1);
    assert.equal(easeOutCubic(Number.NaN), 0);
});

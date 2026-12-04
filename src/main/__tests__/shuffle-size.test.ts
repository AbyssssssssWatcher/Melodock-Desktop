/**
 * @file main/__tests__/shuffle-size.test.ts
 * @description
 * 刷歌模式竖屏尺寸计算的单测。
 *
 * 守的是三件事：
 * 1. **比例恒为 2:3**（允许 1px 取整误差）—— 比例错了窗口就不是竖屏；
 * 2. **高度夹在 [640, 1120]** —— 1080p 屏放得下，720p 屏也不至于挤死；
 * 3. **整数** —— `setSize` 只吃整数，浮点会被静默截断，随后 `setAspectRatio`
 *    就和真实尺寸对不上。
 *
 * 运行：`npx tsx --test src/main/__tests__/shuffle-size.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    computeShuffleWindowSize,
    SHUFFLE_ASPECT_RATIO,
    SHUFFLE_MAX_HEIGHT,
    SHUFFLE_MIN_HEIGHT,
} from "../shuffle-size";

/**
 * 断言宽高比是 2:3（按 1px 取整误差判断）。
 *
 * @param width 宽度
 * @param height 高度
 */
function assertAspect(width: number, height: number) {
    const expected = height * SHUFFLE_ASPECT_RATIO;
    assert.ok(
        Math.abs(width - expected) <= 1,
        `宽高比不是 2:3：${width}x${height}（期望宽度约 ${expected.toFixed(1)}）`,
    );
}

test("1080p 屏（可用高度 1040）：960 高 / 640 宽", () => {
    const size = computeShuffleWindowSize(1040);
    assert.deepEqual(size, { width: 640, height: 960 });
    assertAspect(size.width, size.height);
});

test("高分辨率屏不会超过 1120 高", () => {
    const size = computeShuffleWindowSize(1440);
    assert.equal(size.height, SHUFFLE_MAX_HEIGHT);
    assert.equal(size.width, Math.round(SHUFFLE_MAX_HEIGHT * SHUFFLE_ASPECT_RATIO));
    assertAspect(size.width, size.height);
});

test("小屏（可用高度 720）退回 640 高，不会算成 0 或负数", () => {
    const size = computeShuffleWindowSize(720);
    assert.equal(size.height, SHUFFLE_MIN_HEIGHT);
    assert.ok(size.width > 0);
    assertAspect(size.width, size.height);
});

test("极小 / 非法高度也落在下限，且都是整数", () => {
    for (const input of [0, -100, 100, Number.NaN]) {
        const size = computeShuffleWindowSize(input);
        assert.equal(size.height, SHUFFLE_MIN_HEIGHT);
        assert.ok(Number.isInteger(size.width), `宽度不是整数：${size.width}`);
        assert.ok(Number.isInteger(size.height), `高度不是整数：${size.height}`);
        assertAspect(size.width, size.height);
    }
});

/**
 * @file renderer/components/MarqueeText/__tests__/marquee.test.ts
 * @description 跑马灯参数计算的单测（纯函数，无 DOM）。
 *
 * 钉住三件事：
 * 1. **放得下就不滚** —— 内容宽度等于 / 小于容器宽度、或两者只差 1px（亚像素误差）
 *    时必须 `overflowing === false`，否则每一行普通歌名都会无意义地动起来；
 * 2. **位移距离包含间距** —— 一圈 = 内容宽 + `MARQUEE_GAP`，少算间距会在接缝处跳一下；
 * 3. **时长由速度换算** —— `duration = distance / MARQUEE_SPEED`，保证长名字滚得久、
 *    观感速度一致（需求给的区间是 30~40px/s）。
 *
 * 运行：`npx tsx --test src/renderer/components/MarqueeText/__tests__/marquee.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    computeMarqueeMetrics,
    MARQUEE_GAP,
    MARQUEE_SPEED,
    MARQUEE_OVERFLOW_TOLERANCE,
} from "../marquee";

test("常量：速度落在需求区间 30~40px/s，间距与容差为正", () => {
    assert.ok(MARQUEE_SPEED >= 30 && MARQUEE_SPEED <= 40, `速度越界：${MARQUEE_SPEED}`);
    assert.ok(MARQUEE_GAP > 0);
    assert.ok(MARQUEE_OVERFLOW_TOLERANCE > 0);
});

test("放得下不滚：内容等于容器 / 小于容器", () => {
    assert.equal(computeMarqueeMetrics(200, 200).overflowing, false);
    assert.equal(computeMarqueeMetrics(200, 80).overflowing, false);
});

test("容差内不滚：内容只比容器宽 1px 时不触发动画", () => {
    assert.equal(
        computeMarqueeMetrics(200, 200 + MARQUEE_OVERFLOW_TOLERANCE).overflowing,
        false,
    );
});

test("超出容差则滚，且距离 = 内容宽 + 间距", () => {
    const metrics = computeMarqueeMetrics(200, 260);
    assert.equal(metrics.overflowing, true);
    assert.equal(metrics.distance, 260 + MARQUEE_GAP);
});

test("时长 = 距离 / 速度（长名字滚得久）", () => {
    const short = computeMarqueeMetrics(200, 240);
    const long = computeMarqueeMetrics(200, 640);

    assert.equal(short.duration, (240 + MARQUEE_GAP) / MARQUEE_SPEED);
    assert.equal(long.duration, (640 + MARQUEE_GAP) / MARQUEE_SPEED);
    assert.ok(long.duration > short.duration);
});

test("异常输入按「没溢出」处理：未测量时不能先滚一下", () => {
    for (const [available, content] of [
        [0, 300],
        [Number.NaN, 300],
        [200, Number.NaN],
        [200, 0],
    ] as const) {
        const metrics = computeMarqueeMetrics(available, content);
        assert.equal(
            metrics.overflowing,
            false,
            `available=${available} content=${content} 不应触发滚动`,
        );
    }
});
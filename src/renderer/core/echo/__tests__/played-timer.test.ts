/**
 * @file T43 · PlayedTimer 单测（纯离线）
 * @description
 * 运行：`npx tsx --test src/renderer/core/echo/__tests__/played-timer.test.ts`
 *
 * 最值钱的一条：**暂停 30 分钟不能被算进播放时长**。
 * 差一毫秒都会让完播率/累计时长全部失真，而且数字看着还挺合理 —— 只能靠这条断言守住。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createPlayedTimer } from "../played-timer";

test("[T43-1] 播 20s → 暂停 30min → 再播 15s = 35s（不是 1835s）", () => {
    const timer = createPlayedTimer();

    timer.onPlay(0);
    timer.onPause(20_000); // 播了 20s
    // 暂停 30 分钟（时钟在走，但不在播放态）
    const resumeAt = 20_000 + 30 * 60_000;
    assert.equal(timer.getPlayedMs(resumeAt), 20_000, "暂停期间累计值不能变");
    timer.onPlay(resumeAt);
    const playedMs = timer.onEnd(resumeAt + 15_000);

    assert.equal(playedMs, 35_000, "只累加播放态：20s + 15s");
    assert.equal(Math.round(playedMs / 1000), 35);
});

test("[T43] onPlay / onPause 幂等：重复调用不会重复开区间或重复结算", () => {
    const timer = createPlayedTimer();
    timer.onPlay(0);
    timer.onPlay(1_000); // 重复 onPlay 不重置起点
    timer.onPause(10_000);
    timer.onPause(10_500); // 重复 onPause 无副作用
    assert.equal(timer.onEnd(20_000), 10_000);
});

test("[T43] onSeek 不改变累计（跳转只改听哪一段，不改听了多久）", () => {
    const timer = createPlayedTimer();
    timer.onPlay(0);
    timer.onSeek(5_000, 120); // 跳到 2:00
    assert.equal(timer.getPlayedMs(8_000), 8_000, "跳转前后累计应连续");
    assert.equal(timer.onEnd(10_000), 10_000);
});

test("[T43] reset 清零；未播放时 onEnd 返回 0", () => {
    const timer = createPlayedTimer();
    assert.equal(timer.onEnd(1_000), 0);
    timer.onPlay(0);
    timer.onPause(5_000);
    timer.reset();
    assert.equal(timer.onEnd(9_000), 0);
});

test("[T43] 缓冲（未播放）不计时：只有 onPlay 之后才走表", () => {
    const timer = createPlayedTimer();
    // 准备阶段（缓冲）没有 onPlay
    assert.equal(timer.getPlayedMs(3_000), 0);
    timer.onPlay(3_000);
    assert.equal(timer.onEnd(9_000), 6_000);
});

/**
 * @file 节流器单测（`createSyncThrottle`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/throttle.test.ts`
 *
 * ## 规格来自用户原话
 * > 这个请求在每一分钟之内只进行一次：这一分钟之内不管我点击几次这个歌单，
 * > 都只触发一次同步。……1 分钟之内只触发一次。频繁点击就给提示，说等 1 分钟后再试。
 *
 * 所以这里锁三件事：
 * 1. **窗口**：同歌单 1 分钟内 `remainMs > 0`，跨过窗口才放行；
 * 2. **跨启动锚点**：库里的 `lastSyncedAt` 也参与判定（重启后不重复打）；
 * 3. **退避叠加**：限流 / 未登录的自动重试要更久，但手动「更新」能绕开退避（不能绕开窗口）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createSyncThrottle, DEFAULT_MIN_SYNC_INTERVAL_MS } from "../throttle";

/** 假时钟起点 */
const T0 = 1_700_000_000_000;

/** 一分钟 */
const MIN = 60_000;

/**
 * 造一个假时钟 + 节流器。
 *
 * @param windowMs 窗口（默认 60s）
 */
function createHarness(windowMs: number | (() => number) = MIN) {
    let current = T0;
    const throttle = createSyncThrottle({
        windowMs,
        now: () => current,
    });
    return {
        throttle,
        get now(): number {
            return current;
        },
        advance(ms: number): void {
            current += ms;
        },
    };
}

test("默认窗口是 1 分钟", () => {
    assert.equal(DEFAULT_MIN_SYNC_INTERVAL_MS, MIN);
    assert.equal(createSyncThrottle().getWindowMs(), MIN);
});

test("从未同步过的歌单：remainMs = 0（第一次直接放行）", () => {
    const harness = createHarness();
    assert.equal(harness.throttle.remainMs("a"), 0);
});

test("标记尝试后 1 分钟内 remainMs > 0，窗口过去才回到 0", () => {
    const harness = createHarness();
    harness.throttle.markAttempt("a", harness.now);

    assert.equal(harness.throttle.remainMs("a"), MIN);
    harness.advance(MIN - 1);
    assert.equal(harness.throttle.remainMs("a"), 1, "差 1ms 也要继续拦");
    harness.advance(1);
    assert.equal(harness.throttle.remainMs("a"), 0);
});

test("库里的 lastSyncedAt 也是锚点（重启后不重复打）", () => {
    const harness = createHarness();
    // 模拟「上一个进程 10 秒前刚同步完，本进程内存里什么都没有」
    assert.equal(harness.throttle.remainMs("a", harness.now - 10_000), MIN - 10_000);

    harness.advance(MIN);
    assert.equal(harness.throttle.remainMs("a", harness.now - MIN - 10_000), 0);
});

test("内存锚点与库里锚点取较大值：失败过的歌单不会因为库里没更新就被连点重打", () => {
    const harness = createHarness();
    // 库里 lastSyncedAt 很旧（或压根没有），但内存里刚尝试过（失败）
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.recordOutcome("a", "failed", harness.now);

    assert.equal(harness.throttle.remainMs("a", harness.now - 10 * MIN), MIN);
});

test("限流失败按 2^f 叠加退避，手动可绕开退避但不能绕开窗口", () => {
    const harness = createHarness();
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.recordOutcome("a", "rateLimited", harness.now);

    // 第 1 次限流 → 退避 2 分钟（窗口 1 分钟，取大值）
    assert.equal(harness.throttle.remainMs("a"), 2 * MIN);
    assert.equal(harness.throttle.getState("a")?.failures, 1);

    // 手动「更新」不看退避，但 1 分钟窗口还在
    assert.equal(harness.throttle.remainMs("a", undefined, { ignoreBackoff: true }), MIN);

    // 再失败一次 → 4 分钟
    harness.advance(2 * MIN);
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.recordOutcome("a", "rateLimited", harness.now);
    assert.equal(harness.throttle.remainMs("a"), 4 * MIN);
    assert.equal(harness.throttle.getState("a")?.failures, 2);
});

test("未登录 → 停摆（Infinity），手动仍能继续（只受窗口约束）", () => {
    const harness = createHarness();
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.recordOutcome("a", "authFailed", harness.now);

    assert.equal(harness.throttle.remainMs("a"), Number.POSITIVE_INFINITY);

    // 用户刚登录完 → 点「更新」必须能打出去（绕开退避；窗口已过）
    harness.advance(MIN + 1);
    assert.equal(harness.throttle.remainMs("a", undefined, { ignoreBackoff: true }), 0);
});

test("成功一次后失败计数清零，退避回到窗口本身", () => {
    const harness = createHarness();
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.recordOutcome("a", "failed", harness.now);
    harness.advance(MIN);
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.recordOutcome("a", "ok", harness.now);

    assert.equal(harness.throttle.getState("a")?.failures, 0);
    assert.equal(harness.throttle.remainMs("a"), MIN);
});

test("skipped 不算失败，不动失败计数", () => {
    const harness = createHarness();
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.recordOutcome("a", "skipped", harness.now);

    assert.equal(harness.throttle.getState("a")?.failures, 0);
    assert.equal(harness.throttle.remainMs("a"), MIN);
});

test("窗口支持 getter：改配置立刻生效（不需要重建节流器、不丢退避状态）", () => {
    let minutes = 1;
    const harness = createHarness(() => minutes * MIN);

    assert.equal(harness.throttle.getWindowMs(), MIN);
    minutes = 5;
    assert.equal(harness.throttle.getWindowMs(), 5 * MIN);

    harness.throttle.markAttempt("a", harness.now);
    assert.equal(harness.throttle.remainMs("a"), 5 * MIN);
});

test("非法窗口配置兜底 1 分钟（0 / 负数 / NaN 都不能把节流关掉）", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        const throttle = createSyncThrottle({ windowMs: bad });
        assert.equal(throttle.getWindowMs(), MIN);
    }
    // 小于 1 分钟也一律抬到 1 分钟：比 1 分钟更小的窗口等于没有节流
    const small = createSyncThrottle({ windowMs: 1_000 });
    assert.equal(small.getWindowMs(), MIN);
});

test("forget / reset 能清掉状态（取消订阅 / 退出登录）", () => {
    const harness = createHarness();
    harness.throttle.markAttempt("a", harness.now);
    harness.throttle.markAttempt("b", harness.now);

    assert.ok(harness.throttle.getState("a"));
    harness.throttle.forget("a");
    assert.equal(harness.throttle.getState("a"), undefined);
    assert.equal(harness.throttle.remainMs("a"), 0);

    harness.throttle.reset();
    assert.equal(harness.throttle.getState("b"), undefined);
});

test("getState 返回副本，调用方改它不会污染内部状态", () => {
    const harness = createHarness();
    harness.throttle.markAttempt("a", harness.now);
    const snapshot = harness.throttle.getState("a");
    if (snapshot) {
        snapshot.failures = 99;
    }
    assert.equal(harness.throttle.getState("a")?.failures, 0);
});

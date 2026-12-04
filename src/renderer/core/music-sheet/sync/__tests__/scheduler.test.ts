/**
 * @file 同步执行层单测（`computeBackoffDelay` + `runSerialBatch`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/scheduler.test.ts`
 *
 * ## 这组用例守着什么
 * 旧的 `scheduler.ts` 是一个「每 60 秒一拍」的定时调度器（已按用户裁决删除定时器）。
 * 现在它只剩两块能力，且**都必须能脱离 Electron 真跑**：
 * 1. `computeBackoffDelay`：失败退避策略（限流 / 未登录 / 空结果各走各的曲线）；
 * 2. `runSerialBatch`：启动同步的「逐个串行」执行器。
 *
 * 启动批次最容易出的不是崩溃，而是**形状不对**：
 * - 并发发出去 → 启动瞬间 N 个请求，正是平台风控最喜欢的形状；
 * - 一个歌单失败把整批带走 → 后面的订阅永远不同步；
 * - 按「完成时间」而不是「启动时间」算间隔 → 一个慢请求把整批拖成慢 + 间隔。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    computeBackoffDelay,
    runSerialBatch,
    SHEET_SYNC_STARTUP_GAP_MS,
} from "../scheduler";

/** 一分钟 */
const MIN = 60_000;

test("computeBackoffDelay：五态退避曲线（成功 / 空 / 限流 / 未登录 / 其它）", () => {
    // 成功（failures = 0）→ 正常间隔 = 窗口本身
    assert.equal(computeBackoffDelay(0, "ok", MIN), MIN);
    assert.equal(computeBackoffDelay(0, undefined, MIN), MIN);

    // 空结果 → 固定 10 分钟（远端确实是空的，没必要一分钟后又打一遍）
    assert.equal(computeBackoffDelay(1, "empty", MIN), 10 * MIN);
    assert.equal(computeBackoffDelay(9, "empty", MIN), 10 * MIN);

    // 限流 → 2^f 指数退避，封顶 30 分钟
    assert.equal(computeBackoffDelay(1, "rateLimited", MIN), 2 * MIN);
    assert.equal(computeBackoffDelay(2, "rateLimited", MIN), 4 * MIN);
    assert.equal(computeBackoffDelay(3, "rateLimited", MIN), 8 * MIN);
    assert.equal(computeBackoffDelay(10, "rateLimited", MIN), 30 * MIN);

    // 未登录 → 停摆（只能手动「更新」或重启后重来）
    assert.equal(computeBackoffDelay(1, "authFailed", MIN), Number.POSITIVE_INFINITY);

    // 普通失败 / 未知 → 正常间隔，网络抖动不该把歌单饿死
    assert.equal(computeBackoffDelay(5, "failed", MIN), MIN);
    assert.equal(computeBackoffDelay(5, "skipped", MIN), MIN);
});

/** 假时钟：`run` 与 `sleep` 都推进它，避免单测真的等 400ms × N */
class FakeClock {
    public now = 1_700_000_000_000;

    /** 每次 sleep 请求的毫秒数（按调用顺序） */
    public sleeps: number[] = [];

    public sleep = async (ms: number): Promise<void> => {
        this.sleeps.push(ms);
        this.now += ms;
    };
}

test("runSerialBatch：严格串行，且按「启动时间」留出 gap", async () => {
    const clock = new FakeClock();
    let active = 0;
    let peak = 0;
    const startedAt: number[] = [];

    const result = await runSerialBatch(
        [{ id: "a" }, { id: "b" }, { id: "c" }],
        async (item) => {
            active += 1;
            peak = Math.max(peak, active);
            startedAt.push(clock.now);
            // 模拟一个耗时 300ms 的请求：小于 gap，所以下一次要补 100ms
            clock.now += 300;
            active -= 1;
            return item.id;
        },
        { now: () => clock.now, sleep: clock.sleep, gapMs: 400 },
    );

    assert.equal(peak, 1, "启动同步必须串行，任一时刻只能有一个歌单在跑");
    assert.equal(result.total, 3);
    assert.equal(result.ok, 3);

    // 第一次不等；后两次各补 100ms，让相邻两次**启动**相差 400ms
    assert.deepEqual(clock.sleeps, [100, 100]);
    assert.deepEqual(startedAt, [1_700_000_000_000, 1_700_000_000_400, 1_700_000_000_800]);
});

test("runSerialBatch：默认间隔是 400ms（落在要求的 300~500ms 区间）", async () => {
    const clock = new FakeClock();
    assert.equal(SHEET_SYNC_STARTUP_GAP_MS, 400);

    await runSerialBatch(
        [{ id: "a" }, { id: "b" }],
        async () => undefined,
        { now: () => clock.now, sleep: clock.sleep },
    );

    // run 不推进时钟，所以第二次要整整等满一个 gap
    assert.deepEqual(clock.sleeps, [400]);
});

test("runSerialBatch：单个失败不中断后续，抛错的也只记一条 error", async () => {
    const clock = new FakeClock();
    const ran: string[] = [];
    const errors: string[] = [];
    const infos: string[] = [];

    const result = await runSerialBatch(
        [{ id: "a" }, { id: "b" }, { id: "c" }],
        async (item) => {
            ran.push(item.id);
            if (item.id === "a") {
                throw new Error("网络断了");
            }
            return item.id;
        },
        {
            now: () => clock.now,
            sleep: clock.sleep,
            onError: (item) => {
                errors.push(item.id);
            },
            onInfo: (message) => {
                infos.push(message);
            },
        },
    );

    assert.deepEqual(ran, ["a", "b", "c"], "失败不能把后面两个歌单带走");
    assert.deepEqual(errors, ["a"]);
    assert.equal(result.ok, 2);
    assert.equal(result.failed, 1);

    // 整批只打一条汇总，避免启动时刷屏
    assert.equal(infos.length, 1);
    assert.match(infos[0] ?? "", /2 成功 1 失败/);
});

test("runSerialBatch：重复 id 与空 id 会被跳过（重复等于自打一次请求）", async () => {
    const clock = new FakeClock();
    const ran: string[] = [];

    const result = await runSerialBatch(
        [{ id: "a" }, { id: "a" }, { id: "" }, {}, { id: "b" }],
        async (item) => {
            ran.push(item.id ?? "");
            return item.id;
        },
        { now: () => clock.now, sleep: clock.sleep },
    );

    assert.deepEqual(ran, ["a", "b"]);
    assert.equal(result.total, 2);
});

test("runSerialBatch：空列表什么都不做，也不打日志", async () => {
    const clock = new FakeClock();
    const infos: string[] = [];
    let calls = 0;

    const result = await runSerialBatch<{ id: string }, void>(
        [],
        async () => {
            calls += 1;
        },
        {
            now: () => clock.now,
            sleep: clock.sleep,
            onInfo: (message) => {
                infos.push(message);
            },
        },
    );

    assert.equal(calls, 0);
    assert.equal(result.total, 0);
    assert.equal(infos.length, 0);
});

test("runSerialBatch：classify 决定三态统计（成功 / 失败 / 跳过）", async () => {
    const clock = new FakeClock();

    const result = await runSerialBatch<{ id: string }, "ok" | "failed" | "skipped">(
        [{ id: "a" }, { id: "b" }, { id: "c" }],
        async (item) => {
            if (item.id === "a") {
                return "ok";
            }
            if (item.id === "b") {
                return "skipped";
            }
            return "failed";
        },
        {
            now: () => clock.now,
            sleep: clock.sleep,
            classify: (kind) => kind,
        },
    );

    assert.equal(result.ok, 1);
    assert.equal(result.skipped, 1);
    assert.equal(result.failed, 1);
});

/**
 * @file renderer/core/folia/__tests__/virtual-playlist-plan.test.ts
 * @description 虚拟歌单取数预算（单项超时 + 合流预算 + 迟到补推）的单测。
 *
 * 守的是缺陷 A 最直接的证据（真机日志 2026-11-25 19:39）：
 *
 * ```
 * 19:39:10 [folia] 虚拟歌单取数超时（8000ms），这一项先跳过
 * 19:39:10 [folia] 刷歌候选为空，本次不生成「刷歌推荐」
 * ```
 *
 * 8 秒一刀切有两个错：**判得太早**（慢网下日推 8 秒根本回不来）与
 * **丢得太彻底**（超时后连迟到结果都不再用，缓存还把空结果留住）。
 *
 * 运行：`npx tsx --test src/renderer/core/folia/__tests__/virtual-playlist-plan.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    VIRTUAL_PLAYLIST_TIMEOUT_MS,
    VIRTUAL_SEED_JOIN_BUDGET_MS,
    joinWithinBudget,
    resolveVirtualSeedPlan,
} from "../virtual-playlist-plan";

/** 等一小段真实时间（避免引入假定时器） */
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("单项超时不再是 8 秒：必须给慢链路留出足够预算", () => {
    assert.ok(
        VIRTUAL_PLAYLIST_TIMEOUT_MS > 8_000,
        `单项超时 ${VIRTUAL_PLAYLIST_TIMEOUT_MS}ms 必须大于旧值 8000ms`,
    );
    assert.ok(VIRTUAL_PLAYLIST_TIMEOUT_MS <= 60_000, "也不能无限等，60 秒内必须收口");
});

test("合流预算远小于单项超时：资料库不能被虚拟歌单拖住", () => {
    assert.ok(VIRTUAL_SEED_JOIN_BUDGET_MS <= 2_000);
    assert.ok(VIRTUAL_SEED_JOIN_BUDGET_MS < VIRTUAL_PLAYLIST_TIMEOUT_MS);
});

test("resolveVirtualSeedPlan：缺省取常量，非法覆盖被忽略", () => {
    const defaults = resolveVirtualSeedPlan();
    assert.equal(defaults.timeoutMs, VIRTUAL_PLAYLIST_TIMEOUT_MS);
    assert.equal(defaults.joinBudgetMs, VIRTUAL_SEED_JOIN_BUDGET_MS);

    const overridden = resolveVirtualSeedPlan({ timeoutMs: 1_234, joinBudgetMs: 56 });
    assert.deepEqual(overridden, { timeoutMs: 1_234, joinBudgetMs: 56 });

    const invalid = resolveVirtualSeedPlan({ timeoutMs: -1, joinBudgetMs: Number.NaN });
    assert.equal(invalid.timeoutMs, VIRTUAL_PLAYLIST_TIMEOUT_MS);
    assert.equal(invalid.joinBudgetMs, VIRTUAL_SEED_JOIN_BUDGET_MS);
});

test("joinWithinBudget：任务在预算内完成 → 拿到值且 pending=false", async () => {
    const result = await joinWithinBudget(Promise.resolve("ready"), 50);

    assert.deepEqual(result, { value: "ready", pending: false });
});

test("joinWithinBudget：预算用尽 → pending=true，且**不丢**迟到结果（走 onLate）", async () => {
    const late: Array<string | null> = [];
    const result = await joinWithinBudget(
        wait(30).then(() => "slow"),
        5,
        { onLate: (value) => late.push(value) },
    );

    assert.deepEqual(result, { value: null, pending: true });
    assert.deepEqual(late, [], "迟到回调不能在预算内就触发");

    await wait(60);
    assert.deepEqual(late, ["slow"], "预算过后必须补上（这是「不整体跳过」的落点）");
});

test("joinWithinBudget：任务失败 → 不抛错，按「这一项没有」处理", async () => {
    const result = await joinWithinBudget(Promise.reject(new Error("boom")), 50);

    assert.deepEqual(result, { value: null, pending: false });
});

test("joinWithinBudget：预算过后才失败 → onLate(null)，也不会产生未处理的拒绝", async () => {
    const late: Array<string | null> = [];
    let rejectTask!: (error: unknown) => void;
    const task = new Promise<string | null>((_resolve, reject) => {
        rejectTask = reject;
    });

    const result = await joinWithinBudget(task, 5, { onLate: (value) => late.push(value) });
    assert.equal(result.pending, true);

    rejectTask(new Error("late boom"));
    await wait(10);
    assert.deepEqual(late, [null]);
});

test("joinWithinBudget：onLate 只会回调一次（重复 settle 不会补推两次）", async () => {
    const late: Array<string | null>[] = [];
    const task = wait(20).then(() => "once");
    const result = await joinWithinBudget(task, 5, { onLate: (value) => late.push([value]) });

    assert.equal(result.pending, true);
    await wait(50);
    assert.equal(late.length, 1);
});

test("joinWithinBudget：budget = 0 → 立刻返回 pending（快照零等待）", async () => {
    const result = await joinWithinBudget(Promise.resolve("x"), 0);
    /** `setTimeout(0)` 之后任务仍可能先 settle；两种都允许，但绝不能卡住 */
    assert.equal(result.value === "x" || result.pending, true);
});

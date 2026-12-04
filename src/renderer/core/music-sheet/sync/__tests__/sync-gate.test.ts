/**
 * @file 同步决策层单测（`createSheetSyncGate` / `syncNow` / `runStartupSync`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/sync-gate.test.ts`
 *
 * ## 为什么这组用例是「规格的锚」
 * 用户要求的三条触发链路（启动 / 打开 / 手动更新）与聚合的本地重算语义，
 * 全部收敛在 `sync-gate.ts` 的 `syncNow` 里。这里逐条把用户原话变成断言：
 *
 * | 用户原话 | 本文件对应的用例 |
 * | --- | --- |
 * | a. 每次应用启动，逐个进行一次同步 | 「启动批量同步：串行」「单个失败不影响后续」「伪协议被跳过」 |
 * | b. 点开歌单同步一次，1 分钟内只一次 | 「1 分钟内第二次被节流」「窗口过去后可再次同步」 |
 * | c. 更新按钮 1 分钟一次，频繁点击给提示 | 「manual 同样受窗口约束」 |
 * | d. 聚合按本地订阅歌单同步 | 「聚合订阅走本地重算、不受窗口限制、不发网络」 |
 *
 * 依赖全部注入：`refreshAggregate` 换成假实现就能直接验证「聚合分支一个网络请求都没发」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createAggregateRefreshLock } from "../../aggregate-refresh";
import { createSyncThrottle } from "../throttle";
import {
    createSheetSyncGate,
    type ISheetSyncGate,
    type ISyncGateDeps,
    type ISyncGateSheet,
} from "../sync-gate";
import type { ISheetSyncOutcome } from "../subscribed-sync";

/** 假时钟起点 */
const T0 = 1_700_000_000_000;

/** 一分钟（= 默认节流窗口） */
const MIN = 60_000;

/** 假的订阅歌单（可同步的 wy 歌单） */
function makeSubscribed(id: string, overrides: Partial<ISyncGateSheet> = {}): ISyncGateSheet {
    return {
        id,
        type: "subscribed",
        title: `歌单 ${id}`,
        sourceUrl: `https://music.163.com/playlist?id=${id}`,
        sourcePlatform: "wy",
        sourceListId: id,
        ...overrides,
    };
}

/** 假的聚合订阅歌单 */
function makeAggregateSubscribe(id: string): ISyncGateSheet {
    return { id, type: "aggregate", aggregateMode: "subscribe", title: `聚合 ${id}` };
}

/** 测试夹具 */
function createHarness(overrides: Partial<ISyncGateDeps> = {}) {
    const sheets = new Map<string, ISyncGateSheet>();
    let current = T0;
    /** `syncSubscribed` 的调用记录（断言「有没有真发请求」就靠它） */
    const syncCalls: string[] = [];
    /** `refreshAggregate` 的调用记录 */
    const aggregateCalls: string[] = [];
    /** sleep 的毫秒数（断言串行间隔） */
    const sleeps: number[] = [];
    /** 级联（源变化 → 重算聚合）的调用记录 */
    const cascades: string[] = [];
    const infos: string[] = [];
    const errors: string[] = [];

    let syncImpl: (sheet: ISyncGateSheet) => Promise<ISheetSyncOutcome> = async (sheet) => ({
        kind: "ok",
        sheetId: sheet.id,
        changed: true,
    });
    let aggregateImpl: (sheetId: string) => Promise<{ ok: boolean; total: number; changed?: boolean; reason?: string }> =
        async () => ({ ok: true, total: 3, changed: false });
    let autoSyncEnabled = true;

    const gate = createSheetSyncGate({
        getSheet: (sheetId) => sheets.get(sheetId),
        listSheets: () => [...sheets.values()],
        syncSubscribed: (sheet) => {
            syncCalls.push(sheet.id);
            return syncImpl(sheet);
        },
        refreshAggregate: (sheetId) => {
            aggregateCalls.push(sheetId);
            return aggregateImpl(sheetId);
        },
        throttle: createSyncThrottle({ windowMs: MIN, now: () => current }),
        aggregateLock: createAggregateRefreshLock(),
        isAutoSyncEnabled: () => autoSyncEnabled,
        onSourceChanged: async (sheet) => {
            cascades.push(sheet.id);
        },
        now: () => current,
        sleep: async (ms) => {
            sleeps.push(ms);
            current += ms;
        },
        startupGapMs: 400,
        onInfo: (message) => {
            infos.push(message);
        },
        onError: (message) => {
            errors.push(message);
        },
        ...overrides,
    });

    return {
        gate,
        sheets,
        syncCalls,
        aggregateCalls,
        sleeps,
        cascades,
        infos,
        errors,
        get now(): number {
            return current;
        },
        advance(ms: number): void {
            current += ms;
        },
        setSync(next: (sheet: ISyncGateSheet) => Promise<ISheetSyncOutcome>): void {
            syncImpl = next;
        },
        setAggregate(
            next: (sheetId: string) => Promise<{
                ok: boolean;
                total: number;
                changed?: boolean;
                reason?: string;
            }>,
        ): void {
            aggregateImpl = next;
        },
        setAutoSync(enabled: boolean): void {
            autoSyncEnabled = enabled;
        },
    };
}

/** 放一首歌进订阅歌单的返回结果 */
function okOutcome(sheetId: string, changed: boolean): ISheetSyncOutcome {
    return { kind: "ok", sheetId, changed, total: changed ? 2 : 1 };
}

test("b：同一歌单 1 分钟内第二次 syncNow 被节流，且一个请求都不再发", async () => {
    const harness = createHarness();
    harness.sheets.set("a", makeSubscribed("a"));

    const first = await harness.gate.syncNow("a", "open");
    assert.equal(first.synced, true);
    assert.equal(first.throttled, false);
    assert.deepEqual(harness.syncCalls, ["a"]);

    // 同一分钟内连点 3 次：全部 throttled，请求数仍然是 1
    for (let index = 0; index < 3; index += 1) {
        const again = await harness.gate.syncNow("a", "open");
        assert.equal(again.synced, false);
        assert.equal(again.throttled, true);
        assert.ok((again.retryAfterMs ?? 0) > 0, "要告诉 UI 还差多久");
    }
    assert.deepEqual(harness.syncCalls, ["a"], "1 分钟内无论点几次都只触发一次同步");
});

test("c：页头「更新」同样受 1 分钟窗口约束（频繁点击只发一次）", async () => {
    const harness = createHarness();
    harness.sheets.set("a", makeSubscribed("a"));
    harness.setSync((sheet) => Promise.resolve(okOutcome(sheet.id, false)));

    const first = await harness.gate.syncNow("a", "manual");
    assert.equal(first.synced, true);
    assert.equal(first.changed, false, "内容没变时 UI 要能说「已是最新」");

    const second = await harness.gate.syncNow("a", "manual");
    assert.equal(second.throttled, true);
    assert.deepEqual(harness.syncCalls, ["a"]);
});

test("b：窗口过去后可以再次同步（不点就不触发，点了才触发）", async () => {
    const harness = createHarness();
    harness.sheets.set("a", makeSubscribed("a"));

    await harness.gate.syncNow("a", "open");
    assert.equal(harness.syncCalls.length, 1);

    // 窗口内：不触发
    harness.advance(MIN - 1);
    await harness.gate.syncNow("a", "open");
    assert.equal(harness.syncCalls.length, 1);

    // 窗口过后：触发
    harness.advance(2);
    const third = await harness.gate.syncNow("a", "open");
    assert.equal(third.synced, true);
    assert.equal(harness.syncCalls.length, 2);
});

test("a：启动时同步过的歌单，1 分钟内打开不再重复请求（写回 lastSyncedAt 天然一致）", async () => {
    const harness = createHarness();
    const sheet = makeSubscribed("a");
    harness.sheets.set("a", sheet);
    // 模拟同步成功后库里写了 lastSyncedAt（跨启动锚点）
    harness.setSync((target) =>
        Promise.resolve({ kind: "ok", sheetId: target.id, changed: true }),
    );

    await harness.gate.syncNow("a", "startup");
    assert.equal(harness.syncCalls.length, 1);

    // 用户立刻点开这张歌单
    harness.advance(5_000);
    const opened = await harness.gate.syncNow("a", "open");
    assert.equal(opened.throttled, true);
    assert.equal(harness.syncCalls.length, 1, "刚启动同步完，打开时不该再打一次网络");
});

test("d：聚合订阅走本地重算，不发网络、不受 1 分钟窗口限制", async () => {
    const harness = createHarness();
    harness.sheets.set("agg", makeAggregateSubscribe("agg"));
    harness.setAggregate(async () => ({ ok: true, total: 5, changed: true }));

    const first = await harness.gate.syncNow("agg", "open");
    assert.equal(first.synced, true);
    assert.equal(first.changed, true);
    assert.deepEqual(harness.aggregateCalls, ["agg"]);
    assert.deepEqual(harness.syncCalls, [], "聚合重算不能发任何网络请求");

    // 连点：本地操作不节流（窗口对它不生效）
    const second = await harness.gate.syncNow("agg", "manual");
    assert.equal(second.synced, true);
    assert.equal(second.throttled, false);
    assert.deepEqual(harness.aggregateCalls, ["agg", "agg"]);
    assert.deepEqual(harness.syncCalls, []);
});

test("d：聚合重算在飞（级联正在算）时，用户连点被 in-flight 互斥挡住", async () => {
    const lock = createAggregateRefreshLock();
    // 模拟「级联路径已经拿到锁，正在重算」
    assert.equal(lock.tryAcquire("agg"), true);
    const harness = createHarness({ aggregateLock: lock });
    harness.sheets.set("agg", makeAggregateSubscribe("agg"));

    const result = await harness.gate.syncNow("agg", "manual");
    assert.equal(result.synced, false);
    assert.equal(result.throttled, true);
    assert.match(result.error ?? "", /正在刷新/);
    assert.deepEqual(harness.aggregateCalls, [], "锁被占用时不能并发重算同一张聚合");
});

test("伪协议历史订阅（melodock://feed|toplist）一个请求都不发", async () => {
    const harness = createHarness();
    harness.sheets.set(
        "feed",
        makeSubscribed("feed", { sourceUrl: "melodock://feed/daily/wy,tx/30" }),
    );
    harness.sheets.set(
        "toplist",
        makeSubscribed("toplist", { sourceUrl: "melodock://toplist/wy/3778678" }),
    );

    for (const id of ["feed", "toplist"]) {
        const result = await harness.gate.syncNow(id, "manual");
        assert.equal(result.synced, false);
        assert.equal(result.throttled, false);
        assert.equal(result.error, "该歌单类型已不支持自动同步");
    }
    assert.deepEqual(harness.syncCalls, []);
});

test("a：启动批量同步串行执行，且相邻两次按 400ms 间隔（削峰）", async () => {
    const harness = createHarness();
    for (const id of ["a", "b", "c"]) {
        harness.sheets.set(id, makeSubscribed(id));
    }
    let active = 0;
    let peak = 0;
    harness.setSync(async (sheet) => {
        active += 1;
        peak = Math.max(peak, active);
        // 让出一个宏任务：如果执行器真的并发了，这里必然被观测到 peak > 1
        await new Promise<void>((resolve) => {
            setImmediate(resolve);
        });
        active -= 1;
        return okOutcome(sheet.id, true);
    });

    const summary = await harness.gate.runStartupSync();

    assert.equal(peak, 1, "启动同步必须逐个串行");
    assert.equal(summary.total, 3);
    assert.equal(summary.ok, 3);
    assert.deepEqual(harness.syncCalls, ["a", "b", "c"], "顺序即库里顺序");
    // 3 个歌单 = 2 次间隔（第一次不需要等）
    assert.deepEqual(harness.sleeps, [400, 400]);
});

test("a：启动批次里单个歌单失败不影响后续（失败会落 syncStatus）", async () => {
    const harness = createHarness();
    for (const id of ["a", "b", "c"]) {
        harness.sheets.set(id, makeSubscribed(id));
    }
    harness.setSync(async (sheet) => {
        if (sheet.id === "b") {
            return { kind: "failed", sheetId: sheet.id, error: "同步失败：网络异常" };
        }
        return okOutcome(sheet.id, true);
    });

    const summary = await harness.gate.runStartupSync();

    assert.deepEqual(harness.syncCalls, ["a", "b", "c"], "b 失败后 c 仍要同步");
    assert.equal(summary.ok, 2);
    assert.equal(summary.failed, 1);
});

test("a：启动批次跳过伪协议订阅、跳过聚合与本地歌单", async () => {
    const harness = createHarness();
    harness.sheets.set("sub", makeSubscribed("sub"));
    harness.sheets.set(
        "feed",
        makeSubscribed("feed", { sourceUrl: "melodock://feed/hot/wy/30" }),
    );
    harness.sheets.set("agg", makeAggregateSubscribe("agg"));
    harness.sheets.set("local", { id: "local", type: "local", title: "本地" });

    const summary = await harness.gate.runStartupSync();

    assert.deepEqual(harness.syncCalls, ["sub"], "只有真实订阅发网络");
    assert.deepEqual(harness.aggregateCalls, [], "聚合靠源变化级联，启动时不算");
    assert.equal(summary.total, 2, "伪协议订阅也进批次（但会被 skip）");
    assert.equal(summary.ok, 1);
    assert.equal(summary.failed, 1);
});

test("a：启动批次没有订阅歌单时什么都不做", async () => {
    const harness = createHarness();
    harness.sheets.set("local", { id: "local", type: "local" });

    const summary = await harness.gate.runStartupSync();

    assert.equal(summary.total, 0);
    assert.deepEqual(harness.syncCalls, []);
    assert.deepEqual(harness.sleeps, []);
});

test("内容有变化才级联重算聚合；没变化不级联（白烧 CPU 与写盘）", async () => {
    const harness = createHarness();
    harness.sheets.set("a", makeSubscribed("a"));

    harness.setSync((sheet) => Promise.resolve(okOutcome(sheet.id, false)));
    await harness.gate.syncNow("a", "open");
    assert.deepEqual(harness.cascades, [], "内容没变不该重算聚合");

    harness.advance(MIN + 1);
    harness.setSync((sheet) => Promise.resolve(okOutcome(sheet.id, true)));
    await harness.gate.syncNow("a", "open");
    assert.deepEqual(harness.cascades, ["a"]);
});

test("同步失败时把中文原因带回给 UI，并且不再重复打请求", async () => {
    const harness = createHarness();
    harness.sheets.set("a", makeSubscribed("a"));
    harness.setSync(async (sheet) => ({
        kind: "authFailed",
        sheetId: sheet.id,
        error: "同步失败：需要登录对应平台账号才能读取该歌单",
    }));

    const result = await harness.gate.syncNow("a", "manual");
    assert.equal(result.synced, false);
    assert.equal(result.throttled, false);
    assert.match(result.error ?? "", /需要登录/);

    // 未登录 → 自动触发直接停摆（不再打），手动仍能再试一次（用于「刚登录完点更新」）
    const auto = await harness.gate.syncNow("a", "open");
    assert.equal(auto.throttled, true);
    assert.equal(harness.syncCalls.length, 1);

    harness.advance(MIN + 1);
    const manualAgain = await harness.gate.syncNow("a", "manual");
    assert.equal(manualAgain.throttled, false);
    assert.equal(harness.syncCalls.length, 2);
});

test("playMusic.sheetAutoSync = false：启动与打开都不做，但「更新」仍可用", async () => {
    const harness = createHarness();
    harness.sheets.set("a", makeSubscribed("a"));
    harness.setAutoSync(false);

    const startup = await harness.gate.runStartupSync();
    assert.equal(startup.total, 0);
    assert.deepEqual(harness.syncCalls, []);

    const opened = await harness.gate.syncNow("a", "open");
    assert.equal(opened.synced, false);
    assert.equal(opened.throttled, false);
    assert.deepEqual(harness.syncCalls, []);

    const manual = await harness.gate.syncNow("a", "manual");
    assert.equal(manual.synced, true);
    assert.deepEqual(harness.syncCalls, ["a"], "手动是用户显式意图，不受总开关限制");
});

test("本地歌单 / 聚合快照：没有可同步的远端，静默返回且不调任何依赖", async () => {
    const harness = createHarness();
    harness.sheets.set("local", { id: "local", type: "local" });
    harness.sheets.set("snapshot", { id: "snapshot", type: "aggregate", aggregateMode: "snapshot" });
    harness.sheets.set("favorite", { id: "favorite", type: "favorite" });

    for (const id of ["local", "snapshot", "favorite"]) {
        const result = await harness.gate.syncNow(id, "manual");
        assert.equal(result.synced, false);
        assert.equal(result.throttled, false);
        assert.equal(result.error, undefined);
    }
    assert.deepEqual(harness.syncCalls, []);
    assert.deepEqual(harness.aggregateCalls, []);
});

test("歌单不存在时返回可读原因（不抛错）", async () => {
    const harness = createHarness();
    const result = await harness.gate.syncNow("nope", "open");
    assert.equal(result.synced, false);
    assert.equal(result.error, "歌单不存在或已被删除");
});

test("同步动作 reject 也不让 UI 拿到未捕获异常", async () => {
    const harness = createHarness();
    harness.sheets.set("a", makeSubscribed("a"));
    harness.setSync(async () => {
        throw new Error("底层炸了");
    });

    const result = await harness.gate.syncNow("a", "manual");
    assert.equal(result.synced, false);
    assert.match(result.error ?? "", /底层炸了/);
    assert.equal(harness.errors.length >= 1, true, "reject 必须留一条 error 日志");
    // 决策层的公共面保持稳定
    assertGateShape(harness.gate);
});

test("聚合重算失败的三种原因各有可读文案", async () => {
    const harness = createHarness();
    harness.sheets.set("agg", makeAggregateSubscribe("agg"));

    harness.setAggregate(async () => ({ ok: false, total: 0, reason: "noSourceSheets" }));
    const noSource = await harness.gate.syncNow("agg", "open");
    assert.match(noSource.error ?? "", /来源歌单已不可用/);

    harness.setAggregate(async () => ({ ok: false, total: 0, reason: "replaceFailed" }));
    const replaceFailed = await harness.gate.syncNow("agg", "open");
    assert.match(replaceFailed.error ?? "", /聚合歌单刷新失败/);
});

/** 便于类型收窄的辅助断言（`ISheetSyncGate` 的公共面） */
function assertGateShape(gate: ISheetSyncGate): void {
    assert.equal(typeof gate.syncNow, "function");
    assert.equal(typeof gate.runStartupSync, "function");
    assert.equal(typeof gate.reset, "function");
    assert.deepEqual(gate.busyAggregateIds(), []);
}

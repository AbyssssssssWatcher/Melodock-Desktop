/**
 * @file __tests__/qr-session.test.ts
 * @description
 * 二维码会话状态机单测（T23 验收 2/3/4/5）。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/qr-session.test.ts`
 *
 * 覆盖：
 * - `qr_shown → scanning → confirmed → success` 迁移
 * - `expired` 后**不销毁会话**，`refresh()` 复用同一 `sessionId`
 * - `close()` 后**不再有任何轮询**（用调用计数断言）
 * - 硬超时 `expiresAt + 30s` 强制终止（provider 挂死的场景）
 * - 结束后无残留定时器
 * - 快照里**没有 pollKey**
 *
 * 时间推进用虚拟 scheduler（确定性、毫秒级跑完），另有一条**真实定时器**用例
 * 验证「3s 内推到 UI」这条产品口径。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { QrSessionManager, realScheduler, type ICredentialSink, type IScheduler } from "../qr-session";
import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import { MIN_POLL_INTERVAL_MS } from "../types";
import type {
    IPlatformProvider,
    IProviderCredential,
    IProviderPollResult,
    IProviderUserInfo,
    IQrSessionState,
} from "../types";

// ---------------------------------------------------------------------------
// 测试替身
// ---------------------------------------------------------------------------

/**
 * 可控虚拟时钟。
 *
 * 起点取 `Date.now()` 而不是 0：provider 基类用 `Date.now()` 计算 `expiresAt`
 * 的绝对时间戳，若虚拟时钟从 0 起，两者会差一个纪元，硬超时会算成天文数字。
 */
class FakeScheduler implements IScheduler {
    nowMs = Date.now();

    private seq = 1;

    private readonly timers = new Map<number, { at: number; fn: () => void }>();

    setTimeout(fn: () => void, ms: number): unknown {
        const id = this.seq;
        this.seq += 1;
        this.timers.set(id, { at: this.nowMs + ms, fn });
        return id;
    }

    clearTimeout(handle: unknown): void {
        this.timers.delete(handle as number);
    }

    now(): number {
        return this.nowMs;
    }

    /**
     * 推进虚拟时间，并让到期回调及其 promise 链跑完。
     * @param ms 推进毫秒数
     */
    async advance(ms: number): Promise<void> {
        const target = this.nowMs + ms;
        for (let guard = 0; guard < 10_000; guard += 1) {
            let earliestId = -1;
            let earliestAt = Number.POSITIVE_INFINITY;
            for (const [id, timer] of this.timers) {
                if (timer.at <= target && timer.at < earliestAt) {
                    earliestAt = timer.at;
                    earliestId = id;
                }
            }
            if (earliestId === -1) {
                break;
            }
            const timer = this.timers.get(earliestId);
            this.timers.delete(earliestId);
            this.nowMs = earliestAt;
            timer?.fn();
            // 让 async tick 内部的 await 落地
            await new Promise<void>((resolve) => {
                setImmediate(resolve);
            });
        }
        this.nowMs = target;
    }

    /** 当前挂起的定时器数 */
    size(): number {
        return this.timers.size;
    }
}

/** 可编排的 mock provider */
class MockProvider extends AbstractPlatformProvider {
    readonly platform = "wy" as const;

    readonly displayName = "Mock 平台";

    readonly tier = 1 as const;

    readonly verified = true;

    /** 轮询脚本：按顺序返回，用完后重复最后一个 */
    script: IProviderPollResult[] = [{ status: "waiting" }];

    createCount = 0;

    pollCount = 0;

    failNextPoll = 0;

    ttlMs = 5_000;

    /** 与生产下限一致（基类会 `Math.max(MIN_POLL_INTERVAL_MS, ...)` 夹一次） */
    intervalMs = MIN_POLL_INTERVAL_MS;

    get qrTtlMs(): number {
        return this.ttlMs;
    }

    get pollIntervalMs(): number {
        return this.intervalMs;
    }

    protected async requestQrCode(): Promise<IRawQrCode> {
        this.createCount += 1;
        return { qrContent: `mock-qr-${this.createCount}`, pollKey: `poll-key-${this.createCount}` };
    }

    async pollQrCode(): Promise<IProviderPollResult> {
        this.pollCount += 1;
        if (this.failNextPoll > 0) {
            this.failNextPoll -= 1;
            throw new Error("模拟网络抖动");
        }
        const index = Math.min(this.pollCount - 1, this.script.length - 1);
        return this.script[index];
    }

    async getUserInfo(): Promise<IProviderUserInfo> {
        return { nickname: "测试用户", userId: "42" };
    }

    async checkLogin() {
        return "valid" as const;
    }
}

/** 挂死的 provider（模拟请求发出去但服务端不返回） */
class HungProvider extends MockProvider {
    hung = false;

    async pollQrCode(): Promise<IProviderPollResult> {
        this.pollCount += 1;
        if (this.hung) {
            return new Promise<IProviderPollResult>(() => {
                // 永不 resolve
            });
        }
        return { status: "waiting" };
    }
}

/** 假凭证端口 */
class FakeSink implements ICredentialSink {
    accepted: Array<{ platform: OnlinePlatform; raw: IProviderCredential }> = [];

    async accept(platform: OnlinePlatform, raw: IProviderCredential): Promise<IAccount.IPlatformAccount> {
        this.accepted.push({ platform, raw });
        return { platform, status: "loggedIn", nickname: "测试用户", userId: "42" };
    }
}

/**
 * 组装被测对象。
 * @param provider mock provider
 * @param scheduler 时钟
 * @returns manager + sink
 */
function createManager(provider: MockProvider, scheduler: IScheduler) {
    const providers = new Map<OnlinePlatform, IPlatformProvider>();
    providers.set("wy", provider);
    const sink = new FakeSink();
    const manager = new QrSessionManager({ providers, credentialSink: sink, scheduler });
    return { manager, sink };
}

/**
 * 收集状态轨迹。
 * @param manager 会话管理器
 * @returns 轨迹数组（引用会持续增长）
 */
function trackStates(manager: QrSessionManager): IQrSessionState[] {
    const track: IQrSessionState[] = [];
    manager.onStateChange((state) => track.push(state));
    return track;
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

test("状态机迁移：qr_shown → scanning → confirmed → success", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    provider.script = [
        { status: "waiting" },
        { status: "scanned" },
        { status: "success", raw: { payload: { MUSIC_U: "x" } } },
    ];
    const { manager, sink } = createManager(provider, scheduler);
    const track = trackStates(manager);

    const started = await manager.start("wy");
    assert.equal(started.status, "qr_shown", "出码后应直接进入 qr_shown");
    assert.equal(started.qr?.qrContent, "mock-qr-1");
    assert.equal(started.qr?.pollIntervalMs, MIN_POLL_INTERVAL_MS, "轮询间隔必须被夹到 ≥1s");

    // 第一次轮询：waiting → 仍是 qr_shown
    await scheduler.advance(MIN_POLL_INTERVAL_MS);
    assert.equal(manager.getState(started.sessionId)?.status, "qr_shown");

    // 第二次轮询：scanned → scanning
    await scheduler.advance(MIN_POLL_INTERVAL_MS);
    assert.equal(manager.getState(started.sessionId)?.status, "scanning");

    // 第三次轮询：success → confirmed → success
    await scheduler.advance(MIN_POLL_INTERVAL_MS * 2);
    const final = manager.getState(started.sessionId);
    assert.equal(final?.status, "success");
    assert.equal(final?.account?.nickname, "测试用户");

    const order = track.map((item) => item.status);
    assert.deepEqual(order, ["requesting", "qr_shown", "scanning", "confirmed", "success"]);
    assert.equal(sink.accepted.length, 1, "凭证只应被接受一次");
    assert.equal(manager.pendingTimerCount(), 0, "success 后必须无残留定时器");
});

test("轮询返回 expired → 置 expired，且不销毁会话（可 refresh 复用 sessionId）", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    provider.script = [{ status: "expired" }];
    const { manager } = createManager(provider, scheduler);

    const started = await manager.start("wy");
    await scheduler.advance(MIN_POLL_INTERVAL_MS);

    const expired = manager.getState(started.sessionId);
    assert.equal(expired?.status, "expired");
    assert.equal(expired?.error?.code, "WJ-6002");
    assert.equal(manager.pendingTimerCount(), 0);

    provider.script = [{ status: "waiting" }];
    const refreshed = await manager.refresh(started.sessionId);
    assert.equal(refreshed?.sessionId, started.sessionId, "必须复用同一 sessionId（P0-17 验收 4）");
    assert.equal(refreshed?.status, "qr_shown");
    assert.equal(provider.createCount, 2, "refresh 必须重新出码");
    manager.dispose();
});

test("close() 之后不再有任何轮询（计数断言，P0-17 验收 4）", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    provider.script = [{ status: "waiting" }];
    const { manager } = createManager(provider, scheduler);

    const started = await manager.start("wy");
    await scheduler.advance(MIN_POLL_INTERVAL_MS);
    const countBeforeClose = provider.pollCount;
    assert.ok(countBeforeClose >= 1, "close 前应已发生过轮询");

    manager.close(started.sessionId);
    assert.equal(manager.pendingTimerCount(), 0, "close 必须清空全部定时器");
    assert.equal(manager.activeSessionCount(), 0);

    await scheduler.advance(MIN_POLL_INTERVAL_MS * 10);
    assert.equal(provider.pollCount, countBeforeClose, "close 后不得再请求");
    assert.equal(manager.getState(started.sessionId)?.status, "cancelled");
    assert.equal(scheduler.size(), 0, "调度器里也不应残留");
});

test("硬超时：provider 挂死时，expiresAt + 30s 强制置 expired 并清理定时器（验收 5）", async () => {
    const scheduler = new FakeScheduler();
    const provider = new HungProvider();
    provider.ttlMs = 5_000;
    const { manager } = createManager(provider, scheduler);

    const started = await manager.start("wy");
    const expiresAt = started.qr?.expiresAt ?? 0;
    assert.ok(expiresAt > Date.now(), "expiresAt 必须是绝对时间戳");
    assert.ok(
        Math.abs(expiresAt - (Date.now() + 5_000)) < 200,
        `expiresAt 应约为 now+ttl，实际 ${expiresAt - Date.now()}`,
    );

    // 第一次轮询挂死（promise 永不 resolve）→ 后续不会再走到「码过期」判定，
    // 只有硬超时这条安全网能终止会话
    provider.hung = true;
    await scheduler.advance(MIN_POLL_INTERVAL_MS);
    assert.equal(manager.getState(started.sessionId)?.status, "qr_shown", "挂死时状态不变");

    // 推进到 expiresAt + 30s
    await scheduler.advance(5_000 + 30_000);
    const state = manager.getState(started.sessionId);
    assert.equal(state?.status, "expired", "硬超时必须终止会话");
    assert.equal(manager.pendingTimerCount(), 0, "硬超时后不得留 timer");
    manager.dispose();
});

test("码自然过期（轮询仍响应）→ 置 expired", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    provider.ttlMs = 3_000;
    provider.script = [{ status: "waiting" }];
    const { manager } = createManager(provider, scheduler);

    const started = await manager.start("wy");
    /**
     * 这一步曾经是 25% 随机红的 flake（`qr_shown` ≠ `expired`），两道保险缺一不可：
     *
     * 1. **把假时钟对齐到真实当前时刻**：`FakeScheduler.nowMs` 是**构造那一刻**的快照，
     *    而 provider 基类用**真实** `Date.now() + ttlMs` 算 `expiresAt`，
     *    两者差一个 `start()` 的真实耗时漂移 δ（毫秒级）。不对齐的话
     *    `expiresAt = 快照 + δ + 3000`，假时钟却只走到 `快照 + 3000`，
     *    `now >= expiresAt` 恰好差 δ 不成立 → 状态停在 `qr_shown`。
     * 2. **推进 5000ms 而不是 3100ms**：「码自然过期」只在**轮询回调**里判定
     *    （`pollIntervalMs` = `MIN_POLL_INTERVAL_MS` = 1000），轮询 tick 落在
     *    1000/2000/3000/4000… 所以必须跨过 `expiresAt` 之后的**下一个 tick**。
     *    5000 远小于 `expiresAt + 30s` 的硬超时，本用例语义
     *    （自然过期 → `expired`，而非硬超时兜底）完全不变。
     */
    scheduler.nowMs = Date.now();
    await scheduler.advance(5_000);

    assert.equal(manager.getState(started.sessionId)?.status, "expired");
    assert.equal(manager.pendingTimerCount(), 0);
    manager.dispose();
});

test("网络抖动不终止会话：连续异常 < 上限时继续轮询", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    provider.script = [{ status: "waiting" }, { status: "success", raw: { payload: { a: "1" } } }];
    const { manager } = createManager(provider, scheduler);

    const started = await manager.start("wy");
    provider.failNextPoll = 3;

    await scheduler.advance(MIN_POLL_INTERVAL_MS * 4);
    assert.notEqual(manager.getState(started.sessionId)?.status, "error", "偶发网络抖动不应判失败");

    await scheduler.advance(MIN_POLL_INTERVAL_MS * 4);
    assert.equal(manager.getState(started.sessionId)?.status, "success");
    manager.dispose();
});

test("连续异常达到上限 → error 并清理定时器", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    provider.failNextPoll = 10;
    const { manager } = createManager(provider, scheduler);

    const started = await manager.start("wy");
    await scheduler.advance(MIN_POLL_INTERVAL_MS * 6);

    const state = manager.getState(started.sessionId);
    assert.equal(state?.status, "error");
    assert.equal(state?.error?.code, "WJ-6001");
    assert.equal(manager.pendingTimerCount(), 0);
    manager.dispose();
});

test("快照里不含 pollKey（T23 验收 6）", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    const { manager } = createManager(provider, scheduler);

    const started = await manager.start("wy");
    const serialized = JSON.stringify(started);
    assert.equal(serialized.includes("pollKey"), false, "快照不得含 pollKey 字段名");
    assert.equal(serialized.includes("poll-key-1"), false, "快照不得含 pollKey 的值");
    assert.equal(Object.prototype.hasOwnProperty.call(started, "pollKey"), false);
    manager.dispose();
});

test("dispose() 清空全部定时器与会话", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    const { manager } = createManager(provider, scheduler);

    await manager.start("wy");
    await manager.start("wy");
    assert.ok(manager.pendingTimerCount() > 0);

    manager.dispose();
    assert.equal(manager.pendingTimerCount(), 0);
    assert.equal(manager.activeSessionCount(), 0);
    assert.equal(scheduler.size(), 0, "调度器里也不应残留");
});

test("未注册平台 → start 抛错（调用方 bug，应当早失败）", async () => {
    const scheduler = new FakeScheduler();
    const provider = new MockProvider();
    const { manager } = createManager(provider, scheduler);
    await assert.rejects(() => manager.start("tx"));
    manager.dispose();
});

test("真实定时器冒烟：1s 轮询下 3s 内推到 success（验收 2 产品口径）", async () => {
    const provider = new MockProvider();
    // 两次轮询：scanned → success，加上初始 qr_shown，共约 2s
    provider.script = [{ status: "scanned" }, { status: "success", raw: { payload: { a: "1" } } }];

    const providers = new Map<OnlinePlatform, IPlatformProvider>();
    providers.set("wy", provider);
    const manager = new QrSessionManager({ providers, credentialSink: new FakeSink(), scheduler: realScheduler });

    const startedAt = Date.now();
    const started = await manager.start("wy");
    await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
            if (manager.getState(started.sessionId)?.status === "success") {
                clearInterval(timer);
                resolve();
            }
        }, 20);
        setTimeout(() => {
            clearInterval(timer);
            resolve();
        }, 3_000);
    });

    const elapsed = Date.now() - startedAt;
    assert.equal(
        manager.getState(started.sessionId)?.status,
        "success",
        `3s 内应到 success，实际 ${elapsed}ms`,
    );
    assert.ok(elapsed < 3_000, `应 < 3000ms，实际 ${elapsed}ms`);
    manager.dispose();
});

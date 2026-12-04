/**
 * @file 聚合重算单飞锁单测（`createAggregateRefreshLock`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/aggregate-refresh-lock.test.ts`
 *
 * ## 这条 bug 长什么样
 * 聚合订阅的重算有**两条入口**：
 * 1. 调度器把 `aggregate + subscribe` 当到期项，直接叫 `refreshAggregateSheet`；
 * 2. 某张来源订阅歌单同步到新内容后，级联重算引用它的聚合。
 *
 * 两条路原本各自持有去重集合（调度器的 `inFlight` 看不见级联路径）。
 * 「来源刚变 + 聚合恰好到期」时，同一张聚合会在**同一分钟里重算两次**。
 * 结果幂等（验证方连跑两次逐条相同），但每次重算都要 `bulkGet` 上千行 `musicStore`，
 * 纯粹白烧 CPU 与写盘。
 *
 * `sync/index.ts` 把「正在重算的聚合 id」提升成模块级单例锁后，两条路开始互斥。
 * 本文件用**与生产同样的 tryAcquire / finally release 结构**复刻两条路径来守住它
 * （`sync/index.ts` 本身 import 了 `AppConfig` → 依赖 `window`，Node 里加载不了）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createAggregateRefreshLock, type IAggregateRefreshLock } from "../../aggregate-refresh";

/** 假刷新函数：记录调用次数，并制造一个「重算还没结束」的时间窗 */
function createRefreshSpy() {
    const calls: string[] = [];
    const refresh = async (sheetId: string): Promise<{ ok: boolean; total: number }> => {
        calls.push(sheetId);
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 5);
        });
        return { ok: true, total: 1 };
    };
    return { calls, refresh };
}

type RefreshFn = ReturnType<typeof createRefreshSpy>["refresh"];

/**
 * 复刻 `sync/index.ts` 里**调度器直接重算**那条路径。
 *
 * @param lock 共享锁
 * @param refresh 刷新函数
 * @param sheetId 聚合 id
 * @returns `"skipped"` = 另一条路径正在重算
 */
async function schedulerPath(
    lock: IAggregateRefreshLock,
    refresh: RefreshFn,
    sheetId: string,
): Promise<"done" | "skipped"> {
    if (!lock.tryAcquire(sheetId)) {
        return "skipped";
    }
    try {
        await refresh(sheetId);
        return "done";
    } finally {
        lock.release(sheetId);
    }
}

/**
 * 复刻 `sync/index.ts` 里**源变化级联重算**那条路径。
 *
 * @param lock 共享锁
 * @param refresh 刷新函数
 * @param sheetId 聚合 id
 * @returns `"skipped"` = 另一条路径正在重算
 */
async function cascadePath(
    lock: IAggregateRefreshLock,
    refresh: RefreshFn,
    sheetId: string,
): Promise<"done" | "skipped"> {
    if (!lock.tryAcquire(sheetId)) {
        return "skipped";
    }
    try {
        await refresh(sheetId);
        return "done";
    } finally {
        lock.release(sheetId);
    }
}

test("两条路径共享一把锁：同一聚合重叠时只重算 1 次", async () => {
    const lock = createAggregateRefreshLock();
    const { calls, refresh } = createRefreshSpy();

    // 级联先开始（源歌单刚同步到新内容），它的重算还没结束
    const cascade = cascadePath(lock, refresh, "agg-1");
    // 同一拍里调度器也认为这张聚合到期了
    const schedulerResult = await schedulerPath(lock, refresh, "agg-1");

    assert.equal(schedulerResult, "skipped", "重叠时调度器必须让路，而不是再算一遍");
    assert.equal(await cascade, "done");
    assert.deepEqual(calls, ["agg-1"], "整分钟里 refreshAggregateSheet 只应被调用 1 次");
});

test("回归对照：两条路各自建锁（修复前的形态）会重算 2 次", async () => {
    const schedulerLock = createAggregateRefreshLock();
    const cascadeLock = createAggregateRefreshLock();
    const { calls, refresh } = createRefreshSpy();

    const cascade = cascadePath(cascadeLock, refresh, "agg-1");
    const schedulerResult = await schedulerPath(schedulerLock, refresh, "agg-1");
    await cascade;

    assert.equal(schedulerResult, "done");
    assert.deepEqual(calls, ["agg-1", "agg-1"], "这正是修复前每分钟多算一次的现象");
});

test("锁按歌单隔离：不同聚合互不阻塞", async () => {
    const lock = createAggregateRefreshLock();
    const { calls, refresh } = createRefreshSpy();

    const first = cascadePath(lock, refresh, "agg-1");
    const second = await schedulerPath(lock, refresh, "agg-2");
    await first;

    assert.equal(second, "done");
    assert.deepEqual(calls.slice().sort(), ["agg-1", "agg-2"]);
    assert.deepEqual(lock.busyIds(), []);
});

test("release 之后下一拍能补上（跳过不丢数据）", async () => {
    const lock = createAggregateRefreshLock();
    const { calls, refresh } = createRefreshSpy();

    const cascade = cascadePath(lock, refresh, "agg-1");
    assert.equal(lock.isBusy("agg-1"), true);
    assert.equal(await schedulerPath(lock, refresh, "agg-1"), "skipped");
    await cascade;

    assert.equal(lock.isBusy("agg-1"), false);
    assert.equal(await schedulerPath(lock, refresh, "agg-1"), "done");
    assert.deepEqual(calls, ["agg-1", "agg-1"]);
});

test("异常路径也会释放锁（不会把聚合永久锁死）", async () => {
    const lock = createAggregateRefreshLock();
    const failing = async (): Promise<{ ok: boolean; total: number }> => {
        throw new Error("bulkGet 炸了");
    };

    await assert.rejects(() => cascadePath(lock, failing, "agg-1"));
    assert.equal(lock.isBusy("agg-1"), false, "finally 里必须 release");
    assert.equal(lock.tryAcquire("agg-1"), true);
});

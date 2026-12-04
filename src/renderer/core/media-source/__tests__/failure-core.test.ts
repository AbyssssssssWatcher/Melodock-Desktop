/**
 * @file playFailures 纯逻辑单测（T08 Block A / 验收 A1–A8）
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/failure-core.test.ts`
 *
 * **完全不碰 IndexedDB**：项目不许新增 `fake-indexeddb`（T13 已裁定），
 * 所以这里用 `MemoryFailureDb` 实现 `IFailurePort`，并注入固定时钟 ——
 * 断言 `failedAt` / `resolvedAt` 直接比数值，不需要 fake timers。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { PLAY_FAILURE_LIMIT } from "@/common/constant";
import {
    countUnresolved,
    makeFailureId,
    mergeFailureRow,
    pickTrimIds,
    sortRecent,
    summarizeAttempts,
    type IFailurePort,
    type IRecordInput,
} from "../failure-core";
import { createFailureStore } from "../failure-store-core";

/**
 * 内存端口替身：行为对齐 Dexie（`put` 整行覆盖、`deleteMany` 幂等）。
 */
class MemoryFailureDb implements IFailurePort {
    public readonly rows = new Map<string, IPlayFailure.IPlayFailure>();

    /** 注入写失败（A8 用） */
    public failNextPut = false;

    public async get(id: string): Promise<IPlayFailure.IPlayFailure | undefined> {
        const row = this.rows.get(id);
        // 返回副本，模拟 Dexie 的结构化克隆
        return row ? { ...row } : undefined;
    }

    public async put(row: IPlayFailure.IPlayFailure): Promise<void> {
        if (this.failNextPut) {
            this.failNextPut = false;
            throw new Error("mock put 失败");
        }
        this.rows.set(row.id, { ...row });
    }

    public async all(): Promise<IPlayFailure.IPlayFailure[]> {
        return [...this.rows.values()].map((row) => ({ ...row }));
    }

    public async deleteMany(ids: string[]): Promise<void> {
        for (const id of ids) {
            this.rows.delete(id);
        }
    }
}

/**
 * 造 attempts。
 *
 * @param verdict 归因
 * @returns 单条 attempt
 */
function attempt(verdict: IPlayFailure.ResolveVerdict): IPlayFailure.IResolveAttempt {
    return {
        scriptName: "星海",
        sourceId: "s1::tx",
        sourceKey: "tx",
        platform: "tx",
        quality: "320k",
        verdict,
        code: "WJ-1007",
        message: "mock",
        elapsedMs: 12,
    };
}

/**
 * 造 record 入参。
 *
 * @param musicId 歌曲 id
 * @param verdict 归因
 * @returns 入参
 */
function input(musicId: string, verdict: IPlayFailure.ResolveVerdict = "error"): IRecordInput {
    return {
        platform: "tx",
        musicId,
        title: `歌-${musicId}`,
        artist: "歌手",
        cover: "https://x/cover.jpg",
        attempts: [attempt(verdict)],
    };
}

/**
 * 造固定时钟（每次 +1000ms）。
 *
 * @param start 起点
 * @returns 时钟
 */
function steppingClock(start = 1000): () => number {
    let value = start;
    return () => {
        const current = value;
        value += 1000;
        return current;
    };
}

test("[A1] 首次写入：行数 1、attempts 原样、retryCount=0、failedAt>0", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, () => 1234);
    await store.record(input("m1"));

    const rows = await port.all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempts.length, 1);
    assert.equal(rows[0].attempts[0].verdict, "error");
    assert.equal(rows[0].retryCount, 0);
    assert.equal(rows[0].failedAt, 1234);
    assert.equal(rows[0].id, makeFailureId("tx", "m1"));
    assert.equal(await store.count(), 1);
});

test("[A2] 同 id 二次写入（幂等）：行数仍 1、attempts 覆盖、failedAt 变大、retryCount 不被冲回", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, steppingClock(1000));

    await store.record(input("m1", "error"));
    // 模拟用户手动重试过一次（retryCount = 1）
    await store.bumpRetryCount(makeFailureId("tx", "m1"));
    assert.equal((await port.get(makeFailureId("tx", "m1")))?.retryCount, 1);

    const second = input("m1", "blockedExt");
    second.attempts = [attempt("blockedExt"), attempt("noUrl")];
    await store.record(second);

    const rows = await port.all();
    assert.equal(rows.length, 1, "同 id 不能新增行");
    assert.equal(rows[0].attempts.length, 2, "attempts 应覆盖为最近一次（全量 2 条）");
    assert.equal(rows[0].attempts[0].verdict, "blockedExt");
    assert.equal(rows[0].retryCount, 1, "**retryCount 必须沿用旧值**（自动失败不自增）");
    assert.equal(rows[0].failedAt, 2000, "failedAt 应刷新");
});

test("[A3] 已恢复后又失败：resolvedAt 必须复位", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, steppingClock(1000));
    const id = makeFailureId("tx", "m1");

    await store.record(input("m1"));
    await store.markResolved(id);
    assert.notEqual((await port.get(id))?.resolvedAt, undefined);

    await store.record(input("m1"));
    assert.equal((await port.get(id))?.resolvedAt, undefined, "再次失败必须清掉 resolvedAt");
});

test("[A4] count() 只算未恢复", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, steppingClock(1000));
    await store.record(input("m1"));
    await store.record(input("m2"));
    await store.record(input("m3"));
    await store.markResolved(makeFailureId("tx", "m2"));

    assert.equal(await store.count(), 2);
    assert.equal((await store.listRecent()).length, 3, "列表仍要显示已恢复的行（保留诊断价值）");
});

test("[A5] 上限裁剪：灌 LIMIT+10 条后只剩 LIMIT，且删的是最旧的", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, steppingClock(1000));
    const total = PLAY_FAILURE_LIMIT + 10;
    for (let index = 0; index < total; index += 1) {
        await store.record(input(`m${index}`));
    }
    const rows = await port.all();
    assert.equal(rows.length, PLAY_FAILURE_LIMIT, `应裁到 ${PLAY_FAILURE_LIMIT} 条`);

    // 最旧的 10 条（m0..m9）应被删，最新的还在
    assert.equal(port.rows.has(makeFailureId("tx", "m0")), false, "最旧的应被删");
    assert.equal(port.rows.has(makeFailureId("tx", `m${total - 1}`)), true, "最新的必须还在");
});

test("[A6] listRecent：failedAt 倒序 + limit 生效", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, steppingClock(1000));
    await store.record(input("m1"));
    await store.record(input("m2"));
    await store.record(input("m3"));

    const recent = await store.listRecent(2);
    assert.equal(recent.length, 2);
    assert.equal(recent[0].musicId, "m3", "最新的在最前");
    assert.equal(recent[1].musicId, "m2");
});

test("[A7] clear：清空后 count()=0", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, steppingClock(1000));
    await store.record(input("m1"));
    await store.record(input("m2"));
    await store.clear();
    assert.equal(await store.count(), 0);
    assert.equal((await port.all()).length, 0);
});

test("[A8] 事务回滚：put 抛错时 record reject，且库里没有半行脏数据", async () => {
    const port = new MemoryFailureDb();
    const store = createFailureStore(port, () => 1000);
    port.failNextPut = true;

    await assert.rejects(() => store.record(input("m1")), /mock put 失败/);
    assert.equal((await port.all()).length, 0, "失败后不允许留下半行数据");
});

test("[纯函数] pickTrimIds / countUnresolved / sortRecent", () => {
    const rows: IPlayFailure.IPlayFailure[] = Array.from({ length: 5 }, (_, index) => ({
        id: `tx:m${index}`,
        platform: "tx",
        musicId: `m${index}`,
        title: "t",
        artist: "a",
        attempts: [],
        failedAt: 1000 + index * 1000,
        retryCount: 0,
    }));

    assert.deepEqual(pickTrimIds(rows, 3), ["tx:m0", "tx:m1"], "超限时删最旧的");
    assert.deepEqual(pickTrimIds(rows, 5), []);
    assert.equal(countUnresolved(rows), 5);
    assert.equal(countUnresolved([...rows.slice(0, 1), { ...rows[1], resolvedAt: 1 }]), 1, "2 行里 1 行已恢复 → 只算 1");
    assert.equal(sortRecent(rows, 2)[0].musicId, "m4");
});

test("[摘要] summarizeAttempts 六级优先级（首个命中即返回，不拼接）", () => {
    assert.match(summarizeAttempts([attempt("noUrl"), attempt("blockedExt")]), /加密格式/);
    assert.match(summarizeAttempts([attempt("noUrl"), attempt("probeFailed")]), /打不开/);
    assert.match(summarizeAttempts([attempt("noUrl")]), /没有返回播放地址/);
    assert.match(summarizeAttempts([attempt("error"), attempt("timeout")]), /执行失败/);
    assert.match(summarizeAttempts([attempt("noCrossMatch")]), /没有这首歌/);
    assert.match(summarizeAttempts([attempt("breakerOpen")]), /没有可用音源/);
    assert.match(summarizeAttempts([]), /无尝试记录/);
});

test("[纯函数] mergeFailureRow：retryCount 沿用、resolvedAt 复位、attempts 覆盖", () => {
    const prev: IPlayFailure.IPlayFailure = {
        id: "tx:m1",
        platform: "tx",
        musicId: "m1",
        title: "old",
        artist: "a",
        attempts: [attempt("error")],
        failedAt: 100,
        retryCount: 7,
        resolvedAt: 200,
    };
    const merged = mergeFailureRow(prev, input("m1", "probeFailed"), 999);
    assert.equal(merged.retryCount, 7, "不能被冲回 0");
    assert.equal(merged.resolvedAt, undefined);
    assert.equal(merged.failedAt, 999);
    assert.equal(merged.attempts[0].verdict, "probeFailed");
    assert.equal(merged.title, "歌-m1", "展示信息应刷新为最新");
});

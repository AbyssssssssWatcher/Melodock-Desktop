/**
 * @file renderer/core/folia/__tests__/single-flight.test.ts
 * @description 「同一份慢取数只跑一次」合流器的单测。
 *
 * 守的是缺陷 A 的第二层根因：进 F 模式时「曲库快照预推」与「provider 取数」
 * 会同时要同一份日推 / 刷歌，旧实现各打一轮平台请求，慢网下两轮都超时。
 *
 * 运行：`npx tsx --test src/renderer/core/folia/__tests__/single-flight.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createSingleFlight } from "../single-flight";

/** 造一个可以手动 resolve 的任务 */
function makeDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

test("只合流模式：并发调用只跑一次任务，且拿到同一份结果", async () => {
    const flight = createSingleFlight<number>({ ttlMs: 0 });
    let calls = 0;
    const deferred = makeDeferred<number>();

    const task = () => {
        calls += 1;
        return deferred.promise;
    };

    const first = flight.run(task);
    const second = flight.run(task);
    deferred.resolve(7);

    assert.deepEqual(await Promise.all([first, second]), [7, 7]);
    assert.equal(calls, 1, "并发调用必须共享同一轮取数");
});

test("只合流模式：结束即清，下一次调用会重新取数（刷歌要能换一批）", async () => {
    const flight = createSingleFlight<number>({ ttlMs: 0 });
    let calls = 0;

    const first = await flight.run(async () => {
        calls += 1;
        return calls;
    });
    const second = await flight.run(async () => {
        calls += 1;
        return calls;
    });

    assert.equal(first, 1);
    assert.equal(second, 2, "第一轮结束后不能再复用它的结果");
    assert.equal(calls, 2);
});

test("带 TTL 模式：TTL 内复用结果，超过后重新取数", async () => {
    let clock = 1_000;
    const flight = createSingleFlight<string>({ ttlMs: 5_000, now: () => clock });
    let calls = 0;
    const task = async () => {
        calls += 1;
        return `v${calls}`;
    };

    assert.equal(await flight.run(task), "v1");
    clock += 4_999;
    assert.equal(await flight.run(task), "v1", "TTL 内必须复用（不重复打平台）");
    assert.equal(calls, 1);

    clock += 2;
    assert.equal(await flight.run(task), "v2", "TTL 过了必须重新取数");
    assert.equal(calls, 2);
});

test("失败不进缓存：一次抖动之后下一次仍然会真的重试", async () => {
    const flight = createSingleFlight<number>({ ttlMs: 60_000 });
    let calls = 0;

    await assert.rejects(
        flight.run(async () => {
            calls += 1;
            throw new Error("网络抖动");
        }),
        /网络抖动/,
    );

    const recovered = await flight.run(async () => {
        calls += 1;
        return 42;
    });

    assert.equal(recovered, 42);
    assert.equal(calls, 2, "失败结果绝不能占住缓存");
});

test("peek()：在跑时能拿到那一份，结束后（不缓存模式）为 null", async () => {
    const flight = createSingleFlight<number>({ ttlMs: 0 });
    const deferred = makeDeferred<number>();

    const running = flight.run(() => deferred.promise);
    assert.equal(flight.peek(), running, "在跑的那一份应当可以直接共享");

    deferred.resolve(1);
    await running;
    assert.equal(flight.peek(), null);
});

test("clear()：丢弃状态，下一次调用重新取数", async () => {
    const flight = createSingleFlight<number>({ ttlMs: 60_000 });
    let calls = 0;
    const task = async () => {
        calls += 1;
        return calls;
    };

    assert.equal(await flight.run(task), 1);
    flight.clear();
    assert.equal(await flight.run(task), 2);
});

test("任务里抛同步异常也会走失败分支（不会把缓存占住）", async () => {
    const flight = createSingleFlight<number>({ ttlMs: 60_000 });

    await assert.rejects(
        flight.run(() => {
            throw new Error("同步炸了");
        }),
        /同步炸了/,
    );

    assert.equal(await flight.run(async () => 5), 5);
});

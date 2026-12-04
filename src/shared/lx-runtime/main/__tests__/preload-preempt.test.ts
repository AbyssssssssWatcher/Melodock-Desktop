/**
 * @file 预加载让位单测（T07 验收 17 / ARCHITECTURE §3.14.4 D-30）
 * @description
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/preload-preempt.test.ts`
 *
 * 这一组守的是**统计口径**：被抢占（preempted）不是失败。
 * 如果把 abort 记进 failed，后面一定有人盯着"预加载失败率 40%"去查一个不存在的 bug。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PreloadQueue } from "../preload-queue";
import { ResolveCache } from "../resolve-cache";
import { withHostLock, PreemptedError, resetHostQueues, getHostOf } from "../host-queue";


/**
 * 等待条件成立（确定性的"等到发生"，不是"睡一会儿赌它发生了"）。
 *
 * 替代 `await sleep(10)` 这类写法：睡多久都是猜，慢了就 flake。
 *
 * @param predicate 条件
 * @param label 失败时的描述
 * @param timeoutMs 上限
 */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 500): Promise<void> {
    const startedAt = Date.now();
    while (!predicate()) {
        if (Date.now() - startedAt > timeoutMs) {
            throw new Error(`等待超时：${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
}

/** 造一个可控的 resolve：返回一个能手动 resolve 的 Promise */
function makeControllableResolve(): {
    resolve: (request: { signal?: AbortSignal }) => Promise<{ ok: boolean; url?: string }>;
    calls: string[];
    release: (value: { ok: boolean; url?: string }) => void;
    waitUntilCalled: () => Promise<void>;
} {
    const calls: string[] = [];
    let release: (value: { ok: boolean; url?: string }) => void = () => undefined;
    let notify: (() => void) | null = null;
    const resolve = (request: { signal?: AbortSignal }) => {
        calls.push("call");
        return new Promise<{ ok: boolean; url?: string }>((resolveFn, rejectFn) => {
            release = resolveFn;
            notify?.();
            // 模拟"被抢占即断开"：signal abort 时以错误结束
            request.signal?.addEventListener(
                "abort",
                () => {
                    rejectFn(new PreemptedError("mock abort"));
                },
                { once: true },
            );
        });
    };
    return {
        resolve,
        calls,
        release: (value) => release(value),
        waitUntilCalled: () =>
            new Promise<void>((resolveFn) => {
                if (calls.length > 0) {
                    resolveFn();
                    return;
                }
                notify = resolveFn;
            }),
    };
}

test("[17] 让位：preempted 与 failed 分开计数，abort 不计失败", async () => {
    const cache = new ResolveCache();
    const controllable = makeControllableResolve();
    const queue = new PreloadQueue({
        size: 2,
        cache,
        getQuality: () => "standard",
        resolve: controllable.resolve,
    });

    queue.setPreloadQueue(
        [
            { platform: "wy", id: "current" },
            { platform: "wy", id: "next1" },
            { platform: "wy", id: "next2" },
        ],
        0,
    );
    await controllable.waitUntilCalled();
    assert.equal(queue.getStats().pending + 1, 2, "应有一首在途 + 一首排队");

    // 用户主动取址 → 让位
    queue.cancelPreload("preempted");
    // 等到 abort 真正传播完（确定性等待，不睡固定时长）
    await waitFor(() => queue.getStats().preempted >= 1, "preempted 计数上升");

    const stats = queue.getStats();
    assert.equal(stats.preempted >= 1, true, "应记 preempted");
    assert.equal(stats.failed, 0, "**abort 绝不能计进 failed**");
    assert.equal(stats.pending, 0);
});

test("[17] 让位后要补回来：同一首会再次入队并发起", async () => {
    const cache = new ResolveCache();
    const controllable = makeControllableResolve();
    const queue = new PreloadQueue({
        size: 2,
        cache,
        getQuality: () => "standard",
        resolve: controllable.resolve,
    });
    const items = [{ platform: "wy", id: "cur" }, { platform: "wy", id: "next1" }, { platform: "wy", id: "next2" }];

    queue.setPreloadQueue(items, 0);
    await controllable.waitUntilCalled();
    const callsBefore = controllable.calls.length;
    queue.cancelPreload("preempted");
    await waitFor(() => queue.getStats().pending === 0, "队列清空");

    // 播放稳定后重新预热：被 abort 那首必须能再次发起（不能被永久排除）
    queue.setPreloadQueue(items, 0);
    await waitFor(() => controllable.calls.length > callsBefore, "被抢占的那首重新发起");
    assert.ok(controllable.calls.length > callsBefore, "被抢占的应重新发起");
    controllable.release({ ok: true, url: "https://cdn.example/x.mp3" });
});

test("[17] 没有「快完成了就别 abort」的进度判断分支", () => {
    const file = path.join(process.cwd(), "src/shared/lx-runtime/main/preload-queue.ts");
    const source = fs.readFileSync(file, "utf-8");
    const codeLines = source.split(/\r?\n/).filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
    const offending = codeLines.filter((line) => /\bprogress\b/i.test(line));
    assert.deepEqual(offending, [], `实现里出现了进度判断：${offending[0] ?? ""}`);
});

test("[17] host 串行锁：high 抢占排队的 low（low 以 PreemptedError 结束）", async () => {
    resetHostQueues();
    const host = "example.test";
    const order: string[] = [];

    // 第一个 low 阻塞住（占着锁）
    let releaseFirst: () => void = () => undefined;
    const firstLow = withHostLock(
        host,
        () =>
            new Promise<void>((resolve) => {
                order.push("low1-start");
                releaseFirst = () => {
                    order.push("low1-end");
                    resolve();
                };
            }),
        { priority: "low" },
    );

    // 排队一个 low（应被 high 抢掉）
    const secondLow = withHostLock(host, async () => {
        order.push("low2-start");
        return "low2";
    }, { priority: "low" });

    // 再入一个 high
    const high = withHostLock(host, async () => {
        order.push("high-start");
        return "high";
    }, { priority: "high" });

    // 放行第一个 low
    releaseFirst();
    await firstLow.catch(() => undefined);

    const highResult = await high;
    assert.equal(highResult, "high");
    await assert.rejects(() => secondLow, (error: unknown) => error instanceof PreemptedError);
    assert.equal(order.indexOf("high-start") > -1, true);
    assert.equal(order.includes("low2-start"), false, "排队的 low 应被移除，不应开始");
});

test("[17] host 串行锁：在途 low 被 high 抢占后 abort", async () => {
    resetHostQueues();
    const host = "example2.test";
    let aborted = false;

    let lowStarted: () => void = () => undefined;
    const lowStartedPromise = new Promise<void>((resolve) => {
        lowStarted = resolve;
    });

    const low = withHostLock(
        host,
        (signal) =>
            new Promise<void>((_resolve, reject) => {
                // 明确通知"我已经在途了"（不靠 sleep 赌它开始了）
                lowStarted();
                signal.addEventListener(
                    "abort",
                    () => {
                        aborted = true;
                        reject(new PreemptedError("在途被抢占"));
                    },
                    { once: true },
                );
            }),
        { priority: "low" },
    );

    await lowStartedPromise;

    const high = withHostLock(host, async () => "high", { priority: "high" });
    await assert.rejects(() => low, (error: unknown) => error instanceof PreemptedError);
    assert.equal(aborted, true, "在途 low 必须被 abort");
    assert.equal(await high, "high");
});

test("[17] getHostOf 容错：非法 URL 退化为整串，不共用错锁", () => {
    assert.equal(getHostOf("https://a.b/c"), "a.b");
    assert.equal(getHostOf("not-a-url"), "not-a-url");
});

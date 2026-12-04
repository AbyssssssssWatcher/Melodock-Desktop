/**
 * @file renderer/core/shuffle-pool/__tests__/open-retry.test.ts
 * @description
 * 池子库**打开重试**的策略契约（纯函数，注入 sleep，零真实等待）：
 *
 * - 首次成功 → 一次就返回，**不 sleep**；
 * - 第 N 次成功 → 只等前面那几次的间隔；
 * - 全部失败 → 抛**最后一次**的原始错误（`name` / `message` 不被包装污染 ——
 *   `diagnostics` 取的就是这两项，包装了取证就失真）；
 * - 默认间隔 = 300 / 600 / 900（首次 + 3 次重试 = 最多 4 次打开，累计 1.8s）；
 * - `onRetry` 能拿到 attempt / delayMs / error，且它自己抛错不影响重试；
 * - 非 `Error` 抛出（字符串 / 对象）也要变成可用的 `Error`。
 *
 * 背景：真机 1.1.5 的这个报错是**瞬时**的（安装器强杀旧进程后立刻拉起新版，
 * 旧进程的 LevelDB 句柄还没释放）。这是"代码侧能自愈"的核心手段，
 * 所以每条时序都要钉死。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/open-retry.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    POOL_OPEN_RETRY_DELAYS_MS,
    withOpenRetry,
    type IOpenRetryAttempt,
} from "../open-retry";

/**
 * 造一个按脚本失败的 open 动作，并记录调用次数。
 *
 * @param failures 前 N 次抛错（数字 = 抛几次）
 * @returns open + 调用计数
 */
function createOpen(failures: number): { open: () => Promise<string>; calls: () => number } {
    let calls = 0;
    return {
        open: async () => {
            calls += 1;
            if (calls <= failures) {
                const error = new Error("Internal error opening backing store for indexedDB.open.");
                error.name = "UnknownError";
                throw error;
            }
            return "opened";
        },
        calls: () => calls,
    };
}

test("[OR1] 首次成功：只调用一次，一次都不 sleep", async () => {
    const { open, calls } = createOpen(0);
    const slept: number[] = [];

    const result = await withOpenRetry(open, {
        sleep: async (ms) => {
            slept.push(ms);
        },
    });

    assert.equal(result, "opened");
    assert.equal(calls(), 1);
    assert.deepEqual(slept, []);
});

test("[OR2] 默认策略：首次 + 3 次重试，间隔 300/600/900", async () => {
    assert.deepEqual([...POOL_OPEN_RETRY_DELAYS_MS], [300, 600, 900]);

    const { open, calls } = createOpen(999);
    const slept: number[] = [];
    await assert.rejects(
        withOpenRetry(open, {
            sleep: async (ms) => {
                slept.push(ms);
            },
        }),
        (error: Error) => error.name === "UnknownError",
    );

    assert.equal(calls(), 4);
    assert.deepEqual(slept, [300, 600, 900]);
});

test("[OR3] 第 3 次成功：等待序列只到 600，不白等 900", async () => {
    const { open, calls } = createOpen(2);
    const slept: number[] = [];

    const result = await withOpenRetry(open, {
        sleep: async (ms) => {
            slept.push(ms);
        },
    });

    assert.equal(result, "opened");
    assert.equal(calls(), 3);
    assert.deepEqual(slept, [300, 600]);
});

test("[OR4] 全部失败抛**最后一次**的原始错误（name / message 不被包装）", async () => {
    let calls = 0;
    const error = new Error("第 4 次的原文");
    error.name = "UnknownError";

    await assert.rejects(
        withOpenRetry(
            async () => {
                calls += 1;
                throw error;
            },
            { delays: [1, 1, 1], sleep: async () => undefined },
        ),
        (thrown: Error) => thrown === error && thrown.name === "UnknownError",
    );
    assert.equal(calls, 4);
});

test("[OR5] delays 为空 = 不重试（只尝试一次）", async () => {
    const { open, calls } = createOpen(999);
    const slept: number[] = [];

    await assert.rejects(
        withOpenRetry(open, {
            delays: [],
            sleep: async (ms) => {
                slept.push(ms);
            },
        }),
    );

    assert.equal(calls(), 1);
    assert.deepEqual(slept, []);
});

test("[OR6] onRetry 拿到 attempt / delayMs / error，且回调抛错不影响重试", async () => {
    const { open, calls } = createOpen(1);
    const seen: IOpenRetryAttempt[] = [];

    const result = await withOpenRetry(open, {
        sleep: async () => undefined,
        onRetry: (info) => {
            seen.push(info);
            throw new Error("记日志的回调炸了");
        },
    });

    assert.equal(result, "opened");
    assert.equal(calls(), 2);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].attempt, 1);
    assert.equal(seen[0].delayMs, 300);
    assert.equal((seen[0].error as Error).name, "UnknownError");
});

test("[OR7] 0 / 负数 / NaN 间隔不 sleep，但仍会重试", async () => {
    const { open, calls } = createOpen(1);
    const slept: number[] = [];

    const result = await withOpenRetry(open, {
        delays: [0, Number.NaN, -5],
        sleep: async (ms) => {
            slept.push(ms);
        },
    });

    assert.equal(result, "opened");
    assert.equal(calls(), 2);
    assert.deepEqual(slept, []);
});

test("[OR8] 非 Error 抛出（字符串）也变成可用的 Error", async () => {
    await assert.rejects(
        withOpenRetry(
            async () => {
                throw "backing store 挂了";
            },
            { delays: [], sleep: async () => undefined },
        ),
        (error: Error) => error instanceof Error && error.message === "backing store 挂了",
    );
});

test("[OR9] open 同步抛错也被当成一次失败（不会漏出 for 循环）", async () => {
    let calls = 0;
    const result = await withOpenRetry(
        () => {
            calls += 1;
            if (calls === 1) {
                throw new Error("同步抛");
            }
            return Promise.resolve("opened");
        },
        { sleep: async () => undefined },
    );

    assert.equal(result, "opened");
    assert.equal(calls, 2);
});

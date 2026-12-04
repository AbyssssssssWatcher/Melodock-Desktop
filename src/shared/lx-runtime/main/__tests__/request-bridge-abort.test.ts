/**
 * @file shared/lx-runtime/main/__tests__/request-bridge-abort.test.ts
 * @description
 * R1-3：取址可取消 / host 串行锁可释放。
 *
 * 判据（**不依赖真网络**，用 axios 桩模拟「慢请求永不返回」）：
 * 1. `lx.request` 必须把上下文里的 signal 传给 axios（否则 abort 无从生效）；
 * 2. abort 后慢请求立即以错误结束（host 队列 finally 释放锁）；
 * 3. 紧接着的下一个请求**不用等慢请求超时**就能开始并完成；
 * 4. 已经 abort 的请求不再入队（不占锁、不发请求）。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/request-bridge-abort.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";

import { RequestBridge } from "../request-bridge";
import { runWithHostRequestContext } from "../host-context";
import { resetHostQueues } from "../host-queue";
import { LxScriptInstance } from "../script-instance";

/** 发一次 `lx.request` 并转成 Promise */
function callRequest(url: string): Promise<{ error: Error | null }> {
    const request = RequestBridge.create({ validateUrl: false });
    return new Promise((resolve) => {
        request(url, {}, (error) => resolve({ error }));
    });
}

/** 睡眠 */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test("[R1-3] abort 慢请求后，同一 host 的下一个请求不再被旧锁阻塞", async () => {
    const originalRequest = (axios as unknown as { request: unknown }).request;
    const events: string[] = [];

    (axios as unknown as { request: unknown }).request = (config: {
        url?: string;
        signal?: AbortSignal;
    }): Promise<unknown> => {
        const url = String(config.url ?? "");
        events.push(`start:${url}:${config.signal ? "signal" : "no-signal"}`);
        if (url.includes("slow")) {
            // 模拟真实慢请求：只有被 abort 才会结束（永不自然完成）
            return new Promise((_resolve, reject) => {
                config.signal?.addEventListener("abort", () => {
                    events.push("aborted");
                    const error = new Error("canceled");
                    error.name = "CanceledError";
                    reject(error);
                });
            });
        }
        return new Promise((resolve) => {
            setTimeout(
                () =>
                    resolve({
                        status: 200,
                        statusText: "OK",
                        headers: {},
                        data: Buffer.from("ok"),
                    }),
                5,
            );
        });
    };

    try {
        const controller = new AbortController();
        const slow = new Promise<void>((resolve) => {
            runWithHostRequestContext({ signal: controller.signal, priority: "low" }, () => {
                const request = RequestBridge.create({ validateUrl: false });
                request("http://r1-abort.test/slow", {}, () => resolve());
            });
        });

        await delay(20);
        controller.abort();

        // 慢请求必须**立即**结束（而不是等到它自己超时）
        const settledInTime = await Promise.race([slow.then(() => true), delay(500).then(() => false)]);
        assert.equal(settledInTime, true, "abort 后慢请求应立即以错误结束");
        assert.ok(events.includes("aborted"), "axios 必须收到 abort");
        assert.ok(
            events.includes("start:http://r1-abort.test/slow:signal"),
            "lx.request 必须把 signal 传给 axios",
        );

        // 下一个请求必须马上跑完（若旧锁未释放，它会排在慢请求后面永远等下去）
        const startedAt = Date.now();
        const fast = callRequest("http://r1-abort.test/fast");
        const fastResult = await Promise.race([
            fast,
            delay(800).then(() => ({ error: new Error("timeout: 旧锁未释放") })),
        ]);
        assert.equal((fastResult as { error: Error | null }).error, null);
        assert.ok(Date.now() - startedAt < 800, "下一个请求不应等待慢请求超时");
    } finally {
        (axios as unknown as { request: unknown }).request = originalRequest;
        resetHostQueues();
    }
});

test("[R1-3] 已 abort 的请求不再入队（不占锁、不发 HTTP）", async () => {
    const originalRequest = (axios as unknown as { request: unknown }).request;
    let httpCalls = 0;
    (axios as unknown as { request: unknown }).request = async () => {
        httpCalls += 1;
        return { status: 200, statusText: "OK", headers: {}, data: Buffer.from("ok") };
    };

    try {
        const controller = new AbortController();
        controller.abort();

        let called = false;
        const result = await new Promise<{ error: Error | null }>((resolve) => {
            runWithHostRequestContext({ signal: controller.signal, priority: "low" }, () => {
                const request = RequestBridge.create({ validateUrl: false });
                request("http://r1-abort.test/pre-aborted", {}, (error) => {
                    called = true;
                    resolve({ error });
                });
            });
        });

        assert.equal(called, true);
        assert.ok(result.error, "预取消的请求必须回调错误");
        assert.equal(httpCalls, 0, "预取消的请求不应真正发 HTTP");
    } finally {
        (axios as unknown as { request: unknown }).request = originalRequest;
        resetHostQueues();
    }
});

/**
 * 端到端：`script-instance.callMusicUrl(..., hostContext)` → 沙箱里的 `lx.request`
 * → bridge 必须拿到同一个 signal（AsyncLocalStorage 跨 vm + Promise 链）。
 *
 * 单独测 bridge 只能证明「给它上下文就行了」，这条才证明**上层真的把上下文传到了**。
 */
test("[R1-3] 脚本实例的 lx.request 能继承 abort 信号并释放锁", async () => {
    const originalRequest = (axios as unknown as { request: unknown }).request;
    const signals: Array<boolean> = [];
    (axios as unknown as { request: unknown }).request = (config: {
        url?: string;
        signal?: AbortSignal;
    }): Promise<unknown> => {
        signals.push(Boolean(config.signal));
        return new Promise((_resolve, reject) => {
            config.signal?.addEventListener("abort", () => reject(new Error("canceled")), { once: true });
        });
    };

    const code = `
        lx.on("request", () => new Promise((resolve, reject) => {
            lx.request("http://r1-abort.test/slow", {}, (error, response) => {
                if (error) { reject(error); return; }
                resolve("https://cdn.example/ok.mp3");
            });
        }));
        lx.send("inited", { sources: { tx: { name: "tx", type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } });
    `;
    const instance = new LxScriptInstance({ scriptId: "r1-s1", name: "r1-s1", code, requestTimeoutMs: 15000 });
    try {
        await instance.init();
        const controller = new AbortController();
        const call = instance.callMusicUrl("tx", { name: "x" }, "128k", {
            signal: controller.signal,
            priority: "low",
        });
        await delay(30);
        assert.deepEqual(signals, [true], "脚本内部的 lx.request 必须拿到 abort 信号");
        controller.abort();
        await assert.rejects(() => call);
    } finally {
        instance.dispose();
        (axios as unknown as { request: unknown }).request = originalRequest;
        resetHostQueues();
    }
});
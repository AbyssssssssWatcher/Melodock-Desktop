/**
 * @file shared/lx-runtime/main/__tests__/preload-priority.test.ts
 * @description
 * R2-5/⑥：预加载（`priority:"low"`）不阻塞首播/手动切档（`priority:"high"`）。
 *
 * 直接验证「host-context → RequestBridge → host 串行队列」这条链：
 * - 在途 low 请求被 high 抢占时必须被 abort（锁尽快释放）；
 * - high 请求不必等 low 超时就能完成；
 * - 若不传/不读 priority（回退到全 high），high 会排在永不返回的 low 后面，本用例超时变红。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/preload-priority.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";

import { RequestBridge } from "../request-bridge";
import { runWithHostRequestContext } from "../host-context";
import { resetHostQueues } from "../host-queue";

/** 延迟 */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test("[R2-6] 在途 low 被 high 抢占：high 立即完成，不必等 low 超时", async () => {
    const originalRequest = (axios as unknown as { request: unknown }).request;
    let lowAborted = false;

    (axios as unknown as { request: unknown }).request = (config: {
        url?: string;
        signal?: AbortSignal;
    }): Promise<unknown> => {
        const url = String(config.url ?? "");
        if (url.includes("slow-low")) {
            // 模拟「脚本 HTTP 不会自己结束」：只有被抢占 abort 才 reject
            return new Promise((_resolve, reject) => {
                config.signal?.addEventListener(
                    "abort",
                    () => {
                        lowAborted = true;
                        reject(new Error("canceled"));
                    },
                    { once: true },
                );
            });
        }
        return Promise.resolve({
            status: 200,
            statusText: "OK",
            headers: {},
            data: Buffer.from("ok"),
        });
    };

    try {
        const low = new Promise<{ error: Error | null }>((resolve) => {
            runWithHostRequestContext({ priority: "low" }, () => {
                const request = RequestBridge.create({ validateUrl: false });
                request("http://r2-priority.test/slow-low", {}, (error) => resolve({ error }));
            });
        });
        await delay(20);

        const startedAt = Date.now();
        const high = await Promise.race([
            new Promise<{ error: Error | null }>((resolve) => {
                runWithHostRequestContext({ priority: "high" }, () => {
                    const request = RequestBridge.create({ validateUrl: false });
                    request("http://r2-priority.test/fast-high", {}, (error) => resolve({ error }));
                });
            }),
            delay(800).then(() => ({ error: new Error("timeout: high 被 low 阻塞") })),
        ]);

        assert.equal((high as { error: Error | null }).error, null, "high 必须成功完成");
        assert.ok(Date.now() - startedAt < 800, "high 不应等待在途 low");
        assert.equal(lowAborted, true, "在途 low 必须被 abort 以释放 host 锁");
        await low;
    } finally {
        (axios as unknown as { request: unknown }).request = originalRequest;
        resetHostQueues();
    }
});
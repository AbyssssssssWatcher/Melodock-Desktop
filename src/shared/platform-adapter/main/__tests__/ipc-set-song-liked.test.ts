/**
 * @file __tests__/ipc-set-song-liked.test.ts
 * @description
 * 收藏写入的 IPC 分派（`performSetSongLiked`）离线单测：**不启 Electron**，只测
 * 通道常量、参数归一与失败收敛。
 *
 * 三条必须成立的行为：
 * 1. 平台没有实现 `setSongLiked`（`kw` / `qishui` / 未注册平台）→ `unsupported`，
 *    **不是抛异常**（渲染层是 fire-and-forget）；
 * 2. 参数非法（缺 platform / 缺 songId / liked 不是布尔）→ `failed`，
 *    不能伪装成「平台不支持」；
 * 3. 适配器违约抛异常 / 返回脏结构 → `failed`，绝不冒泡。
 *
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/ipc-set-song-liked.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

/**
 * ⚠️ **必须排在 `../ipc` 之前**（import 顺序 = 求值顺序）。
 *
 * `ipc.ts` 顶层就 `import logger from "@shared/logger/main"`，那是**真机文件 logger**；
 * 下面有一条「适配器抛异常 → failed」的用例会走 `logger.logError`。
 * `npm test`（`scripts/run-tests.mjs`）会用 `--require` 预加载内存 logger，但**单独跑
 * 这个文件时没有那层预加载** —— 曾经因此往真机 `%APPDATA%/MeloDock/logs/main.log`
 * 写了 10 行假错误。这行 import 让「单跑」与「全量跑」行为一致。
 */
import "@main/__tests__/helpers/inMemoryLogger";

import { PLATFORM_ADAPTER_CHANNELS, performSetSongLiked } from "../ipc";
import { registerAdapter, resetExtraAdapters } from "../registry";
import type { IPlatformAdapter, ISetSongLikedResult } from "../types";

/**
 * 造一个只有 `setSongLiked` 能力的假适配器。
 *
 * @param platform 平台 key
 * @param impl 写入实现
 * @returns 假适配器
 */
function fakeAdapter(
    platform: string,
    impl: (input: { platform: string; id: string }, liked: boolean) => Promise<ISetSongLikedResult>,
): IPlatformAdapter {
    return {
        platform,
        displayName: platform,
        tier: 1,
        verified: true,
        setSongLiked: impl,
    } as unknown as IPlatformAdapter;
}

test("[set-song-liked] IPC 通道名与共享契约逐字一致", () => {
    assert.equal(
        PLATFORM_ADAPTER_CHANNELS.setSongLiked,
        "@shared/platform-adapter/set-song-liked",
    );
});

test("[set-song-liked] 分派到对应平台，input 只带 platform + id", async () => {
    const calls: Array<{ input: { platform: string; id: string }; liked: boolean }> = [];
    registerAdapter(
        fakeAdapter("like-test-a", async (input, liked) => {
            calls.push({ input, liked });
            return { ok: true, reason: "ok" };
        }),
    );
    try {
        const result = await performSetSongLiked({
            platform: " like-test-a ",
            songId: " 1901371647 ",
            liked: false,
        });
        assert.deepEqual(result, { ok: true, reason: "ok" });
        assert.deepEqual(calls, [
            { input: { platform: "like-test-a", id: "1901371647" }, liked: false },
        ]);
    } finally {
        resetExtraAdapters();
    }
});

test("[set-song-liked] 平台没实现该能力 → unsupported（不抛）", async () => {
    registerAdapter({
        platform: "like-test-b",
        displayName: "no-write",
        tier: 1,
        verified: true,
    } as unknown as IPlatformAdapter);
    try {
        const result = await performSetSongLiked({
            platform: "like-test-b",
            songId: "1",
            liked: true,
        });
        assert.deepEqual(result, {
            ok: false,
            reason: "unsupported",
            detail: "adapter_unsupported",
        });

        const unknown = await performSetSongLiked({
            platform: "this-platform-does-not-exist",
            songId: "1",
            liked: true,
        });
        assert.deepEqual(unknown, {
            ok: false,
            reason: "unsupported",
            detail: "adapter_unsupported",
        });
    } finally {
        resetExtraAdapters();
    }
});

test("[set-song-liked] 参数非法 → failed（不能伪装成不支持）", async () => {
    for (const params of [
        null,
        undefined,
        {},
        { platform: "", songId: "1", liked: true },
        { platform: "wy", songId: "   ", liked: true },
        { platform: "wy", songId: "1" },
    ]) {
        const result = await performSetSongLiked(params as never);
        assert.deepEqual(result, { ok: false, reason: "failed", detail: "invalid_params" });
    }
});

test("[set-song-liked] 适配器抛异常 → failed（渲染层看不到 rejection）", async () => {
    registerAdapter(
        fakeAdapter("like-test-c", async () => {
            throw new Error("boom");
        }),
    );
    try {
        const result = await performSetSongLiked({
            platform: "like-test-c",
            songId: "1",
            liked: true,
        });
        assert.deepEqual(result, { ok: false, reason: "failed", detail: "adapter_threw" });
    } finally {
        resetExtraAdapters();
    }
});

test("[set-song-liked] 适配器返回脏结构 → failed", async () => {
    registerAdapter(
        fakeAdapter("like-test-d", async () => ({ hello: "world" }) as unknown as ISetSongLikedResult),
    );
    try {
        const result = await performSetSongLiked({
            platform: "like-test-d",
            songId: "1",
            liked: true,
        });
        assert.deepEqual(result, { ok: false, reason: "failed", detail: "invalid_result" });
    } finally {
        resetExtraAdapters();
    }
});

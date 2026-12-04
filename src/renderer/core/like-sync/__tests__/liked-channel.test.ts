/**
 * @file __tests__/liked-channel.test.ts
 * @description
 * **「我喜欢」读取通道的端到端复核**（T04 的第一步：先证明通道可用，再谈合并）。
 *
 * ## 为什么要专门测这条通道
 *
 * 交接文档里出现过「IPC 通道缺失（`getLikedSongs` 在 main/ipc.ts / preload.ts /
 * renderer.ts 均无匹配）」的判断 —— 那条判断已被后续实现推翻，但**实现存在 ≠ 通道可用**。
 * 这里把三跳各自钉一条断言：
 *
 * | 跳 | 断言 |
 * | --- | --- |
 * | 通道名（preload ↔ 主进程） | 两边的通道名逐字一致，`PLATFORM_ADAPTER_CHANNELS.likedSongs` = `@shared/platform-adapter/liked-songs` |
 * | 渲染桥 | `PlatformAdapter.getLikedSongs()` 把桥的返回值原样透传；桥返回垃圾时回 `available:false` 四态 |
 * | IPC 分派 | `performGetLikedSongs()` 按平台取适配器：未登录 → `needLogin:true`（**不抛异常**）、不支持 → `available:false`、适配器违约 → 收敛成 `available:false` 且记日志 |
 *
 * ⚠️ 本文件的用例**不打真实网络**：一律注入假适配器 / 假桥。
 * 真实五家的四态由 `src/shared/platform-adapter/main/adapters/__tests__/liked-songs.test.ts` 覆盖。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/liked-channel.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

/**
 * ⚠️ **必须排在 `../ipc` 之前**（import 顺序 = 求值顺序）：
 * `ipc.ts` 顶层 import 的是**真机文件 logger**，单跑本文件时若不先换成内存 logger，
 * 一条「适配器违约」用例就会往 `%APPDATA%/MeloDock/logs/main.log` 写假错误。
 */
import "@main/__tests__/helpers/inMemoryLogger";

import PlatformAdapter from "@shared/platform-adapter/renderer";
import { PLATFORM_ADAPTER_CHANNELS, performGetLikedSongs } from "@shared/platform-adapter/main/ipc";
import { registerAdapter, resetExtraAdapters } from "@shared/platform-adapter/main/registry";
import type { ILikedSongsPage, IPlatformAdapter } from "@shared/platform-adapter/main/types";

/**
 * 造一个只有 `getLikedSongs` 能力的假适配器。
 *
 * @param platform 平台 key（用白名单外的名字，避免和内置适配器撞车）
 * @param impl 实现
 * @returns 假适配器
 */
function fakeAdapter(
    platform: string,
    impl: () => Promise<ILikedSongsPage>,
): IPlatformAdapter {
    return {
        platform,
        displayName: platform,
        tier: 1,
        verified: true,
        getLikedSongs: impl,
    } as unknown as IPlatformAdapter;
}

/** 全空四态（主进程对「不支持 / 失败」的统一应答） */
const EMPTY: ILikedSongsPage = {
    available: false,
    needLogin: false,
    whole: false,
    songs: [],
};

test("[channel] 通道名与 preload 侧逐字一致", () => {
    assert.equal(
        PLATFORM_ADAPTER_CHANNELS.likedSongs,
        "@shared/platform-adapter/liked-songs",
        "preload.ts:45 用的是同一个字面量；两边不一致就是「点了没反应」",
    );
    assert.notEqual(
        PLATFORM_ADAPTER_CHANNELS.likedSongs,
        PLATFORM_ADAPTER_CHANNELS.setSongLiked,
        "读「我喜欢」和写收藏必须是两条通道",
    );
});

test("[channel] 缺平台 / 空平台 → 四态全 false（不发请求、不抛异常）", async () => {
    assert.deepEqual(await performGetLikedSongs(undefined), EMPTY);
    assert.deepEqual(await performGetLikedSongs(null), EMPTY);
    assert.deepEqual(await performGetLikedSongs({ platform: "   " }), EMPTY);
});

test("[channel] 未注册平台 → available:false（不崩）", async () => {
    assert.deepEqual(await performGetLikedSongs({ platform: "liked-channel-missing" }), EMPTY);
});

test("[channel] 未登录 → needLogin:true 原样透传（**不是**抛异常、也不是空收藏）", async () => {
    registerAdapter(
        fakeAdapter("liked-channel-a", async () => ({
            available: true,
            needLogin: true,
            whole: false,
            songs: [],
        })),
    );
    try {
        const page = await performGetLikedSongs({ platform: "liked-channel-a", limit: 10.7 });
        assert.equal(page.available, true);
        assert.equal(page.needLogin, true, "未登录必须能被上层识别，否则会被读成「平台没有收藏」");
        assert.deepEqual(page.songs, []);
    } finally {
        resetExtraAdapters();
    }
});

test("[channel] 正常四态透传（songs / whole / total 都不丢）", async () => {
    registerAdapter(
        fakeAdapter("liked-channel-b", async () => ({
            available: true,
            needLogin: false,
            whole: true,
            total: 2,
            songs: [
                { platform: "wy", id: "1", title: "晴天", artist: "周杰伦", duration: 269 },
            ] as ILikedSongsPage["songs"],
        })),
    );
    try {
        const page = await performGetLikedSongs({ platform: "liked-channel-b" });
        assert.equal(page.available, true);
        assert.equal(page.needLogin, false);
        assert.equal(page.whole, true);
        assert.equal(page.total, 2);
        assert.equal(page.songs.length, 1);
        assert.equal(page.songs[0].id, "1");
    } finally {
        resetExtraAdapters();
    }
});

test("[channel] 适配器抛异常 / 返回脏结构 → available:false + error（读取失败），永不 reject", async () => {
    registerAdapter(
        fakeAdapter("liked-channel-c", async () => {
            throw new Error("boom");
        }),
    );
    registerAdapter(
        fakeAdapter("liked-channel-d", async () => ({ ok: true }) as unknown as ILikedSongsPage),
    );
    try {
        assert.deepEqual(
            await performGetLikedSongs({ platform: "liked-channel-c" }),
            { ...EMPTY, error: "adapter_threw" },
            "适配器抛异常是「读取失败」，必须带 error（不能当成「平台不支持」）",
        );
        assert.deepEqual(
            await performGetLikedSongs({ platform: "liked-channel-d" }),
            { ...EMPTY, error: "invalid_result" },
            "脏结构同样归「读取失败」",
        );
    } finally {
        resetExtraAdapters();
    }
});

test("[bridge] 渲染桥把桥返回值原样透传；桥返回垃圾 → 四态全 false（不抛）", async () => {
    const originalWindow = (globalThis as { window?: unknown }).window;

    /** 假 preload 桥（只实现本通道用到的 `likedSongs`） */
    const bridge = {
        likedSongs: async (params: { platform?: string; limit?: number }): Promise<unknown> => {
            assert.equal(params.platform, "wy");
            return { available: true, needLogin: false, whole: true, songs: [] };
        },
    };
    (globalThis as { window?: unknown }).window = { "@shared/platform-adapter": bridge };
    try {
        const page = await PlatformAdapter.getLikedSongs("wy");
        assert.equal(page.available, true);
        assert.equal(page.whole, true);
        assert.deepEqual(page.songs, []);
    } finally {
        (globalThis as { window?: unknown }).window = originalWindow;
    }
});

test("[bridge] 桥上没这个方法 / 返回 undefined → 四态全 false + error（脏结果不等于「不支持」）", async () => {
    const originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
        "@shared/platform-adapter": { likedSongs: async (): Promise<unknown> => undefined },
    };
    try {
        assert.deepEqual(await PlatformAdapter.getLikedSongs("wy"), {
            ...EMPTY,
            error: "invalid_result",
        });
    } finally {
        (globalThis as { window?: unknown }).window = originalWindow;
    }
});
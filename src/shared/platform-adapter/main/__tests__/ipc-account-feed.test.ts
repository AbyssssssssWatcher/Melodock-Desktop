/**
 * @file platform-adapter/main/__tests__/ipc-account-feed.test.ts
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/ipc-account-feed.test.ts`
 *
 * 只测纯分派（不启 Electron）：通道常量 + `performGetAccountFeed` 的平台/分类归一化、
 * 失败收敛。真网络由各适配器自己的验收脚本覆盖。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { PLATFORM_ADAPTER_CHANNELS, performGetAccountFeed, performGetPersonalFm, performGetExploreFeed } from "../ipc";
import { registerAdapter, resetExtraAdapters } from "../registry";
import type { IAccountFeedPage, IPlatformAdapter } from "../types";

/** 造一个只有 getAccountFeed 能力的假适配器 */
function fakeAdapter(
    platform: string,
    impl: (kind: string, limit?: number) => Promise<IAccountFeedPage>,
): IPlatformAdapter {
    return {
        platform,
        displayName: platform,
        tier: 1,
        verified: true,
        getAccountFeed: impl,
    } as unknown as IPlatformAdapter;
}

test("[account-feed] IPC 通道名与共享契约逐字一致", () => {
    assert.equal(PLATFORM_ADAPTER_CHANNELS.accountFeed, "@shared/platform-adapter/account-feed");
});

test("[account-feed] 按 platform + kind 分派，limit 被钳成正整数", async () => {
    const calls: Array<{ kind: string; limit?: number }> = [];
    registerAdapter(
        fakeAdapter("feed-test-a", async (kind, limit) => {
            calls.push({ kind, limit });
            return {
                available: true,
                needLogin: false,
                itemType: "song",
                items: [{ platform: "wy", id: "1", title: "真数据", artist: "", duration: 1 }],
                hasMore: false,
            };
        }),
    );
    try {
        const page = await performGetAccountFeed({
            platform: " feed-test-a ",
            kind: "radio",
            limit: 12.9,
        });
        assert.equal(page.available, true);
        assert.equal(page.itemType, "song");
        assert.equal(page.items.length, 1);
        assert.deepEqual(calls, [{ kind: "radio", limit: 12 }]);
    } finally {
        resetExtraAdapters();
    }
});

test("[account-feed] 平台未注册 / 分类非法 / 适配器不支持 → available:false，不抛错", async () => {
    assert.equal((await performGetAccountFeed({ platform: "none", kind: "daily" })).available, false);
    assert.equal(
        (await performGetAccountFeed({ platform: "feed-test-a", kind: "unknown" as never })).available,
        false,
    );
    assert.equal((await performGetAccountFeed(null)).available, false);

    registerAdapter(fakeAdapter("feed-test-b", async () => ({ available: false, needLogin: false, itemType: "song", items: [], hasMore: false })));
    try {
        const page = await performGetAccountFeed({ platform: "feed-test-b", kind: "liked" });
        assert.equal(page.available, false);
    } finally {
        resetExtraAdapters();
    }
});

test("[account-feed] 适配器抛异常 → 空页，不把异常抛给渲染进程", async () => {
    registerAdapter(
        fakeAdapter("feed-test-c", async () => {
            throw new Error("boom");
        }),
    );
    try {
        const page = await performGetAccountFeed({ platform: "feed-test-c", kind: "daily" });
        assert.deepEqual(page, {
            available: false,
            needLogin: false,
            itemType: "song",
            items: [],
            hasMore: false,
        });
    } finally {
        resetExtraAdapters();
    }
});

test("[personal-fm] IPC：按 platform 分派、透传 mode/scene、未实现回空数组", async () => {
    const calls: Array<Record<string, unknown>> = [];
    registerAdapter({
        platform: "pfm-test",
        displayName: "pfm",
        tier: 1,
        verified: true,
        getPersonalFm: async (options?: { mode?: string; scene?: string | null; limit?: number }) => {
            calls.push(options ?? {});
            return [{ platform: "pfm-test", id: "1", title: "电台歌", artist: "", duration: 1 }];
        },
    } as unknown as IPlatformAdapter);
    try {
        const songs = await performGetPersonalFm({ platform: "pfm-test", mode: "SCENE_RCMD", scene: "1001", limit: 5.9 });
        assert.equal(songs.length, 1);
        assert.deepEqual(calls[0], { mode: "SCENE_RCMD", scene: "1001", limit: 5 }, "limit 被钳成正整数，选择参数透传");
        // 未注册平台 / 空入参 → 空数组（永不抛）
        assert.deepEqual(await performGetPersonalFm({ platform: "nope" }), []);
        assert.deepEqual(await performGetPersonalFm(null), []);
    } finally {
        resetExtraAdapters();
    }
});

test("[personal-fm] IPC：适配器抛异常 → 空数组，不把异常抛给渲染进程", async () => {
    registerAdapter({
        platform: "pfm-boom",
        displayName: "pfm",
        tier: 1,
        verified: true,
        getPersonalFm: async () => {
            throw new Error("boom");
        },
    } as unknown as IPlatformAdapter);
    try {
        assert.deepEqual(await performGetPersonalFm({ platform: "pfm-boom" }), []);
    } finally {
        resetExtraAdapters();
    }
});

test("[explore-feed] IPC：按 platform 分派、没有该能力（波点）回空数组", async () => {
    const calls: number[] = [];
    registerAdapter({
        platform: "exp-test",
        displayName: "exp",
        tier: 1,
        verified: true,
        getExploreFeed: async (limit?: number) => {
            calls.push(Number(limit));
            return [{ platform: "exp-test", id: "1", title: "探索歌", artist: "", duration: 1 }];
        },
    } as unknown as IPlatformAdapter);
    try {
        const songs = await performGetExploreFeed({ platform: "exp-test", limit: 20 });
        assert.equal(songs.length, 1);
        assert.deepEqual(calls, [20]);
        // 波点没有 getExploreFeed → 空数组（如实空，不拿别家顶替）
        assert.deepEqual(await performGetExploreFeed({ platform: "bodian" }), []);
        assert.deepEqual(await performGetExploreFeed(null), []);
    } finally {
        resetExtraAdapters();
    }
});

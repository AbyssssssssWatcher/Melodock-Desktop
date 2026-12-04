/**
 * @file shared/platform-adapter/main/adapters/__tests__/qishui-explore-options.test.ts
 * @description
 * 汽水探索流新增的**分类参数**（`preference` / `first`）单测。
 *
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/qishui-explore-options.test.ts`
 *
 * 守三件事：
 * 1. `preference` 是**真实请求参数**，会进 `feed` 的 `preference` 字段；
 * 2. 非法偏好值（大写 / 带符号 / 太长）被忽略，绝不把脏值发给上游；
 * 3. 显式传 `first` 时**不改写**进程内共享流头 —— 页面层的分类切换不能影响
 *    F 探索流的「第一次读才 `first:true`」语义。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteBridgeLike, IRemoteBridgeResultLike } from "../../remote-bridge";
import { createQishuiAdapter } from "../qishui";

/** 记录型假桥 */
interface IRecordingBridge extends IRemoteBridgeLike {
    readonly calls: Array<{ operation: string; params: Record<string, unknown> }>;
}

/**
 * 造一个假桥：`feed` 固定回一首歌，其它操作 `unsupported`。
 *
 * @returns 记录型假桥
 */
function createFakeBridge(): IRecordingBridge {
    const calls: Array<{ operation: string; params: Record<string, unknown> }> = [];
    return {
        calls,
        async request<T = unknown>(
            operation: string,
            params: Record<string, unknown> = {},
        ): Promise<IRemoteBridgeResultLike<T>> {
            calls.push({ operation, params });
            if (operation === "feed") {
                return {
                    ok: true,
                    data: {
                        items: [
                            {
                                base_info: { id: "7420006432714688528", name: "经过", duration_ms: 215493 },
                                related_info: { artist_links: [{ name: "张杰" }] },
                                display_info: { cover_url: {} },
                            },
                        ],
                        hasMore: true,
                    },
                } as IRemoteBridgeResultLike<T>;
            }
            return { ok: false, error: { code: "unsupported", message: "unsupported" } } as IRemoteBridgeResultLike<T>;
        },
    };
}

test("[explore][qishui] 分类参数：preference 原样透传给 feed，first 用显式值", async () => {
    const bridge = createFakeBridge();
    const adapter = createQishuiAdapter({ remoteBridge: () => bridge });

    const songs = await adapter.getExploreFeed?.(20, { preference: "fresh", first: true });
    assert.equal(songs?.length, 1);
    assert.equal(bridge.calls[0]?.operation, "feed");
    assert.deepEqual(bridge.calls[0]?.params, {
        queue: "explore",
        first: true,
        limit: 20,
        preference: "fresh",
    });

    await adapter.getExploreFeed?.(20, { preference: "familiar", first: false });
    assert.equal(bridge.calls[1]?.params.preference, "familiar");
    assert.equal(bridge.calls[1]?.params.first, false);
});

test("[explore][qishui] 非法 preference 被忽略（不把脏值发给上游）", async () => {
    const bridge = createFakeBridge();
    const adapter = createQishuiAdapter({ remoteBridge: () => bridge });

    await adapter.getExploreFeed?.(20, { preference: "FRESH!", first: true });
    assert.equal(bridge.calls[0]?.params.preference, undefined, "大写 / 带符号的值不合法");
    assert.equal(bridge.calls[0]?.params.queue, "explore");

    await adapter.getExploreFeed?.(20, { preference: "x".repeat(40), first: true });
    assert.equal(bridge.calls[1]?.params.preference, undefined, "超长值不合法");

    await adapter.getExploreFeed?.(20, { preference: "  fresh  ", first: true });
    assert.equal(bridge.calls[2]?.params.preference, "fresh", "首尾空白被裁掉");
});

test("[explore][qishui] 显式 first 不污染共享流头（F 的『换一批』语义不变）", async () => {
    const bridge = createFakeBridge();
    const adapter = createQishuiAdapter({ remoteBridge: () => bridge });

    // 页面层分类切换：显式 first:false
    await adapter.getExploreFeed?.(20, { preference: "fresh", first: false });
    assert.equal(bridge.calls[0]?.params.first, false);

    // 之后 F 的探索流仍应拿到 first:true（进程内第一次读），证明没被页面层改写
    await adapter.getExploreFeed?.(20);
    assert.equal(bridge.calls[1]?.params.first, true, "页面层不该消费 / 改写共享流头");
    assert.equal(bridge.calls[1]?.params.preference, undefined, "不传偏好就是默认探索流");

    // 第二次 F 读才是 first:false（旧语义不变）
    await adapter.getExploreFeed?.(20);
    assert.equal(bridge.calls[2]?.params.first, false);
});
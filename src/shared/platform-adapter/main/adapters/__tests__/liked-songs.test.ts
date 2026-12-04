/**
 * @file 五平台「我喜欢」读取 + 三平台写实现（1.2.0 T03）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/liked-songs.test.ts`
 *
 * ## 每条用例守的是哪一类事故
 *
 * 1. **未登录必须 `needLogin:true` 而不是空列表** —— 空列表会被清理链路读成
 *    「平台侧这些歌都取消了」，一次误判就是把用户整段收藏删光；
 * 2. **汽水找不到「我喜欢」歌单必须 `available:false`** —— 同上，且汽水那张歌单
 *    的 id 每个账号都不同，取不到是**正常会发生的**；
 * 3. **酷狗删除必须用「我喜欢」歌单内的 `fileid`** —— 拿别的歌单的 `fileid`
 *    会删掉那个位置上的**另一首歌**（Folia 事故复盘）；
 * 4. **两首歌同时在时只删目标那首** —— 这是 3 的加强版，直接断言传出去的 id；
 * 5. **波点分页参数正确** —— `offset` 必须按 `limit` 边界推进，错一位就漏歌；
 * 6. **tx 端口未注入时 `available:false`**（不是崩溃）—— 端口在 `qq-api` 子进程
 *    未就绪时本来就会是 null。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteBridgeLike, IRemoteBridgeResultLike } from "../../remote-bridge";
import { createBodianAdapter } from "../bodian";
import { createKgAdapter } from "../kg";
import { createQishuiAdapter } from "../qishui";
import { createTxAdapter } from "../tx";
import { createWyAdapter } from "../wy";

/** 记录型假桥 */
interface IRecordingBridge extends IRemoteBridgeLike {
    /** 按顺序记录的操作 + 参数 */
    readonly calls: Array<{ operation: string; params: Record<string, unknown> }>;
    /** 只取操作名序列 */
    readonly operations: string[];
}

/**
 * 造一个假桥：按 operation 给固定响应，未登记的操作一律 `unsupported`。
 *
 * @param handlers 操作 → 响应工厂
 * @returns 记录型假桥
 */
function createFakeBridge(
    handlers: Record<string, (params: Record<string, unknown>) => IRemoteBridgeResultLike<unknown>>,
): IRecordingBridge {
    const calls: Array<{ operation: string; params: Record<string, unknown> }> = [];
    return {
        calls,
        get operations() {
            return calls.map((call) => call.operation);
        },
        async request<T = unknown>(
            operation: string,
            params: Record<string, unknown> = {},
        ): Promise<IRemoteBridgeResultLike<T>> {
            calls.push({ operation, params });
            const handler = handlers[operation];
            if (!handler) {
                return { ok: false, error: { code: "unsupported", message: "unsupported" } };
            }
            return handler(params) as IRemoteBridgeResultLike<T>;
        },
    };
}

/** 未登录响应 */
const NEED_LOGIN: IRemoteBridgeResultLike<unknown> = {
    ok: false,
    error: { code: "auth-required", message: "Sign in first" },
};

/** 构造一个返回固定桥的解析器 */
function resolverOf(bridge: IRemoteBridgeLike | null) {
    return () => bridge;
}

/* ------------------------------------------------------------------ */
/* 1. 未登录：needLogin，且不发数据请求                                  */
/* ------------------------------------------------------------------ */

test("[liked][qishui] 未登录 → needLogin:true，且不发 playlist_tracks", async () => {
    const bridge = createFakeBridge({ user_playlists: () => NEED_LOGIN });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getLikedSongs?.({ limit: 10 });
    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, true);
    assert.deepEqual(page?.songs, []);
    assert.deepEqual(bridge.operations, ["user_playlists"], "只允许发一次会话探测");
});

test("[liked][bodian] 未登录 → needLogin:true", async () => {
    const bridge = createFakeBridge({ liked_songs: () => NEED_LOGIN });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getLikedSongs?.({ limit: 10 });
    assert.equal(page?.needLogin, true);
    assert.deepEqual(page?.songs, []);
    assert.deepEqual(bridge.operations, ["liked_songs"]);
});

test("[liked][kg] 未登录 → needLogin:true，且不发 playlist_track_all", async () => {
    const bridge = createFakeBridge({ user_playlist: () => NEED_LOGIN });
    const adapter = createKgAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getLikedSongs?.({ limit: 10 });
    assert.equal(page?.needLogin, true);
    assert.equal(
        bridge.operations.includes("playlist_track_all"),
        false,
        "未登录时不允许去读曲目",
    );
});

test("[liked][wy] 未登录 → needLogin:true，且不发 user/playlist", async () => {
    const urls: string[] = [];
    const adapter = createWyAdapter({
        request: async (options) => {
            urls.push(options.url);
            // 账号接口未登录时回 code:301（实测）
            return {
                data: { code: 301 },
                status: 200,
                url: options.url,
                rawText: "",
                verdict: "ok",
            };
        },
    });
    const page = await adapter.getLikedSongs?.({ limit: 10 });
    assert.equal(page?.needLogin, true);
    assert.deepEqual(page?.songs, []);
    assert.equal(
        urls.some((url) => url.includes("user/playlist")),
        false,
        "拿不到 uid 就不该去列歌单",
    );
});

test("[liked][tx] 未登录 → needLogin:true", async () => {
    const adapter = createTxAdapter({
        txLikedReader: async () => ({ items: [], hasMore: false, needLogin: true }),
    });
    const page = await adapter.getLikedSongs?.({ limit: 10 });
    assert.equal(page?.needLogin, true);
    assert.deepEqual(page?.songs, []);
});

test("[liked][tx] 成功路径：reader 返回数据 → 归一成 tx 歌曲（证明拉取链路本身可用）", async () => {
    // 这条守在「QQ 的歌曲没有同步过去」的**代码侧**：只要 qq-api 数据面给出条目，
    // tx.getLikedSongs 就必须把它们归一成 {platform:'tx'} 的歌曲，而不是空数组。
    // 真机上如果仍然空，就只剩「qq-api 会话未登录 / 数据面未就绪」这一种可能（需登录态验证）。
    const adapter = createTxAdapter({
        txLikedReader: async (page, limit) => ({
            items: [
                { id: "0039MnYb0qxYhV", name: "晴天", singer: "周杰伦", duration: 269, album: "叶惠美" },
                { id: "000rvzuy0pcw4a", name: "稻香", singer: "周杰伦", duration: 223 },
            ].slice(0, limit),
            hasMore: false,
            nextOffset: 2,
        }),
    });
    const result = await adapter.getLikedSongs?.({ limit: 10 });
    assert.equal(result?.available, true);
    assert.equal(result?.needLogin, false);
    assert.equal(result?.songs.length, 2);
    assert.equal(result?.songs[0].platform, "tx");
    assert.equal(result?.songs[0].id, "0039MnYb0qxYhV");
    assert.equal(result?.songs[0].title, "晴天");
    assert.equal(result?.songs[0].artist, "周杰伦");
});

/* ------------------------------------------------------------------ */
/* 2. 汽水：找不到「我喜欢」歌单 = available:false（不是空列表）         */
/* ------------------------------------------------------------------ */

test("[liked][qishui] 找不到「我喜欢」歌单 → available:false（绝不能回空列表）", async () => {
    const bridge = createFakeBridge({
        // 登录了，但列表里没有 type===1 的那张
        user_playlists: () => ({
            ok: true,
            data: { items: [{ base_info: { id: "100", type: 2 } }], hasMore: false },
        }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getLikedSongs?.({ limit: 10 });
    assert.equal(page?.available, false, "歌单不可用必须是 available:false");
    assert.equal(page?.needLogin, false);
    assert.deepEqual(page?.songs, []);
    assert.equal(
        bridge.operations.includes("playlist_tracks"),
        false,
        "找不到歌单就不要去读曲目",
    );
});

/* ------------------------------------------------------------------ */
/* 3 + 4. 酷狗：删除用的是「我喜欢」歌单内的 fileid                      */
/* ------------------------------------------------------------------ */

/**
 * 造一个「我喜欢」歌单 + 两首曲目的假桥。
 *
 * @param rows 「我喜欢」歌单里的行（`hash` + `fileid`）
 */
function createKgLikedBridge(rows: Array<{ hash: string; fileid: number; filename: string }>) {
    return createFakeBridge({
        user_playlist: () => ({
            ok: true,
            data: {
                info: [
                    { listid: 900, name: "别的歌单", global_collection_id: "collection_1_1_0_0" },
                    {
                        listid: 12345,
                        name: "我喜欢",
                        global_collection_id: "collection_3_42_2_0",
                    },
                ],
            },
        }),
        playlist_track_all: () => ({
            ok: true,
            data: { info: rows, total: rows.length },
        }),
        playlist_tracks_del: () => ({ ok: true, data: { status: 1 } }),
        playlist_tracks_add: () => ({ ok: true, data: { status: 1 } }),
    });
}

test("[liked][kg] 取消收藏用「我喜欢」歌单内的 fileid，不是歌曲自身 id", async () => {
    const bridge = createKgLikedBridge([
        { hash: "A".repeat(32), fileid: 777, filename: "歌手A - 歌A" },
    ]);
    const adapter = createKgAdapter({ remoteBridge: resolverOf(bridge) });
    const result = await adapter.setSongLiked?.({ platform: "kg", id: "A".repeat(32) }, false);
    assert.equal(result?.ok, true);

    const delCall = bridge.calls.find((call) => call.operation === "playlist_tracks_del");
    assert.ok(delCall, "必须调用 playlist_tracks_del");
    assert.equal(delCall?.params.fileids, "777", "fileids 必须是歌单行 id");
    assert.equal(
        String(delCall?.params.fileids).toUpperCase().includes("A".repeat(32)),
        false,
        "绝不能把歌曲 hash 当 fileid 传出去",
    );
    assert.equal(delCall?.params.listid, "12345", "listid 必须是「我喜欢」歌单");
});

test("[liked][kg] 两首歌同时存在时只删目标那首（不碰同 id 位置的另一首）", async () => {
    const bridge = createKgLikedBridge([
        { hash: "B".repeat(32), fileid: 1001, filename: "歌手B - 歌B" },
        { hash: "C".repeat(32), fileid: 1002, filename: "歌手C - 歌C" },
    ]);
    const adapter = createKgAdapter({ remoteBridge: resolverOf(bridge) });
    const result = await adapter.setSongLiked?.({ platform: "kg", id: "C".repeat(32) }, false);
    assert.equal(result?.ok, true);

    const delCall = bridge.calls.find((call) => call.operation === "playlist_tracks_del");
    assert.equal(
        delCall?.params.fileids,
        "1002",
        "只允许删目标那一行的 fileid（1002），不能删 1001",
    );
});

test("[liked][kg] 加收藏传的是 name|HASH|albumId|mixSongId 四段", async () => {
    const bridge = createKgLikedBridge([]);
    const adapter = createKgAdapter({ remoteBridge: resolverOf(bridge) });
    const hash = "D".repeat(32);
    const result = await adapter.setSongLiked?.(
        { platform: "kg", id: hash, meta: { title: "晴天", albumId: "123", mixSongId: "456" } },
        true,
    );
    assert.equal(result?.ok, true);
    const addCall = bridge.calls.find((call) => call.operation === "playlist_tracks_add");
    assert.equal(addCall?.params.data, `晴天|${hash}|123|456`);
    assert.equal(addCall?.params.listid, "12345");
});

/* ------------------------------------------------------------------ */
/* 5. 波点分页                                                          */
/* ------------------------------------------------------------------ */

test("[liked][bodian] 分页 limit/offset 按页边界推进", async () => {
    const offsets: number[] = [];
    const bridge = createFakeBridge({
        liked_songs: (params) => {
            const offset = Number(params.offset ?? 0);
            const limit = Number(params.limit ?? 0);
            offsets.push(offset);
            // 第一页给满（hasMore），第二页给 1 条收尾
            if (offset === 0) {
                return {
                    ok: true,
                    data: {
                        list: Array.from({ length: limit }, (_, index) => ({
                            id: String(1000 + index),
                            songName: `歌${index}`,
                            artist: "歌手",
                            duration: 200,
                        })),
                        bodianPagination: { nextOffset: limit, hasMore: true },
                    },
                };
            }
            return {
                ok: true,
                data: {
                    list: [{ id: "2000", songName: "最后一首", artist: "歌手", duration: 200 }],
                    bodianPagination: { nextOffset: offset + 1, hasMore: false },
                },
            };
        },
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getLikedSongs?.({ limit: 500 });
    assert.equal(page?.available, true);
    assert.equal(page?.whole, true);
    assert.deepEqual(offsets, [0, 100], "第二页的 offset 必须等于第一页的 limit 边界");
    assert.equal(page?.songs.length, 101);
    assert.equal(page?.songs[0].platform, "bodian");
});

/* ------------------------------------------------------------------ */
/* 6. tx 端口未注入                                                     */
/* ------------------------------------------------------------------ */

test("[liked][tx] 未注入 ITxLikedReader 且无登录态 → needLogin（不崩、不懒加载 qq-api）", async () => {
    // 显式传 null = 「qq-api 数据面未就绪 / 明确禁用」。
    // 适配器用 `"txLikedReader" in deps` 区分它和「压根没传」，所以这里**不会**回落
    // 惰性 `require("@main/qq-api/data")`（此前用 `??` 会把子进程管理器拖进来，单测 773ms）。
    //
    // 1.2.0 起专用接口读取失败 / 未就绪会走「订阅歌单回落」；测试**没有注入 cookieProvider**，
    // 所以回落拿不到登录态 → 如实回 `needLogin:true`（三态分离：不是「不支持」）。
    const startedAt = Date.now();
    const adapter = createTxAdapter({ txLikedReader: null });
    const page = await adapter.getLikedSongs?.({ limit: 10 });
    const elapsed = Date.now() - startedAt;
    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, true, "无登录态必须回 needLogin，而不是 available:false");
    assert.equal(page?.error, undefined, "未登录不是失败，不该带 error");
    assert.deepEqual(page?.songs, []);
    // 零懒加载的结构性证据：整次调用远低于「加载 qq-api 数据面」所需的时间（旧实现约 773ms）
    assert.ok(elapsed < 100, `显式 null 必须零懒加载（实测 ${elapsed}ms，应 <100ms）`);
});

/* ------------------------------------------------------------------ */
/* 附加：写实现的平台不匹配 / 脏 id 一律不发请求                         */
/* ------------------------------------------------------------------ */

test("[liked] 脏 id / 平台不匹配时不该发任何桥调用", async () => {
    const bridge = createFakeBridge({});
    const kg = createKgAdapter({ remoteBridge: resolverOf(bridge) });
    assert.equal((await kg.setSongLiked?.({ platform: "kg", id: "not-a-hash" }, true))?.ok, false);
    assert.equal((await kg.setSongLiked?.({ platform: "qishui", id: "1" }, true))?.ok, false);

    const qishui = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    assert.equal(
        (await qishui.setSongLiked?.({ platform: "qishui", id: "abc" }, true))?.ok,
        false,
    );

    const bodian = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    assert.equal(
        (await bodian.setSongLiked?.({ platform: "bodian", id: "0" }, true))?.ok,
        false,
    );
    assert.deepEqual(bridge.calls, [], "脏参数必须在发请求之前被挡掉");
});

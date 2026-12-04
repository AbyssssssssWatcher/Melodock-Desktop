/**
 * @file 汽水 / 波点的账号分类（`getAccountFeed`）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/account-feed-qishui-bodian.test.ts`
 *
 * ## 产品口径（用户 2026-11 拍板，本文件逐条守）
 *
 * 1. 只接**真实数据**的两类：`liked`（我喜欢，`itemType:"song"`）与 `playlists`
 *    （我的歌单，`itemType:"sheet"`）；
 * 2. `daily` / `featured` / `radio` 两家都**没有**接口 → `available:false`，
 *    而且**一个请求都不能发**（绝不拿「我喜欢」去顶日推）；
 * 3. 未登录 → `needLogin:true`，且只有那次会话探测（桥在发网络前就返回
 *    `auth-required`，所以断言「操作序列」就等于证明「没有多余请求」）；
 * 4. 桥不可用 / 请求失败 → `available:false`，**永不抛异常**；
 * 5. 波点自建歌单的曲目要换 `source=5` 才读得到（见 `getSheetDetail` 的兜底）。
 *
 * 每条用例都断言 **`bridge.calls` 的操作序列**，而不是只看返回值 —— 只看返回值
 * 无法发现「多打了几次平台请求」（风控正是被这个打死的）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteBridgeLike, IRemoteBridgeResultLike } from "../../remote-bridge";
import { performGetAccountAlbums } from "../../ipc";
import { createBodianAdapter } from "../bodian";
import { createQishuiAdapter } from "../qishui";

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

/** 未登录响应（桥在真正出网之前就返回它） */
const NEED_LOGIN: IRemoteBridgeResultLike<unknown> = {
    ok: false,
    error: { code: "auth-required", message: "Sign in first" },
};

/** 构造一个返回固定桥的解析器 */
function resolverOf(bridge: IRemoteBridgeLike | null) {
    return () => bridge;
}

/** 车机协议的一条曲目（`mapCarTrack` 的形状） */
function carTrack(id: string, name: string) {
    return {
        base_info: { id, name, duration_ms: 215493 },
        related_info: {
            album_link: { id: "9001", name: "原神" },
            artist_links: [{ name: "张杰" }, { name: "HOYO-MiX" }],
        },
        display_info: { cover_url: {} },
    };
}

/* ------------------------------------------------------------------ */
/* 1. 汽水 liked：真映射（歌曲流）                                       */
/* ------------------------------------------------------------------ */

test("[feed][qishui] liked：真映射成 itemType:'song'（毫秒→秒），且只打必要请求", async () => {
    const bridge = createFakeBridge({
        // 找「我喜欢」那张（base_info.type === 1）
        user_playlists: () => ({
            ok: true,
            data: {
                items: [
                    { base_info: { id: "7001", type: 2, owner_id: "9" } },
                    { base_info: { id: "7002", type: 1, owner_id: "9" } },
                ],
                hasMore: false,
            },
        }),
        playlist_tracks: () => ({
            ok: true,
            data: {
                items: [carTrack("7420006432714688528", "经过"), carTrack("7420006432714688529", "第二首")],
                hasMore: false,
            },
        }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("liked", 10);
    assert.ok(page);
    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, false);
    assert.equal(page?.itemType, "song");
    assert.equal(page?.items.length, 2);
    const first = page?.items[0] as { platform?: string; id?: string; title?: string; duration?: number };
    assert.equal(first.platform, "qishui");
    assert.equal(first.id, "7420006432714688528");
    assert.equal(first.title, "经过");
    assert.equal(first.duration, 215, "车机 duration 是毫秒，映射后必须是秒");
    assert.deepEqual(bridge.operations, ["user_playlists", "playlist_tracks"]);
});

/* ------------------------------------------------------------------ */
/* 2. 汽水 playlists：真映射（歌单摘要）                                 */
/* ------------------------------------------------------------------ */

test("[feed][qishui] playlists：base_info/display_info/resource_cnt 真映射（含「我喜欢」那张）", async () => {
    const bridge = createFakeBridge({
        user_playlists: () => ({
            ok: true,
            data: {
                items: [
                    {
                        base_info: { id: "7420000000000000001", title: "我的歌单", type: 2, owner_id: "9" },
                        display_info: {
                            url_cover: {
                                uri: "abc",
                                urls: ["https://p3-luna.douyinpic.com/img/"],
                                template_prefix: "c5_375x375",
                            },
                        },
                        relation_info: { owner: { nickname: "小明" } },
                        resource_cnt: { track_cnt: 12 },
                    },
                    // 只给 name（没有 title）的形态：标题必须能回落
                    { base_info: { id: "7420000000000000002", name: "我喜欢", type: 1 } },
                    // 脏数据：没有 id，不能占列表位
                    { base_info: { type: 2 } },
                ],
                hasMore: true,
            },
        }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("playlists", 10);
    assert.ok(page);
    assert.equal(page?.available, true);
    assert.equal(page?.itemType, "sheet");
    assert.equal(page?.hasMore, true);
    assert.equal(page?.items.length, 2, "无 id 的脏数据必须被丢掉");
    const first = page?.items[0] as { title?: string; artwork?: string; creator?: string; songCount?: number };
    assert.equal(first.title, "我的歌单");
    assert.equal(
        first.artwork,
        "https://p3-luna.douyinpic.com/img/abc~c5_375x375-image.image",
        "封面是半截地址，必须拼 uri + 模板后缀",
    );
    assert.equal(first.creator, "小明");
    assert.equal(first.songCount, 12);
    const second = page?.items[1] as { title?: string };
    assert.equal(second.title, "我喜欢", "没有 title 时必须回落 base_info.name");
    assert.deepEqual(bridge.operations, ["user_playlists"]);
});

/* ------------------------------------------------------------------ */
/* 3. 推荐 / 电台：1.2.0 按上游映射真实现                                */
/* ------------------------------------------------------------------ */

test("[feed][qishui] daily 仍 available:false，且一个请求都不发（平台没有日推）", async () => {
    const bridge = createFakeBridge({});
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("daily", 10);
    assert.equal(page?.available, false);
    assert.equal(page?.needLogin, false);
    assert.deepEqual(page?.items, []);
    assert.deepEqual(bridge.calls, [], "daily 不许发任何请求（不许拿别的数据顶替）");
});

test("[feed][qishui] featured：feed_modes 场景卡真映射成 itemType:'sheet'", async () => {
    const bridge = createFakeBridge({
        feed_modes: () => ({
            ok: true,
            data: [
                {
                    id: "1001",
                    name: "通勤路上",
                    group: "场景",
                    coverUrl: { urls: ["https://p3-luna.douyinpic.com/img/"], uri: "s1", template_prefix: "c5_375x375" },
                },
                { id: "1002", name: "睡前放松", group: "场景" },
                // 脏数据：没有 id / 没有名字都不能占卡片位
                { id: "", name: "无 id" },
                { id: "1003", name: "" },
            ],
        }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("featured", 10);
    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, false);
    assert.equal(page?.itemType, "sheet");
    assert.equal(page?.items.length, 2);
    const first = page?.items[0] as { platform?: string; id?: string; title?: string; description?: string; artwork?: string };
    assert.equal(first.platform, "qishui");
    assert.equal(first.id, "scene-1001", "场景 id 必须带 scene- 前缀（与真实歌单 id 区分）");
    assert.equal(first.title, "通勤路上");
    assert.equal(first.description, "场景");
    assert.equal(first.artwork, "https://p3-luna.douyinpic.com/img/s1~c5_375x375-image.image");
    assert.deepEqual(bridge.operations, ["feed_modes"]);
});

test("[feed][qishui] featured 空目录 → available:true + 空（不是能力不可用）", async () => {
    const bridge = createFakeBridge({ feed_modes: () => ({ ok: true, data: [] }) });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("featured", 10);
    assert.equal(page?.available, true, "空场景目录是合法的空结果");
    assert.equal(page?.itemType, "sheet");
    assert.deepEqual(page?.items, []);
});

test("[feed][qishui] radio：feed(queue:'fm') 真映射成歌曲", async () => {
    const bridge = createFakeBridge({
        feed: (params) => ({
            ok: true,
            data: {
                items: [
                    { ...carTrack("7420006432714688528", "经过"), type: "track" },
                    { ...carTrack("7420006432714688529", "第二首") },
                ],
                hasMore: true,
            },
        }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("radio", 10);
    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, false);
    assert.equal(page?.itemType, "song");
    assert.equal(page?.items.length, 2);
    assert.equal((page?.items[0] as { title?: string }).title, "经过");
    assert.equal(page?.hasMore, true);
    assert.deepEqual(bridge.operations, ["feed"]);
    assert.equal(bridge.calls[0]?.params.queue, "fm", "电台必须是 queue:'fm'");
});

test("[feed][bodian] daily 仍 available:false，且一个请求都不发", async () => {
    const bridge = createFakeBridge({});
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("daily", 10);
    assert.equal(page?.available, false);
    assert.deepEqual(page?.items, []);
    assert.deepEqual(bridge.calls, []);
});

test("[feed][bodian] featured：recommendations + home_module/ai_playlist_detail 真映射", async () => {
    const bridge = createFakeBridge({
        recommendations: () => ({
            ok: true,
            data: {
                lists: [
                    { playLists: [{ id: "8001", name: "推荐歌单 A" }] },
                    { playLists: [{ id: "8002", name: "推荐歌单 B" }, { id: "8001", name: "重复" }] },
                ],
            },
        }),
        home_module: () => ({
            ok: true,
            data: {
                songList: [
                    { id: 0, title: "专属一" },
                    { id: 1, title: "专属二" },
                ],
            },
        }),
        ai_playlist_detail: (params) => ({
            ok: true,
            data: {
                title: `专属歌单 ${params.index}`,
                subTitle: "为你量身打造",
                musicList: [{ id: "5001", songName: "歌", albumPic: "https://kwcdn.example.com/a.jpg" }],
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("featured", 10);
    assert.equal(page?.available, true);
    assert.equal(page?.itemType, "sheet");
    // discover 在前（上游口径），regular 在后；按 id 去重
    assert.deepEqual(
        page?.items.map((item) => (item as { id?: string }).id),
        ["discover-0", "discover-1", "8001", "8002"],
    );
    const discover = page?.items[0] as { title?: string; description?: string; artwork?: string; songCount?: number };
    assert.equal(discover.title, "专属歌单 0");
    assert.equal(discover.description, "为你量身打造");
    assert.equal(discover.artwork, "https://kwcdn.example.com/a.jpg");
    assert.equal(discover.songCount, 1);
    // 详情请求必须带 home_module 给的 index
    const detailCalls = bridge.calls.filter((call) => call.operation === "ai_playlist_detail");
    assert.deepEqual(detailCalls.map((call) => call.params.index), [0, 1]);
});

test("[feed][bodian] featured 两个来源都失败才 available:false；一个成功 = 可用", async () => {
    const bothFail = createFakeBridge({
        recommendations: () => ({ ok: false, error: { code: "network", message: "boom" } }),
        home_module: () => ({ ok: false, error: { code: "unavailable", message: "boom" } }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bothFail) });
    assert.equal((await adapter.getAccountFeed?.("featured", 10))?.available, false);

    const onlyRegular = createFakeBridge({
        recommendations: () => ({ ok: true, data: { lists: [{ playLists: [{ id: "8009", name: "只剩推荐" }] }] } }),
        home_module: () => ({ ok: false, error: { code: "unavailable", message: "boom" } }),
    });
    const adapter2 = createBodianAdapter({ remoteBridge: resolverOf(onlyRegular) });
    const page = await adapter2.getAccountFeed?.("featured", 10);
    assert.equal(page?.available, true);
    assert.deepEqual(page?.items.map((item) => (item as { id?: string }).id), ["8009"]);
});

test("[feed][bodian] radio：personal_fm 真映射成歌曲", async () => {
    const bridge = createFakeBridge({
        personal_fm: () => ({
            ok: true,
            data: {
                musicList: [
                    { id: "1001", songName: "歌A", artist: "歌手A", duration: 200 },
                    { id: "1002", name: "歌B", artist: "歌手B", duration: 180 },
                ],
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("radio", 10);
    assert.equal(page?.available, true);
    assert.equal(page?.itemType, "song");
    assert.equal(page?.items.length, 2);
    assert.equal((page?.items[0] as { title?: string }).title, "歌A");
    assert.deepEqual(bridge.operations, ["personal_fm"]);
});

test("[feed] 空列表 ≠ 能力不可用：登录成功但没有数据 → available:true + 空", async () => {
    /**
     * 汽水 `liked` 的「空」由 `getLikedSongs` 表达为 `available:false`
     * （找不到「我喜欢」歌单时不敢断言「一首都没收藏」，见 liked-songs.test.ts 的
     * 删除安全契约），所以这里只能覆盖 playlists / featured 两类真空列表。
     */
    const qishui = createQishuiAdapter({
        remoteBridge: resolverOf(
            createFakeBridge({
                user_playlists: () => ({ ok: true, data: { items: [], hasMore: false } }),
            }),
        ),
    });
    const qishuiPlaylists = await qishui.getAccountFeed?.("playlists", 10);
    assert.equal(qishuiPlaylists?.available, true, "playlists 空列表不能回 available:false");
    assert.deepEqual(qishuiPlaylists?.items, []);

    // 波点：liked 空 / playlists 空都能明确回答「就是没有」
    const bodian = createBodianAdapter({
        remoteBridge: resolverOf(
            createFakeBridge({
                liked_songs: () => ({ ok: true, data: { list: [], bodianPagination: { hasMore: false } } }),
                user_playlists: () => ({ ok: true, data: { collected: { playLists: [] } } }),
            }),
        ),
    });
    const bodianLiked = await bodian.getAccountFeed?.("liked", 10);
    assert.equal(bodianLiked?.available, true, "liked 空列表不能回 available:false");
    assert.deepEqual(bodianLiked?.items, []);
    const bodianPlaylists = await bodian.getAccountFeed?.("playlists", 10);
    assert.equal(bodianPlaylists?.available, true, "playlists 空列表不能回 available:false");
    assert.deepEqual(bodianPlaylists?.items, []);
});

test("[feed] 桥不可用：featured / radio 也回 available:false（不是抛异常）", async () => {
    const qishui = createQishuiAdapter({ remoteBridge: () => null });
    assert.equal((await qishui.getAccountFeed?.("featured", 10))?.available, false);
    assert.equal((await qishui.getAccountFeed?.("radio", 10))?.available, false);
    const bodian = createBodianAdapter({ remoteBridge: () => null });
    assert.equal((await bodian.getAccountFeed?.("featured", 10))?.available, false);
    assert.equal((await bodian.getAccountFeed?.("radio", 10))?.available, false);
});

/* ------------------------------------------------------------------ */
/* 4. 未登录：needLogin，且只有一次会话探测                              */
/* ------------------------------------------------------------------ */

test("[feed][qishui] 未登录：liked / playlists 都 needLogin，且各只发一次 user_playlists", async () => {
    const bridge = createFakeBridge({ user_playlists: () => NEED_LOGIN });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });

    const liked = await adapter.getAccountFeed?.("liked", 10);
    assert.equal(liked?.needLogin, true);
    assert.equal(liked?.itemType, "song");
    assert.deepEqual(bridge.operations, ["user_playlists"], "liked 只允许那一次会话探测");

    bridge.calls.length = 0;
    const playlists = await adapter.getAccountFeed?.("playlists", 10);
    assert.equal(playlists?.needLogin, true);
    assert.equal(playlists?.itemType, "sheet");
    assert.deepEqual(bridge.operations, ["user_playlists"]);
});

test("[feed][bodian] 未登录：liked / playlists 都 needLogin，且各只发一次对应操作", async () => {
    const bridge = createFakeBridge({
        liked_songs: () => NEED_LOGIN,
        user_playlists: () => NEED_LOGIN,
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });

    const liked = await adapter.getAccountFeed?.("liked", 10);
    assert.equal(liked?.needLogin, true);
    assert.deepEqual(bridge.operations, ["liked_songs"]);

    bridge.calls.length = 0;
    const playlists = await adapter.getAccountFeed?.("playlists", 10);
    assert.equal(playlists?.needLogin, true);
    assert.deepEqual(bridge.operations, ["user_playlists"]);
});

/* ------------------------------------------------------------------ */
/* 5. 桥不可用 / 请求失败：available:false，不抛                          */
/* ------------------------------------------------------------------ */

test("[feed][qishui] 桥不可用 → available:false（不抛异常）", async () => {
    const adapter = createQishuiAdapter({ remoteBridge: () => null });
    const liked = await adapter.getAccountFeed?.("liked", 10);
    const playlists = await adapter.getAccountFeed?.("playlists", 10);
    assert.equal(liked?.available, false);
    assert.equal(playlists?.available, false);
});

test("[feed][bodian] 桥不可用 / 上游失败 → available:false（不抛异常）", async () => {
    const offline = createBodianAdapter({ remoteBridge: () => null });
    assert.equal((await offline.getAccountFeed?.("liked", 10))?.available, false);
    assert.equal((await offline.getAccountFeed?.("playlists", 10))?.available, false);

    const failing = createFakeBridge({
        liked_songs: () => ({ ok: false, error: { code: "network", message: "boom" } }),
        user_playlists: () => ({ ok: false, error: { code: "unavailable", message: "boom" } }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(failing) });
    assert.equal((await adapter.getAccountFeed?.("liked", 10))?.available, false);
    assert.equal((await adapter.getAccountFeed?.("playlists", 10))?.available, false);
});

/* ------------------------------------------------------------------ */
/* 6. 波点 liked / playlists：真映射                                      */
/* ------------------------------------------------------------------ */

test("[feed][bodian] liked：liked_songs 真映射成 itemType:'song'", async () => {
    const bridge = createFakeBridge({
        liked_songs: () => ({
            ok: true,
            data: {
                list: [
                    { id: "1001", songName: "歌A", artist: "歌手A", duration: 200 },
                    { id: "1002", name: "歌B", artist: "歌手B", duration: 180 },
                ],
                bodianPagination: { hasMore: false },
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("liked", 10);
    assert.equal(page?.available, true);
    assert.equal(page?.itemType, "song");
    assert.equal(page?.items.length, 2);
    const first = page?.items[0] as { platform?: string; title?: string; duration?: number };
    assert.equal(first.platform, "bodian");
    assert.equal(first.title, "歌A", "songName 优先");
    assert.equal(first.duration, 200, "波点 duration 本身就是秒");
    const second = page?.items[1] as { title?: string };
    assert.equal(second.title, "歌B", "没有 songName 时回落 name");
    assert.deepEqual(bridge.operations, ["liked_songs"]);
});

test("[feed][bodian] playlists：liked + owned + collected 真映射，专辑条目被剔除", async () => {
    const bridge = createFakeBridge({
        user_playlists: () => ({
            ok: true,
            data: {
                liked: {
                    id: "8001",
                    name: "我喜欢",
                    musicCount: 30,
                    pic: "http://kwcdn.example.com/a.jpg",
                },
                owned: {
                    playLists: [
                        { id: "8002", name: "自建歌单" },
                        // sourceType 6 = 专辑，混进歌单列表就是坏链
                        { id: "9009", name: "某张专辑", sourceType: 6 },
                    ],
                },
                collected: {
                    playLists: [{ id: "8003", name: "收藏歌单", sourceType: 4 }],
                    bodianPagination: { nextOffset: 1, hasMore: true },
                },
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("playlists", 10);
    assert.equal(page?.available, true);
    assert.equal(page?.itemType, "sheet");
    assert.equal(page?.hasMore, true, "只有 collected 认分页");
    assert.deepEqual(
        page?.items.map((item) => (item as { id?: string }).id),
        ["8001", "8002", "8003"],
        "liked → owned → collected，专辑（sourceType 6）必须被丢掉",
    );
    const liked = page?.items[0] as { title?: string; artwork?: string; songCount?: number };
    assert.equal(liked.title, "我喜欢");
    assert.equal(liked.artwork, "https://kwcdn.example.com/a.jpg", "http → https（不改域名）");
    assert.equal(liked.songCount, 30);
    assert.deepEqual(bridge.operations, ["user_playlists"]);
});

/* ------------------------------------------------------------------ */
/* 7. 波点自建歌单的 source=5 兜底                                       */
/* ------------------------------------------------------------------ */

test("[feed][bodian] getSheetDetail：默认 source 读不到曲目时用 source=5 补一次", async () => {
    const bridge = createFakeBridge({
        playlist_detail: () => ({ ok: true, data: { name: "我的歌单", musicCount: 1 } }),
        playlist_tracks: (params) =>
            Number(params.source) === 5
                ? {
                      ok: true,
                      data: {
                          list: [{ id: "6001", songName: "自建歌单里的歌", artist: "歌手", duration: 200 }],
                          bodianPagination: { hasMore: false },
                      },
                  }
                : { ok: true, data: { list: [], bodianPagination: { hasMore: false } } },
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const sheet = await adapter.getSheetDetail("8002");
    assert.equal(sheet.songCount, 1, "自建歌单的曲目必须靠 source=5 拿到");
    const trackCalls = bridge.calls.filter((call) => call.operation === "playlist_tracks");
    assert.equal(trackCalls.length, 2);
    assert.equal(trackCalls[1]?.params.source, 5, "第二发必须是 source=5");
});

test("[feed][bodian] getSheetDetail：默认 source 有曲目时不再补发请求", async () => {
    const bridge = createFakeBridge({
        playlist_detail: () => ({ ok: true, data: { name: "收藏歌单", musicCount: 1 } }),
        playlist_tracks: () => ({
            ok: true,
            data: {
                list: [{ id: "6002", songName: "收藏歌单里的歌", artist: "歌手", duration: 200 }],
                bodianPagination: { hasMore: false },
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const sheet = await adapter.getSheetDetail("8003");
    assert.equal(sheet.songCount, 1);
    assert.equal(
        bridge.calls.filter((call) => call.operation === "playlist_tracks").length,
        1,
        "第一发就拿到歌，不许再打一次（省一次平台请求）",
    );
});

/* ------------------------------------------------------------------ */
/* 8. 专辑：汽水如实不支持；波点真映射（收藏 / 详情 / 歌手专辑）             */
/* ------------------------------------------------------------------ */

test("[album][qishui] 专辑能力如实不支持：适配器没有 getAccountAlbums / getAlbumDetail", () => {
    const adapter = createQishuiAdapter({ remoteBridge: () => null });
    // 上游 capabilities.albums = false，车机 SDK 没有专辑端点；不许造假
    assert.equal(adapter.getAccountAlbums, undefined, "汽水不许实现收藏专辑（会造假）");
    assert.equal(adapter.getAlbumDetail, undefined, "汽水不许实现专辑详情（没有端点）");
});

test("[album][bodian] getAccountAlbums：user_albums.albumList 真映射（albumId 优先）", async () => {
    const bridge = createFakeBridge({
        user_albums: (params) => ({
            ok: true,
            data: {
                albumList: [
                    {
                        albumId: "91001",
                        id: "111",
                        name: "星轨消逝之夜",
                        pic: "http://kwcdn.example.com/a.jpg",
                        artists: [{ name: "歌手甲" }, { name: "歌手乙" }],
                        musicCount: 12,
                        showtime: "2024-01-02",
                    },
                    // 缺 albumId 时回落 id
                    { id: "91002", name: "另一张", musicCnt: 8 },
                    // 缺 id / 缺名都要丢掉
                    { name: "没有 id" },
                    { id: "91003", name: "" },
                ],
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountAlbums?.(10);
    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, false);
    assert.equal(page?.items.length, 2);
    const first = page?.items[0] as { platform?: string; id?: string; title?: string; artwork?: string; artist?: string; publishDate?: string; songCount?: number };
    assert.equal(first.platform, "bodian");
    assert.equal(first.id, "91001", "albumId 优先（album_tracks 只认它）");
    assert.equal(first.title, "星轨消逝之夜");
    assert.equal(first.artwork, "https://kwcdn.example.com/a.jpg");
    assert.equal(first.artist, "歌手甲/歌手乙");
    assert.equal(first.publishDate, "2024-01-02");
    assert.equal(first.songCount, 12);
    const second = page?.items[1] as { id?: string; songCount?: number };
    assert.equal(second.id, "91002", "没有 albumId 时回落 id");
    assert.equal(second.songCount, 8);
    assert.equal(bridge.calls[0]?.params.limit, 10);
});

test("[album][bodian] getAccountAlbums：未登录 → needLogin；空收藏 → available:true + 空", async () => {
    const needLogin = createBodianAdapter({
        remoteBridge: resolverOf(createFakeBridge({ user_albums: () => NEED_LOGIN })),
    });
    const loginPage = await needLogin.getAccountAlbums?.(10);
    assert.equal(loginPage?.available, true);
    assert.equal(loginPage?.needLogin, true);

    const empty = createBodianAdapter({
        remoteBridge: resolverOf(createFakeBridge({ user_albums: () => ({ ok: true, data: {} }) })),
    });
    const emptyPage = await empty.getAccountAlbums?.(10);
    assert.equal(emptyPage?.available, true, "空收藏不是能力不可用");
    assert.deepEqual(emptyPage?.items, []);

    const offline = createBodianAdapter({ remoteBridge: () => null });
    assert.equal((await offline.getAccountAlbums?.(10))?.available, false);
});

test("[album][bodian] getAlbumDetail：album_detail + album_tracks 真映射", async () => {
    const bridge = createFakeBridge({
        album_detail: () => ({
            ok: true,
            data: {
                albumInfo: {
                    name: "飞行雪绒",
                    pic: "http://kwcdn.example.com/b.jpg",
                    artists: [{ name: "歌手丙" }],
                    showtime: "2023-05-06",
                    description: "简介",
                    musicCount: 2,
                },
            },
        }),
        album_tracks: () => ({
            ok: true,
            data: {
                resultList: [
                    { id: "7001", songName: "一", artist: "歌手丙", duration: 200, albumId: "91001" },
                    { id: "7002", songName: "二", artist: "歌手丙", duration: 210, albumId: "91001" },
                ],
                bodianPagination: { hasMore: false },
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const album = await adapter.getAlbumDetail?.("91001");
    assert.equal(album?.platform, "bodian");
    assert.equal(album?.title, "飞行雪绒");
    assert.equal(album?.artwork, "https://kwcdn.example.com/b.jpg");
    assert.equal(album?.artist, "歌手丙");
    assert.equal(album?.publishDate, "2023-05-06");
    assert.equal(album?.description, "简介");
    assert.deepEqual(album?.songs.map((song) => song.id), ["7001", "7002"]);
    assert.equal(album?.songs[0]?.platform, "bodian");
    assert.deepEqual(bridge.operations, ["album_detail", "album_tracks"]);
});

test("[album][bodian] getArtistAlbums：artist_albums.resultList 真映射（songs 为空）", async () => {
    const bridge = createFakeBridge({
        artist_albums: () => ({
            ok: true,
            data: {
                resultList: [
                    { albumId: "92001", name: "专辑一" },
                    { albumId: "92002", name: "专辑二" },
                    { albumId: "92001", name: "重复" },
                    { name: "没有 id" },
                ],
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const albums = (await adapter.getArtistAlbums?.("500", 10)) ?? [];
    assert.deepEqual(albums.map((album) => album.id), ["92001", "92002"]);
    assert.deepEqual(albums[0]?.songs, [], "歌手专辑不带曲目，点进去再拉详情");
    assert.equal(bridge.calls[0]?.params.id, "500");
});

/* ------------------------------------------------------------------ */
/* 9. 推荐卡的「点开」：scene- / discover- 直取（不是真实歌单 id）          */
/* ------------------------------------------------------------------ */

test("[sheet][qishui] scene-<id> 点开 → feed(queue:'fm', scene) 取歌", async () => {
    const bridge = createFakeBridge({
        feed: (params) => ({
            ok: true,
            data: { items: [carTrack("7420006432714688528", "场景第一首")], hasMore: true },
        }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const sheet = await adapter.getSheetDetail("scene-1001");
    assert.equal(sheet.platform, "qishui");
    assert.equal(sheet.id, "scene-1001", "虚拟 id 原样回（调用方不依赖 title）");
    assert.equal(sheet.songCount, 1);
    assert.equal(sheet.songs[0]?.title, "场景第一首");
    assert.equal(bridge.calls[0]?.operation, "feed");
    assert.equal(bridge.calls[0]?.params.queue, "fm");
    assert.equal(bridge.calls[0]?.params.scene, "1001", "scene 必须是纯数字 id");
});

test("[sheet][bodian] discover-<index> 点开 → ai_playlist_detail 取歌", async () => {
    const bridge = createFakeBridge({
        ai_playlist_detail: (params) => ({
            ok: true,
            data: {
                title: "专属推荐",
                subTitle: "为你量身打造",
                musicList: [{ id: "5001", songName: "专属第一首", artist: "歌手", duration: 200 }],
            },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const sheet = await adapter.getSheetDetail("discover-3");
    assert.equal(sheet.platform, "bodian");
    assert.equal(sheet.title, "专属推荐");
    assert.equal(sheet.songCount, 1);
    assert.equal(sheet.songs[0]?.title, "专属第一首");
    assert.equal(bridge.calls[0]?.operation, "ai_playlist_detail");
    assert.equal(bridge.calls[0]?.params.index, 3, "index 取自 discover-<index>");
});

/* ------------------------------------------------------------------ */
/* 10. 专辑：汽水在 IPC 层如实回 available:false（上游 albums:false）     */
/* ------------------------------------------------------------------ */

test("[album][qishui] IPC performGetAccountAlbums 对汽水回 available:false（不得造假空收藏）", async () => {
    // 汽水没有 `getAccountAlbums` 能力（上游 capabilities.albums = false，车机 SDK 无专辑端点）。
    // 上层 IPC 分派必须收敛成 `available:false`（整区隐藏），而不是「available:true + 空」——
    // 后者会被 UI 当成「登录了但一张都没收藏」，属于造假。
    const page = await performGetAccountAlbums({ platform: "qishui", limit: 10 });
    assert.equal(page.available, false, "汽水专辑必须 available:false，不能伪造成空收藏");
    assert.equal(page.needLogin, false);
    assert.deepEqual(page.items, []);
});

/* ------------------------------------------------------------------ */
/* 11. 电台 / 探索（F 侧汽水/波点「探索 / 推荐电台」数据语义）              */
/* ------------------------------------------------------------------ */

test("[radio][qishui] featured 场景卡带 type:'radio' + personalFm（供 F 渲染电台徽标）", async () => {
    const bridge = createFakeBridge({
        feed_modes: () => ({
            ok: true,
            data: [
                {
                    id: "1001",
                    name: "通勤路上",
                    group: "场景",
                    coverUrl: { uri: "s1", urls: ["https://p3-luna.douyinpic.com/img/"], template_prefix: "c5_375x375" },
                },
            ],
        }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });
    const page = await adapter.getAccountFeed?.("featured", 10);
    const first = page?.items[0] as {
        type?: string;
        personalFm?: { mode?: string; scene?: string | null };
    };
    assert.equal(first.type, "radio", "场景卡必须标为电台，F 才能渲染电台徽标");
    assert.deepEqual(first.personalFm, { mode: "SCENE_RCMD", scene: "1001" }, "场景卡要带 FM 启动选择");
    assert.equal(bridge.calls[0]?.operation, "feed_modes");
});

test("[radio][qishui] getPersonalFm：SCENE_RCMD 带 scene → feed{queue:'fm',scene}；FAMILIAR 走 preference", async () => {
    const bridge = createFakeBridge({
        feed: () => ({ ok: true, data: { items: [carTrack("7420006432714688528", "经过")] } }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });

    const songs = await adapter.getPersonalFm?.({ mode: "SCENE_RCMD", scene: "1001", limit: 5 });
    assert.equal(songs?.length, 1);
    assert.equal(bridge.calls[0]?.operation, "feed");
    assert.equal(bridge.calls[0]?.params.queue, "fm");
    assert.equal(bridge.calls[0]?.params.scene, "1001", "场景电台必须带 scene");
    assert.equal(bridge.calls[0]?.params.limit, 5);

    await adapter.getPersonalFm?.({ mode: "FAMILIAR", limit: 5 });
    assert.equal(bridge.calls[1]?.params.preference, "familiar", "FAMILIAR 走 preference");
    assert.equal(bridge.calls[1]?.params.scene, undefined, "FAMILIAR 不带 scene");
});

test("[explore][qishui] getExploreFeed：feed{queue:'explore'}，首次 first:true，之后 first:false", async () => {
    const bridge = createFakeBridge({
        feed: () => ({ ok: true, data: { items: [carTrack("7420006432714688528", "经过")], hasMore: true } }),
    });
    const adapter = createQishuiAdapter({ remoteBridge: resolverOf(bridge) });

    const first = await adapter.getExploreFeed?.(20);
    assert.equal(first?.length, 1);
    assert.equal(bridge.calls[0]?.operation, "feed");
    assert.equal(bridge.calls[0]?.params.queue, "explore", "探索必须是 queue:'explore' 而不是 fm");
    assert.equal(bridge.calls[0]?.params.first, true, "第一次探索 first:true 重置流头");

    await adapter.getExploreFeed?.(20);
    assert.equal(bridge.calls[1]?.params.first, false, "换一批（再次读）first:false 向后取新一批");
});

test("[explore] 波点没有探索：getExploreFeed 未实现（如实空，不拿别家数据顶替）", () => {
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(createFakeBridge({})) });
    assert.equal(typeof adapter.getExploreFeed, "undefined", "波点不能有探索能力（不得造假）");
});

test("[radio][bodian] getPersonalFm：personal_fm 真映射", async () => {
    const bridge = createFakeBridge({
        personal_fm: () => ({
            ok: true,
            data: { musicList: [{ id: "5001", songName: "电台第一首", artist: "歌手", duration: 200 }] },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });
    const songs = await adapter.getPersonalFm?.();
    assert.equal(songs?.length, 1);
    assert.equal(songs?.[0]?.title, "电台第一首");
    assert.equal(bridge.calls[0]?.operation, "personal_fm");
});
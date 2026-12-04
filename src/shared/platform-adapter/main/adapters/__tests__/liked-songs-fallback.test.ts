/**
 * @file 五平台「我喜欢」读取的**订阅歌单回落**（1.2.0 修复 QQ / 酷狗「提示不支持」）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/liked-songs-fallback.test.ts`
 *
 * ## 守的是什么事故
 *
 * 用户报「平台♥️歌曲管理里一键同步 QQ / 酷狗提示不支持」，但这两家在首页
 * 「收藏歌单」里的「我喜欢」卡片是**能订阅、能点开**的。根因是读链路只走一条
 * 专用接口（QQ 走 qq-api 数据面、酷狗走远程桥 `user_playlist`），它一失败就回
 * `available:false`，被合并编排层归类成「不支持」。
 *
 * 本文件锁三件事：
 * 1. **专用接口失败 / 未就绪 → 回落到「账号歌单 → 我喜欢 → 曲目」并拿到歌**
 *    （删掉回落分支，这些用例必须变红）；
 * 2. **三态分离**：未登录 `needLogin` / 确实空 `available:true+songs:[]` /
 *    失败 `available:false+error`，任何一条都不许混；
 * 3. 回落用的就是**既有**的歌单链路（QQ `GetPlaylistByUin` + `uniform_get_Dissinfo`；
 *    酷狗 `v7/get_all_list` + `v4/get_list_all_file`），不新造接口。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type {
    AdapterRequest,
    IAdapterRequestOptions,
    IAdapterResponse,
} from "../../types";
import { createKgAdapter } from "../kg";
import { createTxAdapter } from "../tx";

/** 构造一个成功响应 */
function respond(data: unknown): IAdapterResponse<unknown> {
    return { data, status: 200, url: "", rawText: "", verdict: "ok" };
}

/** 构造一个失败响应 */
function respondFailed(): IAdapterResponse<unknown> {
    return { data: {}, status: 500, url: "", rawText: "", verdict: "server_error" };
}

/** QQ 登录态 cookie（`parseTxAuthCookie` 只认 `qqmusic_key` + `wxuin`） */
const TX_COOKIE = "qqmusic_key=W_X_TEST_KEY; wxuin=12345";

/* ------------------------------------------------------------------ */
/* QQ：专用接口失败 → 订阅歌单回落                                        */
/* ------------------------------------------------------------------ */

test("[fallback][tx] 专用接口失败 → 回落账号歌单「我喜欢」拿到曲目", async () => {
    const calls: string[] = [];
    const request: AdapterRequest = async (options: IAdapterRequestOptions) => {
        // `buildTxAuthBody` 返回的是**对象**（`{ comm, req }`），不是 JSON 字符串
        const body = options.body as
            | { req?: { module?: string; method?: string } }
            | undefined;
        const module = body?.req?.module ?? "";
        if (module === "music.musicasset.PlaylistBaseRead") {
            calls.push("playlists");
            return respond({
                req: {
                    code: 0,
                    data: {
                        v_playlist: [
                            // 干扰项：不是「我喜欢」，回落时绝不能拿它顶替
                            { dirId: 5, dirName: "我收藏的歌单", tid: 9001 },
                            { dirId: 201, dirName: "我喜欢", tid: 42 },
                        ],
                    },
                },
            });
        }
        if (module === "music.srfDissInfo.aiDissInfo") {
            calls.push("diss_songs");
            return respond({
                req: {
                    code: 0,
                    data: {
                        songlist: [
                            {
                                songmid: "0039MnYb0qxYhV",
                                songname: "晴天",
                                interval: 269,
                                singer: [{ name: "周杰伦" }],
                                album: { mid: "alb1", name: "叶惠美" },
                            },
                            {
                                songmid: "000rvzuy0pcw4a",
                                songname: "稻香",
                                interval: 223,
                                singer: [{ name: "周杰伦" }],
                            },
                        ],
                    },
                },
            });
        }
        calls.push("unexpected");
        return respond({});
    };

    const adapter = createTxAdapter({
        // 模拟「qq-api 数据面失败」：专用接口回 error
        txLikedReader: async () => ({ items: [], hasMore: false, error: "upstream 500" }),
        request,
        cookieProvider: async () => TX_COOKIE,
    });

    const page = await adapter.getLikedSongs?.({ limit: 100 });

    assert.equal(page?.available, true, "回落成功时必须是 available:true");
    assert.equal(page?.needLogin, false);
    assert.equal(page?.error, undefined);
    assert.equal(page?.songs.length, 2, "必须从「我喜欢」歌单拿到曲目");
    assert.equal(page?.songs[0].platform, "tx");
    assert.equal(page?.songs[0].id, "0039MnYb0qxYhV");
    assert.equal(page?.songs[0].title, "晴天");
    assert.equal(page?.songs[0].artist, "周杰伦");
    assert.deepEqual(
        calls,
        ["playlists", "diss_songs"],
        "回落顺序：先列账号歌单，再读「我喜欢」曲目",
    );
});

test("[fallback][tx] 专用接口与回落都失败 → available:false + error（读取失败，不是不支持）", async () => {
    const request: AdapterRequest = async () => respondFailed();
    const adapter = createTxAdapter({
        txLikedReader: async () => ({ items: [], hasMore: false, error: "upstream 500" }),
        request,
        cookieProvider: async () => TX_COOKIE,
    });

    const page = await adapter.getLikedSongs?.({ limit: 100 });

    assert.equal(page?.available, false);
    assert.equal(page?.needLogin, false);
    assert.ok(page?.error, "失败必须带 error，合并摘要才会显示「读取失败」");
    assert.deepEqual(page?.songs, []);
});

test("[fallback][tx] 无登录态 → needLogin（不是空列表，也不是失败）", async () => {
    let requested = 0;
    const adapter = createTxAdapter({
        txLikedReader: null,
        request: async () => {
            requested += 1;
            return respond({});
        },
        cookieProvider: async () => null,
    });

    const page = await adapter.getLikedSongs?.({ limit: 10 });

    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, true);
    assert.equal(page?.error, undefined);
    assert.equal(requested, 0, "未登录时不许发任何账号歌单请求");
});

/* ------------------------------------------------------------------ */
/* 酷狗：专用桥失败 → 订阅歌单回落（复用 v7/get_all_list + v4）           */
/* ------------------------------------------------------------------ */

/** 酷狗登录 cookie（`readKgCredential` 只认 `token` + `userid`） */
const KG_COOKIE = "token=TEST_TOKEN; userid=42";

/**
 * 造酷狗请求替身。
 *
 * @param mode `ok` = 歌单 + 曲目都成功；`fail` = 全部 500
 */
function createKgRequest(mode: "ok" | "fail"): {
    request: AdapterRequest;
    calls: string[];
} {
    const calls: string[] = [];
    const request: AdapterRequest = async (options) => {
        if (options.url.includes("/v7/get_all_list")) {
            calls.push("user_playlist");
            if (mode === "fail") {
                return respondFailed();
            }
            return respond({
                status: 1,
                error_code: 0,
                data: {
                    info: [
                        { listid: 7, name: "别的歌单", global_collection_id: "collection_1_1_1_0" },
                        {
                            listid: 3,
                            name: "我喜欢",
                            global_collection_id: "collection_1_42_2_0",
                            count: 2,
                        },
                    ],
                },
            });
        }
        if (options.url.includes("/v4/get_list_all_file")) {
            calls.push("cloudlist_songs");
            if (mode === "fail") {
                return respondFailed();
            }
            return respond({
                status: 1,
                error_code: 0,
                data: {
                    count: 2,
                    info: [
                        {
                            hash: "A".repeat(32),
                            name: "歌手A - 歌A.mp3",
                            timelen: 200000,
                            singerinfo: [{ name: "歌手A" }],
                            albuminfo: { id: 10, name: "专辑A" },
                            cover: "http://imge.kugou.com/stdmusic/{size}/coverA.jpg",
                        },
                        {
                            hash: "B".repeat(32),
                            name: "歌手B - 歌B.flac",
                            timelen: 180000,
                            singerinfo: [{ name: "歌手B" }],
                        },
                    ],
                },
            });
        }
        calls.push("unexpected");
        return respond({});
    };
    return { request, calls };
}

test("[fallback][kg] 远程桥不可用 → 回落账号云列表「我喜欢」拿到曲目", async () => {
    const { request, calls } = createKgRequest("ok");
    const adapter = createKgAdapter({
        // 桥不可用 = 专用路径失败；旧实现到这里就回 available:false（「不支持」）
        remoteBridge: () => null,
        request,
        cookieProvider: async () => KG_COOKIE,
    });

    const page = await adapter.getLikedSongs?.({ limit: 100 });

    assert.equal(page?.available, true, "云列表回落成功时必须是 available:true");
    assert.equal(page?.needLogin, false);
    assert.equal(page?.error, undefined);
    assert.equal(page?.songs.length, 2, "必须从「我喜欢」云列表拿到曲目");
    assert.equal(page?.songs[0].platform, "kg");
    assert.equal(page?.songs[0].id, "A".repeat(32));
    assert.equal(page?.songs[0].title, "歌A");
    assert.equal(page?.songs[0].artist, "歌手A");
    assert.equal(page?.songs[0].album, "专辑A");
    assert.deepEqual(
        calls,
        ["user_playlist", "cloudlist_songs"],
        "回落顺序：先列账号歌单（v7/get_all_list），再读曲目（v4/get_list_all_file）",
    );
});

test("[fallback][kg] 读到了歌单但确实没有「我喜欢」→ available:true + 空（不是失败）", async () => {
    let gotSongs = false;
    const request: AdapterRequest = async (options) => {
        if (options.url.includes("/v7/get_all_list")) {
            return respond({
                status: 1,
                error_code: 0,
                data: {
                    info: [{ listid: 7, name: "别的歌单", global_collection_id: "collection_1_1_1_0" }],
                },
            });
        }
        gotSongs = true;
        return respond({ status: 1, data: { info: [] } });
    };
    const adapter = createKgAdapter({
        remoteBridge: () => null,
        request,
        cookieProvider: async () => KG_COOKIE,
    });

    const page = await adapter.getLikedSongs?.({ limit: 10 });

    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, false);
    assert.equal(page?.error, undefined);
    assert.deepEqual(page?.songs, []);
    assert.equal(gotSongs, false, "没有「我喜欢」就不要去读曲目");
});

test("[fallback][kg] 云列表请求失败且桥不可用 → available:false + error（读取失败，不是不支持）", async () => {
    const { request } = createKgRequest("fail");
    const adapter = createKgAdapter({
        remoteBridge: () => null,
        request,
        cookieProvider: async () => KG_COOKIE,
    });

    const page = await adapter.getLikedSongs?.({ limit: 10 });

    assert.equal(page?.available, false);
    assert.equal(page?.needLogin, false);
    assert.ok(page?.error, "失败必须带 error，合并摘要才会显示「读取失败」");
    assert.deepEqual(page?.songs, []);
});

test("[fallback][kg] 未登录 → needLogin，且不发任何账号请求", async () => {
    let requested = 0;
    const adapter = createKgAdapter({
        remoteBridge: () => null,
        request: async () => {
            requested += 1;
            return respond({});
        },
        cookieProvider: async () => null,
    });

    const page = await adapter.getLikedSongs?.({ limit: 10 });

    assert.equal(page?.available, true);
    assert.equal(page?.needLogin, true);
    assert.equal(page?.error, undefined);
    assert.equal(requested, 0, "未登录时不许发任何账号云列表请求");
});
/**
 * @file __tests__/tx-account-daily.test.ts
 * @description
 * tx 适配器的 `getAccountDailyRecommend`（读「我喜欢」）离线单测。
 *
 * ## 为什么必须测
 *
 * 这条链路的失败全是**静默**的：
 * - comm 用 `ct: 24` 或只靠 Cookie 头 → `code=0` 但 `v_playlist` 为空；
 * - 读歌参数写成 `disstid: 201` → `code=0` 但 `songlist=[]`（看起来像空歌单）；
 * - 把 `tid`（全局 id）当 `dirid` 传 → 同样空列表；
 * - 忘记从 cookie 里解析 `musicKey` → 整条链路匿名，首页回落公共推荐
 *   （用户以为「登录了但推荐没变化」）。
 *
 * 所以这里用假 `request` 断言**发出去的请求形状**与**映射结果**。
 *
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/tx-account-daily.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createTxAdapter } from "../adapters/tx";
import type { IAdapterRequestOptions, IAdapterResponse } from "../types";

/** 真机抓到的微信票据形态（`W_X_` 前缀） */
const WX_KEY = `W_X_${"a1B2c3D4e5F6g7H8i9J0".repeat(5)}`;
/** 19 位账号 id（真机值） */
const MUSIC_ID = "1152921505239360319";
/** 登录态 cookie（真机 Set-Cookie 拼出来的形态） */
const COOKIE = `qqmusic_key=${WX_KEY}; qm_keyst=${WX_KEY}; wxuin=${MUSIC_ID}; euin=oK6kowEA; tmeLoginType=1`;

/**
 * 造一个按脚本返回的假 request。
 *
 * @param replies 依次返回的响应（超出长度后重复最后一个）
 * @returns `{ request, calls }`
 */
function createFakeRequest(replies: Array<{ data?: unknown; verdict?: string; status?: number }>): {
    request: (options: IAdapterRequestOptions) => Promise<IAdapterResponse<unknown>>;
    calls: IAdapterRequestOptions[];
} {
    const calls: IAdapterRequestOptions[] = [];
    let index = 0;
    const request = async (options: IAdapterRequestOptions): Promise<IAdapterResponse<unknown>> => {
        calls.push(options);
        const reply = replies[Math.min(index, replies.length - 1)] ?? {};
        index += 1;
        return {
            data: reply.data,
            status: reply.status ?? 200,
            url: options.url,
            rawText: "",
            verdict: reply.verdict ?? "ok",
            elapsedMs: 1,
            authed: true,
        };
    };
    return { request, calls };
}

/** `GetPlaylistByUin` 的成功响应（真机：3 个歌单，「我喜欢」253 首） */
const PLAYLIST_OK = {
    data: {
        code: 0,
        req: {
            code: 0,
            data: {
                total: 3,
                v_playlist: [
                    { dirId: 201, dirName: "我喜欢", tid: 8768409528, songNum: 253, uin: MUSIC_ID },
                    { dirId: 2, dirName: "压力释放", tid: 9805059187, songNum: 97, uin: MUSIC_ID },
                    { dirId: 1, dirName: "蒸汽波", tid: 9321433632, songNum: 63, uin: MUSIC_ID },
                ],
            },
        },
    },
};

/** `uniform_get_Dissinfo` 的成功响应（3 首真机歌名） */
const DISS_OK = {
    data: {
        code: 0,
        req: {
            code: 0,
            data: {
                total_song_num: 253,
                dirinfo: { dirid: 201, title: "我喜欢", id: 8768409528 },
                songlist: [
                    {
                        mid: "000rvzuy0pcw4a",
                        id: 231340227,
                        name: "Cordeiro De Nanã",
                        interval: 177,
                        singer: [{ name: "Os Tincoas" }],
                        album: { name: "Os Tincoãs", mid: "001abc" },
                    },
                    {
                        mid: "003Kuqzk1mix9K",
                        id: 226865801,
                        name: "千年の祈り",
                        interval: 315,
                        singer: [{ name: "姬神" }],
                        album: { name: "千年回廊", mid: "002def" },
                    },
                    {
                        mid: "000MCGCE2vTNt8",
                        id: 735662963,
                        name: "当世界年纪小",
                        interval: 296,
                        singer: [{ name: "任素汐" }],
                        album: { name: "当世界年纪小", mid: "003ghi" },
                    },
                ],
            },
        },
    },
};

/** 每日 30 首为空（用于让用例回退到「我喜欢」旧链路） */
const FEED_EMPTY = { data: { req: { code: 0, data: { v_shelf: [] as unknown[] } } } };

/** 每日 30 首有数据（货架结构 → `v_song[]`） */
const FEED_OK = {
    data: {
        req: {
            code: 0,
            data: {
                v_shelf: [
                    {
                        v_niche: [
                            {
                                v_card: [
                                    {
                                        v_song: [
                                            {
                                                mid: "f1",
                                                name: "每日一首",
                                                interval: 180,
                                                singer: [{ name: "歌手A" }],
                                                album: { name: "专辑A", mid: "al1" },
                                            },
                                            {
                                                mid: "f2",
                                                name: "每日二首",
                                                interval: 181,
                                                singer: [{ name: "歌手B" }],
                                                album: { name: "专辑B", mid: "al2" },
                                            },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        },
    },
};

/**
 * 造一个 adapter（默认带登录态 cookie）。
 *
 * 默认会在 `replies` **前面插一条 `FEED_EMPTY`**：新链路先问「每日 30 首」，
 * 空结果才会回退「我喜欢」，这样旧用例的请求序列与断言保持一一对应。
 *
 * @param replies 假响应（不含每日推荐那一条）
 * @param cookie cookie（传 null = 未登录）
 * @param withFeedFallback 是否自动补「每日推荐为空」的响应
 * @returns `{ adapter, calls }`
 */
function createAdapter(
    replies: Array<{ data?: unknown; verdict?: string; status?: number }>,
    cookie: string | null = COOKIE,
    withFeedFallback = true,
) {
    const fake = createFakeRequest(withFeedFallback ? [FEED_EMPTY, ...replies] : replies);
    const adapter = createTxAdapter({
        request: fake.request,
        cookieProvider: async () => cookie,
    });
    return { adapter, calls: fake.calls };
}

test("账号日推：读「我喜欢」并映射成 IRemoteSong[]（platform=tx，id=mid）", async () => {
    const { adapter, calls } = createAdapter([PLAYLIST_OK, DISS_OK]);
    const songs = await adapter.getAccountDailyRecommend?.(30);

    assert.ok(songs);
    assert.equal(songs.length, 3);
    assert.deepEqual(
        songs.map((song) => song.title),
        ["Cordeiro De Nanã", "千年の祈り", "当世界年纪小"],
    );
    assert.equal(songs[0].platform, "tx");
    assert.equal(songs[0].id, "000rvzuy0pcw4a", "id 用 mid（落雪源要 songmid），不是数字 id");
    assert.equal(songs[0].artist, "Os Tincoas");
    assert.equal(songs[0].album, "Os Tincoãs");
    assert.equal(songs[0].duration, 177, "interval 本身就是秒");
    assert.match(String(songs[0].artwork), /T002R300x300M000001abc\.jpg/);

    // —— 第 1 步：列歌单（authst comm）——
    const list = calls[1];
    assert.match(String(list.url), /musicu\.fcg/);
    assert.equal(list.method, "POST");
    assert.equal(list.withAuth, true, "必须允许带登录态");
    assert.equal(list.autoDowngrade, false, "匿名重试会把「未登录」伪装成「空歌单」");
    const listBody = list.body as {
        comm: Record<string, unknown>;
        req: { module: string; method: string; param: Record<string, unknown> };
    };
    assert.equal(listBody.comm.ct, 11, "ct 24 会返回空列表");
    assert.equal(listBody.comm.authst, WX_KEY, "票据字段叫 authst");
    assert.equal(listBody.comm.uid, MUSIC_ID);
    assert.equal(listBody.comm.qq, MUSIC_ID);
    assert.equal(listBody.comm.tmeLoginType, 2, "微信登录必须是 2（cookie 里的 1 是错的）");
    assert.equal(typeof listBody.comm.g_tk, "number");
    assert.notEqual(listBody.comm.g_tk, 5381, "g_tk 必须按 key 算，硬编码 5381 会失败");
    assert.equal(listBody.req.module, "music.musicasset.PlaylistBaseRead");
    assert.equal(listBody.req.method, "GetPlaylistByUin");
    assert.deepEqual(listBody.req.param, { uin: MUSIC_ID });

    // —— 第 2 步：读歌（参数名必须是 dirid）——
    const diss = calls[2];
    const dissBody = diss.body as {
        comm: Record<string, unknown>;
        req: { module: string; method: string; param: Record<string, unknown> };
    };
    assert.equal(dissBody.req.module, "music.srfDissInfo.aiDissInfo");
    assert.equal(dissBody.req.method, "uniform_get_Dissinfo");
    assert.equal(dissBody.req.param.dirid, 201, "「我喜欢」的 dirId 固定 201");
    assert.equal(
        (dissBody.req.param as Record<string, unknown>).disstid,
        undefined,
        "不要传 disstid：{disstid: 201} 会 code=0 但 songlist=[]",
    );
    assert.equal(dissBody.req.param.song_num, 30);
    assert.equal(dissBody.req.param.song_begin, 0);
});

test("账号日推：优先选 dirName=「我喜欢」（即使它不是列表第一条）", async () => {
    const reordered = {
        data: {
            req: {
                code: 0,
                data: {
                    v_playlist: [
                        { dirId: 2, dirName: "压力释放", tid: 9805059187, songNum: 97 },
                        { dirId: 201, dirName: "我喜欢", tid: 8768409528, songNum: 253 },
                    ],
                },
            },
        },
    };
    const { adapter, calls } = createAdapter([reordered, DISS_OK]);
    await adapter.getAccountDailyRecommend?.(30);
    const dissBody = calls[2].body as { req: { param: Record<string, unknown> } };
    assert.equal(dissBody.req.param.dirid, 201);
});

test("账号日推：没有「我喜欢」时读第一个歌单（dirId 来自平台，不写死 201）", async () => {
    const onlyOther = {
        data: {
            req: {
                code: 0,
                data: { v_playlist: [{ dirId: 2, dirName: "压力释放", tid: 9805059187, songNum: 97 }] },
            },
        },
    };
    const { adapter, calls } = createAdapter([onlyOther, DISS_OK]);
    await adapter.getAccountDailyRecommend?.(30);
    const dissBody = calls[2].body as { req: { param: Record<string, unknown> } };
    assert.equal(dissBody.req.param.dirid, 2);
});

test("账号日推：未登录（没有 cookie）→ 空数组，且不发请求", async () => {
    const { adapter, calls } = createAdapter([PLAYLIST_OK, DISS_OK], null);
    const songs = await adapter.getAccountDailyRecommend?.(30);
    assert.deepEqual(songs, []);
    assert.equal(calls.length, 0, "没有登录态就没必要打接口");
});

test("账号日推：cookie 里没有票据 → 空数组（不拿匿名身份去猜账号）", async () => {
    const { adapter, calls } = createAdapter([PLAYLIST_OK, DISS_OK], `wxuin=${MUSIC_ID}; euin=oK6kowEA`);
    const songs = await adapter.getAccountDailyRecommend?.(30);
    assert.deepEqual(songs, []);
    assert.equal(calls.length, 0);
});

test("账号日推：列歌单业务码非 0 → 空数组（不 throw，首页其他卡不受影响）", async () => {
    const { adapter, calls } = createAdapter([
        { data: { req: { code: 500003, subcode: 860100005 } } },
        DISS_OK,
    ]);
    const songs = await adapter.getAccountDailyRecommend?.(30);
    assert.deepEqual(songs, []);
    assert.equal(calls.length, 2, "每日推荐空 → 列歌单失败就该停");
});

test("账号日推：读歌业务码非 0 → 空数组", async () => {
    const { adapter } = createAdapter([
        PLAYLIST_OK,
        { data: { req: { code: 1000, subcode: 0 } } },
    ]);
    assert.deepEqual(await adapter.getAccountDailyRecommend?.(30), []);
});

test("账号日推：歌单为空 / 没有歌单 → 空数组（上层回落公共推荐）", async () => {
    const noPlaylist = { data: { req: { code: 0, data: { total: 0, v_playlist: [] as unknown[] } } } };
    const empty = createAdapter([noPlaylist, DISS_OK]);
    assert.deepEqual(await empty.adapter.getAccountDailyRecommend?.(30), []);

    const emptyDiss = createAdapter([PLAYLIST_OK, { data: { req: { code: 0, data: { songlist: [] } } } }]);
    assert.deepEqual(await emptyDiss.adapter.getAccountDailyRecommend?.(30), []);
});

test("账号日推：limit 生效，并按 platform+id 去重", async () => {
    const duplicated = {
        data: {
            req: {
                code: 0,
                data: {
                    songlist: [
                        { mid: "m1", name: "A", singer: [{ name: "s" }] },
                        { mid: "m1", name: "A", singer: [{ name: "s" }] },
                        { mid: "m2", name: "B", singer: [{ name: "s" }] },
                    ],
                },
            },
        },
    };
    const { adapter } = createAdapter([PLAYLIST_OK, duplicated]);
    const songs = await adapter.getAccountDailyRecommend?.(1);
    assert.equal(songs?.length, 1, "limit=1 只回 1 首");

    const all = createAdapter([PLAYLIST_OK, duplicated]);
    const allSongs = await all.adapter.getAccountDailyRecommend?.(30);
    assert.deepEqual(allSongs?.map((song) => song.id), ["m1", "m2"], "重复 mid 只留一条");
});

test("账号日推：优先用平台「每日30首」，命中后不再读「我喜欢」", async () => {
    const { adapter, calls } = createAdapter([FEED_OK], COOKIE, false);

    const songs = await adapter.getAccountDailyRecommend?.(30);

    assert.equal(songs?.length, 2);
    assert.deepEqual(songs?.map((song) => song.id), ["f1", "f2"]);
    assert.equal(songs?.[0].title, "每日一首");
    // 只发了「每日30首」这一枪
    assert.equal(calls.length, 1);
    const body = calls[0].body as {
        req: { module: string; method: string; param: Record<string, unknown> };
    };
    assert.equal(body.req.module, "music.recommend.RecommendFeed");
    assert.equal(body.req.method, "get_recommend_feed");
    assert.equal(body.req.param.Size, 30, "至少请求 30 首");
    assert.equal(calls[0].withAuth, true, "每日30首需要登录态");
});

test("账号日推：每日30首限流到 limit（货架里的歌再多也只取前 N 首）", async () => {
    const many = {
        data: {
            req: {
                code: 0,
                data: {
                    v_shelf: [
                        {
                            v_niche: [
                                {
                                    v_card: [
                                        {
                                            v_song: Array.from({ length: 5 }, (_, index) => ({
                                                mid: `f${index}`,
                                                name: `每日${index}`,
                                                singer: [{ name: "s" }],
                                            })),
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            },
        },
    };
    const { adapter } = createAdapter([many], COOKIE, false);
    const songs = await adapter.getAccountDailyRecommend?.(2);
    assert.equal(songs?.length, 2);
});

test("账号日推：请求抛异常时吞掉并返回空数组", async () => {
    const adapter = createTxAdapter({
        request: async () => {
            throw new Error("网络炸了");
        },
        cookieProvider: async () => COOKIE,
    });
    assert.deepEqual(await adapter.getAccountDailyRecommend?.(30), []);
});

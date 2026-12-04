/**
 * @file 排行榜（榜单列表 `getToplists` + 榜单详情 `getToplistDetail`）四平台单测
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/toplist.test.ts`
 *
 * 约定：
 * 1. **全离线**：`request` 注入桩，不打真实网络；
 * 2. 断言的是**契约口径**（id 用哪个字段 / 秒还是毫秒 / 封面模板替换 / 翻页边界 /
 *    失败回空），不是响应原文 —— 接口字段一变这里就该红；
 * 3. 每个平台的「各平台实测事实」都写进断言里，避免后来人「顺手优化」掉踩过的坑。
 *
 * 实测事实（真实请求验证过，与适配器注释一一对应）：
 * | 平台 | 列表 | 详情 | 特殊坑 |
 * | --- | --- | --- | --- |
 * | wy | `/api/toplist`（65 条，已有实现不改） | **委托 `getSheetDetail`** | 唯一「榜单 id = 歌单 id」 |
 * | tx | `fcg_myqq_toplist`（25 条，**UTF-8**） | `fcg_v8_toplist_cp`（一次全量） | id 是 `songmid`；`num` 参数无效 |
 * | kg | `m.kugou.com/rank/list`（55 条，**无 `status` 字段**） | `api/v3/rank/song`（pagesize≤500） | 详情用 `rankid` 而非 `id`；封面 `{size}`→480 |
 * | kw | SSR 页面（22 条，无 JSON） | `bang/bang/musicList`（**rn≤30**，必须翻页） | 详情用 `sourceid`；`pn` 从 1 起 |
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createWyAdapter } from "../wy";
import { createTxAdapter } from "../tx";
import { createKgAdapter, KG_TOPLIST_COVER_SIZE, KG_TOPLIST_PAGE_SIZE } from "../kg";
import {
    createKwAdapter,
    KW_TOPLIST_MAX_PAGES,
    KW_TOPLIST_PAGE_SIZE,
    parseKwToplistPage,
} from "../kw";
import type { AdapterRequest, IAdapterRequestOptions, IAdapterResponse } from "../../types";

/** 造一条成功响应（数据已解析成对象） */
function ok(data: unknown): IAdapterResponse<unknown> {
    return { data, status: 200, url: "", rawText: JSON.stringify(data), verdict: "ok", elapsedMs: 1 };
}

/**
 * 造一条自定义 verdict / status 的响应。
 *
 * 用途：kg 的 `rank/list` 响应体里**没有 `status` 字段**，`platform-http` 判出来的
 * verdict 恒为 `unknown` —— 这里必须能复现那个形态，否则测不出「硬套 assertVerdictOk
 * 会把好接口判成异常」这个坑。
 */
function raw(
    data: unknown,
    overrides: Partial<IAdapterResponse<unknown>> = {},
): IAdapterResponse<unknown> {
    return {
        data,
        status: 200,
        url: "",
        rawText: typeof data === "string" ? data : JSON.stringify(data),
        verdict: "ok",
        elapsedMs: 1,
        ...overrides,
    };
}

/** 造请求桩：按 `match` 命中第一条，记录全部调用 */
function createRequest(
    handlers: Array<{
        match: (options: IAdapterRequestOptions) => boolean;
        handle: (options: IAdapterRequestOptions) => IAdapterResponse<unknown>;
    }>,
) {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        const handler = handlers.find((item) => item.match(options));
        if (!handler) {
            throw new Error(`未覆盖的请求：${options.url}`);
        }
        return handler.handle(options);
    };
    return { request, calls };
}

/** 取一个**必须存在**的可选方法（缺失直接 fail，省掉满屏非空断言） */
function requiredMethod<T>(method: T | undefined, name: string): T {
    assert.ok(method, `适配器未实现 ${name}`);
    return method as T;
}

/* ------------------------------- wy ------------------------------- */

/** wy 榜单歌单：内联 3 首（榜单歌单实测会把曲目内联在 `playlist.tracks` 里） */
function wyRankPlaylist() {
    return {
        code: 200,
        playlist: {
            id: 3778678,
            name: "热歌榜",
            coverImgUrl: "http://p1.music.126.net/rank.jpg",
            trackCount: 3,
            creator: { nickname: "网易云音乐" },
            description: "热歌榜",
            tracks: [1, 2, 3].map((index) => ({
                id: 1000 + index,
                name: `热歌 ${index}`,
                ar: [{ id: 1, name: `歌手 ${index}` }],
                al: { id: 10 + index, name: `专辑 ${index}`, picUrl: `http://p2.music.126.net/${index}.jpg` },
                dt: 180000,
            })),
            trackIds: [1001, 1002, 1003].map((id) => ({ id })),
        },
    };
}

test("wy-toplist-1. 榜单详情委托 getSheetDetail（wy 是唯一「榜单 id = 歌单 id」的平台）", async () => {
    const { request, calls } = createRequest([
        { match: (o) => o.url.includes("/api/v6/playlist/detail"), handle: () => ok(wyRankPlaylist()) },
    ]);
    const adapter = createWyAdapter({ request });
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "wy.getToplistDetail");

    const viaToplist = await getToplistDetail("3778678");
    const viaSheet = await adapter.getSheetDetail("3778678");

    // 委托语义：两次调用打的是**同一个**歌单接口，且参数 id 完全一致
    assert.equal(calls.length, 2, "不应有第二跳（内联曲目已够）");
    assert.ok(
        calls.every((call) => call.url.includes("/api/v6/playlist/detail")),
        "榜单详情必须复用 playlist/detail",
    );
    assert.deepEqual(
        calls.map((call) => call.params?.id),
        ["3778678", "3778678"],
        "榜单 id 必须原样当歌单 id 传下去",
    );

    // 返回必须完全透传（不是「长得像」的新对象）
    assert.deepEqual(viaToplist, viaSheet);
    assert.equal(viaToplist.songCount, 3);
    assert.equal(viaToplist.declaredTotal, 3);
    assert.equal(viaToplist.title, "热歌榜");
    assert.ok(viaToplist.artwork?.startsWith("https://"), "封面必须 https 化");
    console.log("  \u2713 [wy-toplist-1] 委托 getSheetDetail — 2 次调用同接口、返回透传");
});

test("wy-toplist-2. 榜单详情失败返回空歌单（不 reject）", async () => {
    const { request } = createRequest([]);
    const adapter = createWyAdapter({ request });
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "wy.getToplistDetail");

    const sheet = await getToplistDetail("3778678");

    assert.deepEqual(sheet.songs, []);
    assert.equal(sheet.songCount, 0);
    assert.equal(sheet.id, "3778678", "失败时也要带回请求的榜单 id，UI 才有上下文");
    assert.equal(sheet.degraded, false);
    console.log("  \u2713 [wy-toplist-2] 失败回空歌单 — 不抛错");
});

/* ------------------------------- tx ------------------------------- */

/** tx 榜单列表：25 条（与真实接口条数一致） */
function txToplistList() {
    const topList = Array.from({ length: 25 }, (_, index) => ({
        id: 4 + index,
        listenCount: 1000 * (index + 1),
        picUrl: `http://y.gtimg.cn/music/photo_new/T003R300x300M00000${index}.jpg`,
        topTitle: `巅峰榜·第${index}榜`,
        type: 0,
    }));
    // 缺 topTitle 的脏条目要被剔除
    topList.push({ id: 999, listenCount: 0, picUrl: "", topTitle: "" } as never);
    return { code: 0, subcode: 0, message: "", data: { topList } };
}

/** tx 榜单详情：songlist 每项是 `{ cur_count, data }`，歌曲在 `data` 里（旧字段命名） */
function txToplistDetail(overrides: { albummid?: string; picV12?: string } = {}) {
    return {
        code: 0,
        subcode: 0,
        total_song_num: 2,
        cur_song_num: 2,
        songlist: [
            {
                cur_count: 1,
                data: {
                    songid: 123,
                    songmid: "003abc",
                    songname: "天龙八部之宿敌",
                    singer: [{ name: "许嵩" }, { name: "许嵩" }, { name: "方文山" }],
                    albumname: "天龙八部",
                    albummid: overrides.albummid ?? "002Zktjw4bzPp4",
                    interval: 236,
                },
            },
            {
                cur_count: 2,
                data: {
                    songid: 456,
                    songmid: "004def",
                    songname: "我不难过",
                    singer: [{ name: "孙燕姿" }],
                    albumname: "未完成",
                    albummid: overrides.albummid ?? "001xyz",
                    interval: 289,
                },
            },
        ],
        topinfo: {
            topID: "4",
            ListName: "巅峰榜·流行指数",
            title: "巅峰榜·流行指数",
            info: "1.榜单定义：站内播放相对涨幅。<br>2.更新频率：每日更新。<br>3.排序依据：周环比。",
            pic_v12: overrides.picV12 ?? "http://y.gtimg.cn/music/photo_new/T003R300x300M000002Zktjw4bzPp4.jpg",
        },
    };
}

test("tx-toplist-1. 列表：25 条、topTitle/picUrl 映射、封面 https 化", async () => {
    const { request, calls } = createRequest([
        { match: (o) => o.url.includes("fcg_myqq_toplist"), handle: () => ok(txToplistList()) },
    ]);
    const adapter = createTxAdapter({ request });
    const getToplists = requiredMethod(adapter.getToplists, "tx.getToplists");

    const sheets = await getToplists();

    assert.equal(sheets.length, 25, "25 条有效 + 1 条缺标题的脏数据应被剔除");
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes("fcg_myqq_toplist.fcg"));
    assert.equal(calls[0].parse, "json", "该接口是 UTF-8，不能走 GBK/JSONP 那套");
    assert.equal(String(calls[0].params?.platform), "h5");
    assert.equal(calls[0].dedupeKey, "tx:toplist:list", "并发去重键要稳定");

    const first = sheets[0];
    assert.equal(first.platform, "tx");
    assert.equal(first.id, "4", "id 是数字 topid 的字符串形态");
    assert.equal(first.title, "巅峰榜·第0榜");
    assert.ok(first.artwork?.startsWith("https://y.gtimg.cn"), "picUrl 是 http，必须 https 化");
    assert.deepEqual(first.songs, [], "列表不带曲目");
    assert.equal(first.declaredTotal, 0);
    assert.equal(first.songCount, 0);
    console.log(`  \u2713 [tx-toplist-1] 列表 — ${sheets.length} 条、picUrl https 化`);
});

test("tx-toplist-2. 详情：songmid 作 id、duration=interval 秒、歌手 join、albummid 拼封面", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("fcg_v8_toplist_cp"),
            handle: () => ok(txToplistDetail()),
        },
    ]);
    const adapter = createTxAdapter({ request });
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "tx.getToplistDetail");

    const sheet = await getToplistDetail("4");

    // ⚠️ `num` / `song_num` 无效：只能靠 song_begin 偏移，参数里不许再出现 song_num 依赖
    assert.equal(calls[0].params?.topid, "4");
    assert.equal(calls[0].params?.song_begin, 0);
    assert.equal(calls[0].params?.tpl, 3);
    assert.equal(calls[0].dedupeKey, "tx:toplist:detail:4");

    assert.equal(sheet.id, "4");
    assert.equal(sheet.title, "巅峰榜·流行指数");
    assert.equal(sheet.declaredTotal, 2, "declaredTotal 用 total_song_num");
    assert.equal(sheet.songCount, 2);

    const first = sheet.songs[0];
    assert.equal(first.id, "003abc", "id 必须是 songmid（不是数字 songid）");
    assert.equal(first.title, "天龙八部之宿敌");
    assert.equal(first.artist, "许嵩/方文山", "歌手用 / join 且去重");
    assert.deepEqual(first.artists, ["许嵩", "方文山"]);
    assert.equal(first.duration, 236, "interval 本身就是秒，不能当毫秒");
    assert.equal(first.album, "天龙八部");
    assert.equal(first.albumId, "002Zktjw4bzPp4");
    assert.ok(
        first.artwork?.includes("T002R300x300M000002Zktjw4bzPp4.jpg"),
        "封面用 albummid 拼官方模板",
    );

    // 榜单说明是富文本，必须转纯文本（否则 UI 会原样显示 <br>）
    assert.ok(sheet.description?.includes("更新频率：每日更新"), "description 来自 topinfo.info");
    assert.ok(!sheet.description?.includes("<br>"), "description 里的 <br> 必须被处理掉");
    console.log("  \u2713 [tx-toplist-2] 详情 — songmid 作 id、236s、albummid 拼封面");
});

test("tx-toplist-3. 详情：albummid 缺失时封面回退 topinfo.pic_v12", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("fcg_v8_toplist_cp"),
            handle: () => ok(txToplistDetail({ albummid: "", picV12: "http://y.gtimg.cn/rank.jpg" })),
        },
    ]);
    const adapter = createTxAdapter({ request });
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "tx.getToplistDetail");

    const sheet = await getToplistDetail("4");

    assert.ok(sheet.artwork?.startsWith("https://y.gtimg.cn/rank.jpg"), "榜单封面也要 https 化");
    assert.ok(
        sheet.songs.every((song) => song.artwork === "https://y.gtimg.cn/rank.jpg"),
        "albummid 为空的歌必须回退榜单封面，不能留空",
    );
    console.log("  \u2713 [tx-toplist-3] albummid 空 — 封面回退 pic_v12");
});

test("tx-toplist-4. 异常：code/subcode 非 0 时返回空（列表 []、详情空歌单）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("fcg_myqq_toplist"),
            handle: () => ok({ code: 200, subcode: 0, data: { topList: [] } }),
        },
        {
            // 缺 Referer 时的真实形态：code 仍是 0，但 subcode = 1（风控拒绝）
            match: (o) => o.url.includes("fcg_v8_toplist_cp"),
            handle: () => ok({ code: 0, subcode: 1, msg: "invalid referer", songlist: [] }),
        },
    ]);
    const adapter = createTxAdapter({ request });
    const getToplists = requiredMethod(adapter.getToplists, "tx.getToplists");
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "tx.getToplistDetail");

    assert.deepEqual(await getToplists(), []);

    const detail = await getToplistDetail("4");
    assert.deepEqual(detail.songs, []);
    assert.equal(detail.songCount, 0);
    console.log("  \u2713 [tx-toplist-4] 异常 — subcode:1 不被当成「空榜单」");
});

test("tx-toplist-5. 请求抛错时两个方法都回空而不是 reject", async () => {
    const { request } = createRequest([]);
    const adapter = createTxAdapter({ request });
    const getToplists = requiredMethod(adapter.getToplists, "tx.getToplists");
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "tx.getToplistDetail");

    assert.deepEqual(await getToplists(), []);
    assert.deepEqual((await getToplistDetail("4")).songs, []);
    // 非数字 topid 也归到「空歌单」，不抛 WJ-2001 到上层
    assert.deepEqual((await getToplistDetail("abc")).songs, []);
    console.log("  \u2713 [tx-toplist-5] 抛错/非法 id — 全部回空");
});

/* ------------------------------- kg ------------------------------- */

/** kg 榜单列表：3 条（真实接口 55 条，这里只验字段口径） */
function kgRankList() {
    return {
        rank: {
            total: 55,
            list: [
                {
                    // ⚠️ `rankid` 才是详情接口的编号，`id` 是另一套自增号
                    rankid: 8888,
                    id: 2,
                    rankname: "TOP500",
                    album_img_9: "http://imge.kugou.com/stdmusic/{size}/20260924/cover.jpg",
                    img_9: "http://imge.kugou.com/mcommon/{size}/icon.png",
                    intro: "数据来源：全曲库歌曲\r\n更新频率：每天",
                    update_frequency: "每天",
                },
                {
                    rankid: 6666,
                    id: 1,
                    rankname: "飙升榜",
                    // 大图缺失 → 回退小图
                    img_9: "http://imge.kugou.com/mcommon/{size}/soar.png",
                    intro: "按涨幅排序",
                },
                // 没有 rankid 的条目要被剔除（用 `id` 打不开详情）
                { id: 7, rankname: "没有 rankid" },
            ],
        },
    };
}

/** kg 榜单详情：v3 接口的曲目字段（有 songname/authors，**没有**专辑名） */
function kgRankSongs() {
    return {
        status: 1,
        errcode: 0,
        data: {
            total: 2,
            info: [
                {
                    hash: "DB3014A58B305E63F94ECBE4AA8C9AE1",
                    songname: "时过境迁",
                    authors: [{ author_name: "苏艺馨Chency" }, { author_name: "某合作歌手" }],
                    duration: 236,
                    album_id: "208978587",
                    album_sizable_cover: "http://imge.kugou.com/stdmusic/{size}/20260924/cover.jpg",
                },
                {
                    hash: "6EDF64F3CB1A9948C169C49712345F34",
                    songname: "没有封面的歌",
                    authors: [{ author_name: "无名" }],
                    duration: 0,
                    album_id: 0,
                    album_sizable_cover: "",
                },
            ],
        },
    };
}

test("kg-toplist-1. 列表：id 用 rankid（不是 id）、封面 {size}→480", async () => {
    const { request, calls } = createRequest([
        { match: (o) => o.url.includes("m.kugou.com/rank/list"), handle: () => ok(kgRankList()) },
    ]);
    const adapter = createKgAdapter({ request });
    const getToplists = requiredMethod(adapter.getToplists, "kg.getToplists");

    const sheets = await getToplists();

    assert.equal(sheets.length, 2, "缺 rankid 的条目必须剔除（用 id 打不开详情）");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dedupeKey, "kg:toplist:list");

    const first = sheets[0];
    assert.equal(first.platform, "kg");
    assert.equal(first.id, "8888", "id 必须是 rankid，不是同项的 id(=2)");
    assert.equal(first.title, "TOP500");
    assert.ok(
        first.artwork?.includes(`/stdmusic/${KG_TOPLIST_COVER_SIZE}/`),
        `{size} 必须替换成 ${KG_TOPLIST_COVER_SIZE}，否则是死链`,
    );
    assert.ok(!first.artwork?.includes("{size}"), "不能残留 {size} 占位符");
    assert.ok(first.artwork?.startsWith("https://imge.kugou.com"), "封面必须 https 化");
    assert.equal(first.description, "数据来源：全曲库歌曲\r\n更新频率：每天");

    // 第二条：album_img_9 缺失 → 回退 img_9
    assert.ok(sheets[1].artwork?.includes("/mcommon/480/soar.png"), "缺大图时回退小图模板");
    console.log(`  \u2713 [kg-toplist-1] 列表 — ${sheets.length} 条、rankid 作 id、{{size}}→480`);
});

test("kg-toplist-2. 详情：hash 作 id、album 为 undefined、pagesize=500 一次拿全", async () => {
    const { request, calls } = createRequest([
        { match: (o) => o.url.includes("/api/v3/rank/song"), handle: () => ok(kgRankSongs()) },
    ]);
    const adapter = createKgAdapter({ request });
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "kg.getToplistDetail");

    const sheet = await getToplistDetail("8888");

    assert.equal(calls.length, 1, "total=2 一页就够，不该翻页");
    assert.ok(calls[0].url.startsWith("http://"), "mobilecdn 只能走 http（https 证书 SNI 不匹配）");
    assert.equal(calls[0].params?.rankid, "8888");
    assert.equal(calls[0].params?.page, 1);
    assert.equal(calls[0].params?.pagesize, KG_TOPLIST_PAGE_SIZE);
    assert.equal(calls[0].dedupeKey, "kg:rank-song:8888:1");

    assert.equal(sheet.declaredTotal, 2, "declaredTotal 用 data.total");
    assert.equal(sheet.songCount, 2);
    assert.equal(sheet.title, "酷狗榜单 8888", "详情接口不返回榜单名，给可认的兜底");

    const first = sheet.songs[0];
    assert.equal(first.id, "DB3014A58B305E63F94ECBE4AA8C9AE1", "id 必须是 hash");
    assert.equal(first.title, "时过境迁");
    assert.equal(first.artist, "苏艺馨Chency/某合作歌手");
    assert.equal(first.duration, 236);
    assert.equal(first.album, undefined, "⚠️ 接口没有专辑名，必须留 undefined（不许瞎填）");
    assert.equal(first.albumId, "208978587");
    assert.ok(first.artwork?.includes(`/stdmusic/${KG_TOPLIST_COVER_SIZE}/`), "封面 {size}→480");

    // 第二首：album_id=0（无专辑）→ albumId undefined，封面空
    assert.equal(sheet.songs[1].albumId, undefined, "album_id=0 视为无专辑");
    assert.equal(sheet.songs[1].artwork, undefined);
    assert.equal(sheet.songs[1].duration, 0, "脏时长给 0，不给 NaN");
    console.log("  \u2713 [kg-toplist-2] 详情 — hash 作 id、album undefined、480 封面");
});

test("kg-toplist-3. 列表：响应体没有 status（verdict=unknown）也必须正常解析", async () => {
    // 这就是踩过的坑：assertVerdictOk 会把 verdict=unknown 判成异常，
    // 线上表现是「酷狗榜单永远空白」。本用例锁死「只按 HTTP ≥400 判失败」。
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("m.kugou.com/rank/list"),
            handle: () => raw(kgRankList(), { verdict: "unknown", status: 200, rawText: "{...}" }),
        },
    ]);
    const adapter = createKgAdapter({ request });
    const getToplists = requiredMethod(adapter.getToplists, "kg.getToplists");

    const sheets = await getToplists();
    assert.equal(sheets.length, 2, "verdict=unknown 但 HTTP 200 → 是正常响应");

    // HTTP 4xx/5xx 才回空
    const { request: failing } = createRequest([
        {
            match: (o) => o.url.includes("m.kugou.com/rank/list"),
            handle: () => raw({}, { verdict: "unknown", status: 503 }),
        },
    ]);
    const failingAdapter = createKgAdapter({ request: failing });
    assert.deepEqual(await requiredMethod(failingAdapter.getToplists, "kg.getToplists")(), []);
    console.log("  \u2713 [kg-toplist-3] 无 status 字段 — 只按 HTTP 判失败");
});

test("kg-toplist-4. 详情：status≠1（伪成功）与抛错都回空歌单", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/api/v3/rank/song"),
            handle: () => ok({ status: 0, errcode: 20010, error: "参数错误", data: null }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    const sheet = await requiredMethod(adapter.getToplistDetail, "kg.getToplistDetail")("8888");
    assert.deepEqual(sheet.songs, []);
    assert.equal(sheet.songCount, 0);

    const { request: throwing } = createRequest([]);
    const throwingAdapter = createKgAdapter({ request: throwing });
    assert.deepEqual(
        (await requiredMethod(throwingAdapter.getToplistDetail, "kg.getToplistDetail")("8888")).songs,
        [],
    );
    console.log("  \u2713 [kg-toplist-4] status≠1 / 抛错 — 回空歌单");
});

test("kg-toplist-5. 详情：total 超过一页时按 pagesize 翻页并去重", async () => {
    const pages: number[] = [];
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/api/v3/rank/song"),
            handle: (o) => {
                const page = Number(o.params?.page);
                pages.push(page);
                // total=600 → 第一页 500 条满页，第二页 100 条
                if (page === 1) {
                    return ok({
                        status: 1,
                        data: {
                            total: 600,
                            info: Array.from({ length: 500 }, (_, index) => ({
                                hash: `H${index}`,
                                songname: `歌 ${index}`,
                                authors: [{ author_name: "歌手" }],
                                duration: 200,
                                album_id: "1",
                                album_sizable_cover: "",
                            })),
                        },
                    });
                }
                return ok({
                    status: 1,
                    data: {
                        total: 600,
                        info: Array.from({ length: 100 }, (_, index) => ({
                            hash: `H${500 + index}`,
                            songname: `歌 ${500 + index}`,
                            authors: [{ author_name: "歌手" }],
                            duration: 200,
                            album_id: "1",
                            album_sizable_cover: "",
                        })),
                    },
                });
            },
        },
    ]);
    const adapter = createKgAdapter({ request });

    const sheet = await requiredMethod(adapter.getToplistDetail, "kg.getToplistDetail")("8888");
    assert.deepEqual(pages, [1, 2], "拿满 total 即停，不应打第三页");
    assert.equal(sheet.songCount, 600);
    assert.equal(sheet.declaredTotal, 600);
    console.log(`  \u2713 [kg-toplist-5] 翻页 — ${pages.join("/")} 页、${sheet.songCount} 首`);
});

/* ------------------------------- kw ------------------------------- */

/**
 * 造一个榜单块的字段区 + 曲目区（**两种真实字段顺序都覆盖**）。
 *
 * 官方组顺序：`sourceid,intro,name,id,source,pub,pic`
 * 特色组顺序：`sourceid,intro,name,id,source,pic,pub`（`pic` 在 `pub` 前）
 */
function kwRankBlock(args: {
    sourceid: string;
    name: string;
    legacyId: string;
    pic: string;
    intro: string;
    picBeforePub?: boolean;
}): string {
    const picField = `pic:"${args.pic}"`;
    const tail = args.picBeforePub ? `${picField},pub:g` : `pub:g,${picField}`;
    return [
        `{sourceid:"${args.sourceid}"`,
        `intro:"${args.intro}"`,
        `name:"${args.name}"`,
        `id:"${args.legacyId}"`,
        "source:f",
        tail,
        // 曲目区里也有 name / pic：**必须被切掉**，否则正则会串到某首歌的字段上
        "music_list:[{id:651621673,name:\"串味的歌名\",pic:\"https:\\u002F\\u002Fimg1.kuwo.cn\\u002Fa.jpg\"}]}",
    ].join(",");
}

/** 把若干个榜单块包成真实的 Nuxt SSR 页面形态 */
function buildKwRanklistHtml(blocks: string[]): string {
    return [
        "<!DOCTYPE html><html><head><title>排行榜-酷我音乐</title></head><body><div id=\"__nuxt\"></div>",
        "<script>window.__NUXT__=(function(a,b,c){return ",
        `{layout:"default",data:[{ranktype:[{name:"官方",list:[${blocks.join(",")}]},`,
        "{name:\"特色\",list:[]}]}]}})(1,2,3);",
        "</script></body></html>",
    ].join("");
}

/** 真实的封面模板（`/` 被 Nuxt 转义成 `\u002F`） */
const KW_PIC = "https:\\u002F\\u002Fh5static.kuwo.cn\\u002Fm\\u002F10c87cf6\\u002Ficon_rank_hot.png";

/** 22 个榜单块：前 3 个用真实榜单名，其余补足条数 */
function kwRankBlocks(): string[] {
    const real = [
        { sourceid: "16", name: "酷我热歌榜", legacyId: "489927" },
        { sourceid: "93", name: "酷我飙升榜", legacyId: "489929" },
        { sourceid: "17", name: "酷我新歌榜", legacyId: "489928" },
    ];
    const blocks = real.map((item, index) =>
        kwRankBlock({
            ...item,
            pic: KW_PIC,
            intro: "榜单规则：按综合热度排名，每日更新",
            // 第 2 个用「特色组」顺序，验证字段顺序不固定
            picBeforePub: index === 1,
        }),
    );
    for (let index = 3; index < 22; index++) {
        blocks.push(
            kwRankBlock({
                sourceid: String(300 + index),
                name: `补充榜单 ${index}`,
                legacyId: String(500000 + index),
                pic: KW_PIC,
                intro: "说明",
                picBeforePub: index % 2 === 0,
            }),
        );
    }
    return blocks;
}

test("kw-toplist-1. 列表：SSR 解析 22 条、id 用 sourceid（不是同项的 id）", async () => {
    const html = buildKwRanklistHtml(kwRankBlocks());
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("/newh5app/ranklist"),
            handle: () => raw(html, { verdict: "unknown" }),
        },
    ]);
    const adapter = createKwAdapter({ request });
    const getToplists = requiredMethod(adapter.getToplists, "kw.getToplists");

    const sheets = await getToplists();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].parse, "text", "SSR 页面必须按文本取");
    assert.equal(calls[0].dedupeKey, "kw:toplist:list");

    assert.equal(sheets.length, 22, "真实页面 22 条榜单，解析必须全命中");
    assert.deepEqual(
        sheets.slice(0, 3).map((sheet) => sheet.id),
        ["16", "93", "17"],
        "id 必须是 sourceid（详情接口的 bangId），不是 489927 那种自增 id",
    );
    assert.deepEqual(
        sheets.slice(0, 3).map((sheet) => sheet.title),
        ["酷我热歌榜", "酷我飙升榜", "酷我新歌榜"],
        "字段顺序不固定也要取对 name（特色组 pic 在 pub 前）",
    );

    const first = sheets[0];
    assert.equal(first.platform, "kw");
    assert.equal(first.artwork, "https://h5static.kuwo.cn/m/10c87cf6/icon_rank_hot.png", "\\u002F 必须还原成 /");
    assert.equal(first.description, "榜单规则：按综合热度排名，每日更新");
    assert.deepEqual(first.songs, []);
    assert.equal(first.declaredTotal, 0);

    // 曲目区里的 `name:"串味的歌名"` 绝不能顶掉榜单名
    assert.ok(
        sheets.every((sheet) => sheet.title !== "串味的歌名"),
        "曲目区字段必须被切掉，否则会串字段",
    );
    console.log(`  \u2713 [kw-toplist-1] SSR — ${sheets.length} 条、sourceid 作 id`);
});

test("kw-toplist-2. SSR 页面没有榜单数据时返回 []（不抛错）", () => {
    assert.deepEqual(parseKwToplistPage(""), []);
    assert.deepEqual(parseKwToplistPage("<html><body><div id=\"__nuxt\"></div></body></html>"), []);
    // 字段残缺（只有 sourceid，没有 name）也要跳过，不能产出空标题条目
    const broken = buildKwRanklistHtml(["{sourceid:\"16\",intro:\"x\",music_list:[]}"]);
    assert.deepEqual(parseKwToplistPage(broken), []);
    console.log("  \u2713 [kw-toplist-2] 空页/残缺块 — 回 []");
});

/** kw 榜单详情的一页曲目 */
function kwSongs(page: number, count: number) {
    return Array.from({ length: count }, (_, index) => ({
        rid: page * 1000 + index,
        name: `歌 ${page}-${index}`,
        artist: "周杰伦&费玉清",
        album: `专辑 ${page}`,
        albumpic: "http://img1.kuwo.cn/star/albumcover/500/x.jpg",
        duration: 180,
        pic: "http://img1.kuwo.cn/star/albumcover/500/x.jpg",
    }));
}

test("kw-toplist-3. 详情：rid 作 id、album 有值、rn=30、pn 从 1 开始", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("/bang/bang/musicList"),
            handle: () =>
                ok({
                    code: 200,
                    msg: "success",
                    data: { img: "https://img1.kuwo.cn/bang.jpg", num: 50, musicList: kwSongs(1, 30) },
                }),
        },
    ]);
    const adapter = createKwAdapter({ request });
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "kw.getToplistDetail");

    const sheet = await getToplistDetail("16");

    assert.equal(calls[0].params?.bangId, "16", "bangId 必须是 sourceid");
    assert.equal(calls[0].params?.pn, 1, "pn 从 1 开始（不是 0）");
    assert.equal(calls[0].params?.rn, KW_TOPLIST_PAGE_SIZE, "rn 上限 30，传大值会 code:-1");
    assert.equal(calls[0].dedupeKey, "kw:toplist:detail:16:1");

    const first = sheet.songs[0];
    assert.equal(first.platform, "kw");
    assert.equal(first.id, "1000", "id 必须来自 rid");
    assert.equal(first.title, "歌 1-0");
    assert.equal(first.artist, "周杰伦&费玉清");
    assert.deepEqual(first.artists, ["周杰伦", "费玉清"], "& 分隔的多歌手要拆开");
    assert.equal(first.album, "专辑 1", "kw 有专辑名，必须填");
    assert.equal(first.duration, 180);
    assert.ok(first.artwork?.startsWith("https://"), "封面必须 https 化");
    assert.equal(sheet.declaredTotal, 50, "declaredTotal 用 data.num");
    assert.ok(sheet.artwork?.includes("bang.jpg"), "榜单封面用 data.img");
    console.log("  \u2713 [kw-toplist-3] 详情 — rid 作 id、album 有值、pn=1/rn=30");
});

test("kw-toplist-4. 详情翻页：两页 30+30 合成 60 首，且不请求第三页", async () => {
    const pages: number[] = [];
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/bang/bang/musicList"),
            handle: (o) => {
                const page = Number(o.params?.pn);
                pages.push(page);
                return ok({
                    code: 200,
                    data: { num: 60, musicList: kwSongs(page, KW_TOPLIST_PAGE_SIZE) },
                });
            },
        },
    ]);
    const adapter = createKwAdapter({ request });

    const sheet = await requiredMethod(adapter.getToplistDetail, "kw.getToplistDetail")("16");

    assert.deepEqual(pages, [1, 2], "num=60 两页刚好取满，第三页不能打");
    assert.equal(sheet.songCount, 60);
    assert.equal(sheet.songs.length, 60);
    assert.equal(sheet.declaredTotal, 60);
    // 顺序必须是「第一页在前」
    assert.equal(sheet.songs[0].id, "1000");
    assert.equal(sheet.songs[59].id, "2029");
    console.log(`  \u2713 [kw-toplist-4] 翻页 — ${pages.join("/")} 页、${sheet.songCount} 首合并`);
});

test("kw-toplist-5. 详情翻页：某页返回空即停止（不空转到上限）", async () => {
    const pages: number[] = [];
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/bang/bang/musicList"),
            handle: (o) => {
                const page = Number(o.params?.pn);
                pages.push(page);
                // num 声称 100 首，但第二页就空了（榜单其实只有 30 首）
                return ok({
                    code: 200,
                    data: {
                        num: 100,
                        musicList: page === 1 ? kwSongs(1, KW_TOPLIST_PAGE_SIZE) : [],
                    },
                });
            },
        },
    ]);
    const adapter = createKwAdapter({ request });

    const sheet = await requiredMethod(adapter.getToplistDetail, "kw.getToplistDetail")("16");

    assert.deepEqual(pages, [1, 2], "第二页空 → 立即停，不该继续翻");
    assert.ok(pages.length < KW_TOPLIST_MAX_PAGES);
    assert.equal(sheet.songCount, 30);
    console.log(`  \u2713 [kw-toplist-5] 空页收尾 — 只打了 ${pages.length} 页、${sheet.songCount} 首`);
});

test("kw-toplist-6. 详情异常：code≠200 / 抛错 / 非法 id 都回空歌单", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/bang/bang/musicList"),
            // rn 传大了的真实失败形态
            handle: () => ok({ code: -1, msg: "参数错误", data: null }),
        },
    ]);
    const adapter = createKwAdapter({ request });
    const getToplistDetail = requiredMethod(adapter.getToplistDetail, "kw.getToplistDetail");

    const bad = await getToplistDetail("16");
    assert.deepEqual(bad.songs, []);
    assert.equal(bad.songCount, 0);
    assert.equal(bad.title, "酷我榜单 16", "失败也要给可认的标题占位");

    const { request: throwing } = createRequest([]);
    const throwingAdapter = createKwAdapter({ request: throwing });
    assert.deepEqual(
        (await requiredMethod(throwingAdapter.getToplistDetail, "kw.getToplistDetail")("16")).songs,
        [],
    );
    // 空 id 直接回空，不抛 WJ-2001
    assert.deepEqual((await getToplistDetail("")).songs, []);
    console.log("  \u2713 [kw-toplist-6] 异常 — code:-1 / 抛错 / 空 id 全部回空");
});

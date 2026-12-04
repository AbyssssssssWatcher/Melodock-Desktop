/**
 * @file tx 适配器单测（T09/T10）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/tx.test.ts`
 *
 * 重点：JSONP 剥离（含括号歌名）、`id` 必须是 mid、封面由 albummid 拼、搜索 `totalnum` 硬顶。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { createTxAdapter, TX_SEARCH_PAGE_SIZE } from "../tx";
import type { AdapterRequest, IAdapterRequestOptions, IAdapterResponse } from "../../types";

function ok<T>(data: T): IAdapterResponse<unknown> {
    return { data, status: 200, url: "", rawText: "", verdict: "ok", elapsedMs: 1 };
}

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

async function readFixture(name: string): Promise<string> {
    return fs.readFile(path.join(__dirname, "..", "..", "__fixtures__", name), "utf8");
}

test("1. 歌单解析：JSONP 剥离（歌名含括号）、id=mid、封面由 albummid 拼", async () => {
    const raw = await readFixture("tx-playlist.js");
    // 用 platformRequest 解析 JSONP 的行为在 T05 已测；这里直接给已剥离的对象，
    // 同时用 stripJsonp 验证 fixture 本身能被正确剥离（防止 fixture 写坏）
    const { stripJsonp } = await import("@shared/platform-http/main/jsonp");
    const parsed = stripJsonp<Record<string, any>>(raw);

    const { request, calls } = createRequest([
        { match: (o) => o.url.includes("fcg_ucc_getcdinfo_byids_cp"), handle: () => ok(parsed) },
    ]);
    const adapter = createTxAdapter({ request });
    const sheet = await adapter.getSheetDetail("8768409528");

    assert.equal(sheet.title, "我喜欢");
    assert.equal(sheet.declaredTotal, 3);
    assert.equal(sheet.songCount, 3);
    assert.ok(calls[0].params?.new_format === 1, "必须带 new_format=1（新字段名）");

    // id 必须是 mid，不是数字 songid
    assert.equal(sheet.songs[0].id, "000rvzuy0pcw4a");
    assert.notEqual(sheet.songs[0].id, "231340227");

    // 含括号的歌名不能被破坏
    assert.equal(sheet.songs[1].title, "晴天 (Live)");
    assert.equal(sheet.songs[1].album, "叶惠美 (Remastered)");
    assert.equal(sheet.songs[1].artists?.length, 2, "多歌手要保留");

    // 封面由 albummid 拼模板
    assert.equal(
        sheet.songs[0].artwork,
        "https://y.gtimg.cn/music/photo_new/T002R300x300M000003H0tql2E4Wv1.jpg",
    );
    // 时长本来就是秒
    assert.equal(sheet.songs[0].duration, 177);

    // 「我喜欢」没有 pic_mid → 回退 logo，并 https 化
    assert.equal(sheet.artwork, "https://y.gtimg.cn/mediastyle/y/img/cover_love_300.jpg");
    console.log("  \u2713 [1] 歌单解析 — 3 首、id=mid、括号歌名完好、封面模板正确");
});

test("2. 旧格式兼容：songmid/songname/albumname/albummid 也能读出来", async () => {
    const raw = await readFixture("tx-playlist.js");
    const { stripJsonp } = await import("@shared/platform-http/main/jsonp");
    const parsed = stripJsonp<Record<string, any>>(raw);

    const { request } = createRequest([
        { match: (o) => o.url.includes("fcg_ucc_getcdinfo_byids_cp"), handle: () => ok(parsed) },
    ]);
    const adapter = createTxAdapter({ request });
    const sheet = await adapter.getSheetDetail("8768409528");

    const legacy = sheet.songs[2];
    assert.equal(legacy.id, "003KtYhg4frNXC", "旧格式 songmid 也要能取到");
    assert.equal(legacy.title, "枫");
    assert.equal(legacy.album, "十一月的萧邦");
    console.log("  \u2713 [2] 旧格式兼容 — songmid/songname/albumname 均可用");
});

test("3. invalid referer（code:0 + subcode:1）→ 明确报错，不能当空歌单", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("fcg_ucc_getcdinfo_byids_cp"),
            handle: () =>
                ok({ code: 0, subcode: 1, msg: "invalid referer", cdnum: 0, cdlist: [] }),
        },
    ]);
    const adapter = createTxAdapter({ request });

    await assert.rejects(
        () => adapter.getSheetDetail("8768409528"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2002");
            assert.ok(
                /接口拒绝/.test((error as { message: string }).message),
                `文案应提示接口拒绝，实际：${(error as { message: string }).message}`,
            );
            return true;
        },
    );
    console.log("  \u2713 [3] invalid referer — 报 WJ-2002「接口拒绝了本次请求」");
});

test("4. 搜索：n=30 生效、totalnum=999 标记 totalCapped、isEnd 正确", async () => {
    const makeList = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
            mid: `mid-${index}`,
            name: `歌 ${index}`,
            interval: 200,
            singer: [{ name: "周杰伦" }],
            album: { mid: "0024bjiL2aocxT", name: "十一月的萧邦" },
        }));

    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("client_search_cp"),
            handle: () => ok({ code: 0, data: { song: { totalnum: 999, list: makeList(30) } } }),
        },
    ]);
    const adapter = createTxAdapter({ request });

    const result = await adapter.search("周杰伦", 1);
    assert.equal(calls[0].params?.n, TX_SEARCH_PAGE_SIZE);
    assert.equal(calls[0].params?.p, 1);
    assert.equal(result.total, 999);
    assert.equal(result.totalCapped, true, "999 是平台硬顶，必须标记");
    assert.equal(result.isEnd, false);
    assert.equal(result.songs[0].id, "mid-0");
    assert.equal(result.songs[0].duration, 200);
    console.log("  \u2713 [4] 搜索 — n=30、total=999 标记 Capped");
});

test("4b. 搜索：本页少几条（缺 mid 被剔除）时**不许**判 isEnd", async () => {
    /**
     * 回归用例：`isEnd` 曾经写成 `songs.length < pageSize || page * pageSize >= total`，
     * 把「条数比」放在第一个条件位。只要第 1 页回来 29 条（本例是 1 首缺 mid 被剔除），
     * 就会被判 `isEnd: true` —— UI 只显示「没有更多」，用户永远看不到第 2 页，
     * 而 `totalnum` 明明还有 500 首。这是「只能看一页」级别的用户可见故障。
     */
    const list = Array.from({ length: 30 }, (_, index) => ({
        mid: index === 7 ? "" : `mid-${index}`,
        name: `歌 ${index}`,
        interval: 200,
        singer: [{ name: "周杰伦" }],
    }));
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("client_search_cp"),
            handle: () => ok({ code: 0, data: { song: { totalnum: 500, list } } }),
        },
    ]);
    const adapter = createTxAdapter({ request });

    const result = await adapter.search("周杰伦", 1);
    assert.equal(result.songs.length, 29, "缺 mid 的条目应被剔除");
    assert.equal(result.total, 500);
    assert.equal(result.isEnd, false, "本页 29 条但 total=500，绝不能判到底");

    console.log("  \u2713 [4b] 搜索 — 本页 29 条 + total=500 → isEnd=false（不提前到底）");
});

test("5. 单曲链接：parseSheet 返回 kind=song，id 用 mid（验收 4）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("fcg_play_single_song"),
            handle: () =>
                ok({
                    code: 0,
                    data: [
                        {
                            mid: "0039MnYb0qxYhV",
                            name: "晴天",
                            interval: 269,
                            singer: [{ name: "周杰伦" }],
                            album: { mid: "0024bjiL2aocxT", name: "叶惠美" },
                        },
                    ],
                }),
        },
    ]);
    const adapter = createTxAdapter({ request });

    const result = await adapter.parseSheet("https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV");
    assert.equal(result.kind, "song");
    if (result.kind !== "song") {
        return;
    }
    assert.equal(result.song.id, "0039MnYb0qxYhV");
    assert.equal(result.song.platform, "tx");
    assert.equal(result.song.duration, 269);
    console.log(`  \u2713 [5] 单曲解析 — ${result.song.title}（id=mid）`);
});

test("6. 无效链接：抛 IWjError(WJ-2001)", async () => {
    const { request } = createRequest([]);
    const adapter = createTxAdapter({ request });

    for (const bad of [
        "",
        "随便一段文字",
        "https://music.163.com/playlist?id=65330810",
        "https://y.qq.com/n/ryqq/albumDetail/xxx",
        "https://c6.y.qq.com/base/fcgi-bin/u?__=abc",
    ]) {
        await assert.rejects(
            () => adapter.parseSheet(bad),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, "WJ-2001");
                return true;
            },
        );
    }
    console.log("  \u2713 [6] 无效链接 — 5 种输入全部 WJ-2001");
});

test("7. 搜索含括号关键词与歌名时不被 JSONP 破坏（回归）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("client_search_cp"),
            handle: () =>
                ok({
                    code: 0,
                    data: {
                        song: {
                            totalnum: 1,
                            list: [{ mid: "m1", name: "曹操 (Live)", interval: 200, singer: [{ name: "林俊杰" }], album: { mid: "a1", name: "曹操 (Live 版)" } }],
                        },
                    },
                }),
        },
    ]);
    const adapter = createTxAdapter({ request });
    const result = await adapter.search("曹操 (Live)", 1);
    assert.equal(result.songs[0].title, "曹操 (Live)");
    assert.equal(result.songs[0].album, "曹操 (Live 版)");
    console.log("  \u2713 [7] 括号歌名 — 搜索链路完好");
});

// ---------------------------------------------------------------------------
// 歌手搜索的匹配筛（三道筛 + 零重排）—— 网络无关的 fixture 测试
//
// 这一段是**回归锁**，每条都对应一个真实踩过的坑，删改前请先读 `selectTrustworthyArtists`
// 的注释。两次「按 songCount 重排」的尝试都在这里被钉住（玛莎 / Taylor）。
// ---------------------------------------------------------------------------

/** 构造 `client_search_cp?t=9` 的歌手搜索响应 */
function singerSearch(
    rows: Array<{ mid: string; name: string; song?: number; album?: number }>,
): Record<string, unknown> {
    return {
        code: 0,
        subcode: 0,
        data: {
            singer: {
                totalnum: rows.length,
                list: rows.map((row) => ({
                    singerMID: row.mid,
                    singerName: row.name,
                    singerPic: `http://y.gtimg.cn/music/photo_new/T001R150x150M000${row.mid}_1.jpg`,
                    songNum: row.song ?? 0,
                    albumNum: row.album ?? 0,
                })),
            },
        },
    };
}

/** 用一组歌手候选建 adapter（自动挂上 client_search_cp 的假响应） */
function adapterWithSingers(
    rows: Array<{ mid: string; name: string; song?: number; album?: number }>,
) {
    const harness = createRequest([
        {
            match: (o) => o.url.includes("client_search_cp"),
            handle: () => ok(singerSearch(rows)),
        },
    ]);
    return { adapter: createTxAdapter({ request: harness.request }), calls: harness.calls };
}

test("8. searchArtists：同名空壳号（全角空格、1 首）被数量级筛剔除", async () => {
    // 实测 QQ 音乐：真人 473 首；`宇多田\u3000ヒカル`（U+3000 全角空格）只有 1 首，详情接口连
    // getSingerInfo 都没有 —— 若不剔，用户点进去是永远空白的歌手页。
    const { adapter } = adapterWithSingers([
        { mid: "002JptyK0sIn6P", name: "宇多田光 (宇多田ヒカル)", song: 473, album: 63 },
        { mid: "002EYRv00c5FOK", name: "Utada", song: 83, album: 20 },
        { mid: "002WdREu2DmLTQ", name: "宇多田\u3000ヒカル", song: 1, album: 1 },
    ]);
    const artists = await adapter.searchArtists!("宇多田ヒカル", 5);

    assert.deepEqual(
        artists.map((a) => a.name),
        ["宇多田光 (宇多田ヒカル)"],
        "只应留下真人：Utada 不含关键词被方向筛剔除，空壳号被 10% 阈值剔除",
    );
    assert.equal(artists[0].id, "002JptyK0sIn6P");
    console.log("  \u2713 [8] 空壳号剔除 — 1 首的幽灵号没了，真人 473 首留下");
});

test("9. searchArtists：多个完全同名时**保留平台顺序**，不按 songCount 重排（玛莎回归）", async () => {
    // 实测：平台首条是真歌手（5 首），第 2 条是同名幽灵号但报 27 首。
    // 曾经按歌曲数降序排 → 把 27 首的幽灵排第一 → 用户进空页。
    const { adapter } = adapterWithSingers([
        { mid: "000PEyz40m8pWt", name: "玛莎", song: 5, album: 1 },
        { mid: "003RqsFk3GekON", name: "玛莎", song: 27, album: 13 },
        { mid: "000ibCk50EEGDq", name: "玛莎拉", song: 27, album: 3 },
    ]);
    const artists = await adapter.searchArtists!("玛莎", 5);

    assert.equal(artists[0].id, "000PEyz40m8pWt", "必须保持平台顺序，首条是真歌手(5 首)");
    assert.equal(artists[0].songCount, 5);
    console.log("  \u2713 [9] 玛莎 — 平台顺序优先，没有把 27 首的幽灵排上去");
});

test("10. searchArtists：不按 songCount 重排（Taylor 回归，防 James Taylor 抢首条）", async () => {
    // 实测平台顺序：Taylor Swift(1214) 在 James Taylor(1796) 之前。
    // 按歌曲数降序排会选中 James Taylor —— 一个名字都不相等的人。
    const { adapter } = adapterWithSingers([
        { mid: "000qrPik2w6lDr", name: "Taylor Swift", song: 1214, album: 198 },
        { mid: "taylor-mid-00000", name: "Taylor", song: 59, album: 13 },
        { mid: "james-taylor-00", name: "James Taylor", song: 1796, album: 210 },
        { mid: "allan-taylor-00", name: "Allan Taylor", song: 349, album: 40 },
    ]);
    const artists = await adapter.searchArtists!("Taylor", 5);

    assert.equal(artists[0].name, "Taylor Swift", "首条必须是平台第一条，不能是歌曲数最大的");
    assert.ok(
        !artists.some((a) => a.name === "Taylor"),
        "只有 59 首的 `Taylor` 低于阈值(179.6)，应被剔除",
    );
    console.log("  \u2713 [10] Taylor — 平台顺序保住 Taylor Swift");
});

test("11. searchArtists：拼接串含分隔符且无候选整体同名 → 返回空，交给上层拆分", async () => {
    // 实测：平台遇到 `周杰伦 / 杨瑞代` 不报错，只按第一个名字搜（杨瑞代影子都没有）。
    // 若放行，用户以为点进了合作歌手页，实际只看到一个人的歌。
    const { adapter } = adapterWithSingers([
        { mid: "0025NhlN2yWrP4", name: "周杰伦", song: 1013, album: 43 },
        { mid: "00203xA13apUJN", name: "周杰伦战队", song: 3, album: 1 },
        { mid: "002yNuBB2sSFMo", name: "周傑倫", song: 1, album: 1 },
    ]);

    assert.deepEqual(await adapter.searchArtists!("周杰伦 / 杨瑞代", 5), []);
    assert.deepEqual(await adapter.searchArtists!("周杰伦&温岚", 5), []);
    console.log("  \u2713 [11] 拼接串 — 返回空（让上层 splitArtistDisplayNames 拆）");
});

test("12. searchArtists：名字自带分隔符的真实歌手不被拼接串守卫误杀（AC/DC 豁免）", async () => {
    // 守卫的豁免条件：有候选名整体等于关键词就放行 —— `AC/DC` 能整体命中，不该被杀。
    const { adapter } = adapterWithSingers([
        { mid: "0032vFuN45QYoW", name: "AC/DC", song: 552, album: 89 },
        { mid: "004IN6NX48xnty", name: "Brian Johnson (AC/DC成员)", song: 654, album: 40 },
    ]);
    const artists = await adapter.searchArtists!("AC/DC", 5);

    assert.ok(artists.length > 0, "真的乐队不能被守卫清空");
    assert.equal(artists[0].name, "AC/DC", "首条必须是乐队本身，不是主唱");
    console.log("  \u2713 [12] AC/DC — 守卫豁免生效，首条是乐队");
});

test("13. searchArtists：数量级阈值基数取「兼容子集」，不是整个候选池（邱凯伟回归）", async () => {
    // 实测：搜 `邱凯伟` 时池子里混着 `周杰伦(1013 首)` 这种无关大牌。
    // 若拿整池算阈值（1013*10% = 101 首），12 首的真歌手会被错杀 —— 必须在方向筛之后再算。
    const { adapter } = adapterWithSingers([
        { mid: "0001zYTZ0RA3lN", name: "邱凯伟", song: 12, album: 2 },
        { mid: "002U1A1j0hnmta", name: "浪花兄弟", song: 43, album: 5 },
        { mid: "0025NhlN2yWrP4", name: "周杰伦", song: 1013, album: 43 },
        { mid: "002Z462D2amcz9", name: "杨瑞代", song: 47, album: 6 },
    ]);
    const artists = await adapter.searchArtists!("邱凯伟", 5);

    assert.deepEqual(artists.map((a) => a.name), ["邱凯伟"], "名字不含关键词的大牌必须先被剔除");
    assert.equal(artists[0].songCount, 12);
    console.log("  \u2713 [13] 邱凯伟 — 阈值基数只取兼容子集，12 首的真歌手存活");
});

test("14. searchArtists：候选池留余量且在平台上限内（limit 钳制）", async () => {
    const rows = [{ mid: "0025NhlN2yWrP4", name: "周杰伦", song: 1013, album: 43 }];

    const one = adapterWithSingers(rows);
    await one.adapter.searchArtists!("周杰伦", 1);
    assert.ok(
        Number(one.calls[0].params?.n) >= 10,
        "limit=1 时也要多取几条（筛完再截断），否则真人排第 6 位就白降级",
    );

    const many = adapterWithSingers(rows);
    await many.adapter.searchArtists!("周杰伦", 100);
    assert.equal(Number(many.calls[0].params?.n), 30, "候选池不超过平台上限 30");

    const dflt = adapterWithSingers(rows);
    const artists = await dflt.adapter.searchArtists!("周杰伦");
    assert.ok(artists.length <= 5, "默认返回上限 5 条");
    console.log("  \u2713 [14] limit 钳制 — 池子 >=10、<=30，返回 <= limit");
});

test("15. searchArtists：关键词为空/纯空白 → 返回空，不打请求", async () => {
    const { adapter, calls } = adapterWithSingers([
        { mid: "0025NhlN2yWrP4", name: "周杰伦", song: 1013, album: 43 },
    ]);

    assert.deepEqual(await adapter.searchArtists!(""), []);
    assert.deepEqual(await adapter.searchArtists!("   "), []);
    assert.equal(calls.length, 0, "空关键词不该发出任何请求");
    console.log("  \u2713 [15] 空关键词 — 直接空返回，0 请求");
});

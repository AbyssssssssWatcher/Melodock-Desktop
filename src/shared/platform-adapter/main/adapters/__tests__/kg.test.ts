/**
 * @file kg 适配器单测（R4）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/kg.test.ts`
 *
 * 全部**离线**（注入 fetch 桩），不打真实网络。覆盖 spike（`docs/spike-kg-kw-sheet.md`）
 * 里记录的每一个坑：
 * - 分页按 `data.total` 封顶 + 去重
 * - `special/info.songcount` ≠ `special/song.total` → 一律用后者
 * - 伪成功（`HTTP 200 + status:1 + total:0`）
 * - `filename` 多段 `" - "` 与版本标记
 * - 封面补全按 `album_id` 去重 + 失败不影响歌单
 * - 短链给出「复制完整链接」而不是「链接无效」
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    createKgAdapter,
    splitFilename,
    isUnresolvableKgLink,
    KG_SHORT_LINK_MESSAGE,
    normalizeKgArtistId,
    parseKgArtistName,
} from "../kg";
import { getPlatformDisplayName, parseSheetLink, parseUrl } from "../../url-parser";
import type { AdapterRequest, IAdapterRequestOptions, IAdapterResponse } from "../../types";

/** 成功响应包装 */
function ok<T>(data: T): IAdapterResponse<unknown> {
    return { data, status: 200, url: "", rawText: JSON.stringify(data).slice(0, 200), verdict: "ok", elapsedMs: 1 };
}

/** 请求桩：按 `match` 路由，记录全部调用 */
function createRequest(
    routes: Array<{
        name: string;
        match: (options: IAdapterRequestOptions) => boolean;
        handle: (options: IAdapterRequestOptions) => IAdapterResponse<unknown> | Promise<IAdapterResponse<unknown>>;
    }>,
) {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        const route = routes.find((item) => item.match(options));
        if (!route) {
            throw new Error(`未覆盖的请求：${options.url} params=${JSON.stringify(options.params)}`);
        }
        return route.handle(options);
    };
    const countOf = (name: string) =>
        calls.filter((options) => routes.find((item) => item.name === name)?.match(options)).length;
    return { request, calls, countOf };
}

/** 造一首 kg 歌曲（42 字段里只造用得上的几个，其余原样保留在 $raw） */
function makeSong(
    index: number,
    options: { filename?: string; albumId?: string | number | null; hash?: string; duration?: number } = {},
): Record<string, unknown> {
    return {
        hash: options.hash ?? `HASH${String(index).padStart(4, "0")}`,
        filename: options.filename ?? `歌手${index} - 歌名${index}`,
        duration: options.duration ?? 200,
        album_id: options.albumId === undefined ? String(1000 + (index % 2)) : options.albumId,
        album_audio_id: 900000 + index,
        audio_id: 800000 + index,
        privilege: 10,
        pay_type: 3,
        extname: "mp3",
        bitrate: 128,
    };
}

/** 造一次 `special/song` 响应 */
function songPage(songs: Array<Record<string, unknown>>, total: number) {
    return ok({ status: 1, errcode: 0, error: "", data: { total, info: songs } });
}

/** 造一次 `special/info` 响应 */
function specialInfo(overrides: Record<string, unknown> = {}) {
    return ok({
        status: 1,
        data: {
            specialid: 709458,
            specialname: "巧用歌词！让你的英语作文轻松提分",
            songcount: 0,
            imgurl: "http://imge.kugou.com/soft/collection/{size}/20261029/20261029143759492211.jpg",
            nickname: "酷狗星曜榜",
            intro: "精选用心挑选",
            ...overrides,
        },
    });
}

/** 造一次 `album/info` 响应 */
function albumInfo(albumname: string, imgurl: string) {
    return ok({ status: 1, data: { albumname, imgurl, singername: "x" } });
}

/** 匹配器 */
const isSong = (options: IAdapterRequestOptions) => options.url.includes("/special/song");
const isInfo = (options: IAdapterRequestOptions) => options.url.includes("/special/info");
const isAlbum = (options: IAdapterRequestOptions) => options.url.includes("/album/info");

// ──────────────────────────────────────────────────────────────────────────

test("1. 174 首单请求拿全：id=hash、filename 切分、时长=秒、declaredTotal=total", async () => {
    const songs = Array.from({ length: 174 }, (_, index) => makeSong(index));
    const { request, calls, countOf } = createRequest([
        { name: "song", match: isSong, handle: () => songPage(songs, 174) },
        { name: "info", match: isInfo, handle: () => specialInfo({ songcount: 174 }) },
    ]);
    const adapter = createKgAdapter({ request, enrichAlbums: false });
    const sheet = await adapter.getSheetDetail("709458");

    assert.equal(sheet.platform, "kg");
    assert.equal(sheet.title, "巧用歌词！让你的英语作文轻松提分");
    assert.equal(sheet.creator, "酷狗星曜榜");
    assert.equal(sheet.description, "精选用心挑选");
    assert.equal(sheet.declaredTotal, 174);
    assert.equal(sheet.songCount, 174);
    assert.equal(sheet.degraded, false);

    // 174 < pagesize(300) → 只需一次曲目请求；关掉补全 → 不应有 album/info
    assert.equal(countOf("song"), 1, "174 首不应分页");
    assert.equal(countOf("album"), 0, "enrichAlbums=false 时不应请求专辑");

    // 歌单封面：{size} → 240 且 https
    assert.equal(
        sheet.artwork,
        "https://imge.kugou.com/soft/collection/240/20261029/20261029143759492211.jpg",
    );

    const first = sheet.songs[0];
    assert.equal(first.id, "HASH0000", "id 必须是 hash（落雪脚本的缓存键）");
    assert.equal(first.title, "歌名0");
    assert.equal(first.artist, "歌手0");
    assert.deepEqual(first.artists, ["歌手0"]);
    assert.equal(first.duration, 200, "kg 的 duration 本身就是秒");
    assert.equal(first.albumId, "1000");
    assert.equal(first.artwork, undefined, "未补全时封面留空，由 UI 占位");
    assert.equal((first.$raw as Record<string, unknown>).privilege, 10, "$raw 要保留原始 42 字段");

    // 参数正确性
    const songCall = calls.find(isSong);
    assert.ok(songCall, "必须发过一次 special/song 请求");
    assert.equal(songCall.params?.specialid, "709458");
    assert.equal(songCall.params?.pagesize, 300);
    assert.equal(songCall.params?.page, 1);
    // 关键：必须走 http（https 的证书 altname 不匹配，会 TLS 失败）
    assert.equal(songCall.url, "http://mobilecdn.kugou.com/api/v3/special/song");

    console.log(`  \u2713 [1] 174 首单请求 — declaredTotal=${sheet.declaredTotal}、id=hash、封面 {size}→240`);
});

test("2. 分页拼接：pagesize=100 时 174 首 = 2 页，按 total 封顶且去重", async () => {
    const all = Array.from({ length: 174 }, (_, index) => makeSong(index));
    const { request, calls } = createRequest([
        {
            name: "song",
            match: isSong,
            handle: (options) => {
                const page = Number(options.params?.page);
                const size = Number(options.params?.pagesize);
                const start = (page - 1) * size;
                return songPage(all.slice(start, start + size), 174);
            },
        },
        { name: "info", match: isInfo, handle: () => specialInfo() },
    ]);
    const adapter = createKgAdapter({ request, enrichAlbums: false, songPageSize: 100 });
    const sheet = await adapter.getSheetDetail("709458");

    const songCalls = calls.filter(isSong);
    assert.equal(songCalls.length, 2, "174/100 应为 2 页");
    assert.deepEqual(
        songCalls.map((call) => call.params?.page),
        [1, 2],
    );
    assert.equal(sheet.songCount, 174);
    assert.equal(new Set(sheet.songs.map((song) => song.id)).size, 174, "不能有重复");
    assert.equal(sheet.songs[0].id, "HASH0000");
    assert.equal(sheet.songs[173].id, "HASH0173", "顺序必须与平台返回一致");

    console.log(
        "  \u2713 [2] 分页拼接 — 2 页 100+74=174，去重后 174，顺序保持",
    );
});

test("3. songcount ≠ total：一律用 special/song.total（不许出现 191/187）", async () => {
    const songs = Array.from({ length: 187 }, (_, index) => makeSong(index));
    const { request } = createRequest([
        { name: "song", match: isSong, handle: () => songPage(songs, 187) },
        // 平台自称 191，实际能给 187（差 4 首为版权失效曲）
        { name: "info", match: isInfo, handle: () => specialInfo({ specialname: "《音乐缘计划》纯享合集", songcount: 191 }) },
    ]);
    const adapter = createKgAdapter({ request, enrichAlbums: false });
    const sheet = await adapter.getSheetDetail("7871573");

    assert.equal(sheet.declaredTotal, 187, "必须用 special/song.total，不能用 songcount=191");
    assert.equal(sheet.songCount, 187);
    assert.ok(sheet.declaredTotal >= sheet.songCount, "声明总数不得小于实拿数");

    console.log(`  \u2713 [3] songcount=191 vs total=187 — declaredTotal=${sheet.declaredTotal}`);
});

test("4. 伪成功（HTTP 200 + status:1 + total:0）→ WJ-2003，且不能返回空歌单", async () => {
    const { request } = createRequest([
        { name: "song", match: isSong, handle: () => songPage([], 0) },
        { name: "info", match: isInfo, handle: () => ok({ status: 1, data: null }) },
    ]);
    const adapter = createKgAdapter({ request });

    await assert.rejects(
        () => adapter.getSheetDetail("999999999"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2003", "结果为空用 WJ-2003");
            assert.ok(
                /不存在|已删除|没有歌曲/.test((error as { message: string }).message),
                `文案应说明歌单没了，实际：${(error as { message: string }).message}`,
            );
            return true;
        },
    );
    console.log("  \u2713 [4] 伪成功 — WJ-2003「歌单不存在、已删除，或者里面没有歌曲」");
});

test("5. status=0（参数不合法）→ WJ-2002，不能当成空歌单", async () => {
    const { request } = createRequest([
        { name: "song", match: isSong, handle: () => ok({ status: 0, errcode: 0, error: "参数不合法", data: null }) },
        { name: "info", match: isInfo, handle: () => specialInfo() },
    ]);
    const adapter = createKgAdapter({ request });

    await assert.rejects(
        () => adapter.getSheetDetail("0"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2002");
            return true;
        },
    );
    console.log("  \u2713 [5] status=0 — WJ-2002（HTTP 200 也无法区分，必须看 status）");
});

test("6. filename 切分：多段 ` - ` 与版本标记（方案 ②）", async () => {
    const cases: Array<[string, string, string]> = [
        ["马嘉祺 - 唯我论者的独白", "马嘉祺", "唯我论者的独白"],
        // 歌名里再带 " - " → 后半段整段还给歌名
        ["周杰伦 - 晴天 - Live", "周杰伦", "晴天 - Live"],
        // 只有一段是版本标记 → 说明这刀切错了，整串当歌名
        ["晴天 - Live", "", "晴天 - Live"],
        ["晴天 - (伴奏)", "", "晴天 - (伴奏)"],
        ["某歌 - Remix", "", "某歌 - Remix"],
        // 没有分隔符（纯音乐 / 只有歌名）
        ["纯音乐", "", "纯音乐"],
        ["", "", ""],
    ];
    for (const [input, artist, title] of cases) {
        const actual = splitFilename(input);
        assert.deepEqual(actual, { artist, title }, `切分错误：${JSON.stringify(input)}`);
    }

    // 通过完整链路再验一次（确保 mapSong 用的是同一套）
    const { request } = createRequest([
        {
            name: "song",
            match: isSong,
            handle: () =>
                songPage(
                    [
                        makeSong(1, { filename: "周杰伦 - 晴天 - Live" }),
                        makeSong(2, { filename: "晴天 - Live" }),
                    ],
                    2,
                ),
        },
        { name: "info", match: isInfo, handle: () => specialInfo() },
    ]);
    const adapter = createKgAdapter({ request, enrichAlbums: false });
    const sheet = await adapter.getSheetDetail("709458");
    assert.equal(sheet.songs[0].artist, "周杰伦");
    assert.equal(sheet.songs[0].title, "晴天 - Live");
    assert.equal(sheet.songs[1].artist, "");
    assert.equal(sheet.songs[1].title, "晴天 - Live");
    assert.deepEqual(sheet.songs[1].artists, [], "空歌手给空数组，不能塞空字符串");

    console.log("  \u2713 [6] filename 切分 — 7 种形态全部正确，版本标记并回歌名");
});

test("7. 封面补全：按 album_id 去重（7 首 → 2 个专辑）、240 尺寸、失败不影响歌单", async () => {
    const songs = [
        makeSong(1, { albumId: "101" }),
        makeSong(2, { albumId: "101" }),
        makeSong(3, { albumId: "101" }),
        makeSong(4, { albumId: "102" }),
        makeSong(5, { albumId: "102" }),
        makeSong(6, { albumId: null }),
        makeSong(7, { albumId: "0" }),
    ];
    const { request, calls } = createRequest([
        { name: "song", match: isSong, handle: () => songPage(songs, 7) },
        { name: "info", match: isInfo, handle: () => specialInfo() },
        {
            name: "album",
            match: isAlbum,
            handle: (options) => {
                const albumId = String(options.params?.albumid);
                if (albumId === "101") {
                    return albumInfo("心室", "http://imge.kugou.com/stdmusic/{size}/20260906/20260906152641578811.jpg");
                }
                // 102 模拟单个专辑查不到（不能让整张歌单失败）
                throw new Error("模拟专辑接口超时");
            },
        },
    ]);
    const adapter = createKgAdapter({ request });
    const sheet = await adapter.getSheetDetail("709458");

    const albumCalls = calls.filter(isAlbum);
    assert.equal(albumCalls.length, 2, "7 首里只有 101/102 两个 distinct album_id，不能一首一请求");
    assert.deepEqual(
        albumCalls.map((call) => String(call.params?.albumid)).sort(),
        ["101", "102"],
    );

    assert.equal(sheet.songCount, 7, "专辑接口失败不能导致歌单失败");
    assert.equal(sheet.songs[0].album, "心室");
    assert.equal(
        sheet.songs[0].artwork,
        "https://imge.kugou.com/stdmusic/240/20260906/20260906152641578811.jpg",
    );
    assert.equal(sheet.songs[0].albumId, "101");
    assert.equal(sheet.songs[0].artwork, sheet.songs[2].artwork, "同专辑复用同一封面");
    // 102 查不到 → 留空，不抛错
    assert.equal(sheet.songs[3].artwork, undefined);
    assert.equal(sheet.songs[3].album, undefined);
    // album_id 为 null / 0 的歌曲不参与补全
    assert.equal(sheet.songs[5].albumId, undefined);
    assert.equal(sheet.songs[6].albumId, undefined);

    console.log("  \u2713 [7] 封面补全 — 7 首 → 2 次请求，失败降级不中断，240+https");
});

test("8. 专辑缓存跨请求复用：再次解析同一歌单不再请求 album/info", async () => {
    const songs = [makeSong(1, { albumId: "101" }), makeSong(2, { albumId: "101" })];
    const { request, calls } = createRequest([
        { name: "song", match: isSong, handle: () => songPage(songs, 2) },
        { name: "info", match: isInfo, handle: () => specialInfo() },
        {
            name: "album",
            match: isAlbum,
            handle: () => albumInfo("心室", "http://imge.kugou.com/stdmusic/{size}/a.jpg"),
        },
    ]);
    const adapter = createKgAdapter({ request });

    await adapter.getSheetDetail("709458");
    const firstRound = calls.filter(isAlbum).length;
    await adapter.getSheetDetail("709458");
    const secondRound = calls.filter(isAlbum).length;

    assert.equal(firstRound, 1);
    assert.equal(secondRound, 1, "第二轮必须命中实例内缓存，不能再打接口");

    console.log("  \u2713 [8] 专辑缓存 — 二次解析 0 次额外请求");
});

test("9. 短链 / 分享页 → 明确报错，不许报「链接无效」", async () => {
    const { request } = createRequest([]);
    const adapter = createKgAdapter({ request });

    // T36：空壳分享页是「平台不支持这么拿」→ WJ-2004（不是 WJ-2001「链接无效」）
    await assert.rejects(
        () =>
            adapter.parseSheet(
                "https://activity.kugou.com/share/v-a00a45b0/index.html?u=2170085590&specialid=-2147483648&global_specialid=collection_3_2170085590_73_0&cType=0",
            ),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2004", "空壳分享页必须报 WJ-2004");
            assert.notEqual((error as { code?: string }).code, "WJ-2001", "不许报「链接无效」");
            assert.ok(/复制完整歌单链接/.test((error as { message: string }).message));
            return true;
        },
    );

    // 短链本身展开不出东西 → WJ-2005（短链不可用）
    for (const bad of [
        "https://t1.kugou.com/5hhxx6eEuV2",
        "分享自酷狗音乐 https://t1.kugou.com/5hhxx6eEuV2 快听",
    ]) {
        await assert.rejects(
            () => adapter.parseSheet(bad),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, "WJ-2005", `短链用 WJ-2005：${bad}`);
                assert.equal((error as { message: string }).message, KG_SHORT_LINK_MESSAGE);
                assert.ok(/复制完整歌单链接/.test((error as { message: string }).message));
                return true;
            },
        );
    }
    assert.equal(isUnresolvableKgLink("https://t1.kugou.com/abc"), true);
    assert.equal(isUnresolvableKgLink("https://www.kugou.com/yy/special/single/709458.html"), false);

    console.log("  \u2713 [9] 短链 WJ-2005 / 空壳页 WJ-2004，均含「复制完整歌单链接」");
});

test("10. 单曲链接（mixsong）→ WJ-2004 明确报错，不当歌单解析", async () => {
    const { request, calls } = createRequest([]);
    const adapter = createKgAdapter({ request });

    // parseUrl 必须把它识别成 song（是个 hex id，绝不能当 specialid 去请求）
    const parsed = parseUrl("https://www.kugou.com/mixsong/76e919b3.html");
    assert.equal(parsed.platform, "kg");
    assert.equal(parsed.kind, "song");
    assert.equal(parsed.sheetId, "76e919b3");

    await assert.rejects(
        () => adapter.parseSheet("https://www.kugou.com/mixsong/76e919b3.html"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2004");
            assert.ok(/单曲链接暂不支持导入/.test((error as { message: string }).message));
            return true;
        },
    );
    assert.equal(calls.length, 0, "单曲链接不应发出任何请求");
    assert.equal(adapter.parseSongId("https://www.kugou.com/mixsong/76e919b3.html"), "76e919b3");

    console.log("  \u2713 [10] mixsong — kind=song + WJ-2004，零请求");
});

test("11. parseUrl：酷狗歌单链接（含分享文本）识别正确", async () => {
    const sheetUrl = "https://www.kugou.com/yy/special/single/709458.html";
    const parsed = parseUrl(sheetUrl);
    assert.equal(parsed.platform, "kg");
    assert.equal(parsed.kind, "sheet");
    assert.equal(parsed.sheetId, "709458");
    assert.equal(parsed.needsResolve, false);

    // 分享文本里夹中文与查询参数
    const fromText = parseSheetLink(
        "分享自酷狗音乐：巧用歌词 https://www.kugou.com/yy/special/single/709458.html?sharefrom=wx 好听",
    );
    assert.equal(fromText.platform, "kg");
    assert.equal(fromText.sheetId, "709458");

    // 酷狗首页：认出平台但没有 id（交给适配器给具体文案）
    const home = parseUrl("https://www.kugou.com/");
    assert.equal(home.platform, "kg");
    assert.equal(home.sheetId, null);

    assert.equal(getPlatformDisplayName("kg"), "酷狗音乐");

    console.log("  \u2713 [11] parseUrl — special/single、分享文本、首页三态均正确");
});

test("12. 非酷狗链接 → WJ-2001；空输入也不崩", async () => {
    const { request } = createRequest([]);
    const adapter = createKgAdapter({ request });

    for (const bad of ["", "随便一段文字", "https://music.163.com/playlist?id=65330810", "https://y.qq.com/n/ryqq/playlist/8768409528"]) {
        await assert.rejects(
            () => adapter.parseSheet(bad),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, "WJ-2001");
                return true;
            },
        );
    }
    console.log("  \u2713 [12] 非酷狗链接 — 4 种输入全部 WJ-2001");
});

test("13. search 走 search/song：status 判成败 + pagesize 钳 30 + 自带封面", async () => {
    const calls: Array<Record<string, unknown>> = [];
    /** 真实的 `search/song` 条目：`songname`/`singername`/`album_name` 直给，封面在 `trans_param.union_cover` 模板里 */
    const body = {
        status: 1,
        errcode: 0,
        data: {
            total: 480,
            info: [
                {
                    hash: "1f7e7659b9fff4fb6f71562a61bbc25f",
                    songname: "发如雪",
                    singername: "周杰伦",
                    album_name: "十一月的萧邦",
                    album_id: "958909",
                    duration: 299,
                    filename: "周杰伦 - 发如雪",
                    trans_param: {
                        union_cover: "http://imge.kugou.com/stdmusic/{size}/20250125/20250125121901851911.jpg",
                    },
                },
                // 没有 cover、没有 hash 的脏条目：前者要被补，后者要被剔除
                {
                    hash: "b3a52a7a958bf0aed0ebfba2e9a818b7",
                    songname: "晴天",
                    singername: "周杰伦",
                    album_name: "叶惠美",
                    album_id: "966846",
                    duration: 269,
                },
                { songname: "没有 hash 的歌" },
            ],
        },
    };
    const request: AdapterRequest = async (options) => {
        calls.push({ url: options.url, params: options.params });
        return {
            data: body,
            status: 200,
            url: "http://mobilecdn.kugou.com/api/v3/search/song",
            rawText: JSON.stringify(body),
            verdict: "ok",
        };
    };
    const adapter = createKgAdapter({ request });

    // 传 100：必须被钳到 30（平台硬顶，传多了只会静默少给）
    const page = await adapter.search("周杰伦", 1);
    assert.ok(page, "kg 现在有歌曲搜索能力，不该再返回 null");
    assert.equal((calls[0].params as Record<string, unknown>).pagesize, 30);
    assert.equal((calls[0].params as Record<string, unknown>).page, 1);
    assert.equal(page.pageSize, 30);
    assert.equal(page.total, 480);
    assert.equal(page.isEnd, false);

    // 没有 hash 的条目被剔除
    assert.equal(page.songs.length, 2);
    const first = page.songs[0];
    assert.equal(first.id, "1f7e7659b9fff4fb6f71562a61bbc25f");
    assert.equal(first.title, "发如雪");
    assert.equal(first.artist, "周杰伦");
    assert.equal(first.album, "十一月的萧邦");
    assert.equal(first.albumId, "958909");
    assert.equal(first.duration, 299);
    // `{size}` 占位符要换成实际尺寸并 https 化
    assert.equal(
        first.artwork,
        "https://imge.kugou.com/stdmusic/240/20250125/20250125121901851911.jpg",
    );
    // 这一条本身没有 cover → await 不到，交给 hydrateSearchCovers
    assert.equal(page.songs[1].artwork, undefined);

    console.log("  \u2713 [13] search — status 判成败、pagesize 钳 30、歌名/歌手/封面映射正确");
});

test("13b. search 失败（status !== 1）→ 空页且 isEnd:true（不抛错）", async () => {
    const body = { status: 0, errcode: 0, error: "参数错误", data: { total: 0, info: [] as unknown[] } };
    const request: AdapterRequest = async () => ({
        data: body,
        status: 200,
        url: "http://mobilecdn.kugou.com/api/v3/search/song",
        rawText: JSON.stringify(body),
        verdict: "ok",
    });
    const adapter = createKgAdapter({ request });
    const page = await adapter.search("周杰伦", 1);
    assert.ok(page, "不该返回 null");
    assert.deepEqual(page.songs, []);
    assert.equal(page.isEnd, true);
    assert.equal(page.total, 0);
});

test("13c. hydrateSearchCovers 只补缺封面的（album/info，按 albumId 去重）", async () => {
    const albumCalls: string[] = [];
    const request: AdapterRequest = async (options) => {
        if (String(options.url).includes("/album/info")) {
            const albumId = String((options.params as Record<string, unknown>).albumid ?? "");
            albumCalls.push(albumId);
            const body = {
                status: 1,
                errcode: 0,
                data: {
                    albumname: `专辑${albumId}`,
                    imgurl: `http://imge.kugou.com/stdmusic/{size}/20250101/${albumId}.jpg`,
                },
            };
            return {
                data: body,
                status: 200,
                url: "http://mobilecdn.kugou.com/api/v3/album/info",
                rawText: JSON.stringify(body),
                verdict: "ok",
            };
        }
        throw new Error(`未预期的请求：${options.url}`);
    };
    const adapter = createKgAdapter({ request });

    const hydrated = await adapter.hydrateSearchCovers([
        { platform: "kg", id: "a", title: "A", artist: "X", duration: 1, albumId: "111" },
        { platform: "kg", id: "b", title: "B", artist: "X", duration: 1, albumId: "111" },
        { platform: "kg", id: "c", title: "C", artist: "X", duration: 1, albumId: "222" },
        // 已有封面：不该触发请求
        {
            platform: "kg",
            id: "d",
            title: "D",
            artist: "X",
            duration: 1,
            albumId: "333",
            artwork: "https://already/has.jpg",
        },
    ]);

    // 去重后只请求两个专辑（111 / 222）
    assert.deepEqual(albumCalls.sort(), ["111", "222"]);
    assert.equal(hydrated[0].artwork, "https://imge.kugou.com/stdmusic/240/20250101/111.jpg");
    assert.equal(hydrated[1].artwork, "https://imge.kugou.com/stdmusic/240/20250101/111.jpg");
    assert.equal(hydrated[2].artwork, "https://imge.kugou.com/stdmusic/240/20250101/222.jpg");
    // 已有封面保持原样
    assert.equal(hydrated[3].artwork, "https://already/has.jpg");
    // 补到的专辑名只在原本没有时才回填
    assert.equal(hydrated[0].album, "专辑111");
});

// ──────────────────────────────────────────────────────────────────────────
// 歌单详情的三条取数路径（2026-11-18 真网络实测后重写）
// ──────────────────────────────────────────────────────────────────────────

/** 造一条 `pubsongs` / `v4` 的「库曲目」 */
function makeLibrarySong(index: number, over: Record<string, unknown> = {}) {
    return {
        hash: `LIBHASH${index}`,
        name: `库歌手${index} - 库歌名${index}`,
        timelen: 268000 + index * 1000,
        album_id: 9000 + index,
        cover: `http://imge.kugou.com/stdmusic/{size}/20250101/lib${index}.jpg`,
        albuminfo: { id: 9000 + index, name: `库专辑${index}` },
        ...over,
    };
}

const isLibrary = (options: IAdapterRequestOptions) => options.url.includes("get_other_list_file_nofilt");
const isCloudSongs = (options: IAdapterRequestOptions) => options.url.includes("/v4/get_list_all_file");
const isCloudList = (options: IAdapterRequestOptions) => options.url.includes("/v7/get_all_list");

test("14. 库曲目优先：有 global_specialid 时一次 pubsongs 拿全，自带封面/专辑/时长且不再补专辑", async () => {
    const librarySongs = [
        makeLibrarySong(0),
        // v4 的 name 带扩展名（实测 "李荣浩 - 模特.mp3"），扩展名必须剥掉
        makeLibrarySong(1, { name: "李荣浩 - 模特.mp3" }),
    ];
    const { request, calls, countOf } = createRequest([
        {
            name: "info",
            match: isInfo,
            handle: () => specialInfo({ global_specialid: "collection_3_520033111_104_0", songcount: 2 }),
        },
        {
            name: "library",
            match: isLibrary,
            handle: () => ok({ status: 1, data: { count: 2, songs: librarySongs } }),
        },
        { name: "song", match: isSong, handle: () => songPage([], 0) },
    ]);
    const adapter = createKgAdapter({ request });

    const sheet = await adapter.getSheetDetail("8268942");

    assert.equal(countOf("song"), 0, "有 global_specialid 时不应再打 special/song");
    assert.equal(countOf("album"), 0, "库曲目自带封面，不应再补专辑");
    assert.equal(sheet.songCount, 2);
    assert.equal(sheet.declaredTotal, 2, "declaredTotal 用实际可播曲目数（不用 count 的条目口径）");

    // 请求口径：begin_idx 分页 + 300/页 + 不带 x-router（带了会 404）
    const libraryCall = calls.find(isLibrary);
    assert.ok(libraryCall, "必须请求 pubsongs 库曲目接口");
    assert.equal(libraryCall.url, "https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt");
    assert.equal(libraryCall.params?.global_collection_id, "collection_3_520033111_104_0");
    assert.equal(libraryCall.params?.begin_idx, "0");
    assert.equal(libraryCall.params?.pagesize, "300", "库曲目按 300/页翻");
    assert.equal(libraryCall.headers?.["x-router"], undefined, "带 x-router 会 404");

    const [first, second] = sheet.songs;
    assert.equal(first.id, "LIBHASH0");
    assert.equal(first.title, "库歌名0");
    assert.equal(first.artist, "库歌手0");
    assert.equal(first.album, "库专辑0");
    assert.equal(first.albumId, "9000");
    assert.equal(first.artwork, "https://imge.kugou.com/stdmusic/240/20250101/lib0.jpg");
    assert.equal(first.duration, 268, "timelen 是毫秒，要换成秒");
    assert.equal(second.title, "模特", ".mp3 扩展名必须剥掉");
    assert.equal(second.artist, "李荣浩");

    console.log("  \u2713 [14] 库曲目路径 — 0 次专辑补全，封面/专辑/时长齐全");
});

test("15. 库曲目接口失败 → 自动回落 special/song + 专辑补全（老路径不变）", async () => {
    const songs = [makeSong(0), makeSong(1)];
    const { request, countOf } = createRequest([
        {
            name: "info",
            match: isInfo,
            handle: () => specialInfo({ global_specialid: "collection_3_1_2_0", songcount: 2 }),
        },
        { name: "library", match: isLibrary, handle: () => ok({ status: 0, error_code: 20010, data: {} }) },
        { name: "song", match: isSong, handle: () => songPage(songs, 2) },
        { name: "album", match: isAlbum, handle: (options) => albumInfo(`专辑${options.params?.albumid}`, "http://imge.kugou.com/stdmusic/{size}/a.jpg") },
    ]);
    const adapter = createKgAdapter({ request });

    const sheet = await adapter.getSheetDetail("709458");

    assert.equal(countOf("song"), 1, "库曲目失败后必须回落到 special/song");
    assert.equal(sheet.songCount, 2);
    assert.equal(sheet.declaredTotal, 2, "老路径仍用 special/song.total");
    assert.ok(sheet.songs[0].artwork, "老路径仍然补专辑封面");

    console.log("  \u2713 [15] 库曲目失败回落 — special/song 老路径保持原样");
});

test("16. 账号云列表（listid）：specialid 查不到时按 listid 走 v4 取曲目", async () => {
    const cloudEntry = {
        listid: 3,
        name: "盐酸测试歌单3",
        count: 67,
        type: 0,
        pic: "http://imge.kugou.com/stdmusic/{size}/cloud.jpg",
        list_create_username: "测试用户",
        global_collection_id: "collection_3_42_3_0",
    };
    const { request, calls, countOf } = createRequest([
        // special/info 查不到这个 id（云列表 id 不在 specialid 空间）
        { name: "info", match: isInfo, handle: () => ok({ status: 1, data: null }) },
        // special/song 回「伪成功」的空页
        { name: "song", match: isSong, handle: () => songPage([], 0) },
        { name: "cloudlist", match: isCloudList, handle: () => ok({ status: 1, data: { info: [cloudEntry] } }) },
        {
            name: "cloudsongs",
            match: isCloudSongs,
            handle: () =>
                ok({
                    status: 1,
                    data: { count: 2, info: [makeLibrarySong(0), makeLibrarySong(1)] },
                }),
        },
    ]);
    const adapter = createKgAdapter({
        request,
        cookieProvider: async () => "token=t1; userid=42",
    });

    const sheet = await adapter.getSheetDetail("3");

    assert.equal(countOf("cloudlist"), 1, "必须先在云列表里确认 listid 属于本账号");
    assert.equal(countOf("cloudsongs"), 1, "曲目走 v4/get_list_all_file");
    assert.equal(sheet.title, "盐酸测试歌单3");
    assert.equal(sheet.creator, "测试用户");
    assert.equal(sheet.artwork, "https://imge.kugou.com/stdmusic/240/cloud.jpg");
    assert.equal(sheet.songCount, 2);
    assert.equal(sheet.songs[0].title, "库歌名0");
    assert.ok(sheet.songs[0].artwork?.startsWith("https://"), "云列表曲目同样自带封面");

    const cloudCall = calls.find(isCloudSongs);
    assert.ok(cloudCall);
    assert.equal(cloudCall.method, "POST");
    assert.equal(cloudCall.headers?.["x-router"], "cloudlist.service.kugou.com", "云列表曲目必须走 cloudlist 路由");
    assert.equal(JSON.parse(String(cloudCall.body)).listid, 3);
    assert.equal(JSON.parse(String(cloudCall.body)).userid, 42);
    assert.ok(cloudCall.params?.signature, "签名参数必须进查询串");

    console.log("  \u2713 [16] 云列表路径 — listid → v4 曲目，标题/封面/曲目齐全");
});

test("17. 云列表里的专辑/官方合集（type=1）不能当歌单打开", async () => {
    const albumEntry = {
        listid: 6,
        name: "《黑神话:悟空》原声带 OST",
        count: 50,
        type: 1,
        source: 1,
        global_collection_id: "collection_3_42_6_0",
    };
    const { request, countOf } = createRequest([
        { name: "info", match: isInfo, handle: () => ok({ status: 1, data: null }) },
        { name: "song", match: isSong, handle: () => songPage([], 0) },
        { name: "cloudlist", match: isCloudList, handle: () => ok({ status: 1, data: { info: [albumEntry] } }) },
    ]);
    const adapter = createKgAdapter({ request, cookieProvider: async () => "token=t1; userid=42" });

    await assert.rejects(
        () => adapter.getSheetDetail("6"),
        (error: Error & { code?: string }) => {
            assert.equal(error.code, "WJ-2003");
            assert.match(error.message, /专辑|合集/);
            return true;
        },
    );

    assert.equal(countOf("cloudsongs"), 0, "专辑/合集不该去拉云列表曲目");

    console.log("  \u2713 [17] type=1 专辑/合集 — 不按歌单打开（不产出坏卡）");
});

test("18. searchAlbums 走 search/album：pagesize 钳 30、songcount 取条目自带、空壳剔除", async () => {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        const page = Number((options.params as Record<string, unknown>).page);
        const info =
            page === 1
                ? [
                      {
                          albumid: 966846,
                          albumname: "叶惠美",
                          singername: "周杰伦",
                          // ⚠️ 曲目数只能来自搜索条目（album/info.songcount 恒 0）
                          songcount: 11,
                          imgurl: "http://imge.kugou.com/stdmusic/{size}/20250125/yehuimei.jpg",
                      },
                      { albumid: 958909, albumname: "十一月的萧邦", singername: "周杰伦", songcount: 12 },
                      // 空壳：缺 albumid / 缺 albumname 各一条
                      { albumname: "没有 id", songcount: 3 },
                      { albumid: 1234, songcount: 4 },
                  ]
                : [];
        return ok({ status: 1, errcode: 0, data: { total: 32, info } });
    };
    const adapter = createKgAdapter({ request });

    // 传 100：平台硬顶 30，必须被钳到 30
    const first = await adapter.searchAlbums!("周杰伦", 1, 100);
    assert.equal(calls[0].url, "http://mobilecdn.kugou.com/api/v3/search/album");
    const params = calls[0].params as Record<string, unknown>;
    assert.equal(params.keyword, "周杰伦");
    assert.equal(params.page, 1);
    assert.equal(params.pagesize, 30);
    assert.equal(first.total, 32);
    assert.equal(first.isEnd, false);
    assert.equal(first.items.length, 2, "缺 albumid / 缺 albumname 的空壳必须剔除");

    const head = first.items[0];
    assert.equal(head.platform, "kg");
    assert.equal(head.id, "966846", "id 口径 = albumid");
    assert.equal(head.title, "叶惠美");
    assert.equal(head.artist, "周杰伦");
    // `{size}` 替换 + https 化
    assert.equal(head.artwork, "https://imge.kugou.com/stdmusic/240/20250125/yehuimei.jpg");
    assert.equal(head.songCount, 11, "songcount 取搜索条目自带值，不是 0");
    assert.equal(first.items[1].songCount, 12);

    // 调用方要得更少 → 按调用方给的条数请求；空页 → isEnd
    const second = await adapter.searchAlbums!("周杰伦", 2, 8);
    assert.equal((calls[1].params as Record<string, unknown>).pagesize, 8);
    assert.equal((calls[1].params as Record<string, unknown>).page, 2);
    assert.equal(second.items.length, 0);
    assert.equal(second.isEnd, true);

    console.log("  \u2713 [18] searchAlbums — albumid 口径、songcount 取条目、pagesize 钳 30");
});

test("19. searchSheets 走 search/special：id=specialid、nickname 映射成 creator", async () => {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        return ok({
            status: 1,
            errcode: 0,
            data: {
                total: 300,
                info: [
                    {
                        specialid: 520033111,
                        specialname: "压力释放",
                        nickname: "小酷",
                        songcount: 262,
                        playcount: 123456,
                        imgurl: "https://imgessl.kugou.com/soft/collection/{size}/20251125/pressure.jpg",
                    },
                    // 空壳：缺 specialid / 缺 specialname
                    { specialname: "没有 id 的歌单" },
                    { specialid: 1 },
                ],
            },
        });
    };
    const adapter = createKgAdapter({ request });

    const page = await adapter.searchSheets!("周杰伦", 1, 60);
    assert.equal(calls[0].url, "http://mobilecdn.kugou.com/api/v3/search/special");
    const params = calls[0].params as Record<string, unknown>;
    assert.equal(params.keyword, "周杰伦");
    assert.equal(params.page, 1);
    assert.equal(params.pagesize, 30, "search/special 的 pagesize 同样硬顶 30");
    assert.equal(page.total, 300);
    assert.equal(page.isEnd, false);
    assert.equal(page.items.length, 1, "缺 specialid / 缺 specialname 的空壳必须剔除");

    const sheet = page.items[0];
    assert.equal(sheet.platform, "kg");
    assert.equal(sheet.id, "520033111", "id 口径 = specialid（可直接拼歌单详情路由）");
    assert.equal(sheet.title, "压力释放");
    // 搜索接口的创建者在 `nickname`，广场映射认的是 `username`
    assert.equal(sheet.creator, "小酷");
    assert.equal(sheet.artwork, "https://imgessl.kugou.com/soft/collection/240/20251125/pressure.jpg");
    assert.equal(sheet.songCount, 262);
    assert.equal(sheet.playCount, 123456);

    console.log("  \u2713 [19] searchSheets — specialid 口径、nickname → creator、复用量 30");
});

test("20. 专辑/歌单搜索失败或空关键词 → 空页 isEnd:true（不抛错、空词不发请求）", async () => {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        if (String(options.url).includes("/api/v3/search/album")) {
            // HTTP 200 + status:0 = 业务失败，不能当成功
            return ok({ status: 0, errcode: 0, error: "参数错误", data: { total: 0, info: [] } });
        }
        // 歌单搜索直接炸（模拟网络/解析异常），要经 toAdapterError 归一后吞掉
        throw new Error("网络炸了");
    };
    const adapter = createKgAdapter({ request });

    const albumPage = await adapter.searchAlbums!("周杰伦", 1);
    assert.deepEqual(albumPage.items, []);
    assert.equal(albumPage.isEnd, true);

    const sheetPage = await adapter.searchSheets!("周杰伦", 1);
    assert.deepEqual(sheetPage.items, []);
    assert.equal(sheetPage.isEnd, true);

    const before = calls.length;
    await adapter.searchAlbums!("   ", 1);
    await adapter.searchSheets!("", 2);
    assert.equal(calls.length, before, "空关键词不该发请求");

    console.log("  \u2713 [20] 搜索失败/空词 — 空页 isEnd:true，不抛错也不白跑请求");
});

/** 歌手相关路由匹配器（四个接口的 path 互不包含，顺序无所谓） */
const isArtistSearch = (options: IAdapterRequestOptions) =>
    options.url.includes("/api/v3/search/singer");
const isArtistInfo = (options: IAdapterRequestOptions) =>
    options.url.includes("/api/v3/singer/info");
const isArtistSong = (options: IAdapterRequestOptions) =>
    options.url.includes("/api/v3/singer/song");
const isArtistAlbum = (options: IAdapterRequestOptions) =>
    options.url.includes("/api/v3/singer/album");

/** 造一条 `singer/song` 曲目：无 `singername`，歌名/歌手在 filename，专辑/封面在自带字段 */
function makeSingerSong(
    index: number,
    overrides: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        ...makeSong(index, { filename: `周杰伦 - 歌名${index}` }),
        album_name: "十一月的萧邦",
        trans_param: { union_cover: "http://imge.kugou.com/stdmusic/{size}/20250125/track.jpg" },
        ...overrides,
    };
}

/** 造一次 `singer/info` 响应（周杰伦实测字段） */
function singerInfo(overrides: Record<string, unknown> = {}) {
    return ok({
        status: 1,
        errcode: 0,
        error: "",
        data: {
            singerid: 3520,
            singername: "周杰伦",
            songcount: 1875,
            albumcount: 49,
            imgurl: "http://singerimg.kugou.com/uploadpic/softhead/{size}/20260324/20260324203006202058.jpg",
            alias: "",
            intro: "短简介",
            profile: "长简介：周杰伦（Jay Chou）。",
            ...overrides,
        },
    });
}

test("21. searchArtists 走 search/singer + singer/info 补头像：data 直接是数组、page/pagesize 无效也不假翻页", async () => {
    const list = Array.from({ length: 10 }, (_, index) => ({
        singerid: 3520 + index,
        singername: index === 0 ? "周杰伦" : `关联歌手${index}`,
    }));
    const { request, calls } = createRequest([
        {
            name: "search",
            match: isArtistSearch,
            // 平台固定回 10 条，且忽略 pagesize（实测）
            handle: () =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    data: [
                        ...list,
                        // 空壳：缺 id / 缺名字各一条
                        { singername: "没有 id" },
                        { singerid: 999, singername: "   " },
                        // 与首条 id 相同 → 去重
                        { singerid: 3520, singername: "周杰伦（重复）" },
                    ],
                }),
        },
        {
            // 搜索结果头像：逐条补拉 singer/info（与详情共用 dedupeKey）
            name: "info",
            match: isArtistInfo,
            handle: (options) =>
                singerInfo({ singerid: Number((options.params as { singerid: number }).singerid) }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    const artists = await adapter.searchArtists!(" 周杰伦 ", 3);
    assert.equal(calls[0].url, "http://mobilecdn.kugou.com/api/v3/search/singer");
    const params = calls[0].params as Record<string, unknown>;
    assert.equal(params.keyword, "周杰伦", "关键词必须 trim");
    assert.equal(params.page, 1);
    assert.equal(params.pagesize, 3);

    assert.equal(artists.length, 3, "平台多给时按调用方 limit 截断");
    const head = artists[0];
    assert.equal(head.platform, "kg");
    assert.equal(head.id, "3520", "id 口径 = singerid");
    assert.equal(head.name, "周杰伦");
    assert.equal(
        head.avatar,
        "https://singerimg.kugou.com/uploadpic/softhead/240/20260324/20260324203006202058.jpg",
        "搜索结果也要补上 singer/info 的真实头像，不再是占位图",
    );

    // 缺省条数 = 5；非法 limit（0）也落回缺省，不会一条都不给
    const byDefault = await adapter.searchArtists!("周杰伦");
    assert.equal(byDefault.length, 5);
    const invalid = await adapter.searchArtists!("周杰伦", 0);
    assert.equal(invalid.length, 5);

    // 超上限（100）钳到平台的 10 条
    const capped = await adapter.searchArtists!("周杰伦", 100);
    assert.equal(capped.length, 10);

    // 每次搜索都恰好发一条 search/singer（头像走 singer/info，不算假翻页）
    const searchCalls = calls.filter((call) => isArtistSearch(call));
    assert.equal(searchCalls.length, 4, "四次有效搜索 = 四条 search/singer");
    assert.deepEqual(
        searchCalls.map((call) => (call.params as Record<string, unknown>).pagesize),
        [3, 5, 5, 10],
        "limit 钳制 [1,10]，头像补拉不改变搜索翻页参数",
    );

    // 空关键词不发请求
    const before = calls.length;
    assert.deepEqual(await adapter.searchArtists!("   "), []);
    assert.equal(calls.length, before, "空关键词不该发请求");

    console.log("  \u2713 [21] searchArtists — singerid 口径、头像补齐、limit 钳 [1,10]");
});

test("21b. searchArtists 补头像失败 → 该条留占位图，不影响其它结果", async () => {
    const { request } = createRequest([
        {
            name: "search",
            match: isArtistSearch,
            handle: () =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    data: [
                        { singerid: 3520, singername: "周杰伦" },
                        { singerid: 7777, singername: "头像挂了的歌手" },
                    ],
                }),
        },
        {
            name: "info",
            match: isArtistInfo,
            handle: (options) => {
                const id = Number((options.params as { singerid: number }).singerid);
                if (id === 7777) {
                    throw new Error("singer/info 挂了");
                }
                return singerInfo();
            },
        },
    ]);
    const adapter = createKgAdapter({ request });

    const artists = await adapter.searchArtists!("周杰伦", 2);
    assert.equal(artists.length, 2, "单条头像失败不影响整批");
    assert.equal(artists[0].id, "3520");
    assert.ok(artists[0].avatar, "正常那条补到头像");
    assert.equal(artists[1].id, "7777");
    assert.equal(artists[1].avatar, undefined, "头像失败那条留空，UI 用占位图");

    console.log("  \u2713 [21b] searchArtists 头像降级 — 单条失败不影响整批");
});

test("22. searchArtists 失败（status!==1 / 网络异常）→ 空数组，不抛错", async () => {
    let mode: "status" | "throw" = "status";
    const request: AdapterRequest = async () => {
        if (mode === "throw") {
            throw new Error("网络炸了");
        }
        return ok({ status: 0, errcode: 0, error: "参数错误", data: [] });
    };
    const adapter = createKgAdapter({ request });

    assert.deepEqual(await adapter.searchArtists!("周杰伦"), []);
    mode = "throw";
    assert.deepEqual(await adapter.searchArtists!("周杰伦"), []);

    console.log("  \u2713 [22] searchArtists 失败 — 空数组、不抛错");
});

test("23. getArtistSongs 走 singer/song：page/pagesize 生效、复用 mapSong（专辑/封面自带）", async () => {
    const { request, calls } = createRequest([
        {
            name: "songs",
            match: isArtistSong,
            handle: (_options) =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    data: {
                        total: 1875,
                        info: [
                            makeSingerSong(0, { filename: "周杰伦 - 发如雪" }),
                            makeSingerSong(1, { filename: "周杰伦 - 夜曲" }),
                            // 同 hash 重复（平台偶发）→ 去重
                            makeSingerSong(1, { filename: "周杰伦 - 夜曲" }),
                            // 没有 hash → 既不能播也不能落库，剔除
                            makeSingerSong(2, { hash: "" }),
                        ],
                    },
                }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    const page = await adapter.getArtistSongs!("3520", 2, 50);
    assert.equal(calls[0].url, "http://mobilecdn.kugou.com/api/v3/singer/song");
    const params = calls[0].params as Record<string, unknown>;
    assert.equal(params.singerid, "3520");
    assert.equal(params.page, 2);
    assert.equal(params.pagesize, 50);

    assert.equal(page.songs.length, 2, "同 hash 去重 + 无 hash 剔除");
    assert.equal(page.total, 1875);
    // 2 页 × 50 条 < 1875 → 还能继续翻
    assert.equal(page.hasMore, true);

    const song = page.songs[0];
    assert.equal(song.platform, "kg");
    assert.equal(song.id, "HASH0000", "id 口径 = hash");
    assert.equal(song.title, "发如雪", "复用 mapSong：歌名/歌手从 filename 切");
    assert.equal(song.artist, "周杰伦");
    assert.equal(song.album, "十一月的萧邦", "专辑名取自带 album_name");
    assert.equal(
        song.artwork,
        "https://imge.kugou.com/stdmusic/240/20250125/track.jpg",
        "封面取 trans_param.union_cover（{size} → 240 + https）",
    );

    // 页码非法 → 1；条数缺省 100、超上限 100
    await adapter.getArtistSongs!("3520", 0);
    assert.equal((calls[1].params as Record<string, unknown>).page, 1);
    assert.equal((calls[1].params as Record<string, unknown>).pagesize, 100);
    await adapter.getArtistSongs!("3520", 1, 500);
    assert.equal((calls[2].params as Record<string, unknown>).pagesize, 100);

    // 末页（第 19 页 × 100 > 1875 的边界）：total 已不足 → hasMore=false
    const tail = await adapter.getArtistSongs!("3520", 19, 100);
    assert.equal(tail.hasMore, false, "19 × 100 > 1875 → 没有下一页");

    // id 为空不发请求
    const before = calls.length;
    assert.deepEqual(await adapter.getArtistSongs!(" ", 1), { songs: [], hasMore: false });
    assert.equal(calls.length, before);

    console.log("  \u2713 [23] getArtistSongs — 分页生效、mapSong 复用、total 算 hasMore");
});

test("24. getArtistDetail 合并 singer/info + singer/song：名字/头像/简介/数量都对", async () => {
    const { request, calls } = createRequest([
        { name: "info", match: isArtistInfo, handle: () => singerInfo() },
        {
            name: "songs",
            match: isArtistSong,
            handle: () =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    data: { total: 1875, info: [makeSingerSong(0)] },
                }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    const detail = await adapter.getArtistDetail!("3520");
    assert.equal(calls.length, 2, "详情要同时打 info 与 song 两个接口");
    assert.equal(calls[0].url, "http://mobilecdn.kugou.com/api/v3/singer/info");
    assert.equal((calls[0].params as Record<string, unknown>).singerid, "3520");
    assert.equal(calls[1].url, "http://mobilecdn.kugou.com/api/v3/singer/song");
    assert.equal((calls[1].params as Record<string, unknown>).page, 1);
    assert.equal((calls[1].params as Record<string, unknown>).pagesize, 100);

    assert.equal(detail.platform, "kg");
    assert.equal(detail.id, "3520");
    assert.equal(detail.name, "周杰伦");
    // 头像是 `{size}` 模板 → 240 + https（singerimg 原为 http）
    assert.equal(
        detail.avatar,
        "https://singerimg.kugou.com/uploadpic/softhead/240/20260324/20260324203006202058.jpg",
    );
    assert.equal(detail.description, "长简介：周杰伦（Jay Chou）。", "profile 优先");
    assert.equal(detail.songCount, 1875);
    assert.equal(detail.albumCount, 49);
    assert.equal(detail.songs.length, 1);
    assert.equal(detail.total, 1875);
    assert.equal(detail.hasMoreSongs, true);
    assert.equal(detail.alias, undefined, "实测 alias 为空串 → 不给 [\"\"] 这种空别名");

    // 条数钳制：[1, 100]
    await adapter.getArtistDetail!("3520", 500);
    assert.equal(
        (calls[calls.length - 1].params as Record<string, unknown>).pagesize,
        100,
    );

    // id 为空 → 空歌手，且不发请求
    const before = calls.length;
    const empty = await adapter.getArtistDetail!("  ");
    assert.equal(empty.name, "");
    assert.deepEqual(empty.songs, []);
    assert.equal(calls.length, before);

    console.log("  \u2713 [24] getArtistDetail — info+song 合并、头像模板替换、数量/简介");
});

test("25. getArtistDetail 资料失败但曲目成功 → 仍给歌曲；简介回退 intro；空 id 不发请求", async () => {
    let infoMode: "status" | "empty" | "throw" = "status";
    const { request } = createRequest([
        {
            name: "info",
            match: isArtistInfo,
            handle: () => {
                if (infoMode === "throw") {
                    throw new Error("网络炸了");
                }
                return ok({ status: 0, errcode: 0, error: "参数错误", data: null });
            },
        },
        {
            name: "songs",
            match: isArtistSong,
            handle: () =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    data: { total: 2, info: [makeSingerSong(0), makeSingerSong(1)] },
                }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    // status!==1：资料拿不到 → 名字留空（页面走「没拿到信息」），曲目照给
    const noInfo = await adapter.getArtistDetail!("3520");
    assert.equal(noInfo.name, "");
    assert.equal(noInfo.songs.length, 2);
    assert.equal(noInfo.total, 2);
    assert.equal(noInfo.hasMoreSongs, false);

    // 网络异常同上（不抛错）
    infoMode = "throw";
    const threw = await adapter.getArtistDetail!("3520");
    assert.equal(threw.name, "");
    assert.equal(threw.songs.length, 2);

    console.log("  \u2713 [25] getArtistDetail 资料失败 — 曲目照给、不抛错");
});

test("26. getArtistAlbums 走 singer/album：id=albumid、发行日期/曲目数/封面，limit 钳 100", async () => {
    const { request, calls } = createRequest([
        {
            name: "albums",
            match: isArtistAlbum,
            handle: () =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    data: {
                        total: 49,
                        info: [
                            {
                                albumid: 179652761,
                                albumname: "太阳之子",
                                singername: "周杰伦",
                                songcount: 13,
                                publishtime: "2026-03-25 00:00:00",
                                imgurl: "http://imge.kugou.com/stdmusic/{size}/20260319/sun.jpg",
                            },
                            // 空壳：缺 albumid / 缺 albumname
                            { albumname: "没有 id", songcount: 1 },
                            { albumid: 2, songcount: 2 },
                        ],
                    },
                }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    const albums = await adapter.getArtistAlbums!("3520");
    assert.equal(calls[0].url, "http://mobilecdn.kugou.com/api/v3/singer/album");
    const params = calls[0].params as Record<string, unknown>;
    assert.equal(params.singerid, "3520");
    assert.equal(params.page, 1);
    assert.equal(params.pagesize, 50, "缺省 50");

    assert.equal(albums.length, 1, "缺 albumid / 缺 albumname 的空壳必须剔除");
    const album = albums[0];
    assert.equal(album.platform, "kg");
    assert.equal(album.id, "179652761", "id 口径 = albumid（可直接走 getAlbumDetail）");
    assert.equal(album.title, "太阳之子");
    assert.equal(album.artist, "周杰伦");
    assert.equal(
        album.artwork,
        "https://imge.kugou.com/stdmusic/240/20260319/sun.jpg",
    );
    assert.equal(album.publishDate, "2026-03-25", "publishtime 只取日期部分");
    assert.equal(album.total, 13, "曲目数取本条 songcount");
    assert.deepEqual(album.songs, [], "列表口径不带曲目");

    // 上限 100（超了钳回来）
    await adapter.getArtistAlbums!("3520", 500);
    assert.equal((calls[1].params as Record<string, unknown>).pagesize, 100);

    // id 为空不发请求
    const before = calls.length;
    assert.deepEqual(await adapter.getArtistAlbums!(" "), []);
    assert.equal(calls.length, before);

    console.log("  \u2713 [26] getArtistAlbums — albumid 口径、日期/曲目数/封面、limit 钳 100");
});

test("27. 歌手三个详情接口失败（status!==1 / 网络异常）→ 空值且不抛错", async () => {
    let mode: "status" | "throw" = "status";
    const request: AdapterRequest = async (options) => {
        if (mode === "throw") {
            throw new Error("网络炸了");
        }
        const isSongs = String(options.url).includes("/singer/song");
        return ok({
            status: 0,
            errcode: 0,
            error: "参数错误",
            data: isSongs ? { total: 0, info: [] } : { total: 0, info: [] },
        });
    };
    const adapter = createKgAdapter({ request });

    assert.deepEqual(await adapter.getArtistSongs!("3520", 1), { songs: [], hasMore: false });
    assert.deepEqual(await adapter.getArtistAlbums!("3520"), []);
    const detail = await adapter.getArtistDetail!("3520");
    assert.equal(detail.name, "");
    assert.deepEqual(detail.songs, []);

    mode = "throw";
    assert.deepEqual(await adapter.getArtistSongs!("3520", 1), { songs: [], hasMore: false });
    assert.deepEqual(await adapter.getArtistAlbums!("3520"), []);
    const thrown = await adapter.getArtistDetail!("3520");
    assert.equal(thrown.name, "");
    assert.deepEqual(thrown.songs, []);

    console.log("  \u2713 [27] 歌手接口失败 — 空值、不抛错");
});


test("28. 歌手 id 形态归一：artist:kg:id: / kg:: / 编码过的形态都要还原成纯数字 singerid", async () => {
    // 纯函数层面：只认数字，认不出来给空串（不猜、不抠数字）
    assert.equal(normalizeKgArtistId("3520"), "3520");
    assert.equal(normalizeKgArtistId("  3520  "), "3520");
    assert.equal(normalizeKgArtistId("artist:kg:id:3520"), "3520");
    assert.equal(normalizeKgArtistId("kg::3520"), "3520");
    assert.equal(normalizeKgArtistId("kg:3520"), "3520");
    assert.equal(normalizeKgArtistId("artist%3Akg%3Aid%3A3520"), "3520");
    assert.equal(normalizeKgArtistId("artist%3akg%3aid%3a3520"), "3520", "小写转义同样认");
    assert.equal(normalizeKgArtistId("周杰伦"), "", "误传歌手名 → 宁可空页也不猜别人");
    assert.equal(normalizeKgArtistId(""), "");
    assert.equal(normalizeKgArtistId(undefined), "");

    // 接口层面：三种形态都要真的把 singerid 发成 3520（带前缀时酷狗回 status:0 → 空页面）
    const { request, calls } = createRequest([
        { name: "info", match: isArtistInfo, handle: () => singerInfo() },
        {
            name: "songs",
            match: isArtistSong,
            handle: () =>
                ok({ status: 1, errcode: 0, error: "", data: { total: 1, info: [makeSingerSong(0)] } }),
        },
        {
            name: "albums",
            match: isArtistAlbum,
            handle: () =>
                ok({ status: 1, errcode: 0, error: "", data: { total: 0, info: [] } }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    const detail = await adapter.getArtistDetail!("artist:kg:id:3520");
    assert.equal(detail.name, "周杰伦");
    assert.equal(detail.id, "3520");
    assert.equal((calls[0].params as Record<string, unknown>).singerid, "3520");
    assert.equal((calls[1].params as Record<string, unknown>).singerid, "3520");

    calls.length = 0;
    await adapter.getArtistSongs!("kg::3520", 1);
    assert.equal((calls[0].params as Record<string, unknown>).singerid, "3520");

    calls.length = 0;
    await adapter.getArtistAlbums!("artist%3Akg%3Aid%3A3520");
    assert.equal((calls[0].params as Record<string, unknown>).singerid, "3520");

    // 认不出来的 id 不发请求（与「id 为空」同一处理）
    calls.length = 0;
    const missing = await adapter.getArtistDetail!("周杰伦");
    assert.equal(missing.name, "");
    assert.deepEqual(missing.songs, []);
    assert.deepEqual(await adapter.getArtistSongs!("周杰伦", 1), { songs: [], hasMore: false });
    assert.deepEqual(await adapter.getArtistAlbums!("周杰伦"), []);
    assert.equal(calls.length, 0, "非数字 id 一律不发请求");

    console.log("  \u2713 [28] 歌手 id 归一 — artist:kg:id: / kg:: / 编码形态、非数字不发请求");
});

test("29. 名字形态的歌手 id（artist:kg:name:…）→ 精确同名反查成 singerid；包含匹配不采用", async () => {
    // 纯函数：只拆约定的 name 形态，裸名字仍然不认（那是「误传」，不能猜）
    assert.equal(parseKgArtistName("artist:kg:name:%E5%91%A8%E6%9D%B0%E4%BC%A6"), "周杰伦");
    assert.equal(parseKgArtistName("artist:tx:name:%E5%91%A8%E6%9D%B0%E4%BC%A6"), "周杰伦", "平台段不参与判断");
    assert.equal(
        parseKgArtistName("artist%3Akg%3Aname%3A%E5%91%A8%E6%9D%B0%E4%BC%A6"),
        "周杰伦",
        "整体被编码过一次也要认",
    );
    assert.equal(parseKgArtistName("周杰伦"), "", "裸名字不拆");
    assert.equal(parseKgArtistName("artist:kg:id:3520"), "", "id 形态不拆名字");
    assert.equal(parseKgArtistName(""), "");

    /** 一次搜索命中同名 → 走 singer/song 出歌 */
    const exact = createRequest([
        {
            name: "search",
            match: isArtistSearch,
            handle: () =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    // 平台把「十分想见周杰伦」排在第一位（包含匹配），不能采用
                    data: [
                        { singerid: 7351282, singername: "十分想见周杰伦" },
                        { singerid: 3520, singername: "周杰伦" },
                    ],
                }),
        },
        {
            name: "songs",
            match: isArtistSong,
            handle: () =>
                ok({ status: 1, errcode: 0, error: "", data: { total: 1, info: [makeSingerSong(0)] } }),
        },
    ]);
    const adapter = createKgAdapter({ request: exact.request });
    const page = await adapter.getArtistSongs!("artist:kg:name:%E5%91%A8%E6%9D%B0%E4%BC%A6", 1);
    assert.equal(page.songs.length, 1);
    assert.equal(page.songs[0].title, "歌名0");
    assert.equal(
        (exact.calls[0].params as Record<string, unknown>).keyword,
        "周杰伦",
        "反查用的是拆出来的明文名字",
    );
    assert.equal(
        (exact.calls[1].params as Record<string, unknown>).singerid,
        "3520",
        "同名是第二条，但采用的必须是它",
    );

    /** 只有包含匹配 → 空页，且**不再**打 singer/song */
    const containsOnly = createRequest([
        {
            name: "search",
            match: isArtistSearch,
            handle: () =>
                ok({
                    status: 1,
                    errcode: 0,
                    error: "",
                    data: [{ singerid: 7351282, singername: "十分想见周杰伦" }],
                }),
        },
        {
            name: "songs",
            match: isArtistSong,
            handle: () => {
                throw new Error("反查没命中时不该请求 singer/song");
            },
        },
    ]);
    const missAdapter = createKgAdapter({ request: containsOnly.request });
    assert.deepEqual(await missAdapter.getArtistSongs!("artist:kg:name:%E5%91%A8%E6%9D%B0%E4%BC%A6", 1), {
        songs: [],
        hasMore: false,
    });
    assert.equal(containsOnly.countOf("songs"), 0, "只认精确同名，包含匹配不进歌手页");
    assert.deepEqual(await missAdapter.getArtistAlbums!("artist:kg:name:%E5%91%A8%E6%9D%B0%E4%BC%A6"), []);
    const missDetail = await missAdapter.getArtistDetail!("artist:kg:name:%E5%91%A8%E6%9D%B0%E4%BC%A6");
    assert.equal(missDetail.name, "");

    /** 数字形态一个请求都不多发（正常链路零成本） */
    const plain = createRequest([
        { name: "songs", match: isArtistSong, handle: () => songPage([makeSingerSong(0)], 1) },
    ]);
    const plainAdapter = createKgAdapter({ request: plain.request });
    await plainAdapter.getArtistSongs!("3520", 1);
    assert.equal(plain.countOf("search"), 0, "纯 singerid 不触发名字反查");

    console.log("  \u2713 [29] 名字形态 id — 精确同名反查、包含匹配不采用、数字形态零额外请求");
});

/**
 * @file wy 适配器单测（T09/T10）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/wy.test.ts`
 *
 * 重点是 team-lead 点名的那条：**二段式**（mock `tracks=6 / trackCount=450` → 断言最终 450 首）。
 * 全部用假 request + fixture，不打真实网络。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { createWyAdapter, buildWyFmModePayload, WY_SEARCH_PAGE_SIZE } from "../wy";
import type { AdapterRequest, IAdapterRequestOptions, IAdapterResponse } from "../../types";

/** 造一个成功响应 */
function ok<T>(data: T): IAdapterResponse<unknown> {
    return { data, status: 200, url: "", rawText: JSON.stringify(data), verdict: "ok", elapsedMs: 1 };
}

/** 记录调用的假请求：按 URL 分发 */
function createRequest(
    handlers: Array<{ match: (options: IAdapterRequestOptions) => boolean; handle: (options: IAdapterRequestOptions) => IAdapterResponse<unknown> }>,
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

/** 读 fixture */
async function readFixture(name: string): Promise<string> {
    return fs.readFile(path.join(__dirname, "..", "..", "__fixtures__", name), "utf8");
}

/** 造 450 首歌单的响应（内联 6 首 + trackIds 450） */
function buildPlaylistFixture(total = 450) {
    const trackIds = Array.from({ length: total }, (_, index) => ({ id: 1000 + index }));
    const inline = trackIds.slice(0, 6).map((item, index) => ({
        id: item.id,
        name: `内联歌曲 ${index}`,
        ar: [{ id: 1, name: `歌手 ${index}` }],
        al: { id: 10 + index, name: `专辑 ${index}`, picUrl: `http://p1.music.126.net/x/${item.id}.jpg` },
        dt: 180000 + index,
    }));
    return {
        code: 200,
        playlist: {
            id: 65330810,
            name: "托尔家的妹抖林喜欢的音乐",
            coverImgUrl: "https://p1.music.126.net/x/cover.jpg",
            trackCount: total,
            creator: { nickname: "托尔家的妹抖林" },
            description: "",
            tracks: inline,
            trackIds,
        },
    };
}

/** 造 song/detail 的响应 */
function buildSongDetailFixture(ids: number[]) {
    return {
        code: 200,
        songs: ids.map((id) => ({
            id,
            name: `补拉歌曲 ${id}`,
            ar: [{ id: 2, name: "毛不易" }],
            al: { id: 20, name: "无名的人", picUrl: `http://p2.music.126.net/y/${id}.jpg` },
            dt: 282000,
        })),
    };
}

test("1. 二段式：tracks 只有 6 首、trackCount=450 → 最终必须解析出 450 首", async () => {
    const { request, calls } = createRequest([
        { match: (o) => o.url.includes("/api/v6/playlist/detail"), handle: () => ok(buildPlaylistFixture(450)) },
        {
            match: (o) => o.url.includes("/api/v1/song/detail"),
            handle: (o) => {
                const ids = JSON.parse(String(o.params?.ids ?? "[]")) as number[];
                return ok(buildSongDetailFixture(ids));
            },
        },
    ]);
    const adapter = createWyAdapter({ request });

    const sheet = await adapter.getSheetDetail("65330810");

    assert.equal(sheet.declaredTotal, 450);
    assert.equal(sheet.songCount, 450, "必须补齐到 450 首（二段式）");
    assert.equal(sheet.songs.length, 450);
    assert.equal(sheet.title, "托尔家的妹抖林喜欢的音乐");
    assert.ok(sheet.artwork?.startsWith("https://"), "封面必须 https 化");

    // 顺序必须与 trackIds 一致
    assert.equal(sheet.songs[0].id, "1000");
    assert.equal(sheet.songs[449].id, "1449");

    // 第一次是 playlist/detail，之后是 song/detail（只补缺失的 444 首）
    assert.ok(calls[0].url.includes("playlist/detail"));
    const detailCalls = calls.filter((item) => item.url.includes("song/detail"));
    assert.ok(detailCalls.length >= 1);
    const firstDetailIds = JSON.parse(String(detailCalls[0].params?.ids ?? "[]")) as number[];
    assert.equal(firstDetailIds.length, 200, "默认按 200/批");

    // 内联的 6 首不能重复出现在补拉批次里
    assert.ok(!firstDetailIds.includes(1000), "内联已有的 id 不应再次请求");
});

test("2. 分批：450 首缺 444 首 → 3 批（200/200/44），且每批不超过 200", async () => {
    const batches: number[][] = [];
    const { request } = createRequest([
        { match: (o) => o.url.includes("/api/v6/playlist/detail"), handle: () => ok(buildPlaylistFixture(450)) },
        {
            match: (o) => o.url.includes("/api/v1/song/detail"),
            handle: (o) => {
                const ids = JSON.parse(String(o.params?.ids ?? "[]")) as number[];
                batches.push(ids);
                return ok(buildSongDetailFixture(ids));
            },
        },
    ]);
    const adapter = createWyAdapter({ request });
    await adapter.getSheetDetail("65330810");

    assert.equal(batches.length, 3, "444 首按 200/批应为 3 批");
    assert.deepEqual(
        batches.map((batch) => batch.length),
        [200, 200, 44],
    );
    console.log(`  \u2713 [2] 分批请求 — ${batches.map((b) => b.length).join("/")}`);
});

test("3. 单曲链接：parseSheet 返回 kind=song 且字段完整（验收 4）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/api/v1/song/detail"),
            handle: () => ok({ code: 200, songs: [buildSongDetailFixture([3368796065]).songs[0]] }),
        },
    ]);
    const adapter = createWyAdapter({ request });

    const result = await adapter.parseSheet("https://music.163.com/song?id=3368796065");
    assert.equal(result.kind, "song");
    if (result.kind !== "song") {
        return;
    }
    assert.equal(result.song.id, "3368796065");
    assert.equal(result.song.platform, "wy");
    assert.equal(result.song.duration, 282);
    assert.equal(result.song.artist, "毛不易");
    console.log(`  \u2713 [3] 单曲解析 — ${result.song.title} / ${result.song.duration}s`);
});

test("4. 无效链接：抛 IWjError(WJ-2001)，而不是裸 Error", async () => {
    const { request } = createRequest([]);
    const adapter = createWyAdapter({ request });

    for (const bad of [
        "不是链接",
        "https://y.qq.com/n/ryqq/playlist/8768409528", // 别的平台
        "https://music.163.com/discover/artist", // 认得出平台但不是歌单/单曲
        "https://163cn.tv/abc", // 短链
    ]) {
        await assert.rejects(
            () => adapter.parseSheet(bad),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, "WJ-2001", `输入 ${bad} 应归为链接无效`);
                assert.ok((error as { message?: string }).message?.length, "必须有面向用户的中文文案");
                return true;
            },
        );
    }
    console.log("  \u2713 [4] 无效链接 — 4 种输入全部 WJ-2001（不抛裸 Error）");
});

test("5. 搜索：limit 被钳到 30（wy 的 limit>30 无效），isEnd 与封面策略正确", async () => {
    const fixture = JSON.parse(await readFixture("wy-search.json"));
    const { request, calls } = createRequest([
        { match: (o) => o.url.includes("/api/search/get"), handle: () => ok(fixture) },
    ]);
    const adapter = createWyAdapter({ request });

    const result = await adapter.search("周杰伦", 1);

    assert.equal(calls[0].params?.limit, WY_SEARCH_PAGE_SIZE, "limit 必须是 30");
    assert.equal(calls[0].params?.offset, 0);
    assert.equal(result.total, 276);
    assert.equal(result.songs.length, 2);
    /**
     * fixture 是**裁剪过的**（真实接口一页 30 条，这里只留 2 条）。
     * `isEnd` 因此必须按平台声明的 `songCount`（276）判，**不能**按「本页 2 条 < 30」判：
     * 后者会让「平台剔掉几条」的正常情况被误判成末页，用户只能看第一页。
     * 末页的用例见下一条（`total=32` + `page=2`）。
     */
    assert.equal(result.isEnd, false, "total=276 说明还有更多，不能因本页条数少就判末页");

    // 搜索接口不给封面 → artwork 必须为空（由 UI 占位），不能瞎拼
    assert.equal(result.songs[0].artwork, undefined);
    assert.equal(result.songs[0].duration, 239);
    assert.equal(result.songs[0].artists?.length, 2);
    console.log("  \u2713 [5] 搜索 — limit=30、total=276、封面留空（待 hydrate）");
});

test("6. 分页边界：第 2 页 offset=30；末页返回少于 30 时 isEnd=true", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("/api/search/get"),
            handle: () => ok({ code: 200, result: { songCount: 32, songs: [1, 2].map((id) => ({ id, name: `歌 ${id}`, artists: [{ name: "x" }], duration: 1000 })) } }),
        },
    ]);
    const adapter = createWyAdapter({ request });

    const result = await adapter.search("x", 2);
    assert.equal(calls[0].params?.offset, 30, "第 2 页 offset 必须是 30");
    assert.equal(result.isEnd, true, "返回 2 条 < 30 且已到 total → isEnd");
    console.log("  \u2713 [6] 分页 — offset=30，末页 isEnd=true");
});

test("7. hydrateSearchCovers：一次批量补封面（不是逐条请求）", async () => {
    const fixture = JSON.parse(await readFixture("wy-search.json"));
    const detailBatches: number[][] = [];
    const { request } = createRequest([
        { match: (o) => o.url.includes("/api/search/get"), handle: () => ok(fixture) },
        {
            match: (o) => o.url.includes("/api/v1/song/detail"),
            handle: (o) => {
                const ids = JSON.parse(String(o.params?.ids ?? "[]")) as number[];
                detailBatches.push(ids);
                return ok({
                    code: 200,
                    songs: ids.map((id) => ({
                        id,
                        name: `x${id}`,
                        ar: [{ name: "x" }],
                        al: { id: 1, name: "al", picUrl: `http://p1.music.126.net/z/${id}.jpg` },
                        dt: 1000,
                    })),
                });
            },
        },
    ]);
    const adapter = createWyAdapter({ request });

    const searched = await adapter.search("周杰伦", 1);
    const hydrated = await adapter.hydrateSearchCovers(searched.songs);

    assert.equal(detailBatches.length, 1, "两条结果只应发 1 次批量请求");
    assert.deepEqual(detailBatches[0], [509781655, 5257138]);
    assert.ok(hydrated[0].artwork?.startsWith("https://p1.music.126.net"), "封面需 https 化");
    console.log(`  \u2713 [7] 补封面 — 1 次批量请求补 ${hydrated.length} 张`);
});

// ──────────────────────────────────────────────────────────────────────────
// 账号电台（私人 FM）：legacy 结构映射
// ──────────────────────────────────────────────────────────────────────────

/**
 * 2026-11-18 真网络实测的 `/weapi/v1/radio/get` 条目形状（截取用得上的字段）：
 * **没有** `ar` / `al` / `dt`，只有 `artists[]` / `album.picUrl` / `duration`（毫秒）。
 */
function legacyRadioItem(index: number) {
    return {
        id: 3316971855 + index,
        name: `电台歌 ${index}`,
        duration: 186671 + index * 1000,
        album: {
            id: 406048417 + index,
            name: `电台专辑 ${index}`,
            picUrl: `http://p1.music.126.net/radio/${index}.jpg`,
        },
        artists: [{ id: 30917562 + index, name: `电台歌手 ${index}` }],
    };
}

test("8. 账号电台：legacy 结构（artists/album.picUrl/duration）也要出封面+歌手+专辑+时长", async () => {
    const items = [legacyRadioItem(0), legacyRadioItem(1), legacyRadioItem(2)];
    const { request, calls } = createRequest([
        {
            match: (options) => options.url.includes("/v1/radio/get"),
            handle: () => ok({ code: 200, data: items }),
        },
    ]);
    const adapter = createWyAdapter({ request });

    const page = await adapter.getAccountFeed("radio", 10);

    assert.equal(page.available, true);
    assert.equal(page.itemType, "song");
    assert.equal(page.items.length, 3, "三条都要保留");

    // 关键回归点：封面 / 歌手 / 专辑 / 时长一个都不能空
    for (let index = 0; index < page.items.length; index += 1) {
        const song = page.items[index] as Record<string, any>;
        assert.equal(song.title, `电台歌 ${index}`);
        assert.equal(song.artist, `电台歌手 ${index}`);
        assert.deepEqual(song.artists, [`电台歌手 ${index}`]);
        assert.equal(song.album, `电台专辑 ${index}`);
        assert.equal(song.albumId, String(406048417 + index));
        assert.equal(song.artwork, `https://p1.music.126.net/radio/${index}.jpg`, "album.picUrl 必须 https 化后落到 artwork");
        assert.equal(song.duration, Math.round((186671 + index * 1000) / 1000), "duration 是毫秒，要换成秒");
    }

    // 走的仍然是 weapi 私人 FM
    const radioCall = calls.find((options) => options.url.includes("/v1/radio/get"));
    assert.ok(radioCall, "必须请求 /weapi/v1/radio/get");
    assert.equal(radioCall.url, "https://music.163.com/weapi/v1/radio/get");

    console.log("  \u2713 [8] 电台 legacy 映射 — 3/3 条封面、歌手、专辑、时长齐全");
});

test("9. v3 结构（ar/al/dt）映射不被 legacy 回落破坏", async () => {
    const { request } = createRequest([
        {
            match: (options) => options.url.includes("/v1/radio/get"),
            handle: () =>
                ok({
                    code: 200,
                    data: [
                        {
                            id: 777,
                            name: "v3 歌",
                            ar: [{ id: 1, name: "v3 歌手" }],
                            al: { id: 99, name: "v3 专辑", picUrl: "http://p1.music.126.net/v3/al.jpg" },
                            dt: 200000,
                        },
                    ],
                }),
        },
    ]);
    const adapter = createWyAdapter({ request });

    const page = await adapter.getAccountFeed("radio", 10);
    const song = page.items[0] as Record<string, any>;

    assert.equal(song.artist, "v3 歌手");
    assert.equal(song.album, "v3 专辑");
    assert.equal(song.albumId, "99");
    assert.equal(song.artwork, "https://p1.music.126.net/v3/al.jpg");
    assert.equal(song.duration, 200);

    console.log("  \u2713 [9] v3 结构映射保持原样（al/ar/dt 优先）");
});

test("10. 私人 FM 模式参数：DEFAULT / 空不传；SCENE_RCMD 缺 submode 时退化", () => {
    assert.deepEqual(buildWyFmModePayload(undefined, undefined), {});
    assert.deepEqual(buildWyFmModePayload("", "CURE"), {});
    assert.deepEqual(buildWyFmModePayload("DEFAULT", "CURE"), {}, "默认模式与改造前 {} 一致");
    assert.deepEqual(buildWyFmModePayload(" FAMILIAR ", null), { mode: "FAMILIAR" });
    assert.deepEqual(buildWyFmModePayload("EXPLORE", null), { mode: "EXPLORE" });
    assert.deepEqual(buildWyFmModePayload("SCENE_RCMD", null), {}, "缺 submode 上游会拒");
    assert.deepEqual(buildWyFmModePayload("SCENE_RCMD", " CURE "), {
        mode: "SCENE_RCMD",
        submode: "CURE",
    });
});

test("11. getPersonalFm：打 weapi/v1/radio/get（带鉴权）并按 limit 截断", async () => {
    const { request, calls } = createRequest([
        {
            match: (options) => options.url.includes("/weapi/v1/radio/get"),
            handle: () =>
                ok({
                    code: 200,
                    data: [
                        {
                            id: 901,
                            name: "模式歌 1",
                            artists: [{ id: 1, name: "歌手 A" }],
                            album: { id: 9, name: "专辑", picUrl: "http://p1.music.126.net/a.jpg" },
                            duration: 210000,
                        },
                        {
                            id: 902,
                            name: "模式歌 2",
                            artists: [{ id: 2, name: "歌手 B" }],
                            album: { id: 9, name: "专辑", picUrl: "http://p1.music.126.net/a.jpg" },
                            duration: 220000,
                        },
                    ],
                }),
        },
    ]);
    const adapter = createWyAdapter({ request });

    const songs = await adapter.getPersonalFm({ mode: "FAMILIAR", limit: 1 });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].withAuth, true, "私人 FM 需要登录态（cookie 注入）");
    assert.ok(String(calls[0].body ?? "").includes("params="), "weapi body 是加密表单");
    assert.equal(songs.length, 1, "limit 只能往下截");
    assert.equal(songs[0].id, "901");
    assert.equal(songs[0].artist, "歌手 A");
    assert.equal(songs[0].duration, 210);
});
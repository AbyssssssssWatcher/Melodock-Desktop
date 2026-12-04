/**
 * @file qishui 适配器单测
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/qishui.test.ts`
 *
 * 全部**离线**（注入 request / fetch 桩），不打真实网络。覆盖：
 * - 短链 302 的 `Location` → `(kind, id)`（含「不跟到底」与无效短链）；
 * - luna 分页拉全量（`count=200` 固定 + `next_cursor` 不前进即停 + 页数上限）；
 * - `count_tracks > 实拿数` → `degraded: true`；
 * - `status_code:1000005` → `WJ-2001`；HTTP 500 → `WJ-2002`；
 * - luna 失败 → SSR 分享页兜底（只拿前 158 首 + degraded）；
 * - 封面拼装（`urls[0] + uri + ~template_prefix-image.image`）；
 * - `duration` 毫秒 → 秒（歌单）与秒（浮点）→ 秒（单曲页）；
 * - `search` 走 `qishui-music-api` 的 `/search/`（桥不可用 → 空页 isEnd:true，绝不抛错 / 不返回 null）；
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildQishuiCoverUrl,
    createQishuiAdapter,
    extractQishuiTarget,
    extractRouterData,
    isQishuiShortLink,
    secondsFromMilliseconds,
    QISHUI_LUNA_PLAYLIST_URL,
    QISHUI_PAGE_SIZE,
    QISHUI_SHORT_LINK_MESSAGE,
} from "../qishui";
import { parseUrl } from "../../url-parser";
import type { AdapterRequest, IAdapterRequestOptions, IAdapterResponse } from "../../types";

/** 成功响应包装（汽水只看 HTTP 200，verdict 不参与判定） */
function ok<T>(data: T, rawText?: string): IAdapterResponse<unknown> {
    return {
        data,
        status: 200,
        url: "",
        rawText: rawText ?? JSON.stringify(data).slice(0, 400),
        verdict: "ok",
        elapsedMs: 1,
    };
}

/** 失败响应包装（HTTP 500，用于验证 WJ-2002） */
function httpError(status: number): IAdapterResponse<unknown> {
    return { data: null, status, url: "", rawText: "<html>boom</html>", verdict: "unknown", elapsedMs: 1 };
}

/** 请求桩：按 `match` 路由，记录全部调用 */
function createRequest(
    routes: Array<{
        name: string;
        match: (options: IAdapterRequestOptions) => boolean;
        handle: (options: IAdapterRequestOptions) =>
            | IAdapterResponse<unknown>
            | Promise<IAdapterResponse<unknown>>;
    }>,
) {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        const route = routes.find((item) => item.match(options));
        if (!route) {
            throw new Error(`未覆盖的请求：${options.url}`);
        }
        return route.handle(options);
    };
    const countOf = (name: string) =>
        calls.filter((options) => routes.find((item) => item.name === name)?.match(options)).length;
    return { request, calls, countOf };
}

/** 造一首汽水曲目（luna 结构：`entity.track_wrapper.track`） */
function makeTrack(
    index: number,
    options: { id?: string; duration?: number; name?: string; artists?: unknown[] } = {},
): Record<string, unknown> {
    return {
        id: options.id ?? String(7400000000000000000n + BigInt(index)),
        name: options.name ?? `汽水歌${index}`,
        // ⚠️ 毫秒
        duration: options.duration ?? 215493 + index,
        artists: options.artists ?? [
            { id: "1", name: `歌手${index}`, simple_display_name: `歌手${index}` },
            { id: "2", name: "合作者" },
        ],
        album: {
            id: String(7000000000000000000n + BigInt(index % 3)),
            name: `专辑${index % 3}`,
            url_cover: {
                uri: `tos-cn-v-2774c002/cover${index % 3}`,
                urls: ["https://p3-luna.douyinpic.com/img/", "https://p6-luna.douyinpic.com/img/"],
                template_prefix: "tplv-b829550vbb",
            },
        },
        media_type: "track",
        bit_rates: [{ quality: "highest" }],
    };
}

/** 造一页 luna 响应（**直接给 media 数组**，用于混入视频 / 其它非歌曲条目） */
function lunaMediasPage(
    medias: Array<Record<string, unknown>>,
    options: { nextCursor?: string; countTracks?: number; title?: string } = {},
) {
    return ok({
        status_info: { log_id: "log", now: 1 },
        next_cursor: options.nextCursor ?? "",
        playlist: {
            id: "7434476168507637799",
            title: options.title ?? "旅行者必听｜原神全部专辑上线",
            url_cover: {
                uri: "tos-cn-i-b829550vbb/c2da1ff20dcb4a168117392c7964b6d0",
                urls: ["https://p3-luna.douyinpic.com/img/"],
                template_prefix: "tplv-b829550vbb",
            },
            count_tracks: options.countTracks ?? medias.length,
            owner: { id: "2331429247649368", nickname: "汽水音乐APP" },
        },
        media_resources: medias,
    });
}

/** 造一条视频 media（实测形态：`type:"video"` + `entity.video`，**没有** track 包装） */
function makeVideo(index: number): Record<string, unknown> {
    return {
        id: String(7500000000000000000n + BigInt(index)),
        type: "video",
        entity: { video: { id: String(index), duration: 30000, play_addr: {} } },
        index,
    };
}

/** 造一页 luna 响应（只给曲目） */
function lunaPage(
    tracks: Array<Record<string, unknown>>,
    options: { nextCursor?: string; countTracks?: number; title?: string } = {},
) {
    return lunaMediasPage(
        tracks.map((track, index) => ({
            id: String(track.id),
            type: "track",
            entity: { track_wrapper: { track } },
            index,
        })),
        options,
    );
}

/** 造一页 SSR 分享页 HTML（`_ROUTER_DATA` 直出；也可混入视频） */
function sharePageHtml(
    tracks: Array<Record<string, unknown>>,
    options: { countTracks?: number; title?: string; medias?: Array<Record<string, unknown>> } = {},
): string {
    const data = {
        loaderData: {
            playlist_page: {
                medias:
                    options.medias ??
                    tracks.map((track, index) => ({
                        id: String(track.id),
                        type: "track",
                        entity: { track },
                        index,
                    })),
                playlistInfo: {
                    id: "7380550365186621459",
                    title: options.title ?? "我喜欢",
                    url_cover: {
                        uri: "tos-cn-v-2774c002/31be68183ce449fca2575357e41eea47",
                        urls: ["https://p3-luna.douyinpic.com/img/"],
                        template_prefix: "tplv-b829550vbb",
                    },
                    count_tracks: options.countTracks ?? tracks.length,
                    owner: { nickname: "邱" },
                },
            },
        },
    };
    return `<html><body><script>window._ROUTER_DATA = ${JSON.stringify(data)};</script></body></html>`;
}

/** 造 SSR 单曲页 HTML */
function trackPageHtml(option: Record<string, unknown>): string {
    const data = {
        loaderData: {
            track_page: {
                track_id: String(option.track_id ?? ""),
                audioWithLyricsOption: option,
            },
        },
    };
    return `<html><body><script>window._ROUTER_DATA = ${JSON.stringify(data)};</script></body></html>`;
}

/** 匹配器 */
const isLuna = (options: IAdapterRequestOptions) => options.url === QISHUI_LUNA_PLAYLIST_URL;
const isSharePlaylist = (options: IAdapterRequestOptions) => options.url.includes("/share/playlist");
const isShareTrack = (options: IAdapterRequestOptions) => options.url.includes("/share/track");

// ──────────────────────────────────────────────────────────────────────────

test("1. luna 单页 58 首：字段映射、封面拼装、duration 毫秒→秒、declaredTotal", async () => {
    const tracks = Array.from({ length: 58 }, (_item, index) => makeTrack(index));
    const { request, calls } = createRequest([
        { name: "luna", match: isLuna, handle: () => lunaPage(tracks, { countTracks: 58 }) },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7434476168507637799");

    assert.equal(sheet.platform, "qishui");
    assert.equal(sheet.title, "旅行者必听｜原神全部专辑上线");
    assert.equal(sheet.creator, "汽水音乐APP");
    assert.equal(
        sheet.artwork,
        "https://p3-luna.douyinpic.com/img/tos-cn-i-b829550vbb/c2da1ff20dcb4a168117392c7964b6d0~tplv-b829550vbb-image.image",
    );
    assert.equal(sheet.declaredTotal, 58);
    assert.equal(sheet.songCount, 58);
    assert.equal(sheet.degraded, false);

    const first = sheet.songs[0];
    assert.equal(first.platform, "qishui");
    assert.equal(first.title, "汽水歌0");
    // 多歌手用 `/` 连接（与 MF 约定一致）
    assert.equal(first.artist, "歌手0/合作者");
    assert.deepEqual(first.artists, ["歌手0", "合作者"]);
    assert.equal(first.duration, 215, "duration 是毫秒，必须 /1000 并取整");
    assert.equal(first.album, "专辑0");
    assert.ok(first.albumId);
    assert.equal(
        first.artwork,
        "https://p3-luna.douyinpic.com/img/tos-cn-v-2774c002/cover0~tplv-b829550vbb-image.image",
        "封面必须拼 urls[0] + uri + ~template_prefix-image.image",
    );
    assert.equal((first.$raw as Record<string, unknown>).media_type, "track", "$raw 要保留整条 track");

    // 请求形态：POST + body 里固定 count=200（坑 1：count=50 会静默丢歌）
    const lunaCall = calls.find(isLuna);
    assert.ok(lunaCall);
    assert.equal(lunaCall.method, "POST");
    const body = lunaCall.body as { playlist_id: string; cursor: string; count: number };
    assert.equal(body.playlist_id, "7434476168507637799");
    assert.equal(body.cursor, "0");
    assert.equal(body.count, QISHUI_PAGE_SIZE);
    assert.equal(QISHUI_PAGE_SIZE, 200);

    console.log("  ✓ [1] 58 首 — declaredTotal=58 / duration=215s / 封面已拼装");
});

test("2. luna 分页拉全量：295 首 = 158 + 137，顺序保持、零缺失", async () => {
    const all = Array.from({ length: 295 }, (_item, index) => makeTrack(index));
    const { request, calls } = createRequest([
        {
            name: "luna",
            match: isLuna,
            handle: (options) => {
                const cursor = Number((options.body as { cursor: string }).cursor);
                // 复刻实测：cursor=0 给 158 条（next_cursor=200），cursor=200 给 137 条（next_cursor=370）
                const slice = cursor === 0 ? all.slice(0, 158) : all.slice(158);
                return lunaPage(slice, { nextCursor: cursor === 0 ? "200" : "370", countTracks: 295 });
            },
        },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7380550365186621459");

    const lunaCalls = calls.filter(isLuna);
    assert.equal(lunaCalls.length, 2, "295 首应为 2 页");
    assert.deepEqual(
        lunaCalls.map((call) => (call.body as { cursor: string }).cursor),
        ["0", "200"],
    );
    assert.equal(sheet.declaredTotal, 295);
    assert.equal(sheet.songCount, 295, "295/295 零缺失");
    assert.equal(sheet.degraded, false);
    assert.equal(new Set(sheet.songs.map((song) => song.id)).size, 295, "不能有重复");
    assert.equal(sheet.songs[0].title, "汽水歌0");
    assert.equal(sheet.songs[294].title, "汽水歌294", "顺序必须与平台返回一致");

    console.log("  ✓ [2] 分页 — 2 页 158+137=295，零缺失");
});

test("3. count_tracks > 实拿数 → degraded:true（版权失效 / SSR 上限）", async () => {
    const tracks = Array.from({ length: 158 }, (_item, index) => makeTrack(index));
    const { request } = createRequest([
        // 平台自称 295，实际只给 158（且 next_cursor 已空 → 收尾）
        { name: "luna", match: isLuna, handle: () => lunaPage(tracks, { countTracks: 295 }) },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7380550365186621459");

    assert.equal(sheet.declaredTotal, 295);
    assert.equal(sheet.songCount, 158);
    assert.equal(sheet.degraded, true, "拿不全必须置 degraded，让 UI 提示「另有 N 首」");

    console.log("  ✓ [3] degraded — 295 声明 / 158 实拿");
});

test("4. next_cursor 不前进 → 立即收尾（防死循环）", async () => {
    const tracks = Array.from({ length: 20 }, (_item, index) => makeTrack(index));
    let round = 0;
    const { request, calls } = createRequest([
        {
            name: "luna",
            match: isLuna,
            handle: () => {
                round += 1;
                // count_tracks 缺失（=0），且 next_cursor 恒为 "0" —— 不前进就必须停
                return lunaPage(tracks, { nextCursor: "0", countTracks: 0 });
            },
        },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7434476168507637799");

    assert.equal(calls.filter(isLuna).length, 1, "cursor 不前进（0 → 0）必须立刻停，不能刷满 50 页");
    assert.equal(round, 1);
    assert.equal(sheet.songCount, 20);
    assert.equal(sheet.declaredTotal, 20, "count_tracks 缺失时用实拿数兜底");

    console.log("  ✓ [4] 死循环防护 — cursor 不前进即停，1 次请求");
});

test("5. 页数上限 50：next_cursor 一直前进也只打到上限即止", async () => {
    const tracks = [makeTrack(0)];
    const { request, calls } = createRequest([
        {
            name: "luna",
            match: isLuna,
            handle: (options) => {
                const cursor = Number((options.body as { cursor: string }).cursor);
                return lunaPage(tracks, { nextCursor: String(cursor + 200), countTracks: 99999 });
            },
        },
    ]);
    const adapter = createQishuiAdapter({ request, maxPages: 3 });
    const sheet = await adapter.getSheetDetail("7434476168507637799");

    assert.equal(calls.filter(isLuna).length, 3, "撞到 maxPages 必须停");
    assert.equal(sheet.songCount, 1, "重复 id 会被去重");
    assert.equal(sheet.degraded, true);

    console.log("  ✓ [5] 页数上限 — 3 页后停（重复 id 去重后 1 首）");
});

test("6. status_code:1000005（不存在/私密）→ WJ-2001，且不回退 SSR", async () => {
    const { request, calls } = createRequest([
        {
            name: "luna",
            match: isLuna,
            handle: () =>
                ok({
                    status_code: 1000005,
                    status_info: { status_msg: "ERR_RESOURCE_NOT_FOUND", log_id: "x" },
                }),
        },
    ]);
    const adapter = createQishuiAdapter({ request });

    await assert.rejects(
        () => adapter.getSheetDetail("1234567890123"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001");
            assert.ok(/不存在|已删除|私密/.test((error as { message: string }).message));
            return true;
        },
    );
    assert.equal(calls.filter(isSharePlaylist).length, 0, "歌单本身不存在 → 不必白打一次兜底");

    console.log("  ✓ [6] 1000005 — WJ-2001「不存在、已删除或设为私密」");
});

test("7. HTTP 500 → luna 失败后回退 SSR，两条都挂则 WJ-2002", async () => {
    const { request } = createRequest([
        { name: "luna", match: isLuna, handle: () => httpError(500) },
        { name: "share", match: isSharePlaylist, handle: () => httpError(500) },
    ]);
    const adapter = createQishuiAdapter({ request });

    await assert.rejects(
        () => adapter.getSheetDetail("7434476168507637799"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2002");
            return true;
        },
    );

    console.log("  ✓ [7] HTTP 500 — luna → SSR → WJ-2002");
});

test("8. luna 失败 → SSR 分享页兜底：只拿前 158 首 + degraded", async () => {
    const tracks = Array.from({ length: 158 }, (_item, index) => makeTrack(index));
    const { request, calls } = createRequest([
        { name: "luna", match: isLuna, handle: () => httpError(503) },
        {
            name: "share",
            match: isSharePlaylist,
            handle: () => {
                const html = sharePageHtml(tracks, { countTracks: 295, title: "我喜欢" });
                return ok(html, html);
            },
        },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7380550365186621459");

    assert.equal(calls.filter(isSharePlaylist).length, 1, "luna 挂了才走兜底");
    assert.equal(sheet.platform, "qishui");
    assert.equal(sheet.title, "我喜欢");
    assert.equal(sheet.creator, "邱");
    assert.equal(sheet.declaredTotal, 295);
    assert.equal(sheet.songCount, 158, "SSR 上限 158（分页参数实测无效）");
    assert.equal(sheet.degraded, true);
    assert.equal(sheet.songs[0].title, "汽水歌0");
    assert.equal(
        sheet.songs[0].artwork,
        "https://p3-luna.douyinpic.com/img/tos-cn-v-2774c002/cover0~tplv-b829550vbb-image.image",
    );

    console.log("  ✓ [8] SSR 兜底 — 158 首 + degraded=true");
});

test("9. 单曲降级：SSR 单曲页 → song（duration 秒浮点、artistName 切分、coverURL 直用）", async () => {
    const { request, calls } = createRequest([
        {
            name: "track",
            match: isShareTrack,
            handle: () => {
                const html = trackPageHtml({
                    status_code: 0,
                    track_id: "7420006432714688528",
                    trackName: "经过",
                    artistName: "张杰 / HOYO-MiX",
                    duration: 215.493,
                    coverURL:
                        "https://p3-luna.douyinpic.com/img/tos-cn-v-2774c002/oUqyffA5eKIedKHxAGmbkVFKUIGAL1Aj8KAIa4~c5_375x375.jpg",
                    album_id: "7420006409478309889",
                    trackInfo: { album: { id: "7420006409478309889", name: "原神-「经过 Passing memories」" } },
                });
                return ok(html, html);
            },
        },
    ]);
    const adapter = createQishuiAdapter({ request });

    const result = await adapter.parseSheet(
        "https://music.douyin.com/qishui/share/track?track_id=7420006432714688528",
    );
    assert.equal(result.kind, "song");
    if (result.kind !== "song") {
        throw new Error("应为单曲结果");
    }
    assert.equal(result.song.platform, "qishui");
    assert.equal(result.song.id, "7420006432714688528");
    assert.equal(result.song.title, "经过");
    assert.equal(result.song.artist, "张杰/HOYO-MiX", "`/` 分隔，与 MF 约定一致");
    assert.deepEqual(result.song.artists, ["张杰", "HOYO-MiX"]);
    assert.equal(result.song.duration, 215, "单曲页 duration 是秒（浮点），四舍五入即可，不能再 /1000");
    assert.equal(result.song.album, "原神-「经过 Passing memories」");
    assert.equal(result.song.albumId, "7420006409478309889");
    assert.ok(result.song.artwork?.startsWith("https://p3-luna.douyinpic.com/img/"));

    assert.equal(calls.filter(isShareTrack).length, 1);
    assert.equal(calls.filter(isLuna).length, 0, "单曲链接不该打歌单接口");

    console.log("  ✓ [9] 单曲 — 215.493s → 215s；artistName 已切分");
});

test("10. 短链：302 的 Location 里取 id（track_id → 单曲），redirect=manual 不跟到底", async () => {
    const { request, calls } = createRequest([
        {
            name: "track",
            match: isShareTrack,
            handle: () => {
                const html = trackPageHtml({
                    track_id: "7420006432714688528",
                    trackName: "经过",
                    artistName: "张杰",
                    duration: 215,
                    coverURL: "https://p3-luna.douyinpic.com/img/cover.jpg",
                    album_id: "7420006409478309889",
                    trackInfo: { album: { id: "7420006409478309889", name: "原神" } },
                });
                return ok(html, html);
            },
        },
    ]);
    const fetchCalls: string[] = [];
    const adapter = createQishuiAdapter({
        request,
        fetchImpl: async (url, init) => {
            fetchCalls.push(url);
            assert.equal(init?.redirect, "manual", "必须自己读 Location，不能跟随到底");
            return {
                status: 302,
                headers: {
                    get: (name: string) =>
                        name.toLowerCase() === "location"
                            ? "https://music.douyin.com/qishui/share/track?track_id=7420006432714688528&utm=x"
                            : null,
                },
            };
        },
    });

    const result = await adapter.parseSheet("https://qishui.douyin.com/s/abc123/");
    assert.equal(result.kind, "song");
    if (result.kind !== "song") {
        throw new Error("应为单曲结果");
    }
    assert.equal(result.song.id, "7420006432714688528");
    assert.equal(fetchCalls.length, 1, "短链只跟一跳");
    assert.equal(calls.filter(isShareTrack).length, 1);

    // 纯函数部分（不发请求）
    assert.equal(isQishuiShortLink("https://qishui.douyin.com/s/abc123/"), true);
    assert.equal(isQishuiShortLink("https://music.douyin.com/qishui/share/playlist?playlist_id=1"), false);
    assert.deepEqual(
        extractQishuiTarget("https://music.douyin.com/qishui/share/playlist?playlist_id=7434476168507637799"),
        { kind: "sheet", id: "7434476168507637799" },
    );
    assert.deepEqual(
        extractQishuiTarget("https://music.douyin.com/qishui/share/track?track_id=7420006432714688528"),
        { kind: "song", id: "7420006432714688528" },
    );
    assert.equal(extractQishuiTarget("https://music.douyin.com/qishui/share/playlist"), null);

    console.log("  ✓ [10] 短链 → 单曲 — 1 跳 + redirect=manual");
});

test("11. 短链展开失败（无 302 / 无效码）→ WJ-2005 + 明确文案", async () => {
    const { request } = createRequest([]);
    const adapter = createQishuiAdapter({
        request,
        fetchImpl: async () => ({
            // 实测无效短链：HTTP 200 + {"message":"404 not found"}
            status: 200,
            headers: { get: () => null },
        }),
    });

    await assert.rejects(
        () => adapter.parseSheet("https://qishui.douyin.com/s/AbCdEfG/"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2005");
            assert.equal((error as { message: string }).message, QISHUI_SHORT_LINK_MESSAGE);
            return true;
        },
    );

    console.log("  ✓ [11] 无效短链 — WJ-2005");
});

test("12. 短链跟一跳后真拉歌单（302 → playlist_id → luna）", async () => {
    const tracks = Array.from({ length: 3 }, (_item, index) => makeTrack(index));
    const { request, calls } = createRequest([
        { name: "luna", match: isLuna, handle: () => lunaPage(tracks, { countTracks: 3 }) },
    ]);
    const adapter = createQishuiAdapter({
        request,
        fetchImpl: async () => ({
            status: 302,
            headers: {
                get: (name: string) =>
                    name.toLowerCase() === "location"
                        ? "https://music.douyin.com/qishui/share/playlist?playlist_id=7434476168507637799"
                        : null,
            },
        }),
    });

    const result = await adapter.parseSheet("https://qishui.douyin.com/s/abc123/");
    assert.equal(result.kind, "sheet");
    if (result.kind !== "sheet") {
        throw new Error("应为歌单结果");
    }
    assert.equal(result.sheet.id, "7434476168507637799");
    assert.equal(result.sheet.songCount, 3);
    assert.equal(calls.filter(isLuna).length, 1);

    console.log("  ✓ [12] 短链 → 歌单 — 302 取 id 后只打一次 luna");
});

test("13. parseSongId：抽 track_id；短链返回 null（同步方法不发请求）", () => {
    const adapter = createQishuiAdapter({ request: createRequest([]).request });
    assert.equal(
        adapter.parseSongId("https://music.douyin.com/qishui/share/track?track_id=7420006432714688528"),
        "7420006432714688528",
    );
    assert.equal(adapter.parseSongId("https://qishui.douyin.com/s/abc123/"), null);
    // 歌单链接不是单曲
    assert.equal(
        adapter.parseSongId("https://music.douyin.com/qishui/share/playlist?playlist_id=7434476168507637799"),
        null,
    );
    // 别的平台不给假 id
    assert.equal(adapter.parseSongId("https://music.163.com/song?id=3368796065"), null);
    console.log("  ✓ [13] parseSongId — 只认汽水 track_id");
});

test("14. search：桥不可用 → 空页 isEnd:true（不抛错、不是 null）；非汽水链接 → WJ-2001（零请求）", async () => {
    const { request, calls } = createRequest([]);
    const adapter = createQishuiAdapter({ request });

    // T03 起 search 是真实现：单测没注入请求桥 → 返回空页（而不是 null），且绝不抛错
    const page = await adapter.search("周杰伦");
    assert.ok(page, "桥不可用也应返回空页，而不是 null");
    assert.equal(page.platform, "qishui");
    assert.deepEqual(page.songs, []);
    assert.equal(page.total, 0);
    assert.equal(page.isEnd, true, "桥不可用 = 没有下一页");

    // 空关键词 → 零请求空页
    const blank = await adapter.search("   ");
    assert.ok(blank);
    assert.deepEqual(blank.songs, []);
    assert.equal(blank.isEnd, true);

    await assert.rejects(
        () => adapter.parseSheet("https://y.qq.com/n/ryqq/playlist/8768409528"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001");
            return true;
        },
    );
    assert.equal(calls.length, 0, "桥不可用 / 空词 / 非汽水链接都不该发请求");

    console.log("  ✓ [14] search 空页（非 null）；非汽水 WJ-2001，零请求");
});

test("15. 工具函数：封面拼装 / 毫秒→秒 / _ROUTER_DATA 抠取 / parseUrl 三态", () => {
    // 封面：缺 urls 或 uri 时返回 undefined（交给 UI 占位）
    assert.equal(buildQishuiCoverUrl(null), undefined);
    assert.equal(buildQishuiCoverUrl({ uri: "a" }), undefined);
    assert.equal(buildQishuiCoverUrl({ urls: ["https://x/img/"] }), undefined);
    assert.equal(
        buildQishuiCoverUrl({ uri: "a/b", urls: ["https://x/img/"], template_prefix: "tplv-1" }),
        "https://x/img/a/b~tplv-1-image.image",
    );
    // prefix 缺失时至少给原图，不许拼出 `~undefined-image.image`
    assert.equal(buildQishuiCoverUrl({ uri: "a/b", urls: ["https://x/img"] }), "https://x/img/a/b");

    assert.equal(secondsFromMilliseconds(215493), 215);
    assert.equal(secondsFromMilliseconds(undefined), 0);
    assert.equal(secondsFromMilliseconds(0), 0);

    // 括号配平：字符串里的 `}` 与 `</script>` 都不能让扫描提前收尾
    const nasty = "<script>window._ROUTER_DATA = {\"loaderData\":{\"a\":\"}</script>\",\"b\":1}};</script>";
    assert.deepEqual(extractRouterData(nasty), { loaderData: { a: "}</script>", b: 1 } });
    assert.equal(extractRouterData("<html>没有数据</html>"), null);

    assert.equal(parseUrl("https://music.douyin.com/qishui/share/playlist?playlist_id=1").kind, "sheet");
    assert.equal(parseUrl("https://music.douyin.com/qishui/share/track?track_id=1").kind, "song");
    assert.equal(parseUrl("https://qishui.douyin.com/s/abc").state, "SHORT_LINK");

    console.log("  ✓ [15] 工具函数 — 封面 / 时长 / SSR 数据 / 链接三态");
});

test("16. 含 video 的 media：degraded=false、skipped.video=2、declaredTotal 只算歌曲", async () => {
    // 复刻实测歌单 7595856871446577158：11 条 media = 9 首歌 + 2 个视频（count_tracks=11）
    const tracks = Array.from({ length: 9 }, (_item, index) => makeTrack(index));
    const medias = [
        ...tracks.slice(0, 4).map((track, index) => ({
            id: String(track.id),
            type: "track",
            entity: { track_wrapper: { track } },
            index,
        })),
        makeVideo(0),
        ...tracks.slice(4, 8).map((track, index) => ({
            id: String(track.id),
            type: "track",
            entity: { track_wrapper: { track } },
            index: index + 4,
        })),
        makeVideo(1),
        {
            id: String(tracks[8].id),
            type: "track",
            entity: { track_wrapper: { track: tracks[8] } },
            index: 10,
        },
    ];
    const { request, calls } = createRequest([
        {
            name: "luna",
            match: isLuna,
            handle: () => lunaMediasPage(medias, { nextCursor: "15", countTracks: 11 }),
        },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7595856871446577158");

    assert.equal(sheet.songCount, 9, "9 首歌");
    assert.equal(sheet.declaredTotal, 9, "count_tracks(11) 含 2 个视频，declaredTotal 必须只算歌曲");
    assert.equal(sheet.degraded, false, "跳过视频 ≠ 没拿全，绝不能报 degraded");
    assert.deepEqual((sheet.$raw as { skipped: { video: number; nonTrack: number } }).skipped, {
        video: 2,
        nonTrack: 0,
    });
    // 视频不算「多翻一页」的理由：11 条 media 一次就够
    assert.equal(calls.filter(isLuna).length, 1);

    console.log("  ✓ [16] 含 video — declaredTotal=9 / degraded=false / skipped.video=2");
});

test("17. video + 分页没翻完：degraded=true，且跳过项不会顶高 truncated", async () => {
    // count_tracks=41 但只翻到 20 条（其中 1 个视频）→ 真的没翻完
    const tracks = Array.from({ length: 19 }, (_item, index) => makeTrack(index));
    const medias = [
        ...tracks.map((track, index) => ({
            id: String(track.id),
            type: "track",
            entity: { track_wrapper: { track } },
            index,
        })),
        makeVideo(0),
    ];
    const { request } = createRequest([
        {
            name: "luna",
            match: isLuna,
            handle: () => lunaMediasPage(medias, { nextCursor: "", countTracks: 41 }),
        },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7690781474022866978");

    assert.equal(sheet.songCount, 19);
    assert.equal(sheet.declaredTotal, 40, "41 条 media - 1 个视频 = 40 首");
    assert.equal(sheet.degraded, true, "media 只翻到 20/41 → 必须报降级");
    assert.deepEqual((sheet.$raw as { skipped: { video: number } }).skipped.video, 1);

    console.log("  ✓ [17] video + 未翻完 — declaredTotal=40 / degraded=true / skipped.video=1");
});

test("18. SSR 兜底也认 video：41 条 media 含 1 视频 → degraded=false、skipped.video=1", async () => {
    // 复刻实测歌单 7690781474022866978（40 首歌 + 1 个视频，SSR 一次全给）
    const tracks = Array.from({ length: 40 }, (_item, index) => makeTrack(index));
    const medias = [
        ...tracks.map((track, index) => ({
            id: String(track.id),
            type: "track",
            entity: { track },
            index,
        })),
        makeVideo(0),
    ];
    const { request } = createRequest([
        { name: "luna", match: isLuna, handle: () => httpError(503) },
        {
            name: "share",
            match: isSharePlaylist,
            handle: () => {
                const html = sharePageHtml([], { countTracks: 41, medias });
                return ok(html, html);
            },
        },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7690781474022866978");

    assert.equal(sheet.songCount, 40);
    assert.equal(sheet.declaredTotal, 40, "41 - 1 视频 = 40 首");
    assert.equal(sheet.degraded, false, "41 条 media 全部拿到，不算降级");
    assert.deepEqual((sheet.$raw as { skipped: { video: number } }).skipped.video, 1);

    console.log("  ✓ [18] SSR + video — declaredTotal=40 / degraded=false");
});

test("19. 非歌曲条目（电台等）也计入 skipped.nonTrack，不会伪装成 degraded", async () => {
    const tracks = Array.from({ length: 3 }, (_item, index) => makeTrack(index));
    const medias = [
        ...tracks.map((track, index) => ({
            id: String(track.id),
            type: "track",
            entity: { track_wrapper: { track } },
            index,
        })),
        // 既没有 track 也不是 video 的条目
        { id: "9001", type: "podcast", entity: { podcast: {} }, index: 3 },
        // 有 track 但缺 id / 缺歌名 → 也无法落库，同样算跳过
        {
            id: "9002",
            type: "track",
            entity: { track_wrapper: { track: { name: "", duration: 1000, artists: [] } } },
            index: 4,
        },
    ];
    const { request } = createRequest([
        { name: "luna", match: isLuna, handle: () => lunaMediasPage(medias, { countTracks: 5 }) },
    ]);
    const adapter = createQishuiAdapter({ request });
    const sheet = await adapter.getSheetDetail("7434476168507637799");

    assert.equal(sheet.songCount, 3);
    assert.equal(sheet.declaredTotal, 3, "5 条 media - 2 条跳过 = 3 首");
    assert.equal(sheet.degraded, false);
    assert.deepEqual((sheet.$raw as { skipped: { video: number; nonTrack: number } }).skipped, {
        video: 0,
        nonTrack: 2,
    });

    console.log("  ✓ [19] 非歌曲条目 — skipped.nonTrack=2、declaredTotal=3");
});

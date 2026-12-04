/**
 * @file __tests__/migu.test.ts
 * @description
 * 咪咕（`mg`）搜索适配器单测（W4）。
 *
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/migu.test.ts`
 *
 * 守的是：
 * 1. **id 口径**：对外 `id` = `copyrightId` → `contentId` → `id`，三 id 全留在 `$raw`；
 * 2. **固定 20 条/页** + `isEnd` 口径（本页不足 20 或已覆盖 `totalCount`）；
 * 3. **空关键词零请求**；HTTP / 业务码 / 网络失败返回**空页**（不抛错）；
 * 4. **时长二级请求保护**：按 `albumId` 去重 + 缓存（TTL / 上限）+ in-flight 复用 +
 *    每页只补前 15 个候选 + 单专辑失败降级 0；
 * 5. `mm:ss` / `hh:mm:ss` 解析；缺歌名 / 缺 id 的条目不占列表位；
 * 6. **不做链接解析**：`parseSheet` / `getSheetDetail` 抛 `WJ-2004` 且零请求，`parseSongId` 恒 null；
 * 7. 适配器能力位：`tier=1` / `verified=true` / `importSource=false`。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    createMiguAdapter,
    extractMiguSongIds,
    mapMiguSong,
    parseMiguLength,
    pickMiguCover,
    MIGU_ALBUM_CACHE_MAX,
    MIGU_ALBUM_CACHE_TTL_MS,
    MIGU_ALBUM_FETCH_CONCURRENCY,
    MIGU_ALBUM_SONG_URL,
    MIGU_DURATION_FILL_LIMIT,
    MIGU_SEARCH_PAGE_SIZE,
    MIGU_SEARCH_URL,
    type IMiguSong,
} from "../adapters/migu";
import type { IAdapterRequestOptions, IAdapterResponse, AdapterRequest } from "../types";

/** 一次被记录的请求 */
interface IRecordedRequest {
    url: string;
    params: Record<string, unknown>;
}

/** 造一条搜索歌曲 */
function makeSong(overrides: Partial<IMiguSong> = {}): IMiguSong {
    return {
        id: "3790007",
        contentId: "600902000006889366",
        copyrightId: "60054701923",
        name: "晴天",
        singers: [{ id: "112", name: "周杰伦" }],
        albums: [{ id: "8592", name: "叶惠美", type: "1" }],
        imgItems: [
            { imgSizeType: "01", img: "http://d.musicapp.migu.cn/small.webp" },
            { imgSizeType: "03", img: "https://d.musicapp.migu.cn/big.webp" },
        ],
        ...overrides,
    };
}

/** 造一次成功响应 */
function okResponse<T>(data: T, url: string): IAdapterResponse<unknown> {
    return { data, status: 200, url, rawText: "", verdict: "ok", elapsedMs: 1 };
}

/**
 * 造假请求：按 URL 分流搜索 / 专辑曲目，并记录全部请求。
 *
 * @param albumSong 专辑曲目响应（可抛错模拟网络失败）
 * @returns `request` + `calls`
 */
function makeRequest(args: {
    search?: unknown;
    albumSong?: (albumId: string) => unknown;
}): { request: AdapterRequest; calls: IRecordedRequest[] } {
    const calls: IRecordedRequest[] = [];
    const request: AdapterRequest = async (options: IAdapterRequestOptions) => {
        calls.push({
            url: options.url,
            params: (options.params ?? {}) as Record<string, unknown>,
        });
        if (options.url === MIGU_SEARCH_URL) {
            return okResponse(args.search, options.url);
        }
        if (options.url === MIGU_ALBUM_SONG_URL) {
            const albumId = String(options.params?.albumId ?? "");
            const data = args.albumSong ? args.albumSong(albumId) : { code: "000000", data: { songList: [] } };
            if (data instanceof Error) {
                throw data;
            }
            return okResponse(data, options.url);
        }
        throw new Error(`unexpected url: ${options.url}`);
    };
    return { request, calls };
}

/** 统计某个 URL 的请求次数 */
function countByUrl(calls: IRecordedRequest[], url: string): number {
    return calls.filter((call) => call.url === url).length;
}

/**
 * 轮询等待条件成立（用于「受控并发」用例观察在飞请求数）。
 *
 * @param condition 条件
 * @param timeoutMs 超时（默认 2s，测试环境足够）
 */
async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const startedAt = Date.now();
    while (!condition()) {
        if (Date.now() - startedAt > timeoutMs) {
            throw new Error("waitFor 等待超时");
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
}

/* -------------------------------------------------------------------------- */
/* 纯函数                                                                      */
/* -------------------------------------------------------------------------- */

test("[parseMiguLength] mm:ss 与 hh:mm:ss 都按正确语义解析，非法值 0", () => {
    assert.equal(parseMiguLength("04:30"), 270);
    assert.equal(parseMiguLength("00:04:30"), 270, "三段式按 h:mm:ss 解释（晴天 4:30）");
    assert.equal(parseMiguLength("00:03:02"), 182);
    assert.equal(parseMiguLength("1:02:03"), 3723);
    assert.equal(parseMiguLength(""), 0);
    assert.equal(parseMiguLength(null), 0);
    assert.equal(parseMiguLength("abc"), 0);
    assert.equal(parseMiguLength("1:2:3:4"), 0);
    assert.equal(parseMiguLength("-1:30"), 0);
});

test("[mapMiguSong] id=copyrightId，歌手/专辑/封面/$raw 三 id 全对", () => {
    const song = mapMiguSong(makeSong());
    assert.ok(song);
    assert.equal(song?.platform, "mg");
    assert.equal(song?.id, "60054701923", "首选 copyrightId");
    assert.equal(song?.title, "晴天");
    assert.equal(song?.artist, "周杰伦");
    assert.deepEqual(song?.artists, ["周杰伦"]);
    assert.equal(song?.album, "叶惠美");
    assert.equal(song?.albumId, "8592");
    assert.equal(song?.duration, 0, "搜索接口没有时长，先给 0 等二级回填");
    assert.equal(song?.artwork, "https://d.musicapp.migu.cn/big.webp", "取 imgSizeType 最大者并转 https");
    const raw = song?.$raw as Record<string, unknown>;
    assert.equal(raw.songId, "3790007");
    assert.equal(raw.contentId, "600902000006889366");
    assert.equal(raw.copyrightId, "60054701923");
    assert.equal(raw.albumId, "8592");
    assert.equal(raw.name, "晴天", "原始字段必须保留");
});

test("[mapMiguSong] id 回退链：copyrightId → contentId → id；缺歌名丢弃", () => {
    assert.equal(extractMiguSongIds(makeSong({ copyrightId: "" })).primary, "600902000006889366");
    assert.equal(
        extractMiguSongIds(makeSong({ copyrightId: "", contentId: "" })).primary,
        "3790007",
    );
    assert.equal(mapMiguSong(makeSong({ name: "   " })), null, "缺歌名不占列表位");
    assert.equal(mapMiguSong(makeSong({ id: "", contentId: "", copyrightId: "" })), null, "三 id 全缺丢弃");
});

test("[pickMiguCover] 空 / 非法 imgItems 返回 undefined", () => {
    assert.equal(pickMiguCover(undefined), undefined);
    assert.equal(pickMiguCover([]), undefined);
    assert.equal(pickMiguCover([{ imgSizeType: "01", img: "" }]), undefined);
});

/* -------------------------------------------------------------------------- */
/* 搜索                                                                       */
/* -------------------------------------------------------------------------- */

test("[search] 正常映射 + 请求参数 + 固定每页 20", async () => {
    const rows = Array.from({ length: 20 }, (_, index) =>
        makeSong({
            id: `37900${index}`,
            contentId: `content-${index}`,
            copyrightId: index === 0 ? "60054701923" : `cp-${index}`,
            // 全部落在同一张专辑（避免 15 张专辑的二级请求影响断言，且验证同专辑去重）
            albums: [{ id: "8592", name: "叶惠美", type: "1" }],
        }),
    );
    const { request, calls } = makeRequest({
        search: {
            code: "000000",
            songResultData: {
                totalCount: "412",
                result: rows,
            },
        },
        albumSong: () => ({
            code: "000000",
            data: { songList: [{ songId: "379000", length: "00:04:30" }] },
        }),
    });
    const adapter = createMiguAdapter({ request });
    const page = await adapter.search("周杰伦", 1);
    assert.ok(page);
    assert.equal(page?.platform, "mg");
    assert.equal(page?.keyword, "周杰伦");
    assert.equal(page?.page, 1);
    assert.equal(page?.pageSize, MIGU_SEARCH_PAGE_SIZE);
    assert.equal(page?.pageSize, 20);
    assert.equal(page?.total, 412);
    assert.equal(page?.isEnd, false, "本页 20 条且 20 < 412，还有下一页");
    assert.equal(page?.songs.length, 20);
    assert.equal(page?.songs[0].id, "60054701923");
    assert.equal(page?.songs[0].duration, 270, "时长由专辑曲目接口回填");

    const searchCall = calls.find((call) => call.url === MIGU_SEARCH_URL);
    assert.ok(searchCall);
    assert.equal(searchCall?.params.ua, "Android_migu");
    assert.equal(searchCall?.params.version, "5.0.1");
    assert.equal(searchCall?.params.text, "周杰伦");
    assert.equal(searchCall?.params.pageNo, 1);
    assert.equal(searchCall?.params.pageSize, 20);
    assert.equal(searchCall?.params.searchSwitch, '{"song":1}');
});

test("[search] isEnd：本页不足 20 即到底；覆盖 totalCount 也到底", async () => {
    const partial = makeRequest({
        search: { code: "000000", songResultData: { totalCount: "412", result: [makeSong()] } },
    });
    const partialAdapter = createMiguAdapter({ request: partial.request });
    const partialPage = await partialAdapter.search("周杰伦", 2);
    assert.equal(partialPage?.isEnd, true, "本页 1 条 < 20");

    const full = Array.from({ length: 20 }, (_, index) =>
        makeSong({ id: `song-${index}`, copyrightId: `cp-${index}`, albums: [{ id: `album-${index}` }] }),
    );
    const last = makeRequest({
        search: { code: "000000", songResultData: { totalCount: "412", result: full } },
    });
    const lastAdapter = createMiguAdapter({ request: last.request });
    const lastPage = await lastAdapter.search("周杰伦", 21);
    assert.equal(lastPage?.isEnd, true, "21 × 20 = 420 ≥ 412");
});

test("[search] 空关键词零请求", async () => {
    const { request, calls } = makeRequest({ search: { code: "000000", songResultData: { result: [] } } });
    const adapter = createMiguAdapter({ request });
    const page = await adapter.search("   ", 1);
    assert.ok(page);
    assert.deepEqual(page?.songs, []);
    assert.equal(page?.total, 0);
    assert.equal(page?.isEnd, true);
    assert.deepEqual(calls, [], "空关键词不许发请求");
});

test("[search] HTTP 失败 / 业务码失败 / 网络异常都返回空页，不抛错", async () => {
    const httpRequest: AdapterRequest = async (options) => ({
        data: null,
        status: 503,
        url: options.url,
        rawText: "",
        verdict: "unknown",
    });
    const httpAdapter = createMiguAdapter({ request: httpRequest });
    const httpPage = await httpAdapter.search("周杰伦", 1);
    assert.ok(httpPage);
    assert.equal(httpPage?.total, 0);
    assert.equal(httpPage?.isEnd, true);
    assert.deepEqual(httpPage?.songs, []);

    const codeRequest: AdapterRequest = async (options) =>
        okResponse({ code: "299996", info: "路由请求不支持" }, options.url);
    const codeAdapter = createMiguAdapter({ request: codeRequest });
    const codePage = await codeAdapter.search("周杰伦", 1);
    assert.ok(codePage);
    assert.deepEqual(codePage?.songs, []);

    const throwingRequest: AdapterRequest = async () => {
        throw new Error("network down");
    };
    const throwingAdapter = createMiguAdapter({ request: throwingRequest });
    const throwingPage = await throwingAdapter.search("周杰伦", 1);
    assert.ok(throwingPage, "失败也要有空页对象");
    assert.equal(throwingPage?.isEnd, true);
});

test("[search] 缺歌名 / 缺 id 的条目丢弃，不影响其它条目", async () => {
    const { request } = makeRequest({
        search: {
            code: "000000",
            songResultData: {
                totalCount: "2",
                result: [makeSong({ name: "" }), makeSong({ copyrightId: "", contentId: "", id: "" }), makeSong()],
            },
        },
    });
    const adapter = createMiguAdapter({ request });
    const page = await adapter.search("周杰伦", 1);
    assert.equal(page?.songs.length, 1, "两条脏数据被丢弃，只留一条");
    assert.equal(page?.songs[0].id, "60054701923");
});

/* -------------------------------------------------------------------------- */
/* 时长二级请求                                                               */
/* -------------------------------------------------------------------------- */

test("[duration] 同专辑多首只发一次请求；第二次搜索命中缓存", async () => {
    const albumOrder: string[] = [];
    const { request, calls } = makeRequest({
        search: {
            code: "000000",
            songResultData: {
                totalCount: "3",
                result: [
                    makeSong({ id: "1", copyrightId: "cp-1" }),
                    makeSong({ id: "2", copyrightId: "cp-2" }),
                    makeSong({ id: "3", copyrightId: "cp-3" }),
                ],
            },
        },
        albumSong: (albumId) => {
            albumOrder.push(albumId);
            return {
                code: "000000",
                data: {
                    songList: [
                        { songId: "1", length: "00:04:30" },
                        { songId: "2", length: "00:03:00" },
                        { songId: "3", length: "00:02:10" },
                    ],
                },
            };
        },
    });
    const adapter = createMiguAdapter({ request });

    const first = await adapter.search("周杰伦", 1);
    assert.deepEqual(first?.songs.map((song) => song.duration), [270, 180, 130]);
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 1, "同一专辑只发一次");
    assert.deepEqual(albumOrder, ["8592"], "请求串行且按 albumId 去重");

    const second = await adapter.search("周杰伦", 1);
    assert.deepEqual(second?.songs.map((song) => song.duration), [270, 180, 130]);
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 1, "缓存命中，不再请求");
});

test("[duration] 缓存 TTL 过后重新请求", async () => {
    let clock = 1_000_000;
    const { request, calls } = makeRequest({
        search: {
            code: "000000",
            songResultData: { totalCount: "1", result: [makeSong()] },
        },
        albumSong: () => ({ code: "000000", data: { songList: [{ songId: "3790007", length: "04:30" }] } }),
    });
    const adapter = createMiguAdapter({ request, now: () => clock });

    await adapter.search("周杰伦", 1);
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 1);

    clock += MIGU_ALBUM_CACHE_TTL_MS - 1;
    await adapter.search("周杰伦", 1);
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 1, "TTL 内仍命中缓存");

    clock += 2;
    await adapter.search("周杰伦", 1);
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 2, "TTL 过期后重新请求");
});

test("[duration] 单专辑失败只降级 duration=0，不拖垮整页、不写负缓存", async () => {
    const { request, calls } = makeRequest({
        search: {
            code: "000000",
            songResultData: { totalCount: "2", result: [makeSong(), makeSong({ id: "9", copyrightId: "cp-9", albums: [{ id: "bad-album" }] })] },
        },
        albumSong: (albumId) => {
            if (albumId === "bad-album") {
                return new Error("boom");
            }
            return { code: "000000", data: { songList: [{ songId: "3790007", length: "00:04:30" }] } };
        },
    });
    const adapter = createMiguAdapter({ request });
    const page = await adapter.search("周杰伦", 1);
    assert.equal(page?.songs.length, 2);
    assert.equal(page?.songs[0].duration, 270);
    assert.equal(page?.songs[1].duration, 0, "失败专辑的歌曲时长按未知");
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 2);

    // 失败不写负缓存：下一次还会重试该专辑（成功的那张走缓存，所以只多 1 次）
    const again = await adapter.search("周杰伦", 1);
    assert.equal(again?.songs[1].duration, 0);
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 3, "失败的专辑下次仍会重试（无负缓存），成功的走缓存");
});

test("[duration] 每页最多补前 5 个候选涉及的去重专辑（P2-1：15 → 5）", async () => {
    const albumIds: string[] = [];
    const rows = Array.from({ length: 20 }, (_, index) =>
        makeSong({
            id: `s-${index}`,
            copyrightId: `cp-${index}`,
            albums: [{ id: `album-${index}` }],
        }),
    );
    const { request, calls } = makeRequest({
        search: { code: "000000", songResultData: { totalCount: "412", result: rows } },
        albumSong: (albumId) => {
            albumIds.push(albumId);
            return { code: "000000", data: { songList: [] } };
        },
    });
    const adapter = createMiguAdapter({ request });
    await adapter.search("周杰伦", 1);
    assert.equal(MIGU_DURATION_FILL_LIMIT, 5);
    assert.equal(countByUrl(calls, MIGU_ALBUM_SONG_URL), 5, "只补前 5 个候选");
    assert.deepEqual(albumIds, ["album-0", "album-1", "album-2", "album-3", "album-4"]);
});

test("[duration] 有界并发：最多 3 张专辑同时在飞，删掉并发限制用例会红", async () => {
    assert.equal(MIGU_ALBUM_FETCH_CONCURRENCY, 3);
    const rows = Array.from({ length: 20 }, (_, index) =>
        makeSong({
            id: `s-${index}`,
            copyrightId: `cp-${index}`,
            albums: [{ id: `album-${index}` }],
        }),
    );

    interface IGate {
        albumId: string;
        released: boolean;
        release: () => void;
    }
    const gates: IGate[] = [];
    let active = 0;
    let peak = 0;
    let albumCalls = 0;

    const request: AdapterRequest = async (options) => {
        if (options.url === MIGU_SEARCH_URL) {
            return okResponse(
                { code: "000000", songResultData: { totalCount: "412", result: rows } },
                options.url,
            );
        }
        albumCalls += 1;
        active += 1;
        peak = Math.max(peak, active);
        const albumId = String(options.params?.albumId ?? "");
        return new Promise<IAdapterResponse<unknown>>((resolve) => {
            gates.push({
                albumId,
                released: false,
                release: () => {
                    active -= 1;
                    resolve(okResponse({ code: "000000", data: { songList: [] } }, options.url));
                },
            });
        });
    };

    const adapter = createMiguAdapter({ request });
    const searchPromise = adapter.search("周杰伦", 1);

    // 首轮：并发上限 3，只发 3 张
    await waitFor(() => gates.length >= 3);
    assert.equal(gates.length, 3, "首轮最多 3 个在飞");
    assert.equal(peak, 3, "并发峰值必须等于上限（不是串行）");

    // 放行第 1 个 → 第 4 个立刻补位，峰值仍为 3
    gates[0]?.release();
    gates[0]!.released = true;
    await waitFor(() => gates.length >= 4);
    assert.equal(peak, 3, "补位后峰值不得超过 3");

    // 再放行第 2 个 → 第 5 个补位；之后放完剩下的
    gates[1]?.release();
    gates[1]!.released = true;
    await waitFor(() => gates.length >= 5);
    assert.equal(albumCalls, 5, "只补前 5 个候选涉及的专辑");

    for (const gate of gates) {
        if (!gate.released) {
            gate.released = true;
            gate.release();
        }
    }
    await searchPromise;

    assert.equal(peak, 3, "全程并发峰值不得超过 3");
    assert.equal(albumCalls, 5, "总专辑请求数 = 前 5 个候选取并集");
    assert.equal(active, 0, "全部请求都已收尾");
});

test("[duration] 缓存上限与并发上限常量锁定（防无界增长 / 无限并发）", () => {
    assert.equal(MIGU_ALBUM_CACHE_MAX, 300);
    assert.equal(MIGU_ALBUM_FETCH_CONCURRENCY, 3);
});

test("[duration] in-flight 复用：并发搜索同一专辑只发一次请求", async () => {
    let resolveAlbum: ((value: unknown) => void) | null = null;
    const albumPromise = new Promise<unknown>((resolve) => {
        resolveAlbum = resolve;
    });
    let albumCalls = 0;
    const request: AdapterRequest = async (options) => {
        if (options.url === MIGU_SEARCH_URL) {
            return okResponse(
                { code: "000000", songResultData: { totalCount: "1", result: [makeSong()] } },
                options.url,
            );
        }
        albumCalls += 1;
        const data = await albumPromise;
        return okResponse(data, options.url);
    };
    const adapter = createMiguAdapter({ request });
    const first = adapter.search("周杰伦", 1);
    const second = adapter.search("周杰伦", 1);
    // 让 in-flight 请求先挂住，再放行
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveAlbum?.({ code: "000000", data: { songList: [{ songId: "3790007", length: "04:30" }] } });
    const [pageA, pageB] = await Promise.all([first, second]);
    assert.equal(albumCalls, 1, "同一专辑的并发请求必须复用");
    assert.equal(pageA?.songs[0].duration, 270);
    assert.equal(pageB?.songs[0].duration, 270);
});

/* -------------------------------------------------------------------------- */
/* 能力位 / 不支持解析                                                          */
/* -------------------------------------------------------------------------- */

test("[adapter] 能力位：tier=1 / verified=true / importSource=false", () => {
    const adapter = createMiguAdapter();
    assert.equal(adapter.platform, "mg");
    assert.equal(adapter.displayName, "咪咕音乐");
    assert.equal(adapter.tier, 1);
    assert.equal(adapter.verified, true);
    assert.equal(adapter.importSource, false);
});

test("[adapter] 不做链接解析：parseSheet / getSheetDetail 抛 WJ-2004 且零请求", async () => {
    const { request, calls } = makeRequest({});
    const adapter = createMiguAdapter({ request });

    await assert.rejects(
        () => adapter.parseSheet("https://music.migu.cn/v3/music/playlist/1"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2004");
            assert.ok(/暂不支持咪咕/.test((error as { message: string }).message));
            return true;
        },
    );
    await assert.rejects(
        () => adapter.getSheetDetail("123"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2004");
            return true;
        },
    );
    assert.equal(adapter.parseSongId("https://music.migu.cn/v3/music/playlist/1"), null);
    assert.deepEqual(calls, [], "链接解析分支必须是零请求");
});
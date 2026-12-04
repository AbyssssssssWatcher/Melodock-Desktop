/**
 * @file main/__tests__/folia-provider-qq.test.ts
 * @description
 * 「QQ 数据层 → Folia 形状」映射单测（P0-3）。
 *
 * 重点守三件事：
 * 1. **形状**：分页接口 `{items,hasMore,nextOffset}`、列表接口数组、探索页 `{sections}`，
 *    与 Folia `melodockProvider.ts` 的调用处一一对应；
 * 2. **id**：歌曲 `tx::<songmid>`、歌单 `tx::playlist::`、专辑 `tx::album::`、榜单
 *    `tx::toplist::` —— `playlistTracks` 只拿到一个字符串，必须靠前缀分流；
 * 3. **回落**：QQ 返回 `needLogin` / 空 / 出错时数据源给 `null`，`resolveProviderPayload`
 *    必须改走渲染层桥（未登录时 F 资料库不能整页空）。
 *
 * 不真起子进程：`IQqPlatformData` 全部用 mock。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-provider-qq.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
// 单测日志只进内存 stub：不让假数据写进真机 main.log。
import "./helpers/inMemoryLogger";

import { getProviderPrimary, resolveProviderPayload, setProviderPrimary, type IFoliaProviderSource } from "../folia/provider-api";
import {
    createQqProviderSource,
    TX_ALBUM_PREFIX,
    TX_PLAYLIST_PREFIX,
    TX_SONG_PREFIX,
    TX_TOPLIST_PREFIX,
    type IQqPlatformData,
} from "../folia/provider-qq";
import type {
    MeloAlbum,
    MeloPage,
    MeloPlaylist,
    MeloSong,
    MeloToplist,
    MeloToplistGroup,
} from "../qq-api/data";

/** 造一页 */
const page = <T>(items: T[], hasMore = false, nextOffset = items.length): MeloPage<T> => ({
    items,
    hasMore,
    nextOffset,
});

/** 造一首歌 */
const song = (mid: string, name = `歌-${mid}`, songId?: string): MeloSong => ({
    platform: "tx",
    id: mid,
    ...(songId ? { songId } : {}),
    name,
    singer: "歌手甲 / 歌手乙",
    album: "专辑甲",
    duration: 200,
    cover: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${mid}.jpg`,
});

/** 造一个歌单 */
const playlist = (id: string, name = `歌单-${id}`): MeloPlaylist => ({
    id,
    name,
    cover: "https://example.com/cover.jpg",
    songCount: 42,
    creator: "清绾",
});

/** 造一张专辑 */
const album = (mid: string, name = `专辑-${mid}`): MeloAlbum => ({
    albumMid: mid,
    name,
    singer: "李怡然同学",
    cover: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${mid}.jpg`,
    trackCount: 2,
});

/** 造一个榜单 */
const toplist = (id: string, title = `榜-${id}`): MeloToplist => ({
    id,
    title,
    cover: "https://example.com/toplist.jpg",
    total: 100,
    updateTime: "2026-11-17",
});

/**
 * 可观测的 mock 数据层。
 *
 * @param overrides 局部覆盖（例如让某个方法返回 needLogin）
 * @returns mock + 调用记录
 */
function createMockData(overrides: Partial<IQqPlatformData> = {}): {
    data: IQqPlatformData;
    calls: { name: string; args: unknown[] }[];
} {
    const calls: { name: string; args: unknown[] }[] = [];
    const note = (name: string, ...args: unknown[]): void => {
        calls.push({ name, args });
    };
    const data: IQqPlatformData = {
        async getUserPlaylists(p = 1, l = 20) {
            note("getUserPlaylists", p, l);
            return page([playlist("101"), playlist("102")]);
        },
        async getPlaylistTracks(tid, p = 1, l = 100) {
            note("getPlaylistTracks", tid, p, l);
            return page([song("m1", "来自私有歌单")]);
        },
        async getUserAlbums(p = 1, l = 20) {
            note("getUserAlbums", p, l);
            return page([album("ALB1")]);
        },
        async getAlbumTracks(mid, p = 1, l = 100) {
            note("getAlbumTracks", mid, p, l);
            return page([song("m2", "专辑曲目")]);
        },
        async getDaily() {
            note("getDaily");
            return page([song("m3", "每日推荐")]);
        },
        async getPersonalFm(p = 1, l = 10) {
            note("getPersonalFm", p, l);
            return page([song("m4", "私人FM")]);
        },
        async getGuessYouLike() {
            note("getGuessYouLike");
            return page([song("m5", "猜你喜欢")]);
        },
        async getRecommendPlaylists(p = 1, l = 25) {
            note("getRecommendPlaylists", p, l);
            return page([playlist("201", "推荐歌单甲"), playlist("202", "推荐歌单乙")]);
        },
        async getToplists() {
            note("getToplists");
            const groups: MeloToplistGroup[] = [
                { id: "0", name: "巅峰榜", toplists: [toplist("62", "飙升榜"), toplist("26", "热歌榜")] },
                { id: "1", name: "地区榜", toplists: [toplist("5", "内地榜")] },
            ];
            return page(groups);
        },
        async getToplistDetail(id, p = 1, l = 20) {
            note("getToplistDetail", id, p, l);
            return { ...page([song("m6", `榜单 ${id} 歌曲`)]), toplist: toplist(String(id)) };
        },
        async getSimilarSongs(mid) {
            note("getSimilarSongs", mid);
            return page([song("m7", "相似歌曲")]);
        },
        async getRecentPlay() {
            note("getRecentPlay");
            return { items: [], hasMore: false, nextOffset: 0, needLocalHistory: true };
        },
        async getLikedSongs(p = 1, l = 100) {
            note("getLikedSongs", p, l);
            return page([song("m8", "喜欢的歌")]);
        },
        ...overrides,
    };
    return { data, calls };
}

test("playlists：QQ 歌单 → Folia 分页（tx::playlist:: 前缀 + trackCount/coverUrl）", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);
    const result = (await source.request("playlists", { offset: 0, limit: 20 })) as {
        items: Record<string, unknown>[];
        hasMore: boolean;
        nextOffset: number;
    };

    assert.ok(result, "有数据时必须返回分页，而不是 null");
    assert.equal(result.items.length, 2);
    assert.equal(result.nextOffset, 2);
    assert.equal(result.hasMore, false);
    assert.equal(result.items[0].id, `${TX_PLAYLIST_PREFIX}101`);
    assert.equal(result.items[0].name, "歌单-101");
    assert.equal(result.items[0].type, "playlist");
    assert.equal(result.items[0].trackCount, 42);
    assert.equal(result.items[0].coverUrl, "https://example.com/cover.jpg");
});

test("playlists：「我喜欢」改名成「QQ 音乐 · 我喜欢」，否则会被本地那张同名卡吞掉", async () => {
    const { data } = createMockData({
        async getUserPlaylists() {
            // 真机形状：收藏项只有 dirName，归一后 name === "我喜欢"、没有 songCount
            return page([
                { id: "8768409528", name: "我喜欢", creator: "Ivan" },
                playlist("101", "压力释放qq"),
            ]);
        },
    });
    const source = createQqProviderSource(data);
    const result = (await source.request("playlists", { offset: 0, limit: 20 })) as {
        items: Record<string, unknown>[];
    };

    assert.equal(result.items[0].id, `${TX_PLAYLIST_PREFIX}8768409528`, "id 不变：点开仍走 QQ 歌单曲目");
    assert.equal(result.items[0].name, "QQ 音乐 · 我喜欢");
    assert.notEqual(result.items[0].name, "我喜欢", "不能与 MD 本地「我喜欢」同名（合并规则保留本地）");
    assert.equal(result.items[0].description, "QQ 音乐 · 账号「我喜欢」");
    // 其它歌单的名字原样保留
    assert.equal(result.items[1].name, "压力释放qq");
});

test("albums：收藏专辑为空 / 未登录 → 用公开新碟兜底（专辑页不能空）", async () => {
    let fallbackCalls = 0;
    const { data } = createMockData({
        async getUserAlbums() {
            return { items: [], hasMore: false, nextOffset: 0, needLogin: true };
        },
    });
    const source = createQqProviderSource(data, {
        async loadPublicAlbums(offset, limit) {
            fallbackCalls += 1;
            assert.deepEqual([offset, limit], [0, 20]);
            return {
                items: [
                    {
                        id: `${TX_ALBUM_PREFIX}NEW1`,
                        name: "新碟甲",
                        type: "album",
                        description: "QQ 音乐 · 新碟上架",
                    },
                ],
                hasMore: false,
                nextOffset: 1,
            };
        },
    });

    const result = (await source.request("albums", { offset: 0, limit: 20 })) as {
        items: Record<string, unknown>[];
        hasMore: boolean;
    };
    assert.equal(fallbackCalls, 1);
    assert.equal(result.items[0].id, `${TX_ALBUM_PREFIX}NEW1`);
    assert.equal(result.items[0].description, "QQ 音乐 · 新碟上架");
    assert.equal(result.hasMore, false, "兜底只给一页（否则 Folia 专辑页会无限翻页）");
});

test("albums：有 QQ 收藏时不用公开兜底", async () => {
    let fallbackCalls = 0;
    const { data } = createMockData();
    const source = createQqProviderSource(data, {
        async loadPublicAlbums() {
            fallbackCalls += 1;
            return null;
        },
    });
    const result = (await source.request("albums", { offset: 0, limit: 20 })) as {
        items: Record<string, unknown>[];
    };
    assert.equal(fallbackCalls, 0);
    assert.equal(result.items[0].id, `${TX_ALBUM_PREFIX}ALB1`);
});

test("playlists：offset→page 换算（Folia 只给 offset，数据层吃 page）", async () => {
    const seen: unknown[][] = [];
    const { data } = createMockData({
        async getUserPlaylists(p = 1) {
            seen.push([p]);
            return page([playlist("101")]);
        },
    });
    const source = createQqProviderSource(data);
    await source.request("playlists", { offset: 40, limit: 20 });
    await source.request("playlists", { offset: 80, limit: 20 });
    assert.deepEqual(seen, [[3], [5]]);
});

test("playlists：未登录（needLogin）→ null（交给回落）", async () => {
    const { data } = createMockData({
        async getUserPlaylists() {
            return { items: [], hasMore: false, nextOffset: 0, needLogin: true };
        },
    });
    const source = createQqProviderSource(data);
    assert.equal(await source.request("playlists", { offset: 0, limit: 20 }), null);
});

test("albums：收藏专辑 → Folia 分页（tx::album::，type=album）", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);
    const result = (await source.request("albums", { offset: 0, limit: 20 })) as {
        items: Record<string, unknown>[];
    };
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].id, `${TX_ALBUM_PREFIX}ALB1`);
    assert.equal(result.items[0].type, "album");
    assert.equal(result.items[0].name, "专辑-ALB1");
});

test("playlistTracks：tx::playlist:: → getPlaylistTracks，歌曲 id 统一 tx::<songmid>", async () => {
    const { data, calls } = createMockData();
    const source = createQqProviderSource(data);
    const result = (await source.request("playlistTracks", {
        id: `${TX_PLAYLIST_PREFIX}123`,
        offset: 0,
        limit: 50,
    })) as { items: Record<string, unknown>[]; hasMore: boolean; nextOffset: number };

    assert.deepEqual(calls.find((call) => call.name === "getPlaylistTracks")?.args, ["123", 1, 50]);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].id, `${TX_SONG_PREFIX}m1`);
    assert.equal(result.items[0].name, "来自私有歌单");
    assert.deepEqual(result.items[0].artists, ["歌手甲", "歌手乙"]);
    assert.equal(result.items[0].durationMs, 200_000);
    assert.equal(result.items[0].albumId, `${TX_SONG_PREFIX}m1-album`);
});

test("playlistTracks：tx::toplist:: 分流到 getToplistDetail（探索里的榜单卡片点开）", async () => {
    const { data, calls } = createMockData();
    const source = createQqProviderSource(data);
    const result = (await source.request("playlistTracks", {
        id: `${TX_TOPLIST_PREFIX}62`,
        offset: 20,
        limit: 20,
    })) as { items: Record<string, unknown>[] };

    assert.deepEqual(calls.find((call) => call.name === "getToplistDetail")?.args, ["62", 2, 20]);
    assert.equal(result.items[0].name, "榜单 62 歌曲");
});

test("playlistTracks：裸数字 id 兜底当歌单（历史 / 调试调用）", async () => {
    const { data, calls } = createMockData();
    const source = createQqProviderSource(data);
    await source.request("playlistTracks", { id: "9082901147", offset: 0, limit: 3 });
    assert.deepEqual(calls.find((call) => call.name === "getPlaylistTracks")?.args, ["9082901147", 1, 3]);
});

test("albumTracks：tx::album:: → getAlbumTracks", async () => {
    const { data, calls } = createMockData();
    const source = createQqProviderSource(data);
    const result = (await source.request("albumTracks", { id: `${TX_ALBUM_PREFIX}ALB1`, offset: 0, limit: 100 })) as {
        items: Record<string, unknown>[];
    };
    assert.deepEqual(calls.find((call) => call.name === "getAlbumTracks")?.args, ["ALB1", 1, 100]);
    assert.equal(result.items[0].id, `${TX_SONG_PREFIX}m2`);
});

test("daily / personalFm：列表形状（不是分页对象）", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);

    const daily = (await source.request("daily", {})) as Record<string, unknown>[];
    assert.ok(Array.isArray(daily));
    assert.equal(daily[0].id, `${TX_SONG_PREFIX}m3`);

    const fm = (await source.request("personalFm", {})) as Record<string, unknown>[];
    assert.ok(Array.isArray(fm));
    assert.equal(fm[0].id, `${TX_SONG_PREFIX}m4`);
});

test("personalFm：宿主自己翻页（第二次请求不再是 page 1）", async () => {
    const { data, calls } = createMockData();
    const source = createQqProviderSource(data);

    await source.request("personalFm", {});
    await source.request("personalFm", {});

    const fmCalls = calls.filter((call) => call.name === "getPersonalFm");
    assert.equal(fmCalls.length, 2);
    assert.deepEqual(
        fmCalls.map((call) => call.args[0]),
        [1, 2],
        "Folia 不传 offset，宿主必须递增页码，否则「换一批」永远是同一批歌",
    );
    assert.deepEqual(fmCalls[0].args[1], 10, "limit 上限 10（上游一次 10 首）");
});

test("recommendedPlaylists：列表形状 + tx::playlist:: 前缀", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);
    const result = (await source.request("recommendedPlaylists", { limit: 12 })) as Record<string, unknown>[];
    assert.ok(Array.isArray(result));
    assert.equal(result.length, 2);
    assert.equal(result[0].id, `${TX_PLAYLIST_PREFIX}201`);
});

test("explore：榜单摊平成 collection 栏 + 推荐歌单栏（完整 ProviderCollection）", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);
    const result = (await source.request("explore", {})) as {
        sections: { id: string; title: string; items: { kind: string; collection: Record<string, unknown> }[] }[];
    };

    assert.equal(result.sections.length, 2);
    const toplists = result.sections.find((section) => section.id === "toplists");
    assert.ok(toplists);
    assert.equal(toplists.items.length, 3, "三组共 3 个榜单应被摊平");
    assert.equal(toplists.items[0].kind, "collection");
    assert.equal(toplists.items[0].collection.providerId, "melodock");
    assert.equal(toplists.items[0].collection.id, `${TX_TOPLIST_PREFIX}62`);
    assert.equal(toplists.items[0].collection.name, "飙升榜");

    const recommend = result.sections.find((section) => section.id === "recommend");
    assert.ok(recommend);
    assert.equal(recommend.items.length, 2);
});

test("explore：榜单挂了但推荐歌单还在 → 只交一栏（不整页失败）", async () => {
    const { data } = createMockData({
        async getToplists() {
            throw new Error("upstream down");
        },
    });
    const source = createQqProviderSource(data);
    const result = (await source.request("explore", {})) as { sections: { id: string }[] };
    assert.deepEqual(result.sections.map((section) => section.id), ["recommend"]);
});

test("explore：两栏都空 → null（让上面回落）", async () => {
    const { data } = createMockData({
        async getToplists() {
            return page<MeloToplistGroup>([]);
        },
        async getRecommendPlaylists() {
            return page<MeloPlaylist>([]);
        },
    });
    const source = createQqProviderSource(data);
    assert.equal(await source.request("explore", {}), null);
});

test("song：先由列表入池，再按 tx::<songmid> 反查", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);

    // 未入池 → null（回落分支）
    assert.equal(await source.request("song", { id: `${TX_SONG_PREFIX}unknown` }), null);

    await source.request("daily", {});
    const found = (await source.request("song", { id: `${TX_SONG_PREFIX}m3` })) as Record<string, unknown>;
    assert.ok(found);
    assert.equal(found.name, "每日推荐");
    assert.equal(found.album, "专辑甲");

    // 非 tx 前缀（`sheet:` 那套）不归我们管
    assert.equal(await source.request("song", { id: "sheet:1/song/wy::2" }), null);
});

test("播放 / 歌词链路不动：audioSource / streamUrl / lyrics 一律 null", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);
    for (const action of ["audioSource", "streamUrl", "lyrics"]) {
        assert.equal(await source.request(action, { id: `${TX_SONG_PREFIX}m1` }), null, action);
    }
});

test("未知 action → null（回落到空形状）", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);
    assert.equal(await source.request("whatever", {}), null);
});

test("resolveProviderPayload：歌单是合并语义，账号有数据也要问一次本地（第 4 条需求）", async () => {
    const { data } = createMockData();
    const qq = createQqProviderSource(data);
    let fallbackCalls = 0;
    const fallback: IFoliaProviderSource = {
        async request() {
            fallbackCalls += 1;
            return { items: [], hasMore: false, nextOffset: 0 };
        },
    };

    const result = (await resolveProviderPayload(fallback, "playlists", { offset: 0, limit: 20 }, qq)) as {
        items: unknown[];
    };
    assert.equal(result.items.length, 2, "账号的 2 张歌单仍在");
    /**
     * 关键契约变化：`playlists` / `albums` 不再「账号有数据就不碰回落」——
     * 登录后也必须把 MD 本地歌单合并进来，所以本地那份一定要问（且只问一次）。
     */
    assert.equal(fallbackCalls, 1, "合并语义：本地来源必须被问一次");
});

test("resolveProviderPayload：非合并 / 非渲染层优先的 action 仍是「QQ 有数据就不碰回落」", async () => {
    const { data } = createMockData();
    const qq = createQqProviderSource(data);
    let fallbackCalls = 0;
    const fallback: IFoliaProviderSource = {
        async request() {
            fallbackCalls += 1;
            return [];
        },
    };

    /**
     * 用 `playlistTracks` 而不是 `daily`：`daily` / `personalFm` 已改成
     * 「渲染层优先、QQ 兜底」（与 MD 首页日推 / 电台同源，见 provider-api 的
     * `RENDERER_FIRST_LIST_ACTIONS`），那是另一条契约，由 api.test 单独覆盖。
     */
    const result = (await resolveProviderPayload(
        fallback,
        "playlistTracks",
        { id: `${TX_PLAYLIST_PREFIX}101`, offset: 0, limit: 20 },
        qq,
    )) as { items: unknown[] };
    assert.equal(result.items.length, 1, "歌单曲目走 QQ");
    assert.equal(fallbackCalls, 0, "playlistTracks 不该回落");
});

test("resolveProviderPayload：QQ 未登录 → 回落渲染层（未登录不能让资料库整页空）", async () => {
    const { data } = createMockData({
        async getUserPlaylists() {
            return { items: [], hasMore: false, nextOffset: 0, needLogin: true };
        },
    });
    const qq = createQqProviderSource(data);
    const fallback: IFoliaProviderSource = {
        async request() {
            return { items: [{ id: "sheet:1", name: "本地歌单" }], hasMore: false, nextOffset: 1 };
        },
    };

    const result = (await resolveProviderPayload(fallback, "playlists", { offset: 0, limit: 20 }, qq)) as {
        items: { id: string }[];
    };
    assert.equal(result.items[0].id, "sheet:1", "必须拿到本地回落数据");
});

test("resolveProviderPayload：QQ 抛异常 → 回落，不把错误抛给 Folia", async () => {
    const { data } = createMockData({
        async getDaily() {
            throw new Error("子进程挂了");
        },
    });
    const qq = createQqProviderSource(data);
    const fallback: IFoliaProviderSource = {
        async request() {
            return [{ id: "sheet:daily/song/wy::1", name: "本地日推" }];
        },
    };

    const result = (await resolveProviderPayload(fallback, "daily", {}, qq)) as { name: string }[];
    assert.equal(result[0].name, "本地日推");
});

test("resolveProviderPayload：未注入 QQ 源时默认只走回落（单测绝不能拉起子进程）", async () => {
    const fallback: IFoliaProviderSource = {
        async request() {
            return { items: [{ id: "sheet:1" }], hasMore: false, nextOffset: 1 };
        },
    };
    // 不传 primary：模块级 primarySource 默认 null
    const result = (await resolveProviderPayload(fallback, "playlists", { offset: 0, limit: 20 })) as {
        items: { id: string }[];
    };
    assert.equal(result.items[0].id, "sheet:1");
});

test("setProviderPrimary：注入后默认走 QQ，置回 null 后回到回落", async () => {
    const { data } = createMockData();
    const qq = createQqProviderSource(data);
    const fallback: IFoliaProviderSource = {
        async request() {
            return { items: [{ id: "sheet:1" }], hasMore: false, nextOffset: 1 };
        },
    };

    setProviderPrimary(qq);
    try {
        assert.equal(getProviderPrimary(), qq);
        const fromQq = (await resolveProviderPayload(fallback, "playlists", { offset: 0, limit: 20 })) as {
            items: { id: string }[];
        };
        assert.equal(fromQq.items[0].id, `${TX_PLAYLIST_PREFIX}101`);
    } finally {
        setProviderPrimary(null);
    }

    assert.equal(getProviderPrimary(), null);
    const fromFallback = (await resolveProviderPayload(fallback, "playlists", { offset: 0, limit: 20 })) as {
        items: { id: string }[];
    };
    assert.equal(fromFallback.items[0].id, "sheet:1");
});

test("resolveProviderPayload：两段都没数据 → 该 action 的空形状（Folia 不报错）", async () => {
    const qq = createQqProviderSource(
        createMockData({
            async getAlbumTracks() {
                return page<MeloSong>([]);
            },
        }).data,
    );
    const fallback: IFoliaProviderSource = {
        async request() {
            return null;
        },
    };

    const result = (await resolveProviderPayload(fallback, "albumTracks", { id: "tx::album::NONE", offset: 0 }, qq)) as {
        items: unknown[];
        hasMore: boolean;
        nextOffset: number;
    };
    assert.deepEqual(result, { items: [], hasMore: false, nextOffset: 0 });

    const explore = (await resolveProviderPayload(fallback, "explore", {}, null)) as { sections: unknown[] };
    assert.deepEqual(explore, { sections: [] });
});

test("B1：F 选了非 tx 平台时 QQ 数据源不回答，空 / tx 时行为不变", async () => {
    const { data } = createMockData();
    const source = createQqProviderSource(data);
    const params = { offset: 0, limit: 20 };

    // 空 platform（A1 形态）与选 tx 都照旧回答
    assert.ok(await source.request("playlists", params), "空 platform 必须逐字符保持原行为");
    assert.ok(await source.request("playlists", { ...params, platform: "tx" }), "选 tx 仍由 QQ 回答");
    assert.ok(await source.request("daily", {}), "不带 platform 的内部调用不受影响");

    // 选 wy / kg：QQ 不答，主进程回落到渲染层按平台取数，不把 tx 的内容混进筛选结果
    assert.equal(await source.request("playlists", { ...params, platform: "wy" }), null);
    assert.equal(await source.request("albums", { ...params, platform: "kg" }), null);
    assert.equal(await source.request("daily", { platform: "wy" }), null);
    assert.equal(await source.request("recommendedPlaylists", { platform: "kg" }), null);
});
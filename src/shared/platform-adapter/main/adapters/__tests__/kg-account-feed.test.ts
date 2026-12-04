/**
 * @file adapters/__tests__/kg-account-feed.test.ts
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/kg-account-feed.test.ts`
 *
 * 只测**纯映射**与**分类页组装**（`request` 全量 mock，不出网）：
 * 「我喜欢」的 `collection_*_2_0` 判据、两类歌单互斥、字段归一，
 * 以及 daily/featured/radio 三个免登录分类的 `itemType` 与去重口径。
 * 真网络由临时 Electron 验证脚本覆盖（凭证不落盘、不进仓库）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    createKgAdapter,
    isKgLikedCollection,
    isKgPlaylistEntry,
    mapKgUserPlaylist,
    pickKgUserPlaylists,
    type IKgUserPlaylist,
} from "../kg";

/** 真网络实测的账号歌单形状（2026-11-17） */
function playlist(over: Partial<IKgUserPlaylist> = {}): IKgUserPlaylist {
    return {
        listid: 1,
        name: "默认收藏",
        count: 12,
        pic: "http://imge.kugou.com/stdmusic/{size}/20260101/x.jpg",
        list_create_username: "测试用户",
        global_collection_id: "collection_3_2576239304_1_0",
        ...over,
    };
}

test("1. isKgLikedCollection：只认 global_collection_id 的 *_2_0 后缀", () => {
    assert.equal(isKgLikedCollection(playlist({ global_collection_id: "collection_3_2576239304_2_0" })), true);
    assert.equal(isKgLikedCollection(playlist({ global_collection_id: "collection_3_2576239304_1_0" })), false);
    assert.equal(isKgLikedCollection(playlist({ global_collection_id: "collection_3_2576239304_20_0" })), false);
    // 名称兜底只认完全相等，不能把「我喜欢的歌单」这类自建歌单误判成系统歌单
    assert.equal(isKgLikedCollection(playlist({ name: "我喜欢", global_collection_id: "x" })), true);
    assert.equal(isKgLikedCollection(playlist({ name: "我喜欢的歌单", global_collection_id: "x" })), false);
});

test("2. mapKgUserPlaylist：listid/name/count → 歌单摘要，封面模板换成 https", () => {
    const sheet = mapKgUserPlaylist(playlist({
        listid: 7,
        name: "通勤",
        count: "23",
        pic: "http://imge.kugou.com/stdmusic/{size}/x.jpg",
    }));
    assert.deepEqual(sheet, {
        platform: "kg",
        id: "7",
        title: "通勤",
        artwork: "https://imge.kugou.com/stdmusic/240/x.jpg",
        creator: "测试用户",
        songCount: 23,
        playCount: undefined,
    });
    assert.equal(mapKgUserPlaylist(playlist({ listid: undefined })), null);
    assert.equal(mapKgUserPlaylist(playlist({ name: "" })), null);
});

test("4. getAccountFeed：未登录时 liked/playlists → needLogin:true，不抛错", async () => {
    const adapter = createKgAdapter({
        cookieProvider: async () => null,
        logger: { info() {}, warn() {} },
    });
    for (const kind of ["liked", "playlists"] as const) {
        const page = await adapter.getAccountFeed(kind);
        assert.equal(page.available, false);
        assert.equal(page.needLogin, true);
        assert.deepEqual(page.items, []);
    }
    assert.equal((await adapter.getAccountFeed("unknown" as never)).available, false);
});

test("5. getAccountFeed：daily 复用匿名日推接口，映射为歌曲页", async () => {
    const adapter = createKgAdapter({
        cookieProvider: async () => null,
        logger: { info() {}, warn() {} },
        request: async () => ({
            data: {
                status: 1,
                data: {
                    song_list: [
                        { hash: "abc", songname: "晴天", singername: "周杰伦", time_length: 269 },
                    ],
                },
            },
            status: 200,
            url: "",
            rawText: "",
            verdict: "ok",
        }),
    });
    const page = await adapter.getAccountFeed("daily", 5);
    assert.equal(page.available, true);
    assert.equal(page.itemType, "song");
    assert.equal((page.items[0] as { title?: string }).title, "晴天");
});

test("6. getAccountFeed：featured 返回公开推荐歌单（itemType=sheet），与 wy/tx 对齐", async () => {
    const adapter = createKgAdapter({
        cookieProvider: async () => null,
        logger: { info() {}, warn() {} },
        request: async () => ({
            data: {
                plist: {
                    list: {
                        total: 1,
                        has_next: 0,
                        info: [
                            {
                                specialid: 123456,
                                specialname: "通勤推荐",
                                imgurl: "http://imge.kugou.com/stdmusic/{size}/x.jpg",
                                username: "酷狗音乐",
                                songcount: 42,
                                playcount: 1000,
                            },
                        ],
                    },
                },
            },
            status: 200,
            url: "",
            rawText: "",
            verdict: "unknown",
        }),
    });
    const page = await adapter.getAccountFeed("featured", 5);
    assert.equal(page.available, true);
    assert.equal(page.itemType, "sheet");
    assert.equal(page.items.length, 1);
    const sheet = page.items[0] as { platform?: string; id?: string; title?: string; songCount?: number };
    // 聚合器（renderer/core/account-feed）靠 platform 打角标、拼 `${platform}:${id}` 去重键，
    // 缺了这个字段酷狗歌单在合并时会被当成「无平台」而丢掉，所以必须锁死。
    assert.equal(sheet.platform, "kg");
    assert.equal(sheet.id, "123456", "适配器返回裸 sheetId，由 provider-source 统一包成 playlist:kg:<id>");
    assert.equal(sheet.title, "通勤推荐");
    assert.equal(sheet.songCount, 42);
});

test("7. getAccountFeed：radio = 热歌榜 + 异榜详情并集，按 id 去重、itemType=song", async () => {
    // 热歌榜（8888）走 mapSong 口径：hash + songname + singername
    const HOT_SONGS = [
        { hash: "hot-a", songname: "热歌 A", singername: "歌手甲", duration: 200 },
        { hash: "hot-b", songname: "热歌 B", singername: "歌手乙", duration: 210 },
    ];
    // 榜单详情走 mapRankSong 口径：hash + songname + authors[]
    // 故意让 hot-b 在榜单里再出现一次，验证并集按 song.id 去重
    const RANK_SONGS = [
        { hash: "hot-b", songname: "热歌 B", authors: [{ author_name: "歌手乙" }], duration: 210 },
        { hash: "rank-c", songname: "榜歌 C", authors: [{ author_name: "歌手丙" }], duration: 220 },
    ];
    const requestedRankIds: string[] = [];

    const adapter = createKgAdapter({
        cookieProvider: async () => null,
        // 关掉专辑补全：否则 fetchHotRank 会额外发 album/info 请求，与用例无关
        enrichAlbums: false,
        logger: { info() {}, warn() {} },
        request: async (options) => {
            const rankid = String(options.params?.rankid ?? "");
            if (options.url.includes("/rank/song")) {
                requestedRankIds.push(rankid);
                const info = rankid === "8888" ? HOT_SONGS : RANK_SONGS;
                return {
                    data: { status: 1, data: { total: info.length, info } },
                    status: 200,
                    url: options.url,
                    rawText: "",
                    verdict: "ok",
                };
            }
            // 榜单列表（m.kugou.com/rank/list）：热歌榜 + 一张异榜，radio 必须挑后者
            return {
                data: {
                    rank: {
                        list: [
                            { rankid: 8888, rankname: "酷狗热歌榜" },
                            { rankid: 6666, rankname: "酷狗飙升榜" },
                        ],
                    },
                },
                status: 200,
                url: options.url,
                rawText: "",
                verdict: "unknown",
            };
        },
    });

    const page = await adapter.getAccountFeed("radio", 10);
    assert.equal(page.available, true);
    assert.equal(page.needLogin, false);
    assert.equal(page.itemType, "song");

    const ids = page.items.map((item) => (item as { id?: string }).id);
    assert.deepEqual(ids, ["hot-a", "hot-b", "rank-c"], "热歌在前、异榜在后，重叠项只保留首次出现");
    assert.equal(page.items.length, 3, "2 首热歌 + 2 首榜歌 - 1 首重叠 = 3");
    assert.equal(new Set(ids).size, 3, "并集内不允许重复 id");
    assert.equal(ids.filter((id) => id === "hot-b").length, 1, "重叠项只出现一次");
    // 电台必须真的去问了「异榜」详情（8888 之后再问 6666），而不是把热歌榜又拉一遍
    assert.deepEqual(requestedRankIds, ["8888", "6666"]);
});

test("3. pickKgUserPlaylists：liked 与 playlists 互斥，limit 生效", () => {
    const list = [
        playlist({ listid: 1, name: "默认收藏" }),
        playlist({ listid: 2, name: "我喜欢", global_collection_id: "collection_3_2576239304_2_0" }),
        playlist({ listid: 3, name: "通勤" }),
    ];
    const liked = pickKgUserPlaylists(list, "liked");
    const playlists = pickKgUserPlaylists(list, "playlists");
    assert.deepEqual(liked.map((item) => item.id), ["2"]);
    assert.deepEqual(playlists.map((item) => item.id), ["1", "3"]);
    assert.deepEqual(pickKgUserPlaylists(list, "playlists", 1).map((item) => item.id), ["1"]);
    assert.deepEqual(pickKgUserPlaylists(null, "liked"), []);
});

test("8. 云列表混装：type=1（专辑 / 官方合集）不能进「收藏歌单」", () => {
    // 2026-11-18 真网络实测的 9 条（截取关键三条）：
    //   3 → type=0 真歌单（v4 可读 67 首）
    //   6 → type=1 / source=1 官方合集（《黑神话:悟空》OST，v4 回 count:0）
    //   9 → type=1 / source=2 音乐库专辑（该走专辑页）
    const list: IKgUserPlaylist[] = [
        playlist({ listid: 3, name: "真歌单", type: 0 }),
        playlist({ listid: 6, name: "官方合集 OST", type: 1, count: 50 }),
        playlist({ listid: 9, name: "模特", type: 1, count: 10, musiclib_id: 968143 }),
    ];

    assert.equal(isKgPlaylistEntry(list[0]), true);
    assert.equal(isKgPlaylistEntry(list[1]), false);
    assert.equal(isKgPlaylistEntry(list[2]), false);
    // 缺 `type` 字段的旧数据仍按歌单处理（不能一刀切丢卡）
    assert.equal(isKgPlaylistEntry(playlist({ listid: 10 })), true);

    const sheets = pickKgUserPlaylists(list, "playlists");
    assert.deepEqual(sheets.map((item) => item.id), ["3"], "只留真歌单");
});

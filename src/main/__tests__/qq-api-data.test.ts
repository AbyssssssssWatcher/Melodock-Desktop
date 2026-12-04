/**
 * @file main/__tests__/qq-api-data.test.ts
 * @description
 * QQ 音乐数据层的**纯归一函数**单测（P0-2b）。
 *
 * 用的都是 2026-11-17 真调拿到的上游回包片段（见 `docs/qqapi-routes.md`），
 * 故意保留上游的大小写混乱：
 * - 播放类条目：`mid / name / singer[] / album{mid,name} / interval`
 * - 专辑曲目：`songmid / songname / albummid / albumname`（同一个包的另一套命名）
 * - 推荐类：`{track: {...}}` 包装
 *
 * **不真起子进程**：所有网络路径由 `tools/probe-qqapi-routes.mjs` /
 * `tools/probe-qqapi-data.ts` 负责真机验证。
 *
 * 运行：`npx tsx --test src/main/__tests__/qq-api-data.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    getMeloPlatformData,
    normalizeAlbum,
    normalizePlaylist,
    normalizeRadioModes,
    normalizeSong,
    normalizeSongs,
    normalizeToplist,
    normalizeToplistGroup,
    slicePage,
} from "../qq-api/data";

/** 榜单 / 歌单里的歌曲条目（实测原样，删掉大字段） */
const PLAYLIST_SONG = {
    id: 742708761,
    type: 0,
    mid: "001o06q51R6oRV",
    name: "阴天也会有烦恼吗",
    title: "阴天也会有烦恼吗",
    subtitle: "",
    singer: [
        { id: 6665073, mid: "002azOKT1Ru3LK", name: "TF_ING穆祉丞", title: "TF_ING穆祉丞" },
    ],
    album: {
        id: 107426117,
        mid: "004PpJGW1dmLu3",
        name: "阴天也会有烦恼吗",
        title: "阴天也会有烦恼吗",
    },
    interval: 272,
};

/** 专辑曲目条目：同一首歌曲在 `/getAlbumInfo` 里是另一套字段名 */
const ALBUM_TRACK = {
    albummid: "002KXgNZ3GkJHZ",
    albumname: "我想回到",
    songid: 742873784,
    songmid: "000ZfGdL055gf7",
    songname: "我想回到",
    songorig: "我想回到",
    singer: [{ id: 10385852, mid: "002Mh1an3GOz5u", name: "李怡然同学" }],
    interval: 217,
    pay: { payplay: 0 },
};

/** 推荐类包装：相似歌曲 / 听歌排行都长这样 */
const WRAPPED_TRACK = {
    track: {
        id: 718475,
        mid: "0027oMO61wWi55",
        name: "发如雪",
        singer: [{ id: 4558, mid: "0025NhlN2yWrP4", name: "周杰伦" }],
        album: { id: 60671, mid: "0024bjiL2aocxT", name: "十一月的萧邦" },
        interval: 299,
    },
};

/** 推荐歌单条目（实测，service 已标准化） */
const RECOMMEND_PLAYLIST = {
    tid: 9082901147,
    title: "近年热门歌曲，爆款BGM一网打尽",
    desc: "整理近年全网爆火热曲",
    picurl: "https://music-file.y.qq.com/songlist/x.jpg",
    songnum: 111,
    play_cnt: 11960758,
    creator: { uin: "2634375294", nick: "清绾✨", avatar: "https://pic6.y.qq.com/a.png" },
};

/** 收藏歌单条目：未实测，字段名按源码推导（UNVERIFIED） */
const USER_PLAYLIST = {
    dissid: 8123456789,
    dissname: "我喜欢的歌单",
    songcnt: 42,
    creator: { nick: "Ivan", uin: "1152921505239360319" },
    bigpicUrl: "https://y.gtimg.cn/music/photo_new/T002R300x300M000abc.jpg",
};

/** 新碟上架条目（实测） */
const NEW_ALBUM = {
    mid: "002KXgNZ3GkJHZ",
    name: "我想回到",
    singers: [{ mid: "002Mh1an3GOz5u", name: "李怡然同学" }],
    id: 107482200,
    publishDate: "2026-11-17",
    trackCount: 2,
};

/** 收藏专辑条目：未实测，按 QQ 上游 albumlist 常见字段构造（UNVERIFIED） */
const USER_ALBUM = {
    albumMid: "003abcDeFGh",
    albumName: "十一月的萧邦",
    singerName: "周杰伦",
    publishDate: "2005-11-01",
    total: 12,
};

/** 飙升榜条目（实测） */
const TOPLIST = {
    id: 62,
    title: "飙升榜",
    intro: "1. 榜单定义：站内播放热度飙升最快的前100首歌曲。",
    period: "2026-11-17",
    updateType: 1,
    updateTime: "2026-11-17",
    total: 100,
    listenNum: 18633712,
    cover: "http://y.gtimg.cn/music/photo_new/T003R500x500M000003VceMB1hE3qW.jpg",
    preview: [
        { rank: 1, title: "阴天也会有烦恼吗", singer: "TF_ING穆祉丞" },
        { rank: 2, title: "冬天又来临", singer: "罗言RollFlash" },
    ],
};

test("normalizeSong：播放类条目 → MeloSong（mid/id/singer/专辑/时长/封面）", () => {
    const song = normalizeSong(PLAYLIST_SONG);
    assert.ok(song);
    assert.equal(song.platform, "tx");
    assert.equal(song.id, "001o06q51R6oRV");
    assert.equal(song.songId, "742708761", "数字 songid 必须保留（相似接口要用）");
    assert.equal(song.name, "阴天也会有烦恼吗");
    assert.equal(song.singer, "TF_ING穆祉丞");
    assert.equal(song.album, "阴天也会有烦恼吗");
    assert.equal(song.duration, 272);
    assert.equal(song.cover, "https://y.gtimg.cn/music/photo_new/T002R300x300M000004PpJGW1dmLu3.jpg");
});

test("normalizeSong：专辑曲目那套字段名（songmid/songname/albummid）也要认", () => {
    const song = normalizeSong(ALBUM_TRACK);
    assert.ok(song);
    assert.equal(song.id, "000ZfGdL055gf7");
    assert.equal(song.songId, "742873784");
    assert.equal(song.name, "我想回到");
    assert.equal(song.singer, "李怡然同学");
    assert.equal(song.album, "我想回到");
    assert.equal(song.duration, 217);
    assert.equal(song.cover, "https://y.gtimg.cn/music/photo_new/T002R300x300M000002KXgNZ3GkJHZ.jpg");
});

test("normalizeSong：{track:{...}} 包装（相似/排行）要拆开", () => {
    const song = normalizeSong(WRAPPED_TRACK);
    assert.ok(song);
    assert.equal(song.id, "0027oMO61wWi55");
    assert.equal(song.songId, "718475");
    assert.equal(song.name, "发如雪");
    assert.equal(song.album, "十一月的萧邦");
});

test("normalizeSong：没有 mid 的条目丢弃（无法点播）", () => {
    assert.equal(normalizeSong({ id: 1, name: "没有 mid" }), null);
    assert.equal(normalizeSong(null), null);
    assert.equal(normalizeSong("string"), null);
});

test("normalizeSong：中文歌手数组用 ` / ` 连接，空歌手不炸", () => {
    const song = normalizeSong({
        mid: "m1",
        name: "合唱",
        singer: [{ name: "水木年华" }, { name: "许飞" }],
    });
    assert.ok(song);
    assert.equal(song.singer, "水木年华 / 许飞");
    assert.equal(normalizeSong({ mid: "m2", name: "无名" })?.singer, "");
});

test("normalizeSongs：过滤掉不可点播条目但保持顺序", () => {
    const list = normalizeSongs([PLAYLIST_SONG, { name: "垃圾条目" }, ALBUM_TRACK]);
    assert.deepEqual(
        list.map((song) => song.id),
        ["001o06q51R6oRV", "000ZfGdL055gf7"],
    );
});

test("normalizePlaylist：推荐歌单（tid/title/picurl/songnum/play_cnt）", () => {
    const playlist = normalizePlaylist(RECOMMEND_PLAYLIST);
    assert.ok(playlist);
    assert.equal(playlist.id, "9082901147");
    assert.equal(playlist.name, "近年热门歌曲，爆款BGM一网打尽");
    assert.equal(playlist.cover, "https://music-file.y.qq.com/songlist/x.jpg");
    assert.equal(playlist.songCount, 111);
    assert.equal(playlist.playCount, 11960758);
    assert.equal(playlist.creator, "清绾✨");
});

test("normalizePlaylist：收藏歌单（dissid/dissname/songcnt/bigpicUrl）", () => {
    const playlist = normalizePlaylist(USER_PLAYLIST);
    assert.ok(playlist);
    assert.equal(playlist.id, "8123456789");
    assert.equal(playlist.name, "我喜欢的歌单");
    assert.equal(playlist.songCount, 42);
    assert.equal(playlist.creator, "Ivan");
    assert.match(playlist.cover ?? "", /T002R300x300M000abc/);
});

test("normalizePlaylist：没有 id 的条目丢弃（点不进去的歌单没意义）", () => {
    assert.equal(normalizePlaylist({ dissname: "没有 id" }), null);
});

test("normalizePlaylist：收藏歌单只有 dirName 时用它当名字（真机实测，别落回 id）", () => {
    // 2026-11-17 真机抓的原始条目：`/user/playlist` 的收藏项没有 dissname/name/title，
    // 名字在 `dirName`，`tid` 是数字。曾经回落 `|| id`，界面就会显示成 8768409528。
    const playlist = normalizePlaylist({
        dirId: 201,
        dirName: "我喜欢",
        tid: 8768409528,
        songNum: 253,
        picUrl: "https://y.gtimg.cn/music/photo_new/x.jpg",
        nick: "wujie",
    });
    assert.ok(playlist);
    assert.equal(playlist.id, "8768409528");
    assert.equal(playlist.name, "我喜欢");
});

test("normalizePlaylist：一个名字字段都没有时给「未命名歌单」，绝不拿 id 顶", () => {
    const playlist = normalizePlaylist({ tid: 9805059187, songNum: 1 });
    assert.ok(playlist);
    assert.equal(playlist.id, "9805059187");
    assert.equal(playlist.name, "未命名歌单");
});

test("normalizeAlbum：新碟上架（mid/name/singers[]/publishDate）", () => {
    const album = normalizeAlbum(NEW_ALBUM);
    assert.ok(album);
    assert.equal(album.albumMid, "002KXgNZ3GkJHZ");
    assert.equal(album.name, "我想回到");
    assert.equal(album.singer, "李怡然同学");
    assert.equal(album.publishTime, "2026-11-17");
    assert.equal(album.trackCount, 2);
    assert.equal(album.cover, "https://y.gtimg.cn/music/photo_new/T002R300x300M000002KXgNZ3GkJHZ.jpg");
});

test("normalizeAlbum：收藏专辑（albumMid/albumName/singerName/total）", () => {
    const album = normalizeAlbum(USER_ALBUM);
    assert.ok(album);
    assert.equal(album.albumMid, "003abcDeFGh");
    assert.equal(album.name, "十一月的萧邦");
    assert.equal(album.singer, "周杰伦");
    assert.equal(album.trackCount, 12);
});

test("normalizeAlbum：没有 albummid 的条目丢弃", () => {
    assert.equal(normalizeAlbum({ name: "没有 mid 的专辑" }), null);
});

test("normalizeToplist：实测条目（id/title/period/total/cover/preview）", () => {
    const toplist = normalizeToplist(TOPLIST);
    assert.ok(toplist);
    assert.equal(toplist.id, "62");
    assert.equal(toplist.title, "飙升榜");
    assert.equal(toplist.period, "2026-11-17");
    assert.equal(toplist.total, 100);
    assert.equal(toplist.listenNum, 18633712);
    assert.equal(toplist.preview?.length, 2);
    assert.deepEqual(toplist.preview?.[0], { rank: 1, title: "阴天也会有烦恼吗", singer: "TF_ING穆祉丞" });
});

test("normalizeToplist：没有 id 的榜丢弃；preview 缺 rank/title 的条目也丢", () => {
    assert.equal(normalizeToplist({ title: "没有 id" }), null);
    const toplist = normalizeToplist({ id: 1, title: "x", preview: [{ title: "缺 rank" }, { rank: 2, title: "" }] });
    assert.ok(toplist);
    assert.equal(toplist.preview, undefined);
});

test("normalizeToplistGroup：实测分组（id/name/toplists[]）", () => {
    const group = normalizeToplistGroup({ id: 0, name: "巅峰榜", toplists: [TOPLIST] });
    assert.ok(group);
    assert.equal(group.id, "0");
    assert.equal(group.name, "巅峰榜");
    assert.equal(group.toplists.length, 1);
    assert.equal(group.toplists[0].id, "62");
});

test("normalizeToplistGroup：全是坏榜单的分组直接丢", () => {
    assert.equal(normalizeToplistGroup({ id: 1, name: "空组", toplists: [{ title: "坏" }] }), null);
    assert.equal(normalizeToplistGroup({ id: 1, name: "没榜单" }), null);
});

test("slicePage：本地切片（专辑曲目 / 公开歌单）的分页与 hasMore", () => {
    const all = Array.from({ length: 25 }, (_, index) => index + 1);

    const first = slicePage(all, 1, 10);
    assert.deepEqual(first.items, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 10);

    const last = slicePage(all, 3, 10);
    assert.deepEqual(last.items, [21, 22, 23, 24, 25]);
    assert.equal(last.hasMore, false);
    assert.equal(last.nextOffset, 25);

    // 越界页：空 items 且没有下一页（不能出现「hasMore 但永远取不到」）
    const overflow = slicePage(all, 99, 10);
    assert.deepEqual(overflow.items, []);
    assert.equal(overflow.hasMore, false);
});

test("slicePage：limit 非法时回落默认值（1..100）", () => {
    const all = Array.from({ length: 30 }, (_, index) => index);
    assert.equal(slicePage(all, 1, 0).items.length, 20, "0 → 默认 20");
    assert.equal(slicePage(all, 1, 999).items.length, 30, "超上限压回 100，数组只有 30 条");
});

test("getRecentPlay：上游没有该能力 → 空页 + needLocalHistory（不抛）", async () => {
    const page = await getMeloPlatformData().getRecentPlay();
    assert.deepEqual(page, { items: [], hasMore: false, nextOffset: 0, needLocalHistory: true });
    assert.equal("needLogin" in page, false, "这不是「未登录」，是「上游没有」");
});

test("getMeloPlatformData：单例（同一实例）", () => {
    assert.equal(getMeloPlatformData(), getMeloPlatformData());
});

test("normalizeRadioModes：包内 snake/Camel 两种形态都归一，缺 id/name 丢弃", () => {
    const entries = normalizeRadioModes([
        { id: "1", name: "熟悉", cover: "http://a.jpg", poolId: "111" },
        { Id: "2", Name: "探索", Pic: "http://b.jpg", Ext: { pool_id: "222" } },
        { Id: "3", Name: "没有池" },
        { Id: "", Name: "缺 id" },
        { Id: "4" },
        null,
        42,
    ]);
    assert.deepEqual(entries, [
        { id: "1", name: "熟悉", cover: "http://a.jpg", poolId: "111" },
        { id: "2", name: "探索", cover: "http://b.jpg", poolId: "222" },
        { id: "3", name: "没有池" },
    ]);
});

test("normalizeRadioModes：非数组 / 空 → 空数组（不造假目录）", () => {
    assert.deepEqual(normalizeRadioModes(undefined), []);
    assert.deepEqual(normalizeRadioModes(null), []);
    assert.deepEqual(normalizeRadioModes({}), []);
    assert.deepEqual(normalizeRadioModes([]), []);
});
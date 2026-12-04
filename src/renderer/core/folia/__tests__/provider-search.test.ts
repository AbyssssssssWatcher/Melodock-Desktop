/**
 * @file renderer/core/folia/__tests__/provider-search.test.ts
 * @description
 * 第 5 条需求（搜索 / 歌手页走 MeloDock）的**纯函数**单测。
 *
 * 这里只测「id 怎么拼、平台摘要怎么映射成 Folia raw」——
 * 真正发请求的那层（`provider-source.ts`）依赖平台适配器桥与 IndexedDB，只能在真机验收。
 *
 * 运行：`npx tsx --test src/renderer/core/folia/__tests__/provider-search.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import type {
    IRemoteAlbum,
    IRemoteAlbumBrief,
    IRemoteArtistBrief,
    IRemoteSheetBrief,
    IRemoteSong,
} from "@shared/platform-adapter/main/types";
import {
    accountPlatformLabel,
    albumDedupeKey,
    albumRefId,
    artistDedupeKey,
    artistIdRef,
    artistNameRef,
    FOLIA_SEARCH_PLATFORMS,
    isPlayablePlatform,
    parseArtistRef,
    parseCollectionRef,
    parseToplistRef,
    pickUnsentSongs,
    playlistDedupeKey,
    playlistRefId,
    songDedupeKey,
    songRefId,
    toAccountLikedPlaylistRaw,
    toArtistAlbumRaw,
    toSearchAlbumRaw,
    toSearchArtistRaw,
    toSearchPlaylistRaw,
    toSearchSongRaw,
    toToplistCollectionRaw,
    toplistRefId,
} from "../provider-search";

/** 造一首平台歌曲（`IMusic.IMusicItem` 的必填字段先补齐） */
const songOf = (patch: Partial<IRemoteSong> = {}): IRemoteSong => ({
    platform: "wy",
    id: "1234567",
    title: "晴天",
    artist: "周杰伦",
    duration: 269,
    ...patch,
} as IRemoteSong);

test("歌曲 id：`<platform>::<songId>`（与播放队列的 raw id 同口径）", () => {
    assert.equal(songRefId("tx", "003OUlho2HcRHC"), "tx::003OUlho2HcRHC");
    assert.equal(songRefId("wy", "186016"), "wy::186016");
});

test("专辑 / 歌单 id：可反解出平台与平台侧 id", () => {
    assert.equal(albumRefId("wy", "18915"), "album:wy:18915");
    assert.deepEqual(parseCollectionRef("album:wy:18915", "album"), { platform: "wy", value: "18915" });

    assert.equal(playlistRefId("tx", "8768409528"), "playlist:tx:8768409528");
    assert.deepEqual(parseCollectionRef("playlist:tx:8768409528", "playlist"), {
        platform: "tx",
        value: "8768409528",
    });

    // 前缀不对 / 平台不认识 / 缺 id 都不认
    assert.equal(parseCollectionRef("sheet:favorite", "album"), null);
    assert.equal(parseCollectionRef("album:mg:1", "album"), null);
    assert.equal(parseCollectionRef("album:wy:", "album"), null);
    assert.equal(parseCollectionRef("playlist:wy:1", "album"), null);
});

test("歌手 id：真实 id 与名字两种形态都能反解", () => {
    assert.equal(artistIdRef("tx", "0025NhlN2yWrP4"), "artist:tx:id:0025NhlN2yWrP4");
    assert.deepEqual(parseArtistRef("artist:tx:id:0025NhlN2yWrP4"), {
        platform: "tx",
        mode: "id",
        value: "0025NhlN2yWrP4",
    });

    assert.equal(artistNameRef("wy", "周杰伦"), "artist:wy:name:%E5%91%A8%E6%9D%B0%E4%BC%A6");
    assert.deepEqual(parseArtistRef("artist:wy:name:%E5%91%A8%E6%9D%B0%E4%BC%A6"), {
        platform: "wy",
        mode: "name",
        value: "周杰伦",
    });

    // 跨平台反查（MeloDock 的 resolveArtist）
    assert.deepEqual(parseArtistRef("artist:auto:name:YOASOBI"), {
        platform: "auto",
        mode: "name",
        value: "YOASOBI",
    });

    // 乱形态一律 null：不要让一个编出来的 id 走到歌手页再报错
    assert.equal(parseArtistRef("tx::0025NhlN2yWrP4"), null);
    assert.equal(parseArtistRef("artist:tx:0025NhlN2yWrP4"), null);
    assert.equal(parseArtistRef("artist:mg:id:1"), null);
    assert.equal(parseArtistRef("artist:wy:name:%E0%A4%A"), null);
});

test("歌曲 raw：带可点击的歌手 id / 专辑 id / 封面 / 时长", () => {
    const raw = toSearchSongRaw(songOf({
        platform: "tx",
        id: "003OUlho2HcRHC",
        title: "稻香",
        artist: "周杰伦",
        artists: ["周杰伦"],
        album: "魔杰座",
        albumId: "002KXgNZ3GkJHZ",
        artwork: "https://img.example/cover.jpg",
        duration: 223,
    }));

    assert.equal(raw.id, "tx::003OUlho2HcRHC");
    assert.equal(raw.name, "稻香");
    assert.deepEqual(raw.artists, [
        { id: artistNameRef("tx", "周杰伦"), name: "周杰伦" },
    ]);
    assert.equal(raw.album, "魔杰座");
    assert.equal(raw.albumId, albumRefId("tx", "002KXgNZ3GkJHZ"));
    assert.equal(raw.coverUrl, "https://img.example/cover.jpg");
    assert.equal(raw.durationMs, 223000);
});

test("歌曲 raw：平台没给专辑 id 时不编假专辑链接；多歌手按 / 拆开", () => {
    const raw = toSearchSongRaw(songOf({ artists: undefined, artist: "周杰伦/费玉清" }));
    assert.deepEqual(raw.artists?.map((artist) => artist.name), ["周杰伦", "费玉清"]);
    assert.equal(raw.albumId, undefined);
});

test("专辑 / 歌单 / 歌手搜索摘要 → Folia 集合 raw", () => {
    const album = toSearchAlbumRaw({
        platform: "wy",
        id: "18915",
        title: "叶惠美",
        artist: "周杰伦",
        artwork: "https://img.example/a.jpg",
        publishDate: "2003-07-31",
        songCount: 11,
    } as IRemoteAlbumBrief);
    assert.equal(album.id, "album:wy:18915");
    assert.equal(album.type, "album");
    assert.equal(album.name, "叶惠美");
assert.equal(album.trackCount, 11);

    const playlist = toSearchPlaylistRaw({
        platform: "tx",
        id: "8768409528",
        title: "周杰伦精选",
        creator: "小明",
        songCount: 100,
    } as IRemoteSheetBrief);
    assert.equal(playlist.id, "playlist:tx:8768409528");
    assert.equal(playlist.type, "playlist");
    assert.equal(playlist.description, "小明", "没有简介时描述回落作者名");

    // 有简介时优先用简介（汽水场景分组 / 波点「为你推荐」副标题只有这一个字段）
    const scene = toSearchPlaylistRaw({
        platform: "qishui",
        id: "scene-1001",
        title: "通勤路上",
        description: "场景",
    } as IRemoteSheetBrief);
    assert.equal(scene.id, "playlist:qishui:scene-1001");
    assert.equal(scene.description, "场景");

    const artist = toSearchArtistRaw({
        platform: "tx",
        id: "0025NhlN2yWrP4",
        name: "周杰伦",
        avatar: "https://img.example/p.jpg",
        songCount: 979,
        albumCount: 32,
    } as IRemoteArtistBrief);
    assert.equal(artist.id, "artist:tx:id:0025NhlN2yWrP4");
    assert.equal(artist.type, "artist");
    assert.equal(artist.trackCount, 979);
    assert.equal(artist.albumCount, 32);
});

test("歌手专辑 → Folia 集合 raw（曲目数按实际歌曲数）", () => {
    const raw = toArtistAlbumRaw({
        platform: "wy",
        id: "18915",
        title: "叶惠美",
        artist: "周杰伦",
        publishDate: "2003-07-31",
        songs: [songOf(), songOf({ id: "2" })],
    } as IRemoteAlbum);
    assert.equal(raw.id, "album:wy:18915");
    assert.equal(raw.trackCount, 2);
    assert.equal(raw.description, "周杰伦 · 2003-07-31");
});

test("去重键：跨平台同一首歌只留一条（全半角 / 空白 / 大小写不算区别）", () => {
    const a = songOf({ platform: "tx", title: "晴天", artist: "周杰伦" });
    const b = songOf({ platform: "wy", title: " 晴天 ", artist: "周杰伦" });
    const c = songOf({ platform: "kw", title: "晴天", artist: "周杰伦（Jay Chou）" });
    assert.equal(songDedupeKey(a), songDedupeKey(b));
    assert.notEqual(songDedupeKey(a), songDedupeKey(c));

    assert.equal(
        albumDedupeKey({ platform: "tx", id: "1", title: "叶惠美", artist: "周杰伦" } as IRemoteAlbumBrief),
        albumDedupeKey({ platform: "wy", id: "2", title: "叶惠美 ", artist: "周杰伦" } as IRemoteAlbumBrief),
    );
    // 歌单跨平台同名也是两张不同的歌单：只按平台 + id 判重
    assert.notEqual(
        playlistDedupeKey({ platform: "tx", id: "1", title: "精选" } as IRemoteSheetBrief),
        playlistDedupeKey({ platform: "wy", id: "1", title: "精选" } as IRemoteSheetBrief),
    );
    assert.equal(
        artistDedupeKey({ platform: "tx", id: "1", name: "周杰伦" } as IRemoteArtistBrief),
        artistDedupeKey({ platform: "wy", id: "2", name: " 周杰伦 " } as IRemoteArtistBrief),
    );
});

test("可播平台过滤：wy/tx/kg/kw/qishui/bodian 都能播，未知平台被挡", () => {
    for (const platform of ["tx", "wy", "kw", "kg", "qishui", "bodian"]) {
        assert.equal(isPlayablePlatform(platform), true, `${platform} 必须可播`);
    }
    assert.equal(isPlayablePlatform("bodian"), true, "波点漏加会让歌曲 / 专辑被整批过滤，只剩歌单");
    assert.equal(isPlayablePlatform("mg"), false);
    assert.equal(isPlayablePlatform(""), false);
    // 「能播」不等于「能搜」：搜索来源仍是四家
    assert.equal((FOLIA_SEARCH_PLATFORMS as readonly string[]).includes("qishui"), false);
    assert.equal((FOLIA_SEARCH_PLATFORMS as readonly string[]).includes("bodian"), false);
});
test("歌手 id：`auto` 形式只接受名字（纯 id 无法解释）", () => {
    assert.equal(parseArtistRef("artist:auto:id:123"), null);
    assert.deepEqual(parseArtistRef("artist:auto:name:周杰伦"), { platform: "auto", mode: "name", value: "周杰伦" });
});

test("账号「我喜欢」→ 歌单卡：id 走 playlist 链路，名字带平台前缀（不与本地「我喜欢」同名）", () => {
    // 网易云：平台自己的名字是「<昵称>喜欢的音乐」
    const wy = toAccountLikedPlaylistRaw({
        platform: "wy",
        id: "65330810",
        title: "托尔家的妹抖林喜欢的音乐",
        creator: "托尔家的妹抖林",
        songCount: 453,
    } as IRemoteSheetBrief);
    assert.equal(wy.id, "playlist:wy:65330810", "点开走 playlistTracks 的平台分支");
    assert.equal(wy.type, "playlist");
    assert.equal(wy.name, "网易云音乐 · 我喜欢");
    assert.equal(wy.description, "网易云音乐 · 账号「我喜欢」");
    assert.equal(wy.trackCount, 453, "条数原样带过来");

    // 酷狗：平台自己的名字就叫「我喜欢」—— 必须改名，否则会被本地那张吞掉
    const kg = toAccountLikedPlaylistRaw({
        platform: "kg",
        id: "2",
        title: "我喜欢",
        creator: "Ivan-K",
        songCount: 262,
    } as IRemoteSheetBrief);
    assert.equal(kg.id, "playlist:kg:2");
    assert.equal(kg.name, "酷狗音乐 · 我喜欢");
    assert.notEqual(kg.name, "我喜欢", "与 MD 本地「我喜欢」同名会被合并规则的「保留本地」吃掉");

    // 三家都叫「我喜欢」也不会变成三张同名卡
    const tx = toAccountLikedPlaylistRaw({
        platform: "tx",
        id: "8768409528",
        title: "我喜欢",
    } as IRemoteSheetBrief);
    assert.notEqual(tx.name, kg.name);
    assert.equal(tx.name, "QQ 音乐 · 我喜欢");
});

test("平台显示名：未登记的平台回平台 key（不显示空白前缀）", () => {
    assert.equal(accountPlatformLabel("wy"), "网易云音乐");
    assert.equal(accountPlatformLabel("kw"), "酷我音乐");
    // 1.2.0：账号「我喜欢」卡也要用中文名（否则显示「qishui · 我喜欢」）
    assert.equal(accountPlatformLabel("qishui"), "汽水音乐");
    assert.equal(accountPlatformLabel("bodian"), "波点音乐");
    assert.equal(accountPlatformLabel("mg"), "mg");
    assert.equal(accountPlatformLabel(""), "");
});

test("账号集合 id：可播平台（含汽水 / 波点）都能解析，未知平台仍拒绝", () => {
    // 账号歌单 / 收藏专辑走同一套 `playlist:` / `album:` id，必须能点开
    assert.deepEqual(parseCollectionRef("playlist:qishui:7420000000000000001", "playlist"), {
        platform: "qishui",
        value: "7420000000000000001",
    });
    assert.deepEqual(parseCollectionRef("playlist:bodian:8002", "playlist"), {
        platform: "bodian",
        value: "8002",
    });
    assert.deepEqual(parseCollectionRef("album:bodian:9009", "album"), {
        platform: "bodian",
        value: "9009",
    });
    // 未知平台（`mg`）仍不能解析 —— 与 `isPlayablePlatform` 同一口径
    assert.equal(parseCollectionRef("album:mg:1", "album"), null);
});

test("私人 FM 跨请求去重：已发过的歌不再重复，发尽后由调用方清空重来", () => {
    const sent = new Set<string>();
    const raws = [
        { id: "tx::1", name: "A" },
        { id: "wy::2", name: "B" },
        { id: "kg::3", name: "C" },
    ];

    assert.deepEqual(pickUnsentSongs(raws, sent, 2).map((raw) => raw.id), ["tx::1", "wy::2"]);
    assert.deepEqual([...sent], ["tx::1", "wy::2"], "挑中的键要就地记进 sent");

    // 第二次只给还没发过的那首（Folia 不传 offset，靠这里「翻页」）
    assert.deepEqual(pickUnsentSongs(raws, sent, 2).map((raw) => raw.id), ["kg::3"]);

    // 全部发过 → 空数组；调用方清空 sent 后可以重来（否则 FM 会永久空）
    assert.deepEqual(pickUnsentSongs(raws, sent, 2), []);
    sent.clear();
    assert.deepEqual(pickUnsentSongs(raws, sent, 2).map((raw) => raw.id), ["tx::1", "wy::2"]);
});

test("私人 FM 去重：没有 id 的条目跳过，limit <= 0 表示不限条数", () => {
    const sent = new Set<string>();
    const raws = [{ name: "没有 id" }, { id: "tx::9", name: "有 id" }];

    assert.deepEqual(pickUnsentSongs(raws, sent, 0).map((raw) => raw.id), ["tx::9"]);
    assert.deepEqual([...sent], ["tx::9"]);
});

test("榜单 id：`toplist:<platform>:<id>` 可反解；其它前缀 / 未知平台一律不认", () => {
    assert.equal(toplistRefId("kw", "16"), "toplist:kw:16");
    assert.deepEqual(parseToplistRef("toplist:kw:16"), { platform: "kw", value: "16" });
    assert.deepEqual(parseToplistRef("toplist:tx:62"), { platform: "tx", value: "62" });

    // 榜单 id 与歌单 id 是两套编号，不能互相顶包
    assert.equal(parseToplistRef("playlist:kw:16"), null);
    assert.equal(parseToplistRef("toplist:mg:16"), null, "未知平台要拒绝");
    assert.equal(parseToplistRef("toplist:kw"), null);
    assert.equal(parseToplistRef("toplist:kw:"), null);
    assert.equal(parseToplistRef(""), null);
});

test("榜单 → 探索页集合卡：type playlist（点开走 playlistTracks）、描述带平台名", () => {
    const raw = toToplistCollectionRaw({
        platform: "kw",
        id: "16",
        title: "酷我热歌榜",
        artwork: "https://example.com/rank.jpg",
        songCount: 0,
    } as IRemoteSheetBrief);

    assert.equal(raw.id, "toplist:kw:16");
    assert.equal(raw.name, "酷我热歌榜");
    assert.equal(raw.type, "playlist", "Folia 的集合只有 playlist/album/artist，榜单按 playlist 渲染");
    assert.equal(raw.coverUrl, "https://example.com/rank.jpg");
    assert.equal(raw.description, "酷我音乐 · 榜单");
    assert.equal(raw.trackCount, undefined, "平台的 0 首是「没给」，不能写在卡上");
});

test("榜单集合卡：平台明确给了条数才带；没标题时给兜底名", () => {
    const withCount = toToplistCollectionRaw({
        platform: "wy",
        id: "3778678",
        title: "热歌榜",
        songCount: 200,
    } as IRemoteSheetBrief);
    assert.equal(withCount.trackCount, 200);

    const fallback = toToplistCollectionRaw({ platform: "kg", id: "8888", title: "  " } as IRemoteSheetBrief);
    assert.equal(fallback.name, "未命名榜单");
    assert.equal(fallback.id, "toplist:kg:8888");
});

test("汽水推荐场景 → 集合 raw 保留 type:'radio' + personalFm（普通歌单仍是 playlist）", () => {
    const radio = toSearchPlaylistRaw({
        platform: "qishui",
        id: "scene-1001",
        title: "通勤路上",
        description: "场景",
        type: "radio",
        personalFm: { mode: "SCENE_RCMD", scene: "1001" },
    } as IRemoteSheetBrief);
    assert.equal(radio.id, "playlist:qishui:scene-1001");
    assert.equal(radio.type, "radio", "场景卡要保留 radio，F 才会渲染电台徽标");
    assert.deepEqual(radio.personalFm, { mode: "SCENE_RCMD", scene: "1001" }, "启动选择要原样透传给 F");

    // 普通歌单没有 type/personalFm → 仍是 playlist、不带 personalFm
    const plain = toSearchPlaylistRaw({ platform: "qishui", id: "7420000000000000001", title: "我的歌单" } as IRemoteSheetBrief);
    assert.equal(plain.type, "playlist");
    assert.equal(plain.personalFm, undefined);
});

/**
 * @file main/__tests__/folia-subsonic.test.ts
 * @description
 * 「把 MeloDock 伪装成 Subsonic 服务器」这段翻译层的离线单测。
 *
 * 守的四件事：
 * 1. **书库墙要能翻页** —— `getAlbumList2` 的 `size` / `offset` 必须在快照里正确切片，
 *    否则 Folia 只会看到第一页（它一次要 500 张，翻到不满一页才停）；
 * 2. **专辑页要给出完整曲目** —— `getAlbum` 的 `song` 顺序、`albumId`、`coverArt` 都要对，
 *    少一个字段 Folia 那一页就是空白；
 * 3. **封面 id 与专辑 id 是同一套** —— `resolveCoverUrl` 拿不到就直接 404，
 *    页面上的封面会整片变灰；
 * 4. **不认识的方法不炸** —— 返回空对象（Folia 会当成「服务器没有这项」），
 *    绝不能抛异常，否则整页报错。
 *
 * 运行：`node node_modules/tsx/dist/cli.mjs --test src/main/__tests__/folia-subsonic.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildSubsonicBody,
    EMPTY_LIBRARY_SNAPSHOT,
    resolveCoverUrl,
    resolveStreamUrl,
    type IMeloLibrarySnapshot,
} from "../folia/subsonic";

/** 两张歌单、三首歌的固定快照 */
const snapshot: IMeloLibrarySnapshot = {
    name: "MeloDock",
    albums: [
        {
            id: "al:sheet-a",
            name: "华语",
            artist: "MeloDock",
            cover: "http://cdn.example.com/a.jpg",
            songIds: ["s0", "s1"],
        },
        {
            id: "al:sheet-b",
            name: "欧美",
            artist: "MeloDock",
            cover: "http://cdn.example.com/b.jpg",
            songIds: ["s2"],
        },
    ],
    songs: [
        { id: "s0", title: "晴天", artist: "周杰伦", album: "华语", albumId: "al:sheet-a", duration: 269, track: 1 },
        { id: "s1", title: "后来", artist: "刘若英", album: "华语", albumId: "al:sheet-a", duration: 300, track: 2 },
        { id: "s2", title: "Yellow", artist: "Coldplay", album: "欧美", albumId: "al:sheet-b", duration: 266, track: 1 },
    ],
};

test("getAlbumList2：按名字排序，size / offset 正确切片", () => {
    const first = buildSubsonicBody(snapshot, "getAlbumList2", { size: "1", offset: "0" });
    const second = buildSubsonicBody(snapshot, "getAlbumList2", { size: "1", offset: "1" });

    const firstAlbum = (first.albumList2 as { album: { name: string }[] }).album;
    const secondAlbum = (second.albumList2 as { album: { name: string }[] }).album;

    assert.equal(firstAlbum.length, 1);
    assert.equal(secondAlbum.length, 1);
    assert.notEqual(firstAlbum[0].name, secondAlbum[0].name);
    // 两张合起来正好是整份快照（按名字排序：华语 / 欧美 或 欧美 / 华语）
    assert.deepEqual(
        [firstAlbum[0].name, secondAlbum[0].name].sort(),
        ["华语", "欧美"].sort(),
    );
});

test("getAlbumList2：溢出 offset 返回空数组而不是抛错", () => {
    const body = buildSubsonicBody(snapshot, "getAlbumList2", { size: "10", offset: "99" });
    assert.deepEqual((body.albumList2 as { album: unknown[] }).album, []);
});

test("getAlbumList2：newest 是倒序（新加的歌单排在前面）", () => {
    const body = buildSubsonicBody(snapshot, "getAlbumList2", { type: "newest", size: "10" });
    const albums = (body.albumList2 as { album: { id: string }[] }).album;
    assert.equal(albums[0].id, "al:sheet-b");
});

test("getAlbum：曲目保序、带 albumId 与 coverArt，总时长是各曲之和", () => {
    const body = buildSubsonicBody(snapshot, "getAlbum", { id: "al:sheet-a" });
    const album = body.album as {
        songCount: number;
        duration: number;
        coverArt: string;
        song: { id: string; title: string; albumId: string; track: number }[];
    };

    assert.equal(album.songCount, 2);
    assert.equal(album.duration, 569);
    assert.equal(album.coverArt, "al:sheet-a");
    assert.deepEqual(album.song.map((song) => song.title), ["晴天", "后来"]);
    assert.deepEqual(album.song.map((song) => song.track), [1, 2]);
    assert.equal(album.song[0].albumId, "al:sheet-a");
});

test("getAlbum：不存在的 id 返回空对象（Folia 当成没有这张专辑）", () => {
    assert.deepEqual(buildSubsonicBody(snapshot, "getAlbum", { id: "al:nope" }), {});
});

test("getSong：按 id 取单曲，字段够 Folia 建一条队列项", () => {
    const body = buildSubsonicBody(snapshot, "getSong", { id: "s1" });
    const song = body.song as { title: string; duration: number; albumId: string; isVideo: boolean };
    assert.equal(song.title, "后来");
    assert.equal(song.duration, 300);
    assert.equal(song.albumId, "al:sheet-a");
    assert.equal(song.isVideo, false);
});

test("search3：歌名 / 歌手 / 歌单名都能命中", () => {
    const byTitle = buildSubsonicBody(snapshot, "search3", { query: "晴", songCount: "20", albumCount: "20" });
    const songs = (byTitle.searchResult3 as { song: { title: string }[] }).song;
    assert.deepEqual(songs.map((song) => song.title), ["晴天"]);

    const byArtist = buildSubsonicBody(snapshot, "search3", { query: "coldplay", songCount: "20" });
    assert.equal((byArtist.searchResult3 as { song: unknown[] }).song.length, 1);

    const byAlbum = buildSubsonicBody(snapshot, "search3", { query: "欧美", albumCount: "20" });
    assert.equal((byAlbum.searchResult3 as { album: unknown[] }).album.length, 1);
});

test("getPlaylists / getPlaylist：歌单与专辑是同一份数据", () => {
    const list = buildSubsonicBody(snapshot, "getPlaylists", {});
    const playlists = (list.playlists as { playlist: { id: string; songCount: number }[] }).playlist;
    assert.equal(playlists.length, 2);
    assert.equal(playlists.find((item) => item.id === "al:sheet-a")?.songCount, 2);

    const detail = buildSubsonicBody(snapshot, "getPlaylist", { id: "al:sheet-b" });
    const playlist = detail.playlist as { name: string; entry: { title: string }[] };
    assert.equal(playlist.name, "欧美");
    assert.deepEqual(playlist.entry.map((song) => song.title), ["Yellow"]);
});

test("getCoverArt 的 id 就是专辑 id：有封面给直链，没有给 null", () => {
    assert.equal(resolveCoverUrl(snapshot, "al:sheet-a"), "http://cdn.example.com/a.jpg");
    assert.equal(resolveCoverUrl(snapshot, "al:missing"), null);
    // 传歌曲 id 也认（某些列表拿 song 的 coverArt）
    assert.equal(resolveCoverUrl(snapshot, "s2"), "http://cdn.example.com/b.jpg");
});

test("stream：只有快照里带 url 时才给直链", () => {
    assert.equal(resolveStreamUrl(snapshot, "s0"), null);
    const withUrl: IMeloLibrarySnapshot = {
        ...snapshot,
        songs: snapshot.songs.map((song) => (song.id === "s0" ? { ...song, url: "http://x/1.mp3" } : song)),
    };
    assert.equal(resolveStreamUrl(withUrl, "s0"), "http://x/1.mp3");
});

test("不认识的写操作返回空对象，不抛错", () => {
    for (const method of ["star", "unstar", "scrobble", "createPlaylist", "updatePlaylist", "deletePlaylist", "wat"]) {
        assert.deepEqual(buildSubsonicBody(snapshot, method, {}), {});
    }
});

test("空快照：所有列表都是空的，但字段齐全", () => {
    const body = buildSubsonicBody(EMPTY_LIBRARY_SNAPSHOT, "getAlbumList2", {});
    assert.deepEqual((body.albumList2 as { album: unknown[] }).album, []);
    assert.deepEqual((buildSubsonicBody(EMPTY_LIBRARY_SNAPSHOT, "getPlaylists", {}).playlists as { playlist: unknown[] }).playlist, []);
});

test("getArtists / getArtist：所有专辑挂在同一个歌手下面", () => {
    const artists = buildSubsonicBody(snapshot, "getArtists", {});
    const index = (artists.artists as { index: { artist: { id: string; albumCount: number }[] }[] }).index;
    assert.equal(index.length, 1);
    assert.equal(index[0].artist[0].albumCount, 2);

    const detail = buildSubsonicBody(snapshot, "getArtist", { id: index[0].artist[0].id });
    assert.equal((detail.artist as { album: unknown[] }).album.length, 2);
});

/** 带虚拟歌单的快照：日推 / 刷歌只进「歌单」分区，不占封面墙 */
const playlistSnapshot: IMeloLibrarySnapshot = {
    ...snapshot,
    songs: [
        ...snapshot.songs,
        { id: "s3", title: "稻香", artist: "周杰伦", album: "每日推荐", albumId: "pl:daily", duration: 223, track: 1 },
        { id: "s4", title: "夜曲", artist: "周杰伦", album: "每日推荐", albumId: "pl:daily", duration: 226, track: 2 },
    ],
    playlists: [
        { id: "pl:daily", name: "每日推荐", cover: "http://cdn.example.com/d.jpg", songIds: ["s3", "s4"] },
        // 远端懒加载形态（Step 2 的账号收藏歌单）：没有 songIds
        { id: "pl:shuffle", name: "刷歌推荐" },
    ],
};

test("getPlaylists：虚拟歌单并进歌单分区，封面墙（专辑）不受影响", () => {
    const list = buildSubsonicBody(playlistSnapshot, "getPlaylists", {});
    const playlists = (
        list.playlists as { playlist: { id: string; songCount: number; coverArt?: string }[] }
    ).playlist;

    // 虚拟歌单在前（推荐优先），MeloDock 本地歌单在后
    assert.deepEqual(
        playlists.map((item) => item.id),
        ["pl:daily", "pl:shuffle", "al:sheet-a", "al:sheet-b"],
    );
    assert.equal(playlists.find((item) => item.id === "pl:daily")?.songCount, 2);
    assert.equal(playlists.find((item) => item.id === "pl:daily")?.coverArt, "pl:daily");
    // 没有曲目的虚拟歌单 songCount 是 0，但不能凭空报错
    assert.equal(playlists.find((item) => item.id === "pl:shuffle")?.songCount, 0);

    const albums = (buildSubsonicBody(playlistSnapshot, "getAlbumList2", { size: "10" }).albumList2 as {
        album: unknown[];
    }).album;
    assert.equal(albums.length, 2);
});

test("getPlaylist：虚拟歌单给出完整曲目；没有 songIds 时给空列表而不是抛错", () => {
    const detail = buildSubsonicBody(playlistSnapshot, "getPlaylist", { id: "pl:daily" });
    const playlist = detail.playlist as {
        name: string;
        songCount: number;
        duration: number;
        coverArt: string;
        entry: { title: string; albumId: string; track: number; coverArt: string }[];
    };

    assert.equal(playlist.name, "每日推荐");
    assert.equal(playlist.songCount, 2);
    assert.equal(playlist.duration, 449);
    assert.equal(playlist.coverArt, "pl:daily");
    assert.deepEqual(
        playlist.entry.map((song) => song.title),
        ["稻香", "夜曲"],
    );
    assert.deepEqual(
        playlist.entry.map((song) => song.track),
        [1, 2],
    );
    // 虚拟歌单的歌曲要把 albumId / coverArt 指向歌单自己，否则 Folia 拿不到封面
    assert.equal(playlist.entry[0].albumId, "pl:daily");
    assert.equal(playlist.entry[0].coverArt, "pl:daily");

    const lazy = buildSubsonicBody(playlistSnapshot, "getPlaylist", { id: "pl:shuffle" });
    assert.deepEqual((lazy.playlist as { entry: unknown[] }).entry, []);
});

test("getCoverArt：虚拟歌单的 id 与它的歌曲 id 都能拿到封面", () => {
    assert.equal(resolveCoverUrl(playlistSnapshot, "pl:daily"), "http://cdn.example.com/d.jpg");
    assert.equal(resolveCoverUrl(playlistSnapshot, "s3"), "http://cdn.example.com/d.jpg");
});

/**
 * @file renderer/core/home-feed/__tests__/md-library.test.ts
 * @description 首页 MD 本地分区（专辑聚合 / 空态判定）的单测（纯函数，无 Electron）。
 *
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/md-library.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    MD_ALBUM_MIN_TRACKS,
    groupLocalAlbums,
    hasMdLibraryContent,
    isValidLocalAlbumName,
} from "../md-library";

/**
 * 造一首本地歌曲（只填分组用到的字段）。
 *
 * @param album 专辑名
 * @param artist 歌手
 * @param artwork 封面
 * @returns 本地歌曲
 */
function song(album: string, artist = "歌手A", artwork?: string): IMusic.IMusicItem {
    return {
        platform: "local",
        id: `${album}-${artist}-${artwork ?? ""}`,
        title: `${album} 的一首`,
        album,
        artist,
        artwork,
    } as IMusic.IMusicItem;
}

test("只有 1 首歌的分组不算专辑（不得把本地歌曲当专辑展示）", () => {
    const albums = groupLocalAlbums([song("单曲专辑A"), song("单曲专辑B", "歌手B")]);
    assert.deepEqual(albums, []);
});

test("同一专辑 ≥2 首 → 聚合成一张专辑，songCount 与封面正确", () => {
    const albums = groupLocalAlbums([
        song("叶惠美", "周杰伦"),
        song("叶惠美", "周杰伦", "https://example.com/cover.jpg"),
        song("叶惠美", "周杰伦", "https://example.com/other.jpg"),
    ]);
    assert.equal(albums.length, 1);
    assert.equal(albums[0]?.title, "叶惠美");
    assert.equal(albums[0]?.artist, "周杰伦");
    assert.equal(albums[0]?.songCount, 3);
    // 取「第一张有封面」的那张，不会被后续封面覆盖
    assert.equal(albums[0]?.artwork, "https://example.com/cover.jpg");
});

test("占位专辑名（空 / 未知专辑 / Unknown）一律不展示", () => {
    assert.equal(isValidLocalAlbumName(""), false);
    assert.equal(isValidLocalAlbumName("  "), false);
    assert.equal(isValidLocalAlbumName("未知专辑"), false);
    assert.equal(isValidLocalAlbumName("Unknown Album"), false);
    assert.equal(isValidLocalAlbumName("叶惠美"), true);

    const albums = groupLocalAlbums([
        song("未知专辑", "歌手A"),
        song("未知专辑", "歌手A"),
        song("", "歌手B"),
        song("", "歌手B"),
    ]);
    assert.deepEqual(albums, []);
});

test("minTracks 可注入：=1 时单曲分组也保留（纯函数便于按调用方口径调整）", () => {
    const albums = groupLocalAlbums([song("单曲专辑A")], 1);
    assert.equal(albums.length, 1);
    assert.equal(MD_ALBUM_MIN_TRACKS, 2, "默认阈值仍是 2，防止被悄悄放宽");
});

test("不同歌手同名专辑分开成两张（不按标题合并）", () => {
    const albums = groupLocalAlbums([
        song("同名专辑", "歌手B"),
        song("同名专辑", "歌手B"),
        song("同名专辑", "歌手A"),
        song("同名专辑", "歌手A"),
        song("A 专辑", "歌手C"),
        song("A 专辑", "歌手C"),
    ]);
    assert.equal(albums.length, 3);
    assert.deepEqual(
        albums.map((album) => `${album.title}/${album.artist}`).sort(),
        ["A 专辑/歌手C", "同名专辑/歌手A", "同名专辑/歌手B"].sort(),
    );
});

test("结果按专辑名排序（同标题时保持稳定顺序）", () => {
    const albums = groupLocalAlbums([
        song("B Album"),
        song("B Album"),
        song("A Album"),
        song("A Album"),
        song("C Album"),
        song("C Album"),
    ]);
    assert.deepEqual(
        albums.map((album) => album.title),
        ["A Album", "B Album", "C Album"],
    );
});

test("空输入 / undefined：返回空数组，不抛错", () => {
    assert.deepEqual(groupLocalAlbums([]), []);
    assert.deepEqual(groupLocalAlbums(undefined as unknown as IMusic.IMusicItem[]), []);
});

test("hasMdLibraryContent：三栏全空才 false，任意一栏有内容就 true", () => {
    assert.equal(hasMdLibraryContent({ favorites: 0, subscriptions: 0, albums: 0 }), false);
    assert.equal(hasMdLibraryContent({ favorites: 1, subscriptions: 0, albums: 0 }), true);
    assert.equal(hasMdLibraryContent({ favorites: 0, subscriptions: 2, albums: 0 }), true);
    assert.equal(hasMdLibraryContent({ favorites: 0, subscriptions: 0, albums: 3 }), true);
});
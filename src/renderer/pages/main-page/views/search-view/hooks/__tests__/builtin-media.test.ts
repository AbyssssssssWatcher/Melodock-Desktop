/**
 * @file hooks/builtin-media 单测：远端摘要 → UI item 的字段映射
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/search-view/hooks/__tests__/builtin-media.test.ts`
 *
 * 为什么专测这三个 mapper：专辑/歌手/歌单三个分页「有没有数据」靠接口，
 * 但「数据对不对」全靠映射 —— 而且错法都很隐蔽：
 * - 把 `publishDate` 转成时间戳，列表上的发行日期就变成 1970 或乱码；
 * - 把 `songCount` 塞进 `fans`，UI 会把曲目数当粉丝数展示（假数据比空数据更糟）；
 * - `description` 忘了给空串，专辑卡片直接渲染 `undefined`。
 *
 * 不发任何请求：`fetchBuiltinPage` 里所有平台调用都在 try/catch 内，
 * 测试环境没有 preload 桥时会走 catch 分支 —— 这本身就是「永不抛错」契约的验证。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    fetchBuiltinPage,
    isBuiltinSearchableType,
    toAlbumItem,
    toArtistItem,
    toSheetItem,
} from "../builtin-media";
import type { IBuiltinSearchSource } from "../builtin-media";

/** 酷我：四类都能搜 */
const KW_SOURCE: IBuiltinSearchSource = {
    hash: "@builtin/kw",
    platform: "kw",
    label: "酷我",
    types: ["music", "album", "artist", "sheet"],
};

/** 酷狗：只声明歌曲（专辑/歌单接口没验过，id 口径也可能对不上） */
const KG_SOURCE: IBuiltinSearchSource = {
    hash: "@builtin/kg",
    platform: "kg",
    label: "酷狗",
    types: ["music"],
};

test("toAlbumItem: 发行日期原样透传，曲目数进 worksNum，description 补空串", () => {
    const item = toAlbumItem({
        platform: "wy",
        id: "18905",
        title: "叶惠美",
        artwork: "https://p1.music.126.net/x.jpg",
        artist: "周杰伦",
        publishDate: "2003-07-31",
        company: "杰威尔",
        songCount: 11,
    });

    assert.deepEqual(item, {
        id: "18905",
        platform: "wy",
        title: "叶惠美",
        artwork: "https://p1.music.126.net/x.jpg",
        artist: "周杰伦",
        date: "2003-07-31",
        description: "",
        worksNum: 11,
    });
    // 不能把只有年份的日期转成时间戳
    assert.equal(
        toAlbumItem({ platform: "kw", id: "1", title: "t", publishDate: "2003" })
            .date,
        "2003",
    );
});

test("toSheetItem: description 用创建者，不是平台那段长简介", () => {
    const item = toSheetItem({
        platform: "tx",
        id: "7279275468",
        title: "华语流行",
        artwork: "https://y.qq.com/a.jpg",
        creator: "音乐小助手",
        description: "一段很长的歌单介绍……",
        songCount: 50,
        playCount: 123456,
    });

    assert.equal(item.description, "音乐小助手");
    assert.equal(item.worksNum, 50);
    assert.equal(item.playCount, 123456);
    assert.equal(item.platform, "tx");
});

test("toArtistItem: 别名/曲目数/专辑数拼成一行副标题，且不碰 fans", () => {
    const item = toArtistItem({
        platform: "tx",
        id: "0025NhlN2yWrP4",
        name: "周杰伦",
        avatar: "https://y.qq.com/avatar.jpg",
        alias: ["Jay Chou"],
        songCount: 500,
        albumCount: 20,
    });

    assert.equal(item.id, "0025NhlN2yWrP4");
    assert.equal(item.name, "周杰伦");
    assert.equal(item.avatar, "https://y.qq.com/avatar.jpg");
    assert.equal(item.description, "Jay Chou · 500 首歌曲 · 20 张专辑");
    // songCount 不是粉丝数，绝不能塞进 fans
    assert.equal("fans" in item, false);
});

test("toArtistItem: 三样都没有时副标题是空串（不能出现前导分隔符）", () => {
    const item = toArtistItem({
        platform: "wy",
        id: "6452",
        name: "某歌手",
    });

    assert.equal(item.description, "");
    // avatar 必填，缺省给空串（组件会走占位图）
    assert.equal(item.avatar, "");
});

test("isBuiltinSearchableType: 只认 types 里声明的类型（酷狗只有 music）", () => {
    // 酷我四类齐全
    assert.equal(isBuiltinSearchableType(KW_SOURCE, "music"), true);
    assert.equal(isBuiltinSearchableType(KW_SOURCE, "album"), true);
    assert.equal(isBuiltinSearchableType(KW_SOURCE, "artist"), true);
    assert.equal(isBuiltinSearchableType(KW_SOURCE, "sheet"), true);

    // 酷狗只声明 music：给了没实现的类型会让那个桶永远 PENDING、整页转圈
    assert.equal(isBuiltinSearchableType(KG_SOURCE, "music"), true);
    assert.equal(isBuiltinSearchableType(KG_SOURCE, "album"), false);
    assert.equal(isBuiltinSearchableType(KG_SOURCE, "artist"), false);
    assert.equal(isBuiltinSearchableType(KG_SOURCE, "sheet"), false);

    // lyric 这类不走搜索的类型，任何源都不该声明
    assert.equal(isBuiltinSearchableType(KW_SOURCE, "lyric"), false);
});

test("fetchBuiltinPage: 平台层不可用时降级成空页，且绝不抛错", async () => {
    // 测试环境没有 preload 桥 → 底层会抛，这里必须被吃成空页
    const page = await fetchBuiltinPage(KW_SOURCE, "album", "叶惠美", 1);
    assert.deepEqual(page.data, []);
    assert.equal(page.isEnd, true);
});

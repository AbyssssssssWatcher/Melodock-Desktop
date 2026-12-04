/**
 * @file renderer/core/music-sheet/__tests__/sheet-source.test.ts
 * @description
 * 「歌单详情页该走哪条取数通道」的纯函数单测。
 *
 * 覆盖本轮修复的根因：汽水 `scene-*` / 波点 `discover-*` 这类**虚拟 id**
 * 以及波点的真实歌单都不能拼链接，必须由适配器 `getSheetDetail` 直取；
 * 同时锁定「两条通道都会尝试」的兜底顺序（空结果结束加载而不是白屏）。
 *
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/sheet-source.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    isVirtualSheetId,
    planSheetChannels,
    shouldFetchSheetDirect,
    toSheetItemPatch,
} from "../sheet-source";

test("汽水推荐场景 id（scene-*）必须直取，不能被拼成歌单链接", () => {
    assert.equal(isVirtualSheetId("scene-123456"), true);
    assert.equal(shouldFetchSheetDirect("qishui", "scene-123456"), true);
    // 直取优先，链接解析兜底
    assert.deepEqual(planSheetChannels("qishui", "scene-123456"), ["direct", "url"]);
});

test("波点为你推荐 id（discover-*）必须直取", () => {
    assert.equal(isVirtualSheetId("discover-7"), true);
    assert.equal(shouldFetchSheetDirect("bodian", "discover-7"), true);
    assert.deepEqual(planSheetChannels("bodian", "discover-7"), ["direct", "url"]);
});

test("波点真实歌单拼不出链接，也必须直取", () => {
    assert.equal(isVirtualSheetId("880123"), false);
    assert.equal(shouldFetchSheetDirect("bodian", "880123"), true);
    assert.deepEqual(planSheetChannels("bodian", "880123"), ["direct", "url"]);
});

test("汽水真实歌单直取优先（SSR 只给前 158 首，直取能拿全量）", () => {
    assert.equal(shouldFetchSheetDirect("qishui", "7300000000000000"), true);
});

test("wy / tx / kg / kw 仍以链接解析为主，直取兜底", () => {
    for (const platform of ["wy", "tx", "kg", "kw"]) {
        assert.equal(shouldFetchSheetDirect(platform, "12345"), false, platform);
        assert.deepEqual(planSheetChannels(platform, "12345"), ["url", "direct"], platform);
    }
});

test("虚拟 id 前缀对任何平台都成立（防止别家再有同类虚拟 id）", () => {
    assert.equal(shouldFetchSheetDirect("wy", "scene-1"), true);
    assert.equal(shouldFetchSheetDirect("tx", "discover-2"), true);
});

test("缺平台 / 缺 id 时不排任何通道（调用方直接回空态，不发请求）", () => {
    assert.deepEqual(planSheetChannels("", "123"), []);
    assert.deepEqual(planSheetChannels("wy", ""), []);
    assert.deepEqual(planSheetChannels(undefined, undefined), []);
    assert.deepEqual(planSheetChannels("  ", "  "), []);
    assert.equal(shouldFetchSheetDirect("", "scene-1"), false);
});

test("getSheetDetail 结果映射：只回有值的字段，空结果不抛错（页面可安全展开）", () => {
    assert.deepEqual(toSheetItemPatch(null), {});
    assert.deepEqual(toSheetItemPatch(undefined), {});
    assert.deepEqual(toSheetItemPatch({ title: "  ", songs: [] }), { musicList: [] });

    const song = { id: "s1", platform: "qishui", title: "t", artist: "a" } as IMusic.IMusicItem;
    const patch = toSheetItemPatch({
        title: " 场景歌单 ",
        artwork: "https://example.com/a.jpg",
        description: "推荐",
        songs: [song],
    });
    assert.equal(patch.title, "场景歌单");
    assert.equal(patch.artwork, "https://example.com/a.jpg");
    assert.equal(patch.description, "推荐");
    assert.equal(patch.musicList?.length, 1);
});
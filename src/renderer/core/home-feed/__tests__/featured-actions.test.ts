/**
 * @file renderer/core/home-feed/__tests__/featured-actions.test.ts
 * @description
 * 首页「推荐」区动作判定（是否显示「播放全部」）的纯函数单测。
 *
 * 规则：**只有纯歌曲流**才提供「播放全部」；歌单墙与混合形态都不提供。
 * 这些断言是 UI 分支的唯一护栏 —— 组件本身（React / router / Dexie）不可离线单测。
 *
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/featured-actions.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    shouldOfferPlayAll,
    splitFeaturedCards,
    type IFeaturedCardLike,
} from "../featured-actions";

/** 造一张推荐卡（只关心 `cardKind` 与承载的 id/标题） */
const cardOf = (cardKind: "song" | "sheet", id: string): IFeaturedCardLike & {
    id: string;
    title: string;
} => ({ cardKind, id, title: id });

test("纯歌曲流提供「播放全部」", () => {
    const items = [cardOf("song", "s1"), cardOf("song", "s2"), cardOf("song", "s3")];
    assert.equal(shouldOfferPlayAll(items), true);
    assert.deepEqual(
        splitFeaturedCards(items).songs.map((item) => item.id),
        ["s1", "s2", "s3"],
    );
    assert.equal(splitFeaturedCards(items).sheets.length, 0);
});

test("纯歌单墙不提供「播放全部」", () => {
    const items = [cardOf("sheet", "p1"), cardOf("sheet", "p2")];
    assert.equal(shouldOfferPlayAll(items), false);
    assert.equal(splitFeaturedCards(items).songs.length, 0);
    assert.deepEqual(
        splitFeaturedCards(items).sheets.map((item) => item.id),
        ["p1", "p2"],
    );
});

test("混合形态保守地不提供（语义未定义，不让 UI 猜）", () => {
    const items = [cardOf("song", "s1"), cardOf("sheet", "p1")];
    assert.equal(shouldOfferPlayAll(items), false);
    const { songs, sheets } = splitFeaturedCards(items);
    assert.deepEqual(songs.map((item) => item.id), ["s1"]);
    assert.deepEqual(sheets.map((item) => item.id), ["p1"]);
});

test("空数据不提供「播放全部」", () => {
    assert.equal(shouldOfferPlayAll([]), false);
    assert.deepEqual(splitFeaturedCards([]), { songs: [], sheets: [] });
});

test("缺 cardKind 的脏数据两边都不收", () => {
    const dirty = [
        { id: "x" },
        { cardKind: undefined, id: "y" },
    ] as unknown as IFeaturedCardLike[];
    const { songs, sheets } = splitFeaturedCards(dirty);
    assert.equal(songs.length, 0);
    assert.equal(sheets.length, 0);
    assert.equal(shouldOfferPlayAll(dirty), false);
});
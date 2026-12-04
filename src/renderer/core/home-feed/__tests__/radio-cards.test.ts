/**
 * @file renderer/core/home-feed/__tests__/radio-cards.test.ts
 * @description 首页「电台」入口卡矩阵的单测（纯函数，无 Electron）。
 *
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/radio-cards.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { radioCardsForPlatform } from "../radio-cards";
import { HOME_ONLINE_PLATFORMS } from "../platform-modules";

test("网易云：只有「私人漫游」卡（通道仍是 fm）", () => {
    const cards = radioCardsForPlatform("wy");
    assert.deepEqual(
        cards.map((card) => card.key),
        ["fm"],
    );
    assert.equal(cards[0]?.title, "私人漫游");
    assert.deepEqual(cards[0]?.action, { kind: "shuffle", channel: "fm" });
});

test("QQ：只保留「猜你喜欢」（不再有私人 FM / 刷歌卡）", () => {
    const cards = radioCardsForPlatform("tx");
    assert.deepEqual(
        cards.map((card) => card.key),
        ["guessYouLike"],
    );
    assert.equal(cards[0]?.title, "猜你喜欢");
    assert.deepEqual(cards[0]?.action, { kind: "shuffle", channel: "guessYouLike" });
});

test("酷狗：卡名也叫「猜你喜欢」（与 QQ 一致，底层仍走 fm 通道）", () => {
    const cards = radioCardsForPlatform("kg");
    assert.deepEqual(
        cards.map((card) => card.key),
        ["fm"],
    );
    assert.equal(cards[0]?.title, "猜你喜欢");
    assert.deepEqual(cards[0]?.action, { kind: "shuffle", channel: "fm" });
});

test("汽水：「为你推荐」直接进刷歌（FM 通道），不再是二级页入口", () => {
    const cards = radioCardsForPlatform("qishui");
    assert.deepEqual(
        cards.map((card) => card.key),
        ["recommend"],
    );
    assert.deepEqual(
        cards.map((card) => card.title),
        ["为你推荐"],
    );
    // 回归护栏：这张卡必须直接进刷歌（shuffle + fm），不许再跳 radio-list 二级页
    assert.deepEqual(cards[0]?.action, { kind: "shuffle", channel: "fm" });
    // 回归护栏：探索卡不能以任何形式回到汽水电台区
    assert.equal(
        cards.some((card) => card.key === "explore"),
        false,
        "汽水不应再有「探索」卡",
    );
});

test("波点：「为你推荐」直接进刷歌（personal_fm 通道），不再是二级页入口", () => {
    const cards = radioCardsForPlatform("bodian");
    assert.deepEqual(
        cards.map((card) => card.key),
        ["fm"],
    );
    assert.equal(cards[0]?.title, "为你推荐");
    /**
     * 回归护栏（2026-12-01）：波点 `personal_fm` 实测可用（免登录回 `{ musicList }`），
     * 这张卡必须**直接进刷歌**；若有人把它改回跳二级页，这条会红。
     */
    assert.deepEqual(cards[0]?.action, { kind: "shuffle", channel: "fm" });
});

test("所有在线平台的电台卡都是无限播放（二级页 `page` 动作已整体删除）", () => {
    for (const platform of HOME_ONLINE_PLATFORMS) {
        for (const card of radioCardsForPlatform(platform)) {
            assert.equal(
                card.action.kind,
                "shuffle",
                `${platform} 的 ${card.key} 卡不应再是二级页入口`,
            );
            assert.equal(
                typeof (card.action as { page?: unknown }).page,
                "undefined",
                "动作对象不应再带 `page` 字段",
            );
        }
    }
});

test("每个在线平台都至少有一张卡、没有平台名漏配、卡名符合最新口径", () => {
    /**
     * 最新口径（2026-12-01）：
     * wy=私人漫游；tx/kg=猜你喜欢；qishui/bodian 第一张=为你推荐。
     */
    const expectedFirstTitle: Record<string, string> = {
        wy: "私人漫游",
        tx: "猜你喜欢",
        kg: "猜你喜欢",
        qishui: "为你推荐",
        bodian: "为你推荐",
    };
    for (const platform of HOME_ONLINE_PLATFORMS) {
        const cards = radioCardsForPlatform(platform);
        assert.ok(cards.length > 0, `${platform} 应当至少有一张电台卡`);
        assert.equal(
            cards[0]?.title,
            expectedFirstTitle[platform],
            `${platform} 第一张卡名不符合口径`,
        );
        // 同一平台内 key 不重复，避免 React key 冲突
        assert.equal(new Set(cards.map((card) => card.key)).size, cards.length);
    }
});

test("非法平台 / 非字符串：返回空数组（不拿别家顶替）", () => {
    assert.deepEqual(radioCardsForPlatform("kw"), []);
    assert.deepEqual(radioCardsForPlatform(undefined), []);
    assert.deepEqual(radioCardsForPlatform(123), []);
});

test("返回的是新数组：改了不会污染模块内常量", () => {
    const first = radioCardsForPlatform("wy");
    first.push({ key: "x", title: "x", description: "x", action: { kind: "shuffle", channel: "fm" } });
    assert.deepEqual(
        radioCardsForPlatform("wy").map((card) => card.key),
        ["fm"],
    );
});
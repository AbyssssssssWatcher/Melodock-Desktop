/**
 * @file renderer/core/home-feed/__tests__/platforms.test.ts
 * @description
 * 首页 feed 的「用哪些平台」推断。
 *
 * 核心回归点是**伪协议订阅不能污染平台推断**：
 * 用户订阅「每日推荐」后库里会多一条 `type: "subscribed"` 的歌单，
 * 它的 `sourcePlatform` 只是占位值。若被当成「用户导入过网易云」，
 * 首页会从「网易云 + QQ + 酷狗」缩成只剩网易云，而且「已订阅」判定跟着失效。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
    FEED_PLATFORM_LABEL,
    FEED_PLATFORMS,
    isPseudoSourceSheet,
    PSEUDO_SOURCE_PREFIX,
    resolvePreferredFeedPlatforms,
} from "../platforms";

test("1. 没有任何歌单 → 全家桶，保证首屏不空", () => {
    assert.deepEqual(resolvePreferredFeedPlatforms([]), ["wy", "tx", "kg"]);
    assert.deepEqual(resolvePreferredFeedPlatforms(undefined), ["wy", "tx", "kg"]);
    assert.deepEqual(resolvePreferredFeedPlatforms(null), ["wy", "tx", "kg"]);
});

test("2. 只有本地歌单 / 收藏 → 仍按全家桶（快照不算导入过平台）", () => {
    const sheets = [
        { type: "local", sourcePlatform: "tx" },
        { type: "favorite", sourcePlatform: "wy" },
        { type: undefined, sourcePlatform: "kg" },
    ];
    assert.deepEqual(resolvePreferredFeedPlatforms(sheets), ["wy", "tx", "kg"]);
});

test("3. 导入过真实订阅 → 只按导入过的平台，且按优先级排序", () => {
    const sheets = [
        { type: "subscribed", sourcePlatform: "tx", sourceListId: "123" },
        { type: "subscribed", sourcePlatform: "wy", sourceListId: "456" },
    ];
    assert.deepEqual(resolvePreferredFeedPlatforms(sheets), ["wy", "tx"]);
});

test("4. 只导入过无 feed 能力的平台（kw / 汽水）→ 回落网易云", () => {
    assert.deepEqual(
        resolvePreferredFeedPlatforms([
            { type: "subscribed", sourcePlatform: "kw", sourceListId: "1" },
        ]),
        ["wy"],
    );
    assert.deepEqual(
        resolvePreferredFeedPlatforms([
            { type: "subscribed", sourcePlatform: "qishui", sourceListId: "2" },
        ]),
        ["wy"],
    );
});

test("5. 伪协议订阅不参与平台推断：只订阅了每日推荐 → 仍然是全家桶", () => {
    const sheets = [
        {
            type: "subscribed",
            sourcePlatform: "wy",
            sourceListId: "daily|wy,tx,kg",
            sourceUrl: "melodock://feed/daily/wy,tx,kg/30",
        },
    ];
    assert.deepEqual(
        resolvePreferredFeedPlatforms(sheets),
        ["wy", "tx", "kg"],
        "订阅 feed 不应该把首页平台缩成只剩占位平台 wy",
    );
});

test("6. 伪协议订阅与真实订阅混存 → 只认真实订阅", () => {
    const sheets = [
        {
            type: "subscribed",
            sourcePlatform: "wy",
            sourceListId: "daily|wy",
            sourceUrl: `${PSEUDO_SOURCE_PREFIX}feed/daily/wy/30`,
        },
        { type: "subscribed", sourcePlatform: "tx", sourceListId: "789" },
    ];
    assert.deepEqual(
        resolvePreferredFeedPlatforms(sheets),
        ["tx"],
        "真实订阅只有 QQ，占位 wy 不能把它带成 wy+tx",
    );
});

test("7. 伪协议订阅 + 只导入过酷我 → 仍然回落网易云（不能被占位平台兜成 wy 以外的结果）", () => {
    const sheets = [
        {
            type: "subscribed",
            sourcePlatform: "wy",
            sourceListId: "hot|wy",
            sourceUrl: `${PSEUDO_SOURCE_PREFIX}feed/hot/wy/100`,
        },
        { type: "subscribed", sourcePlatform: "kw", sourceListId: "1" },
    ];
    assert.deepEqual(resolvePreferredFeedPlatforms(sheets), ["wy"]);
});

test("8. isPseudoSourceSheet 只认 melodock:// 前缀", () => {
    assert.equal(
        isPseudoSourceSheet({ sourceUrl: "melodock://feed/daily/wy/30" }),
        true,
    );
    assert.equal(
        isPseudoSourceSheet({ sourceUrl: "https://music.163.com/playlist?id=1" }),
        false,
    );
    assert.equal(isPseudoSourceSheet({ sourceUrl: "melodockx://a" }), false, "前缀必须完全匹配");
    assert.equal(
        isPseudoSourceSheet({ sourceUrl: "  melodock://feed/daily/wy/30" }),
        true,
        "历史脏数据可能带前导空格，必须 trim 后判定",
    );
    assert.equal(isPseudoSourceSheet({}), false);
    assert.equal(isPseudoSourceSheet(null), false);
    assert.equal(isPseudoSourceSheet(undefined), false);
});

test("8b. 带前导空格的伪协议订阅同样不污染平台推断", () => {
    assert.deepEqual(
        resolvePreferredFeedPlatforms([
            {
                type: "subscribed",
                sourcePlatform: "wy",
                sourceListId: "feed:daily",
                sourceUrl: "   melodock://feed/daily/wy/30",
            },
        ]),
        ["wy", "tx", "kg"],
        "不 trim 会把它当成真实订阅，首页被缩成只剩占位平台 wy",
    );
});

test("9. 平台中文名与平台列表一一对应（副标题文案用）", () => {
    for (const platform of FEED_PLATFORMS) {
        assert.equal(typeof FEED_PLATFORM_LABEL[platform], "string");
        assert.ok(FEED_PLATFORM_LABEL[platform].length > 0, `${platform} 缺中文名`);
    }
});

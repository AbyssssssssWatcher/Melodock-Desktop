/**
 * @file 聚合形态判定单测（`resolveAggregateMode` / `groupSheetsForAggregate`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/aggregate-mode.test.ts`
 *
 * ## 为什么这组测试要存在
 * 「聚合为订阅」按钮是否出现，取决于**所选来源的形态组合**。规则写错了有两种坏结果：
 * - 收藏歌单也能选「聚合为订阅」→ 生成的聚合歌单永远刷新不出内容（假订阅）；
 * - 全是订阅歌单却只剩「聚合为收藏」→ 用户拿不到「跟随源持续同步」的能力。
 * 判定是纯函数，必须把三种组合（全订阅 / 全收藏 / 混选）钉住。
 *
 * 另外钉住「聚合歌单不能作为来源」与「我喜欢排在收藏组末尾」两条列表规则。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    AGGREGATE_HINT_ALL_COLLECTION,
    AGGREGATE_HINT_MIXED,
    buildAggregateSourceMeta,
    groupSheetsForAggregate,
    isSubscribedLikeSheet,
    resolveAggregateMode,
    type IAggregateSheetLike,
} from "../aggregate-mode";

/**
 * 造一张订阅歌单。
 *
 * @param id 库内行 id
 * @param title 名字
 * @returns 歌单
 */
function subscribed(id: string, title = id): IAggregateSheetLike {
    return {
        id,
        title,
        type: "subscribed",
        sourcePlatform: "wy",
        sourceListId: `remote-${id}`,
        artwork: `cover-${id}.jpg`,
    };
}

/**
 * 造一张收藏（本地）歌单。
 *
 * @param id 库内行 id
 * @param title 名字
 * @returns 歌单
 */
function local(id: string, title = id): IAggregateSheetLike {
    return { id, title, type: "local" };
}

test("resolveAggregateMode：全订阅 → 默认聚合为订阅，且两种形态都可选", () => {
    const result = resolveAggregateMode([subscribed("a"), subscribed("b")]);
    assert.equal(result.mode, "subscribe");
    assert.deepEqual(result.options, ["snapshot", "subscribe"]);
    // 全订阅时界面靠选择器本身说明，不需要额外提示
    assert.equal(result.hint, undefined);
});

test("resolveAggregateMode：混选 → 强制聚合为收藏，且不提供选择器", () => {
    const result = resolveAggregateMode([subscribed("a"), local("b")]);
    assert.equal(result.mode, "snapshot");
    assert.deepEqual(result.options, []);
    assert.equal(result.hint, AGGREGATE_HINT_MIXED);
});

test("resolveAggregateMode：全收藏 → 强制聚合为收藏，且给出可编辑提示", () => {
    const result = resolveAggregateMode([local("a"), local("b")]);
    assert.equal(result.mode, "snapshot");
    assert.deepEqual(result.options, []);
    assert.equal(result.hint, AGGREGATE_HINT_ALL_COLLECTION);
});

test("resolveAggregateMode：一个订阅 + 多个收藏仍是混选（不被数量稀释）", () => {
    const result = resolveAggregateMode([
        subscribed("a"),
        local("b"),
        local("c"),
        local("d"),
    ]);
    assert.equal(result.mode, "snapshot");
    assert.deepEqual(result.options, []);
    assert.equal(result.hint, AGGREGATE_HINT_MIXED);
});

test("resolveAggregateMode：未选任何来源 → 不显示选择器也不提示", () => {
    const result = resolveAggregateMode([]);
    assert.equal(result.mode, "snapshot");
    assert.deepEqual(result.options, []);
    assert.equal(result.hint, undefined);
});

test("resolveAggregateMode：「我喜欢」也算收藏侧，与订阅混选时只能聚合为收藏", () => {
    const favorite: IAggregateSheetLike = { id: "favorite", title: "我喜欢", type: "favorite" };
    assert.equal(isSubscribedLikeSheet(favorite), false);

    const result = resolveAggregateMode([subscribed("a"), favorite]);
    assert.equal(result.mode, "snapshot");
    assert.equal(result.hint, AGGREGATE_HINT_MIXED);
});

test("groupSheetsForAggregate：排除聚合歌单，收藏组里「我喜欢」排最后", () => {
    const groups = groupSheetsForAggregate([
        { id: "fav", title: "我喜欢", type: "favorite" },
        subscribed("s1"),
        local("l1"),
        { id: "agg", title: "旧聚合", type: "aggregate" },
        local("l2"),
    ]);
    assert.deepEqual(
        groups.subscribed.map((item) => item.id),
        ["s1"],
    );
    assert.deepEqual(
        groups.collection.map((item) => item.id),
        ["l1", "l2", "fav"],
    );
});

test("buildAggregateSourceMeta：收藏歌单用占位平台 + 本地行 id", () => {
    const meta = buildAggregateSourceMeta(local("sheet-1", "我的收藏歌单"), 1234);
    assert.equal(meta.source, "wy");
    assert.equal(meta.sourceListId, "sheet-1");
    assert.equal(meta.name, "我的收藏歌单");
    assert.equal(meta.lastFetchedAt, 1234);
});

test("buildAggregateSourceMeta：订阅歌单照抄真实源信息", () => {
    const meta = buildAggregateSourceMeta(subscribed("s1", "网易歌单"), 99);
    assert.equal(meta.source, "wy");
    assert.equal(meta.sourceListId, "remote-s1");
    assert.equal(meta.cover, "cover-s1.jpg");
    assert.equal(meta.lastFetchedAt, 99);
});

/**
 * @file renderer/core/home-feed/__tests__/feed-sources.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/feed-sources.test.ts`
 *
 * 覆盖「来源」小窗背后的纯逻辑：每栏能选哪些来源、写哪个配置键、
 * 勾选 / 拖动顺序怎么算、至少保留一个来源的闸、以及脏配置的处理。
 *
 * 两条产品口径必须锁死：
 * - **至少选择一个**：取消最后一个勾选项返回 `null`（调用方拒绝并提示），绝不落空配置；
 * - **不静默修正**：配置里该栏不认识的 key 记入 `dropped` 交给调用方告警，不偷偷改写。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildFeedSourceItems,
    getFeedSourceConfigKey,
    getFeedSourceOptions,
    moveFeedSourceItem,
    normalizeFeedSources,
    readFeedSources,
    serializeFeedSourceItems,
    toFeedPlatforms,
    toggleFeedSourceItem,
} from "../feed-sources";

test("可选来源：每日推荐含 MD，热歌 / 新歌只有三家 feed 平台", () => {
    assert.deepEqual(getFeedSourceOptions("daily"), ["wy", "tx", "kg", "bodian", "md"]);
    assert.deepEqual(getFeedSourceOptions("hot"), ["wy", "tx", "kg"]);
    assert.deepEqual(getFeedSourceOptions("new"), ["wy", "tx", "kg"]);
});

test("配置键：三栏各写各的", () => {
    assert.equal(getFeedSourceConfigKey("daily"), "recommend.dailySources");
    assert.equal(getFeedSourceConfigKey("hot"), "recommend.hotSources");
    assert.equal(getFeedSourceConfigKey("new"), "recommend.newSources");
});

test("normalizeFeedSources：只留该栏认识的 key，保持原顺序并去重", () => {
    assert.deepEqual(normalizeFeedSources("daily", ["tx", "md", "wy", "tx"]), {
        sources: ["tx", "md", "wy"],
        dropped: [],
    });
    // 波点在热歌栏不认识 → 记入 dropped，不静默丢掉
    assert.deepEqual(normalizeFeedSources("hot", ["wy", "bodian", "md"]), {
        sources: ["wy"],
        dropped: ["bodian", "md"],
    });
    // 脏数据：非数组 / 非字符串项
    assert.deepEqual(normalizeFeedSources("daily", "wy"), { sources: [], dropped: [] });
    assert.deepEqual(normalizeFeedSources("daily", [123, "", "  wy  "]), {
        sources: ["wy"],
        dropped: [],
    });
});

test("buildFeedSourceItems：所有可选项都在，已勾的按配置顺序排前面", () => {
    const items = buildFeedSourceItems("daily", ["md", "wy"]);
    assert.deepEqual(
        items.map((item) => item.key),
        ["md", "wy", "tx", "kg", "bodian"],
    );
    assert.deepEqual(
        items.map((item) => item.checked),
        [true, true, false, false, false],
    );
    // 配置里的脏 key 直接忽略（长度恒等于可选项数）
    assert.equal(buildFeedSourceItems("hot", ["bodian", "wy"]).length, 3);
});

test("serializeFeedSourceItems：只落勾选的，顺序即拖动顺序", () => {
    const items = buildFeedSourceItems("daily", ["wy", "md"]);
    assert.deepEqual(serializeFeedSourceItems(items), ["wy", "md"]);

    const moved = moveFeedSourceItem(items, 1, 0);
    assert.ok(moved);
    assert.deepEqual(serializeFeedSourceItems(moved), ["md", "wy"]);
});

test("toggleFeedSourceItem：取消最后一个勾选项被拒绝（返回 null）", () => {
    const items = buildFeedSourceItems("hot", ["wy"]);

    // 只剩一个勾选项 → 取消它会让整栏取不到歌
    assert.equal(toggleFeedSourceItem(items, "wy"), null);

    // 还剩两个时可以取消其中一个
    const two = buildFeedSourceItems("hot", ["wy", "tx"]);
    const next = toggleFeedSourceItem(two, "wy");
    assert.ok(next);
    assert.deepEqual(serializeFeedSourceItems(next), ["tx"]);

    // 勾上未勾选项（落盘顺序 = 行顺序，不是「后勾的排后面」）
    const back = toggleFeedSourceItem(next, "wy");
    assert.ok(back);
    assert.deepEqual(serializeFeedSourceItems(back), ["wy", "tx"]);

    // 不认识的 key → null（不产生「什么都没发生」的假成功）
    assert.equal(toggleFeedSourceItem(two, "bodian"), null);
});

test("moveFeedSourceItem：非法下标 / 同位返回 null，正常拖动保序", () => {
    const items = buildFeedSourceItems("hot", ["wy", "tx", "kg"]);

    assert.equal(moveFeedSourceItem(items, 0, 0), null);
    assert.equal(moveFeedSourceItem(items, -1, 1), null);
    assert.equal(moveFeedSourceItem(items, 0, 9), null);
    assert.equal(moveFeedSourceItem(items, 1.5, 0), null);

    const moved = moveFeedSourceItem(items, 2, 0);
    assert.ok(moved);
    assert.deepEqual(
        moved.map((item) => item.key),
        ["kg", "wy", "tx"],
    );
});

test("toFeedPlatforms：过滤 MD 与该栏不认识的平台，保持输入顺序", () => {
    assert.deepEqual(toFeedPlatforms("daily", ["md", "tx", "bodian", "wy"]), ["tx", "wy"]);
    assert.deepEqual(toFeedPlatforms("hot", ["kg", "wy", "bodian"]), ["kg", "wy"]);
    assert.deepEqual(toFeedPlatforms("new", undefined), []);
});

test("readFeedSources：读不到配置时回落到全部来源，永不抛异常", () => {
    // Node 里没有 `window`，惰性 require 会失败 → 必须走兜底而不是把页面搞崩
    for (const kind of ["daily", "hot", "new"] as const) {
        assert.deepEqual(readFeedSources(kind), getFeedSourceOptions(kind));
    }
});

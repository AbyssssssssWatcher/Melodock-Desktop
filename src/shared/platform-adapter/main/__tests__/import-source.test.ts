/**
 * @file 「导入源」与「搜索」的适配器清单解耦（`importSource` 能力位）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/import-source.test.ts`
 *
 * ## 守的是什么
 *
 * 波点（bodian）账号能力已落地、真机未验，产品只允许它出现在
 * **导入歌单页的平台下拉 + 账号面**，**不许**出现在聚合搜索 / 搜索结果筛选。
 * 因为 `verified` 同时控制这两件事，所以新增了独立的 `importSource`：
 *
 * | 函数 | 过滤条件 | 谁在用 | 含波点？ |
 * | --- | --- | --- | --- |
 * | `listAdapters()` | `tier >= 1 && verified` | `searchAllPlatforms` / 搜索结果 | ❌ |
 * | `listImportAdapters()` | `tier >= 1 && (verified \|\| importSource) && importSource !== false` | 导入页下拉 | ✅ |
 *
 * 这里**不翻 `verified`**：翻它会让波点直接进聚合搜索，属于越界。
 *
 * 咪咕（`mg`）是反方向的例子：`verified:true`（搜索可用）但 `importSource:false`
 * （不做链接解析），所以它进 `listAdapters()`、**不进** `listImportAdapters()`。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    listAdapters,
    listImportAdapters,
    registerAdapter,
    resetExtraAdapters,
} from "../registry";
import { bodianAdapter } from "../adapters/bodian";
import type { IPlatformAdapter } from "../types";

test("[import-source] listAdapters 不含波点（搜索 / 聚合链路逐字不变）", () => {
    const platforms = listAdapters().map((adapter) => adapter.platform);
    assert.deepEqual(platforms.sort(), ["kg", "kw", "mg", "qishui", "tx", "wy"]);
    assert.equal(platforms.includes("bodian"), false, "波点不许进 listAdapters");
    // 结构证明：`searchAllPlatforms` 用的正是 `listAdapters().filter(有 search)` 这份集合
    const searchable = listAdapters()
        .filter((adapter) => typeof adapter.search === "function")
        .map((adapter) => adapter.platform);
    assert.equal(searchable.includes("bodian"), false, "波点不许进聚合搜索");
    // 波点本身**有能力**搜索（只是不被放行），避免「其实是没实现」的误读
    assert.equal(typeof bodianAdapter.search, "function");
});

test("[import-source] listImportAdapters 含波点，且 verified 仍为 false", () => {
    const adapters = listImportAdapters();
    const platforms = adapters.map((adapter) => adapter.platform);
    assert.ok(platforms.includes("bodian"), "波点必须出现在导入源清单");
    const bodian = adapters.find((adapter) => adapter.platform === "bodian");
    assert.equal(bodian?.verified, false, "不许把 verified 直接翻成 true");
    assert.equal(bodian?.importSource, true);
});

test("[import-source] 已实测可用的平台进导入源清单；咪咕 importSource:false 除外", () => {
    const importable = new Set(listImportAdapters().map((adapter) => adapter.platform));
    for (const platform of listAdapters().map((adapter) => adapter.platform)) {
        if (platform === "mg") {
            assert.equal(importable.has("mg"), false, "咪咕不做链接解析，不许进导入源清单");
            continue;
        }
        assert.ok(importable.has(platform), `${platform} 必须在导入源清单里`);
    }
});

test("[import-source] 运行时追加的 importSource 适配器只进导入源，不进 listAdapters", () => {
    const fake: IPlatformAdapter = {
        platform: "hw",
        displayName: "华为音乐",
        tier: 1,
        verified: false,
        importSource: true,
        parseSheet: async () => {
            throw new Error("not implemented");
        },
        getSheetDetail: async () => {
            throw new Error("not implemented");
        },
        search: async () => null,
        parseSongId: () => null,
    };
    registerAdapter(fake);
    try {
        assert.ok(
            listImportAdapters()
                .map((adapter) => adapter.platform)
                .includes("hw"),
            "importSource:true 的适配器必须进导入源",
        );
        assert.equal(
            listAdapters()
                .map((adapter) => adapter.platform)
                .includes("hw"),
            false,
            "verified:false 的适配器不许进搜索清单",
        );
    } finally {
        resetExtraAdapters();
    }
    assert.equal(
        listImportAdapters()
            .map((adapter) => adapter.platform)
            .includes("hw"),
        false,
        "重置后必须消失",
    );
});
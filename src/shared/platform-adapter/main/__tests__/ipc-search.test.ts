/**
 * @file ipc.ts 单测：显式单平台搜索时 `search()` 返回 null 不许抛 TypeError
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/ipc-search.test.ts`
 *
 * 回归用例：`performPlatformSearch({keyword, platform})` 曾经直接抛
 * `TypeError: Cannot read properties of null (reading 'platform')` ——
 * 因为 `withCovers([await adapter.search(...)])` 把 `null` 塞进了数组，
 * 而 `withCovers` 第一行就读 `result.platform`。
 *
 * ⚠️ T03 之后**汽水 `search` 已改成真实现**（桥不可用时返回空页而非 `null`），
 * 所以不能再拿汽水当「返回 null 的样本」。这里改用一个**真的返回 `null` 的桩适配器**
 * （运行时通过 `registerAdapter` 挂进来），继续守护「某平台没有搜索能力时，
 * IPC 层要降级成 `[]` 而不是抛 TypeError」这条契约。
 *
 * **不联网**（null 分支在发请求之前就返回）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { performPlatformSearch } from "../ipc";
import { registerAdapter, resetExtraAdapters } from "../registry";
import type { IPlatformAdapter } from "../types";

/**
 * 造一个「`search()` 恒返回 null」的桩适配器（模拟没有搜索能力的平台）。
 *
 * @returns 桩适配器
 */
function createNullSearchStub(): IPlatformAdapter {
    return {
        platform: "nullsearch",
        displayName: "无搜索能力桩",
        tier: 1,
        verified: false,
        parseSheet: async () => {
            throw new Error("not implemented");
        },
        getSheetDetail: async () => {
            throw new Error("not implemented");
        },
        // 关键：返回 null（不是空页），复现「平台没有搜索能力」这一形态
        search: async () => null,
        parseSongId: () => null,
    };
}

test("[ipc] 单平台搜索：search() 返回 null 的平台 → [] （不抛 TypeError）", async () => {
    registerAdapter(createNullSearchStub());
    try {
        // 若 `performPlatformSearch` 把 null 塞进 `withCovers`，这里会抛
        // `TypeError: Cannot read properties of null (reading 'platform')`
        const results = await performPlatformSearch({ keyword: "周杰伦", platform: "nullsearch" });
        assert.deepEqual(results, [], "search() 返回 null 的平台应降级成空数组");
    } finally {
        resetExtraAdapters();
    }
    console.log("  ✓ 返回 null 的平台 — 被降级成 []，不抛 TypeError");
});

test("[ipc] 单平台搜索：未注册平台 / 空关键词 → []", async () => {
    assert.deepEqual(await performPlatformSearch({ keyword: "周杰伦", platform: "hw" }), []);
    assert.deepEqual(await performPlatformSearch({ keyword: "   ", platform: "qishui" }), []);
    assert.deepEqual(await performPlatformSearch(null), []);
    console.log("  ✓ 未注册平台 / 空关键词 / null 入参 — 全部返回 []");
});

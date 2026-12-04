/**
 * @file search-view/store/search-platform 单测：平台**单选**
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/search-view/store/__tests__/search-platform.test.ts`
 *
 * 为什么专测这一层：筛选器（`PlatformFilterBar`）和 `useSearch` 的过滤逻辑**共用**
 * 这个 store。它提供的 `normalize / isPlatformSelected / pickDefault` 一旦语义变了
 * （比如空数组被当成"全选"、旧多选值收敛成两家），表现是「筛了网易云却还混着 QQ 的歌」，
 * 而且改动点分散在两个模块里，很难靠人眼看出来。
 *
 * 这里只测纯函数与 store 状态，不碰 React / IPC（登录态由页面问主进程后传进来）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import searchPlatformStore, {
    ALL_SEARCH_PLATFORMS,
    DEFAULT_SEARCH_PLATFORM,
    SEARCH_PLATFORM_OPTIONS,
    isPlatformSelected,
    normalizeSearchPlatformSelection,
    pickDefaultSearchPlatform,
    selectSearchPlatform,
    selectSearchPlatformSelection,
} from "../search-platform";

test("平台清单顺序固定：QQ音乐 → 网易云 → 酷我 → 酷狗（不含汽水）", () => {
    assert.deepEqual(
        SEARCH_PLATFORM_OPTIONS.map((option) => option.label),
        ["QQ音乐", "网易云", "酷我", "酷狗"],
    );
    assert.deepEqual(ALL_SEARCH_PLATFORMS, ["tx", "wy", "kw", "kg"]);
    // 汽水没有免签名搜索接口，不能出现在可选集合里（否则是点了没反应的死选项）
    assert.equal(
        SEARCH_PLATFORM_OPTIONS.some((option) => option.platform === "qishui"),
        false,
    );
});

test("兜底平台 = 清单第一项（QQ音乐）", () => {
    assert.equal(DEFAULT_SEARCH_PLATFORM, "tx");
});

test("store 初始为空：等页面问完登录态再落值，不先按兜底平台搜一遍", () => {
    assert.deepEqual(searchPlatformStore.getValue(), []);
    assert.equal(isPlatformSelected(searchPlatformStore.getValue(), "tx"), false);
});

test("normalize: 旧多选值收敛成清单里第一个命中的**一家**", () => {
    // 顺序按清单（tx → wy → kw → kg），与"谁先勾的"无关
    assert.deepEqual(normalizeSearchPlatformSelection(["wy", "tx", "kg"]), ["tx"]);
    assert.deepEqual(normalizeSearchPlatformSelection(["kg", "wy"]), ["wy"]);
    assert.deepEqual(normalizeSearchPlatformSelection(["kg"]), ["kg"]);
});

test("normalize: 去重、丢非法 key；空 / null / undefined 收敛成空数组而不是「全选」", () => {
    assert.deepEqual(
        normalizeSearchPlatformSelection(["kg", "kg", "bilibili", "local"]),
        ["kg"],
    );
    assert.deepEqual(normalizeSearchPlatformSelection(["qishui", "bilibili"]), []);
    assert.deepEqual(normalizeSearchPlatformSelection([]), []);
    assert.deepEqual(normalizeSearchPlatformSelection(null), []);
    assert.deepEqual(normalizeSearchPlatformSelection(undefined), []);
});

test("pickDefault: 第一个已登录平台（按清单顺序），非法 key 忽略", () => {
    assert.equal(pickDefaultSearchPlatform(["wy"]), "wy");
    // 登录了 QQ + 酷狗 → 选 QQ（清单里 QQ 在前）
    assert.equal(pickDefaultSearchPlatform(["kg", "tx"]), "tx");
    // 登录顺序不影响结果
    assert.equal(pickDefaultSearchPlatform(["kg", "wy", "qishui"]), "wy");
    // 只登录了酷狗（清单最后一项）也要选中它
    assert.equal(pickDefaultSearchPlatform(["kg"]), "kg");
});

test("pickDefault: 一家都没登录 / 登录态问不到时回落到清单第一项", () => {
    assert.equal(pickDefaultSearchPlatform([]), DEFAULT_SEARCH_PLATFORM);
    assert.equal(pickDefaultSearchPlatform(null), DEFAULT_SEARCH_PLATFORM);
    assert.equal(pickDefaultSearchPlatform(undefined), DEFAULT_SEARCH_PLATFORM);
    assert.equal(pickDefaultSearchPlatform(["qishui"]), DEFAULT_SEARCH_PLATFORM);
});

test("单选收敛：合法平台 → 只含它自己；非法平台 → 空（不污染 store）", () => {
    assert.deepEqual(selectSearchPlatformSelection("wy"), ["wy"]);
    assert.deepEqual(selectSearchPlatformSelection("kg"), ["kg"]);
    // 汽水不在可选集合里（类型上不会传进来，这里模拟存档/脏数据）
    assert.deepEqual(
        selectSearchPlatformSelection("qishui" as unknown as "tx"),
        [],
    );
});

test("selectSearchPlatform: 落值成功；重复点同一个平台不触发变更", () => {
    const seen: string[][] = [];
    const off = searchPlatformStore.onValueChange((next) => {
        seen.push([...next]);
    });
    try {
        selectSearchPlatform("wy");
        assert.deepEqual(searchPlatformStore.getValue(), ["wy"]);
        assert.equal(seen.length, 1);

        // 重复点同一个平台：空操作（否则会白打一次搜索请求）
        selectSearchPlatform("wy");
        assert.equal(seen.length, 1);

        selectSearchPlatform("kg");
        assert.deepEqual(searchPlatformStore.getValue(), ["kg"]);
        assert.equal(seen.length, 2);
    } finally {
        off();
        // 复位，避免影响其它用例（store 是模块级单例）
        searchPlatformStore.setValue([]);
    }
});
/**
 * @file renderer/core/home-feed/__tests__/platform-modules.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/platform-modules.test.ts`
 *
 * 覆盖首页平台选择器的三段纯逻辑：
 * 1. **选择器状态**：非法值归一、退出登录后回落 MD、选中仍在线时保留；
 * 2. **未登录态**：一个图标都不显示 + 显示登录按钮；
 * 3. **模块隐藏矩阵**：各平台内容区铺哪几栏、顺序；汽水只留电台 / 收藏歌单
 *    （无推荐、无收藏专辑）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    HOME_MD_MODULES,
    HOME_MD_PLATFORM,
    HOME_MODULE_TITLE,
    HOME_ONLINE_PLATFORMS,
    isHomeOnlinePlatform,
    isHomeSelectedPlatform,
    modulesForPlatform,
    normalizeHomeSelectedPlatform,
    resolveHomeSelectedPlatform,
    selectorIconPlatforms,
    shouldShowPlatformLogin,
} from "../platform-modules";

test("归一：合法在线平台原样返回（大小写 / 空白容错）", () => {
    assert.equal(normalizeHomeSelectedPlatform("wy"), "wy");
    assert.equal(normalizeHomeSelectedPlatform("tx"), "tx");
    assert.equal(normalizeHomeSelectedPlatform("  KG  "), "kg");
    assert.equal(normalizeHomeSelectedPlatform("qishui"), "qishui");
    assert.equal(normalizeHomeSelectedPlatform("bodian"), "bodian");
});

test("归一：MD 原样返回", () => {
    assert.equal(normalizeHomeSelectedPlatform("md"), "md");
});

test("归一：非法值 / 旧脏值统一退化为 MD", () => {
    assert.equal(normalizeHomeSelectedPlatform("all"), "md");
    assert.equal(normalizeHomeSelectedPlatform("qq"), "md");
    assert.equal(normalizeHomeSelectedPlatform(""), "md");
    assert.equal(normalizeHomeSelectedPlatform(undefined), "md");
    assert.equal(normalizeHomeSelectedPlatform(null), "md");
    assert.equal(normalizeHomeSelectedPlatform(123), "md");
});

test("类型守卫：只认 5 个在线平台 + MD", () => {
    for (const platform of HOME_ONLINE_PLATFORMS) {
        assert.equal(isHomeOnlinePlatform(platform), true);
        assert.equal(isHomeSelectedPlatform(platform), true);
    }
    assert.equal(isHomeSelectedPlatform(HOME_MD_PLATFORM), true);
    assert.equal(isHomeOnlinePlatform(HOME_MD_PLATFORM), false);
    assert.equal(isHomeSelectedPlatform("all"), false);
    assert.equal(isHomeSelectedPlatform("kw"), false);
});

test("选中回落：MD 永远保留", () => {
    assert.equal(resolveHomeSelectedPlatform("md", []), "md");
    assert.equal(resolveHomeSelectedPlatform("md", ["wy"]), "md");
});

test("选中回落：选中的在线平台仍在线则保留", () => {
    assert.equal(resolveHomeSelectedPlatform("tx", ["wy", "tx"]), "tx");
    assert.equal(resolveHomeSelectedPlatform("qishui", ["qishui"]), "qishui");
});

test("选中回落：选中的在线平台已退出登录 → 回落到 MD", () => {
    assert.equal(resolveHomeSelectedPlatform("tx", ["wy"]), "md");
    assert.equal(resolveHomeSelectedPlatform("kg", []), "md");
});

test("未登录态：一个平台都不登录 → 不显示任何图标", () => {
    assert.deepEqual(selectorIconPlatforms([]), []);
});

test("未登录态：应显示「登录在线平台」按钮", () => {
    assert.equal(shouldShowPlatformLogin([]), true);
    assert.equal(shouldShowPlatformLogin(["wy"]), false);
});

test("已登录态：图标 = MD 在前 + 已登录平台（未登录平台不出现）", () => {
    assert.deepEqual(selectorIconPlatforms(["wy"]), ["md", "wy"]);
    assert.deepEqual(selectorIconPlatforms(["wy", "kg"]), ["md", "wy", "kg"]);
    // 顺序跟随传入的已登录列表，且 MD 恒在最前
    assert.deepEqual(selectorIconPlatforms(["tx", "wy"]), ["md", "tx", "wy"]);
});

test("已登录态：重复 / 非法平台被去重或忽略", () => {
    assert.deepEqual(selectorIconPlatforms(["wy", "wy"]), ["md", "wy"]);
    // 运行时脏值（类型上不允许，但防御真实数据）不会混入图标
    assert.deepEqual(
        selectorIconPlatforms(["wy", "kw" as never, "all" as never]),
        ["md", "wy"],
    );
});

test("模块矩阵：MD 固定三栏（我的收藏 / 我的订阅 / 专辑）", () => {
    assert.deepEqual(modulesForPlatform("md"), ["mdFavorites", "mdSubscriptions", "mdAlbums"]);
    assert.deepEqual(modulesForPlatform("md"), [...HOME_MD_MODULES]);
    assert.deepEqual(
        modulesForPlatform("md").map((key) => HOME_MODULE_TITLE[key]),
        ["我的收藏", "我的订阅", "专辑"],
    );
});

test("模块矩阵：wy / tx /kg 四栏齐全，顺序 电台→推荐→收藏歌单→收藏专辑", () => {
    const expected = ["radio", "recommended", "playlists", "albumCollections"];
    for (const platform of ["wy", "tx", "kg"] as const) {
        assert.deepEqual(modulesForPlatform(platform), expected);
    }
    assert.deepEqual(
        modulesForPlatform("wy").map((key) => HOME_MODULE_TITLE[key]),
        ["电台", "推荐", "收藏歌单", "收藏专辑"],
    );
});

test("模块矩阵：汽水只有电台 / 收藏歌单（推荐已并入刷歌菜单、无收藏专辑）", () => {
    assert.deepEqual(modulesForPlatform("qishui"), ["radio", "playlists"]);
    assert.deepEqual(
        modulesForPlatform("qishui").map((key) => HOME_MODULE_TITLE[key]),
        ["电台", "收藏歌单"],
    );
    // 回归护栏：推荐分类不得再回到汽水首页（场景改由刷歌页模式菜单承载）
    assert.equal(
        modulesForPlatform("qishui").includes("recommended"),
        false,
        "汽水首页不应再有「推荐」分类",
    );
});

test("模块矩阵：波点显示电台 / 推荐 / 收藏歌单 / 收藏专辑", () => {
    assert.deepEqual(modulesForPlatform("bodian"), [
        "radio",
        "recommended",
        "playlists",
        "albumCollections",
    ]);
});

test("模块矩阵：返回的是新数组，改了不会污染常量", () => {
    const list = modulesForPlatform("wy");
    list.push("mdAlbums");
    assert.deepEqual(modulesForPlatform("wy"), [
        "radio",
        "recommended",
        "playlists",
        "albumCollections",
    ]);
});

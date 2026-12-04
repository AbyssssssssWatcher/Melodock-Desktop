/**
 * @file main/folia/__tests__/visualizer-pack.test.ts
 * @description 「可视化构建包清单」的纯逻辑单测（`main/folia/visualizer-pack.ts`）。
 *
 * 只测**不需要网络与磁盘**的部分：远端 JSON 的清洗规则。重点是一处用户可见的缺口：
 *
 * F（Folia）设置页的确认弹窗要显示「新增 N 个样式：…」，数据来自清单里的
 * `newVisualizers`。主进程原先只透传 `version/url/sha256/size/notes/publishedAt`，
 * 把这个字段丢了 —— 页面读不到，那一行就永远省略，用户「看看有没有出新歌词可视化」
 * 的需求等于被削掉一半。
 *
 * 守三件事：
 * 1. 带 `newVisualizers` 的包要**原样保留**（顺序不变），并做清洗（trim / 去重）；
 * 2. 空数组、全是空串、字段缺失 → **不写**这个字段（空数组对页面没意义）；
 * 3. 非字符串元素（数字 / null / 嵌套数组）一律过滤，不许把脏数据送到页面。
 *
 * 运行：`npx tsx --test src/main/folia/__tests__/visualizer-pack.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { normalizeManifest, normalizeVisualizerNames } from "../visualizer-pack";

/** 一份能通过校验的最小包（只填必填字段） */
const BASE_PACKAGE = {
    version: "9.9.9",
    url: "https://example.com/folia-9.9.9.zip",
    sha256: "a".repeat(64),
};

/**
 * 取出规范化后的第一个包（断言用）。
 *
 * @param packageOverride 覆盖到最小包上的字段
 * @returns 规范化后的包对象
 */
function normalizeSingle(packageOverride: Record<string, unknown>) {
    const manifest = normalizeManifest({ latest: "9.9.9", packages: [{ ...BASE_PACKAGE, ...packageOverride }] }, "0.0.0");
    assert.equal(manifest.packages.length, 1);
    return manifest.packages[0];
}

test("newVisualizers：带该字段的包原样保留，并清洗空白与重复项", () => {
    const pkg = normalizeSingle({
        // 首尾空格要 trim，重复项（含 trim 后才重复的 `BravaisStage `）只留第一次
        newVisualizers: ["  LatticeLyrics  ", "BravaisStage", "LatticeLyrics", "BravaisStage "],
        notes: "新增两个样式",
    });

    assert.deepEqual(pkg.newVisualizers, ["LatticeLyrics", "BravaisStage"]);
    // 其它字段不受影响（不是「把字段塞进去」就完事）
    assert.equal(pkg.version, "9.9.9");
    assert.equal(pkg.notes, "新增两个样式");
});

test("newVisualizers：空数组 / 全空串 / 字段缺失时该字段不出现", () => {
    const emptyArray = normalizeSingle({ newVisualizers: [] });
    assert.equal("newVisualizers" in emptyArray, false, "空数组不该凭空造出字段");

    const allBlank = normalizeSingle({ newVisualizers: ["", "   ", "\t\n"] });
    assert.equal("newVisualizers" in allBlank, false, "全是空串等价于没提供");

    const missing = normalizeSingle({});
    assert.equal("newVisualizers" in missing, false, "字段缺失时不该出现");
});

test("newVisualizers：非字符串元素被过滤，只留合法的字符串项", () => {
    const pkg = normalizeSingle({
        newVisualizers: [123, null, undefined, { name: "x" }, ["LatticeLyrics"], "Nebbia", true, "  Nebbia  ", ""],
    });

    assert.deepEqual(pkg.newVisualizers, ["Nebbia"]);
});

test("newVisualizers：非数组值一律忽略（字符串 / 对象都不当列表）", () => {
    assert.equal(normalizeVisualizerNames("LatticeLyrics"), null);
    assert.equal(normalizeVisualizerNames({ 0: "LatticeLyrics" }), null);
    assert.equal(normalizeVisualizerNames(undefined), null);
    assert.equal("newVisualizers" in normalizeSingle({ newVisualizers: "LatticeLyrics" }), false);
});

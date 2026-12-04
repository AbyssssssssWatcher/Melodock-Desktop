/**
 * @file 音源脚本版本比较单测（W6）
 * @description
 * 运行：`npx tsx --test src/shared/source-registry/main/__tests__/version-compare.test.ts`
 *
 * 覆盖 PRD「同名保留 version 高者」所需的全部判定：
 * 数字段按数值、`v` 前缀、段数补齐、预发布低于正式、build 元数据忽略、不可解析返回 null。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    compareScriptVersions,
    hasScriptVersion,
    parseScriptVersion,
} from "../version-compare";

test("1. 数字段按数值比较（不是字符串比较）：1.2.10 > 1.2.9", () => {
    assert.equal(compareScriptVersions("1.2.10", "1.2.9"), 1);
    assert.equal(compareScriptVersions("1.2.9", "1.2.10"), -1);
    assert.equal(compareScriptVersions("1.10.0", "1.9.0"), 1);
    console.log("  ✓ [1] 数字段按数值比较");
});

test("2. 剥离 v / V 前缀：v1.2.3 ≡ 1.2.3", () => {
    assert.equal(compareScriptVersions("v1.2.3", "1.2.3"), 0);
    assert.equal(compareScriptVersions("V2.0.0", "2.0.0"), 0);
    assert.equal(compareScriptVersions("v2.0.0", "1.9.9"), 1);
    console.log("  ✓ [2] v 前缀无关");
});

test("3. 段数不同按 0 补齐：1.2 ≡ 1.2.0 ≡ 1.2.0.0", () => {
    assert.equal(compareScriptVersions("1.2", "1.2.0"), 0);
    assert.equal(compareScriptVersions("1.2.0.0", "1.2"), 0);
    assert.equal(compareScriptVersions("1.2.1", "1.2"), 1);
    console.log("  ✓ [3] 缺省段补 0");
});

test("4. 预发布低于同数字正式版；预发布之间按 semver 规则", () => {
    assert.equal(compareScriptVersions("1.2.0-beta", "1.2.0"), -1);
    assert.equal(compareScriptVersions("1.2.0", "1.2.0-beta"), 1);
    assert.equal(compareScriptVersions("1.2.0-alpha", "1.2.0-beta"), -1);
    assert.equal(compareScriptVersions("1.2.0-alpha.1", "1.2.0-alpha.2"), -1);
    assert.equal(compareScriptVersions("1.2.0-alpha", "1.2.0-alpha.1"), -1);
    // 数字标识符优先级低于字母标识符
    assert.equal(compareScriptVersions("1.2.0-1", "1.2.0-alpha"), -1);
    console.log("  ✓ [4] 预发布排序正确");
});

test("5. 空 / null / 不可解析 → null（调用方保守保留旧版）", () => {
    assert.equal(compareScriptVersions("", "1.0.0"), null);
    assert.equal(compareScriptVersions("1.0.0", "   "), null);
    assert.equal(compareScriptVersions(undefined, "1.0.0"), null);
    assert.equal(compareScriptVersions(null, null), null);
    assert.equal(compareScriptVersions("latest", "1.0.0"), null);
    assert.equal(compareScriptVersions("1.x", "1.0.0"), null);
    assert.equal(compareScriptVersions("v", "1.0.0"), null);
    assert.equal(parseScriptVersion(""), null);
    assert.equal(parseScriptVersion(undefined), null);
    assert.equal(parseScriptVersion("1.2.3")?.segments.length, 3, "合法版本必须能解析");
    console.log("  ✓ [5] 不可解析一律 null");
});

test("6. 常规升降序：2.0.0 > 1.9.9，1.0.0 < 2.0.0", () => {
    assert.equal(compareScriptVersions("2.0.0", "1.9.9"), 1);
    assert.equal(compareScriptVersions("1.0.0", "2.0.0"), -1);
    assert.equal(compareScriptVersions("3.2.15", "3.2.15"), 0);
    console.log("  ✓ [6] 常规升降序正确");
});

test("7. build 元数据不参与比较：1.0.0+build.1 ≡ 1.0.0+build.2", () => {
    assert.equal(compareScriptVersions("1.0.0+build.1", "1.0.0+build.2"), 0);
    assert.equal(compareScriptVersions("1.0.0+2024", "1.0.0"), 0);
    assert.equal(compareScriptVersions("1.0.1+2024", "1.0.0"), 1);
    console.log("  ✓ [7] build 元数据忽略");
});

test("8. hasScriptVersion 只做非空判断；parseScriptVersion 保留预发布信息", () => {
    assert.equal(hasScriptVersion("1.0"), true);
    assert.equal(hasScriptVersion("  v1.0  "), true);
    assert.equal(hasScriptVersion("   "), false);
    assert.equal(hasScriptVersion(undefined), false);

    const parsed = parseScriptVersion("v1.2.0-beta.1+sha.abc");
    assert.ok(parsed);
    assert.deepEqual(parsed?.segments, [1, 2, 0]);
    assert.deepEqual(parsed?.prerelease, ["beta", "1"]);
    console.log("  ✓ [8] hasScriptVersion / parseScriptVersion 语义正确");
});
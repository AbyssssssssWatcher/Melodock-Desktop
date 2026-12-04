/**
 * @file lx-runtime/main/__tests__/quality-map.test.ts
 * @description
 * 档位映射与降档序列的断言。
 *
 * 重点锁两件事：
 * 1. `super` 的锚点必须是 `master`（产品规则：默认请求最高档）；
 * 2. 降档序列必须以首选档开头、以 128k 收尾，且只包含源声明过的档位。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { buildQualityLadder, resolveNativeQualities } from "../quality-map";

test("[Q1] super 首选母带：声明了 master 就必须请求 master", () => {
    const result = resolveNativeQualities("super", ["128k", "320k", "flac", "flac24bit", "hires", "master"], "lower");
    assert.deepEqual(result, ["master"]);
});

test("[Q2] super 优先序列：没有 master 时先找 jymaster，再退 hires", () => {
    assert.deepEqual(
        resolveNativeQualities("super", ["128k", "flac", "flac24bit", "hires", "jymaster"], "lower"),
        ["jymaster"],
    );
    assert.deepEqual(
        resolveNativeQualities("super", ["128k", "flac", "flac24bit", "hires"], "lower"),
        ["hires"],
    );
});

test("[Q3] super 没有任何高档位时向下退到最近的低档", () => {
    assert.deepEqual(resolveNativeQualities("super", ["128k", "320k"], "lower"), ["320k"]);
});

test("[Q4] high 锚点是 flac；缺 flac 时退到 320k", () => {
    assert.deepEqual(resolveNativeQualities("high", ["128k", "320k", "flac"], "lower"), ["flac"]);
    assert.deepEqual(resolveNativeQualities("high", ["128k", "320k"], "lower"), ["320k"]);
});

test("[Q5] 源未声明档位时按 128k 兜底（不猜高档位）", () => {
    assert.deepEqual(resolveNativeQualities("super", [], "lower"), ["128k"]);
    assert.deepEqual(resolveNativeQualities("super", undefined, "lower"), ["128k"]);
});

test("[Q6] 降档序列：以首选开头、只在声明范围内、128k 收尾", () => {
    const ladder = buildQualityLadder("super", ["128k", "320k", "flac", "hires", "master"], "lower");
    assert.equal(ladder[0], "master", "首选必须是母带");
    assert.equal(ladder[ladder.length - 1], "128k", "128k 永远最后兜底");
    for (const item of ladder) {
        assert.ok(
            ["128k", "320k", "flac", "hires", "master"].includes(item),
            `序列里出现了源没声明的档位：${item}`,
        );
    }
    assert.ok(ladder.indexOf("hires") < ladder.indexOf("flac"), "采样率高的要排在低的之前");
});

test("[Q7] 策略为 skip 且锚点不可用时返回 null（不发起请求）", () => {
    assert.equal(resolveNativeQualities("super", ["128k"], "skip"), null);
});

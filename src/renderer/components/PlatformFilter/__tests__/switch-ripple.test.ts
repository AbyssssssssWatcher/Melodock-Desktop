/**
 * @file renderer/components/PlatformFilter/__tests__/switch-ripple.test.ts
 * @description 平台切换动画的**时序口径**单测（纯函数，无 DOM）。
 *
 * 锁住三件事（都是真机上看不出来、改坏了也不报错的规则）：
 * 1. 秒回的请求不会让动画一闪而过 —— 未满 `MIN_LOADING_MS` 一律不收尾；
 * 2. 有 loading 探针时由探针决定结束点，但永远不早于下限；
 * 3. 探针永远为 `true` 时到 `MAX_LOADING_MS` 必须强制收尾（否则圆环无限转）。
 *
 * 运行：`npx tsx --test src/renderer/components/PlatformFilter/__tests__/switch-ripple.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    FALLBACK_LOADING_MS,
    MAX_LOADING_MS,
    MIN_LOADING_MS,
    shouldFinishLoading,
} from "../useSwitchRipple";

test("下限：未满 MIN_LOADING_MS 时，即使探针说已加载完也不收尾", () => {
    assert.equal(shouldFinishLoading(0, false), false);
    assert.equal(shouldFinishLoading(MIN_LOADING_MS - 1, false), false);
    assert.equal(shouldFinishLoading(MIN_LOADING_MS, false), true, "正好到下限就放行");
});

test("探针说了算：超过下限后仍加载中就不收尾，加载完立刻收尾", () => {
    assert.equal(shouldFinishLoading(MIN_LOADING_MS + 1, true), false);
    assert.equal(shouldFinishLoading(FALLBACK_LOADING_MS, false), true);
});

test("上限：探针永远为 true 也必须在 MAX_LOADING_MS 强制收尾", () => {
    assert.equal(shouldFinishLoading(MAX_LOADING_MS - 1, true), false);
    assert.equal(shouldFinishLoading(MAX_LOADING_MS, true), true);
});

test("常量关系：下限 < 兜底 < 上限（改名 / 调值时别把顺序弄反）", () => {
    assert.ok(MIN_LOADING_MS < FALLBACK_LOADING_MS);
    assert.ok(FALLBACK_LOADING_MS < MAX_LOADING_MS);
});
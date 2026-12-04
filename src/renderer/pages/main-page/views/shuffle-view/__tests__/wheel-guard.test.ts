/**
 * @file renderer/pages/main-page/views/shuffle-view/__tests__/wheel-guard.test.ts
 * @description
 * 刷歌页「这一记滚轮要不要让路」的纯逻辑判定（无 DOM）。
 *
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/shuffle-view/__tests__/wheel-guard.test.ts`
 *
 * 背景（真机报障）：打开「平台模式 / 场景」菜单后，鼠标滚轮**没有滚动菜单、
 * 反而切成下一首**。根因是整页根节点挂着 `onWheel`，菜单里的滚轮一路上冒到根节点。
 * 这里把「何时必须让路」钉成可断言的判据。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { shouldIgnoreShuffleWheel, SHUFFLE_WHEEL_OVERLAY_SELECTOR } from "../wheel-switch";

test("正常页面 + 没弹层 + 开关打开 → 允许切歌", () => {
    assert.equal(
        shouldIgnoreShuffleWheel({ page: 1, wheelEnabled: true }),
        false,
    );
});

test("菜单打开时滚轮整段忽略（真机报障的核心用例）", () => {
    assert.equal(
        shouldIgnoreShuffleWheel({ page: 1, wheelEnabled: true, overlayOpen: true }),
        true,
        "菜单打开时滚轮必须归菜单，不能切歌",
    );
});

test("事件目标命中弹层 DOM 时忽略 —— 不依赖 React 状态是否已更新", () => {
    assert.equal(
        shouldIgnoreShuffleWheel({ page: 1, wheelEnabled: true, overlayHit: true }),
        true,
        "DOM 判据要先于状态判据生效（菜单刚点开那一帧）",
    );
    // 状态为 false（还没重渲染）但 DOM 已经命中，仍然必须让路
    assert.equal(
        shouldIgnoreShuffleWheel({ page: 1, wheelEnabled: true, overlayOpen: false, overlayHit: true }),
        true,
    );
});

test("页面二（全屏歌词）整块让给歌词滚动", () => {
    assert.equal(shouldIgnoreShuffleWheel({ page: 2, wheelEnabled: true }), true);
});

test("菜单里的「滚轮切歌」开关关闭时不响应任何滚轮", () => {
    assert.equal(shouldIgnoreShuffleWheel({ page: 1, wheelEnabled: false }), true);
});

test("弹层选择器覆盖四类浮层（模式菜单 / 更多 / 评论 / 队列）", () => {
    for (const selector of [
        ".shuffle-view--menu",
        ".shuffle-view--menu-mask",
        ".shuffle-more",
        ".shuffle-more--mask",
        ".shuffle-comment-sheet",
        ".shuffle-comment-sheet--mask",
        ".shuffle-queue-sheet",
        ".shuffle-queue-sheet--mask",
    ]) {
        assert.ok(
            SHUFFLE_WHEEL_OVERLAY_SELECTOR.includes(selector),
            `选择器必须包含 ${selector}（否则滚轮会穿透到根节点切歌）`,
        );
    }
});
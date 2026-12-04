/**
 * @file components/PlatformFilter/__tests__/logo-scale.test.ts
 * @description Dock 放大「图标基准百分比」纯函数的回归用例。
 *
 * 关键回归：**MeloDock 用完整 App 图标（--logo-base:100）时，指针扫过不得把图标压小**。
 * 这正是真机反馈的「一开始所有平台图标大小一致，鼠标扫过去后 MD 图标变小了」。
 *
 * 运行：`npx tsx --test src/renderer/components/PlatformFilter/__tests__/logo-scale.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
    DEFAULT_LOGO_BASE_PERCENT,
    MAX_LOGO_PERCENT,
    resolveLogoBasePercent,
    resolveLogoWidthPercent,
} from "../logo-scale";

/** 读仓库内源码（`run-tests.mjs` 以 `mf-desktop` 为 cwd 启动） */
function readSource(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf-8");
}

/* ------------------------------------------------------------------ */
/* 1. 基准百分比归一化                                                  */
/* ------------------------------------------------------------------ */

test("[logo-scale] 缺省 / 非法基准回落 68", () => {
    for (const raw of [undefined, null, Number.NaN, 0, -10, Number.POSITIVE_INFINITY]) {
        assert.equal(resolveLogoBasePercent(raw as number | undefined | null), DEFAULT_LOGO_BASE_PERCENT);
    }
});

test("[logo-scale] 合法基准夹在 1~100", () => {
    assert.equal(resolveLogoBasePercent(68), 68);
    assert.equal(resolveLogoBasePercent(100), 100);
    assert.equal(resolveLogoBasePercent(150), 100);
    assert.equal(resolveLogoBasePercent(0.5), 1);
});

/* ------------------------------------------------------------------ */
/* 2. 普通平台：从 68% 往上长，不超过 78%                              */
/* ------------------------------------------------------------------ */

test("[logo-scale] 普通平台静止时保持 68%（不会被压小）", () => {
    assert.equal(resolveLogoWidthPercent(68, 0), 68);
});

test("[logo-scale] 普通平台生长量 > 0 时变大，且封顶 MAX_LOGO_PERCENT", () => {
    const grown = resolveLogoWidthPercent(68, 23);
    assert.ok(grown > 68, `生长后应 > 68，实际 ${grown}`);
    assert.ok(grown <= MAX_LOGO_PERCENT, `不得越过 ${MAX_LOGO_PERCENT}，实际 ${grown}`);
    /* 极端生长量也只能到上限 */
    assert.equal(resolveLogoWidthPercent(68, 9999), MAX_LOGO_PERCENT);
});

test("[logo-scale] 生长量 <= 0 时永不小于基准（负生长不缩图标）", () => {
    assert.equal(resolveLogoWidthPercent(68, -20), 68);
    assert.equal(resolveLogoWidthPercent(68, 0), 68);
});

/* ------------------------------------------------------------------ */
/* 3. 全铺图标（MD 完整 App 图标）：恒 100%，hover 不缩小              */
/* ------------------------------------------------------------------ */

test("[logo-scale] MD 全铺图标任何生长量都恒为 100%（hover 缩小回归）", () => {
    for (const grow of [-30, 0, 1, 5, 23, 9999]) {
        assert.equal(
            resolveLogoWidthPercent(100, grow),
            100,
            `--logo-base:100 时 grow=${grow} 仍应为 100%，不得被压小`,
        );
    }
});

test("[logo-scale] 未传基准时按普通平台 68% 处理（不会误当全铺）", () => {
    assert.equal(resolveLogoWidthPercent(undefined, 0), DEFAULT_LOGO_BASE_PERCENT);
});

/* ------------------------------------------------------------------ */
/* 4. 源码级护栏：MD 必须用原版品牌 logo，禁止再用自绘的 logo-mark     */
/* ------------------------------------------------------------------ */

test("[logo-scale] 选择器与 PlatformIcon 都用原版 logo.png，不再引用 logo-mark", () => {
    const selector = readSource(
        "src/renderer/pages/main-page/views/home-view/components/PlatformSelector/index.tsx",
    );
    const platformIcon = readSource("src/renderer/components/PlatformIcon/index.tsx");

    assert.ok(
        selector.includes("@/assets/imgs/logo.png"),
        "PlatformSelector 必须使用原版品牌 logo（@/assets/imgs/logo.png）",
    );
    assert.ok(
        platformIcon.includes("@/assets/imgs/logo.png"),
        "PlatformIcon 的 md 分支必须使用原版品牌 logo（@/assets/imgs/logo.png）",
    );
    assert.ok(!selector.includes("logo-mark"), "PlatformSelector 不得再引用自绘的 logo-mark.png");
    assert.ok(!platformIcon.includes("logo-mark"), "PlatformIcon 不得再引用自绘的 logo-mark.png");
});

test("[logo-scale] 选择器为 MD 声明全铺基准 100（hover 不会被压小）", () => {
    const scss = readSource(
        "src/renderer/pages/main-page/views/home-view/components/PlatformSelector/index.scss",
    );
    const block = scss.match(/\.home-platform-selector__md-logo\s*\{([\s\S]*?)\}/);
    assert.ok(block, "应存在 .home-platform-selector__md-logo 规则");
    assert.match(block?.[1] ?? "", /--logo-base:\s*100/, "MD 图标应声明 --logo-base: 100");
});

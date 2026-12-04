/**
 * @file components/PlatformFilter/logo-scale.ts
 * @description Dock 放大时「图标本体占方块百分比」的纯计算（无 DOM / 无 React，可直接单测）。
 *
 * ## 为什么需要它（hover 缩小的根因）
 *
 * `useDockMagnify` 每帧把 `.platform-filter--logo` 的 `width / height` 写成**百分比**：
 * 早期实现固定写 `68 + grow * 0.18`（`grow` 是方块相对 46px 基线的生长量）。
 * 绝大多数平台的字形本来就在 68% 起步，所以没问题；
 * 但 **MeloDock 用的是完整 App 图标（`logo.png`，自带紫粉渐变底），它必须铺满 100%** ——
 * 指针第一次扫过时，内联样式把它从 CSS 的 100% 改写成 ~68%，于是「其它平台变大、MD 反而变小」。
 *
 * 修法：不再写死 68%，而是先读每个图标自己的**基准百分比**（CSS 变量 `--logo-base`，
 * 缺省 68），再从基准往上长；基准 ≥ 100 的（MD 全铺）恒为 100 —— 它随方块一起长，
 * 永远不会被内联样式压小。
 */

/** 普通平台图标的基准内缩百分比（与 `PlatformFilter/index.scss` 的 68% 一致） */
export const DEFAULT_LOGO_BASE_PERCENT = 68;

/** 有内缩的图标放大时的上限（贴到圆角就不像 app icon 了） */
export const MAX_LOGO_PERCENT = 78;

/** 每放大 1px，字形再多长 0.18%（沿用改造前的手感） */
const LOGO_GROW_RATIO = 0.18;

/**
 * 归一化「基准百分比」。
 *
 * @param raw 从 CSS `--logo-base` 读到的原始值（可能是 NaN / undefined）
 * @returns 合法基准（1~100）；读不到时回落 {@link DEFAULT_LOGO_BASE_PERCENT}
 */
export function resolveLogoBasePercent(raw: number | undefined | null): number {
    if (raw == null || !Number.isFinite(raw) || raw <= 0) {
        return DEFAULT_LOGO_BASE_PERCENT;
    }
    return Math.min(100, Math.max(1, raw));
}

/**
 * 计算某一帧图标本体的宽度百分比。
 *
 * 三条硬规则（回归「hover 后 MD 变小」的那条用例就靠它们）：
 * 1. **永远不小于基准** —— 不能因为生长量为负 / 为 0 把图标压小；
 * 2. 基准 ≥ 100（MD 全铺）时恒为 100，随外层方块一起放大；
 * 3. 普通图标最多长到 {@link MAX_LOGO_PERCENT}。
 *
 * @param basePercent 图标基准百分比（来自 `--logo-base`）
 * @param growPx 当前方块相对基线的生长量（px，可能为 0 或负）
 * @returns 要写入 `width / height` 的百分比
 */
export function resolveLogoWidthPercent(
    basePercent: number | undefined | null,
    growPx: number,
): number {
    const base = resolveLogoBasePercent(basePercent);

    /* 全铺图标（MD 完整 App 图标）：恒 100%，绝不内缩 —— 这是 hover 缩小 bug 的直接修法 */
    if (base >= 100) {
        return 100;
    }

    const target = base + Math.max(0, growPx) * LOGO_GROW_RATIO;
    return Math.min(MAX_LOGO_PERCENT, Math.max(base, target));
}

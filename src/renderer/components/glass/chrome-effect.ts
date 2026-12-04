/**
 * @file renderer/components/glass/chrome-effect.ts
 * @description 顶栏 / 播放条「效果」选择的纯逻辑（无 React、无 DOM，便于单测）。
 *
 * ## 为什么要有这个模块
 * 用户要在皮肤面板里二选一：「原模糊」还是「玻璃折射」。这个选择必须落成
 * **两样东西**：
 *
 * 1. `html[data-chrome-effect="blur" | "glass"]` —— SCSS 用它切换两套规则
 *    （见 `components/Header/index.scss` 与 `components/MusicBar/index.scss`）；
 * 2. 一组 CSS 变量 —— 玻璃的模糊 / 饱和 / 纸色。
 *
 * 值来自配置文件，而配置文件是**手可编辑的 JSON**，也可能是老版本留下的
 * （没有这些 key → `undefined`）。所以这里统一做一次「取值 → 校验 → 夹取」，
 * 把脏值挡在 CSS 之前：`NaN` / 越界 / 拼错的大小写都不能进样式表，
 * 否则要么整条声明失效（界面突然没有玻璃），要么被 CSS 当成非法值丢掉。
 *
 * 折射强度不是 CSS 变量：它喂的是 SVG 的 `scale` 属性
 * （`LiquidGlassDefs.tsx`），所以只夹取、不产出变量。
 */

/** 顶栏 / 播放条效果 */
export type ChromeEffect = "blur" | "glass";

/**
 * 默认值。
 *
 * - `blur = 8`：整条均匀糊掉，与引入可调参数前那一档一致；
 * - `saturate = 1.4` / `refraction = 14` / `paper = 28`：叠上纸色后是「看得出是
 *   玻璃但有厚度、封面不会被拧坏」的档位，也是本机真机上调出来的值。
 */
export const GLASS_DEFAULTS = {
    blur: 8,
    saturate: 1.4,
    refraction: 14,
    paper: 28,
} as const;

/** 各参数的合法区间（滑杆范围与这里必须一致，否则 UI 能拖到样式表不收的值） */
export const GLASS_LIMITS = {
    blur: { min: 0, max: 20 },
    saturate: { min: 1, max: 2 },
    /** 折射强度：`feDisplacementMap` 的 `scale`（最大位移约为它的一半） */
    refraction: { min: 0, max: 24 },
    paper: { min: 0, max: 100 },
} as const;

/**
 * 播放条纸色在顶栏基础上更实的一档（28 → 76）。
 *
 * 皮肤面板只给**一条**「纸色不透明度」滑杆，但两条外壳对"实"的要求不同：
 * 顶栏上只有图标和搜索框，可以透一点；播放条上摞着播放键、进度条和两张封面，
 * 纸色不够就压不住背后的滚动内容。所以播放条固定加这一档，
 * 默认 28 时正好等于原来的 76，用户拉滑杆时两条一起变。
 */
export const GLASS_PAPER_BAR_OFFSET = 48;

/** 浮起态（`.is-stuck`）在顶栏纸色上加的一档（28 → 46，与原调好的档位一致） */
export const GLASS_PAPER_STUCK_OFFSET = 18;

/** 解析「效果」取值：只认 `glass`，其它一律回落到 `blur`（默认值） */
export function resolveChromeEffect(value: unknown): ChromeEffect {
    return value === "glass" ? "glass" : "blur";
}

/**
 * 把任意来源的数字夹到 [min, max]，非法值（NaN / Infinity / 非数字）取默认值。
 *
 * @param value 原始值（可能来自配置 / 滑杆 / 手改的 JSON）
 * @param min 下限
 * @param max 上限
 * @param fallback 非法时使用的默认值
 */
export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const num = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(num)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, num));
}

/** 玻璃参数（已夹取，可直接用） */
export interface IGlassParams {
    blur: number;
    saturate: number;
    /** `feDisplacementMap` 的 `scale` */
    refraction: number;
    paper: number;
}

/**
 * 从配置里读出玻璃参数并夹取。
 *
 * @param source 形如 `{ blur, saturate, refraction, paper }` 的原始值（每一项都可能缺）
 */
export function normalizeGlassParams(source: {
    blur?: unknown;
    saturate?: unknown;
    refraction?: unknown;
    paper?: unknown;
}): IGlassParams {
    return {
        blur: clampNumber(source.blur, GLASS_LIMITS.blur.min, GLASS_LIMITS.blur.max, GLASS_DEFAULTS.blur),
        saturate: clampNumber(
            source.saturate,
            GLASS_LIMITS.saturate.min,
            GLASS_LIMITS.saturate.max,
            GLASS_DEFAULTS.saturate,
        ),
        refraction: clampNumber(
            source.refraction,
            GLASS_LIMITS.refraction.min,
            GLASS_LIMITS.refraction.max,
            GLASS_DEFAULTS.refraction,
        ),
        paper: clampNumber(source.paper, GLASS_LIMITS.paper.min, GLASS_LIMITS.paper.max, GLASS_DEFAULTS.paper),
    };
}

/** 一条纸色权重 → `color-mix` 要的百分比字符串（夹到 0-100，避免 `112%` 这种非法值） */
function paperPercent(value: number): string {
    return `${clampNumber(value, 0, 100, GLASS_DEFAULTS.paper)}%`;
}

/**
 * 参数 → CSS 变量表。
 *
 * 交给 `theme/index.ts` 的 `applyChrome` 写进 `documentElement`，SCSS 侧只引用变量
 * （`var(--md-glass-paper-header, 28%)` 之类），所以「拖滑杆 → 立刻改观感」不需要重载样式表。
 *
 * 纸色拆成三条是因为三条外壳要的值不同：顶栏静止 / 顶栏浮起 / 播放条。
 * 拆完仍然是**一条**滑杆驱动（见 {@link GLASS_PAPER_BAR_OFFSET}）。
 */
export function buildGlassCssVars(params: IGlassParams): Record<string, string> {
    return {
        "--md-glass-blur": `${params.blur}px`,
        "--md-glass-saturate": String(params.saturate),
        "--md-glass-paper-header": paperPercent(params.paper),
        "--md-glass-paper-header-stuck": paperPercent(params.paper + GLASS_PAPER_STUCK_OFFSET),
        "--md-glass-paper-bar": paperPercent(params.paper + GLASS_PAPER_BAR_OFFSET),
    };
}


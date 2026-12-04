/**
 * 主题系统
 *
 * 职责：
 * 1. 读配置里的 `theme.*`，算出**实际生效**的模式（`system` 要解析成 light/dark）
 * 2. 把配色与背景（含不透明度、模糊）写成 CSS 变量注入 `:root`
 * 3. 跟随系统时监听 `prefers-color-scheme` 变化
 *
 * 设计说明：
 * - 配色只在一处定义（`LIGHT_TOKENS` / `DARK_TOKENS`），页面全部引用 CSS 变量，
 *   以后调色只改这里，不会出现「某个页面颜色对不上」。
 * - 背景图分「侧栏」和「内容区」两块，不透明度和模糊半径各自独立，
 *   都是把背景图铺在伪元素上、再盖一层半透明底色实现的。
 */

import AppConfig from "@shared/app-config/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import {
    buildGlassCssVars,
    normalizeGlassParams,
    resolveChromeEffect,
    type ChromeEffect,
    type IGlassParams,
} from "@renderer/components/glass/chrome-effect";
import { useEffect, useState } from "react";

/** 主题模式（用户可选） */
export type ThemeMode = "light" | "dark" | "system";

/** 实际生效的模式 */
export type ResolvedTheme = "light" | "dark";

/**
 * 一套完整配色。
 *
 * 每个 token 对应一个 CSS 变量，命名见 `TOKEN_VAR_MAP`。
 */
interface IThemeTokens {
    /** 品牌主色：按钮、选中态、强调 */
    primary: string;
    /** 主色的浅底（标签、胶囊背景） */
    primarySoft: string;
    /** 页面底色 */
    background: string;
    /** 主文本 */
    text: string;
    /** 次级文本 */
    textSecondary: string;
    /** 三级文本 */
    textTertiary: string;
    /** 侧栏底色 */
    sidebarBg: string;
    /** 内容区底色 */
    contentBg: string;
    /** 卡片悬停 / 选中浅底 */
    cardHover: string;
    /** 分割线 */
    divider: string;
    /** 占位块（封面加载中） */
    placeholder: string;
    /** 浮层（弹窗、播放队列）底色 */
    surface: string;
    /** 浮层阴影 */
    shadow: string;
}

/** 浅色：白底 + 天蓝 */
const LIGHT_TOKENS: IThemeTokens = {
    primary: "#2f9bff",
    primarySoft: "rgba(47, 155, 255, 0.12)",
    background: "#ffffff",
    text: "#1a1a1a",
    textSecondary: "#808080",
    textTertiary: "#b3b3b3",
    sidebarBg: "#f7f7f7",
    contentBg: "#ffffff",
    cardHover: "#f2f3f5",
    divider: "rgba(0, 0, 0, 0.06)",
    placeholder: "#f2f3f5",
    surface: "#ffffff",
    shadow: "rgba(0, 0, 0, 0.12)",
};

/** 深色：黑底 + 灰阶卡片（不是纯黑，卡片要比底亮一档才有层次） */
const DARK_TOKENS: IThemeTokens = {
    primary: "#ff4d4f",
    primarySoft: "rgba(255, 77, 79, 0.16)",
    background: "#0f0f10",
    text: "#f2f2f2",
    textSecondary: "#a0a0a6",
    textTertiary: "#6f6f76",
    sidebarBg: "#151517",
    contentBg: "#1c1c1f",
    cardHover: "#26262a",
    divider: "rgba(255, 255, 255, 0.08)",
    placeholder: "#26262a",
    surface: "#1f1f22",
    shadow: "rgba(0, 0, 0, 0.55)",
};

/**
 * 深色主题的品牌底纹（与浅色同一构图的**暗色调**）。
 *
 * 浅色的三团色斑是「左蓝 · 右上粉红 · 底部浅蓝」（见 `app.scss` 里
 * `--skinBgGradient` 的 fallback）。深色底 `#0f0f10` 上直接套浅色会整块发白，
 * 所以换成同位置、同形状、低饱和低亮度的暗蓝 / 暗红，只留一层若隐若现的品牌光晕。
 *
 * 用户选了纯色主题（`theme.bgColor` 非空）时仍然把渐变撤成 `none` —— 那是
 * 「单色皮肤」的语义，不该被品牌底纹污染。
 */
const DARK_SKIN_GRADIENT = [
    "radial-gradient(900px 620px at 10% 6%, rgba(46, 74, 138, 0.55) 0%, rgba(46, 74, 138, 0) 62%)",
    "radial-gradient(760px 560px at 92% 10%, rgba(138, 46, 66, 0.5) 0%, rgba(138, 46, 66, 0) 58%)",
    "radial-gradient(980px 720px at 62% 98%, rgba(34, 62, 118, 0.45) 0%, rgba(34, 62, 118, 0) 60%)",
].join(", ");

/** 主题色亮度低于这个值就按"暗色主题"处理 */
const DARK_LUMINANCE_THRESHOLD = 0.42;

/** #RRGGBB → {r,g,b}（支持 #RGB） */
function parseHex(hex: string): { r: number; g: number; b: number } | null {
    const raw = hex.trim().replace(/^#/, "");
    const full =
        raw.length === 3
            ? raw
                .split("")
                .map((c) => c + c)
                .join("")
            : raw;
    if (!/^[0-9a-fA-F]{6}$/.test(full)) {
        return null;
    }
    return {
        r: parseInt(full.slice(0, 2), 16),
        g: parseInt(full.slice(2, 4), 16),
        b: parseInt(full.slice(4, 6), 16),
    };
}

function toHex(r: number, g: number, b: number): string {
    const part = (v: number) =>
        Math.round(Math.max(0, Math.min(255, v)))
            .toString(16)
            .padStart(2, "0");
    return `#${part(r)}${part(g)}${part(b)}`;
}

/**
 * 主题色的相对亮度（0-1，按人眼感知加权）。
 *
 * 用来判断「这个颜色算浅色还是深色主题」——直接平均 RGB 会把
 * 纯蓝 (#0000ff, 平均 85) 判成深色，实际它看起来是亮的。
 */
export function luminanceOf(hex: string): number {
    const rgb = parseHex(hex);
    if (!rgb) {
        return 1;
    }
    const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

/** 把颜色按比例混向另一个颜色（ratio = 0 原色，1 目标色） */
function mixHex(from: string, to: string, ratio: number): string {
    const a = parseHex(from);
    const b = parseHex(to);
    if (!a || !b) {
        return from;
    }
    return toHex(
        a.r + (b.r - a.r) * ratio,
        a.g + (b.g - a.g) * ratio,
        a.b + (b.b - a.b) * ratio,
    );
}

/** #RRGGBB + alpha → rgba() */
function withAlpha(hex: string, alpha: number): string {
    const rgb = parseHex(hex);
    if (!rgb) {
        return hex;
    }
    return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha})`;
}

/**
 * 由主题色派生强调色（按钮、选中态、复选框）。
 *
 * 用户选的是**背景色调**，都很浅（#F8C8C8 之类），直接拿来当按钮色
 * 白字会看不清。所以浅色主题往下压一档、深色主题往上提一档，
 * 色相保持不变 —— 观感上仍然是"我选的那个颜色"。
 */
export function accentOf(themeColor: string, isDark: boolean): string {
    return isDark
        ? mixHex(themeColor, "#ffffff", 0.55)
        : mixHex(themeColor, "#000000", 0.45);
}

/** token → CSS 变量名 */
const TOKEN_VAR_MAP: Record<keyof IThemeTokens, string> = {
    primary: "--primaryColor",
    primarySoft: "--brandSoft",
    background: "--backgroundColor",
    text: "--textColor",
    textSecondary: "--textSecondary",
    textTertiary: "--textTertiary",
    sidebarBg: "--sidebarBg",
    contentBg: "--contentBg",
    cardHover: "--cardHover",
    divider: "--dividerColor",
    placeholder: "--placeholderColor",
    surface: "--surfaceBg",
    shadow: "--shadowColor",
};

/** 跟随系统用的媒体查询 */
const DARK_MEDIA = "(prefers-color-scheme: dark)";

/**
 * 把用户选的主题模式解析成实际模式。
 *
 * @param mode 用户选择
 * @returns 实际生效的 light / dark
 */
export function resolveTheme(mode: ThemeMode): ResolvedTheme {
    if (mode === "system") {
        return window.matchMedia?.(DARK_MEDIA).matches ? "dark" : "light";
    }
    return mode;
}

/**
 * 把一套 token 写进 `document.documentElement` 的 CSS 变量。
 *
 * @param theme 实际模式（浅色 / 深色）
 * @param themeColor 用户选的主题色（空串 = 默认主题）
 */
function applyTokens(theme: ResolvedTheme, themeColor = ""): void {
    const base = theme === "dark" ? DARK_TOKENS : LIGHT_TOKENS;
    const root = document.documentElement;

    /**
     * 主题色驱动强调色：按钮、播放条、左侧选中项、推荐卡片的播放键、
     * 复选框……全部走 `--primaryColor`，只要这里换掉，所有地方一起变。
     * 默认主题（没选色）时保持原来的品牌蓝。
     */
    const tokens: IThemeTokens = { ...base };
    if (themeColor) {
        const accent = accentOf(themeColor, theme === "dark");
        tokens.primary = accent;
        tokens.primarySoft = withAlpha(accent, theme === "dark" ? 0.22 : 0.12);

        /**
         * 内容区与侧栏底色也带一点主题色（只混 12%-18%），
         * 不然选完颜色只有左边的按钮变了、右侧还是一片白，
         * "整体是一个主题"的感觉出不来。
         */
        tokens.contentBg =
            theme === "dark" ? mixHex(themeColor, "#1c1c1f", 0.86) : mixHex(themeColor, "#ffffff", 0.88);
        tokens.sidebarBg =
            theme === "dark" ? mixHex(themeColor, "#151517", 0.8) : mixHex(themeColor, "#ffffff", 0.82);
    }

    for (const [key, cssVar] of Object.entries(TOKEN_VAR_MAP)) {
        root.style.setProperty(cssVar, tokens[key as keyof IThemeTokens]);
    }

    // 首页「换一批」等零散地方还在用 --brandColor，一并跟着主题走
    root.style.setProperty("--brandColor", tokens.primary);
    root.style.setProperty("--brandSoft", tokens.primarySoft);

    // 深色模式下让原生控件（滚动条、输入框、下拉）也跟着变深
    root.style.colorScheme = theme;
    root.dataset.theme = theme;
}

/**
 * 注入背景图与透明度/模糊。
 *
 * 背景图铺在 `--bgImage` 上，各区域用 `background-image` + 半透明底色盖住，
 * `backdrop-filter` 负责模糊。数值由调用方从配置读。
 *
 * @param image 背景图 URL（空串 = 清除）
 * @param sidebarOpacity 侧栏不透明度 0-100
 * @param sidebarBlur 侧栏模糊 px
 * @param contentOpacity 内容区不透明度 0-100
 * @param contentBlur 内容区模糊 px
 */
/**
 * 把配置里的背景图地址转成 CSS 能用的 URL。
 *
 * 配置里存的是 `file:///D:/a/b.png`（选图时写进去的），但页面加载 `file://`
 * 资源会被 Chromium 拦掉，改走主进程注册的 `melodock-file://` 协议。
 */
function toAssetUrl(image: string): string {
    const filePrefix = "file:///";
    if (!image.startsWith(filePrefix)) {
        return image;
    }
    const absolutePath = decodeURIComponent(image.slice(filePrefix.length));
    return `melodock-file://local/?p=${encodeURIComponent(absolutePath)}`;
}

function applyBackground(
    image: string,
    sidebarOpacity: number,
    sidebarBlur: number,
    contentOpacity: number,
    contentBlur: number,
    themeColor = "",
    bgImageBlur = 0,
    theme: ResolvedTheme = "light",
    sidebarAlpha = 34,
): void {
    const root = document.documentElement;

    if (image) {
        /**
         * `file:///` 在页面里会被跨域策略直接拦掉（不报错、就是不出图），
         * 所以统一转成自定义的 `melodock-file://` 协议再交给 CSS。
         *
         * 注意：背景图只替换"底色"这一层，主题色仍作用在按钮/选中态上，
         * 两者互不干扰。
         */
        root.style.setProperty("--bgImage", `url("${toAssetUrl(image)}")`);
        root.dataset.hasBg = "1";
    } else {
        root.style.removeProperty("--bgImage");
        delete root.dataset.hasBg;
    }

    /**
     * 背景填充色。
     *
     * - 选了主题色：用主题色铺底，撤掉默认的色斑渐变
     * - 默认主题（没选色）：浅色 → 保留默认色斑渐变；深色 → 撤掉渐变，用深色底
     */
    if (themeColor) {
        root.style.setProperty("--skinBgColor", themeColor);
        root.style.setProperty("--skinBgGradient", "none");
    } else if (theme === "dark") {
        root.style.setProperty("--skinBgColor", DARK_TOKENS.background);
        // 黑红主题也铺品牌渐变（暗色调版），不再是一块纯黑
        root.style.setProperty("--skinBgGradient", DARK_SKIN_GRADIENT);
    } else {
        root.style.removeProperty("--skinBgColor");
        root.style.removeProperty("--skinBgGradient");
    }

    root.style.setProperty("--skinBgImageBlur", `${bgImageBlur}px`);
    // 侧栏透明度：新配置优先，没设置过就沿用旧字段（保持老用户外观不变）
    root.style.setProperty("--sidebarAlpha", String(sidebarAlpha / 100));
    root.style.setProperty("--sidebarBlur", `${sidebarBlur}px`);
    root.style.setProperty("--contentAlpha", String(contentOpacity / 100));
    root.style.setProperty("--contentBlur", `${contentBlur}px`);
}

/**
 * 顶栏 / 播放条的外观参数写入 CSS 变量。
 *
 * 这几个变量直接控制两条外壳的形态：高度、模糊强度、边缘羽化宽度；
 * 以及「用哪套效果」（`data-chrome-effect`）与玻璃的四个可调参数。
 * 皮肤设置窗口改完配置 → 主窗口的 useTheme 订阅到 patch → 这里重写变量，
 * 不用重启、不用刷新。
 *
 * ⚠️ 效果开关写成 `documentElement` 的 **data 属性**而不是 CSS 变量：
 * SCSS 侧有两整套规则，属性选择器（`html[data-chrome-effect="glass"]`）
 * 的优先级稳定高于基础规则，不需要 `!important` 也不会互相打架。
 */
function applyChrome(params: {
    headerHeight: number;
    headerBlur: number;
    headerFeather: number;
    barHeight: number;
    barBlur: number;
    barFeather: number;
    queueOpacity: number;
    queueBlur: number;
    chromeEffect: ChromeEffect;
    glass: IGlassParams;
}): void {
    const root = document.documentElement;
    root.style.setProperty("--appHeaderHeight", `${params.headerHeight}px`);
    root.style.setProperty("--skinHeaderBlur", `${params.headerBlur}px`);
    root.style.setProperty("--skinHeaderFeather", `${params.headerFeather}%`);
    root.style.setProperty("--appMusicBarHeight", `${params.barHeight}px`);
    root.style.setProperty("--skinBarBlur", `${params.barBlur}px`);
    root.style.setProperty("--skinBarFeather", `${params.barFeather}%`);
    /**
     * 播放队列面板的磨砂参数。
     *
     * `--queueAlpha` 刻意写成**无单位小数**（0.88 而不是 88%），
     * 因为要直接喂给 `rgba(255, 255, 255, var(--queueAlpha))` 的 alpha 位。
     * 具体色值交给 SCSS 按 `html[data-theme]` 决定 —— 深色主题要黑透、浅色要白透，
     * 同一个 alpha 在两种底色上观感完全不同，在 JS 里算颜色反而更脆。
     */
    root.style.setProperty("--queueAlpha", `${clamp01(params.queueOpacity / 100)}`);
    root.style.setProperty("--queueBlur", `${params.queueBlur}px`);

    // 效果二选一（默认 blur = 原模糊，与引入玻璃前完全一致）
    root.dataset.chromeEffect = params.chromeEffect;
    // 玻璃的四个可调参数（纸色一条滑杆拆成顶栏 / 顶栏浮起 / 播放条三条变量）
    for (const [name, value] of Object.entries(buildGlassCssVars(params.glass))) {
        root.style.setProperty(name, value);
    }
}

/** 夹到 0-1，避免配置里出现越界值时写出非法 CSS */
function clamp01(value: number): number {
    if (!Number.isFinite(value)) {
        return 0.88;
    }
    return Math.min(1, Math.max(0, value));
}

/** hook 返回值 */
export interface IUseThemeResult {
    /** 用户选择的模式 */
    mode: ThemeMode;
    /** 实际生效的模式 */
    resolved: ResolvedTheme;
    /** 切换模式（会写配置） */
    setMode: (mode: ThemeMode) => void;
}

/**
 * 订阅主题状态。
 *
 * 放在 App 根组件调用一次即可；其他组件只要用 CSS 变量，不需要这个 hook。
 *
 * @returns 当前模式与切换函数
 */
export function useTheme(): IUseThemeResult {
    const mode = useAppConfig("theme.mode") as ThemeMode;
    const bgImage = useAppConfig("theme.bgImage") as string;
    const sidebarOpacity = useAppConfig("theme.sidebarOpacity") as number;
    const sidebarAlpha = useAppConfig("theme.sidebarAlpha") as number;
    const sidebarBlur = useAppConfig("theme.sidebarBlur") as number;
    const contentOpacity = useAppConfig("theme.contentOpacity") as number;
    const contentBlur = useAppConfig("theme.contentBlur") as number;
    const bgColor = useAppConfig("theme.bgColor") as string;
    const bgImageBlur = useAppConfig("theme.bgImageBlur") as number;
    const headerHeight = useAppConfig("theme.headerHeight") as number;
    const headerBlur = useAppConfig("theme.headerBlur") as number;
    const headerFeather = useAppConfig("theme.headerFeather") as number;
    const barHeight = useAppConfig("theme.barHeight") as number;
    const barBlur = useAppConfig("theme.barBlur") as number;
    const barFeather = useAppConfig("theme.barFeather") as number;
    const queueOpacity = useAppConfig("theme.queueOpacity") as number;
    const queueBlur = useAppConfig("theme.queueBlur") as number;
    const chromeEffect = useAppConfig("theme.chromeEffect") as string;
    const glassBlur = useAppConfig("theme.glassBlur") as number;
    const glassSaturate = useAppConfig("theme.glassSaturate") as number;
    const glassRefraction = useAppConfig("theme.glassRefraction") as number;
    const glassPaper = useAppConfig("theme.glassPaper") as number;

    const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(mode ?? "light"));

    // 配置变了就重新算一遍并写变量
    useEffect(() => {
        /**
         * 明暗模式由**主题色亮度**决定：
         * 选了深色（比如纯黑）就整体切深色 token（文字白、卡片灰黑）；
         * 没选色时退回 theme.mode（默认主题 = 浅色）。
         */
        const color = bgColor ?? "";
        const next: ResolvedTheme = color
            ? luminanceOf(color) < DARK_LUMINANCE_THRESHOLD
                ? "dark"
                : "light"
            : resolveTheme(mode ?? "light");

        setResolved(next);
        applyTokens(next, color);
        applyBackground(
            bgImage ?? "",
            Number(sidebarOpacity ?? 100),
            Number(sidebarBlur ?? 0),
            Number(contentOpacity ?? 50),
            Number(contentBlur ?? 0),
            color,
            Number(bgImageBlur ?? 0),
            next,
            Number(sidebarAlpha ?? 34),
        );
        applyChrome({
            headerHeight: Number(headerHeight ?? 56),
            headerBlur: Number(headerBlur ?? 18),
            headerFeather: Number(headerFeather ?? 28),
            barHeight: Number(barHeight ?? 123),
            barBlur: Number(barBlur ?? 18),
            barFeather: Number(barFeather ?? 26),
            queueOpacity: Number(queueOpacity ?? 88),
            queueBlur: Number(queueBlur ?? 18),
            chromeEffect: resolveChromeEffect(chromeEffect),
            glass: normalizeGlassParams({
                blur: glassBlur,
                saturate: glassSaturate,
                refraction: glassRefraction,
                paper: glassPaper,
            }),
        });
    }, [
        mode,
        bgImage,
        sidebarOpacity,
        sidebarAlpha,
        sidebarBlur,
        contentOpacity,
        contentBlur,
        bgColor,
        bgImageBlur,
        headerHeight,
        headerBlur,
        headerFeather,
        barHeight,
        barBlur,
        barFeather,
        queueOpacity,
        queueBlur,
        chromeEffect,
        glassBlur,
        glassSaturate,
        glassRefraction,
        glassPaper,
    ]);

    // 跟随系统时，系统切换深浅要实时响应
    useEffect(() => {
        if (mode !== "system") {
            return;
        }
        const media = window.matchMedia?.(DARK_MEDIA);
        if (!media) {
            return;
        }
        const handler = () => {
            const next: ResolvedTheme = media.matches ? "dark" : "light";
            setResolved(next);
            applyTokens(next);
        };
        media.addEventListener("change", handler);
        return () => media.removeEventListener("change", handler);
    }, [mode]);

    const setMode = (next: ThemeMode) => {
        AppConfig.setConfig({ "theme.mode": next });
    };

    return { mode: mode ?? "light", resolved, setMode };
}

export { LIGHT_TOKENS, DARK_TOKENS };

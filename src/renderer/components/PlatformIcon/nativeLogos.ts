/**
 * @file components/PlatformIcon/nativeLogos.ts
 * @description 全站唯一的「平台原生 app icon」资源表。
 *
 * ## 为什么要有这个文件
 *
 * 改造前 MD 有**两套**写法：
 * 1. `components/PlatformIcon` 用内联 SVG 画「彩色圆 + 一个音符字形」（`♪ ♫ ♬`）——
 *    那是自绘的仿制图标，和真实 App 图标长得完全不一样；
 * 2. `components/PlatformFilter/platformLogos.ts` 用的是从 LiziAir 拷来的原生 SVG。
 *
 * 两边各存一份资源 → 同一个平台在两处长得不一样。现在**只留这一张表**：
 * 筛选器、列表角标、封面角标全部从这里取 `Logo + background + ink`。
 *
 * ## 图标从哪来
 *
 * 照抄 LiziAir（`D:\Program Files\LIZI\resources\app\public\assets\platforms\*.svg`），
 * 文件已拷到 `src/renderer/assets/platforms/`（拷入时去掉了第一行的 `<?xml …?>` 与
 * `<!DOCTYPE svg …>` —— `svg-parser` 对 DOCTYPE 兼容不稳，去掉后 @svgr 才能稳定解析）。
 *
 * 目录里一共 8 个文件，这里登记 7 个（`kugou.svg` 与 `kugou-mark.svg` 是同一平台，
 * 只收 mark 版 —— 原始版自带蓝方块，铺到同色底上会露出内部白底）。
 *
 * **没有原生图标的平台（`mg` / `bilibili` / `local` / 插件音源）一律返回 `undefined`，
 * 调用方要自己决定「不渲染」。不要拿别的平台的图标顶替缺失的平台** —— 那比不显示更糟。
 *
 * ## 为什么用组件而不是 `<img src>`（LiziAir 用的是 img）
 *
 * MD 的渲染层 webpack（`config/webpack.renderer.config.ts`）把**所有** `.svg` 都交给
 * `@svgr/webpack`，导入结果是一个 React 组件而不是 URL 字符串 —— 这是 MD 既有的
 * 「assets 引入机制」（`components/SvgAsset` 同款）。视觉等价：仍然按 68% 内缩
 * （由 CSS 给），外层方块铺色由 `background` 提供。
 *
 * 注意 `src/types/assets.d.ts` 把 `*.svg` 的默认导出声明成了 `string`，与 @svgr 的
 * 实际产物不符，所以这里只能走 `require(...).default`（`SvgAsset` 也是这么绕的），
 * 否则 JSX 处会报「string 不能当组件用」。
 *
 * ## 底色 / 描边色
 *
 * **底色 `background` 就等于图标自己的底色** —— 图标铺在同色方块上，只剩白色 / 对比色
 * 字形，整块看上去才是一枚被放大的应用图标（LiziAir `app.js:8055` 原话）。
 *
 * `ink` 是「压在底色上要看得见的那个颜色」，只用于选中环 / 键盘焦点环：
 * 黄底（QQ / 酷我）用近黑，其它用白。
 *
 * ⚠️ 这张表里的色值是**官方 app icon 色**，与 `common/platform-meta.ts` 里的
 * `PLATFORM_META.color`（文字胶囊用的品牌色）**是两套** —— 后者只给纯文字场景上色，
 * 不画图标，所以不需要统一，也不要把两边混用。
 */

import type { ComponentType, SVGProps } from "react";

import { NATIVE_LOGO_PLATFORM_KEYS } from "./platformIconModel";

/** SVG 组件类型（@svgr 产物 / 原生 `<svg>` 属性都兼容） */
export type SvgComponent = ComponentType<SVGProps<SVGSVGElement>>;

/** 一条平台原生图标的完整描述 */
export interface INativePlatformLogo {
    /** MD 平台 key（`SheetPlatform` / 账号平台 / 插件音源 key 都用同一批字符串） */
    platform: string;
    /** 方块底色 `--i-bg`：**等于图标自身底色**，不要另调 */
    background: string;
    /** 选中环 / 焦点环色 `--i-ink`：黄底平台用近黑，红 / 蓝 / 绿底用白 */
    ink: string;
    /** 图标组件（自带底色，渲染时按 CSS 内缩） */
    Logo: SvgComponent;
}

/**
 * 取 @svgr 模块里的组件。
 *
 * ESM 产物是 `{ default: Component }`；万一哪天改成 CJS 直接导出组件，这里也能兜住。
 *
 * @param module `require()` 出来的模块
 * @returns 可直接渲染的组件
 */
function toSvgComponent(module: unknown): SvgComponent {
    const candidate = (module as { default?: unknown })?.default ?? module;
    return candidate as SvgComponent;
}

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires */
/*
 * 静态 `require`（不用模板字符串）：静态才能让 webpack 只打包用到的文件，
 * 模板字符串会为整个目录建一个 context，未使用的 SVG 也会被解析一遍。
 */
const neteaseSvg = require("@renderer/assets/platforms/netease.svg");
const qqSvg = require("@renderer/assets/platforms/qq.svg");
const kugouMarkSvg = require("@renderer/assets/platforms/kugou-mark.svg");
const kuwoSvg = require("@renderer/assets/platforms/kuwo.svg");
const qishuiSvg = require("@renderer/assets/platforms/qishui.svg");
const spotifySvg = require("@renderer/assets/platforms/spotify.svg");
const bodianSvg = require("@renderer/assets/platforms/bodian.svg");
/* eslint-enable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires */

/**
 * 平台原生图标表。
 *
 * 顺序 = 账号平台（wy → tx → kg）在前、其余按首字母排 —— 这个顺序**不是**筛选器顺序，
 * 筛选器自己声明要渲染哪几家（见 `ACCOUNT_PLATFORM_LOGOS`）。
 */
export const NATIVE_PLATFORM_LOGOS: readonly INativePlatformLogo[] = [
    {
        platform: "wy",
        background: "#EA3E3C",
        ink: "#FFFFFF",
        Logo: toSvgComponent(neteaseSvg),
    },
    {
        platform: "tx",
        background: "#F8C913",
        ink: "#1A1A1A",
        Logo: toSvgComponent(qqSvg),
    },
    {
        platform: "kg",
        background: "#3D8BFA",
        ink: "#FFFFFF",
        Logo: toSvgComponent(kugouMarkSvg),
    },
    {
        platform: "kw",
        background: "#F4D329",
        ink: "#1A1A1A",
        Logo: toSvgComponent(kuwoSvg),
    },
    {
        /* 汽水原始 SVG 是纯彩色字形、没有底方块，官方 app icon 是黑底 → 这里给黑底 */
        platform: "qishui",
        background: "#111111",
        ink: "#FFFFFF",
        Logo: toSvgComponent(qishuiSvg),
    },
    {
        platform: "spotify",
        background: "#1ED75F",
        ink: "#0A0A0A",
        Logo: toSvgComponent(spotifySvg),
    },
    {
        platform: "bodian",
        background: "#04E3B4",
        ink: "#0A0A0A",
        Logo: toSvgComponent(bodianSvg),
    },
];

/** 平台 key → 图标描述（模块级建一次，组件里查表 O(1)） */
const LOGO_INDEX = new Map<string, INativePlatformLogo>(
    NATIVE_PLATFORM_LOGOS.map((logo) => [logo.platform, logo]),
);

/*
 * 与 `platformIconModel.ts` 的 `NATIVE_LOGO_PLATFORM_KEYS` 对账：
 * 两边「哪些平台有原生图标」必须完全一致，否则会出现「判定说 native 但表里没图标」
 * （渲染空白）或「表里有图标但判定不认识」（永远走文字兜底）。漂移在开发期直接炸出来。
 */
for (const platform of NATIVE_LOGO_PLATFORM_KEYS) {
    if (!LOGO_INDEX.has(platform)) {
        throw new Error(
            `[nativeLogos] 缺少 ${platform} 的原生图标登记：请同步 nativeLogos.ts 与 platformIconModel.ts`,
        );
    }
}
if (LOGO_INDEX.size !== NATIVE_LOGO_PLATFORM_KEYS.length) {
    throw new Error(
        `[nativeLogos] 图标表数量(${LOGO_INDEX.size})与 NATIVE_LOGO_PLATFORM_KEYS(${NATIVE_LOGO_PLATFORM_KEYS.length})不一致`,
    );
}

/**
 * 取某个平台的原生图标。
 *
 * 大小写不敏感（`netease` / `wy` 这类历史 key 混用时不至于整块消失）；
 * 没有原生图标的平台返回 `undefined`，**调用方必须自己决定不渲染**。
 *
 * @param platform 平台 key（`wy` / `tx` / `kg` / `kw` / `qishui` / `spotify` / `bodian`）
 * @returns 图标描述，或 `undefined`
 */
export function getNativePlatformLogo(platform?: string): INativePlatformLogo | undefined {
    if (!platform) {
        return undefined;
    }
    return LOGO_INDEX.get(platform.toLowerCase());
}

/**
 * 该平台是否有原生图标（封面角标 / 图标渲染前的守卫都用它）。
 *
 * @param platform 平台 key
 * @returns 有原生图标返回 `true`
 */
export function hasNativePlatformLogo(platform?: string): boolean {
    return getNativePlatformLogo(platform) !== undefined;
}

/**
 * 取原生图标组件；没有原生图标时返回 `null`。
 *
 * 只是 {@link getNativePlatformLogo} 的便捷包装，给「只想渲染 logo 本体」的地方用。
 *
 * @param platform 平台 key
 * @returns 图标组件或 `null`
 */
export function getNativePlatformLogoComponent(platform?: string): SvgComponent | null {
    return getNativePlatformLogo(platform)?.Logo ?? null;
}
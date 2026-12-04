/**
 * @file components/PlatformIcon/nativePngLogos.ts
 * @description 全站唯一的「平台原生 **PNG** app icon」资源表。
 *
 * ## 为什么在 SVG 之外再补一张 PNG 表
 *
 * `nativeLogos.ts` 里的 SVG 是从 LiziAir 拷来的**字形图**（白字形 + 由 CSS 补底方块），
 * 只有 wy / tx / kg / kw / qishui / spotify / bodian 七家，且**咪咕（mg）没有素材**，
 * 只能退化成「咪咕」两个汉字的文字徽章 —— 在平台路由 / 源卡片 / 首页筛选器里一眼就能
 * 看出它不是图标。用户随后提供了 7 张**官方 app icon 原图**（自带圆角与底色），
 * 于是新增这张 PNG 表，让七家平台都显示真正的应用图标。
 *
 * ## 资源位置
 *
 * 源文件在仓库根 `icons/平台icon/*.png`（**原地保留，不要移动**），构建期拷到
 * `src/renderer/assets/platforms-png/` 并使用 **ASCII 文件名** —— 中文文件名进
 * webpack / asar 会带来编码与打包路径问题（本项目已有先例）。
 *
 * webpack（`config/webpack.renderer.config.ts`）已把 `.png` 配成 `asset/resource`，
 * 所以下面用**静态 import** 就能拿到 URL 字符串；**不要用模板字符串拼路径** ——
 * 静态导入才能让 webpack 精确打包「只用到的那 7 张」。
 *
 * ## 与 SVG 表的分工（渲染优先级）
 *
 * `PlatformIcon/index.tsx` 的顺序是：`md` 特例 → **PNG** → SVG → 文字兜底。
 * - PNG 表里有 → 用 PNG（`<img onError>` 失败时自动降级到 SVG）；
 * - PNG 表里没有但 SVG 表里有（当前只有 `spotify`）→ 用 SVG；
 * - 两张表都没有（`bilibili` / `local` / 插件音源 / 未知 key）→ 文字兜底，**绝不空白**。
 *
 * ## 单一真源
 *
 * {@link NATIVE_PNG_PLATFORM_KEYS} 定义在 `platformIconModel.ts`（与 SVG 表同款口径），
 * 这里**只做 re-export**，避免两份 key 清单漂移；模块初始化时拿它校验本文件的登记集合，
 * 「key 有、图没登记」或「图登记了、key 漏了」都会在开发期直接抛错。
 */

import { NATIVE_PNG_PLATFORM_KEYS } from "./platformIconModel";

/*
 * 静态 import（7 张，全部 ASCII 文件名）。
 * 走 `assets.d.ts` 的 `declare module "*.png"` → 默认导出是 URL 字符串。
 */
import neteasePng from "@renderer/assets/platforms-png/netease.png";
import qqPng from "@renderer/assets/platforms-png/qq.png";
import kugouPng from "@renderer/assets/platforms-png/kugou.png";
import kuwoPng from "@renderer/assets/platforms-png/kuwo.png";
import miguPng from "@renderer/assets/platforms-png/migu.png";
import qishuiPng from "@renderer/assets/platforms-png/qishui.png";
import bodianPng from "@renderer/assets/platforms-png/bodian.png";

/** 单一真源的 key 清单（定义在 `platformIconModel.ts`，此处原样透出给调用方） */
export { NATIVE_PNG_PLATFORM_KEYS };

/** 一条 PNG 平台图标的描述 */
export interface INativePngLogo {
    /** MD 平台 key（与 `PLATFORM_STYLE` / 账号平台 / 路由 key 同一批字符串） */
    platform: string;
    /** PNG 的打包 URL（webpack `asset/resource` 产物） */
    Logo: string;
}

/**
 * 平台 PNG 图标表。
 *
 * 顺序 = 账号平台在前（wy → tx → kg）、其余按「酷我 / 咪咕 / 汽水 / 波点」排；
 * 组件内部用 Map 查表，**顺序不影响渲染**，只方便人读。
 *
 * PNG 自带圆角与底色，所以这里**没有** `background` / `ink`
 * （SVG 表才需要 CSS 补底与选中环色）。
 */
export const NATIVE_PNG_PLATFORM_LOGOS: readonly INativePngLogo[] = [
    { platform: "wy", Logo: neteasePng },
    { platform: "tx", Logo: qqPng },
    { platform: "kg", Logo: kugouPng },
    { platform: "kw", Logo: kuwoPng },
    /* 咪咕本轮才有素材：从「文字徽章」升级为真图标 */
    { platform: "mg", Logo: miguPng },
    { platform: "qishui", Logo: qishuiPng },
    { platform: "bodian", Logo: bodianPng },
];

/** 平台 key → PNG 描述（模块级建一次，组件里 O(1) 查表） */
const PNG_LOGO_INDEX = new Map<string, INativePngLogo>(
    NATIVE_PNG_PLATFORM_LOGOS.map((logo) => [logo.platform, logo]),
);

/*
 * 与 `platformIconModel.ts` 的 `NATIVE_PNG_PLATFORM_KEYS` 对账：
 * 两边必须完全一致，否则会出现「判定说 native 但 PNG 表没登记」（渲染空白兜底不生效）
 * 或「PNG 表登记了但判定不认」（图标永远用不上）。漂移在开发期直接炸出来。
 */
for (const platform of NATIVE_PNG_PLATFORM_KEYS) {
    if (!PNG_LOGO_INDEX.has(platform)) {
        throw new Error(
            `[nativePngLogos] 缺少 ${platform} 的 PNG 图标登记：请同步 nativePngLogos.ts 与 platformIconModel.ts`,
        );
    }
}
if (PNG_LOGO_INDEX.size !== NATIVE_PNG_PLATFORM_KEYS.length) {
    throw new Error(
        `[nativePngLogos] PNG 图标表数量(${PNG_LOGO_INDEX.size})与 NATIVE_PNG_PLATFORM_KEYS(${NATIVE_PNG_PLATFORM_KEYS.length})不一致`,
    );
}

/**
 * 取某个平台的 PNG 图标。
 *
 * 大小写不敏感（历史 key 里 `netease` / `wy` 混用过）；无 PNG 的平台返回 `undefined`，
 * **调用方要自己决定是否继续走 SVG / 文字兜底**。
 *
 * @param platform 平台 key（`wy` / `tx` / `kg` / `kw` / `mg` / `qishui` / `bodian`）
 * @returns PNG 描述，或 `undefined`
 */
export function getNativePngPlatformLogo(platform?: string): INativePngLogo | undefined {
    if (!platform) {
        return undefined;
    }
    return PNG_LOGO_INDEX.get(platform.toLowerCase());
}

/**
 * 该平台是否有 PNG 原生图标。
 *
 * @param platform 平台 key
 * @returns 有 PNG 返回 `true`
 */
export function hasNativePngPlatformLogo(platform?: string): boolean {
    return getNativePngPlatformLogo(platform) !== undefined;
}

/**
 * 取 PNG 的 URL；没有时返回 `null`。
 *
 * @param platform 平台 key
 * @returns PNG URL 或 `null`
 */
export function getNativePngPlatformLogoSrc(platform?: string): string | null {
    return getNativePngPlatformLogo(platform)?.Logo ?? null;
}
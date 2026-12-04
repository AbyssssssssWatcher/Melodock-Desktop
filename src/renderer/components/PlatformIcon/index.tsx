/**
 * @file components/PlatformIcon/index.tsx
 * @description 平台来源角标：**原生 app icon** + 可选平台名。
 *
 * ## 改造史（别再改回去）
 *
 * 改造前这里用内联 SVG 画「彩色圆 + 音符字形」（`♪ ♫ ♬`）—— 那不是任何平台的 logo，
 * 只是用品牌色 + 音符暗示「某个平台」。全站一眼看过去既认不出是谁家，又不统一。
 *
 * 现在图标**只有两份来源**，渲染优先级 `md` 特例 → **PNG** → SVG → 文字兜底：
 * 1. `./nativePngLogos.ts`：7 张**官方 PNG app icon**（wy/tx/kg/kw、**mg**、qishui/bodian），
 *    图标自带圆角与底色，所以方块透明、不加内描边；
 * 2. `./nativeLogos.ts`：`assets/platforms/*.svg` 原生 SVG（`spotify` 只有这一份），
 *    按「同色方块 + 68% 字形」渲染；
 * 3. 文字兜底（`bilibili` / `local` / 插件音源 / 未知 key）。
 *
 * 三处入口（本组件 / 首页平台筛选器 / 封面角标）共用同一批图标资源 —— 同一个平台
 * 在全站永远是同一个图标。
 *
 * ## 取值逻辑住在纯模块里
 *
 * 「这个 platform 该渲染 native / fallback / none」的判定在 `./platformIconModel.ts`
 * （{@link resolvePlatformIcon}）—— 那里不 import 任何 scss / svg / png，方便单测直接跑。
 * 本文件只负责把判定结果画出来。
 *
 * ## 没有原生素材的平台
 *
 * `bilibili` / `local` / 插件音源**没有任何官方素材**，退化成「汉字 / 首字」文字兜底
 * —— **绝不允许渲染空白**（用户明确要求）。也**不要拿别的平台的图标顶替**，那比不显示更糟。
 * 展示名仍走 `PLATFORM_STYLE`（在 `platformIconModel.ts`）。
 */

import "./index.scss";
import { useState } from "react";

import mdLogoImg from "@/assets/imgs/logo.png";
import { getNativePngPlatformLogo } from "./nativePngLogos";
import { getNativePlatformLogo } from "./nativeLogos";
import {
    PLATFORM_STYLE,
    getPlatformLabel,
    resolvePlatformIcon,
} from "./platformIconModel";

/* 老调用方（PlatformCoverBadge / PlatformFilter/rail）还在从 `../PlatformIcon` 里拿这两个，
 * 保留 re-export 以免改动一堆 import 路径。真正的定义在 platformIconModel.ts。 */
export { PLATFORM_STYLE, getPlatformLabel };

interface IProps {
    /** 平台 key（wy / tx / kg / kw / qishui / spotify / bodian ...） */
    platform?: string;
    /** 尺寸，默认 16px */
    size?: number;
    /** 是否显示平台名文字 */
    showLabel?: boolean;
    /** 只显示短名（默认 false） */
    short?: boolean;
    className?: string;
}

/**
 * 渲染一个平台图标（原生图标优先，无原生图标时退汉字兜底，可带名字）。
 *
 * @param props 组件属性
 * @returns 图标元素；没传 platform 时返回 `null`
 */
export default function PlatformIcon(props: IProps) {
    const { platform, size = 16, showLabel = false, short = true, className } = props;

    /*
     * PNG 加载失败记账（值是失败的 PNG URL），用于 `<img onError>` 降级到 SVG。
     *
     * 为什么放在组件顶层：本组件有多个 early return（md 特例 / none），hooks 必须
     * **无条件**调用；按「失败的 URL」而非布尔记账，换到别的平台（不同 URL）会重新尝试加载。
     */
    const [failedPngSrc, setFailedPngSrc] = useState<string | null>(null);

    /*
     * MeloDock（`md`）不是真实在线平台，但它在「我喜欢」平台列 / 平台管理弹窗里
     * 与 wy/tx/kg 等**并排出现**，必须用**项目现有的品牌 logo 本体**
     * （`src/assets/imgs/logo.png`，自带原版紫粉渐变底）渲染 —— 不要自绘、不要抠白字形。
     *
     * 渲染口径：完整 App 图标铺满整块（100%，方块底透明），与首页平台选择器
     * （`PlatformSelector` 的 `.home-platform-selector__md-logo`）一致；
     * 其它平台仍是「实色方块 + 68% 字形」。这是**唯一**的 MD 图标渲染入口：
     * 列表列 / 弹窗 / 未来任何 `<PlatformIcon platform="md">` 都走这里，保证全站一致。
     */
    if (platform && platform.toLowerCase() === "md") {
        return (
            <span
                className={`platform-icon ${className ?? ""}`.trim()}
                title="MeloDock"
                data-platform="md"
            >
                <span
                    className="platform-icon--tile platform-icon--tile-md"
                    style={{ width: size, height: size }}
                    aria-hidden="true"
                >
                    <img
                        className="platform-icon--logo platform-icon--md-logo"
                        src={mdLogoImg}
                        alt=""
                        draggable={false}
                    />
                </span>
                {showLabel ? <span className="platform-icon--label">MeloDock</span> : null}
            </span>
        );
    }

    const resolved = resolvePlatformIcon(platform);

    /* 没传平台：不渲染任何东西（调用方本来就该跳过，不算「空白兜底」） */
    if (resolved.kind === "none") {
        return null;
    }

    const text = short ? resolved.short : resolved.label;

    if (resolved.kind === "native") {
        /*
         * 第一优先：PNG 官方 app icon（7 家）。
         *
         * PNG 自带圆角与底色 → 外层 tile 必须**透明**且**不加内描边**
         * （否则会出现「双圆角 / 双描边」的脏边），由 `--tile-png` 负责。
         * PNG 铺满 tile（100%），`object-fit: contain` 保证不拉伸变形。
         */
        const pngLogo = getNativePngPlatformLogo(platform);
        if (pngLogo && failedPngSrc !== pngLogo.Logo) {
            return (
                <span
                    className={`platform-icon ${className ?? ""}`.trim()}
                    title={resolved.label}
                    data-platform={platform}
                >
                    {/*
                     * 断图兜底：onError 记录失败的 URL，下一次渲染会自动落到下面的 SVG 分支；
                     * 连 SVG 也没有（如 mg）时最终落到文字兜底，绝不空白。
                     */}
                    <span
                        className="platform-icon--tile platform-icon--tile-png"
                        style={{ width: size, height: size }}
                        aria-hidden="true"
                    >
                        <img
                            className="platform-icon--logo platform-icon--png-logo"
                            src={pngLogo.Logo}
                            alt=""
                            draggable={false}
                            onError={() => setFailedPngSrc(pngLogo.Logo)}
                        />
                    </span>
                    {showLabel ? <span className="platform-icon--label">{text}</span> : null}
                </span>
            );
        }

        /* 第二优先：原生 SVG（当前只有 spotify 走这里） */
        const logo = getNativePlatformLogo(platform);
        /* 理论上 kind === native 时必然有 PNG 或 SVG；防御性兜一手，避免整块消失 */
        if (logo) {
            const { Logo } = logo;
            return (
                <span
                    className={`platform-icon ${className ?? ""}`.trim()}
                    title={resolved.label}
                    data-platform={platform}
                >
                    {/*
                     * 方块底色 = 图标自身底色（`logo.background` 由 `nativeLogos.ts` 一处维护），
                     * svg 铺同色底后只剩字形 —— 整块看上去才是一枚被放大的 app icon。
                     */}
                    <span
                        className="platform-icon--tile"
                        style={{ width: size, height: size, background: logo.background }}
                        aria-hidden="true"
                    >
                        <Logo className="platform-icon--logo" />
                    </span>
                    {showLabel ? <span className="platform-icon--label">{text}</span> : null}
                </span>
            );
        }
    }

    /*
     * 文字兜底（无原生图标 / 未知平台）：
     * 渲染汉字或首字，**保证非空**，不自绘图标、不改品牌色。
     */
    const fallbackText = text || resolved.label || platform || "?";
    return (
        <span
            className={`platform-icon platform-icon--fallback ${className ?? ""}`.trim()}
            title={resolved.label || platform}
            data-platform={platform}
        >
            <span
                className="platform-icon--fallback-text"
                style={{ fontSize: Math.max(9, Math.round(size * 0.72)) }}
            >
                {fallbackText}
            </span>
        </span>
    );
}

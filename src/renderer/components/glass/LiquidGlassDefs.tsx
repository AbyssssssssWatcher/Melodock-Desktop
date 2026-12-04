/**
 * @file renderer/components/glass/LiquidGlassDefs.tsx
 * @description 「玻璃折射」的 SVG 位移滤镜定义（`filter#md-liquid-glass`）。
 *
 * ## 原理
 * 一张 `feTurbulence` 生成的**静态噪声**当位移场，`feDisplacementMap` 把
 * `backdrop-filter` 拿到的背景按噪声偏移 —— 整条顶栏 / 播放条都会出现
 * 轻微的起伏（不是只有边缘），这正是「透过一块不均匀的厚玻璃看东西」的感觉。
 *
 * 噪声是静态的（`seed` 固定、不注入时间），所以画面不会自己抖动；只有在
 * 背景内容滚动时，被位移的像素才会跟着变。
 *
 * ## 为什么只有一个 filter
 * 位移场是**按元素自己的坐标系**铺开的：一张 filter 同时给顶栏与播放条用，
 * 噪声会各自从元素左上角起算，两条宽度不同但观感一致，不需要按尺寸重建
 * （这正是它比「按像素尺寸生成贴图」那版简单得多的地方）。
 *
 * ## 参数
 * `theme.glassRefraction` 直接喂 `feDisplacementMap` 的 `scale`（0-24，默认 14）：
 * 0 = 不做位移（退回成磨砂 + 纸色），14 是顶栏 50px 高、配 8px 模糊的折中档位
 * （再小看不出折射，再大封面会被拧成一团）。
 *
 * ## 坐标与滤镜区域
 * `filter x/y = -10%`、`width/height = 120%`：给位移 + 后面的 `blur()` 留出
 * 采样余量，避免边缘被硬切。
 */

import useAppConfig from "@/hooks/useAppConfig";
import { GLASS_DEFAULTS, GLASS_LIMITS, clampNumber } from "./chrome-effect";

/**
 * 滤镜 id。`components/Header/index.scss` 与 `components/MusicBar/index.scss`
 * 里的 `url(#md-liquid-glass)` 必须与这里一致。
 */
export const MD_LIQUID_GLASS_FILTER_ID = "md-liquid-glass";

/** 噪声的空间频率（1/px）：约 83px 一个起伏，50px 高的顶栏上是「一整段缓坡」 */
const NOISE_BASE_FREQUENCY = "0.012 0.012";

export default function LiquidGlassDefs() {
    /**
     * `scale` 是 `<feDisplacementMap>` 的属性（不能写 CSS 变量），只能让 React
     * 在配置变化时重渲染滤镜 —— 所以皮肤面板拖「折射强度」时会写配置，由这里
     * 重新渲染。
     */
    const refraction = clampNumber(
        useAppConfig("theme.glassRefraction"),
        GLASS_LIMITS.refraction.min,
        GLASS_LIMITS.refraction.max,
        GLASS_DEFAULTS.refraction,
    );

    return (
        /**
         * 宽高 0：只提供 `<defs>`，不占布局、不参与绘制。
         * `aria-hidden` + `focusable={false}` 保证读屏与 Tab 都不会碰到它。
         */
        <svg className="md-glass-defs" aria-hidden="true" focusable={false} width="0" height="0">
            <defs>
                <filter
                    id={MD_LIQUID_GLASS_FILTER_ID}
                    x="-10%"
                    y="-10%"
                    width="120%"
                    height="120%"
                    colorInterpolationFilters="sRGB"
                >
                    {/* 静态噪声位移场：整条均匀起伏，中心不特殊 */}
                    <feTurbulence
                        type="fractalNoise"
                        baseFrequency={NOISE_BASE_FREQUENCY}
                        numOctaves="2"
                        seed="7"
                        result="noise"
                    />
                    <feDisplacementMap
                        in="SourceGraphic"
                        in2="noise"
                        scale={refraction}
                        xChannelSelector="R"
                        yChannelSelector="G"
                    />
                </filter>
            </defs>
        </svg>
    );
}
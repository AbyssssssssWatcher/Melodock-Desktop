/**
 * @file components/PlatformFilter/SwitchRippleLayer.tsx
 * @description 平台切换动画的**覆盖层**（加载中的细线圆环）。
 *
 * ## 为什么要 portal 到 `document.body`
 *
 * 图标条分布在四种容器里：首页 `.account-cards`（flex column）、排行榜 / 歌单漫游 /
 * 搜索页（页面滚动容器）。这两类祖先都可能带 `transform` / `overflow` ——
 * 在 CSS 规范里，**祖先有 transform 时 `position: fixed` 就不再相对视口定位**，
 * 滚动容器还会把超出的部分直接裁掉。挂到 body 上则与这些容器彻底解耦。
 *
 * ## 只有加载中这一段
 *
 * 圆环：`20vmax`（≈ 视口长边的 20%），由 SCSS 给；`scale(.3) → scale(1)`，
 * `animation: 1s linear infinite` 等价于「每 1s 新起一圈」。
 * **加载结束就整层卸载**（2026-11-19 用户要求去掉完成瞬间铺满全屏的实心圆扩散）。
 *
 * 元素只负责画，时序全部在 `./useSwitchRipple.ts`；这里不做任何计时。
 */

import { createPortal } from "react-dom";
import type { CSSProperties } from "react";

import type { IRippleRing } from "./useSwitchRipple";

/** 覆盖层属性 */
export interface ISwitchRippleLayerProps {
    /** 加载中的圆环 */
    ring: IRippleRing | null;
}

/**
 * 平台切换动画覆盖层。
 *
 * @param props 圆环状态
 * @returns portal 到 body 的覆盖层；`ring` 为 `null` 时不渲染任何东西
 */
export function SwitchRippleLayer(props: ISwitchRippleLayerProps) {
    const { ring } = props;

    /* 没有圆环 → 连 portal 都不挂（滚动页面时不留下任何空节点） */
    if (!ring) {
        return null;
    }

    return createPortal(
        <div className="platform-filter-ripple" data-platform-filter-ripple="true" aria-hidden="true">
            <span
                key={`ring:${ring.platform}:${ring.anchor.x}:${ring.anchor.y}`}
                className="platform-filter-ripple--ring"
                data-platform={ring.platform}
                style={
                    {
                        left: `${ring.anchor.x}px`,
                        top: `${ring.anchor.y}px`,
                        "--pf-ripple-color": ring.color,
                    } as CSSProperties
                }
            />
        </div>,
        document.body,
    );
}
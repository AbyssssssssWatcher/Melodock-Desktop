/**
 * @file components/PlatformFilter/rail.tsx
 * @description 平台图标条本体（macOS Dock 观感）—— **全站唯一的平台筛选视觉实现**。
 *
 * ## 谁在用
 *
 * - `./index.tsx`（默认导出 `PlatformFilter`）：首页四区 + 收藏专辑页，带「登录态」语义；
 * - `components/PlatformFilterBar`：排行榜 / 歌单漫游 / 搜索页，带「单选 / 多选」语义。
 *
 * 两个包装层只负责**语义与状态**（谁被选中、点未登录平台怎么办），
 * 视觉（46px 方块、原生 icon、弹簧放大、选中环）只写在这里 ——
 * 这就是四处筛选器长得一模一样的原因。
 *
 * ## 交互（照抄 LiziAir `app.js:9441` / `app.css:6282`）
 *
 * - **没有「全部」**：调用方不给 `all` 这个 key，本组件也不渲染它。
 * - 指针靠近 → 图标按 `cos²` 曲线放大并上浮、邻居被挤开（`useDockMagnify`，真 rAF + 弹簧）。
 * - 选中态 = `0 0 0 2px var(--i-ink)` 外环（环色 = 该平台的 ink 色）+ 一层 `.16` 柔光。
 * - tooltip = 原生 `title`（LiziAir 也不自绘，别为这个引浮层）。
 * - 灰态（`isDisabled`）= `opacity: .45`，仍然可点（点它是「去登录」），光标保持 pointer。
 * - **切换动画**（用户 2026-11-19 要求，四处筛选器共用）：点击另一个平台 → 图标中心起
 *   细线圆环（每 1s 一圈、扩到视口 20% 消失），加载结束即收起、不再画任何覆盖层。
 *   时序在 `./useSwitchRipple.ts`，画面在 `./SwitchRippleLayer.tsx`（portal 到 body），
 *   **色值取图标自己的 `background`**。
 */

import { useMemo, useRef, type CSSProperties, type MouseEvent } from "react";

import { getPlatformLabel } from "../PlatformIcon";
import type { INativePlatformLogo } from "../PlatformIcon/nativeLogos";
import { SwitchRippleLayer } from "./SwitchRippleLayer";
import { useDockMagnify } from "./useDockMagnify";
import { useSwitchRipple } from "./useSwitchRipple";
import "./index.scss";

/** 图标条属性 */
export interface IPlatformFilterRailProps {
    /** 要渲染的平台图标（顺序 = 渲染顺序） */
    logos: readonly INativePlatformLogo[];
    /** 某个平台是否处于选中态 */
    isSelected: (platform: string) => boolean;
    /** 某个平台是否处于灰态（未登录 / 不可用）；可点，但点击走 `onDisabledClick` */
    isDisabled?: (platform: string) => boolean;
    /** 点击一个可用平台 */
    onSelect: (platform: string) => void;
    /** 点击一个灰态平台（通常是打开登录弹窗）；不传则灰态点击无反应 */
    onDisabledClick?: (platform: string) => void;
    /** 无障碍分组名（`aria-label`） */
    ariaLabel: string;
    /** 灰态平台的 tooltip 追加文案，例如「未登录，点它去登录」 */
    disabledHint?: string;
    /**
     * 可选的加载探针：返回 `true` = 该平台还在取数。
     *
     * 传了它就由它决定「加载完成」的时刻（真 loading 态优先）；不传则按
     * `useSwitchRipple` 的兜底时长估值（见 `FALLBACK_LOADING_MS`）。
     */
    isLoading?: (platform: string) => boolean;
    /** 外层附加类名（调用方控制外边距） */
    className?: string;
}

/**
 * 平台图标条。
 *
 * @param props 组件属性
 * @returns 图标行
 */
export function PlatformFilterRail(props: IPlatformFilterRailProps) {
    const {
        logos,
        isSelected,
        isDisabled,
        onSelect,
        onDisabledClick,
        ariaLabel,
        disabledHint,
        isLoading,
        className,
    } = props;

    /** 图标行：Dock 放大要拿它的静止几何中心当指针基准，所以挂在外层容器上 */
    const rowRef = useRef<HTMLDivElement>(null);
    /* ⚠️ 弹簧逻辑只在这里挂一次：`useDockMagnify` 每帧写内联宽高，包装层不要再包一层 */
    useDockMagnify(rowRef);

    /**
     * 切换动画（四处筛选器共用同一份）：点击 → 加载中圆环，加载结束圆环自己收起。
     *
     * 挂在 rail 而不是两个包装层里：包装层只管语义（登录态 / 单选多选），
     * 动画是**视觉**的一部分，和弹簧放大、选中环同层才不会出现「某一页没有动画」。
     */
    const { ring, begin: beginSwitchRipple } = useSwitchRipple(isLoading);

    /** 灰态判断要每渲染调一次（平台数量很小），这里只固定引用避免 props 抖动 */
    const disabled = useMemo(
        () => isDisabled ?? (() => false),
        [isDisabled],
    );

    /**
     * 点击一枚可用图标：先起动画，再把选择交出去。
     *
     * 只在「切换」时播（`selected === false`）：点已选中的平台在四页都是空操作
     * （榜单 / 歌单漫游 / 搜索的包装层甚至直接 return），不取数就没加载可言，
     * 播一段扩散只会误导用户以为在重新拉数据。
     *
     * @param event 点击事件（用 `currentTarget` 取点击那一刻的图标中心）
     * @param platform 平台 key
     * @param selected 是否已经是选中态
     * @param background 该平台图标的底色（动画色值唯一来源）
     */
    const handleSelectClick = (
        event: MouseEvent<HTMLButtonElement>,
        platform: string,
        selected: boolean,
        background: string,
    ) => {
        if (!selected) {
            const rect = event.currentTarget.getBoundingClientRect();
            beginSwitchRipple(platform, background, {
                x: rect.left + rect.width / 2,
                y: rect.top + rect.height / 2,
            });
        }
        onSelect(platform);
    };

    return (
        <>
            <div
                className={`platform-filter ${className ?? ""}`.trim()}
                ref={rowRef}
                role="group"
                aria-label={ariaLabel}
            >
                {logos.map(({ platform, background, ink, Logo }) => {
                    const disabledPlatform = disabled(platform);
                    const selected = !disabledPlatform && isSelected(platform);
                    const label = getPlatformLabel(platform, false);
                    /* tooltip 用原生 title：与 LiziAir 同款，不自绘浮层 */
                    const title =
                        disabledPlatform && disabledHint
                            ? `${label} · ${disabledHint}`
                            : label;

                    return (
                        <button
                            key={platform}
                            type="button"
                            className="platform-filter--item"
                            data-platform={platform}
                            data-selected={selected ? "true" : "false"}
                            data-logged-in={disabledPlatform ? "false" : "true"}
                            aria-pressed={selected}
                            /* 灰态仍可点（跳到登录），所以用 aria-disabled 而不是 disabled */
                            aria-disabled={disabledPlatform}
                            title={title}
                            style={
                                {
                                    "--i-bg": background,
                                    "--i-ink": ink,
                                } as CSSProperties
                            }
                            onClick={(event) => {
                                if (disabledPlatform) {
                                    onDisabledClick?.(platform);
                                    return;
                                }
                                handleSelectClick(event, platform, selected, background);
                            }}
                        >
                            <span className="platform-filter--tile">
                                {/* 图标自带底色，铺同色底后只剩字形 —— 68% 内缩由 CSS 给 */}
                                <Logo className="platform-filter--logo" aria-hidden="true" />
                            </span>
                        </button>
                    );
                })}
            </div>

            {/* 切换动画覆盖层：portal 到 body（图标条可能在滚动 / 变形容器里，见组件注释） */}
            <SwitchRippleLayer ring={ring} />
        </>
    );
}
/**
 * @file components/MarqueeText/index.tsx
 * @description 超长文本跑马灯：放得下就不动，放不下才整行向左无限滚动。
 *
 * ## 为什么抽成组件
 *
 * 播放条左侧的歌名与歌手名都需要「超出可视区后循环滚动」这套逻辑，两处的
 * 测量、复制内容、动画时长完全一样，抄两遍必然漂移。
 *
 * ## 只测一次、绝不多画一份
 *
 * - 内容宽度 ≤ 容器宽度：**只渲染一份内容、不加任何动画**（不留空转的死代码）；
 * - 内容宽度 > 容器宽度：再补一份 `aria-hidden` 的副本接在末尾，
 *   动画把整体左移「内容宽 + 间距」，第二份走完正好回到第一份的起点，
 *   视觉上首尾衔接、无缝循环。
 *
 * 测量走 `ResizeObserver`（容器与内容各观察一次）：窗口缩放、换歌、字体加载
 * 导致的宽度变化都会重新判断，不需要调用方传尺寸。
 *
 * 位移速度、间距、溢出判定都在 `./marquee` 的纯函数里算（可单测），
 * 所以越长的名字滚得越久、观感一致；鼠标悬停时由 CSS
 * `animation-play-state: paused` 暂停，方便读完被遮住的那一段。
 */

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
    computeMarqueeMetrics,
    MARQUEE_GAP,
    type IMarqueeMetrics,
} from "./marquee";
import "./index.scss";

export interface IMarqueeTextProps {
    /** 要滚动的文本（也可以是带交互的子节点，例如可点击的歌手名） */
    children: ReactNode;
    /** 追加到最外层的 class（调用方用它挂自己的容器样式） */
    className?: string;
    /** 鼠标悬停时暂停滚动，默认开 */
    pauseOnHover?: boolean;
}

/**
 * 超长文本跑马灯。
 *
 * @param props 组件属性
 * @returns 文本容器；放得下时就是一段普通文本
 */
export default function MarqueeText(props: IMarqueeTextProps) {
    const { children, className, pauseOnHover = true } = props;

    const containerRef = useRef<HTMLDivElement>(null);
    /** 第一份内容，用来量「文字实际需要多宽」 */
    const copyRef = useRef<HTMLSpanElement>(null);
    const [metrics, setMetrics] = useState<IMarqueeMetrics>({
        overflowing: false,
        distance: 0,
        duration: 0,
    });

    useEffect(() => {
        const container = containerRef.current;
        const copy = copyRef.current;
        if (!container || !copy) {
            return;
        }

        const measure = () => {
            const next = computeMarqueeMetrics(
                container.clientWidth,
                Math.ceil(copy.getBoundingClientRect().width),
            );

            // 参数不变时保留旧对象，避免 ResizeObserver 回调触发无意义的重渲染
            setMetrics((prev) =>
                prev.overflowing === next.overflowing &&
                prev.distance === next.distance &&
                prev.duration === next.duration
                    ? prev
                    : next,
            );
        };

        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(container);
        observer.observe(copy);
        return () => observer.disconnect();
    }, []);

    /**
     * 动画参数走 CSS 变量，keyframes 只写一次。
     *
     * `--marquee-gap` 与 JS 里的 `MARQUEE_GAP` 必须一致：间距既参与布局（两份内容的
     * `gap`），也参与位移距离（`distance`），两处对不上接缝就会跳一下。
     */
    const style = {
        "--marquee-gap": `${MARQUEE_GAP}px`,
        ...(metrics.overflowing
            ? {
                  "--marquee-distance": `${metrics.distance}px`,
                  "--marquee-duration": `${metrics.duration.toFixed(2)}s`,
              }
            : {}),
    } as CSSProperties;

    return (
        <div
            ref={containerRef}
            className={`marquee-text ${className ?? ""}`.trim()}
            data-marquee={metrics.overflowing}
            data-pause-on-hover={pauseOnHover}
            style={style}
        >
            <div className="marquee-text__inner">
                <span ref={copyRef} className="marquee-text__copy">
                    {children}
                </span>
                {metrics.overflowing ? (
                    /*
                     * 第二份只负责「接在末尾把循环补满」：对读屏与鼠标都隐藏，
                     * 否则同一行歌手名会被念两遍、点到副本上的链接也会重复触发。
                     */
                    <span className="marquee-text__copy" aria-hidden="true">
                        {children}
                    </span>
                ) : null}
            </div>
        </div>
    );
}
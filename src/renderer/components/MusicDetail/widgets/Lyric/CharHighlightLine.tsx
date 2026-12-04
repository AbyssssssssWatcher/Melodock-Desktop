/**
 * @file 逐字点亮的当前行
 *
 * 只有**当前行**用这个组件渲染（其它行保持原来的整段文本），
 * 所以每帧重渲染的成本只有一行 —— 100 行 × 30 字的组件化会直接把播放拖卡。
 *
 * 驱动方式：
 * - 播放进度来自 `trackPlayer` 的 `progressStore`，但 `audio.ontimeupdate` 只有 ~4Hz，
 *   直接用它的话逐字会「一跳一跳」；
 * - 所以在两次 store 更新之间用 `requestAnimationFrame` 做**线性外推**（最多外推 0.4s），
 *   store 一更新就重置基准，保证拖动进度条后立即对齐。
 */

import { memo, useEffect, useRef, useState } from "react";

import {
    computeCharFill,
    getCharStarts,
    resolveLineProgress,
} from "./char-highlight";

/** 已唱字的颜色（与当前行高亮色一致） */
const SUNG_COLOR = "var(--detailPrimary, var(--primaryColor))";
/** 未唱字的颜色（次级灰） */
const UNSUNG_COLOR = "rgba(255, 255, 255, 0.42)";
/** 外推上限（秒）：timeupdate 卡住时不能一路跑飞 */
const MAX_EXTRAPOLATE_SEC = 0.4;

export interface ICharHighlightLineProps {
    /** 行文本 */
    text: string;
    /** 本行起始时间（秒） */
    lineTime: number;
    /** 下一行起始时间（秒）；末行为 null */
    nextLineTime: number | null;
    /** 当前播放位置（秒，来自 progressStore，~4Hz） */
    currentTime: number;
    /** 是否正在播放（暂停时不外推，直接跟随 store） */
    playing: boolean;
    /**
     * 该行的逐字时间轴（毫秒相对行首），来自 QRC 等逐字歌词。
     * 不传 / 为空时按行时长均分推进（普通 LRC 的兜底效果）。
     */
    charStarts?: number[] | null;
}

/**
 * 在两次 store 更新之间做线性外推，得到「看起来连续」的播放位置。
 *
 * @param currentTime store 里的播放位置（秒）
 * @param playing 是否播放中
 */
function useSmoothTime(currentTime: number, playing: boolean): number {
    const [smooth, setSmooth] = useState(currentTime);
    const baseRef = useRef({ value: currentTime, at: performance.now() });

    // store 更新 / 拖动进度条 / 切行：立即重置基准并同步一次（保证「拖动后立即对齐」）
    useEffect(() => {
        baseRef.current = { value: currentTime, at: performance.now() };
        setSmooth(currentTime);
    }, [currentTime]);

    useEffect(() => {
        if (!playing) {
            // 暂停：不外推，避免时间继续往前走
            setSmooth(baseRef.current.value);
            return;
        }
        let raf = 0;
        let disposed = false;
        const tick = () => {
            if (disposed) {
                return;
            }
            const base = baseRef.current;
            const elapsed = Math.min((performance.now() - base.at) / 1000, MAX_EXTRAPOLATE_SEC);
            setSmooth(base.value + elapsed);
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => {
            disposed = true;
            cancelAnimationFrame(raf);
        };
    }, [playing, currentTime]);

    return smooth;
}

/**
 * 当前行的逐字点亮渲染。
 *
 * 效果：整行是一个**从左到右推进的渐变**（左亮右灰），边界随播放进度连续移动
 * —— 像进度条一样「一个字一个字被唱亮」，而不是整字突然变色。
 * 边界位置 = `(已唱字数 + 当前字内进度) / 总字数`，由 rAF 每帧更新，视觉上是连续的。
 *
 * 用 `background-clip: text` 而不是「每个字一个 span」：
 * 1. 更接近 QQ 音乐那种填充效果（字内也有左右渐变）；
 * 2. 一行只有一个节点，长歌词折行时也只有一个渐变，不会因为 span 太多掉帧。
 */
function CharHighlightLineInner(props: ICharHighlightLineProps) {
    const { text, lineTime, nextLineTime, currentTime, playing, charStarts } = props;
    const smoothTime = useSmoothTime(currentTime, playing);

    const progress = resolveLineProgress(smoothTime, lineTime, nextLineTime);
    const lineDurationMs = Math.max(
        ((nextLineTime ?? lineTime + 4) - lineTime) * 1000,
        350,
    );
    // 有 QRC 逐字时间轴就用真实的，没有就按行时长均分
    const fill = computeCharFill(
        text,
        progress,
        charStarts ?? getCharStarts({ lrc: text, time: lineTime }),
        lineDurationMs,
    );

    // 空行 / 超长行：退回整段渲染（父级样式已经处理好高亮色）
    if (!fill) {
        return <>{text}</>;
    }

    // 已唱比例：0 = 全灰，1 = 全亮
    const ratio = Math.min(1, Math.max(0, (fill.index + fill.frac) / fill.count));
    const stop = `${(ratio * 100).toFixed(2)}%`;

    return (
        <span
            style={{
                // 左（已唱）→ 右（未唱）的硬边界渐变，每帧移动边界就是「扫过去」的效果
                backgroundImage: `linear-gradient(90deg, ${SUNG_COLOR} ${stop}, ${UNSUNG_COLOR} ${stop})`,
                WebkitBackgroundClip: "text",
                backgroundClip: "text",
                color: "transparent",
            }}
        >
            {text}
        </span>
    );
}

const CharHighlightLine = memo(CharHighlightLineInner);

export default CharHighlightLine;

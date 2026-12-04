/**
 * @file renderer/components/MarqueeText/marquee.ts
 * @description 跑马灯的纯计算部分：从「容器宽度 + 内容宽度」推出要不要滚、滚多远、滚多久。
 *
 * 抽成纯函数的原因：组件里的 `ResizeObserver` 不好在单测里跑，而「多大算溢出、
 * 速度怎么换算成动画时长」恰恰是最容易写错、又最容易影响观感的两件事。
 */

/** 滚动速度（px/s）：30~40 区间取中值，既有明显移动又不至于看不清 */
export const MARQUEE_SPEED = 35;

/** 两份内容之间的空白（px）：留一点分界，否则循环接缝处两个名字会粘在一起 */
export const MARQUEE_GAP = 40;

/** 溢出容差（px）：亚像素取整会让宽度反复抖动，差 1px 以内当作没溢出 */
export const MARQUEE_OVERFLOW_TOLERANCE = 1;

export interface IMarqueeMetrics {
    /** 内容是否真的超出容器（决定要不要挂动画） */
    overflowing: boolean;
    /** 一整圈的位移距离 = 内容宽 + 间距 */
    distance: number;
    /** 一整圈耗时（秒），由距离与 {@link MARQUEE_SPEED} 换算 */
    duration: number;
}

/**
 * 计算跑马灯参数。
 *
 * @param available 容器可用宽度（px）
 * @param contentWidth 内容自然宽度（px）
 * @returns 是否溢出、位移距离与动画时长
 */
export function computeMarqueeMetrics(
    available: number,
    contentWidth: number,
): IMarqueeMetrics {
    // 测量完成前 / 容器还没挂载时 clientWidth 可能是 0，宽高也偶尔读到 NaN：
    // 一律按「没溢出」处理，避免一上来就滚一下再停。
    const safeAvailable = Number.isFinite(available) && available > 0 ? available : 0;
    const safeContent = Number.isFinite(contentWidth) && contentWidth > 0 ? contentWidth : 0;

    const overflowing =
        safeAvailable > 0 && safeContent - safeAvailable > MARQUEE_OVERFLOW_TOLERANCE;
    const distance = safeContent + MARQUEE_GAP;

    return {
        overflowing,
        distance,
        duration: distance / MARQUEE_SPEED,
    };
}
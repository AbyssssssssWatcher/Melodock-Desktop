/**
 * @file main/shuffle-size.ts
 * @description
 * 刷歌模式（2:3 竖屏）的**尺寸计算**，纯函数、不依赖 electron。
 *
 * ## 为什么要单独一个文件
 *
 * 窗口变形是「按当前显示器可用高度反推宽高」的算术，一旦算错就是
 * 「窗口比屏幕还高」或「比例不是 2:3」。把这几个数放在这里，
 * 单测可以在 node 里直接跑（`main/__tests__/shuffle-size.test.ts`），
 * 不用拉起 Electron。
 *
 * ## 为什么高度要减 80
 *
 * `workAreaSize.height` 已经扣掉了任务栏，但窗口是**无边框 + 可拖拽**的，
 * 用户还要留出一点余地让鼠标抓到上边缘去移动窗口；贴着上下边缘的窗口
 * 在 Windows 上很容易误触「拖到顶部 → 最大化」。留 80px 呼吸空间。
 */

/** 目标竖屏高度上限（对齐设计稿 750 × 1120） */
export const SHUFFLE_MAX_HEIGHT = 1120;

/** 目标竖屏高度下限：再小三个歌词行就挤在一起了 */
export const SHUFFLE_MIN_HEIGHT = 640;

/** 竖屏宽高比 = 2 / 3（宽度 / 高度） */
export const SHUFFLE_ASPECT_RATIO = 2 / 3;

/**
 * 屏幕高度预留量：上下各留一点，避免窗口贴死工作区边缘。
 */
export const SHUFFLE_HEIGHT_RESERVE = 80;

/**
 * 按显示器可用高度算竖屏窗口尺寸。
 *
 * - 高度夹在 `[640, 1120]`：太高放不下（1080p 屏可用高度约 1040），
 *   太小内容会挤；
 * - 宽度由 2/3 比例反算，**必须 `Math.round`** —— `setSize` 只接受整数，
 *   传浮点会被静默截断，之后 `setAspectRatio(w / h)` 就和真实尺寸对不上，
 *   用户一拖边框会看到比例跳一下。
 *
 * @param availableHeight 显示器工作区高度（`display.workAreaSize.height`）
 * @returns 目标宽高（整数，比例精确等于 2:3 或只差 1px 的取整误差）
 */
export function computeShuffleWindowSize(availableHeight: number): ICommon.ISize {
    const safeHeight = Number.isFinite(availableHeight)
        ? Math.round(availableHeight)
        : SHUFFLE_MIN_HEIGHT;
    const height = Math.min(
        SHUFFLE_MAX_HEIGHT,
        Math.max(SHUFFLE_MIN_HEIGHT, safeHeight - SHUFFLE_HEIGHT_RESERVE),
    );
    return {
        width: Math.max(1, Math.round(height * SHUFFLE_ASPECT_RATIO)),
        height,
    };
}

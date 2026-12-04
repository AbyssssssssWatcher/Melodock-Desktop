/**
 * @file main/window-animate.ts
 * @description
 * 窗口 bounds 的缓动动画（纯函数 + 一个 Electron 驱动器）。
 *
 * ## 为什么不用 `BrowserWindow.setBounds` 的 `animate` 参数
 *
 * 那个参数是 macOS 专有的（Windows / Linux 上被静默忽略），而项目主战场是
 * Windows。想要「窗口本身平滑地变形」就只能自己逐帧插值。
 *
 * ## 为什么时长 380ms
 *
 * 试出来的：短于 300ms 像闪一下，看不出是「变形」；长于 450ms 用户会开始等，
 * 而且这段时间里窗口不可拖（见 `setResizable(false)`），太久了显得卡。
 */

/** 动画时长（ms） */
export const WINDOW_ANIM_DURATION = 380;

/** 每帧间隔（ms），约 60fps */
export const WINDOW_ANIM_FRAME = 16;

/**
 * 动画总开关。
 *
 * 兜底用：如果某台机器上逐帧 `setBounds` 明显卡顿（视觉上是窗口一跳一跳），
 * 把它改成 `false` 就直接退回瞬变，不需要改任何调用点。
 */
export const WINDOW_ANIM_ENABLED = true;

/**
 * ease-out cubic。
 *
 * 前段快、后段慢：窗口「扑」地收过去再稳稳停住。
 * 用 `linear` 会显得机械，`ease-in` 则会先停顿一下再冲出去。
 *
 * @param t 归一化进度（0~1，超出范围会被 clamp）
 * @returns 缓动后的进度
 */
export function easeOutCubic(t: number): number {
    const p = Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0;
    return 1 - Math.pow(1 - p, 3);
}

/**
 * 在 from / to 之间按进度插值出一帧 bounds。
 *
 * 四个字段都要 `Math.round`：`setBounds` 只接受整数，传浮点会被静默截断，
 * 逐帧累积下来终点会差好几像素（而且 `setAspectRatio` 用的是整数宽高，
 * 差 1px 用户拖边框时就能看出比例跳一下）。
 *
 * @param from 起点 bounds
 * @param to 终点 bounds
 * @param progress 进度（0 = from，1 = to；超出范围会被 clamp）
 * @returns 这一帧的 bounds
 */
export function interpolateBounds(
    from: Electron.Rectangle,
    to: Electron.Rectangle,
    progress: number,
): Electron.Rectangle {
    const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
    const lerp = (start: number, end: number) =>
        Math.round(start + (end - start) * p);

    return {
        x: lerp(from.x, to.x),
        y: lerp(from.y, to.y),
        width: lerp(from.width, to.width),
        height: lerp(from.height, to.height),
    };
}

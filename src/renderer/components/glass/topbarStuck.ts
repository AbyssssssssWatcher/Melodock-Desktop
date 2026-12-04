/**
 * @file renderer/components/glass/topbarStuck.ts
 * @description 顶栏「浮起」状态机的纯逻辑（无 React、无 DOM，便于单测）。
 *
 * ## 顶栏玻璃真正的"灵魂"不是 blur 值
 * 参考实现（LiziAir `app.js:14481-14495`）里，顶栏滚动前是**完全透明的一条折射带**，
 * 内容从它后面滚过去时才"浮起来"：加 1px 下边线 + 投影 + 下沿 28px 暗部。
 * 没有这个状态机，任何 blur 都只是一条糊掉的横条 ——
 * 所以这里把阈值与滞回逻辑单独抽出来钉死。
 *
 * ## 为什么要滞回（hysteresis）
 * 如果「>24 浮起」和「<24 落回」用同一个阈值，停在 24px 附近时
 * 滚动条抖动一下就会来回闪（每次闪都伴随投影淡入淡出，非常刺眼）。
 * 参考实现的做法是：**下滑超过 24px 浮起，但要回到 6px 以内才落回**。
 */

/** 进入「浮起」态的下滑阈值（px） */
export const TOPBAR_STUCK_ENTER = 24;

/** 退出「浮起」态的回滚阈值（px）：比 {@link TOPBAR_STUCK_ENTER} 小，形成滞回带 */
export const TOPBAR_UNSTUCK_EXIT = 6;

/**
 * 根据当前滚动位置算出「下一次是否浮起」。
 *
 * 纯函数：同样的输入永远得到同样的输出，单测直接钉这里。
 *
 * @param prev 上一次的状态
 * @param scrollTop 当前滚动容器的 `scrollTop`（负值按 0 处理，macOS 橡皮筋会给出负数）
 * @returns 新的状态
 */
export function nextTopbarStuck(prev: boolean, scrollTop: number): boolean {
    const y = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
    return prev ? y >= TOPBAR_UNSTUCK_EXIT : y > TOPBAR_STUCK_ENTER;
}
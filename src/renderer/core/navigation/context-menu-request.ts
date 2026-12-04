/**
 * 「页面自己的右键菜单刚刚被打开」的瞬时标记。
 *
 * 为什么需要它：
 * MD 里大量元素通过 `onContextMenu` 打开自有菜单（歌曲行、歌单卡、歌词区…），
 * 这些 handler **都不会** 调 `preventDefault()`。全局右键返回的监听只靠
 * `event.defaultPrevented` 分不清「业务已经接管这一下」和「页面没处理」。
 *
 * `showContextMenu` / `showCustomContextMenu`（`components/ContextMenu`）是所有
 * 自有菜单的**唯一入口**，在这里打一个「坐标 + 时刻」，右键返回的监听就能认出
 * 「这一下已经被业务吃掉」而放行 —— 不必去改几十处业务组件。
 *
 * 注意：React 18 的事件监听挂在根容器上，冒泡顺序是「元素 handler → 根容器 →
 * window」，所以全局监听被调用时，标记一定已经写入。同一任务内时间差实际为 0。
 *
 * 纯内存标记，不落 localStorage：只对当前这一次右键有意义。
 */

/** 标记有效期（ms）。同一次右键的实际差值 ≈ 0，留 300ms 只是给慢机器的余量。 */
const MENU_REQUEST_TTL_MS = 300;

/** 坐标容差（px）。菜单收到的是 `e.clientX / e.clientY` 原值，理论上完全相等。 */
const MENU_REQUEST_TOLERANCE_PX = 4;

export interface IContextMenuRequest {
    x: number;
    y: number;
    /** 打开时刻（`Date.now()`） */
    at: number;
}

let lastRequest: IContextMenuRequest | null = null;

/**
 * 记录一次「业务自己打开了右键菜单」。
 *
 * @param x 菜单触发点的 clientX
 * @param y 菜单触发点的 clientY
 * @param at 打开时刻（默认取当前时间，单测可注入）
 */
export function markContextMenuRequest(x: number, y: number, at: number = Date.now()): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(at)) {
        return;
    }
    lastRequest = { x, y, at };
}

/** 最近一次业务右键菜单请求（调试用）。 */
export function getLastContextMenuRequest(): IContextMenuRequest | null {
    return lastRequest;
}

/** 清空标记（退出登录 / 切换页面等场景可主动调用，单测也用它隔离用例）。 */
export function resetContextMenuRequest(): void {
    lastRequest = null;
}

/**
 * 判断某个右键点是否就是「刚刚被业务打开菜单」的那一下。
 *
 * @param x 待判断的 clientX
 * @param y 待判断的 clientY
 * @param now 当前时刻
 * @param request 待比对的标记（默认取最近一次，单测可注入）
 */
export function isMenuRequestJustShown(
    x: number,
    y: number,
    now: number = Date.now(),
    request: IContextMenuRequest | null = lastRequest,
): boolean {
    if (!request) {
        return false;
    }
    const delta = now - request.at;
    // delta < 0：系统时钟回拨，方向不可信，直接当过期
    if (delta < 0 || delta > MENU_REQUEST_TTL_MS) {
        return false;
    }
    return (
        Math.abs(x - request.x) <= MENU_REQUEST_TOLERANCE_PX &&
        Math.abs(y - request.y) <= MENU_REQUEST_TOLERANCE_PX
    );
}
/**
 * @file main/window-manager/bounds-persist.ts
 * @description 「这条窗口几何能不能落盘」的**唯一裁决点**（纯函数，可离线单测）。
 *
 * ## 为什么要把守卫收敛成一个函数
 *
 * 缺陷 B（进出播放页后窗口缩成最小尺寸并贴到屏幕左上角）的成因是**写入了一条脏记录**。
 * 排查时发现「能不能写」散落在 `writeMainWindowBounds()` 里：刷歌模式一处、隐形边一处、
 * 全屏 / 最小化一处……每处都只挡自己知道的形态，于是新出现的脏形态（全屏退出还原成
 * 客户区几何）一路通行。
 *
 * 现在只留这一个裁决点，顺序即优先级：
 *
 * 1. **刷歌模式**：主窗口被临时改成 2:3 竖屏，写进去下次启动就是个放不大的竖窗；
 * 2. **最小化**：Windows 给的是屏幕外哨兵几何（`-25600` / 宽高 0）；
 * 3. **全屏**：`getBounds()` 是整屏矩形。判定同时看 **OS 状态**与**状态机**
 *    —— 主窗口是透明窗口，`isFullScreen()` 会撒谎（真机上进入全屏后仍返回 `false`），
 *    只信它会漏；
 * 4. **整屏矩形**：不依赖任何状态位的兜底，防「外部全屏 / 壁纸模式」绕过状态机；
 * 5. **几何清洗**：宽高 ≤ 0 / 非数字 / 最小化哨兵 / 小于最小尺寸 → 拒写；
 *    超出工作区 → 夹取。
 *
 * 任何一条命中就**不写**，并带上 `reason` 供日志说明 —— 「不写」比「写个猜的值」安全：
 * 下次启动用上一次的好值，用户顶多看到「窗口回到上次的位置」。
 */

import {
    isFullScreenSizedRect,
    sanitizeMainWindowBoundsRecord,
    type IMainWindowBoundsRecord,
} from "./main-window-bounds";

/** 裁决输入 */
export interface IBoundsPersistInput {
    /** 窗口此刻的几何（最大化时传 `getNormalBounds()`） */
    bounds: ICommon.IPoint & ICommon.ISize;
    /** 窗口此刻是否最大化 */
    maximized: boolean;
    /** `BrowserWindow.isMinimized()` */
    minimized: boolean;
    /** `BrowserWindow.isFullScreen()`（透明窗口上不可信，所以还要看下一项） */
    fullScreenByOs: boolean;
    /** 状态机：`isMainWindowFullscreenActive()` */
    fullScreenByState: boolean;
    /** 目标显示器**整屏**矩形（`display.bounds`，不是 workArea） */
    displayBounds: ICommon.IPoint & ICommon.ISize;
    /** 是否处于刷歌（竖屏）模式 */
    inShuffleMode?: boolean;
    /** 最小尺寸（默认 1120×700，见 `MAIN_WINDOW_MIN_SIZE`） */
    minSize?: ICommon.ISize;
    /** 工作区（`display.workArea`），用于夹取 */
    workArea: ICommon.IPoint & ICommon.ISize;
}

/** 裁决结果 */
export interface IBoundsPersistDecision {
    /** 是否允许落盘 */
    persist: boolean;
    /** 允许时的记录（已夹到 [最小尺寸, 工作区]） */
    record?: IMainWindowBoundsRecord;
    /** 拒绝 / 修正原因（写日志用） */
    reason?: string;
}

/**
 * 裁决一条几何能不能落盘、落盘时写成什么。
 *
 * @param input 窗口状态 + 几何 + 显示器信息
 * @returns 裁决结果
 */
export function decideMainWindowBoundsPersist(input: IBoundsPersistInput): IBoundsPersistDecision {
    if (input.inShuffleMode) {
        return { persist: false, reason: "刷歌模式下不落盘（下次写回的是原始 bounds）" };
    }
    if (input.minimized) {
        return { persist: false, reason: "最小化态（几何是屏幕外哨兵值）" };
    }
    if (input.fullScreenByOs || input.fullScreenByState) {
        return {
            persist: false,
            reason: input.fullScreenByState && !input.fullScreenByOs
                ? "全屏中（isFullScreen() 报 false，按状态机判定）"
                : "全屏中",
        };
    }
    if (isFullScreenSizedRect(input.bounds, input.displayBounds)) {
        return { persist: false, reason: "几何等于显示器整屏（全屏 / 壁纸模式残留）" };
    }
    const sanitized = sanitizeMainWindowBoundsRecord({
        bounds: input.bounds,
        maximized: input.maximized,
        workArea: input.workArea,
        minSize: input.minSize,
    });
    if (!sanitized.record) {
        return { persist: false, reason: sanitized.reason ?? "几何非法" };
    }
    return { persist: true, record: sanitized.record, reason: sanitized.reason };
}

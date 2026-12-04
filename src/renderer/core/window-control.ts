/**
 * @file renderer/core/window-control.ts
 * @description
 * 主窗口控制的**类型化封装**（渲染层唯一入口）。
 *
 * 为什么还要包一层：
 * - 页面里不该出现 `window["@main/window/control"]` 这种字符串下标，
 *   一旦 preload 改名（或扩展窗口 / 单测环境里没有这个桥）就只剩运行时报错；
 * - 统一吞掉「桥不存在 / IPC 抛错」，让调用方永远拿到一个确定的三态结果，
 *   不需要 try/catch，也不会因为最小化失败把页面搞崩。
 */

/** 最小化之后窗口去了哪里 */
export type MinimizeTarget = "taskbar" | "tray" | "none";

/**
 * 取 preload 注入的桥。
 *
 * @returns 桥对象；不在主窗口（或 preload 尚未注入）时返回 `null`
 */
function getBridge(): Window["@main/window/control"] | null {
    if (typeof window === "undefined") {
        return null;
    }
    return window["@main/window/control"] ?? null;
}

/**
 * 请求最小化主窗口；桥不可用时返回 `"none"`，绝不抛。
 *
 * 去处（任务栏 / 托盘）由主进程根据「任务栏有没有图标」自动判断，
 * 调用方只需要按返回值决定要不要给用户一句提示：
 * - `"taskbar"`：缩到任务栏，点任务栏图标就能回来（一般不用提示）
 * - `"tray"`：收进托盘，提示「已最小化到托盘，可从托盘图标恢复」更友好
 * - `"none"`：窗口不存在 / 当前环境没有这个桥（扩展窗口、测试），静默即可
 *
 * @returns 实际去了哪里
 */
export async function requestMinimizeMainWindow(): Promise<MinimizeTarget> {
    const bridge = getBridge();
    if (!bridge) {
        return "none";
    }
    try {
        const target = await bridge.minimize();
        if (target === "taskbar" || target === "tray") {
            return target;
        }
        // 主进程返回了预期外的值：按「什么都没发生」处理，避免调用方拿着脏值分支
        return "none";
    } catch {
        // IPC 没注册 / 主进程抛错：静默降级，最小化失败不值得打断用户
        return "none";
    }
}

/**
 * 最大化 / 还原主窗口。
 *
 * @returns 切换后的状态；桥不可用或出错时为 `null`
 */
export async function requestToggleMaximizeMainWindow(): Promise<boolean | null> {
    const bridge = getBridge();
    if (!bridge?.toggleMaximize) {
        return null;
    }
    try {
        return await bridge.toggleMaximize();
    } catch {
        return null;
    }
}

/**
 * 真全屏 / 窗口 切换。
 *
 * @returns 切换后的全屏状态；桥不可用或出错时为 `null`
 */
export async function requestToggleFullscreenMainWindow(): Promise<boolean | null> {
    const bridge = getBridge();
    if (!bridge?.toggleFullscreen) {
        return null;
    }
    try {
        return await bridge.toggleFullscreen();
    } catch {
        return null;
    }
}

/**
 * 关闭主窗口。
 *
 * 与点标题栏的关闭按钮完全同一条路径（主进程 `win.close()`），
 * 所以托盘常驻 / 播放状态落盘这些 `close` 钩子都会照常执行。
 *
 * @returns 是否真的发起了关闭
 */
export async function requestCloseMainWindow(): Promise<boolean> {
    const bridge = getBridge();
    if (!bridge?.close) {
        return false;
    }
    try {
        return await bridge.close();
    } catch {
        return false;
    }
}

/**
 * @file renderer/core/shuffle-window.ts
 * @description
 * 刷歌模式窗口变形的**类型化封装**（渲染层唯一入口）。
 *
 * 为什么还要包一层：
 * - 页面里不该出现 `window["@main/window/shuffle"]` 这种字符串下标，
 *   一旦 preload 改名（或扩展窗口里没有这个桥）就只有运行时报错；
 * - 统一处理「桥不存在 / IPC 抛错」，让调用方永远拿到 `boolean`，
 *   页面据此决定「继续切页面」还是「提示失败、留在原地」。
 */

/**
 * 取 preload 注入的桥。
 *
 * @returns 桥对象；不在主窗口（或 preload 尚未注入）时返回 `null`
 */
function getBridge(): Window["@main/window/shuffle"] | null {
    if (typeof window === "undefined") {
        return null;
    }
    return window["@main/window/shuffle"] ?? null;
}

/**
 * 请求主进程把窗口变成 2:3 竖屏并锁定比例。
 *
 * @returns 主进程是否变形成功
 */
export async function requestEnterShuffleWindow(): Promise<boolean> {
    const bridge = getBridge();
    if (!bridge) {
        return false;
    }
    try {
        return await bridge.enter();
    } catch {
        // IPC 没注册 / 主进程抛错：一律当「没成功」，调用方退回普通布局
        return false;
    }
}

/**
 * 请求主进程还原进入刷歌前的窗口尺寸与位置。
 *
 * @returns 主进程是否还原成功
 */
export async function requestExitShuffleWindow(): Promise<boolean> {
    const bridge = getBridge();
    if (!bridge) {
        return false;
    }
    try {
        return await bridge.exit();
    } catch {
        // 同上：还原失败由调用方提示用户手动调窗口
        return false;
    }
}

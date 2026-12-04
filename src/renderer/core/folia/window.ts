/**
 * @file renderer/core/folia/window.ts
 * @description
 * Folia 独立窗口 IPC 的**类型化封装**（渲染层唯一入口）。
 *
 * 为什么包一层：页面里不该出现 `window["@main/folia/window"]` 这种字符串下标，
 * 桥不存在 / IPC 没注册时只会在运行时炸；统一吞掉异常后，三个 F 入口
 * 只需要 `void requestOpenFoliaWindow()`，不需要各自 try/catch。
 */

/** 打开结果（与 preload 桥的返回结构对齐） */
export interface IFoliaOpenResult {
    /** 本次是否新建了窗口；`false` = 复用了已有窗口并 focus */
    created: boolean;
    /** 本次采用的默认尺寸 */
    size: {
        width: number;
        height: number;
        maximized: boolean;
    };
}

/**
 * 取 preload 注入的桥。
 *
 * @returns 桥对象；不在桌面环境 / 桥尚未注入时返回 `null`
 */
function getBridge(): Window["@main/folia/window"] | null {
    if (typeof window === "undefined") {
        return null;
    }
    return window["@main/folia/window"] ?? null;
}

/**
 * 打开（或唤醒）Folia 独立窗口。
 *
 * 默认尺寸由主进程按主窗口当前尺寸计算（刷歌竖屏模式会先还原），
 * 渲染层**不传任何尺寸参数** —— 避免「页面拿到的主窗口尺寸」和
 * 「主进程真正建窗时的尺寸」因时间差不一致。
 *
 * @returns 打开结果；桥不可用 / 失败时返回 `null`（静默降级）
 */
export async function requestOpenFoliaWindow(): Promise<IFoliaOpenResult | null> {
    const bridge = getBridge();
    if (!bridge) {
        return null;
    }
    try {
        return await bridge.open();
    } catch {
        // IPC 未注册（主进程改动需重启应用）/ 主进程抛错：不让点 F 把页面搞崩
        return null;
    }
}

/** 关闭 Folia 独立窗口（工具条「关闭」按钮）；失败静默 */
export async function requestCloseFoliaWindow(): Promise<void> {
    const bridge = getBridge();
    if (!bridge) {
        return;
    }
    try {
        await bridge.close();
    } catch {
        // 窗口已经被系统关掉时 IPC 可能抛，忽略即可
    }
}

/**
 * 切换 Folia 独立窗口全屏（工具条按钮 / F11）。
 *
 * @returns 切换后是否全屏；桥不可用 / 失败时返回 `false`
 */
export async function requestToggleFoliaFullscreen(): Promise<boolean> {
    const bridge = getBridge();
    if (!bridge) {
        return false;
    }
    try {
        return await bridge.toggleFullscreen();
    } catch {
        return false;
    }
}

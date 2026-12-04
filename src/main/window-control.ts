/**
 * @file main/window-control.ts
 * @description
 * 主窗口的「最小化」语义收敛点：**按任务栏当前状态自动决定去任务栏还是去托盘**。
 *
 * ## 为什么不复用 `@shared/utils/min-main-window`
 *
 * 那条通道（`src/shared/utils/main.ts`）的语义是「调用方自己决定」：
 * 参数 `{ skipTaskBar: true }` 表示收进托盘，`false` 表示最小化到任务栏。
 * 判断权在渲染层，可渲染层根本不知道主窗口此刻在不在任务栏 ——
 * Electron 25 没有 `isSkipTaskbar()` getter，`setSkipTaskbar()` 是单向的。
 *
 * 用户要的行为是「有任务栏图标就最小化到任务栏，没有就收进托盘」，
 * 而这个信息只有主进程自己维护的影子状态知道（见
 * `WindowManager.mainWindowOnTaskbar` 的注释）。所以这里新开一条通道，
 * 把判断收敛在主进程：渲染层只说「我要最小化」，不关心 skipTaskbar。
 *
 * ## 两种结果的用户可见差异
 *
 * - `taskbar`：窗口缩到任务栏，点任务栏图标即可回来；
 * - `tray`：窗口隐藏并从任务栏移除（音视频不会停 —— 托盘常驻，主进程继续跑），
 *   用户从托盘菜单 / 托盘双击 / 全局快捷键恢复。
 *
 * 返回值告诉渲染层「实际去了哪里」，页面可以据此提示用户，例如
 * 「已最小化到托盘，可从托盘图标恢复」。
 */

import { BrowserWindow, ipcMain } from "electron";
import logger from "@shared/logger/main";
import { WindowManager } from "@main/window-manager";
import { toggleMainWindowFullscreen } from "@main/window-fullscreen";

/** 窗口控制通道（preload 里逐字复制，不要依赖跨进程 import） */
export const WINDOW_CONTROL_CHANNELS = {
    minimize: "@main/window/minimize-main",
    toggleMaximize: "@main/window/toggle-maximize-main",
    toggleFullscreen: "@main/window/toggle-fullscreen-main",
    close: "@main/window/close-main",
} as const;

/** 最小化之后窗口去了哪里 */
export type MinimizeTarget = "taskbar" | "tray" | "none";

/**
 * 最小化主窗口，去处由任务栏可见性决定。
 *
 * - 任务栏有图标 → `minimize()`（留在任务栏，用户点图标即可恢复）
 * - 任务栏没图标（此前被藏进托盘）→ `hide() + setSkipTaskbar(true)`（继续待在托盘）
 *
 * 幂等且不抛错：窗口已被销毁时返回 `"none"`。
 *
 * @param win 主窗口（可能为 `null`：窗口尚未创建 / 已销毁）
 * @returns 实际去了哪里；`"none"` 表示什么都没做（窗口不存在）
 */
export function minimizeMainWindow(win: BrowserWindow | null): MinimizeTarget {
    if (!win || win.isDestroyed()) {
        return "none";
    }

    if (WindowManager.isMainWindowOnTaskbar()) {
        /**
         * 已经最小化的窗口再 `minimize()` 是空操作，不需要额外判断；
         * 最大化状态下 `minimize()` 也正常生效（恢复时回到最大化）。
         */
        win.minimize();
        return "taskbar";
    }

    // 任务栏没有图标：窗口本来就在托盘里，再「最小化」只能继续往托盘收，
    // 顺带把 skipTaskbar 锁在 true（某些系统上 hide/show 后会短暂回到任务栏）
    win.hide();
    try {
        win.setSkipTaskbar(true);
    } catch (error) {
        // 窗口正在销毁时调用会抛；这不影响「已经不可见」的结果，不能让它冒泡到 IPC
        logger.logError("window-control", error as Error);
    }
    WindowManager.setMainWindowOnTaskbar(false);
    return "tray";
}

/**
 * 注册窗口控制 IPC。
 *
 * 用 `invoke / handle`（而不是 `send`）：渲染层需要知道「到底去任务栏还是托盘」，
 * 才能给用户正确的提示文案。
 *
 * @param getMainWindow 取主窗口（注入而不是直接 import 单例，避免循环依赖与拿到过期引用）
 */
export function setupWindowControlIpc(getMainWindow: () => BrowserWindow | null): void {
    ipcMain.handle(WINDOW_CONTROL_CHANNELS.minimize, (): MinimizeTarget => {
        try {
            const target = minimizeMainWindow(getMainWindow());
            if (target === "none") {
                logger.logError(
                    "window-control",
                    new Error("主窗口不存在或已销毁，无法最小化"),
                );
            }
            return target;
        } catch (error) {
            logger.logError("window-control", error as Error);
            return "none";
        }
    });

    logger.logInfo("[window-control] IPC 已注册");
}

/**
 * 在最大化与还原之间切换主窗口。
 *
 * 无边框窗口（本应用是 `frame: false`）调 `maximize()` 走的是工作区最大化 ——
 * 与系统标题栏双击的行为一致，不会盖住任务栏。
 *
 * @param win 主窗口（可能为 `null`）
 * @returns 切换后的状态；窗口不存在时为 `null`
 */
export function toggleMaximizeMainWindow(win: BrowserWindow | null): boolean | null {
    if (!win || win.isDestroyed()) {
        return null;
    }
    if (win.isMaximized()) {
        win.unmaximize();
    } else {
        win.maximize();
    }
    return win.isMaximized();
}

/**
 * 在真全屏与窗口之间切换主窗口。
 *
 * 用 `setFullScreen` 而不是渲染层的 `requestFullscreen()`：后者只吃掉网页那一块，
 * 无边框窗口本来就已经铺满，看不出区别；前者才是用户按 F11 期待的效果。
 *
 * ⚠️ **不能用 `!win.isFullScreen()` 当判断依据**（这正是「点第二次没反应」的根因）：
 * - Windows 上 `setFullScreen` 是异步的，状态过渡期间 `isFullScreen()` 可能还是旧值；
 * - 透明窗口上更极端：真机实测进入全屏后 `isFullScreen()` 仍返回 `false`。
 *
 * 真正的实现是 {@link toggleMainWindowFullscreen} 里的状态机：第一次点击记录
 * 「进入前 bounds + 是否最大化」，第二次点击退出后**还原成进入前的几何**，
 * 而不是停在 Windows 默认还原出来的最大化态。
 *
 * @param win 主窗口（可能为 `null`）
 * @returns 切换后的逻辑全屏状态；窗口不存在时为 `null`
 */
export function toggleFullscreenMainWindow(win: BrowserWindow | null): boolean | null {
    return toggleMainWindowFullscreen(win);
}

/**
 * 关闭主窗口。
 *
 * 走 `close()` 而不是 `destroy()`：让 `close` 事件照常跑（托盘常驻、播放状态落盘
 * 都挂在那里），行为与点标题栏的关闭按钮一致。
 *
 * @param win 主窗口（可能为 `null`）
 * @returns 是否真的发起了关闭
 */
export function closeMainWindow(win: BrowserWindow | null): boolean {
    if (!win || win.isDestroyed()) {
        return false;
    }
    win.close();
    return true;
}

/**
 * 注册 Folia 模式顶部条用到的其余窗口动作（最大化 / 全屏 / 关闭）。
 *
 * 与最小化分开一个函数：最小化那条要处理「去任务栏还是托盘」，
 * 这三条是直通，代码上没必要混在一起读。
 *
 * @param getMainWindow 取主窗口
 */
export function setupWindowChromeIpc(getMainWindow: () => BrowserWindow | null): void {
    const guard = <T>(run: (win: BrowserWindow | null) => T, fallback: T): T => {
        try {
            return run(getMainWindow());
        } catch (error) {
            logger.logError("window-control", error as Error);
            return fallback;
        }
    };

    ipcMain.handle(WINDOW_CONTROL_CHANNELS.toggleMaximize, () => guard(toggleMaximizeMainWindow, null));
    ipcMain.handle(WINDOW_CONTROL_CHANNELS.toggleFullscreen, () => guard(toggleFullscreenMainWindow, null));
    ipcMain.handle(WINDOW_CONTROL_CHANNELS.close, () => guard(closeMainWindow, false));

    logger.logInfo("[window-control] 窗口 chrome IPC 已注册");
}

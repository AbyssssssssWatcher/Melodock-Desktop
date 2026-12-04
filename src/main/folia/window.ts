/**
 * @file main/folia/window.ts
 * @description
 * Folia 独立窗口的**主进程编排**与 IPC 注册。
 *
 * 窗口实例本身由 `WindowManager` 持有（和其它窗口同一套单例 / 清理 / 事件广播），
 * 本文件只做两件事：
 * 1. 在开窗口前把主窗口尺寸解析出来（含「刷歌还原」这道兜底）；
 * 2. 把渲染层的 open / close / toggle-fullscreen 请求转成对 WindowManager 的调用。
 *
 * ## 尺寸口径
 *
 * 直接取主窗口 `getSize()` 原值，**不读 `screen`、不夹取工作区、不换算 DPI**。
 * 高 DPI / 副屏 / 主窗口比屏幕大这些场景都必须原样照抄，详见
 * `window-policy.ts` 文件头的硬口径与 Known Issue。
 *
 * ## 为什么用注入 getter 而不是直接 import window-manager
 *
 * `WindowManager` 已经 import 了 `@main/shuffle-window`；这里再反向 import 会让
 * folia ↔ window-manager ↔ shuffle-window 形成潜在环。沿 `setupShuffleWindowIpc`
 * 的先例把依赖做成 `IFoliaWindowController` 由 `main/index.ts` 注入，
 * 既没有循环依赖，也让这几个 handler 能拿桩对象离线测。
 *
 * ## window-all-closed
 *
 * 不注册也不改写任何 `app` 级窗口事件：Folia 窗口是普通 BrowserWindow，
 * 关闭它不会触发 `window-all-closed`（主窗口仍在，或已按设置收进托盘），
 * 全部窗口真的关掉时仍按 `main/index.ts` 原有逻辑退出，行为不变。
 */

import { BrowserWindow, ipcMain } from "electron";
import logger from "@shared/logger/main";
import { exitShuffleMode, isShuffleMode } from "@main/shuffle-window";
import {
    FOLIA_WINDOW_IPC_CHANNELS,
    computeFoliaWindowSize,
    resolveFoliaWindowSizeFrom,
    type IFoliaWindowSize,
} from "./window-policy";

/**
 * 窗口能力的注入接口。
 *
 * @remarks 由 `main/index.ts` 用 `windowManager` 实例填好；`getMainWindow`
 * 保持惰性（每次调用时才取值），避免启动时主窗口还没创建就拿到 null。
 */
export interface IFoliaWindowController {
    getMainWindow: () => BrowserWindow | null;
    showFoliaWindow: (size: IFoliaWindowSize) => { created: boolean };
    closeFoliaWindow: () => void;
    toggleFoliaFullscreen: () => boolean;
}

/** 打开结果（渲染层目前只用来记日志 / 排错） */
export interface IFoliaOpenResult {
    /** `true` = 本次新建；`false` = 复用了已有窗口并 focus */
    created: boolean;
    /** 本次采用的默认尺寸 */
    size: IFoliaWindowSize;
}

/** 主窗口不可用时的兜底尺寸 */
function fallbackSize(): IFoliaWindowSize {
    return computeFoliaWindowSize({ width: 0, height: 0, maximized: false });
}

/**
 * 读取主窗口当前尺寸，得到 Folia 窗口的默认尺寸。
 *
 * 尺寸就是 `mainWindow.getSize()` 的原值（不夹取、不换算）；只有主窗口不存在 /
 * 已销毁 / 读到异常值时才由 `computeFoliaWindowSize` 回落默认 1050×700。
 *
 * 刷歌模式下（`isShuffleMode()` 仍为 true，即还原**尚未开始**）会先
 * `await exitShuffleMode()` 再读尺寸。注意 `exitShuffleMode()` 在动画开始前
 * 就清空了 snapshot，动画途中 `isShuffleMode()` 已是 false —— 那段窗口的
 * 顺序保证在**渲染层** `stopShuffleMode()` 的 await（已真机验证），本函数只
 * 兜住「还原尚未开始」这一种情形，不修改核心窗口逻辑。
 *
 * @param mainWindow 主窗口（可能为 null / 已销毁）
 * @returns 默认尺寸
 */
export async function resolveFoliaWindowSize(
    mainWindow: BrowserWindow | null,
): Promise<IFoliaWindowSize> {
    if (!mainWindow || mainWindow.isDestroyed()) {
        return fallbackSize();
    }

    return resolveFoliaWindowSizeFrom({
        isShuffleMode: () => isShuffleMode(),
        exitShuffleMode: () => exitShuffleMode(mainWindow),
        readSize: () => {
            if (mainWindow.isDestroyed()) {
                return { width: 0, height: 0, maximized: false };
            }
            const [width, height] = mainWindow.getSize();
            return { width, height, maximized: mainWindow.isMaximized() };
        },
    });
}

/**
 * 注册 Folia 独立窗口的 IPC（app ready 之后调用）。
 *
 * 三个通道都走 `invoke / handle`：渲染层要能知道「窗口到底开没开 / 全屏切没切成」，
 * 用 `send` 的话失败只能靠猜。
 *
 * @param controller 注入的窗口能力
 */
export function setupFoliaWindowIpc(controller: IFoliaWindowController): void {
    ipcMain.handle(
        FOLIA_WINDOW_IPC_CHANNELS.open,
        async (): Promise<IFoliaOpenResult> => {
            try {
                const size = await resolveFoliaWindowSize(controller.getMainWindow());
                const { created } = controller.showFoliaWindow(size);
                return { created, size };
            } catch (error) {
                // 刷歌还原 / 取尺寸抛错：仍用兜底尺寸把窗口开出来，
                // 绝不能拿竖屏尺寸建窗，也不能让「点 F 没反应」。
                logger.logError("[folia-window] 取默认尺寸失败，改用兜底尺寸", error as Error);
                const size = fallbackSize();
                try {
                    const { created } = controller.showFoliaWindow(size);
                    return { created, size };
                } catch (openError) {
                    logger.logError("[folia-window] 打开 Folia 窗口失败", openError as Error);
                    return { created: false, size };
                }
            }
        },
    );

    ipcMain.handle(FOLIA_WINDOW_IPC_CHANNELS.close, (): void => {
        try {
            controller.closeFoliaWindow();
        } catch (error) {
            logger.logError("[folia-window] 关闭 Folia 窗口失败", error as Error);
        }
    });

    ipcMain.handle(FOLIA_WINDOW_IPC_CHANNELS.toggleFullscreen, (): boolean => {
        try {
            return controller.toggleFoliaFullscreen();
        } catch (error) {
            logger.logError("[folia-window] 切换全屏失败", error as Error);
            return false;
        }
    });

    logger.logInfo("[folia-window] IPC 已注册");
}

import { ipcMain } from "electron";
import windowManager from "@main/window-manager";
import logger from "@shared/logger/main";

/**
 * 皮肤设置窗口的 IPC 入口。
 *
 * 窗口本身由 WindowManager 持有（单例、可复用），这里只负责把渲染进程的
 * 「打开 / 关闭」请求转过去。
 */
export function setupSkinWindowIpc() {
    logger.logInfo("[skin-window] IPC 已注册");
    ipcMain.on("@shared/skin-window/open", () => {
        logger.logInfo("[skin-window] 收到打开请求");
        try {
            windowManager.showSkinWindow();
            logger.logInfo("[skin-window] 窗口已显示");
        } catch (e) {
            logger.logError("[skin-window] 打开失败", e as Error);
        }
    });

    ipcMain.on("@shared/skin-window/close", () => {
        windowManager.closeSkinWindow();
    });
}

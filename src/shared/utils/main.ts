import { app, BrowserWindow, dialog, ipcMain, screen, shell } from "electron";
import { IWindowManager } from "@/types/main/window-manager";
import fs from "fs/promises";
import { appUpdateSources } from "@/common/constant";
import axios from "axios";
import { compare } from "compare-versions";
// 只为了同步主窗口「是否在任务栏」的影子状态（Electron 没有 isSkipTaskbar() getter）。
// 无循环依赖：`@main/window-manager` 不 import 本模块（本模块只被 `@main/index.ts` 引用）。
import { WindowManager } from "@main/window-manager";
import {
    restoreShuffleAspectRatio,
    suspendShuffleAspectRatio,
} from "@main/shuffle-window";
/**
 * 全屏必须走主进程的状态机（带「进入前几何」快照）。
 *
 * 直接调 `setFullScreen(false)` 在本项目的无边框 + 透明主窗口上有真机 bug：
 * Windows 会把窗口还原成**客户区几何**（1120×700 的窗口变成 1069×649 @ (0,0)），
 * 而且这个几何会被窗口持久化写进配置 —— 表现就是「退出播放页后窗口缩到最小
 * 并跑到屏幕左上角」，重启后继续复现。状态机退出时会按快照精确 `setBounds`。
 */
import { applyMainWindowFullscreen } from "@main/window-fullscreen";

class Utils {
    private windowManager: IWindowManager;

    public setup(windowManager: IWindowManager) {
        this.windowManager = windowManager;

        this.setupAppUtil();
        this.setupWindowUtil();
        this.setupShellUtil();
        this.setupDialogUtil();

        // 全屏状态要同步到渲染层：界面据此决定右上角显示哪些按钮。
        // 注意：这里不能取 `windowManager.mainWindow`——setup 执行时主窗口还没创建，
        // 之后创建的窗口用 app 事件兜住。
        app.on("browser-window-created", (_event, win) => {
            const notify = (fullScreen: boolean) => {
                win.webContents.send("@shared/utils/fullscreen-changed", fullScreen);
            };
            win.on("enter-full-screen", () => notify(true));
            win.on("leave-full-screen", () => notify(false));
            win.on("maximize", () => {
                win.webContents.send("@shared/utils/maximize-changed", true);
            });
            win.on("unmaximize", () => {
                win.webContents.send("@shared/utils/maximize-changed", false);
            });
        });
    }


    private setupAppUtil() {
        ipcMain.on("@shared/utils/exit-app", () => {
            app.exit(0);
        });

        ipcMain.handle("@shared/utils/app-get-path", (_, pathName) => {
            return app.getPath(pathName);
        });

        ipcMain.handle("@shared/utils/check-update", async () => {
            const currentVersion = app.getVersion();
            const updateInfo: ICommon.IUpdateInfo = {
                version: currentVersion,
            };
            for (let i = 0; i < appUpdateSources.length; ++i) {
                try {
                    const rawInfo = (await axios.get(appUpdateSources[i])).data;
                    if (compare(rawInfo.version, currentVersion, ">")) {
                        updateInfo.update = rawInfo;
                        return updateInfo;
                    }
                } catch {
                    // pass
                }
            }
            return updateInfo;
        });

        ipcMain.on("@shared/utils/clear-cache", () => {
            const mainWindow = this.windowManager.mainWindow;
            if (mainWindow) {
                mainWindow.webContents.session.clearCache?.();
            }
        });

        ipcMain.handle("@shared/utils/get-cache-size", async () => {
            const mainWindow = this.windowManager.mainWindow;
            if (mainWindow) {
                return mainWindow.webContents.session.getCacheSize?.();
            }
            return NaN;
        });
    }

    private setupWindowUtil() {
        ipcMain.on("@shared/utils/min-main-window", (_, { skipTaskBar }) => {
            const mainWindow = this.windowManager.mainWindow;
            if (mainWindow) {
                if (skipTaskBar) {
                    mainWindow.hide();
                    mainWindow.setSkipTaskbar(true);
                    // 同步影子状态：主窗口已移出任务栏（否则「最小化」按钮会误判）
                    WindowManager.setMainWindowOnTaskbar(false);
                } else {
                    mainWindow.minimize();
                }
            }
        });

        ipcMain.on("@shared/utils/show-main-window", () => {
            this.windowManager.showMainWindow();
        });

        ipcMain.on("@shared/utils/set-lyric-window", (_, enabled) => {
            if (enabled) {
                this.windowManager.showLyricWindow();
            } else {
                this.windowManager.closeLyricWindow();
            }
        });

        ipcMain.on("@shared/utils/set-minimode-window", (_, enabled) => {
            if (enabled) {
                this.windowManager.showMiniModeWindow();
            } else {
                this.windowManager.closeMiniModeWindow();
            }
        });


        ipcMain.on("@shared/utils/ignore-mouse-event", (evt, ignore) => {
            const targetWindow = BrowserWindow.fromWebContents(evt.sender);
            if (!targetWindow) {
                return;
            }
            targetWindow.setIgnoreMouseEvents(ignore, {
                forward: true,
            });
        });

        ipcMain.on("@shared/utils/toggle-maximize-main-window", () => {
            const mainWindow = this.windowManager.mainWindow;

            if (mainWindow) {
                if (mainWindow.isMaximized()) {
                    mainWindow.unmaximize();
                } else {
                    mainWindow.maximize();
                }
            }
        });

        /**
         * JS 拖动窗口。
         *
         * 为什么不用 `-webkit-app-region: drag`：
         * 那个机制会让 Electron 接管整块区域的鼠标事件，
         * 落在同一区域的按钮 hover / click 会不稳定（闪、点不中）。
         * 这里改成渲染层按下时通知主进程，主进程按屏幕光标位置
         * 定时移动窗口——只在按下/松开各跨一次进程，移动全在主进程完成。
         */
        let dragTimer: ReturnType<typeof setInterval> | null = null;
        let dragOffset = { x: 0, y: 0 };
        /** 正在被拖的窗口（结束时要把比例锁还回去） */
        let dragWindow: BrowserWindow | null = null;
        /** 拖拽开始时是否临时解锁了刷歌的 2:3 比例 */
        let dragAspectSuspended = false;

        const stopDrag = () => {
            if (dragTimer) {
                clearInterval(dragTimer);
                dragTimer = null;
            }
            if (dragWindow) {
                if (!dragWindow.isDestroyed()) {
                    restoreShuffleAspectRatio(dragWindow, dragAspectSuspended);
                }
                dragWindow = null;
            }
            dragAspectSuspended = false;
        };

        ipcMain.on("@shared/utils/window-drag-start", (evt) => {
            const win = BrowserWindow.fromWebContents(evt.sender);
            if (!win) {
                return;
            }
            const cursor = screen.getCursorScreenPoint();
            /**
             * 拖拽全程钉住**尺寸**，只改 x / y。
             *
             * ⚠️ 不能用 `win.setPosition()`：刷歌窗口锁了 2:3 的 `setAspectRatio`，
             * Electron 25 在 Windows 上对「只改位置」的 SetWindowPos 会走一遍比例校正，
             * 每 16ms 叠加一次宽度（实测 752 → 4575 只花了 4 秒，窗口会失控地横向膨胀）。
             * 把拖拽开始时的宽高显式带进 `setBounds`，比例校正没有可叠加的量，窗口才稳。
             *
             * 另外还要在拖拽期间**临时解锁比例**（结束再锁回去）：只带宽高仍有极少数
             * 时候会被系统的比例校正插一手，解锁后 `setBounds` 才是纯位移。
             */
            const bounds = win.getBounds();
            dragOffset = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };

            stopDrag();
            dragWindow = win;
            dragAspectSuspended = suspendShuffleAspectRatio(win);
            dragTimer = setInterval(() => {
                if (win.isDestroyed()) {
                    stopDrag();
                    return;
                }
                const point = screen.getCursorScreenPoint();
                win.setBounds({
                    x: point.x - dragOffset.x,
                    y: point.y - dragOffset.y,
                    width: bounds.width,
                    height: bounds.height,
                });
            }, 16);
        });

        ipcMain.on("@shared/utils/window-drag-end", () => {
            stopDrag();
        });

        ipcMain.on("@shared/utils/set-main-window-fullscreen", (evt, enabled: boolean) => {
            // 用事件来源窗口，比取 windowManager.mainWindow 更直接，
            // 也不会因为时机问题拿到 undefined
            const target = BrowserWindow.fromWebContents(evt.sender);
            if (target) {
                /**
                 * **不要**在这里直接 `target.setFullScreen(Boolean(enabled))`。
                 *
                 * 那条路没有「进入前几何」的快照，退出时完全依赖 Windows 自己的还原，
                 * 而本项目的无边框 + 透明主窗口会被还原成客户区几何（见文件顶部
                 * `applyMainWindowFullscreen` 的说明）。播放页「进入 / 退出」每次都调
                 * 这条通道，所以它就是「窗口回弹到最小尺寸并贴左上角」的入口。
                 */
                applyMainWindowFullscreen(target, Boolean(enabled));
            }
        });

        ipcMain.on("@shared/utils/toggle-main-window-visible", () => {
            const mainWindow = this.windowManager.mainWindow;

            if (mainWindow.isMinimized() || !mainWindow.isVisible()) {
                mainWindow.show();
            } else {
                mainWindow.hide();
                mainWindow.setSkipTaskbar(true);
                // 同步影子状态：主窗口已移出任务栏
                WindowManager.setMainWindowOnTaskbar(false);
            }
        });

    }

    private setupShellUtil() {
        ipcMain.on("@shared/utils/open-url", (_, url) => {
            shell.openExternal(url);
        });

        ipcMain.on("@shared/utils/open-path", (_, path) => {
            shell.openPath(path);
        });

        ipcMain.handle("@shared/utils/show-item-in-folder", async (_, path) => {
            try {
                await fs.stat(path);
                shell.showItemInFolder(path);
                return true;
            } catch {
                return false;
            }
        });
    }

    private setupDialogUtil() {
        ipcMain.handle("@shared/utils/show-open-dialog", async (_, options) => {
            const mainWindow = this.windowManager.mainWindow;
            if (!mainWindow) {
                throw new Error("Invalid Window");
            }
            return dialog.showOpenDialog(options);
        });

        ipcMain.handle("@shared/utils/show-save-dialog", async (_, options) => {
            const mainWindow = this.windowManager.mainWindow;
            if (!mainWindow) {
                throw new Error("Invalid Window");
            }
            return dialog.showSaveDialog(options);
        });
    }

}


export default new Utils();

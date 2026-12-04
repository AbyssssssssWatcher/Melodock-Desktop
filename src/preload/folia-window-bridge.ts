/**
 * @file preload/folia-window-bridge.ts
 * @description
 * `@main/folia/window` 控制桥的**唯一定义**。
 *
 * 主窗口（`src/preload/index.ts`）和 Folia 独立窗口（`src/preload/folia-window.ts`）
 * 都要用它：前者点 F 调 `open()`，后者工具条调 `close()` / `toggleFullscreen()`。
 * 抽成一份是为了让通道名只有一处字面量，不会哪天改了一边忘另一边。
 *
 * 通道名与 `@main/folia/window-policy` 的 `FOLIA_WINDOW_IPC_CHANNELS` **逐字一致**
 * （preload 独立打包，不跨进程 import 主进程模块）。
 */

import { contextBridge, ipcRenderer } from "electron";

const CHANNELS = {
    open: "@main/folia/open-window",
    close: "@main/folia/close-window",
    toggleFullscreen: "@main/folia/toggle-fullscreen",
} as const;

/** 打开结果（与主进程 `IFoliaOpenResult` 对齐，本地声明避免跨进程 import） */
interface IFoliaOpenResult {
    created: boolean;
    size: {
        width: number;
        height: number;
        maximized: boolean;
    };
}

const mod = {
    /**
     * 打开（或唤醒）Folia 独立窗口。
     *
     * @returns 是否新建、以及本次采用的默认尺寸
     */
    open: (): Promise<IFoliaOpenResult> => ipcRenderer.invoke(CHANNELS.open),

    /** 关闭 Folia 独立窗口 */
    close: (): Promise<void> => ipcRenderer.invoke(CHANNELS.close),

    /**
     * 切换全屏（F11 / 工具条按钮共用）。
     *
     * @returns 切换后是否处于全屏
     */
    toggleFullscreen: (): Promise<boolean> =>
        ipcRenderer.invoke(CHANNELS.toggleFullscreen),
};

contextBridge.exposeInMainWorld("@main/folia/window", mod);

import { contextBridge, ipcRenderer } from "electron";

/**
 * 皮肤设置窗口的桥。
 *
 * 只做三件事：打开窗口、关闭自己。通道名与 `main.ts` 逐字一致。
 */
const CHANNELS = {
    open: "@shared/skin-window/open",
    close: "@shared/skin-window/close",
} as const;

const mod = {
    /** 在主窗口点「皮肤」按钮时调用：打开（或聚焦）皮肤设置窗口 */
    open: () => ipcRenderer.send(CHANNELS.open),
    /** 皮肤窗口自己的关闭按钮 */
    close: () => ipcRenderer.send(CHANNELS.close),
};

contextBridge.exposeInMainWorld("@shared/skin-window", mod);

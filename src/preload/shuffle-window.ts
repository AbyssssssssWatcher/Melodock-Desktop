/**
 * @file preload/shuffle-window.ts
 * @description
 * 刷歌模式的窗口桥（主窗口 preload）。
 *
 * 只暴露两个动作：进入 / 退出竖屏。
 * 通道名与 `@main/shuffle-window` 里的 `SHUFFLE_IPC_CHANNELS` **逐字一致** ——
 * preload 是独立打包产物，不 import 主进程模块（那里会拉起 electron screen 等副作用）。
 */

import { contextBridge, ipcRenderer } from "electron";

const CHANNELS = {
    enter: "@main/window/enter-shuffle",
    exit: "@main/window/exit-shuffle",
} as const;

const mod = {
    /** 进入刷歌模式：窗口变 2:3 竖屏并锁定比例。返回是否成功 */
    enter: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.enter),
    /** 退出刷歌模式：还原进入前的尺寸与位置。返回是否成功 */
    exit: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.exit),
};

contextBridge.exposeInMainWorld("@main/window/shuffle", mod);

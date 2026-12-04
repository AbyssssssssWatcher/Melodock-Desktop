/**
 * @file preload/window-control.ts
 * @description
 * 主窗口控制的窗口桥（主窗口 preload）。
 *
 * 只暴露一个动作：**最小化**。去处（任务栏 / 托盘）由主进程按任务栏当前状态自动判断，
 * 渲染层不传参数、也不该知道 `skipTaskbar` 的存在 —— 所以这里没有 `skipTaskBar` 入参。
 *
 * 通道名与 `@main/window-control` 里的 `WINDOW_CONTROL_CHANNELS` **逐字一致** ——
 * preload 是独立打包产物，不 import 主进程模块（那里会拉起 electron `ipcMain` 等副作用）。
 */

import { contextBridge, ipcRenderer } from "electron";

const CHANNELS = {
    minimize: "@main/window/minimize-main",
    toggleMaximize: "@main/window/toggle-maximize-main",
    toggleFullscreen: "@main/window/toggle-fullscreen-main",
    close: "@main/window/close-main",
} as const;

/** 最小化之后窗口去了哪里 */
type MinimizeTarget = "taskbar" | "tray" | "none";

const mod = {
    /**
     * 请求最小化主窗口。
     *
     * @returns 实际去了哪里：`taskbar` = 缩到任务栏，`tray` = 收进托盘，
     *          `none` = 窗口不存在 / 已销毁
     */
    minimize: (): Promise<MinimizeTarget> => ipcRenderer.invoke(CHANNELS.minimize),
    /**
     * 最大化 / 还原主窗口。
     *
     * @returns 切换后的状态；窗口不存在时为 `null`
     */
    toggleMaximize: (): Promise<boolean | null> => ipcRenderer.invoke(CHANNELS.toggleMaximize),
    /**
     * 真全屏 / 窗口 切换（等同 F11）。
     *
     * @returns 切换后的全屏状态；窗口不存在时为 `null`
     */
    toggleFullscreen: (): Promise<boolean | null> => ipcRenderer.invoke(CHANNELS.toggleFullscreen),
    /**
     * 关闭主窗口（走 `close`，与标题栏关闭按钮同一条路径）。
     *
     * @returns 是否真的发起了关闭
     */
    close: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.close),
};

contextBridge.exposeInMainWorld("@main/window/control", mod);

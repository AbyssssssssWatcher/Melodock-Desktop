/**
 * @file installer/preload.js
 * @description
 * 渲染层与主进程之间**唯一**的通道。
 *
 * 渲染层是个纯静态 HTML，`nodeIntegration: false` + `contextIsolation: true`，
 * 因此它能碰到的只有这里显式挂到 `window.installer` 上的几个方法 ——
 * 没有任何 `fs` / `child_process` / `ipcRenderer` 泄漏到页面上下文。
 *
 * 约定的两个方向：
 * - 请求/响应：`ipcRenderer.invoke` → 主进程 `ipcMain.handle`
 * - 推送：主进程 `webContents.send("installer:progress")` → `onProgress(cb)`
 */

"use strict";

const { contextBridge, ipcRenderer } = require("electron");

/** 进度频道名（与 main.js 里的常量保持一致） */
const PROGRESS_CHANNEL = "installer:progress";

contextBridge.exposeInMainWorld("installer", {
    /**
     * 取安装器基础信息：版本号、默认安装路径、包体大小、logo 地址。
     *
     * @returns {Promise<{
     *   appName: string,
     *   version: string,
     *   defaultDir: string,
     *   requiredBytes: number,
     *   payloadBytes: number,
     *   fileCount: number,
     *   logoUrl: string,
     *   existing: object
     * }>}
     */
    getInfo: () => ipcRenderer.invoke("installer:get-info"),

    /**
     * 弹出系统目录选择框。
     *
     * 返回值里的 `path` 已经**按规则补过 MeloDock 子目录**（用户选的是父目录），
     * `pickedPath` 是用户原始选择的目录，`appended` 说明是否追加了这一层 ——
     * 界面用它们解释「为什么路径变了」。
     *
     * @param {string} current 当前选中的目录（作为对话框初始位置）
     * @returns {Promise<{
     *   ok: boolean,
     *   path?: string,
     *   pickedPath?: string,
     *   appended?: boolean,
     *   canceled?: boolean,
     *   message?: string
     * }>}
     */
    chooseDirectory: (current) => ipcRenderer.invoke("installer:choose-directory", current),

    /**
     * 检查目标目录现状（是否已装、是否非空、是否可写、磁盘剩余空间）。
     *
     * @param {string} dir 目标目录
     * @returns {Promise<object>} 目录状态
     */
    inspectDirectory: (dir) => ipcRenderer.invoke("installer:inspect-directory", dir),

    /**
     * 开始安装。
     *
     * 主进程不会 reject —— 失败也返回 `{ ok: false, message }`，
     * 渲染层不用区分「异常」和「业务失败」两条路径。
     *
     * @param {string} dir 目标目录
     * @returns {Promise<{ok: boolean, message?: string, dir?: string, exePath?: string}>}
     */
    start: (dir) => ipcRenderer.invoke("installer:start", dir),

    /**
     * 执行卸载（仅 `--uninstall` 模式可用）。
     *
     * 两个开关分别对应两类用户数据；下载的歌曲永远不会被删除。
     *
     * @param {{keepAccountData: boolean, keepMediaCache: boolean}} options 保留项
     * @returns {Promise<{ok: boolean, message?: string, removed?: string[], kept?: string[], warnings?: string[]}>}
     */
    runUninstall: (options) => ipcRenderer.invoke("installer:run-uninstall", options),

    /**
     * 安装完成后收尾：可选拉起 MeloDock，然后退出安装器。
     *
     * @param {{launch: boolean}} options 是否立即启动
     * @returns {Promise<{ok: boolean}>}
     */
    finish: (options) => ipcRenderer.invoke("installer:finish", options),

    /** 关闭安装器（等价于点右上角的 ×） */
    close: () => ipcRenderer.send("installer:close"),

    /**
     * 订阅安装进度。
     *
     * @param {(progress: object) => void} callback 进度回调
     * @returns {() => void} 取消订阅
     */
    onProgress: (callback) => {
        if (typeof callback !== "function") {
            return () => {};
        }
        const listener = (_event, progress) => callback(progress);
        ipcRenderer.on(PROGRESS_CHANNEL, listener);
        return () => ipcRenderer.removeListener(PROGRESS_CHANNEL, listener);
    },
});

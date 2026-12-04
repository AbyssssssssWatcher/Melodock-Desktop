/**
 * @file source-registry/preload.ts
 * @description
 * 音源注册表的 preload 桥：把 `ipcRenderer.invoke` 包成渲染进程可直接调的方法，
 * 挂到 `window["@shared/source-registry"]`。
 *
 * 通道名**逐字复用** `main/ipc.ts` 的 `SOURCE_REGISTRY_CHANNELS`（preload 不能 import main，
 * 否则会把 electron 主进程依赖打进 preload bundle），两边改名字时 tsc 会在两处同时报错。
 */

import { contextBridge, ipcRenderer } from "electron";

/** 通道名（必须与 `main/ipc.ts` 完全一致） */
const CHANNELS = {
    setupResult: "@shared/source-registry/setup-result",
    getScripts: "@shared/source-registry/get-scripts",
    getSources: "@shared/source-registry/get-sources",
    getSourceView: "@shared/source-registry/get-source-view",
    resolveByPlatform: "@shared/source-registry/resolve-by-platform",
    installFromLocalFile: "@shared/source-registry/install-from-file",
    installFromFiles: "@shared/source-registry/install-from-files",
    installFromZip: "@shared/source-registry/install-from-zip",
    installFromFolder: "@shared/source-registry/install-from-folder",
    installFromUrl: "@shared/source-registry/install-from-url",
    installFromRawCode: "@shared/source-registry/install-from-code",
    updateFromGitHub: "@shared/source-registry/update-from-github",
    uninstallScript: "@shared/source-registry/uninstall-script",
    setSourceEnabled: "@shared/source-registry/set-source-enabled",
    setSourceOrder: "@shared/source-registry/set-source-order",
    setScriptOrder: "@shared/source-registry/set-script-order",
    getRouting: "@shared/source-registry/get-routing",
    setRouting: "@shared/source-registry/set-routing",
    getSourceStats: "@shared/source-registry/get-source-stats",
    clearSourceStats: "@shared/source-registry/clear-source-stats",
} as const;

/** 暴露给渲染进程的方法集 */
const sourceRegistryBridge = {
    getSetupResult: () => ipcRenderer.invoke(CHANNELS.setupResult),
    getScripts: () => ipcRenderer.invoke(CHANNELS.getScripts),
    getSources: () => ipcRenderer.invoke(CHANNELS.getSources),
    /** `mfSources` 由渲染进程传入（MF 插件只存在于渲染进程） */
    getSourceView: (mfSources: ISource.IScriptSource[] = []) =>
        ipcRenderer.invoke(CHANNELS.getSourceView, mfSources),
    resolveByPlatform: (platform: string, action?: string) =>
        ipcRenderer.invoke(CHANNELS.resolveByPlatform, platform, action),
    installFromLocalFile: (filePath: string) => ipcRenderer.invoke(CHANNELS.installFromLocalFile, filePath),
    installFromFiles: (filePaths: string[]) => ipcRenderer.invoke(CHANNELS.installFromFiles, filePaths),
    installFromZip: (zipPath: string) => ipcRenderer.invoke(CHANNELS.installFromZip, zipPath),
    installFromFolder: (folderPath: string) =>
        ipcRenderer.invoke(CHANNELS.installFromFolder, folderPath),
    installFromUrl: (url: string) => ipcRenderer.invoke(CHANNELS.installFromUrl, url),
    installFromRawCode: (code: string, origin?: ISource.ScriptOrigin, originPath?: string) =>
        ipcRenderer.invoke(CHANNELS.installFromRawCode, code, origin, originPath),
    updateFromGitHub: (scriptId: string) => ipcRenderer.invoke(CHANNELS.updateFromGitHub, scriptId),
    uninstallScript: (scriptId: string) => ipcRenderer.invoke(CHANNELS.uninstallScript, scriptId),
    setSourceEnabled: (sourceId: string, enabled: boolean) =>
        ipcRenderer.invoke(CHANNELS.setSourceEnabled, sourceId, enabled),
    setSourceOrder: (orderedSourceIds: string[]) =>
        ipcRenderer.invoke(CHANNELS.setSourceOrder, orderedSourceIds),
    setScriptOrder: (orderedScriptIds: string[]) =>
        ipcRenderer.invoke(CHANNELS.setScriptOrder, orderedScriptIds),
    /** P3：读平台/平台内源路由 */
    getRouting: () => ipcRenderer.invoke(CHANNELS.getRouting),
    /** P3：写路由（主进程会立即推给 LxRuntime） */
    setRouting: (routing: ISource.ISourceRoutingConfig) => ipcRenderer.invoke(CHANNELS.setRouting, routing),
    /** P2：读源 / 平台运行统计聚合摘要 */
    getSourceStats: () => ipcRenderer.invoke(CHANNELS.getSourceStats),
    /** P2：清空统计（UI 二次确认后调用） */
    clearSourceStats: () => ipcRenderer.invoke(CHANNELS.clearSourceStats),
};

contextBridge.exposeInMainWorld("@shared/source-registry", sourceRegistryBridge);

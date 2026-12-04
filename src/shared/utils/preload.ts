import { contextBridge, ipcRenderer } from "electron";
import fs from "fs/promises";
import { rimraf } from "rimraf";
import url from "url";


/****** fs utils ******/
const originalFsWriteFile = fs.writeFile;
const originalFsReadFile = fs.readFile;

function writeFile(...args: Parameters<typeof originalFsWriteFile>): ReturnType<typeof originalFsWriteFile> {
    return originalFsWriteFile(...args);
}

function readFile(...args: Parameters<typeof originalFsReadFile>): ReturnType<typeof originalFsReadFile> {
    return originalFsReadFile(...args);
}

async function isFile(path: string) {
    try {
        const stat = await fs.stat(path);
        return stat.isFile();
    } catch {
        return false;
    }
}

async function isFolder(path: string) {
    try {
        const stat = await fs.stat(path);
        return stat.isDirectory();
    } catch {
        return false;
    }
}

/**
 * 递归创建目录（已存在也算成功）。
 *
 * 给「在 userData 下落盘歌词 sidecar」用（`track-player/lyric-sidecar.ts`）：
 * 渲染层没有 path 模块，又不想为此单开 IPC，直接在 preload 里调 `fs.mkdir`。
 * 失败（权限 / 盘符不存在）返回 `false`，由调用方静默降级，不抛错。
 *
 * @param dirPath 目标目录
 * @returns 是否可用
 */
async function mkdir(dirPath: string): Promise<boolean> {
    try {
        await fs.mkdir(dirPath, { recursive: true });
        return true;
    } catch {
        return false;
    }
}

function addFileScheme(filePath: string) {
    return filePath.startsWith("file:")
        ? filePath
        : url.pathToFileURL(filePath).toString();
}

/**
 * 读取文件的字节数。
 *
 * 与上面的 `isFile` / `isFolder` 同一套路：preload 里直接 `fs.stat`，
 * **不新增 IPC 通道**（主进程不需要知道这件事）。
 *
 * 只回传 `number`，不返回 `fs.Stats`：`contextBridge` 传对象会丢掉原型，
 * 调用方（列表里显示「文件大小」）也只关心大小。
 *
 * @param filePath 绝对路径
 * @returns 字节数；文件不存在 / 无权限 / 不是普通文件都返回 `null`（不抛错）
 */
async function getFileSize(filePath: string): Promise<number | null> {
    if (!filePath) {
        return null;
    }
    try {
        const stat = await fs.stat(filePath);
        return stat.isFile() ? stat.size : null;
    } catch {
        return null;
    }
}

const fsUtil = {
    writeFile,
    readFile,
    isFile,
    isFolder,
    mkdir,
    getFileSize,
    rimraf,
    addFileScheme,
};

/****** app utils *****/
function exitApp() {
    ipcRenderer.send("@shared/utils/exit-app");
}

async function getPath(pathName: "home" | "appData" | "userData" | "sessionData" | "temp" | "exe" | "module" | "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos" | "recent" | "logs" | "crashDumps") {
    return await ipcRenderer.invoke("@shared/utils/app-get-path", pathName);
}

async function checkUpdate() {
    return await ipcRenderer.invoke("@shared/utils/check-update");
}

async function getCacheSize() {
    return await ipcRenderer.invoke("@shared/utils/get-cache-size");
}

async function clearCache() {
    ipcRenderer.send("@shared/utils/clear-cache");
}

const app = {
    exitApp,
    getPath,
    checkUpdate,
    getCacheSize,
    clearCache,
};


/****** window utils *****/
function minMainWindow(skipTaskBar: boolean) {
    ipcRenderer.send("@shared/utils/min-main-window", { skipTaskBar });
}

function showMainWindow() {
    ipcRenderer.send("@shared/utils/show-main-window");
}

function setLyricWindow(enabled: boolean) {
    ipcRenderer.send("@shared/utils/set-lyric-window", enabled);
}

function setMinimodeWindow(enabled: boolean) {
    ipcRenderer.send("@shared/utils/set-minimode-window", enabled);
}

function ignoreMouseEvent(ignore: boolean) {
    ipcRenderer.send("@shared/utils/ignore-mouse-event", ignore);
}

function toggleMainWindowVisible() {
    ipcRenderer.send("@shared/utils/toggle-main-window-visible");
}

function toggleMainWindowMaximize() {
    ipcRenderer.send("@shared/utils/toggle-maximize-main-window");
}

/**
 * 切换主窗口全屏（播放页的全屏模式用）。
 *
 * @param enabled 是否全屏
 */
/**
 * 订阅窗口全屏状态变化。
 *
 * @param callback 收到新状态时回调
 * @returns 取消订阅函数
 */
function onFullScreenChange(callback: (fullScreen: boolean) => void) {
    const handler = (_event: unknown, fullScreen: boolean) => callback(fullScreen);
    ipcRenderer.on("@shared/utils/fullscreen-changed", handler);
    return () => ipcRenderer.removeListener("@shared/utils/fullscreen-changed", handler);
}

/**
 * 订阅窗口最大化状态变化。
 *
 * @param callback 收到新状态时回调
 * @returns 取消订阅函数
 */
function onMaximizeChange(callback: (maximized: boolean) => void) {
    const handler = (_event: unknown, maximized: boolean) => callback(maximized);
    ipcRenderer.on("@shared/utils/maximize-changed", handler);
    return () => ipcRenderer.removeListener("@shared/utils/maximize-changed", handler);
}

/** 开始拖动窗口（主进程按屏幕光标位置移动） */
function startWindowDrag() {
    ipcRenderer.send("@shared/utils/window-drag-start");
}

/** 结束拖动窗口 */
function endWindowDrag() {
    ipcRenderer.send("@shared/utils/window-drag-end");
}

function setMainWindowFullScreen(enabled: boolean) {
    ipcRenderer.send("@shared/utils/set-main-window-fullscreen", enabled);
}

const appWindow = {
    minMainWindow,
    showMainWindow,
    setLyricWindow,
    setMinimodeWindow,
    ignoreMouseEvent,
    toggleMainWindowVisible,
    toggleMainWindowMaximize,
    setMainWindowFullScreen,
    startWindowDrag,
    endWindowDrag,
};

/****** shell utils *****/
function openExternal(url: string) {
    ipcRenderer.send("@shared/utils/open-url", url);
}

function openPath(path: string) {
    ipcRenderer.send("@shared/utils/open-path", path);
}

async function showItemInFolder(path: string): Promise<boolean> {
    return await ipcRenderer.invoke("@shared/utils/show-item-in-folder", path);
}

const shell = {
    openExternal,
    openPath,
    showItemInFolder,
};

/****** dialog utils *****/
function showOpenDialog(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
    return ipcRenderer.invoke("@shared/utils/show-open-dialog", options);
}

function showSaveDialog(options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> {
    return ipcRenderer.invoke("@shared/utils/show-save-dialog", options);
}

const dialog = {
    showOpenDialog,
    showSaveDialog,
};


const mod = {
    fs: fsUtil,
    app,
    appWindow,
    shell,
    dialog,
};

contextBridge.exposeInMainWorld("@shared/utils", mod);


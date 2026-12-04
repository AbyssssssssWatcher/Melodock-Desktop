import type fs from "fs/promises";
import type rimraf from "rimraf";

interface IMod {
    fs: {
        writeFile(...args: Parameters<typeof fs.writeFile>): ReturnType<typeof fs.writeFile>;
        readFile(...args: Parameters<typeof fs.readFile>): ReturnType<typeof fs.readFile>;
        isFile: (path: string) => Promise<boolean>;
        isFolder: (path: string) => Promise<boolean>;
        /**
         * 递归创建目录（已存在也算成功，失败返回 `false`，不抛错）。
         * 用于在 `userData/lyrics-cache` 下落盘歌词 sidecar。
         */
        mkdir: (path: string) => Promise<boolean>;
        /**
         * 读取文件字节数（preload 侧 `fs.stat`，无 IPC）。
         * 文件不存在 / 无权限 / 不是普通文件时为 `null`。
         */
        getFileSize: (path: string) => Promise<number | null>;
        rimraf: typeof rimraf.rimraf;
        addFileScheme: (filePath: string) => string;
    },
    app: {
        exitApp: () => void;
        getPath: (pathName: "home" | "appData" | "userData" | "sessionData" | "temp" | "exe" | "module" | "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos" | "recent" | "logs" | "crashDumps") => Promise<string>;
        checkUpdate: () => Promise<ICommon.IUpdateInfo>;
        clearCache: () => void;
        getCacheSize: () => Promise<number>;
    }
    appWindow: {
        minMainWindow: (skipTaskBar?: boolean) => void;
        showMainWindow: () => void;
        setLyricWindow: (enabled: boolean) => void;
        setMinimodeWindow: (enabled: boolean) => void;
        setLyricWindowLock: (lockState: boolean) => void;
        ignoreMouseEvent: (ignore: boolean) => void;
        toggleMainWindowVisible: () => void;
        toggleMainWindowMaximize: () => void;
        setMainWindowFullScreen: (enabled: boolean) => void;
        onFullScreenChange: (callback: (fullScreen: boolean) => void) => () => void;
        onMaximizeChange: (callback: (maximized: boolean) => void) => () => void;
        startWindowDrag: () => void;
        endWindowDrag: () => void;
    },
    shell: {
        openExternal: (url: string) => void;
        openPath: (path: string) => void;
        showItemInFolder: (path: string) => Promise<boolean>;
    },
    dialog: {
        showOpenDialog(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue>;
        showSaveDialog(options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue>;
    }

}

const utils = window["@shared/utils" as any] as unknown as IMod;


export default utils;
export const { fs: fsUtil, app: appUtil, appWindow: appWindowUtil, shell: shellUtil, dialog: dialogUtil } = utils;

/**
 * 系统字体列表的 preload 桥。
 */
import { contextBridge, ipcRenderer } from "electron";

const CHANNEL_LIST = "@shared/system-font/list";

contextBridge.exposeInMainWorld("@shared/system-font", {
    /**
     * 取系统已安装的字体名。
     *
     * @returns 字体名列表
     */
    list: (): Promise<string[]> => ipcRenderer.invoke(CHANNEL_LIST),
});

/**
 * 封面取色的 preload 桥。
 *
 * 挂到 `window["@shared/image-color"]`，通道名与 `ipc.ts` 保持一致。
 */
import { contextBridge, ipcRenderer } from "electron";

/** 通道名（必须与 `ipc.ts` 的 `IMAGE_COLOR_CHANNELS` 一致） */
const CHANNEL_EXTRACT = "@shared/image-color/extract";

contextBridge.exposeInMainWorld("@shared/image-color", {
    /**
     * 取封面主色。
     *
     * @param url 封面地址
     * @returns 主色结果
     */
    extract: (url: string) => ipcRenderer.invoke(CHANNEL_EXTRACT, url),
});

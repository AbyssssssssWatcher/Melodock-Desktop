/**
 * @file media-cache/preload.ts
 * @description
 * 播放缓存的 preload 桥。通道名与 `main/ipc.ts` 逐字一致。
 */
import { contextBridge, ipcRenderer } from "electron";

/** 通道名（必须与 `main/ipc.ts` 的 `MEDIA_CACHE_CHANNELS` 一致） */
const CHANNELS = {
    lookup: "@shared/media-cache/lookup",
    save: "@shared/media-cache/save",
    clear: "@shared/media-cache/clear",
    stats: "@shared/media-cache/stats",
    invalidate: "@shared/media-cache/invalidate",
    list: "@shared/media-cache/list",
    readMeta: "@shared/media-cache/read-meta",
} as const;

contextBridge.exposeInMainWorld("@shared/media-cache", {
    lookup: (
        key: string,
    ): Promise<{
        url: string;
        format?: Record<string, unknown>;
        measuredBytes?: number;
        native?: string;
        sourceId?: string;
    } | null> => ipcRenderer.invoke(CHANNELS.lookup, key),
    save: (
        url: string,
        key: string,
        format?: Record<string, unknown>,
        native?: string,
        sourceId?: string,
        meta?: {
            title?: string;
            artist?: string;
            album?: string;
            artwork?: string;
            duration?: number;
        },
    ): Promise<boolean> =>
        ipcRenderer.invoke(CHANNELS.save, url, key, format, native, sourceId, meta),
    clear: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.clear),
    stats: (): Promise<{ count: number; bytes: number; dir: string }> =>
        ipcRenderer.invoke(CHANNELS.stats),
    invalidate: (cacheUrl: string, onlyIfCorrupt?: boolean): Promise<boolean> =>
        ipcRenderer.invoke(CHANNELS.invalidate, cacheUrl, onlyIfCorrupt),
    list: (): Promise<
        Array<{
            key: string;
            file: string;
            size: number;
            native?: string;
            duration?: number;
        }>
    > => ipcRenderer.invoke(CHANNELS.list),
    readMeta: (
        filePath: string,
    ): Promise<{
        title?: string;
        artist?: string;
        album?: string;
        duration?: number;
        artwork?: string;
    } | null> => ipcRenderer.invoke(CHANNELS.readMeta, filePath),
});

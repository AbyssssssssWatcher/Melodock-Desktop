/**
 * @file media-cache/main/ipc.ts
 * @description
 * 播放缓存的 IPC 注册（主进程侧）。
 */
import { ipcMain } from "electron";
import {
    applyCacheConfig,
    cacheStats,
    clearCache,
    invalidateCacheUrl,
    listCacheEntries,
    lookupCache,
    readCacheAudioMeta,
    saveToCache,
} from "./index";

/** 通道名（preload 侧必须逐字一致） */
export const MEDIA_CACHE_CHANNELS = {
    lookup: "@shared/media-cache/lookup",
    save: "@shared/media-cache/save",
    clear: "@shared/media-cache/clear",
    stats: "@shared/media-cache/stats",
    invalidate: "@shared/media-cache/invalidate",
    list: "@shared/media-cache/list",
    readMeta: "@shared/media-cache/read-meta",
} as const;

/**
 * 注册播放缓存 IPC（幂等）。
 */
export function setupMediaCacheIpc(): void {
    ipcMain.removeHandler(MEDIA_CACHE_CHANNELS.lookup);
    ipcMain.handle(MEDIA_CACHE_CHANNELS.lookup, async (_event, key: string) => {
        applyCacheConfig();
        return lookupCache(String(key ?? ""));
    });

    ipcMain.removeHandler(MEDIA_CACHE_CHANNELS.save);
    ipcMain.handle(
        MEDIA_CACHE_CHANNELS.save,
        async (
            _event,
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
        ) => {
            applyCacheConfig();
            // 不 await：下载在后台跑，渲染进程不该为它卡住
            void saveToCache(
                String(url ?? ""),
                String(key ?? ""),
                format,
                native,
                sourceId,
                meta,
            );
            return true;
        },
    );

    ipcMain.removeHandler(MEDIA_CACHE_CHANNELS.clear);
    ipcMain.handle(MEDIA_CACHE_CHANNELS.clear, async () => {
        await clearCache();
        return true;
    });

    ipcMain.removeHandler(MEDIA_CACHE_CHANNELS.invalidate);
    ipcMain.handle(
        MEDIA_CACHE_CHANNELS.invalidate,
        async (_event, cacheUrl: string, onlyIfCorrupt?: boolean) =>
            invalidateCacheUrl(String(cacheUrl ?? ""), onlyIfCorrupt === true),
    );

    ipcMain.removeHandler(MEDIA_CACHE_CHANNELS.stats);
    ipcMain.handle(MEDIA_CACHE_CHANNELS.stats, async () => {
        applyCacheConfig();
        return cacheStats();
    });

    // 本地音乐：列出索引条目，供按文件名反查 key
    ipcMain.removeHandler(MEDIA_CACHE_CHANNELS.list);
    ipcMain.handle(MEDIA_CACHE_CHANNELS.list, async () => {
        applyCacheConfig();
        return listCacheEntries();
    });

    // 本地音乐：跳过魔数解析音频标签
    ipcMain.removeHandler(MEDIA_CACHE_CHANNELS.readMeta);
    ipcMain.handle(MEDIA_CACHE_CHANNELS.readMeta, async (_event, filePath: string) =>
        readCacheAudioMeta(String(filePath ?? "")),
    );
}

/**
 * 移除 handler（应用退出 / 测试）。
 */
export function teardownMediaCacheIpc(): void {
    for (const channel of Object.values(MEDIA_CACHE_CHANNELS)) {
        ipcMain.removeHandler(channel);
    }
}

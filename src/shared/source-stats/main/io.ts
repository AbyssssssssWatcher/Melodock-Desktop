/**
 * @file shared/source-stats/main/io.ts
 * @description
 * `SourceStatsStore` 的 electron / fs 装配（**主进程专用**）。
 *
 * 与 `./index.ts`（纯逻辑、可 `npx tsx` 单测）分开，理由同 `lx-runtime/main/ipc.ts`：
 * 一旦 import electron 就不能在纯 Node 测试里跑。
 *
 * 存储位置：`userData/source-stats.json`。**不进备份**（备份是 Dexie 表白名单，
 * `src/renderer/core/db/backup-whitelist.ts`，不含本文件）。
 */
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import logger from "@shared/logger/main";
import { SourceStatsStore } from "./index";

/** 文件名（位于 userData 根目录） */
export const SOURCE_STATS_FILE_NAME = "source-stats.json";

let store: SourceStatsStore | null = null;

/**
 * 统计文件绝对路径。
 *
 * @returns `userData/source-stats.json`
 */
export function getSourceStatsFilePath(): string {
    return path.join(app.getPath("userData"), SOURCE_STATS_FILE_NAME);
}

/**
 * 取（或懒创建并加载）全局统计单例。
 *
 * 首次调用会同步读盘；读 / 解析失败都按空统计启动（不阻断播放）。
 *
 * @returns 统计存储
 */
export function getSourceStatsStore(): SourceStatsStore {
    if (!store) {
        store = new SourceStatsStore({
            read: () => {
                try {
                    return fs.readFileSync(getSourceStatsFilePath(), "utf8");
                } catch {
                    // 文件不存在 / 无权限：按空统计启动（不抛错）
                    return null;
                }
            },
            write: (text: string) => {
                const file = getSourceStatsFilePath();
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, text, "utf8");
            },
            logger: {
                warn: (message: string, extra?: unknown) => logger.logInfo(`[source-stats][warn] ${message}`, extra),
                error: (message: string, extra?: unknown) =>
                    logger.logError("source-stats", extra instanceof Error ? extra : new Error(message), { message }),
            },
        });
        store.load();
    }
    return store;
}

/** 退出前 flush（挂到 app before-quit / will-quit）。不抛错。 */
export function flushSourceStats(): void {
    try {
        store?.flush();
    } catch (error) {
        logger.logError("source-stats", error instanceof Error ? error : new Error(String(error)));
    }
}

/** 重置单例（仅测试 / 热重载） */
export function resetSourceStatsStore(): void {
    try {
        store?.dispose();
    } catch {
        /* 忽略 */
    }
    store = null;
}

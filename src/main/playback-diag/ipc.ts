/**
 * @file main/playback-diag/ipc.ts
 * @description
 * 播放诊断日志的 IPC 注册（主进程侧）。通道名与 `shared/playback-diag/channels.ts` 一致。
 */
import { ipcMain, shell } from "electron";
import fs from "fs/promises";
import {
    PLAYBACK_DIAG_CHANNELS,
    type IPlaybackDiagInput,
} from "@shared/playback-diag/channels";
import {
    getPlaybackDiagState,
    getPlaybackLogDir,
    recordPlaybackDiag,
} from "./index";

/**
 * 注册播放诊断日志 IPC（幂等）。
 */
export function setupPlaybackDiagIpc(): void {
    // 渲染进程投递事件：用 `on`（fire-and-forget），主进程内部批量异步落盘，
    // 不 await，绝不阻塞渲染侧的播放主链路。
    ipcMain.removeAllListeners(PLAYBACK_DIAG_CHANNELS.log);
    ipcMain.on(PLAYBACK_DIAG_CHANNELS.log, (_event, payload: IPlaybackDiagInput | IPlaybackDiagInput[]) => {
        try {
            const list = Array.isArray(payload) ? payload : [payload];
            for (const item of list) {
                if (item && typeof item === "object") {
                    recordPlaybackDiag(item);
                }
            }
        } catch {
            // 日志投递失败绝不影响渲染进程
        }
    });

    ipcMain.removeHandler(PLAYBACK_DIAG_CHANNELS.getState);
    ipcMain.handle(PLAYBACK_DIAG_CHANNELS.getState, () => getPlaybackDiagState());

    ipcMain.removeHandler(PLAYBACK_DIAG_CHANNELS.openDir);
    ipcMain.handle(PLAYBACK_DIAG_CHANNELS.openDir, async () => {
        try {
            const dir = getPlaybackLogDir();
            await fs.mkdir(dir, { recursive: true });
            const errorMessage = await shell.openPath(dir);
            return errorMessage === "";
        } catch {
            return false;
        }
    });
}

/**
 * 卸载 handler（应用退出 / 测试）。
 */
export function teardownPlaybackDiagIpc(): void {
    ipcMain.removeAllListeners(PLAYBACK_DIAG_CHANNELS.log);
    ipcMain.removeHandler(PLAYBACK_DIAG_CHANNELS.getState);
    ipcMain.removeHandler(PLAYBACK_DIAG_CHANNELS.openDir);
}

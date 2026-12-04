/**
 * @file shared/playback-diag/preload.ts
 * @description
 * 播放诊断日志的 preload 桥。通道名与 `main/playback-diag/ipc.ts` 逐字一致。
 */
import { contextBridge, ipcRenderer } from "electron";
import {
    PLAYBACK_DIAG_CHANNELS,
    type IPlaybackDiagInput,
    type IPlaybackDiagState,
} from "./channels";

contextBridge.exposeInMainWorld("@shared/playback-diag", {
    /**
     * 投递一条或一批事件。**fire-and-forget**：不返回 Promise，绝不阻塞调用方。
     */
    log: (payload: IPlaybackDiagInput | IPlaybackDiagInput[]): void => {
        try {
            ipcRenderer.send(PLAYBACK_DIAG_CHANNELS.log, payload);
        } catch {
            // 投递失败绝不影响播放
        }
    },
    getState: (): Promise<IPlaybackDiagState> => ipcRenderer.invoke(PLAYBACK_DIAG_CHANNELS.getState),
    openDir: (): Promise<boolean> => ipcRenderer.invoke(PLAYBACK_DIAG_CHANNELS.openDir),
});

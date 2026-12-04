/**
 * @file renderer/core/diagnostics/playback-log.ts
 * @description
 * 播放诊断日志的**渲染进程唯一写入口**（业务代码只调这里）。
 *
 * 与 `run-log.ts`（只在内存、给设置页小窗看）不同：这里的事件经 IPC 投递到主进程，
 * 由主进程按天落盘 `userData/logs/playback-YYYY-MM-DD.jsonl`，用于事后分析
 * 「为什么有时能播、有时播不了」。
 *
 * 所有函数**永不抛错**、**非阻塞**（`ipcRenderer.send` 即返回）。
 */
import AppConfig from "@shared/app-config/renderer";
import {
    getPlaybackDiagState,
    isPlaybackDiagEnabled,
    sendPlaybackDiag,
    setPlaybackDiagEnabled,
} from "@shared/playback-diag/renderer";

/** 能提供歌曲身份的字段（`IMusic.IMusicItem` 的子集） */
export interface IPlaybackSongLike {
    platform?: string;
    id?: string;
    title?: string;
    artist?: string;
}

/**
 * 由歌曲对象算 `platform:id`。
 *
 * @param song 歌曲
 * @returns 歌曲键；信息不全返回 `undefined`
 */
export function playbackSongKey(song?: IPlaybackSongLike | null): string | undefined {
    if (!song?.platform || !song?.id) {
        return undefined;
    }
    return `${song.platform}:${song.id}`;
}

/**
 * 写一条播放诊断事件（非阻塞、永不抛错）。
 *
 * @param event 事件名（如 `play_click`）
 * @param data  事件负载
 * @param song  关联歌曲（可选）
 */
export function playbackLog(
    event: string,
    data?: Record<string, unknown>,
    song?: IPlaybackSongLike | null,
): void {
    try {
        if (!isPlaybackDiagEnabled()) {
            return;
        }
        sendPlaybackDiag({
            ts: Date.now(),
            event,
            songKey: playbackSongKey(song),
            title: song?.title,
            artist: song?.artist,
            data: data ?? {},
        });
    } catch {
        // 诊断日志绝不能影响播放
    }
}

/** 是否已订阅（幂等保护） */
let attached = false;

/**
 * 应用启动时调用一次：拉取主进程开关状态，并在配置变化时同步。
 *
 * @returns 取消订阅函数
 */
export function attachPlaybackDiag(): () => void {
    if (attached) {
        return () => undefined;
    }
    attached = true;

    void getPlaybackDiagState().then((state) => {
        if (state) {
            setPlaybackDiagEnabled(state.enabled);
        }
    });

    const onConfigUpdate = (patch: Record<string, unknown>) => {
        if ("playback.diagnosticLog" in patch) {
            void getPlaybackDiagState().then((state) => {
                if (state) {
                    setPlaybackDiagEnabled(state.enabled);
                }
            });
        }
    };
    AppConfig.onConfigUpdate(onConfigUpdate);

    return () => {
        attached = false;
        AppConfig.offConfigUpdate(onConfigUpdate);
    };
}

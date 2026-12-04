/**
 * @file renderer/core/folia/snapshot-bridge.tsx
 * @description
 * **方案 A**：Folia 播放快照的**唯一推送源**，挂在主窗口 renderer 顶层，无 UI。
 *
 * ## 为什么必须常驻在主窗口
 *
 * Folia 改成独立 BrowserWindow 之后，主窗口不再挂载 Folia 页面。如果把
 * 500ms 的 `update()` 留在显示页里，独立窗口的渲染进程**没有 trackPlayer**：
 * 项目是多窗口架构，appState 经 messageBus 只同步 `musicItem / playerState /
 * lyricText / progress` 等可序列化字段，**没有歌词 parser、没有 QRC 逐字
 * 时间轴 `charStarts`**，而 `buildFoliaLyricMessage` 恰恰依赖这些内存对象才能
 * 重建 QRC 正文。让独立窗口自己推只会推出「没歌、没词」的空快照。
 *
 * 反过来，让主进程直接从 appState 取数据（方案 B）同样不成立：QRC 重建逻辑
 * 在渲染层 `lyric-payload.ts`，parser 对象也不是结构化可克隆的。
 *
 * 所以把推送抽成主窗口常驻逻辑：
 * ```
 * 主窗口 trackPlayer（唯一真值）
 *   → <FoliaSnapshotBridge />（500ms + 状态变化即推）
 *   → @main/folia/update → 主进程 Now Playing WS
 *   → Folia 独立窗口的 webview（纯显示，不推）
 * ```
 * 全局只有这一个 `update()` 调用点，Folia 窗口开不开都在推；窗口一打开，
 * WS 服务 `handleConnection` 会立刻补发最后一份快照，不会出现空画面。
 *
 * ## 与主窗口生命周期一致
 * 挂在 `document/index.tsx` 的 `Root` 里（和 `BootstrapComponent` 同级），
 * 不随路由切换卸载 —— 用户在设置页 / 刷歌页听歌时 Folia 也照常有数据。
 *
 * ## 为什么 `start()` 也在这里
 * 服务懒启动，但由常驻桥在应用启动后立刻幂等拉起，Folia 窗口打开时端口
 * 一定就绪；独立窗口里再调一次 `start()` 也只是拿到同一个端口（幂等）。
 */

import { useEffect, useMemo, useRef } from "react";
import { PlayerState } from "@/common/constant";
import {
    useCurrentMusic,
    useLyric,
    useMusicQueue,
    usePlayerState,
    useProgress,
    useVolume,
} from "@renderer/core/track-player/hooks";
import {
    buildFoliaLyricMessage,
    buildFoliaQueueMessage,
    type IFoliaLyricMessage,
} from "./lyric-payload";

/** 快照推送间隔（毫秒）：够 Folia 进度条平滑，又不会把 IPC 打满 */
const PUSH_INTERVAL_MS = 500;

/**
 * 歌曲消息（与主进程 `IFoliaTrackPayload` 结构一致）。
 *
 * 本地声明而不是从 `@main/...` 导入：渲染进程不该引用主进程模块，
 * 哪怕只是类型（别名 / 打包边界容易在后续改动里被误用）。
 */
interface IFoliaTrackMessage {
    id: string;
    title: string;
    author: string;
    album?: string;
    cover?: string;
    duration: number;
}

/**
 * Folia 快照推送器（无 UI 组件）。
 *
 * @returns 永远 `null`
 */
export default function FoliaSnapshotBridge(): null {
    const currentMusic = useCurrentMusic();
    const musicQueue = useMusicQueue();
    const lyric = useLyric();
    const progress = useProgress();
    const playerState = usePlayerState();
    /** A2：宿主真实音量（audio.onvolumechange → currentVolumeStore），随快照回推给 F */
    const volume = useVolume();

    // 启动 Now Playing 服务（幂等）；整个应用生命周期只启动一次
    useEffect(() => {
        const bridge = window["@main/folia"];
        if (!bridge) {
            return;
        }
        bridge.start().catch(() => {
            /* 启动失败时 Folia 工具条会显示「服务未启动」，这里不打断主窗口 */
        });
    }, []);

    /** 歌曲信息 */
    const trackMessage = useMemo<IFoliaTrackMessage | null>(() => {
        if (!currentMusic?.id) {
            return null;
        }
        return {
            id: `${currentMusic.platform}:${currentMusic.id}`,
            title: currentMusic.title ?? "",
            author: currentMusic.artist ?? "",
            album: currentMusic.album,
            cover: currentMusic.artwork,
            duration: Math.max(0, currentMusic.duration ?? 0),
        };
    }, [currentMusic]);

    /** 歌词（原文 / 翻译 / QRC 逐字） */
    const lyricMessage = useMemo<IFoliaLyricMessage | null>(() => {
        const parser = lyric?.parser;
        if (!parser) {
            return null;
        }
        return buildFoliaLyricMessage({
            items: parser.getLyricItems?.() ?? [],
            hasTranslation: parser.hasTranslation,
            title: currentMusic?.title,
            artist: currentMusic?.artist,
            duration: currentMusic?.duration,
            source: currentMusic?.platform,
        });
    }, [lyric, currentMusic]);

    /** 播放队列：F 侧的队列页 / 拼贴墙唯一数据源（真值仍是 trackPlayer 的 musicQueueStore） */
    const queueMessage = useMemo(() => buildFoliaQueueMessage(musicQueue), [musicQueue]);

    /** 进度用 ref 保存：interval 里读最新值，不必因 4Hz 进度更新反复重建定时器 */
    const progressMsRef = useRef(0);
    progressMsRef.current = Math.max(0, (progress?.currentTime ?? 0) * 1000);
    const isPaused = playerState !== PlayerState.Playing;

    // 歌曲 / 歌词 / 播放状态变化立即推一次，进度每 500ms 推一次
    useEffect(() => {
        const bridge = window["@main/folia"];
        if (!bridge) {
            return;
        }
        const push = (): void => {
            bridge.update({
                track: trackMessage,
                lyric: lyricMessage,
                isPaused,
                progressMs: progressMsRef.current,
                queue: queueMessage,
                volume: Math.min(1, Math.max(0, volume)),
            });
        };
        push();
        const timer = setInterval(push, PUSH_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [trackMessage, lyricMessage, queueMessage, isPaused, volume]);

    return null;
}

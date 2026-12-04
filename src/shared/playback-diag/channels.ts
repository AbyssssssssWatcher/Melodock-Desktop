/**
 * @file shared/playback-diag/channels.ts
 * @description
 * 播放诊断日志的**纯数据契约**（主进程 / preload / 渲染进程三方共用）。
 *
 * 这里只放通道名与类型，**不 import electron / node**，因此可以被任意一侧
 * （包括 tsx 单测）安全引用。
 */

/** IPC 通道名（preload / main 两侧必须逐字一致） */
export const PLAYBACK_DIAG_CHANNELS = {
    /** 渲染进程 → 主进程：投递一条或一批事件（fire-and-forget，不 await） */
    log: "@shared/playback-diag/log",
    /** 渲染进程 → 主进程：取生效状态（是否开启 / 目录 / 本次启动 sessionId） */
    getState: "@shared/playback-diag/get-state",
    /** 渲染进程 → 主进程：在系统文件管理器里打开日志目录 */
    openDir: "@shared/playback-diag/open-dir",
} as const;

/**
 * 一条待写入的诊断事件（渲染进程侧构造，主进程补 `ts` / `sessionId` 后落盘）。
 */
export interface IPlaybackDiagInput {
    /** 事件时间（毫秒时间戳）；缺省由主进程补当前时间 */
    ts?: number;
    /** 歌曲键 `platform:id` */
    songKey?: string;
    /** 歌名（可选） */
    title?: string;
    /** 歌手（可选） */
    artist?: string;
    /** 事件名（如 `play_click` / `resolve_attempt`） */
    event: string;
    /** 事件负载（任意结构；落盘前会做脱敏） */
    data?: Record<string, unknown>;
}

/** 生效状态（设置页 / 渲染侧缓存用） */
export interface IPlaybackDiagState {
    /** 当前是否在写盘（开发版默认开、打包版默认关） */
    enabled: boolean;
    /** 日志目录绝对路径 */
    dir: string;
    /** 本次应用启动的 sessionId */
    sessionId: string;
    /** 今天的日志文件绝对路径（方便 UI 展示） */
    todayFile: string;
}

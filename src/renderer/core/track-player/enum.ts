import LyricParser, { IParsedLrcItem } from "@/renderer/utils/lyric-parser";

/** 错误信息 */
export enum ErrorReason {
    /** 音源为空 */
    EmptyResource,
    /** 不支持的类型 */
    UnsupportedResource,
}

export interface ICurrentLyric {
    parser?: LyricParser;
    currentLrc?: IParsedLrcItem;
}

/** 播放器事件 */
export enum PlayerEvents {
    /** 播放失败 */
    Error = "play-back-error",
    /** 播放状态改变 */
    StateChanged = "play-state-changed",
    /** 进度更新 */
    ProgressChanged = "time-updated",
    /** 音乐改变 */
    MusicChanged = "music-changed",
    /**
     * 播放队列内容改变（增/删/整批替换）。
     *
     * 预加载器订阅它，在 `addNext` / `removeMusic` / `appendMusicQueue` 之后重算目标；
     * **不改变当前歌曲**，因此与 `MusicChanged` 分开。
     */
    QueueChanged = "queue-changed",
    /**
     * 结算当前播放事件（T43 回响埋点）。
     *
     * 只在**生命周期边界**派发：切歌前 / 自然播完时。订阅方（`echo/recorder`）据此
     * 把「上一段播放」落一条 `playEvents`；无载荷 —— 歌曲、时长、上下文都由订阅方自己持有。
     */
    PlayEventFlush = "play-event-flush",
    /** 音量改变 */
    VolumeChanged = "volume-changed",
    /** 播放结束 */
    // PlayEnd = "play-end",
    /** modechange */
    RepeatModeChanged = "repeat-mode-changed",
    /** 歌词改变 */
    CurrentLyricChanged = "current-lyric-changed",
    /** 整体歌词改变 */
    LyricChanged = "lyric-changed",
}


/** 当前时间信息 */
export interface CurrentTime {
    currentTime: number;
    duration: number;
}

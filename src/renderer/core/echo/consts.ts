/**
 * @file renderer/core/echo/consts.ts
 * @description
 * 回响（R2 播放统计）常量（ARCHITECTURE-v2 §6.2）。
 *
 * 落位纪律：**不放 `common/constant.ts`**（那是 T04 独占文件）。
 * 这些值全部来自 PRD 附录 A.4 的确认结论，改动即改变 17 项指标口径，必须同步文档。
 */
export const ECHO = {
    /** 计次门限的**上限**：实际门限 = `duration > 0 ? min(LISTEN_MIN_MS, duration*500) : LISTEN_MIN_MS` */
    LISTEN_MIN_MS: 30_000,
    /** 会话切分：相邻事件间隔 > 15min 视为「另一口气」（取代基线的 5min） */
    SESSION_GAP_MS: 900_000,
    /** 深夜区间 [0, 5)（取代基线的 23–5） */
    NIGHT_START_HOUR: 0,
    NIGHT_END_HOUR: 5,
    /** 专注度：TOP 歌手占比超过该值算「集中」 */
    FOCUS_RATIO: 0.5,
    /** 切走榜入榜门槛（曲目级播放次数） */
    SKIP_MIN_PLAYS: 5,
    /** 单次事件的「被切走」判定：played/duration < 0.3 且 played >= 10s 且未完播 */
    SKIP_EVENT_RATIO: 0.3,
    SKIP_EVENT_MIN_SEC: 10,
    /** 完播：played/duration >= 0.9 */
    COMPLETE_RATIO: 0.9,
    /** TOP 榜单条数 */
    TOP_SONG_LIMIT: 14,
    TOP_ARTIST_LIMIT: 10,
    TOP_ALBUM_LIMIT: 12,
    /** 常听歌单展示条数（一行卡片刚好放得下） */
    TOP_SHEET_LIMIT: 6,
} as const;

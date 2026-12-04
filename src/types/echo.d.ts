/**
 * 回响（播放事件 / 播放位置 / 月度报表）类型 —— P0-8 / P0-9 / P1-4
 *
 * 与现有实现的区别：
 * - **新增 `playEvents` 表**，与原有「最近播放」(`recentlyPlayList`，存 localStorage/IDB 偏好)
 *   解耦：回响要累计 `playedSec`，最近播放只要「最近听过的 N 首」；
 * - **新增 `playPositions` 表**，现有只有全局 `currentProgress`，无法按曲记忆；
 * - **新增 `playFirstSeen` 表**，避免「新发现占比」扫全表（D-14）。
 */

declare namespace IEcho {
    /**
     * 单次播放事件（一条 = 一次「开始播放 → 切走/播完」）
     *
     * 必须累计 `playedSec` 而不是 `endedAt - startedAt`：
     * 暂停 30 分钟再听，差值法会把暂停算进去，完播率直接失真。
     */
    interface IPlayEvent {
        id: string;
        /** 音源源 key（可能是脚本源） */
        platform: string;
        /** 歌曲 id */
        musicId: string;
        /** 歌名快照（不能只存 id —— 歌曲可能从 musicStore 被清理） */
        title: string;
        /** 歌手快照 */
        artist: string;
        /**
         * 专辑名快照（**可选**）。
         *
         * v5 起新写入的事件会带；历史事件没有这个字段（`undefined`）。
         * 回响的「TOP 专辑」与刷歌的「专辑扩展」都读它 ——
         * 缺失时那两项退化为空，不是数据错误，不要当成 bug 修。
         */
        album?: string;
        /**
         * 专辑 id 快照（可选）。
         *
         * 回响的「常听专辑」靠它跳专辑详情页；历史事件没有该字段，
         * 那些专辑卡只展示、不可点。
         */
        albumId?: string;
        /** 封面快照 */
        artwork?: string;
        /** 播放开始时间戳 */
        startedAt: number;
        /** 结束（切走/播完/关闭）时间戳 */
        endedAt: number;
        /** 实际播放时长（秒，累计值） */
        playedSec: number;
        /** 歌曲总时长（秒） */
        duration: number;
        /** playedSec / duration >= 0.9 */
        completed: boolean;
        /** playedSec < 10s 视为误触/切走 */
        skipped: boolean;
        /** 播放上下文（v2 新增 `recommend`） */
        context: "sheet" | "search" | "history" | "local" | "queue" | "recommend";
        /** 上下文 id（歌单 id / 搜索关键词等） */
        contextId?: string;
        /**
         * `startedAt` 所在小时（0–23）。
         *
         * 写事件时算好：T44 的 24 桶与「深夜」判定都读它，避免报告期对每条事件再解一次时间。
         */
        hour: number;
        /**
         * 会话 id：相邻事件间隔 > `SESSION_GAP_MS`(15min) 时换新值。
         *
         * 供 T44 算「一口气听了多久」（最长会话时长）。
         */
        sessionId: string;
    }

    /** 播放位置（按曲记忆，上限 500 条，超限淘汰最久未更新） */
    interface IPlayPosition {
        /** `${platform}:${id}` */
        key: string;
        /** 位置（秒） */
        position: number;
        /** 更新时间（淘汰依据） */
        updatedAt: number;
    }

    /** 首次播放记录（新发现占比的根基） */
    interface IPlayFirstSeen {
        /** `${platform}:${musicId}` */
        key: string;
        /** 首次播放时间 */
        firstPlayedAt: number;
    }

    /** 月度缓存（预留表 `playMonthlySummary`，D-6 决定默认不启用） */
    interface IPlayMonthlySummary {
        /** "yyyy-MM" */
        month: string;
        /** 聚合结果的版本号，口径变化时自增以触发重算 */
        version: number;
        /** 生成时间 */
        generatedAt: number;
        /** 明细条数 */
        eventCount: number;
    }

    /** 单曲统计项（多个指标复用） */
    interface ISongStat {
        platform: string;
        musicId: string;
        title: string;
        artist: string;
        /** 次数 */
        count: number;
    }

    /**
     * 月度报表（**@deprecated 由 `IEchoStats` 取代（R2 口径 17 项）**）
     *
     * 保留定义是因为既有单测仍引用它；新代码一律用 `IEchoStats`。
     * 全部由 `playEvents` 一次查询 + 一次遍历算出（不预聚合）。
     */
    interface IMonthlyReport {
        /** "yyyy-MM" */
        month: string;
        /** 生成时间 */
        generatedAt: number;
        /** 播放次数（事件条数） */
        playCount: number;
        /** 听歌总首数（去重 platform+musicId） */
        uniqueSongCount: number;
        /** 不同歌手数 */
        uniqueArtistCount: number;
        /** 听歌天数 */
        listeningDays: number;
        /** 累计收听时长（秒） */
        totalPlayedSec: number;
        /** 新发现占比（0~1） */
        newSongRatio: number;
        /** 最长断更天数 */
        longestGapDays: number;
        /** 单曲循环之王 */
        topLoopSong?: ISongStat;
        /** 深夜（[0,5)，见 `ECHO.NIGHT_START_HOUR/NIGHT_END_HOUR`）听过最多的歌 */
        topNightSong?: ISongStat;
        /** 最常被切走的歌 */
        mostSkippedSong?: ISongStat;
        /** 一口气听了多久（秒） */
        longestSessionSec: number;
        /** 24 小时分布（长度 24） */
        hourHistogram: number[];
        /** 按日期的播放次数（键 "yyyy-MM-dd"） */
        dailyHeatmap: Record<string, number>;
    }

    /** 报告范围 */
    type EchoRange = "MONTH" | "YEAR" | "ALL";

    /** 环比（T44）：没有上一期数据时是 `first`，**不要**编「比上期多 100%」 */
    type IEchoComparison =
        | { kind: "first" }
        | {
              kind: "compare";
              /** 上期标识（上月 "2026-10" / 去年 "2025"） */
              prevPeriod: string;
              /** 上期基础量（T45 用它算文案，比例口径只认这四个） */
              prev: {
                  playCount: number;
                  totalPlayedSec: number;
                  uniqueSongCount: number;
                  uniqueArtistCount: number;
                  listeningDays: number;
              };
          };

    /** 单曲/歌手/专辑统计项（含展示所需字段） */
    interface IEchoSongStat extends ISongStat {
        /** 累计播放秒数 */
        playedSec: number;
        album?: string;
        artwork?: string;
    }

    /** 歌单统计项（「常听歌单」用） */
    interface IEchoSheetStat {
        /** 歌单 id（`playEvents.contextId`） */
        id: string;
        /** 歌单名（报告层用 `sheets` 表补全，找不到时为空串） */
        title: string;
        /** 歌单封面 */
        artwork?: string;
        /** 该歌单下歌曲的播放次数 */
        count: number;
        /** 累计播放秒数 */
        playedSec: number;
    }

    /** 切走榜曲目（含原文案需要的总播放/完播次数） */
    interface IEchoSkippedSong extends ISongStat {
        /** 该曲被切走的次数（`count` 同为切走次数，历史语义保留） */
        count: number;
        /** 该曲总播放次数 */
        playedTimes: number;
        /** 该曲「听到最后」（完播）次数 */
        completedTimes: number;
    }

    /**
     * 回响报告（T44，**一次遍历算出的 17 项 + 展示原料**）。
     *
     * 口径常量见 `renderer/core/echo/consts.ts`（ECHO）；逐项定义见 PRD 3.2.2。
     */
    interface IEchoStats {
        range: EchoRange;
        /** "2026-11" | "2026" | "ALL" */
        period: string;
        generatedAt: number;
        /** 参与计算的事件条数（缓存失效判据） */
        eventCount: number;

        // ── 1–5 基础量 ──
        /** 1 听歌总首数（去重 platform+musicId） */
        uniqueSongCount: number;
        /** 2 播放次数（事件条数） */
        playCount: number;
        /** 3 累计收听时长（秒） */
        totalPlayedSec: number;
        /** 4 不同歌手（splitArtists 拆分后去重） */
        uniqueArtistCount: number;
        /** 5 听歌天数 */
        listeningDays: number;

        // ── 6–10 时间维度 ──
        /** 6 最长连续听歌天数 */
        longestStreakDays: number;
        /** 7 最长断更天数（起点补上期最后一个播放日） */
        longestGapDays: number;
        /** 8 峰值日 */
        peakDay: { date: string; count: number } | null;
        /** 9 峰值时段（0–23） */
        peakHour: { hour: number; count: number } | null;
        /** 10 专一度：按播放次数降序累加，首次达到 50% 时的曲目数 */
        focusSongCount: number;

        // ── 11–17 结论型 ──
        /** 11 新发现（ratio 除数为 0 时 null） */
        newDiscovery: { count: number; ratio: number | null };
        /** 12 深夜（[0,5)）听过最多的歌 */
        topNightSong: ISongStat | null;
        /** 13 切走榜第一（要求该曲播放次数 >= SKIP_MIN_PLAYS） */
        mostSkippedSong: IEchoSkippedSong | null;
        /** 14 单曲循环之王（播放次数最多） */
        topLoopSong: ISongStat | null;
        /** 15 完播率（除数为 0 时 null） */
        completionRate: number | null;
        /** 16 新收藏数（favortie 歌单在范围内新增） */
        newFavoriteCount: number;
        /** 17 一口气听了多久（最长会话的 ΣplayedSec，秒） */
        longestSessionSec: number;

        // ── 图表数据（17 项之外的展示原料） ──
        /** 24 小时分布（长度 24） */
        hourHistogram: number[];
        /** "yyyy-MM-dd" → 次数 */
        dailyHeatmap: Record<string, number>;
        /** TOP 曲目（≤ TOP_SONG_LIMIT） */
        topSongs: IEchoSongStat[];
        /** TOP 歌手（含平均单次播放秒数） */
        topArtists: (IEchoSongStat & { avgPlayedSec: number })[];
        /** TOP 专辑（含封面） */
        topAlbums: (IEchoSongStat & { artwork?: string; albumId?: string })[];
        /** 常听歌单（按播放次数排序；历史事件没有歌单上下文时为空） */
        topSheets: IEchoSheetStat[];

        /** 环比信息（ALL 范围固定 `{ kind: "first" }`，不做环比） */
        comparison: IEchoComparison;
    }
}

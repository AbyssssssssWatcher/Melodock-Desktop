/**
 * 推荐 / 刷歌队列 / 不喜欢黑名单类型（P0-19 ~ P0-22）
 *
 * 关键设计（ARCHITECTURE §5.1 / §5.4）：
 * - `RecommendSnapshot` 主键是 `${platform}:${date}:${kind}`（D-12 修正），同一天重复进入命中缓存；
 * - 刷歌队列与歌单**物理隔离**（不进 `sheets` 表、不出现在「我的」、不参与聚合与同步）；
 * - 不喜欢用**双键**匹配：`platform + musicId` 精确 + `normKey` 跨平台同曲。
 */

declare namespace IRecommend {
    /** 推荐类型：每日推荐 / 热门 */
    type RecommendKind = "daily" | "hot";

    /** 推荐快照（一平台一天一类一行） */
    interface IRecommendSnapshot {
        /** `${platform}:${yyyy-MM-dd}:${kind}` */
        id: string;
        platform: OnlinePlatform;
        /** yyyy-MM-dd */
        date: string;
        kind: RecommendKind;
        /** 拉取时间戳 */
        fetchedAt: number;
        /** 歌曲列表（推荐量级 ≤100，直接内嵌） */
        musicList: IMusic.IMusicItem[];
    }

    /** 刷歌队列（单行，`id` 恒为 `default`） */
    interface IRecommendQueue {
        id: "default";
        /** 队列所属自然日，跨天重置 */
        date: string;
        /** 队列项：只存引用 + 来源，详情从 musicStore / 快照取 */
        items: IRecommendQueueItem[];
        /** 当前游标（已播到第几项） */
        cursor: number;
        /** 当日已播 normKey（跨平台去重口径） */
        playedKeys: string[];
        updatedAt: number;
    }

    /** 刷歌队列项 */
    interface IRecommendQueueItem {
        /** 音源源 key（PlatformKey，可能是脚本源如 kg） */
        platform: string;
        /** 歌曲 id */
        id: string;
        /** 来源标识：`wy:daily` / `tx:hot` / `aggregate:xxx` */
        from: string;
        /** 入队时间 */
        addedAt: number;
    }

    /** 不喜欢的歌曲（双键匹配） */
    interface IDislikeItem {
        /** `${platform}:${musicId}` */
        id: string;
        platform: string;
        musicId: string;
        /** 归一化 key（跨平台同曲屏蔽，口径与聚合去重一致） */
        normKey?: string;
        /** 歌名快照（UI 展示用） */
        title: string;
        /** 歌手快照 */
        artist: string;
        /**
         * 专辑快照（v5 新增，可选）。
         *
         * 只用来给「不喜欢管理」展示与人工核对，**不参与**匹配
         * （匹配口径是 `platform + musicId` 与 `normKey`，见 PRD P0-22 验收 2）。
         */
        album?: string;
        createdAt: number;
    }
}

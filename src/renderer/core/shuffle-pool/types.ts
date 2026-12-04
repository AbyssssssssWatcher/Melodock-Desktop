/**
 * @file renderer/core/shuffle-pool/types.ts
 * @description
 * 隐藏候选池的**行结构**与**外部依赖端口**（`IPoolStore` / `IPoolSource`）。
 *
 * ## 为什么端口单独抽出来
 *
 * 这一层的抓取编排（`crawler.ts`）要能在三个环境里跑：
 * 1. 生产：独立 Dexie 库 + `PlatformAdapter`（走 IPC 到主进程）；
 * 2. 单测（Node + tsx）：内存版 `IPoolStore` + 假 `IPoolSource`，**零 IO、零网络**；
 * 3. 将来的探针脚本：直接喂主进程适配器打真网络。
 *
 * 依赖收成两个接口后，`plan.ts` / `score.ts` 是纯函数，`crawler.ts` 只依赖端口，
 * 三个环境共用同一份编排逻辑 —— 单测验证过的行为就是线上行为。
 *
 * ## 为什么用独立数据库
 *
 * 主库 `music-sheet-db.ts` 是**独占文件**（schema 只允许一个任务改），
 * 而且这四张表是**纯本地派生数据**：删掉只是「重新爬一遍」，
 * 不该混进主库的备份白名单 / 迁移链，更不该因为一次 schema 变更牵连老用户。
 */

import type {
    IRemoteSheet,
    IRemoteSheetBrief,
    ISheetTagGroup,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/**
 * 抓过的歌单（防重复抓 + 记录「这张歌单属于哪个标签」）。
 *
 * 歌单是**标签的载体**：`tagKey` 把「歌单 → 标签」固化下来，
 * 将来想反查「这个标签下我抓过哪些歌单」不用再请求平台。
 */
export interface IPoolPlaylistRow {
    /** `${platform}:${id}` */
    key: string;
    platform: string;
    id: string;
    title: string;
    /** `${platform}:${tagId}`，这个歌单是从哪个标签抓到的 */
    tagKey: string;
    /** 抓取时间戳（24h 内不重复抓的依据） */
    fetchedAt: number;
    /** 实际落库的曲目数（详情返回的条数，不是平台声明的总数） */
    songCount: number;
}

/** 歌曲在池子里的状态 */
export type PoolSongState = "new" | "liked" | "disliked";

/**
 * 有标签的歌曲 —— 池子的主体。
 *
 * 存**完整歌曲对象**而不是 id 引用：推荐时直接拿去播放，
 * 不必再回主库查 `musicStore`（那些歌大多不在用户库里，查不到）。
 */
export interface IPoolSongRow {
    /** `songKeyOf(song)`（口径以 `core/recommend/keys` 为准，不手拼） */
    key: string;
    /** 完整歌曲对象，推荐时直接取用 */
    song: IMusic.IMusicItem;
    /** `tagKey[]`：同一首歌在多个标签的歌单里出现过就有多个（去重） */
    tags: string[];
    state: PoolSongState;
    /** 首次进池时间（统计「新发现」用） */
    firstSeenAt: number;
    /** 最近一次在歌单里再出现的时间（30 天淘汰的依据） */
    updatedAt: number;
}

/**
 * 标签权重（种子命中 + 用户反馈）。
 *
 * `weight` 的量纲是 -2 ~ 2，正=偏好、负=反感；
 * 一首歌的得分就是它所有标签权重的和（见 `score.ts`）。
 */
export interface ITagWeightRow {
    /** `${platform}:${tagId}` */
    key: string;
    platform: string;
    tagId: string;
    name: string;
    /** 分组名（语种 / 风格 / 场景 / 情感 / 主题） */
    group: string;
    /** 归一化后的权重，-2 ~ 2 */
    weight: number;
    /**
     * 被多少首种子歌命中（累计权重，调试 / 解释用）。
     *
     * 它同时是「这一行是不是种子算出来的」标志：
     * `seedHits > 0` = 上一次由种子写回，可以和本次种子混合；
     * `seedHits === 0` 且 `weight !== 0` = **只有用户反馈**，绝不能覆盖。
     */
    seedHits: number;
    updatedAt: number;
}

/** 运行状态（`lastRunAt` / `tagCursor` / `lastStats`） */
export interface IPoolMetaRow {
    key: string;
    value: unknown;
}

/**
 * 种子歌：收藏或播放历史里的一首歌。
 *
 * `weight` 的口径（见 `plan.seedWeightOfPlayCount`）：
 * - 收藏 = 1.0（用户明确表态过）；
 * - 历史 = `min(1, 播放次数 / 3)`（听 3 次封顶，之后不再加权）。
 */
export interface ISeedSong {
    /** `songKeyOf(song)` */
    key: string;
    /** 0 ~ 1 */
    weight: number;
    /**
     * 歌手原名（收藏 / 播放历史里的快照）。
     *
     * 用于「同歌手兜底」：首轮池子只有几千首，种子歌很可能**一首都没抓到**，
     * 这时拿歌手名去池子里找同歌手的歌，用它们的标签 × 0.5 作为弱证据
     * （见 `plan.accumulateTagWeights`）。
     */
    artist?: string;
}

/** 平台数据源端口（生产实现直接包 `PlatformAdapter`） */
export interface IPoolSource {
    /**
     * 歌单广场的分类标签（分组 → 标签）。
     *
     * 平台不支持或请求失败时**返回空数组、不抛错**（适配器已保证）。
     *
     * @param platform 平台 key
     */
    getTagGroups(platform: SheetPlatform): Promise<ISheetTagGroup[]>;

    /**
     * 某个标签下的一页歌单摘要。
     *
     * @param platform 平台 key
     * @param tagId 标签 id（wy 是中文名、tx 是数字 categoryId）
     * @param limit 期望条数（适配器按平台上限钳制：wy 100 / tx 60）
     */
    getSquare(
        platform: SheetPlatform,
        tagId: string,
        limit: number,
    ): Promise<IRemoteSheetBrief[]>;

    /**
     * 取歌单**全量曲目**。
     *
     * ⚠️ 渲染进程的桥**没有**「按 (platform, id) 直取歌单」的通道 ——
     * 生产实现只能拼规范链接再 `PlatformAdapter.parseSheet(url)`（见 `index.ts`）。
     * 而 `parseSheet` **会抛错**（歌单广场那两个不抛），所以这个端口约定：
     *
     * - 成功 → `IRemoteSheet`（`songs` 可能为空数组，那是「歌单真的空」）；
     * - 失败 → **`null`**（由调用方计一次失败，而不是当成「0 首歌的成功」）。
     *
     * 用 `null` 而不是抛错：抓取编排（`crawler.ts`）要统一处理「失败」，
     * 而「抛异常」这种控制流在并发 worker 里容易变成漏 catch 的 unhandled rejection。
     *
     * @param platform 平台 key
     * @param id 歌单 id
     */
    getSheet(platform: SheetPlatform, id: string): Promise<IRemoteSheet | null>;
}

/**
 * 池子的行数快照（统计与冷却判断用）。
 *
 * 抽成独立接口而不是让调用方自己数：`readPoolSnapshot` 是**唯一**知道
 * 「库不可用时要返回全 0」的地方，调用方只需要读字段。
 */
export interface IPoolSnapshot {
    /** 池内歌曲数 */
    songs: number;
    /** 抓过的歌单数 */
    playlists: number;
    /** 有记录的标签数 */
    tags: number;
    /** 池内最新一首歌的 `updatedAt`（没有行时为 `null`） */
    latestSongUpdatedAt: number | null;
}

/**
 * 池子的存储端口（生产实现见 `db.ts`，单测实现是内存数组）。
 *
 * 刻意只暴露「按主键读写 + 全量读」：MVP 规模 5000 首以内，
 * 每次同步全量读一次比维护一堆二级索引简单得多，也不会有索引漂移的坑。
 */
export interface IPoolStore {
    getPlaylist(key: string): Promise<IPoolPlaylistRow | undefined>;
    putPlaylist(row: IPoolPlaylistRow): Promise<void>;

    getSong(key: string): Promise<IPoolSongRow | undefined>;
    putSong(row: IPoolSongRow): Promise<void>;
    getAllSongs(): Promise<IPoolSongRow[]>;
    /** 批量删除（清理用；空数组应当是 no-op） */
    deleteSongs(keys: string[]): Promise<void>;

    putTagWeight(row: ITagWeightRow): Promise<void>;
    getAllTagWeights(): Promise<ITagWeightRow[]>;

    getMeta<T>(key: string): Promise<T | undefined>;
    setMeta(key: string, value: unknown): Promise<void>;
}

/**
 * 歌单行主键。
 *
 * @param platform 平台
 * @param id 歌单 id
 * @returns `${platform}:${id}`
 */
export function playlistKeyOf(platform: string, id: string): string {
    return `${platform ?? ""}:${id ?? ""}`;
}

/**
 * 标签键（**全项目唯一口径**，不要在手拼）。
 *
 * 与 `core/recommend/keys` 的 `songKey` 用的是两套分隔符，这是有意的：
 * 歌曲集合键（`platform|musicId`）要给人看、要能塞进 `Set` 打印；
 * 标签键只做数据库主键，`: `与平台的既有约定一致（`${platform}:${musicId}`）。
 *
 * @param platform 平台
 * @param tagId 标签 id
 * @returns `${platform}:${tagId}`
 */
export function tagKeyOf(platform: string, tagId: string): string {
    return `${platform ?? ""}:${tagId ?? ""}`;
}

/**
 * 拆标签键（**只按第一个 `:` 劈**，平台 key 里理论上可以出现 `:`）。
 *
 * @param key 标签键
 * @returns 平台 + 标签 id；非法输入返回空串
 */
export function splitTagKey(key: string): { platform: string; tagId: string } {
    const raw = typeof key === "string" ? key : "";
    const at = raw.indexOf(":");
    if (at < 0) {
        return { platform: "", tagId: raw };
    }
    return { platform: raw.slice(0, at), tagId: raw.slice(at + 1) };
}

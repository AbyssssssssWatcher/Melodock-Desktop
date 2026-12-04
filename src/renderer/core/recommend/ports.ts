/**
 * @file renderer/core/recommend/ports.ts
 * @description
 * 刷歌推荐引擎的所有**外部依赖端口**（事件源 / 平台适配器 / 歌手 id 反查 /
 * 「我喜欢」种子 / 不喜欢存储）。
 *
 * ## 为什么每个模块都走端口
 *
 * 这一层要在三个环境里跑：
 * 1. 生产（渲染进程）：Dexie + `PlatformAdapter`（走 IPC 到主进程）；
 * 2. 单测（Node + tsx）：内存数组，零 IO；
 * 3. 探针（`tools/probe-recommend.ts`）：可以直接用主进程适配器打真实网络，
 *    也可以喂一份 JSON 播放历史。
 *
 * 把依赖收成 5 个接口之后，`profile / candidates / rank / pipeline` 全部是纯逻辑，
 * 三个环境共用同一份实现 —— 探针验证过的行为就是线上行为。
 */

import type {
    IRemoteAlbum,
    IRemoteAlbumBrief,
    IRemoteArtist,
    IRemoteArtistBrief,
    ISearchPage,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/**
 * 播放事件源（回响已经在记的那张表，**不要另建一套播放记录**）。
 */
export interface IPlayEventSource {
    /**
     * 取 `[fromMs, toMs]` 内的事件（按 `startedAt` 升序）。
     *
     * @param fromMs 起点（含）
     * @param toMs 终点（含）
     */
    loadEvents(fromMs: number, toMs: number): Promise<IEcho.IPlayEvent[]>;
    /**
     * 只数条数（全历史播放次数用；缺省时调用方退化为「取回来再数」）。
     *
     * @param fromMs 起点（含）
     * @param toMs 终点（含）
     */
    countEvents?(fromMs: number, toMs: number): Promise<number>;
}

/**
 * 平台适配器端口（签名与 `PlatformAdapter` 完全一致，生产实现直接传它）。
 *
 * `platform` 用 `SheetPlatform` 而不是 `string`：插件源的 key 不在这里，
 * 调用方必须先过 `toSheetPlatform()` 窄化 —— 这一步把「把插件源 key 当内置平台
 * 传下去 → 桥那边走错分支」挡在编译期。
 */
export interface IRecommendAdapterPort {
    /**
     * 按名字搜歌手（**没有 artistId 时的反查入口**）。
     *
     * @param platform 平台
     * @param keyword 歌手名
     * @param limit 条数
     */
    searchArtists(
        platform: SheetPlatform,
        keyword: string,
        limit?: number,
    ): Promise<IRemoteArtistBrief[]>;
    /**
     * 歌手详情 + 热门歌曲。
     *
     * @param platform 平台
     * @param artistId 歌手 id
     * @param limit 歌曲条数
     */
    getArtistDetail(
        platform: SheetPlatform,
        artistId: string,
        limit?: number,
    ): Promise<IRemoteArtist>;
    /**
     * 专辑详情 + 曲目。
     *
     * @param platform 平台
     * @param albumId 专辑 id
     */
    getAlbumDetail(platform: SheetPlatform, albumId: string): Promise<IRemoteAlbum>;
    /**
     * 按名字搜专辑（可选能力；缺失时专辑扩展整体跳过）。
     *
     * @param platform 平台
     * @param keyword 关键词
     * @param page 页码（1-based）
     * @param limit 每页条数
     */
    searchAlbums?(
        platform: SheetPlatform,
        keyword: string,
        page?: number,
        limit?: number,
    ): Promise<ISearchPage<IRemoteAlbumBrief>>;
}

/** 歌手名 → 各平台 id 的解析结果 */
export interface IArtistIdHit {
    /** 平台 */
    platform: SheetPlatform;
    /** 平台内的歌手 id */
    id: string;
    /** 平台返回的展示名（可能与查询名写法不同，如 `宇多田光 (宇多田ヒカル)`） */
    name?: string;
}

/**
 * 歌手 id 反查端口。
 *
 * ## 为什么需要它
 *
 * `echo` 的播放事件里**只有歌手名字，没有 artistId**（`recorder.ts` 写的是
 * `musicItem.artist`，而 `IMusicItem` 本来就没有 artistId 字段）。
 * 而 `getArtistDetail(artistId)` 必须要 id —— 中间必须有这一次反查。
 *
 * 实现必须**按名字缓存**（一次会话内不重复查）：刷歌每 30 首就会重新走一遍
 * 候选扩展，不缓存等于每次几十个搜索请求。
 */
export interface IArtistIdResolver {
    /**
     * 解析歌手名 → 各平台 id（按平台优先级排序，`tx → kw → wy`）。
     *
     * @param name 歌手名（`splitArtists` 拆出来的单个名字）
     * @returns 命中的平台 id；查不到返回空数组（**不抛错**）
     */
    resolve(name: string): Promise<IArtistIdHit[]>;
}

/**
 * 「我喜欢」种子源（冷启动用）。
 *
 * 用户原话：「我当前收藏的歌单、导入的歌曲只能作为参考」——
 * 所以在有播放历史时它**不参与**推荐；只有画像为空（新用户 / 刚清库）时
 * 才作为种子，避免刷歌页一片空白。
 */
export interface IFavoriteSource {
    /**
     * 取「我喜欢」前 N 首。
     *
     * @param limit 条数
     */
    loadFavorites(limit: number): Promise<IMusic.IMusicItem[]>;
}

/** 不喜欢存储端口（生产实现是 Dexie 的 `dislikeItems` 表） */
export interface IDislikeStore {
    /** 写入一行（同主键覆盖） */
    put(row: IRecommend.IDislikeItem): Promise<void>;
    /**
     * 读一行。
     *
     * @param id `dislikeRowId()` 拼出来的主键
     */
    get(id: string): Promise<IRecommend.IDislikeItem | undefined>;
    /** 读全量（黑名单规模在几百条量级，全量读后内存聚合） */
    getAll(): Promise<IRecommend.IDislikeItem[]>;
    /**
     * 删一行（幂等：不存在也不报错）。
     *
     * @param id 主键
     */
    delete(id: string): Promise<void>;
}

/** 推荐引擎的全部外部依赖 */
export interface IRecommendDeps {
    /** 播放事件源（回响的 `playEvents`） */
    events: IPlayEventSource;
    /** 平台适配器（生产传 `PlatformAdapter`） */
    adapter: IRecommendAdapterPort;
    /** 歌手 id 反查（带缓存的生产实现见 `singleton.ts`） */
    artistIds: IArtistIdResolver;
    /** 冷启动种子 */
    favorites: IFavoriteSource;
    /** 不喜欢黑名单 */
    dislikes: IDislikeStore;
    /** 当前时间（单测注入） */
    now?: () => number;
    /** 随机源（单测注入，保证出队结果可复现） */
    random?: () => number;
}

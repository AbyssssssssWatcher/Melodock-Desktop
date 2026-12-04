/**
 * @file platform-adapter/preload.ts
 * @description
 * `platform-adapter` 的 preload 桥：把主进程的搜索能力挂到
 * `window["@shared/platform-adapter"]`，供渲染进程（搜索页）调用。
 *
 * 通道名**逐字复用** `main/ipc.ts` 的 `PLATFORM_ADAPTER_CHANNELS`。
 * 这里不能 import `main/ipc.ts`（会把 axios / node 内置模块打进 preload bundle），
 * 所以常量内联一份，两边靠「注释 + 同名字符串」保持一致。
 */
import { contextBridge, ipcRenderer } from "electron";

/** 通道名（必须与 `main/ipc.ts` 的 `PLATFORM_ADAPTER_CHANNELS` 完全一致） */
const CHANNELS = {
    search: "@shared/platform-adapter/search",
    parseSheet: "@shared/platform-adapter/parse-sheet",
    resolveUrlLike: "@shared/platform-adapter/resolve-url-like",
    listAdapters: "@shared/platform-adapter/list-adapters",
    /** 可作导入源的适配器（含 `verified:false` 但 `importSource:true` 的波点） */
    listImportAdapters: "@shared/platform-adapter/list-import-adapters",
    recommendNewSongs: "@shared/platform-adapter/recommend-new-songs",
    recommendPlaylists: "@shared/platform-adapter/recommend-playlists",
    toplists: "@shared/platform-adapter/toplists",
    getFeed: "@shared/platform-adapter/get-feed",
    accountDailyRecommend: "@shared/platform-adapter/account-daily-recommend",
    /** 账号推荐 5 分类（主进程 `main/ipc.ts` 的同名通道） */
    accountFeed: "@shared/platform-adapter/account-feed",
    /** 账号「收藏的专辑」（主进程 `main/ipc.ts` 的同名通道） */
    accountAlbums: "@shared/platform-adapter/account-albums",
    /** 平台自己的私人 FM（主进程 `main/ipc.ts` 的同名通道） */
    personalFm: "@shared/platform-adapter/personal-fm",
    /** 平台自己的探索歌曲流（主进程 `main/ipc.ts` 的同名通道） */
    exploreFeed: "@shared/platform-adapter/explore-feed",
    lyric: "@shared/platform-adapter/lyric",
    sheetTags: "@shared/platform-adapter/sheet-tags",
    sheetSquare: "@shared/platform-adapter/sheet-square",
    toplistDetail: "@shared/platform-adapter/toplist-detail",
    artistSearch: "@shared/platform-adapter/artist-search",
    /** 专辑搜索（主进程 `main/ipc.ts` 的同名通道） */
    albumSearch: "@shared/platform-adapter/album-search",
    /** 歌单搜索（主进程 `main/ipc.ts` 的同名通道） */
    sheetSearch: "@shared/platform-adapter/sheet-search",
    artistDetail: "@shared/platform-adapter/artist-detail",
    artistSongs: "@shared/platform-adapter/artist-songs",
    albumDetail: "@shared/platform-adapter/album-detail",
    /** 歌单详情 + 曲目（主进程 `main/ipc.ts` 的同名通道；按平台 + 歌单 id 直接取） */
    sheetDetail: "@shared/platform-adapter/sheet-detail",
    artistAlbums: "@shared/platform-adapter/artist-albums",
    comments: "@shared/platform-adapter/comments",
    songStats: "@shared/platform-adapter/song-stats",
    /** 收藏写入（主进程 `main/ipc.ts` 的同名通道） */
    setSongLiked: "@shared/platform-adapter/set-song-liked",
    likedSongs: "@shared/platform-adapter/liked-songs",
} as const;

/** 首页 feed 卡片类型（与主进程 `FeedKind` 一致） */
type FeedKindLike = "daily" | "hot" | "new";

/** 账号推荐 5 分类（与主进程 `AccountFeedKind` 一致） */
type AccountFeedKindLike = "daily" | "featured" | "liked" | "playlists" | "radio";

/** 账号推荐分类的一页（与主进程 `IAccountFeedPage` 结构一致） */
interface IAccountFeedPageLike {
    available: boolean;
    needLogin: boolean;
    itemType: "song" | "sheet";
    items: Array<IRemoteSongLike | Record<string, unknown>>;
    hasMore: boolean;
}

/** 账号「收藏的专辑」的一页（与主进程 `IAccountAlbumPage` 结构一致） */
interface IAccountAlbumPageLike {
    available: boolean;
    needLogin: boolean;
    items: Array<Record<string, unknown>>;
}

/** 适配器元信息（只含可序列化字段） */
interface IAdapterInfoLike {
    key: string;
    name: string;
    tier: number;
    verified: boolean;
    /** 只作导入源放行（`verified:false` 但可出现在导入页下拉） */
    importSource?: boolean;
}

/**
 * 收藏写入结果（与主进程 `ISetSongLikedResult` 结构一致）。
 *
 * 本地再声明一份的理由和上面几个 `Like` 接口相同：preload 不能 import `main/`（会打进
 * axios / node 内置模块），两边靠「同名 + 同结构 + 注释」保持一致。
 */
interface ISetSongLikedResultLike {
    ok: boolean;
    reason: "ok" | "not_logged_in" | "unsupported" | "failed";
    detail?: string;
}

/** 搜索入参（跨 IPC 只能是纯数据） */
interface IPlatformSearchParams {
    keyword: string;
    page?: number;
    platform?: string;
}

/** 歌曲结构（与主进程 `IRemoteSong` 结构一致，可直接当 `IMusic.IMusicItem` 用） */
interface IRemoteSongLike {
    platform: string;
    id: string;
    title: string;
    artist: string;
    artists?: string[];
    duration: number;
    album?: string;
    albumId?: string;
    artwork?: string;
    $raw?: unknown;
}

/** 单平台搜索结果（与主进程 `IPlatformSearchResult` 结构一致） */
interface IPlatformSearchResultLike {
    platform: string;
    keyword: string;
    page: number;
    pageSize: number;
    total: number;
    isEnd: boolean;
    totalCapped?: boolean;
    songs: IRemoteSongLike[];
}

contextBridge.exposeInMainWorld("@shared/platform-adapter", {
    search: (params: IPlatformSearchParams): Promise<IPlatformSearchResultLike[]> =>
        ipcRenderer.invoke(CHANNELS.search, params),
    /** 解析歌单/单曲链接，返回 { kind, sheet|song } */
    parseSheet: (urlLike: string): Promise<unknown> =>
        ipcRenderer.invoke(CHANNELS.parseSheet, urlLike),
    /** 展开短链（主进程持有代理与 header，渲染侧不许自己请求） */
    resolveUrlLike: (text: string): Promise<string> =>
        ipcRenderer.invoke(CHANNELS.resolveUrlLike, text),
    /** 可用适配器元信息（用于平台选择器，不写死数组） */
    listAdapters: (): Promise<IAdapterInfoLike[]> => ipcRenderer.invoke(CHANNELS.listAdapters),
    /**
     * 可作导入源的适配器（`verified || importSource`）。
     *
     * **只给导入歌单页的平台下拉用**：波点在这里出现，但不在 `listAdapters()` /
     * 聚合搜索 / 搜索结果筛选里（产品裁决，见 `main/registry.ts`）。
     */
    listImportAdapters: (): Promise<IAdapterInfoLike[]> =>
        ipcRenderer.invoke(CHANNELS.listImportAdapters),
    /** 公开推荐新歌（免登录）；`platform` 不传 = 网易云（向后兼容） */
    recommendNewSongs: (limit?: number, platform?: string): Promise<unknown[]> =>
        ipcRenderer.invoke(CHANNELS.recommendNewSongs, limit, platform),
    /** 公开推荐歌单（免登录）；`platform` 不传 = 网易云（向后兼容） */
    recommendPlaylists: (limit?: number, platform?: string): Promise<unknown[]> =>
        ipcRenderer.invoke(CHANNELS.recommendPlaylists, limit, platform),
    /** 榜单列表（免登录）；`platform` 不传 = 网易云（向后兼容） */
    toplists: (platform?: string): Promise<unknown[]> =>
        ipcRenderer.invoke(CHANNELS.toplists, platform),
    /**
     * 首页 feed：按**平台**取 每日推荐 / 热歌 / 新歌。
     *
     * 平台不支持或请求失败时主进程回空数组，这里不会 reject。
     */
    getFeed: (
        platform: string,
        kind: FeedKindLike,
        limit?: number,
    ): Promise<IRemoteSongLike[]> =>
        ipcRenderer.invoke(CHANNELS.getFeed, { platform, kind, limit }),
    /**
     * 账号个性化每日推荐（**需要该平台已登录**）。
     *
     * 未登录 / 凭证过期时主进程回空数组，这里不会 reject ——
     * 空数组的语义是「没有个性化数据」，由上层决定要不要用公共推荐兜底。
     */
    getAccountDailyRecommend: (
        platform: string,
        limit?: number,
    ): Promise<IRemoteSongLike[]> =>
        ipcRenderer.invoke(CHANNELS.accountDailyRecommend, { platform, limit }),
    /**
     * 账号推荐 5 分类（需要该平台已登录的分类由主进程标 `needLogin`）。
     *
     * 平台不支持 / 请求失败时主进程回 `{ available:false }`，这里不会 reject。
     * `page` 只对 `featured` 有意义（探索页「换一批」按页码换一批歌单）。
     */
    getAccountFeed: (
        platform: string,
        kind: AccountFeedKindLike,
        limit?: number,
        page?: number,
    ): Promise<IAccountFeedPageLike> =>
        ipcRenderer.invoke(CHANNELS.accountFeed, { platform, kind, limit, page }),
    /**
     * 账号「收藏的专辑」（需要该平台已登录；与 5 分类并列的独立能力）。
     *
     * 平台不支持 / 请求失败时主进程回 `{ available:false }`，这里不会 reject。
     */
    getAccountAlbums: (platform: string, limit?: number): Promise<IAccountAlbumPageLike> =>
        ipcRenderer.invoke(CHANNELS.accountAlbums, { platform, limit }),
    /**
     * 平台自己的私人 FM（汽水 / 波点）。
     * 平台不支持 / 失败时主进程回空数组，这里不 reject。
     */
    personalFm: (params: {
        platform?: string;
        mode?: string;
        scene?: string | null;
        limit?: number;
    }): Promise<IRemoteSongLike[]> => ipcRenderer.invoke(CHANNELS.personalFm, params),
    /**
     * 平台自己的探索歌曲流（目前只有汽水）。
     * 平台不支持 / 失败时主进程回空数组，这里不 reject。
     */
    exploreFeed: (params: {
        platform?: string;
        limit?: number;
        /** 分类偏好（汽水 `fresh` / `familiar` …；不传 = 默认探索流） */
        preference?: string | null;
        /** 是否重置该分类流头（不传 = 适配器进程内旧语义） */
        first?: boolean;
    }): Promise<IRemoteSongLike[]> => ipcRenderer.invoke(CHANNELS.exploreFeed, params),
    /** 按平台取歌词 */
    lyric: (platform: string, songId: string): Promise<unknown> =>
        ipcRenderer.invoke(CHANNELS.lyric, platform, songId),
    /**
     * 歌单广场的分类标签（免登录）。
     *
     * 平台未实现 / 请求失败时主进程回**空数组**，这里不会 reject。
     */
    sheetTags: (platform?: string): Promise<unknown[]> =>
        ipcRenderer.invoke(CHANNELS.sheetTags, platform),
    /**
     * 按分类取歌单广场的歌单（免登录）。
     *
     * 失败回空页（`sheets: []` / `hasMore: false`），不会 reject。
     */
    sheetSquare: (params: {
        platform?: string;
        tagId?: string;
        page?: number;
        limit?: number;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.sheetSquare, params),
    /** 榜单详情（免登录）；失败回空歌单，不 reject */
    toplistDetail: (platform?: string, toplistId?: string): Promise<unknown> =>
        ipcRenderer.invoke(CHANNELS.toplistDetail, platform, toplistId),
    /** 按名字搜歌手；失败回空数组，不 reject */
    artistSearch: (params: {
        platform?: string;
        keyword?: string;
        limit?: number;
    }): Promise<unknown[]> => ipcRenderer.invoke(CHANNELS.artistSearch, params),
    /**
     * 按关键词搜专辑（免登录）。
     *
     * 失败 / 平台不支持时主进程回 `{ items: [], isEnd: true }`，这里不会 reject。
     */
    albumSearch: (params: {
        platform?: string;
        keyword?: string;
        page?: number;
        limit?: number;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.albumSearch, params),
    /**
     * 按关键词搜歌单（免登录）。
     *
     * 失败 / 平台不支持时主进程回 `{ items: [], isEnd: true }`，这里不会 reject。
     */
    sheetSearch: (params: {
        platform?: string;
        keyword?: string;
        page?: number;
        limit?: number;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.sheetSearch, params),
    /** 歌手详情 + 首页热门歌曲；失败回空歌手 */
    artistDetail: (params: {
        platform?: string;
        artistId?: string;
        limit?: number;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.artistDetail, params),
    /** 歌手歌曲（分页，热度排序）；失败回空页 */
    artistSongs: (params: {
        platform?: string;
        artistId?: string;
        page?: number;
        limit?: number;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.artistSongs, params),
    /** 专辑详情 + 曲目；失败回空专辑 */
    albumDetail: (params: {
        platform?: string;
        albumId?: string;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.albumDetail, params),
    /**
     * 歌单详情 + 曲目（按「平台 + 歌单 id」直接取；失败回空歌单）。
     *
     * 与 `parseSheet` 的分工：`parseSheet` 只吃分享链接，波点等没有可拼接链接的
     * 账号歌单靠这一条取曲目。
     */
    sheetDetail: (params: {
        platform?: string;
        sheetId?: string;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.sheetDetail, params),
    /** 歌曲评论（只读）；失败回 `{ ok: false }` */
    comments: (params: {
        platform?: string;
        songId?: string;
        page?: number;
        limit?: number;
        /** 排序：`hot`（默认）/ `time` */
        sort?: string;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.comments, params),
    /** 歌曲互动数据（收藏数）；平台不支持时回空对象 */
    songStats: (params: {
        platform?: string;
        songId?: string;
    }): Promise<unknown> => ipcRenderer.invoke(CHANNELS.songStats, params),
    /** 歌手专辑列表；失败回空数组 */
    artistAlbums: (params: {
        platform?: string;
        artistId?: string;
        limit?: number;
    }): Promise<unknown[]> => ipcRenderer.invoke(CHANNELS.artistAlbums, params),
    /**
     * 收藏写入：把「点♥️」同步到这首歌自身平台的「我喜欢」。
     *
     * 主进程**永不 reject**（失败收敛成 `{ ok:false, reason }`），调用方不需要 try/catch。
     * 平台不支持 / 未登录 / 失败三种情况靠 `reason` 区分。
     */
    setSongLiked: (params: {
        platform?: string;
        songId?: string;
        liked?: boolean;
        /** 写接口需要的展示元数据（目前只有酷狗用） */
        meta?: { title?: string; albumId?: string; mixSongId?: string };
    }): Promise<ISetSongLikedResultLike> =>
        ipcRenderer.invoke(CHANNELS.setSongLiked, params),

    /**
     * 账号「我喜欢」全量读取（同步 / 兜底判定用）。
     *
     * 与 5 分类的 `liked` 不是一回事：那个只保证够画一屏，本方法要回答「读全了吗」。
     * 主进程**永不 reject**；适配器缺能力时回 `available:false`。
     */
    likedSongs: (params: { platform?: string; limit?: number }): Promise<unknown> =>
        ipcRenderer.invoke(CHANNELS.likedSongs, params),
});

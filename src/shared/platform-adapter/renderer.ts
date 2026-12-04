/**
 * @file platform-adapter/renderer.ts
 * @description
 * 渲染进程侧的 `platform-adapter` 客户端：只是 `window["@shared/platform-adapter"]` 的类型化包装。
 *
 * **渲染进程不许直接 import `platform-adapter/main`**（axios / node 内置模块，打包会炸）。
 * 这里只允许 `import type`（编译后被擦除）。
 *
 * 目前只暴露搜索：歌单解析、订阅同步等仍由主进程侧的业务自行调用。
 */
import type {
    AccountFeedKind,
    CommentSort,
    FeedKind,
    IAccountAlbumPage,
    ILikedSongsPage,
    IAccountFeedPage,
    IParseSheetResult,
    IPlatformSearchResult,
    IRemoteAlbum,
    IRemoteAlbumBrief,
    IRemoteArtist,
    IRemoteCommentPage,
    IRemoteSongStats,
    IRemoteArtistBrief,
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    ISearchPage,
    ISetSongLikedResult,
    ISheetSquarePage,
    ISheetSquareQuery,
    ISheetTagGroup,
    SheetPlatform,
} from "./main/types";

/** preload 暴露的模块形态 */
/**
 * 歌词结果（与主进程 ILyricResult 结构一致）。
 *
 * 本地定义一份，不从 main/lyric 导入——那个文件依赖 node 内置模块。
 */
export interface ILyricResult {
    source: string;
    rawLrc: string;
    lrc: string;
    translation?: string;
    /** 逐字时间轴（仅 QQ 音乐 QRC 可得） */
    charStarts?: Array<{ timeMs: number; starts: number[] }>;
}

/** 可用的适配器元信息（只含可序列化字段，不含 adapter 对象） */
interface IAdapterInfo {
    /** 平台 key（wy / tx / kg / kw） */
    key: string;
    /** 展示名（网易云音乐 / QQ 音乐 / 酷狗音乐…） */
    name: string;
    /** 交付等级（1 = 已实测可用） */
    tier: number;
    /** 是否实测通过 */
    verified: boolean;
    /** 只作导入源放行（`verified:false` 但可出现在导入页下拉，如波点） */
    importSource?: boolean;
}

interface IPlatformAdapterBridge {
    search: (params: { keyword: string; page?: number; platform?: string }) => Promise<IPlatformSearchResult[]>;
    parseSheet: (urlLike: string) => Promise<IParseSheetResult>;
    resolveUrlLike: (text: string) => Promise<string>;
    listAdapters: () => Promise<IAdapterInfo[]>;
    /** 可作导入源的适配器（`verified || importSource`）；只给导入页下拉用 */
    listImportAdapters: () => Promise<IAdapterInfo[]>;
    recommendNewSongs: (limit?: number, platform?: string) => Promise<unknown[]>;
    recommendPlaylists: (limit?: number, platform?: string) => Promise<unknown[]>;
    toplists: (platform?: string) => Promise<unknown[]>;
    getFeed: (platform: string, kind: FeedKind, limit?: number) => Promise<IRemoteSong[]>;
    getAccountDailyRecommend: (platform: string, limit?: number) => Promise<IRemoteSong[]>;
    getAccountFeed: (
        platform: string,
        kind: AccountFeedKind,
        limit?: number,
        page?: number,
    ) => Promise<IAccountFeedPage>;
    getAccountAlbums: (platform: string, limit?: number) => Promise<IAccountAlbumPage>;
    personalFm: (params: {
        platform?: string;
        mode?: string;
        scene?: string | null;
        limit?: number;
    }) => Promise<IRemoteSong[]>;
    exploreFeed: (params: { platform?: string; limit?: number }) => Promise<IRemoteSong[]>;
    lyric: (platform: string, songId: string) => Promise<unknown>;
    sheetTags: (platform?: string) => Promise<unknown[]>;
    sheetSquare: (params: {
        platform?: string;
        tagId?: string;
        page?: number;
        limit?: number;
    }) => Promise<unknown>;
    toplistDetail: (platform?: string, toplistId?: string) => Promise<unknown>;
    artistSearch: (params: {
        platform?: string;
        keyword?: string;
        limit?: number;
    }) => Promise<unknown[]>;
    /** 专辑搜索（新增能力，通道 `albumSearch`） */
    albumSearch: (params: {
        platform?: string;
        keyword?: string;
        page?: number;
        limit?: number;
    }) => Promise<unknown>;
    /** 歌单搜索（新增能力，通道 `sheetSearch`） */
    sheetSearch: (params: {
        platform?: string;
        keyword?: string;
        page?: number;
        limit?: number;
    }) => Promise<unknown>;
    artistDetail: (params: {
        platform?: string;
        artistId?: string;
        limit?: number;
    }) => Promise<unknown>;
    artistSongs: (params: {
        platform?: string;
        artistId?: string;
        page?: number;
        limit?: number;
    }) => Promise<unknown>;
    albumDetail: (params: { platform?: string; albumId?: string }) => Promise<unknown>;
    /** 歌单详情 + 曲目（通道 `sheetDetail`；按平台 + 歌单 id 直接取） */
    sheetDetail: (params: { platform?: string; sheetId?: string }) => Promise<unknown>;
    artistAlbums: (params: {
        platform?: string;
        artistId?: string;
        limit?: number;
    }) => Promise<unknown[]>;
    comments: (params: {
        platform?: string;
        songId?: string;
        page?: number;
        limit?: number;
        sort?: string;
    }) => Promise<unknown>;
    songStats: (params: { platform?: string; songId?: string }) => Promise<unknown>;
    /** 收藏写入（新增能力，通道 `setSongLiked`） */
    setSongLiked: (params: {
        platform?: string;
        songId?: string;
        liked?: boolean;
        meta?: { title?: string; albumId?: string; mixSongId?: string };
    }) => Promise<ISetSongLikedResult>;
    /** 账号「我喜欢」全量读取（通道 `likedSongs`） */
    likedSongs: (params: { platform?: string; limit?: number }) => Promise<ILikedSongsPage>;
}

/**
 * 取桥对象。
 *
 * preload 未加载时给出**明确报错**（而不是 `Cannot read properties of undefined`），
 * 否则这个缺口只会在用户点搜索时才暴露成一句看不懂的 TypeError。
 *
 * @returns 桥对象
 * @throws {Error} preload 未加载
 */
function getBridge(): IPlatformAdapterBridge {
    const bridge = (window as unknown as Record<string, IPlatformAdapterBridge | undefined>)[
        "@shared/platform-adapter"
    ];
    if (!bridge) {
        throw new Error("platform-adapter preload 未加载：检查 src/preload/index.ts 是否 import 了 @shared/platform-adapter/preload");
    }
    return bridge;
}

const PlatformAdapter = {
    /**
     * 两家并发搜索（单家失败不影响另一家，全部失败时返回空数组）。
     *
     * @param keyword 关键词
     * @param page 页码（从 1 开始）
     * @returns 各平台结果（只包含成功的平台）
     */
    searchAllPlatforms: (keyword: string, page = 1): Promise<IPlatformSearchResult[]> =>
        getBridge().search({ keyword, page }),

    /**
     * 只搜某一个平台（失败会抛，便于渲染侧记录真实原因）。
     *
     * @param platform 平台 key（`wy` / `tx`）
     * @param keyword 关键词
     * @param page 页码（从 1 开始）
     * @returns 单平台结果数组（平台不支持时为空数组）
     */
    searchPlatform: (
        platform: SheetPlatform,
        keyword: string,
        page = 1,
    ): Promise<IPlatformSearchResult[]> => getBridge().search({ platform, keyword, page }),

    /**
     * 解析歌单 / 单曲链接。
     *
     * 支持网易云与 QQ 的分享链接、分享文本、纯 id；
     * 无法识别时抛中文错误（`WJ-2001` 系列），调用方直接展示 message 即可。
     *
     * @param urlLike 用户粘贴的内容
     * @returns `{ kind: "sheet", sheet }` 或 `{ kind: "song", song }`
     */
    parseSheet: (urlLike: string): Promise<IParseSheetResult> => getBridge().parseSheet(urlLike),

    /**
     * 展开短链（走主进程）。
     *
     * 渲染进程**不许自己请求**：短链与落点页要过主进程的代理与 header 处理，
     * 否则「设置了代理但导入歌单直连」这类 bug 极难发现。
     *
     * @param text 分享文本或链接
     * @returns 替换短链后的文本
     */
    resolveUrlLike: (text: string): Promise<string> => getBridge().resolveUrlLike(text),

    /**
     * 列出可用适配器（`tier >= 1` 且 `verified`），用于平台选择器。
     *
     * **不写死数组**：注册表加平台后这里自动出现新平台。
     *
     * @returns 适配器元信息
     */
    listAdapters: (): Promise<IAdapterInfo[]> => getBridge().listAdapters(),

    /**
     * 列出**可作为导入源**的适配器（`tier >= 1` 且 `verified || importSource`）。
     *
     * 只给「导入歌单页的平台下拉」用。与 {@link listAdapters} 的区别：
     * `verified:false` 但 `importSource:true` 的平台（当前只有波点）会出现在这里，
     * **不会**出现在聚合搜索 / 搜索结果筛选 / F 页搜索里（产品裁决）。
     *
     * @returns 适配器元信息
     */
    listImportAdapters: (): Promise<IAdapterInfo[]> => getBridge().listImportAdapters(),

    /**
     * 公开推荐新歌（**免登录**）。
     *
     * 未登录时返回平台通用推荐（非个性化），用于首页降级填充。
     * 平台不支持或请求失败时返回空数组，**不抛错**。
     *
     * @param limit 条数
     * @param platform 平台 key（默认 `wy`，保持向后兼容）
     */
    getRecommendNewSongs: async (
        limit = 30,
        platform: SheetPlatform = "wy",
    ): Promise<IMusic.IMusicItem[]> =>
        (await getBridge().recommendNewSongs(limit, platform)) as IMusic.IMusicItem[],

    /**
     * 公开推荐歌单（**免登录**）。
     *
     * @param limit 条数
     * @param platform 平台 key（默认 `wy`，保持向后兼容）
     */
    getRecommendPlaylists: async (
        limit = 6,
        platform: SheetPlatform = "wy",
    ): Promise<IRemoteSheet[]> =>
        (await getBridge().recommendPlaylists(limit, platform)) as IRemoteSheet[],

    /**
     * 榜单列表（**免登录**）。
     *
     * @param platform 平台 key（默认 `wy`，保持向后兼容）
     * @returns 榜单列表（`songs` 为空，点进榜单时再拉详情）
     */
    getToplists: async (platform: SheetPlatform = "wy"): Promise<IRemoteSheet[]> =>
        (await getBridge().toplists(platform)) as IRemoteSheet[],

    /**
     * 首页 feed：按**平台**取 每日推荐 / 热歌 / 新歌。
     *
     * 各平台可得性不同（`wy` 三类全有 / `tx` 有 hot,new / `kg` 只有 hot），
     * 不支持的那一类返回**空数组**而不是抛错——调用方按「空 = 该卡不展示」处理。
     *
     * @param platform 平台 key
     * @param kind `daily` 每日推荐 / `hot` 热歌 / `new` 新歌
     * @param limit 条数上限（不传 = 平台默认）
     * @returns 统一歌曲结构（可直接当 `IMusic.IMusicItem` 用）
     */
    getFeed: async (
        platform: SheetPlatform,
        kind: FeedKind,
        limit?: number,
    ): Promise<IRemoteSong[]> => getBridge().getFeed(platform, kind, limit),

    /**
     * 账号个性化每日推荐（**需要该平台已登录**）。
     *
     * 与 `getFeed(platform, "daily")` 是两份数据：
     * - `getFeed` = 平台给所有人的公共推荐（wy 匿名也返回 30 首固定列表）；
     * - 本方法 = 平台给**这个账号**的推荐。
     *
     * 未登录 / 凭证过期 / 平台不支持 → **空数组**（不 reject）。
     * 空数组的意思就是「没有个性化数据」，**不要**在调用方把它当「等价于公共推荐」，
     * 否则「登录了但推荐没变化」这种问题永远发现不了。
     *
     * @param platform 平台 key
     * @param limit 条数上限
     */
    getAccountDailyRecommend: async (
        platform: SheetPlatform,
        limit?: number,
    ): Promise<IRemoteSong[]> =>
        getBridge().getAccountDailyRecommend(platform, limit),

    /**
     * 账号推荐 5 分类（统一入口）。
     *
     * 平台不支持 / 未登录 / 请求失败时主进程回稳定的 `IAccountFeedPage`
     * （`available:false` 或 `needLogin:true` + 空 items），这里不会 reject。
     * 调用方据此决定「静默隐藏」还是「显示登录引导」，不要自行造数据兜底。
     *
     * @param platform 平台 key
     * @param kind `daily` / `featured` / `liked` / `playlists` / `radio`
     * @param limit 条数上限
     * @param page 第几页（**仅 `featured`**，1 起；探索页「换一批」靠它换一批歌单）
     */
    getAccountFeed: async (
        platform: SheetPlatform,
        kind: AccountFeedKind,
        limit?: number,
        page?: number,
    ): Promise<IAccountFeedPage> => getBridge().getAccountFeed(platform, kind, limit, page),

    /**
     * 账号「收藏的专辑」（统一入口，与 5 分类并列）。
     *
     * 与 `getAccountFeed` 同一套失败语义：平台不支持 / 未登录 / 失败时主进程回稳定的
     * `IAccountAlbumPage`（`available:false` 或 `needLogin:true` + 空 items），不会 reject。
     * 未实现该能力的平台（如酷我）同样回 `available:false`，**不要**在前端造空收藏。
     *
     * @param platform 平台 key
     * @param limit 条数上限
     */
    getAccountAlbums: async (
        platform: SheetPlatform,
        limit?: number,
    ): Promise<IAccountAlbumPage> => getBridge().getAccountAlbums(platform, limit),

    /**
     * 平台自己的私人 FM（汽水 / 波点），支持带汽水 scene 选择。
     *
     * 平台不支持（wy / tx / kg / kw）或失败时主进程回空数组，这里**不 reject**。
     *
     * @param platform 平台 key
     * @param options `mode` / `scene`（汽水）+ 条数
     * @returns 统一歌曲结构；不支持 / 失败时为空数组
     */
    getPersonalFm: async (
        platform: SheetPlatform,
        options?: { mode?: string; scene?: string | null; limit?: number },
    ): Promise<IRemoteSong[]> =>
        (await getBridge().personalFm({ platform, ...(options ?? {}) })) as IRemoteSong[],

    /**
     * 平台自己的探索歌曲流（目前只有汽水）。
     *
     * 波点没有探索（未实现 `getExploreFeed`），主进程回空数组，这里**不 reject**。
     *
     * @param platform 平台 key
     * @param limit 一次取多少首
     * @param options 分类偏好（`preference`）+ 是否重置流头（`first`）
     * @returns 统一歌曲结构；不支持 / 失败时为空数组
     */
    getExploreFeed: async (
        platform: SheetPlatform,
        limit?: number,
        options?: { preference?: string | null; first?: boolean },
    ): Promise<IRemoteSong[]> =>
        (await getBridge().exploreFeed({
            platform,
            ...(typeof limit === "number" ? { limit } : {}),
            ...(typeof options?.preference === "string" ? { preference: options.preference } : {}),
            ...(typeof options?.first === "boolean" ? { first: options.first } : {}),
        })) as IRemoteSong[],

    /**
     * 按平台取歌词。
     *
     * @param platform 平台 key
     * @param songId 歌曲 id
     * @returns 歌词结果（ 为空串表示没有歌词）
     */
    getLyric: async (platform: string, songId: string): Promise<ILyricResult> =>
        (await getBridge().lyric(platform, songId)) as ILyricResult,

    /**
     * 歌单广场的**分类标签**（免登录）。
     *
     * 两级结构：分组（语种 / 风格 / 场景…）→ 标签。平台未实现或请求失败时返回
     * **空数组**（不抛错），UI 据此显示「该平台暂无分类」。
     *
     * @param platform 平台 key（wy / tx / kg / kw）
     * @returns 分类分组
     */
    getSheetTags: async (platform: SheetPlatform = "wy"): Promise<ISheetTagGroup[]> =>
        (await getBridge().sheetTags(platform)) as ISheetTagGroup[],

    /**
     * 按分类取歌单广场的**歌单摘要**（免登录）。
     *
     * `page` 从 1 开始；各平台分页语义不同，换算在适配器里完成。
     * 失败返回空页（`sheets: []` / `hasMore: false`），不抛错。
     *
     * @param platform 平台 key
     * @param query 分类 + 分页
     * @returns 一页歌单摘要
     */
    getSheetSquare: async (
        platform: SheetPlatform,
        query: ISheetSquareQuery,
    ): Promise<ISheetSquarePage> => {
        const result = (await getBridge().sheetSquare({
            platform,
            tagId: query.tagId,
            page: query.page,
            limit: query.limit,
        })) as ISheetSquarePage | undefined;
        return result ?? { sheets: [], hasMore: false };
    },

    /**
     * 榜单详情：某个榜单里的**全部歌**（免登录）。
     *
     * ⚠️ 榜单 id 不是歌单 id（`wy` 例外），所以点开榜单必须走这个方法，
     * 不能像歌单那样拼 `playlist?id=` 再 `parseSheet`。
     *
     * 失败返回空歌单（`songs: []`），不抛错。
     *
     * @param platform 平台 key
     * @param toplistId 榜单 id（`getToplists` 返回项的 `id`）
     * @returns 歌单形态的榜单
     */
    getToplistDetail: async (
        platform: SheetPlatform,
        toplistId: string,
    ): Promise<IRemoteSheet> => {
        const result = (await getBridge().toplistDetail(platform, toplistId)) as
            | IRemoteSheet
            | undefined;
        return (
            result ?? {
                platform,
                id: toplistId,
                title: "",
                declaredTotal: 0,
                songCount: 0,
                degraded: false,
                songs: [],
            }
        );
    },

    /**
     * 按名字搜歌手（免登录）。
     *
     * 用在「点歌手名」这种只有名字、没有 id 的场景。
     * 失败返回空数组（不抛错），调用方按 `tx → kw → wy` 优先级依次尝试。
     *
     * @param platform 平台 key
     * @param keyword 歌手名
     * @param limit 条数（默认 5）
     */
    searchArtists: async (
        platform: SheetPlatform,
        keyword: string,
        limit = 5,
    ): Promise<IRemoteArtistBrief[]> =>
        (await getBridge().artistSearch({ platform, keyword, limit })) as IRemoteArtistBrief[],

    /**
     * 按关键词搜**专辑**（免登录）。
     *
     * 返回的是**摘要**（不带曲目），点进去再 `getAlbumDetail` 拉全量。
     * 失败返回空页（`items: []` / `isEnd: true`），不抛错 ——
     * 搜索页四个分页并排渲染，一格失败不该拖垮整页。
     *
     * @param platform 平台 key
     * @param keyword 关键词
     * @param page 页码（1-based）
     * @param limit 每页条数（平台各自钳制）
     */
    searchAlbums: async (
        platform: SheetPlatform,
        keyword: string,
        page = 1,
        limit = 30,
    ): Promise<ISearchPage<IRemoteAlbumBrief>> =>
        ((await getBridge().albumSearch({ platform, keyword, page, limit })) as
            | ISearchPage<IRemoteAlbumBrief>
            | undefined) ?? { items: [], isEnd: true },

    /**
     * 按关键词搜**歌单**（免登录）。
     *
     * 返回 `IRemoteSheetBrief`（与歌单广场同一套结构），点进去走 `getSheetDetail`。
     * 失败返回空页，不抛错。
     *
     * @param platform 平台 key
     * @param keyword 关键词
     * @param page 页码（1-based）
     * @param limit 每页条数（平台各自钳制）
     */
    searchSheets: async (
        platform: SheetPlatform,
        keyword: string,
        page = 1,
        limit = 30,
    ): Promise<ISearchPage<IRemoteSheetBrief>> =>
        ((await getBridge().sheetSearch({ platform, keyword, page, limit })) as
            | ISearchPage<IRemoteSheetBrief>
            | undefined) ?? { items: [], isEnd: true },

    /**
     * 歌手详情 + 第一页热门歌曲（免登录）。
     *
     * 失败返回空歌手（`songs: []`），不抛错。
     *
     * @param platform 平台 key
     * @param artistId 歌手 id
     * @param limit 歌曲条数（默认 100）
     */
    getArtistDetail: async (
        platform: SheetPlatform,
        artistId: string,
        limit = 100,
    ): Promise<IRemoteArtist> => {
        const result = (await getBridge().artistDetail({
            platform,
            artistId,
            limit,
        })) as IRemoteArtist | undefined;
        return result ?? { platform, id: artistId, name: "", songs: [] };
    },

    /**
     * 歌手歌曲（分页，平台侧已按热度排序）。
     *
     * @param platform 平台 key
     * @param artistId 歌手 id
     * @param page 页码（1-based）
     * @param limit 每页条数
     */
    getArtistSongs: async (
        platform: SheetPlatform,
        artistId: string,
        page = 1,
        limit = 100,
    ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }> => {
        const result = (await getBridge().artistSongs({
            platform,
            artistId,
            page,
            limit,
        })) as { songs: IRemoteSong[]; hasMore: boolean; total?: number } | undefined;
        return result ?? { songs: [], hasMore: false };
    },

    /**
     * 歌曲评论（**只读**，可选能力）。
     *
     * ⚠️ 返回值里 `ok` 和 `comments` 是两件事：
     * - `ok: false` → 平台不支持 / 请求失败 → UI 显示「无法获取评论」
     * - `ok: true` + 空数组 → 平台明确说没有评论 → UI 显示「暂无评论」
     *
     * @param platform 平台 key
     * @param songId 歌曲 id（该平台口径）
     * @param page 页码（1-based）
     * @param limit 每页条数
     * @param sort 排序口径（`hot` 默认 / `time` 最新）
     */
    getComments: async (
        platform: SheetPlatform,
        songId: string,
        page = 1,
        limit = 20,
        sort?: CommentSort,
    ): Promise<IRemoteCommentPage> => {
        const result = (await getBridge().comments({
            platform,
            songId,
            page,
            limit,
            sort,
        })) as IRemoteCommentPage | undefined;
        return result ?? { comments: [], hasMore: false, ok: false };
    },

    /**
     * 歌曲互动数据（收藏数 / 评论数）。
     *
     * 平台不支持时返回空对象 —— **不要当成 0**，UI 应该不显示而不是显示「0」。
     */
    getSongStats: async (
        platform: SheetPlatform,
        songId: string,
    ): Promise<IRemoteSongStats> =>
        ((await getBridge().songStats({ platform, songId })) ?? {}) as IRemoteSongStats,

    /**
     * 歌手的专辑列表（可选能力）。
     *
     * `tx` 没有可用接口 → 返回空数组，页面会退化成「从已加载歌曲的 albumId 反推」。
     *
     * @param platform 平台 key
     * @param artistId 歌手 id
     * @param limit 最多多少张
     */
    getArtistAlbums: async (
        platform: SheetPlatform,
        artistId: string,
        limit = 50,
    ): Promise<IRemoteAlbum[]> =>
        ((await getBridge().artistAlbums({ platform, artistId, limit })) ??
            []) as IRemoteAlbum[],

    /**
     * 专辑详情 + 曲目（免登录）。
     *
     * @param platform 平台 key
     * @param albumId 专辑 id
     */
    getAlbumDetail: async (
        platform: SheetPlatform,
        albumId: string,
    ): Promise<IRemoteAlbum> => {
        const result = (await getBridge().albumDetail({
            platform,
            albumId,
        })) as IRemoteAlbum | undefined;
        return result ?? { platform, id: albumId, title: "", songs: [] };
    },

    /**
     * 歌单详情 + 曲目（按「平台 + 平台侧歌单 id」直接取，免登录）。
     *
     * 与 `parseSheet` 的分工：`parseSheet` 只吃分享链接，波点没有可拼接的链接格式，
     * 账号歌单卡片点开只能走这一条。**永不 reject**：失败 / 平台没实现时主进程回空歌单。
     *
     * @param platform 平台 key
     * @param sheetId 平台侧歌单 id（不是 MD 的 `sheet:` 本地 id）
     */
    getSheetDetail: async (
        platform: SheetPlatform,
        sheetId: string,
    ): Promise<IRemoteSheet> => {
        const result = (await getBridge().sheetDetail({
            platform,
            sheetId,
        })) as IRemoteSheet | undefined;
        return result ?? { platform, id: sheetId, title: "", declaredTotal: 0, songCount: 0, degraded: false, songs: [] };
    },

    /**
     * **账号「我喜欢」全量读取**（同步平台收藏 / 兜底判定用）。
     *
     * 与 `getAccountFeed("liked")` 的分工：那个只保证「够画一屏」，本方法要回答
     * 「**读全了吗**」（`whole`）。`whole:false` 时**禁止**据此判定「平台已取消」。
     *
     * 永不 reject：适配器缺能力 / 未登录 / 失败都由主进程收敛成
     * `{ available:false }` 或 `{ needLogin:true }` + 空 songs。
     *
     * @param platform 平台 key
     * @param limit 最多读多少首（不传 = 适配器默认）
     */
    getLikedSongs: async (
        platform: SheetPlatform,
        limit?: number,
    ): Promise<ILikedSongsPage> => {
        const result = (await getBridge().likedSongs({
            platform,
            ...(typeof limit === "number" ? { limit } : {}),
        })) as ILikedSongsPage | undefined;
        if (!result || typeof result.available !== "boolean") {
            // 桥返回脏结构 = 协议违约（多半是旧版主进程），如实归成「读取失败」，
            // 而不是「平台不支持」——否则合并摘要会误导用户以为该平台永远不能同步。
            return { available: false, needLogin: false, whole: false, songs: [], error: "invalid_result" };
        }
        return result;
    },

    /**
     * **收藏写入**：把「点♥️」同步到**这首歌自身平台**的「我喜欢」。
     *
     * 与其它方法一样**不 reject**：主进程把失败收敛成 `{ ok:false, reason }`。
     *
     * ⚠️ 本方法只负责「发一次写请求」，**不管开关、不管提示、不管并发合并** ——
     * 那些都在 `@renderer/core/like-sync` 里统一处理（那里还有「同一首歌的连点合并」）。
     * 直接调这里会绕过开关，等于把一个网络写请求暴露给任何调用方。
     *
     * @param platform 平台 key（只允许 `wy` / `tx` / `kg`，其它平台没有「我喜欢」写能力）
     * @param songId 平台自己的歌曲 id（wy 数字 / tx mid / kg hash）
     * @param liked `true` 加收藏 / `false` 取消收藏
     */
    setSongLiked: async (
        platform: SheetPlatform,
        songId: string,
        liked: boolean,
        meta?: { title?: string; albumId?: string; mixSongId?: string },
    ): Promise<ISetSongLikedResult> => {
        const result = (await getBridge().setSongLiked({
            platform,
            songId,
            liked,
            ...(meta ? { meta } : {}),
        })) as ISetSongLikedResult | undefined;
        if (!result || typeof result.ok !== "boolean") {
            return { ok: false, reason: "failed", detail: "empty_bridge_result" };
        }
        return result;
    },
};

export default PlatformAdapter;
export type {
    AccountFeedKind,
    FeedKind,
    IAccountFeedPage,
    IAdapterInfo,
    IParseSheetResult,
    IPlatformSearchResult,
    IRemoteAlbumBrief,
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    ISearchPage,
    ISetSongLikedResult,
    SheetPlatform,
};

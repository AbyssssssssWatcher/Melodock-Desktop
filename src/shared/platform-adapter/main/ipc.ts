/**
 * @file platform-adapter/main/ipc.ts
 * @description
 * `platform-adapter` 的 IPC 注册（主进程侧）。
 *
 * ## 为什么必须有这一层
 * `platform-adapter` 依赖 `axios`（经 `platform-http`）与 node 内置模块，
 * **渲染进程不能直接 import**（架构 CS 规则 + 打包会炸）。
 * 但搜索页是渲染进程的 UI，所以能力必须经 IPC 暴露，与本项目
 * `lx-runtime` / `media-probe` 的做法保持一致。
 *
 * 通道命名沿用 `@shared/<module>/<action>`。
 */
import { ipcMain } from "electron";
import logger from "@shared/logger/main";
import { getAdapter, listAdapters, listImportAdapters, parseSheetLike, searchAllPlatforms } from "./index";
import { getLyric } from "./lyric";
import { resolveUrlLike } from "./short-link";
import type {
    AccountFeedKind,
    CommentSort,
    FeedKind,
    IAccountAlbumPage,
    ILikedSongsPage,
    IAccountFeedPage,
    IParseSheetResult,
    IPlatformSearchResult,
    IRemoteCommentPage,
    IRemoteSong,
    IRemoteSongStats,
    ISetSongLikedResult,
    SheetPlatform,
} from "./types";

/** 通道名（preload 侧必须逐字一致） */
export const PLATFORM_ADAPTER_CHANNELS = {
    search: "@shared/platform-adapter/search",
    parseSheet: "@shared/platform-adapter/parse-sheet",
    resolveUrlLike: "@shared/platform-adapter/resolve-url-like",
    listAdapters: "@shared/platform-adapter/list-adapters",
    /**
     * 可作导入源的适配器（`verified || importSource`）。
     *
     * 与 {@link listAdapters} 分开的理由见 `registry.ts` 的 `listImportAdapters`：
     * 波点（bodian）只进导入页下拉，**不进**搜索 / 聚合搜索。
     */
    listImportAdapters: "@shared/platform-adapter/list-import-adapters",
    recommendNewSongs: "@shared/platform-adapter/recommend-new-songs",
    recommendPlaylists: "@shared/platform-adapter/recommend-playlists",
    toplists: "@shared/platform-adapter/toplists",
    getFeed: "@shared/platform-adapter/get-feed",
    accountDailyRecommend: "@shared/platform-adapter/account-daily-recommend",
    /** 账号推荐 5 分类（daily/featured/liked/playlists/radio） */
    accountFeed: "@shared/platform-adapter/account-feed",
    /** 账号「收藏的专辑」（与 5 分类并列的独立能力，不占用 `itemType`） */
    accountAlbums: "@shared/platform-adapter/account-albums",
    /** 平台自己的私人 FM（汽水 / 波点；可带汽水 scene 选择） */
    personalFm: "@shared/platform-adapter/personal-fm",
    /** 平台自己的探索歌曲流（目前只有汽水） */
    exploreFeed: "@shared/platform-adapter/explore-feed",
    lyric: "@shared/platform-adapter/lyric",
    sheetTags: "@shared/platform-adapter/sheet-tags",
    sheetSquare: "@shared/platform-adapter/sheet-square",
    toplistDetail: "@shared/platform-adapter/toplist-detail",
    artistSearch: "@shared/platform-adapter/artist-search",
    /** 专辑搜索（与 `artistSearch` 同一套失败语义） */
    albumSearch: "@shared/platform-adapter/album-search",
    /** 歌单搜索（与 `artistSearch` 同一套失败语义） */
    sheetSearch: "@shared/platform-adapter/sheet-search",
    artistDetail: "@shared/platform-adapter/artist-detail",
    artistSongs: "@shared/platform-adapter/artist-songs",
    albumDetail: "@shared/platform-adapter/album-detail",
    /**
     * 歌单详情 + 曲目（可选能力）。
     *
     * 与 `parseSheet` 的区别：`parseSheet` 只吃**分享链接**，而账号歌单（波点）
     * 没有可用的链接格式，只能按「平台 + 歌单 id」直接取。
     */
    sheetDetail: "@shared/platform-adapter/sheet-detail",
    artistAlbums: "@shared/platform-adapter/artist-albums",
    comments: "@shared/platform-adapter/comments",
    songStats: "@shared/platform-adapter/song-stats",
    /** 收藏写入（双向同步到「歌曲自身平台」的我喜欢） */
    setSongLiked: "@shared/platform-adapter/set-song-liked",
    /** 账号「我喜欢」全量读取（同步 / 兜底判定用，与 5 分类的 `liked` 不是一回事） */
    likedSongs: "@shared/platform-adapter/liked-songs",
} as const;

/** 适配器元信息（**只回可序列化字段**；adapter 对象含函数，不能整个过 IPC） */
export interface IAdapterInfo {
    /** 平台 key */
    key: string;
    /** 展示名 */
    name: string;
    /** 交付等级（1 = 已实测可用） */
    tier: number;
    /** 是否实测通过 */
    verified: boolean;
    /**
     * 是否只作「导入源」放行（`verified:false` 但可用于导入页下拉）。
     *
     * 波点就是这种：账号能力已实现、真机未验，产品只允许它进导入选择器。
     */
    importSource: boolean;
}

/** 搜索入参 */
export interface IPlatformSearchParams {
    /** 关键词 */
    keyword: string;
    /** 页码（从 1 开始，默认 1） */
    page?: number;
    /** 只搜某个平台（不传 = 两家并发） */
    platform?: string;
}

/**
 * 执行一次搜索（纯逻辑，便于单测直接调用，不必起 Electron）。
 *
 * - 不传 `platform`：两家并发，单家失败不影响另一家（`searchAllPlatforms` 内部 `allSettled`）
 * - 传 `platform`：只搜该平台；**失败会抛**（让渲染侧日志能看到真正原因），
 *   平台不支持则返回空数组
 *
 * @param params 入参
 * @returns 搜索结果数组
 */
export async function performPlatformSearch(
    params: IPlatformSearchParams | null | undefined,
): Promise<IPlatformSearchResult[]> {
    const keyword = String(params?.keyword ?? "").trim();
    const rawPage = Number(params?.page);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
    const platform = params?.platform;

    if (!keyword) {
        return [];
    }

    if (!platform) {
        const results = await searchAllPlatforms(keyword, page);
        return withCovers(results);
    }

    const adapter = getAdapter(platform as SheetPlatform);
    if (!adapter) {
        return [];
    }
    const single = await adapter.search(keyword, page);
    // `search()` 返回 `null` = **该平台没有搜索能力**（现在只剩汽水 `qishui`；
    // kg / kw 曾在桩实现里也返回 null，两家都已在 2026-11 补齐真实现）。
    // 必须在这里挡掉：`withCovers` 第一行就要读 `result.platform`，
    // 直接塞 null 会抛 `TypeError: Cannot read properties of null`
    // （显式指定单平台搜索时必踩，聚合搜索那条路因为 `searchAllPlatforms` 已过滤才没暴露）。
    if (!single) {
        return [];
    }
    return withCovers([single]);
}

/**
 * 给搜索结果补封面。
 *
 * 网易云的搜索结果**不带封面 URL**（只有数字 `picId`），需要再批量查一次详情。
 * 各适配器提供 `hydrateSearchCovers` 可选能力；未实现的平台原样返回。
 *
 * 失败时原样返回——**不能因为补封面失败就让搜索结果整体失败**。
 *
 * @param results 各平台的搜索结果
 * @returns 补过封面的结果
 */
async function withCovers(results: IPlatformSearchResult[]): Promise<IPlatformSearchResult[]> {
    const tasks = results.map(async (result) => {
        const adapter = getAdapter(result.platform);
        if (!adapter?.hydrateSearchCovers || !result.songs?.length) {
            return result;
        }
        try {
            const songs = await adapter.hydrateSearchCovers(result.songs);
            return { ...result, songs };
        } catch {
            return result;
        }
    });
    return Promise.all(tasks);
}

/**
 * 解析一个歌单/单曲链接（纯逻辑，便于单测）。
 *
 * 支持网易云与 QQ 的分享链接、分享文本、纯 id；无法识别时抛中文错误。
 *
 * @param urlLike 用户粘贴的内容
 * @returns 歌单或单曲
 */
export async function performPlatformParse(
    urlLike: string | null | undefined,
): Promise<IParseSheetResult> {
    return parseSheetLike(String(urlLike ?? ""));
}

/**
 * 展开短链（纯逻辑，便于单测）。
 *
 * 渲染进程**不能自己展开**：短链/落点页的请求必须走主进程代理与 header 处理。
 *
 * @param text 分享文本或链接
 * @returns 替换短链后的文本
 */
export async function performResolveUrlLike(text: string | null | undefined): Promise<string> {
    return resolveUrlLike(String(text ?? ""));
}

/**
 * 列出**可用**适配器（`tier >= 1` 且 `verified`），只回可序列化元信息。
 *
 * @returns 适配器元信息数组
 */
export function performListAdapters(): IAdapterInfo[] {
    return listAdapters().map((adapter) => ({
        key: adapter.platform,
        name: adapter.displayName,
        tier: adapter.tier,
        verified: adapter.verified,
        importSource: adapter.importSource === true,
    }));
}

/**
 * 列出**可作为导入源**的适配器（`tier >= 1` 且 `verified || importSource`）。
 *
 * 只给「导入歌单页的平台下拉」用：`verified:false` 但 `importSource:true` 的平台
 * （当前只有波点）会出现在这里，**不会**出现在 {@link performListAdapters} /
 * `searchAllPlatforms` / 任何搜索结果筛选里。
 *
 * @returns 适配器元信息数组
 */
export function performListImportAdapters(): IAdapterInfo[] {
    return listImportAdapters().map((adapter) => ({
        key: adapter.platform,
        name: adapter.displayName,
        tier: adapter.tier,
        verified: adapter.verified,
        importSource: adapter.importSource === true,
    }));
}

/**
 * 取某平台的适配器（公开推荐相关能力共用）。
 *
 * @param platform 平台 key
 * @returns 适配器；未注册返回 null
 */
function getRecommendAdapter(platform: string) {
    const adapter = getAdapter(platform as SheetPlatform);
    if (!adapter) {
        return null;
    }
    return adapter;
}

/** 公开推荐的默认平台（历史调用方不传 platform 时用它，行为与改造前一致） */
const DEFAULT_RECOMMEND_PLATFORM = "wy";

/**
 * 归一化「平台」入参。
 *
 * 渲染进程传什么都有可能（`undefined` / 空串 / 带空格），统一 trim 并回退到 `wy`，
 * 保持这三个老接口的**向后兼容**（历史调用方不传 platform 时行为不变）。
 *
 * @param platform 原始平台 key
 * @returns 平台 key
 */
function normalizeRecommendPlatform(platform?: string | null): string {
    const value = typeof platform === "string" ? platform.trim() : "";
    return value || DEFAULT_RECOMMEND_PLATFORM;
}

/**
 * 拉取公开推荐新歌（**免登录**）。
 *
 * 平台不支持时返回空数组，不抛错
 * （首页降级链靠空数组判断，抛错会让整页显示失败）。
 *
 * @param limit 条数
 * @param platform 平台 key（默认 `wy`，保持向后兼容）
 * @returns 歌曲列表
 */
export async function performRecommendNewSongs(
    limit = 30,
    platform?: string,
): Promise<unknown[]> {
    const adapter = getRecommendAdapter(normalizeRecommendPlatform(platform));
    if (!adapter?.getRecommendNewSongs) {
        return [];
    }
    try {
        return await adapter.getRecommendNewSongs(limit);
    } catch {
        return [];
    }
}

/**
 * 拉取公开推荐歌单（**免登录**）。
 *
 * @param limit 条数
 * @param platform 平台 key（默认 `wy`，保持向后兼容）
 * @returns 歌单元信息列表
 */
export async function performRecommendPlaylists(
    limit = 6,
    platform?: string,
): Promise<unknown[]> {
    const adapter = getRecommendAdapter(normalizeRecommendPlatform(platform));
    if (!adapter?.getRecommendPlaylists) {
        return [];
    }
    try {
        return await adapter.getRecommendPlaylists(limit);
    } catch {
        return [];
    }
}

/**
 * 拉取榜单列表（**免登录**）。
 *
 * 平台不支持时返回空数组，不抛错。
 *
 * @param platform 平台 key（默认 `wy`，保持向后兼容）
 * @returns 榜单列表
 */
export async function performGetToplists(platform?: string): Promise<unknown[]> {
    const adapter = getAdapter(normalizeRecommendPlatform(platform));
    if (!adapter?.getToplists) {
        return [];
    }
    try {
        return await adapter.getToplists();
    } catch {
        return [];
    }
}

/** 歌单广场查询入参（跨 IPC 只能是纯数据） */
export interface ISheetSquareParams {
    /** 平台 key */
    platform?: string;
    /** 标签 id（`ISheetTag.id`，适配器解释） */
    tagId?: string;
    /** 页码（1-based） */
    page?: number;
    /** 每页条数 */
    limit?: number;
}

/**
 * 歌单广场的分类标签。
 *
 * 适配器未实现该能力、平台不认识、请求失败，**一律回空数组**而不是抛错：
 * 「歌单漫游」是多平台并排的页面，一家拿不到不该让整页报错。
 *
 * @param platform 平台 key
 * @returns 分类分组（可能为空数组）
 */
export async function performGetSheetTags(platform?: string): Promise<unknown[]> {
    const adapter = getAdapter(normalizeRecommendPlatform(platform));
    if (!adapter?.getSheetTags) {
        return [];
    }
    try {
        return await adapter.getSheetTags();
    } catch {
        return [];
    }
}

/**
 * 按分类取歌单广场的歌单。
 *
 * 失败返回**空页**（`sheets: []`、`hasMore: false`）而不是抛错 —— 同 `getSheetTags`。
 *
 * @param params 查询参数
 * @returns 一页歌单摘要
 */
export async function performGetSheetSquare(
    params: ISheetSquareParams,
): Promise<{ sheets: unknown[]; total?: number; hasMore: boolean }> {
    const EMPTY = { sheets: [] as unknown[], hasMore: false };
    const adapter = getAdapter(normalizeRecommendPlatform(params?.platform));
    if (!adapter?.getSheetSquare) {
        return EMPTY;
    }
    const tagId = typeof params?.tagId === "string" ? params.tagId : "";
    if (!tagId) {
        return EMPTY;
    }
    const page = Number.isFinite(params?.page) && (params.page as number) > 0
        ? Math.floor(params.page as number)
        : 1;
    const limit = Number.isFinite(params?.limit) && (params.limit as number) > 0
        ? Math.floor(params.limit as number)
        : undefined;
    try {
        return await adapter.getSheetSquare({ tagId, page, limit });
    } catch {
        return EMPTY;
    }
}

/**
 * 榜单详情（某个榜单里的歌）。
 *
 * 失败回**空歌单**而不是抛错：排行榜页是多平台并排的，一家挂了不该整页报错。
 *
 * @param platform 平台 key
 * @param toplistId 榜单 id
 * @returns 歌单形态的榜单（`songs` 为全量）
 */
export async function performGetToplistDetail(
    platform?: string,
    toplistId?: string,
): Promise<unknown> {
    const EMPTY = {
        platform: normalizeRecommendPlatform(platform),
        id: toplistId ?? "",
        title: "",
        declaredTotal: 0,
        songCount: 0,
        degraded: false,
        songs: [] as unknown[],
    };
    const adapter = getAdapter(normalizeRecommendPlatform(platform));
    if (!adapter?.getToplistDetail || !toplistId) {
        return EMPTY;
    }
    try {
        return await adapter.getToplistDetail(toplistId);
    } catch {
        return EMPTY;
    }
}

/**
 * 歌手相关入参（跨 IPC 只能是纯数据）。
 *
 * 四个方法放一个入参对象里，避免再开四条 `ipcMain.handle` 的参数形状。
 */
export interface IArtistParams {
    /** 平台 key */
    platform?: string;
    /** 歌手 id（搜索时可空） */
    artistId?: string;
    /**
     * 专辑 id（仅 `getAlbumDetail` 用）。
     *
     * ⚠️ 和 `artistId` 分开两个字段是**故意的**：早期这里图省事让专辑也读 `artistId`，
     * 结果 `preload` 传的是 `albumId`、主进程读的是 `artistId` —— 类型上都可选、
     * 运行时都是 `undefined`，`tsc` 一声不吭，专辑页永远空白。
     * 两个 id 语义不同（`tx` 歌手是 mid、专辑是 albumMid），字段就该分开。
     */
    albumId?: string;
    /** 歌曲 id（仅 `getComments` / `getSongStats` 用） */
    songId?: string;
    /** 搜索关键词 */
    keyword?: string;
    /** 页码（1-based，仅 `getArtistSongs` 用） */
    page?: number;
    /** 条数 */
    limit?: number;
    /**
     * 评论排序（仅 `getComments` 用）。
     *
     * 从渲染进程过来的值什么都可能是，`performGetComments` 会归一化成
     * `hot` / `time`（非法值退回默认 `hot`）。
     */
    sort?: string;
}

/** 空歌手（失败兜底，保证调用方拿到稳定形状） */
function emptyArtist(platform: string, artistId: string) {
    return {
        platform,
        id: artistId,
        name: "",
        songs: [] as unknown[],
        total: 0,
    };
}

/**
 * 「按关键词搜文本类资源」的入参（专辑 / 歌单搜索共用）。
 *
 * 与 `IArtistParams` 分开是**故意的**：那个对象还挂着 `artistId` / `albumId` /
 * `songId` 这些 id 字段，专辑搜索只吃「关键词 + 分页」，混用会让调用方
 * 以为要传 id（历史上就踩过 `albumId` / `artistId` 串味的坑）。
 */
export interface ISearchTextParams {
    /** 平台 key */
    platform?: string;
    /** 搜索关键词 */
    keyword?: string;
    /** 页码（**1-based**） */
    page?: number;
    /** 每页条数（适配器按平台上限钳制） */
    limit?: number;
}

/**
 * 空搜索页（失败兜底，保证调用方拿到稳定形状）。
 *
 * 每次都返回**新对象**（不是共享常量）：`items` 是可变数组，共享同一份
 * 会让「某个调用方 push 了一条」这种误用跨请求泄漏出去。
 */
function emptySearchPage(): { items: unknown[]; total?: number; isEnd: boolean } {
    return { items: [], isEnd: true };
}

/**
 * 归一化「关键词 + 分页」入参（专辑 / 歌单搜索共用）。
 *
 * 渲染进程传什么都有可能（`page: "2"` / `page: 0` / `limit: -1`），这里统一
 * 收成「关键词已 trim + page ≥ 1 + limit 合法或 undefined」，非法分页一律退回第 1 页
 * —— 与 `performPlatformSearch` 的口径一致。
 *
 * @param params 原始入参
 * @returns 归一化后的入参；`keyword` 为空串表示不该发请求
 */
function normalizeSearchTextParams(params?: ISearchTextParams | null): {
    platform: string;
    keyword: string;
    page: number;
    limit?: number;
} {
    const keyword = typeof params?.keyword === "string" ? params.keyword.trim() : "";
    const rawPage = Number(params?.page);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
    const rawLimit = Number(params?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
    return { platform: normalizeRecommendPlatform(params?.platform), keyword, page, limit };
}

/**
 * 按关键词搜**专辑**。
 *
 * 失败 / 平台不支持 → `{ items: [], isEnd: true }`，**不抛错**
 * （搜索页四个分页是并排渲染的，一格失败不该拖垮整页）。
 *
 * ⚠️ 「不抛错」不等于「不留痕」：catch 里必须 `logger.logError`。
 * 早期歌手搜索写成 `catch {}`，结果是接口一失败，上层只看到空数组、
 * 日志里什么都没有 —— 排查时只能在「接口挂了 / 筛子筛空了 / 字段改名了」之间猜。
 *
 * @param params 平台 + 关键词 + 分页
 * @returns 一页专辑摘要
 */
export async function performSearchAlbums(
    params: ISearchTextParams,
): Promise<{ items: unknown[]; total?: number; isEnd: boolean }> {
    const { platform, keyword, page, limit } = normalizeSearchTextParams(params);
    const adapter = getAdapter(platform);
    if (!adapter?.searchAlbums || !keyword) {
        return emptySearchPage();
    }
    try {
        return await adapter.searchAlbums(keyword, page, limit);
    } catch (error) {
        // 走主进程 logger（落 `logs/main.log`），不是 console —— 打包后没有终端
        logger.logError(
            "[platform-adapter] 专辑搜索失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform, keyword, page, limit },
        );
        return emptySearchPage();
    }
}

/**
 * 按关键词搜**歌单**。
 *
 * 失败 / 平台不支持 → `{ items: [], isEnd: true }`，**不抛错**（理由同 `performSearchAlbums`）。
 *
 * @param params 平台 + 关键词 + 分页
 * @returns 一页歌单摘要
 */
export async function performSearchSheets(
    params: ISearchTextParams,
): Promise<{ items: unknown[]; total?: number; isEnd: boolean }> {
    const { platform, keyword, page, limit } = normalizeSearchTextParams(params);
    const adapter = getAdapter(platform);
    if (!adapter?.searchSheets || !keyword) {
        return emptySearchPage();
    }
    try {
        return await adapter.searchSheets(keyword, page, limit);
    } catch (error) {
        logger.logError(
            "[platform-adapter] 歌单搜索失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform, keyword, page, limit },
        );
        return emptySearchPage();
    }
}

/**
 * 按名字搜歌手。
 *
 * 失败 / 平台不支持 → 空数组，不抛错（上层按优先级依次尝试下一家）。
 *
 * ⚠️ 「不抛错」不等于「不留痕」：这里的 catch 会打一行 `console.warn`。
 * 早期写成 `catch {}`，结果是歌手搜索接口一旦失败，上层只看到空数组、
 * 日志里什么都没有 —— 排查时只能在「接口挂了 / 筛子筛空了 / 字段改名了」之间猜。
 */
export async function performSearchArtists(params: IArtistParams): Promise<unknown[]> {
    const platform = normalizeRecommendPlatform(params?.platform);
    const adapter = getAdapter(platform);
    const keyword = typeof params?.keyword === "string" ? params.keyword.trim() : "";
    if (!adapter?.searchArtists || !keyword) {
        return [];
    }
    try {
        return await adapter.searchArtists(keyword, params.limit);
    } catch (error) {
        // 走主进程 logger（落 `logs/main.log`），不是 console —— 打包后没有终端
        logger.logError(
            "[platform-adapter] 歌手搜索失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform, keyword },
        );
        return [];
    }
}

/** 歌手详情 + 首页热门歌曲；失败 → 空歌手 */
export async function performGetArtistDetail(params: IArtistParams): Promise<unknown> {
    const platform = normalizeRecommendPlatform(params?.platform);
    const artistId = typeof params?.artistId === "string" ? params.artistId : "";
    const adapter = getAdapter(platform);
    if (!adapter?.getArtistDetail || !artistId) {
        return emptyArtist(platform, artistId);
    }
    try {
        return await adapter.getArtistDetail(artistId, params.limit);
    } catch {
        return emptyArtist(platform, artistId);
    }
}

/** 歌手歌曲（分页，热度排序）；失败 → 空页 */
export async function performGetArtistSongs(
    params: IArtistParams,
): Promise<{ songs: unknown[]; hasMore: boolean; total?: number }> {
    const EMPTY = { songs: [] as unknown[], hasMore: false };
    const adapter = getAdapter(normalizeRecommendPlatform(params?.platform));
    const artistId = typeof params?.artistId === "string" ? params.artistId : "";
    if (!adapter?.getArtistSongs || !artistId) {
        return EMPTY;
    }
    const page = Number.isFinite(params?.page) && (params.page as number) > 0
        ? Math.floor(params.page as number)
        : 1;
    try {
        return await adapter.getArtistSongs(artistId, page, params.limit);
    } catch {
        return EMPTY;
    }
}

/**
 * 专辑详情 + 曲目。
 *
 * 失败 → 空专辑（`title` 为空串），不抛错。
 */
export async function performGetAlbumDetail(params: IArtistParams): Promise<unknown> {
    const platform = normalizeRecommendPlatform(params?.platform);
    // 读 `albumId`（不是 `artistId`）—— 见 `IArtistParams.albumId` 的注释
    const albumId = typeof params?.albumId === "string" ? params.albumId : "";
    const adapter = getAdapter(platform);
    if (!adapter?.getAlbumDetail || !albumId) {
        return { platform, id: albumId, title: "", songs: [] as unknown[] };
    }
    try {
        return await adapter.getAlbumDetail(albumId);
    } catch {
        return { platform, id: albumId, title: "", songs: [] as unknown[] };
    }
}

/**
 * 歌单详情入参（跨 IPC 只能是纯数据）。
 *
 * 与 `IArtistParams` 分开：那个对象挂着 `artistId` / `albumId` / `songId`，
 * 歌单详情只吃「平台 + 歌单 id」，混用会让调用方以为要传别的 id。
 */
export interface ISheetDetailParams {
    /** 平台 key */
    platform?: string;
    /** 平台侧歌单 id（不是 MD 的 `sheet:` 本地 id） */
    sheetId?: string;
}

/**
 * 歌单详情 + 曲目（**可选能力**，按「平台 + 歌单 id」直接取）。
 *
 * ## 为什么需要它（与 `parseSheet` 的分工）
 *
 * `parseSheet` 只认分享链接，主进程再按链接反推平台与 id。但波点（`bodian`）
 * 的分享链接没有公开格式（见 `bodian.ts` 的 `parseSheet`），账号歌单卡片点开时
 * 拼不出链接 —— 只能直接按 id 调适配器的 `getSheetDetail`。
 *
 * 失败 / 平台没实现 → 空歌单（`title: ""`、`songs: []`），**不抛错**。
 *
 * @param params 平台 + 歌单 id
 * @returns 歌单（含曲目）
 */
export async function performGetSheetDetail(params: ISheetDetailParams): Promise<unknown> {
    const platform = normalizeRecommendPlatform(params?.platform);
    const sheetId = typeof params?.sheetId === "string" ? params.sheetId : "";
    const adapter = getAdapter(platform);
    if (!adapter?.getSheetDetail || !sheetId) {
        return { platform, id: sheetId, title: "", declaredTotal: 0, songCount: 0, degraded: false, songs: [] as unknown[] };
    }
    try {
        return await adapter.getSheetDetail(sheetId);
    } catch (error) {
        logger.logInfo("[platform-adapter] 歌单详情失败", {
            platform,
            sheetId,
            error: error instanceof Error ? error.name : "object",
        });
        return { platform, id: sheetId, title: "", declaredTotal: 0, songCount: 0, degraded: false, songs: [] as unknown[] };
    }
}

/**
 * 歌手专辑列表（可选能力）。
 *
 * 平台没实现该方法时返回空数组 —— 「专辑」分区会退化成
 * 「从已加载歌曲的 albumId 反推」，不是错误。
 */
export async function performGetArtistAlbums(params: IArtistParams): Promise<unknown[]> {
    const adapter = getAdapter(normalizeRecommendPlatform(params?.platform));
    const artistId = typeof params?.artistId === "string" ? params.artistId : "";
    if (!adapter?.getArtistAlbums || !artistId) {
        return [];
    }
    try {
        return await adapter.getArtistAlbums(artistId, params.limit);
    } catch (error) {
        logger.logError(
            "[platform-adapter] 歌手专辑列表失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform: params?.platform, artistId },
        );
        return [];
    }
}

/**
 * 歌曲评论（只读）。
 *
 * ⚠️ 这里**必须区分「失败」和「没有评论」**：
 * - 适配器没实现该方法 / 请求失败 / 解析失败 → `ok: false`
 * - 请求成功但没有评论 → `ok: true` + `comments: []`
 *
 * 两者在 UI 上分别是「无法获取评论」和「暂无评论」，不能混。
 */
export async function performGetComments(params: IArtistParams): Promise<IRemoteCommentPage> {
    const EMPTY: IRemoteCommentPage = { comments: [], hasMore: false, ok: false };
    const platform = normalizeRecommendPlatform(params?.platform);
    const adapter = getAdapter(platform);
    const songId = typeof params?.songId === "string" ? params.songId.trim() : "";
    if (!adapter?.getComments || !songId) {
        return EMPTY;
    }
    const page = Number.isFinite(params?.page) && (params.page as number) > 0
        ? Math.floor(params.page as number)
        : 1;
    // 渲染进程传什么都有可能（undefined / "HOT" / 脏值）→ 只认两个合法值，其余回默认
    const sort: CommentSort = params?.sort === "time" ? "time" : "hot";
    try {
        return await adapter.getComments(songId, page, params.limit, sort);
    } catch (error) {
        logger.logError(
            "[platform-adapter] 获取评论失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform, songId, page, sort },
        );
        return EMPTY;
    }
}

/**
 * 歌曲互动数据（收藏数 / 评论数）。
 *
 * ## 「失败」和「平台没有」必须分开
 * - 平台不支持该方法 / 没传 id → `{}`（**可以缓存**：就是没有这个能力）
 * - 请求抛异常 → `{ failed: true }`（**不许缓存**：这次没问到，下次可能就有）
 *
 * 历史缺陷：两种情况都返回 `{}`，而渲染进程的 10 分钟缓存把 `{}` 当成
 * 有效结果缓存 —— 一次网络抖动会让这首歌 10 分钟内都「没有收藏数」，
 * 用户看到的就是「收藏数时有时无」。契约见 `IRemoteSongStats.failed`。
 */
export async function performGetSongStats(params: IArtistParams): Promise<IRemoteSongStats> {
    const platform = normalizeRecommendPlatform(params?.platform);
    const adapter = getAdapter(platform);
    const songId = typeof params?.songId === "string" ? params.songId.trim() : "";
    if (!adapter?.getSongStats || !songId) {
        return {};
    }
    try {
        return await adapter.getSongStats(songId);
    } catch (error) {
        logger.logError(
            "[platform-adapter] 获取歌曲互动数据失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform, songId },
        );
        // 失败标记而不是空对象：空对象会被缓存层当成「平台没有收藏数」缓存 10 分钟
        return { failed: true };
    }
}

/** 首页 feed 入参 */
export interface IFeedParams {
    /** 平台 key（wy / tx / kg …） */
    platform?: string;
    /** 卡片类型：`daily` 每日推荐 / `hot` 热歌 / `new` 新歌 */
    kind?: FeedKind;
    /** 条数上限（不传 = 平台默认） */
    limit?: number;
}

/** 合法的 feed 类型（用于拒绝渲染进程传来的脏值） */
const FEED_KINDS: readonly FeedKind[] = ["daily", "hot", "new"];

/**
 * 校验 feed 类型。
 *
 * @param kind 原始值
 * @returns 合法类型；非法返回 null
 */
function normalizeFeedKind(kind: unknown): FeedKind | null {
    if (typeof kind !== "string") {
        return null;
    }
    const value = kind.trim();
    return (FEED_KINDS as readonly string[]).includes(value) ? (value as FeedKind) : null;
}

/**
 * 按平台拉取首页 feed（**每日推荐 / 热歌 / 新歌**）。
 *
 * ## 为什么所有失败都返回 `[]`
 * 首页是有多张卡片的：一张卡（甚至一个平台的整类 feed）失败**不能**拖垮整页。
 * 所以「平台未注册」「适配器没有 `getFeed`」「请求抛错」「返回非数组」这四种情况
 * 统一回空数组，让 UI 只是少一块内容，而不是整页弹错。
 *
 * ## 为什么按传入的 platform 分发
 * 首页是「按平台分栏」的（用户切到 QQ 音乐就该看 QQ 的数据）。硬编码 `wy`
 * 会让卡片标题与内容对不上 —— 这类 bug 在界面上极其隐蔽，但在数据层是明显的错误。
 *
 * @param params 平台 + 卡片类型 + 条数
 * @returns 统一歌曲结构数组（失败/不支持时为空数组）
 */
export async function performGetFeed(
    params: IFeedParams | null | undefined,
): Promise<IRemoteSong[]> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    const kind = normalizeFeedKind(params?.kind);
    if (!platform || !kind) {
        return [];
    }

    const adapter = getAdapter(platform);
    if (!adapter?.getFeed) {
        return [];
    }

    const rawLimit = Number(params?.limit);
    const limit =
        Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;

    try {
        const songs = await adapter.getFeed(kind, limit);
        return Array.isArray(songs) ? songs : [];
    } catch {
        return [];
    }
}

/**
 * 账号个性化每日推荐（**需要登录态**）。
 *
 * 与 `performGetFeed({ kind: "daily" })` 的区别：那个是平台给所有人的公共推荐，
 * 这个是平台给**当前登录账号**的推荐（靠 `platform-http` 里注入的 `cookieProvider`）。
 *
 * 未登录 / 凭证过期 / 平台不支持 → **空数组**，不抛错、**不回落到公共推荐**
 * （回落会让「登录了但推荐没变化」这种问题无从发现，兜底应由上层显式决定）。
 *
 * @param params 平台 + 条数上限
 * @returns 个性化推荐歌曲
 */
export async function performGetAccountDailyRecommend(
    params: IFeedParams | null | undefined,
): Promise<IRemoteSong[]> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    if (!platform) {
        return [];
    }

    const adapter = getAdapter(platform);
    if (!adapter?.getAccountDailyRecommend) {
        return [];
    }

    const rawLimit = Number(params?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;

    try {
        const songs = await adapter.getAccountDailyRecommend(limit);
        return Array.isArray(songs) ? songs : [];
    } catch (error) {
        // 走主进程 logger（落 logs/main.log），不是 console —— 打包后没有终端
        logger.logError(
            "[platform-adapter] 账号日推失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform },
        );
        return [];
    }
}

/** 账号推荐 5 分类的 IPC 入参（跨进程只能是纯数据） */
export interface IAccountFeedParams {
    /** 平台 key（wy / tx / kg …） */
    platform?: string;
    /** 分类 key */
    kind?: AccountFeedKind;
    /** 条数上限 */
    limit?: number;
    /**
     * 第几页（**仅 `featured` 用**，1 起）。
     *
     * 探索页「换一批」在 MD 侧等于整页重读：同一入参再问一次时必须换一批歌单，
     * 所以渲染层把读次序号当页码传下来，由适配器决定怎么用（kg 走歌单广场页码、
     * wy 走 offset、tx 走 qq-api 的 `getRecommendPlaylists(page, limit)`）。
     * 其它分类的适配器分支不使用它。
     */
    page?: number;
}

/** 合法的分类 key（拒绝渲染进程传来的脏值） */
const ACCOUNT_FEED_KINDS: readonly AccountFeedKind[] = [
    "daily",
    "featured",
    "liked",
    "playlists",
    "radio",
];

/**
 * 空账号页（失败 / 不支持时的稳定形状，不抛异常）。
 *
 * 每次都返回**新对象**：`items` 是数组，共享常量会让某个调用方的 push 泄漏到别的请求。
 */
function emptyAccountFeedPage(over: Partial<IAccountFeedPage> = {}): IAccountFeedPage {
    return {
        available: false,
        needLogin: false,
        itemType: "song",
        items: [],
        hasMore: false,
        ...over,
    };
}

/**
 * 账号推荐 5 分类的统一 IPC 分派。
 *
 * 与 {@link performGetAccountDailyRecommend} 的约定一致：**任何失败都收敛成空页**，
 * 不抛异常 —— 首页卡片并排渲染，一家平台的某个分类挂了不该拖垮整页。
 *
 * @param params 平台 + 分类 + 条数（`featured` 还带页码）
 * @returns 账号页；平台/分类非法或适配器不支持时 `available:false`
 */
export async function performGetAccountFeed(
    params: IAccountFeedParams | null | undefined,
): Promise<IAccountFeedPage> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    const rawKind = typeof params?.kind === "string" ? params.kind.trim() : "";
    const kind = ACCOUNT_FEED_KINDS.find((item) => item === rawKind);
    if (!platform || !kind) {
        return emptyAccountFeedPage();
    }

    const adapter = getAdapter(platform);
    if (!adapter?.getAccountFeed) {
        return emptyAccountFeedPage();
    }

    const rawLimit = Number(params?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
    /**
     * 页码只对 `featured` 有意义：其它分类共用同一个 IPC 通道，
     * 给不认页码的适配器分支塞参数没有意义（适配器自己也会忽略）。
     */
    const rawPage = Number(params?.page);
    const page = kind === "featured" && Number.isFinite(rawPage) && rawPage >= 1
        ? Math.floor(rawPage)
        : undefined;

    try {
        const page0 = await adapter.getAccountFeed(kind, limit, page);
        if (!page0 || !Array.isArray(page0.items)) {
            return emptyAccountFeedPage();
        }
        return page0;
    } catch (error) {
        logger.logError(
            "[platform-adapter] 账号推荐分类失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform, kind },
        );
        return emptyAccountFeedPage();
    }
}

/**
 * 账号「收藏的专辑」的 IPC 入参（跨进程只能是纯数据）。
 *
 * 与 {@link IAccountFeedParams} 的区别：**没有 `kind`** —— 收藏的专辑只有一份，
 * 不存在分类维度（详见 `types.ts` 的 `IAccountAlbumPage` 说明）。
 */
export interface IAccountAlbumsParams {
    /** 平台 key（wy / tx / kg …） */
    platform?: string;
    /** 条数上限 */
    limit?: number;
}

/** 空专辑页（失败 / 不支持时的稳定形状，每次新对象） */
function emptyAccountAlbumPage(over: Partial<IAccountAlbumPage> = {}): IAccountAlbumPage {
    return {
        available: false,
        needLogin: false,
        items: [],
        ...over,
    };
}

/**
 * 账号「收藏的专辑」的统一 IPC 分派。
 *
 * 约定与 {@link performGetAccountFeed} 完全一致：**任何失败都收敛成空页、绝不抛**。
 * 平台没实现 `getAccountAlbums`（如酷我）时返回 `available:false`，不伪造空收藏。
 *
 * @param params 平台 + 条数
 * @returns 专辑页；平台非法或适配器不支持时 `available:false`
 */
export async function performGetAccountAlbums(
    params: IAccountAlbumsParams | null | undefined,
): Promise<IAccountAlbumPage> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    if (!platform) {
        return emptyAccountAlbumPage();
    }

    const adapter = getAdapter(platform);
    if (!adapter?.getAccountAlbums) {
        return emptyAccountAlbumPage();
    }

    const rawLimit = Number(params?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;

    try {
        const page = await adapter.getAccountAlbums(limit);
        if (!page || !Array.isArray(page.items)) {
            return emptyAccountAlbumPage();
        }
        return page;
    } catch (error) {
        logger.logError(
            "[platform-adapter] 账号收藏专辑失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform },
        );
        return emptyAccountAlbumPage();
    }
}

/**
 * 「平台自己的私人 FM」的 IPC 入参。
 *
 * `mode` / `scene` 只对汽水有意义（推荐场景 = `{ mode:'SCENE_RCMD', scene }`）；
 * 波点（以及其它实现了该方法但无场景概念的平台）忽略它们。
 */
export interface IPersonalFmParams {
    /** 平台 key */
    platform?: string;
    /** 汽水：`SCENE_RCMD` / `FAMILIAR` / `EXPLORE` … */
    mode?: string;
    /** 汽水：`SCENE_RCMD` 时的场景 id */
    scene?: string | null;
    /** 一次取多少首 */
    limit?: number;
}

/** 「平台自己的探索歌曲流」的 IPC 入参 */
export interface IExploreFeedParams {
    /** 平台 key（目前只有汽水实现） */
    platform?: string;
    /** 一次取多少首 */
    limit?: number;
    /**
     * 分类偏好（汽水：`fresh` / `familiar` …）。
     *
     * 车机协议里探索没有 tab / offset，`feed_preference.preference_mode`
     * 是**唯一可用的分类维度**；不传 = 默认探索流。
     */
    preference?: string | null;
    /**
     * 是否重置该分类的流头。
     *
     * 不传 = 沿用适配器「进程内第一次读才 true」的旧语义（F 的「换一批」依赖它）；
     * 传了 = 页面层的分类切换自己管流头。
     */
    first?: boolean;
}

/**
 * 平台自己的私人 FM 的统一 IPC 派发（汽水 / 波点）。
 *
 * 约定与其它通道一致：**任何失败都收敛成空数组、绝不抛**。
 * 平台没实现 `getPersonalFm`（如 wy / tx / kg / kw）时回空数组，由上层回落到聚合电台。
 *
 * @param params 平台 + 选择参数 + 条数
 * @returns 统一歌曲结构；不支持 / 失败时为空数组
 */
export async function performGetPersonalFm(
    params: IPersonalFmParams | null | undefined,
): Promise<IRemoteSong[]> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    if (!platform) {
        return [];
    }
    const adapter = getAdapter(platform);
    if (!adapter?.getPersonalFm) {
        /**
         * 能力缺失是**运行时装配问题**，不是「这个平台没歌」。
         *
         * 真机（2026-12-01）排查时，网易云切模式全空的一个可能原因就是主进程
         * 跑的是旧构建（适配器还没实现 `getPersonalFm`），上层只能拿到空数组。
         * 这条日志能把两者区分开：没有它，日志里一个字都不会有。
         */
        logger.logInfo("[platform-adapter] 私人 FM 不可用（适配器未实现）", {
            platform,
            mode: typeof params?.mode === "string" ? params.mode : null,
            scene: typeof params?.scene === "string" ? params.scene : null,
        });
        return [];
    }
    const limit =
        typeof params?.limit === "number" && Number.isFinite(params.limit)
            ? Math.max(1, Math.floor(params.limit))
            : undefined;
    try {
        const songs = await adapter.getPersonalFm({
            ...(typeof params?.mode === "string" ? { mode: params.mode } : {}),
            ...(typeof params?.scene === "string" || params?.scene === null
                ? { scene: params.scene ?? null }
                : {}),
            ...(limit ? { limit } : {}),
        });
        const list = Array.isArray(songs) ? songs : [];
        logger.logInfo("[platform-adapter] 私人 FM 返回", {
            platform,
            mode: typeof params?.mode === "string" ? params.mode : null,
            scene: typeof params?.scene === "string" ? params.scene : null,
            limit: limit ?? null,
            count: list.length,
        });
        return list;
    } catch (error) {
        logger.logError(
            "[platform-adapter] 平台私人 FM 失败",
            error instanceof Error ? error : new Error(String(error)),
            {
                platform,
                mode: typeof params?.mode === "string" ? params.mode : null,
                scene: typeof params?.scene === "string" ? params.scene : null,
            },
        );
        return [];
    }
}

/**
 * 平台自己的探索歌曲流（目前只有汽水）。
 *
 * 约定：**任何失败都收敛成空数组、绝不抛**；平台没实现 `getExploreFeed`
 * （波点没有探索）时回空数组，由上层如实显示空/不支持，不拿别家数据顶替。
 *
 * @param params 平台 + 条数
 * @returns 统一歌曲结构；不支持 / 失败时为空数组
 */
export async function performGetExploreFeed(
    params: IExploreFeedParams | null | undefined,
): Promise<IRemoteSong[]> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    if (!platform) {
        return [];
    }
    const adapter = getAdapter(platform);
    if (!adapter?.getExploreFeed) {
        return [];
    }
    const limit =
        typeof params?.limit === "number" && Number.isFinite(params.limit)
            ? Math.max(1, Math.floor(params.limit))
            : undefined;
    try {
        const exploreOptions: { preference?: string | null; first?: boolean } = {};
        if (typeof params?.preference === "string") {
            exploreOptions.preference = params.preference;
        }
        if (typeof params?.first === "boolean") {
            exploreOptions.first = params.first;
        }
        const songs =
            Object.keys(exploreOptions).length > 0
                ? await adapter.getExploreFeed(limit, exploreOptions)
                : await adapter.getExploreFeed(limit);
        return Array.isArray(songs) ? songs : [];
    } catch (error) {
        logger.logError(
            "[platform-adapter] 平台探索流失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform },
        );
        return [];
    }
}

/**
 * 「我喜欢」全量读取的 IPC 入参。
 *
 * ⚠️ 与 5 分类里的 `liked`（`IAccountFeedPage`）**不是同一件事**：
 * 那个只保证「够画一屏」，本通道要回答「**读全了吗**」（`whole`）。
 */
export interface ILikedSongsParams {
    /** 平台 key */
    platform?: string;
    /** 最多读多少首（不传 = 适配器默认） */
    limit?: number;
}

/**
 * 读「我喜欢」全量（供同步 / 兜底判定）。
 *
 * 约定与其它通道一致：**永不抛异常**。适配器缺该能力时回
 * `{ available:false, needLogin:false, whole:false, songs:[] }`，
 * 调用方据此**静默跳过**（不是「用户没有收藏」）。
 *
 * @param params 平台 + 上限
 * @returns 四态页
 */
export async function performGetLikedSongs(
    params: ILikedSongsParams | null | undefined,
): Promise<ILikedSongsPage> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    const empty: ILikedSongsPage = {
        available: false,
        needLogin: false,
        whole: false,
        songs: [],
    };
    if (!platform) {
        return empty;
    }
    const adapter = getAdapter(platform);
    if (!adapter?.getLikedSongs) {
        // 平台确实没有这个能力：**不带 `error`**，上层据此提示「不支持」。
        return empty;
    }
    const limit =
        typeof params?.limit === "number" && Number.isFinite(params.limit)
            ? Math.max(1, Math.floor(params.limit))
            : undefined;
    try {
        const result = await adapter.getLikedSongs(limit ? { limit } : undefined);
        if (!result || typeof result !== "object" || typeof result.available !== "boolean") {
            // 适配器违约（返回脏结构）不是「平台不支持」，如实归成「读取失败」。
            return { ...empty, error: "invalid_result" };
        }
        return result;
    } catch (error) {
        // 适配器约定是不抛，这里兜住第三方实现违约
        logger.logError(
            "[platform-adapter] 我喜欢读取失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform },
        );
        // 「调用抛异常」是失败而不是「平台没有该能力」：带上 `error`，上层显示「读取失败」。
        return { ...empty, error: "adapter_threw" };
    }
}

/**
 * 收藏写入的 IPC 入参（跨进程只能是纯数据）。
 *
 * 刻意**只带 `platform` + `songId` + `liked`**，不带歌名 / 歌手 / `$raw`：
 * 写接口要的都是平台自己的 id，多传的东西只会让「到底用哪个字段」变含糊。
 */
export interface ISetSongLikedParams {
    /** 平台 key（`wy` / `tx` / `kg` …） */
    platform?: string;
    /** 歌曲 id（该平台的 id 口径：wy 数字 / tx mid / kg hash） */
    songId?: string;
    /** `true` = 加收藏；`false` = 取消收藏 */
    liked?: boolean;
    /**
     * 写接口需要的展示元数据（可选，目前只有酷狗用得上）。
     *
     * 三个标量都来自「用户点♥️的那首歌」，**不放整份 `$raw`**：
     * 跨 IPC 的载荷越小越好，`$raw` 里可能夹着平台返回的敏感字段。
     */
    meta?: {
        title?: string;
        albumId?: string;
        mixSongId?: string;
    };
}

/**
 * 收藏写入的统一 IPC 分派：把「点♥️」同步到**这首歌自身平台**的「我喜欢」。
 *
 * ## 约定
 *
 * 1. **不做跨平台匹配**：只写 `params.platform` 那一家；
 * 2. **任何失败都收敛成结果对象**，不抛异常 —— 调用方（渲染层）是 fire-and-forget，
 *    抛出去只会变成一条没人接的 unhandled rejection；
 * 3. 平台**没有**该能力（`kw` / `qishui`）或适配器缺少 `setSongLiked` → `unsupported`；
 * 4. 参数非法 → `failed`（这是调用方 bug，不能当成「平台不支持」吞掉）。
 *
 * ⚠️ 开关（`playMusic.syncFavoriteToPlatform`）由**渲染层**在发 IPC 之前判断：
 * 关掉后连这个通道都不会被调用，因此这里不需要读配置（写了反而会有「两份开关真相」）。
 *
 * @param params 平台 + 歌曲 id + 目标状态
 * @returns 结果（**永不抛异常**）
 */
export async function performSetSongLiked(
    params: ISetSongLikedParams | null | undefined,
): Promise<ISetSongLikedResult> {
    const platform = typeof params?.platform === "string" ? params.platform.trim() : "";
    const songId = typeof params?.songId === "string" ? params.songId.trim() : "";
    const liked = params?.liked === true;
    if (!platform || !songId || typeof params?.liked !== "boolean") {
        return { ok: false, reason: "failed", detail: "invalid_params" };
    }

    const adapter = getAdapter(platform);
    if (!adapter?.setSongLiked) {
        return { ok: false, reason: "unsupported", detail: "adapter_unsupported" };
    }

    try {
        const meta = params?.meta && typeof params.meta === "object" ? params.meta : undefined;
        const result = await adapter.setSongLiked(
            { platform, id: songId, ...(meta ? { meta } : {}) },
            liked,
        );
        if (!result || typeof result !== "object" || typeof result.ok !== "boolean") {
            return { ok: false, reason: "failed", detail: "invalid_result" };
        }
        return result;
    } catch (error) {
        // 适配器约定是不抛，但第三方实现可能违约 —— 这里兜住，别让渲染层看到 rejection
        logger.logError(
            "[platform-adapter] 收藏写入失败",
            error instanceof Error ? error : new Error(String(error)),
            { platform, liked },
        );
        return { ok: false, reason: "failed", detail: "adapter_threw" };
    }
}

/**
 * 按平台取歌词（**免登录**）。
 *
 * @param platform 平台 key
 * @param songId 歌曲 id
 * @returns 统一歌词结果；取不到时返回空歌词而不是抛错
 */
export async function performGetLyric(platform: string, songId: string): Promise<unknown> {    try {
        return await getLyric(platform as never, songId);
    } catch {
        return { source: platform, rawLrc: "", lrc: "" };
    }
}

/**
 * 注册全部 IPC handler（幂等：重复调用先 `removeHandler`，避免热重载时报重复注册）。
 */
export function setupPlatformAdapterIpc(): void {
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.search);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.search,
        (_event, params: IPlatformSearchParams) => performPlatformSearch(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.parseSheet);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.parseSheet,
        (_event, urlLike: string) => performPlatformParse(urlLike),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.resolveUrlLike);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.resolveUrlLike,
        (_event, text: string) => performResolveUrlLike(text),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.listAdapters);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.listAdapters, () => performListAdapters());
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.listImportAdapters);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.listImportAdapters, () => performListImportAdapters());
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.recommendNewSongs);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.recommendNewSongs,
        (_event, limit: number, platform?: string) => performRecommendNewSongs(limit, platform),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.recommendPlaylists);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.recommendPlaylists,
        (_event, limit: number, platform?: string) => performRecommendPlaylists(limit, platform),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.toplists);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.toplists,
        (_event, platform?: string) => performGetToplists(platform),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.getFeed);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.getFeed, (_event, params: IFeedParams) =>
        performGetFeed(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.accountDailyRecommend);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.accountDailyRecommend,
        (_event, params: IFeedParams) => performGetAccountDailyRecommend(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.accountFeed);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.accountFeed,
        (_event, params: IAccountFeedParams) => performGetAccountFeed(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.accountAlbums);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.accountAlbums,
        (_event, params: IAccountAlbumsParams) => performGetAccountAlbums(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.personalFm);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.personalFm,
        (_event, params: IPersonalFmParams) => performGetPersonalFm(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.exploreFeed);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.exploreFeed,
        (_event, params: IExploreFeedParams) => performGetExploreFeed(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.lyric);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.lyric, (_event, platform: string, songId: string) =>
        performGetLyric(platform, songId),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetTags);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.sheetTags, (_event, platform?: string) =>
        performGetSheetTags(platform),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetSquare);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.sheetSquare,
        (_event, params: ISheetSquareParams) => performGetSheetSquare(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.toplistDetail);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.toplistDetail,
        (_event, platform?: string, toplistId?: string) =>
            performGetToplistDetail(platform, toplistId),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.artistSearch);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.artistSearch, (_event, params: IArtistParams) =>
        performSearchArtists(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.albumSearch);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.albumSearch, (_event, params: ISearchTextParams) =>
        performSearchAlbums(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetSearch);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.sheetSearch, (_event, params: ISearchTextParams) =>
        performSearchSheets(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.artistDetail);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.artistDetail, (_event, params: IArtistParams) =>
        performGetArtistDetail(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.artistSongs);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.artistSongs, (_event, params: IArtistParams) =>
        performGetArtistSongs(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.albumDetail);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.albumDetail, (_event, params: IArtistParams) =>
        performGetAlbumDetail(params),
    );
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetDetail);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.sheetDetail, (_event, params: ISheetDetailParams) =>
        performGetSheetDetail(params),
    );
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.artistAlbums, (_event, params: IArtistParams) =>
        performGetArtistAlbums(params),
    );
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.comments, (_event, params: IArtistParams) =>
        performGetComments(params),
    );

    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.songStats, (_event, params: IArtistParams) =>
        performGetSongStats(params),
    );

    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.likedSongs);
    ipcMain.handle(PLATFORM_ADAPTER_CHANNELS.likedSongs, (_event, params: ILikedSongsParams) =>
        performGetLikedSongs(params),
    );

    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.setSongLiked);
    ipcMain.handle(
        PLATFORM_ADAPTER_CHANNELS.setSongLiked,
        (_event, params: ISetSongLikedParams) => performSetSongLiked(params),
    );
}

/**
 * 卸载全部 handler（应用退出 / 测试）。
 */
export function teardownPlatformAdapterIpc(): void {
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.search);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.parseSheet);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.resolveUrlLike);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.listAdapters);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.listImportAdapters);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.recommendNewSongs);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.recommendPlaylists);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.toplists);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.getFeed);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.accountDailyRecommend);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.accountFeed);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.accountAlbums);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.personalFm);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.exploreFeed);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.lyric);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetTags);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetSquare);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.toplistDetail);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.artistSearch);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.albumSearch);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetSearch);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.artistDetail);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.artistSongs);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.albumDetail);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.sheetDetail);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.setSongLiked);
    ipcMain.removeHandler(PLATFORM_ADAPTER_CHANNELS.likedSongs);
}

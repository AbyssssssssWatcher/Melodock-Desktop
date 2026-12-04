/**
 * @file platform-adapter/main/adapters/wy.ts
 * @description
 * 网易云适配器（T09/T10 正式版）：链接解析 + 歌单解析 + 单曲 + 在线搜索。
 *
 * 接口全部**免登录、免签名**（T02 实测）：
 * 1. `GET /api/v6/playlist/detail?id=&n=1000&s=8`      歌单元信息 + `trackIds`
 * 2. `GET /api/v1/song/detail?ids=[a,b,c]`             歌曲详情（**必需的第二跳**）
 * 3. `GET /api/search/get?s=&type=1&limit=30&offset=`  搜索
 *
 * ⚠️ **二段式不可省**：`playlist.tracks[]` 现在**恒定只返回 6 首**（450 首的歌单也只给 6 首），
 * 完整 id 列表在 `playlist.trackIds[]`。照「n=1000 一次拉完」的老写法会**静默丢掉 98% 的歌且不报错**。
 *
 * 封面策略（搜索）：`/api/search/get` 只返回数字 `album.picId`，拼不出 `p1.music.126.net` 的 hash 路径
 * → 搜索结果 `artwork` 恒为 `undefined`，由 UI 用占位图；需要真封面时调 `hydrateSearchCovers()`（一次批量请求）。
 */

import he from "he";

import { getPlatformHttpConfig, platformRequest } from "@shared/platform-http/main/index";
import { weapi } from "../wy-weapi";
import { makeWjError } from "@shared/utils/error";
import { parseSheetLink } from "../url-parser";
import { resolveUrlLike } from "../short-link";
import { assertVerdictOk, toAdapterError } from "../errors";
import { clampFeedLimit, FEED_DEFAULT_LIMIT } from "../feed";
import type {
    AccountFeedKind,
    AdapterRequest,
    CommentSort,
    FeedKind,
    IAdapterDeps,
    IAdapterResponse,
    IAccountAlbumPage,
    IAccountFeedPage,
    ILikedSongsPage,
    IPlatformAdapter,
    IPlatformSearchResult,
    IParseSheetResult,
    IRemoteAlbum,
    IRemoteAlbumBrief,
    IRemoteArtist,
    IRemoteArtistBrief,
    IRemoteComment,
    IRemoteCommentPage,
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    ISearchPage,
    ISetSongLikedInput,
    ISetSongLikedResult,
    ISheetSquarePage,
    ISheetSquareQuery,
    ISheetTagGroup,
} from "../types";

const WY_API = "https://music.163.com";
/** `song/detail` 单请求批量：实测 450 id（URL 约 4.3KB）可用，取 200 保守 */
const DEFAULT_BATCH = 200;
/** 搜索单页上限：实测 `limit > 30` 无效 */
export const WY_SEARCH_PAGE_SIZE = 30;

/** 歌单广场：单页默认条数 */
export const WY_SQUARE_PAGE_SIZE = 50;
/** 歌单广场：`limit` 硬上限（实测传 150 只回 100，超出的被静默截断） */
export const WY_SQUARE_MAX_PAGE_SIZE = 100;

/**
 * 「全部」标签的 id（也是 `cat` 参数的值）。
 *
 * ⚠️ 实测结论（本适配器亲自跑过）：`cat=全部` **有数据**
 * （`total: 690, more: true, playlists.length: 50`），所以直接用中文字面量，
 * 与其它标签「id = 中文名」的口径保持一致。
 * `catalogue.all.name` 是「全部歌单」，只适合当展示文案，**不能**当 `cat` 参数用。
 */
export const WY_SQUARE_ALL_TAG_ID = "全部";

/** 歌单广场封面统一尺寸参数（wy 的图片服务支持 `?param=<w>y<h>`） */
const WY_SQUARE_COVER_PARAM = "param=300y300";

/** 歌手头像尺寸参数：搜索结果常带 `?param=130y130`，统一换成大图 */
const WY_ARTIST_AVATAR_PARAM = "param=500y500";

/** 专辑封面尺寸参数（详情页大图展示） */
const WY_ALBUM_COVER_PARAM = "param=500y500";

/**
 * wy 的时间戳按**北京时间（UTC+8）零点**存储，格式化发行日时要用这个固定偏移，
 * 不能用运行机器的本地时区（否则非 UTC+8 的机器会把日期算成前一天）。
 */
const WY_PLATFORM_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 歌手搜索：缺省条数（与 `types.ts` 契约「默认 5」一致） */
export const WY_ARTIST_SEARCH_DEFAULT_LIMIT = 5;

/**
 * 歌手搜索：单次上限。
 *
 * `type=100` 的结果里，第 1 条通常就是目标歌手，第 2 条往后大量是同名翻唱号 / 粉丝号，
 * 取更多只会稀释候选，所以上限压到 30。
 */
export const WY_ARTIST_SEARCH_MAX_LIMIT = 30;

/** 歌手歌曲：缺省条数（与 `types.ts` 契约「默认 100」一致） */
export const WY_ARTIST_SONGS_DEFAULT_LIMIT = 100;

/**
 * 歌手歌曲：单页**硬上限** —— 必须 ≤ 100。
 *
 * ⚠️ 实测（`id=6452` 周杰伦，`order=hot`）：
 * - `limit=100&offset=0`   → 100 首，`total=589`，首条「屋顶」；
 * - `limit=100&offset=100` → 100 首，与第一页**零重叠**，首条「雨下一整晚」；
 * - `limit=200&offset=0`   → 返回 **200 首完全不相干的歌**（首条「Relaxation」），
 *   且 `total` 从 589 变成 1071 —— 说明平台按另一种口径重算并把结果搞乱了。
 *
 * 也就是说传 200 **不会报错**，只会静默返回垃圾数据，所以这里必须钳死。
 */
export const WY_ARTIST_SONGS_MAX_LIMIT = 100;

/** 歌手专辑列表：缺省条数（与 `getArtistAlbums` 契约「默认 50」一致） */
export const WY_ARTIST_ALBUMS_DEFAULT_LIMIT = 50;

/**
 * 歌手专辑列表：单次上限 **100**。
 *
 * `/api/artist/albums/<id>` 与 `artist/songs` 不同 —— 实测传 `limit=200` / `limit=1000`
 * 不会串数据（周杰伦恒回 48 张、`more=false`），但一次性要太多会让这个老接口
 * 在高并发列表页上更容易限流，且没有收益（一张专辑一张卡，用户根本翻不到 100 张以上）。
 * 想拿更多请翻 `offset`，不要放大 `limit`。
 */
export const WY_ARTIST_ALBUMS_MAX_LIMIT = 100;

/**
 * 专辑 / 歌单搜索的**搜索类型**（`/api/search/get` 的 `type` 参数）。
 *
 * 与歌曲搜索共用同一个端点，只换 `type`：`1` = 歌曲、`10` = 专辑、`1000` = 歌单。
 * （实测：`type=10` → `result.albums[]` + `result.albumCount`；
 * `type=1000` → `result.playlists[]` + `result.playlistCount` + `result.hasMore`）
 */
const WY_SEARCH_TYPE_ALBUM = 10;
const WY_SEARCH_TYPE_PLAYLIST = 1000;

/** 专辑 / 歌单搜索：缺省条数（与歌曲搜索的 30 保持一致） */
export const WY_BRIEF_SEARCH_DEFAULT_LIMIT = 30;

/**
 * 专辑 / 歌单搜索：单页**上限 100**。
 *
 * ⚠️ 实测（`s=周杰伦`，2026-11）：`limit=30/50/100` 分别回 30/50/100 条，
 * `albumCount=592` / `playlistCount=460` 不随 `limit` 变化 —— 与歌手歌曲不同，
 * 这个端点放大 `limit` **不会**串数据。但再往上没实测过，所以停在 100。
 */
export const WY_BRIEF_SEARCH_MAX_LIMIT = 100;

/** 「同名山寨号」判据：名字完全等于关键词、但歌曲数 < 20 —— 实测同名粉丝号/翻唱号只有 1~10 首 */
const WY_ARTIST_SHADOW_MAX_SONGS = 20;
/** 「同名山寨号」判据：同时存在 ≥ 50 首的「相关但不完全同名」候选才判为山寨号（实测真歌手同名变体有 400+ 首） */
const WY_ARTIST_SHADOW_RICHER_SONGS = 50;

/**
 * 「多歌手拼接串」判据 —— 命中就**不发请求**，直接返回 `[]`。
 *
 * 为什么必须挡：`searchArtists` 只该「搜一个人」。把 `周杰伦 / 杨瑞代` 整串丢给平台，
 * 拿回来的可能是其中一个、也可能是一个毫不相干的人 —— **错配比空严重得多**
 * （用户点了三次、进的是别人的歌手页，最难察觉）。正确做法是上层按分隔符拆开
 * （`renderer/core/artist` 的 `splitArtistDisplayNames` 就是干这个的）。
 *
 * 为什么只挡「中文名相邻」和明确的合唱标记、不挡所有 ASCII 分隔符：
 * `AC/DC`、`Above & Beyond`、`Earth, Wind & Fire`、`Simon & Garfunkel` 都是**单个歌手的真名**，
 * 一刀切会把它们的歌手页彻底挡死。实测 `AC/DC` 这类纯 ASCII 串直接搜是能搜到的。
 */
const ARTIST_JOINT_PATTERN =
    /[^\x20-\x7E]\s*[/／、,，&＆;；×✕+]\s*[^\x20-\x7E]|\s(?:vs\.?|feat\.?|ft\.?)\s|[^\x20-\x7E]\s*(?:feat\.?|ft\.?|vs\.?)\s*[^\x20-\x7E]/i;

/** 结尾的括号补充可用的一对括号（`周杰伦（Jay Chou）` / `Beyond (乐队)` / `某某【官方】`） */
const ARTIST_PAREN_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ["（", "）"],
    ["(", ")"],
    ["【", "】"],
    ["[", "]"],
];

/**
 * 去掉名字结尾的括号补充。
 *
 * 用途：`周杰伦（Jay Chou）` / `Beyond (乐队)` 这类**展示用**写法，平台不一定认得了
 * （实测老端点 `/api/search/get` 认，只是第一条会给出「周杰伦jay」这种同名小号，
 * 由 `rankArtists` 丢掉）。所以这一步是**兜底**：只在整串搜不出东西时才多发一枪，
 * 正常路径一次请求都不多。
 *
 * @param keyword 歌手名
 * @returns 剥好的名字；剥不出来（没有括号 / 括号在开头）返回空串
 */
function stripArtistParenTail(keyword: string): string {
    const text = keyword.trim();
    for (const [open, close] of ARTIST_PAREN_PAIRS) {
        if (!text.endsWith(close)) {
            continue;
        }
        const start = text.lastIndexOf(open);
        // 括号在开头说明整个名字就是括号内容（如 `(G)I-DLE` 这类组合另有 `)`），不剥
        if (start <= 0) {
            continue;
        }
        const stripped = text.slice(0, start).trim();
        if (stripped) {
            return stripped;
        }
    }
    return "";
}

/**
 * 首页 feed 用到的两个**云音乐官方榜单歌单 id**（免登录、公开）。
 *
 * - `3778678` 热歌榜
 * - `3779629` 新歌榜
 *
 * 为什么用「榜单歌单」而不是 `discovery/recommend/*`：后者的部分分支要登录
 * （`homepage/block/page` 匿名返回空 block），而榜单歌单是公开数据，稳定得多。
 */
export const WY_FEED_TOPLIST_IDS = {
    hot: "3778678",
    new: "3779629",
} as const;

/** 评论一页的缺省条数（与渲染层「评论」面板的 `COMMENT_PAGE_SIZE` 对齐） */
export const WY_COMMENT_PAGE_SIZE = 20;

/**
 * 评论单页**硬上限 100**。
 *
 * ⚠️ 实测：`limit=100` 正常返回 100 条，但 **`limit=200` 不报错、而是静默降级成 20 条**
 * （`offset=0` 时首条不变，只是条数变少）。也就是说放大 `limit` 只会拿到更少的数据，
 * 所以必须在这里钳死；想拿更多评论请翻 `offset`。
 */
export const WY_COMMENT_MAX_PAGE_SIZE = 100;

/**
 * 评论正文里的**表情占位符**（`[呲牙]` / `[em:12]` / `<img ...>` 这类）。
 *
 * 实测三家都用「方括号包一个短名字」的形式塞表情：网易云是 `[呲牙]` / `[多多捂脸]`，
 * 酷我是 `[发火]` / `[大哭]`，QQ 音乐是 `[音频]`。UI 不渲染表情图，原样显示就是
 * 一堆 `[呲牙]` 噪音，所以在适配器内统一抹掉（**保留文字**，只去占位符）。
 */
const COMMENT_EMOTICON_PATTERN = /\[[^[\]\s<>]{1,16}\]/g;

/**
 * 「长得像标签」的片段（`<img src="...">` / `<br>` / `</a>`）。
 *
 * ⚠️ 刻意**不**用 `<[^>]*>` 这种一刀切：正文里真的会出现 `3<5` / `a>b` 这类比较表达式，
 * 一刀切会把用户写的内容啃掉。这里只吃「`<` + 字母开头 + 可选属性 + `>`」的标签形态。
 */
const COMMENT_TAG_PATTERN = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/gi;

/**
 * 歌曲对象（**两套结构都要吃得下**）。
 *
 * | 来源 | 歌手 | 专辑 | 时长 | 直属封面 |
 * | --- | --- | --- | --- | --- |
 * | v3 / playlist-detail | `ar[]` | `al`（含 `picUrl`） | `dt`（毫秒） | — |
 * | 私人 FM `/weapi/v1/radio/get`（legacy） | `artists[]` | `album`（含 `picUrl`） | `duration`（毫秒） | `picUrl`（不一定有） |
 *
 * 真网络实测（2026-11-18，登录账号）：`radio/get` 的 3 条全是 legacy 结构 ——
 * `al` / `ar` / `dt` **全部缺省**，`album.picUrl` 却条条有值。旧版 `mapSong` 只读
 * `ar`/`al`/`dt`，于是电台卡「歌手空 + 封面空」（用户报的「网易云电台无封面」）。
 *
 * 两套字段在这里**都声明成可选**，由 {@link mapSong} 做优先级回落；只读一套会
 * 在另一套上静默产出空字段（这正是上面那条 bug 的成因）。
 */
interface IWyTrack {
    id: number;
    name: string;
    alia?: string[];
    /** v3：歌手数组 */
    ar?: Array<{ id?: number; name?: string }>;
    /** v3：专辑（`picUrl` 是封面） */
    al?: { id?: number; name?: string; picUrl?: string; cover?: string };
    /** v3：时长（毫秒） */
    dt?: number;
    /** legacy（私人 FM）：歌手数组 */
    artists?: Array<{ id?: number; name?: string }>;
    /** legacy（私人 FM）：专辑（`picUrl` 是封面） */
    album?: { id?: number; name?: string; picUrl?: string; cover?: string };
    /** legacy（私人 FM）：时长（**毫秒**，实测 186671 = 3:06） */
    duration?: number;
    /** 少数接口把封面挂在顶层 */
    picUrl?: string;
}

/** `search/get` 的歌曲（字段名与歌单**不同**：`artists`/`duration`/`album`） */
interface IWySearchSong {
    id: number;
    name: string;
    alias?: string[];
    artists?: Array<{ id?: number; name?: string }>;
    album?: { id?: number; name?: string; picUrl?: string };
    duration?: number;
}

/** `playlist/detail` 响应 */
interface IWyPlaylistDetailResponse {
    code: number;
    msg?: string;
    playlist?: {
        id: number;
        name: string;
        coverImgUrl?: string;
        description?: string;
        trackCount?: number;
        creator?: { nickname?: string };
        tracks?: IWyTrack[];
        trackIds?: Array<{ id: number }>;
        privacy?: number;
    } | null;
}

/** `song/detail` 响应 */
interface IWySongDetailResponse {
    code: number;
    songs?: IWyTrack[];
}

/** `search/get` 响应 */
interface IWySearchResponse {
    code: number;
    result?: {
        songCount?: number;
        songs?: IWySearchSong[];
    };
}

/**
 * `playlist/catalogue`（歌单分类）响应。
 *
 * 结构是三段：
 * - `categories`：`{ "0": "语种", "1": "风格", ... }`（key 是数字字符串，值是分组名）
 * - `all`：`{ name: "全部歌单", ... }`（**不是**一个分类分组，单独提出来当第一组）
 * - `sub`：扁平标签数组，每项带 `category` 指向所属分组
 */
interface IWyCatalogueResponse {
    code: number;
    categories?: Record<string, string>;
    all?: { name?: string; resourceCount?: number };
    sub?: Array<{ name?: string; category?: number; resourceCount?: number; hot?: boolean }>;
}

/** `playlist/list`（按分类取歌单）响应：**歌单数组在顶层 `playlists`，不在 `data` 下** */
interface IWySquareResponse {
    code: number;
    msg?: string;
    playlists?: IWySquarePlaylist[];
    total?: number;
    /** 平台自带的分页标志（越界时不可信，本项目一律用 `total` 自己算） */
    more?: boolean;
}

/** `playlist/list` 里的一个歌单（只声明用到的字段） */
interface IWySquarePlaylist {
    id?: number | string;
    name?: string;
    coverImgUrl?: string;
    /**
     * 封面 —— **`/api/personalized/playlist`（精选推荐）唯一给的封面字段**。
     *
     * 真网络实测（2026-11-18，10 条）：`coverImgUrl` 全空、`picUrl` 10/10 有值。
     * 只读 `coverImgUrl` 会让精选歌单全部落成默认占位图。
     */
    picUrl?: string;
    description?: string;
    trackCount?: number;
    playCount?: number;
    creator?: { nickname?: string };
}

/**
 * `discovery/recommend/songs`（每日推荐）响应。
 *
 * 歌曲列表在 `data.dailySongs`，字段是**详情结构**（`ar` / `al` / `dt`），
 * 与 `song/detail` 完全一致，所以能直接复用 `mapSong`。
 *
 * ⚠️ 该接口**没有分页**：`limit` / `offset` 参数被忽略，匿名状态恒定返回 31 首。
 */
interface IWyDailyRecommendResponse {
    code: number;
    data?: { dailySongs?: IWyTrack[] } | null;
}

/**
 * 歌手对象。
 *
 * `search/get/web?type=100`（搜索结果）与 `/api/artist/<id>`（详情）共用这套字段（实测），
 * 只是详情接口**多** `briefDesc` / `publishTime` / `mvSize`，搜索接口**多** `fansSize`。
 */
interface IWyArtistRaw {
    id?: number;
    name?: string;
    picUrl?: string;
    /** 外文名 / 别名（`["Jay Chou","周董"]`）；两个接口都可能有 `alia` 冗余字段 */
    alias?: string[];
    alia?: string[];
    albumSize?: number;
    musicSize?: number;
    briefDesc?: string;
    mvSize?: number;
    /** ⚠️ 只有搜索接口给（`/api/artist/<id>` 没有），本适配器不映射进契约 */
    fansSize?: number;
}

/** `search/get/web?type=100`（歌手搜索）响应 */
interface IWyArtistSearchResponse {
    code: number;
    result?: {
        artistCount?: number;
        artists?: IWyArtistRaw[];
    } | null;
}

/**
 * `/api/artist/<id>`（歌手详情）响应。
 *
 * 实测额外收获：该接口**顺带回 `hotSongs`（恒定 50 首，按 `popularity` 降序）**，
 * 所以「详情 + 第一页热门歌曲」一次请求就能拼出来，不必再打 `artist/songs`。
 */
interface IWyArtistDetailResponse {
    code: number;
    artist?: IWyArtistRaw | null;
    hotSongs?: IWySearchSong[] | null;
    more?: boolean;
}

/**
 * `/api/v1/artist/songs`（歌手歌曲）响应。
 *
 * 曲目是**搜索结构**（`duration` / `album` / `artists`），不是歌单的详情结构
 * （`dt` / `al` / `ar`）—— 所以映射要复用 `mapSearchSong`。
 */
interface IWyArtistSongsResponse {
    code: number;
    songs?: IWySearchSong[] | null;
    total?: number;
    more?: boolean;
}

/** 专辑元信息（两个专辑接口的共同字段） */
interface IWyAlbumRaw {
    id?: number;
    name?: string;
    picUrl?: string;
    /** 发行时间：**毫秒**时间戳（实测 `1046966400000` = `2003-03-07`） */
    publishTime?: number;
    description?: string;
    company?: string;
    /** 曲目数 */
    size?: number;
    artist?: { id?: number; name?: string } | null;
    artists?: Array<{ id?: number; name?: string }> | null;
    alias?: string[];
}

/**
 * `/api/album/sublist`（账号收藏的专辑）里的一张专辑。
 *
 * 真网络实测（2026-11-18，登录账号 4 张）：
 * `{ subTime, msg, picUrl, picId, artists[], alias, name, id, size, transNames }`。
 *
 * ⚠️ 两个与「专辑详情」不同的地方（别照抄 `IWyAlbumRaw` 就当成一样）：
 * 1. **没有 `publishTime` / `company` / `description`** —— 收藏列表只给最小元信息，
 *    想要发行日得再打一次 `/api/v1/album/<id>`，这里不为 4 张卡片发 4 个请求；
 * 2. `picUrl` 是**直接可用的封面**（列表里每张都有值），走 `imageWithParam` 换大图。
 */
interface IWyAlbumSublistItem {
    id?: number | string;
    name?: string;
    picUrl?: string;
    /** 曲目数（与详情接口的 `size` 同义） */
    size?: number;
    /** 收藏时间（毫秒时间戳）—— 不是发行日，**不要**映射成 `publishDate` */
    subTime?: number;
    artists?: Array<{ id?: number; name?: string }> | null;
    alias?: string[];
}

/**
 * `/api/album/sublist` 响应（明文接口，需登录 cookie）。
 *
 * 实测：专辑数组在**顶层 `data`**（不是 `sub` —— `sub` 是第三方 SDK 文档里的名字），
 * 另有 `count`（收藏总数）与 `hasMore`（本次是否还有下一页）。
 */
interface IWyAlbumSublistResponse {
    code?: number;
    msg?: string;
    data?: IWyAlbumSublistItem[] | null;
    count?: number;
    hasMore?: boolean;
    paidCount?: number;
}

/**
 * 专辑响应 —— **两个接口的曲目位置和结构都不一样**（实测）：
 *
 * - `/api/v1/album/<id>`（主用）：元信息在 `album`，曲目在**顶层 `songs[]`**，
 *   是**详情结构**（`dt` / `al` / `ar`，长度毫秒）→ 用 `mapSong`；
 *   注意 `album.songs` 在这个接口里是**空数组**，别去那里找。
 * - `/api/album/<id>`（兜底）：曲目在 `album.songs[]`，是**搜索结构**
 *   （`duration` / `album` / `artists`）→ 用 `mapSearchSong`。
 *
 * 为什么主用 v1：老接口对部分专辑会直接回 `code:-462`（「请绑定手机后再试哦~」风控），
 * 而同一张专辑走 v1 正常返回（实测专辑 `21349`《看我72变》）。
 */
interface IWyAlbumResponse {
    code: number;
    album?: (IWyAlbumRaw & { songs?: IWySearchSong[] }) | null;
    songs?: IWyTrack[];
}

/**
 * `/api/artist/albums/<id>`（歌手专辑列表）响应。
 *
 * 实测（周杰伦 `6452`）：`{ code: 200, artist: {...albumSize: 48}, hotAlbums: [...48], more: false }`。
 *
 * 与专辑详情接口的**关键差异**（别指望复用同一套曲目解析）：
 * - `hotAlbums[].songs` 恒为**空数组** —— 列表接口不返回曲目，所以专辑卡片的
 *   「曲目数」只能读 `size`（wy 已经算好了，不用去数 songs）；
 * - `hotAlbums[].briefDesc` / `description` 实测都是**空串** → 列表里没有简介可显示；
 * - 专辑元信息字段名与 `/api/v1/album/<id>` 的 `album` 对象**完全一致**
 *   （`name` / `picUrl` / `publishTime` / `company` / `size` / `artists`），
 *   所以映射可以复用 `buildAlbum()`。
 *
 * 失败形态（实测）：非法 id → `code: 404` + `hotAlbums: null`；
 * 非数字 id → `code: 400` + `{ msg: "参数错误" }`（连 `hotAlbums` 键都没有）。
 */
interface IWyArtistAlbumsResponse {
    code: number;
    hotAlbums?: IWyAlbumRaw[] | null;
    /** 是否还有更多（实测 `true`/`false`；本适配器不用它，口径见 `getArtistAlbums`） */
    more?: boolean | null;
}

/**
 * `/api/search/get?type=10`（**专辑搜索**）响应。
 *
 * 实测（`s=周杰伦`，2026-11）：
 * `{ code: 200, result: { hlWords: ["周杰伦"], albums: [30 条], albumCount: 592 } }`。
 *
 * `albums[]` 的字段与 `/api/v1/album/<id>` 的 `album` 对象**同一套**
 * （`id` / `name` / `picUrl` / `publishTime` / `company` / `size` / `artists`），
 * 所以映射可以复用 `buildAlbum` 的元信息口径（只是不带曲目）。
 *
 * ⚠️ `publishTime` 是**毫秒**时间戳，且按**北京时间零点**存储 → 用 `msToDateString()`。
 * ⚠️ `songs` 恒为 `null`（不是空数组），别去 .length 上崩。
 */
interface IWyAlbumSearchResponse {
    code: number;
    result?: {
        albums?: IWyAlbumRaw[] | null;
        /** 命中总数 */
        albumCount?: number;
        hlWords?: string[];
    } | null;
}

/**
 * `/api/search/get?type=1000`（**歌单搜索**）响应。
 *
 * 实测（`s=周杰伦`，2026-11）：
 * `{ code: 200, result: { playlists: [30 条], hasMore: true, playlistCount: 460 } }`。
 *
 * `playlists[]` 的字段与 `playlist/list`（歌单广场）**同一套**
 * （`id` / `name` / `coverImgUrl` / `creator.nickname` / `trackCount` / `playCount` /
 * `description`），所以直接复用 `mapSheetBrief`。
 *
 * ⚠️ 多出来的 `track` 是**该歌单第一首歌的完整详情**，搜索列表不需要，别去映射它。
 */
interface IWySheetSearchResponse {
    code: number;
    result?: {
        playlists?: IWySquarePlaylist[] | null;
        /** 命中总数 */
        playlistCount?: number;
        hasMore?: boolean;
        hlWords?: string[];
    } | null;
}

/**
 * 评论接口的单条（`/api/v1/resource/comments/R_SO_4_<id>` 的 `comments[]`）。
 *
 * 实测字段（2026-11，《晴天》186016）：
 * `{ commentId, content, time(毫秒), likedCount, user: { nickname, avatarUrl }, ipLocation }`。
 * ⚠️ `ipLocation` 是**对象** `{ ip, location, userId }` 而不是字符串，且匿名/老评论里
 * `location` 常是空串 —— 直接塞给 UI 会得到空白气泡，所以取不到就留 `undefined`。
 */
interface IWyCommentRaw {
    commentId?: number | string;
    content?: string;
    /** **毫秒**时间戳（本适配器内归一成秒，见 `mapComment`） */
    time?: number;
    likedCount?: number;
    ipLocation?: { location?: string } | null;
    user?: { nickname?: string; avatarUrl?: string } | null;
}

/**
 * 评论接口响应。
 *
 * 实测：`code:200, total:1969907, more:true, hotComments:[…], comments:[…]`；
 * 冷门歌（无评论）是 `code:200, total:0, comments:[], more:false` —— **仍然是成功**，
 * 不能当成失败（`ok` 语义见 `IRemoteCommentPage` 的注释）。
 *
 * ⚠️ 深分页有硬顶（`offset > 1000` 后只有空数组），实测表见 `getComments` 的注释。
 */
interface IWyCommentsResponse {
    code?: number;
    total?: number;
    more?: boolean | null;
    comments?: IWyCommentRaw[] | null;
}

/** https 化（wy 的 `al.picUrl` 常是 http，Electron 渲染进程会拦） */
function toHttps(url?: string | null): string | undefined {
    if (!url) {
        return undefined;
    }
    const trimmed = url.trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.startsWith("//")) {
        return `https:${trimmed}`;
    }
    if (trimmed.startsWith("http://")) {
        return `https://${trimmed.slice("http://".length)}`;
    }
    return trimmed;
}

/** 毫秒 → 秒（四舍五入；非法值 0） */
function msToSeconds(ms?: number | null): number {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
        return 0;
    }
    return Math.round(ms / 1000);
}

/**
 * 时间戳 → `YYYY-MM-DD`（专辑发行日期用）。
 *
 * wy 的 `publishTime` 是**毫秒**，但**不是 UTC 零点，而是「北京时间（UTC+8）零点」**
 * —— 实测证据：
 * - 《叶惠美》`1059580800000` = `2003-07-30T16:00:00Z` = `2003-07-31 00:00 +08:00`
 *   （发行日 2003-07-31）；
 * - 《看我72变》`1046966400000` = `2003-03-06T16:00:00Z` = `2003-03-07 00:00 +08:00`
 *   （专辑简介里自己写着「于2003年3月7日发行」）。
 *
 * 所以固定**按 UTC+8 偏移后取 UTC 年月日**：既得到平台的原始发行日，
 * 又不依赖运行机器的本地时区（换时区 / 跑单测都不会抖成前一天）。
 *
 * @param value 毫秒时间戳（`< 1e11` 时按秒处理，防御少见的秒级字段）
 * @returns `YYYY-MM-DD`，非法值 undefined
 */
function msToDateString(value?: number | null): string | undefined {
    const numeric = toFiniteNumber(value);
    if (numeric == null || numeric <= 0) {
        return undefined;
    }
    const timestamp = numeric < 1e11 ? numeric * 1000 : numeric;
    const date = new Date(timestamp + WY_PLATFORM_TZ_OFFSET_MS);
    if (Number.isNaN(date.getTime())) {
        return undefined;
    }
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const day = String(date.getUTCDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

/** 歌手名归一（去空、去重、保序） */
function normalizeArtists(names: Array<string | undefined | null>): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const name of names) {
        const value = typeof name === "string" ? name.trim() : "";
        if (!value || seen.has(value)) {
            continue;
        }
        seen.add(value);
        result.push(value);
    }
    return result;
}

/**
 * 歌单内联 track / song-detail / 私人 FM 歌曲 → `IRemoteSong`。
 *
 * ## 为什么每个字段都要有回落（不是「多写一遍」）
 *
 * wy 存在**两套歌曲结构**，而且它们是按接口分的，不是按新旧分的：
 * - `/api/v3/*`（日推、歌单详情、song/detail）：`ar` / `al` / `dt`；
 * - `/weapi/v1/radio/get`（私人 FM）：`artists` / `album` / `duration`。
 *
 * 2026-11-18 真网络实测：私人 FM 返回的 3 条**没有** `ar` / `al` / `dt`，只有
 * `album.picUrl` + `artists[].name` + `duration`（毫秒）。旧实现直接读 `al?.picUrl`，
 * 于是电台卡封面全空（用户反馈「网易云电台无封面」），歌手也跟着空。
 *
 * 回落顺序固定为「v3 优先、legacy 兜底」，两边都有值时行为与改造前**完全一致**
 * （v3 结构里根本没有 legacy 字段，反之亦然），所以不会让其它分类回归。
 *
 * @param raw 平台歌曲（v3 或 legacy 结构）
 */
function mapSong(raw: IWyTrack): IRemoteSong {
    // 两套结构互斥：v3 给 `al`/`ar`，legacy 给 `album`/`artists`
    const album = raw.al ?? raw.album;
    const artists = normalizeArtists((raw.ar ?? raw.artists ?? []).map((item) => item.name));
    // `dt` 与 `duration` 都是**毫秒**（实测 radio 的 duration=186671 → 3:06）
    const durationMs = raw.dt ?? raw.duration;
    return {
        platform: "wy",
        id: String(raw.id),
        title: typeof raw.name === "string" ? raw.name : "",
        artist: artists.join("/"),
        artists,
        duration: msToSeconds(durationMs),
        album: album && typeof album.name === "string" ? album.name : undefined,
        albumId: album && album.id != null ? String(album.id) : undefined,
        artwork: toHttps(album?.picUrl ?? album?.cover ?? raw.picUrl),
        $raw: raw,
    };
}

/** 搜索结果 → `IRemoteSong`（字段名与歌单不同，且没有封面 URL） */
function mapSearchSong(raw: IWySearchSong): IRemoteSong {
    const artists = normalizeArtists((raw.artists ?? []).map((item) => item.name));
    return {
        platform: "wy",
        id: String(raw.id),
        title: typeof raw.name === "string" ? raw.name : "",
        artist: artists.join("/"),
        artists,
        duration: msToSeconds(raw.duration),
        album: raw.album && typeof raw.album.name === "string" ? raw.album.name : undefined,
        albumId: raw.album && raw.album.id != null ? String(raw.album.id) : undefined,
        // 搜索接口只给数字 picId → 拼不出封面地址，留空由 UI 占位
        artwork: toHttps(raw.album?.picUrl),
        $raw: raw,
    };
}

/**
 * 数值字段归一：非有限值一律 `undefined`（**不给 `NaN`，也不瞎填 0**）。
 *
 * @param value 原始值（可能是字符串 / null / NaN）
 * @returns 有限数字或 undefined
 */
function toFiniteNumber(value: unknown): number | undefined {
    if (value === null || value === undefined || value === "") {
        return undefined;
    }
    const numeric = typeof value === "number" ? value : Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
}

/**
 * wy 图片服务加尺寸参数：先 https 化，**丢掉原有 query**，再拼统一的尺寸参数。
 *
 * 为什么要丢原 query：`playlist/list` 的 `coverImgUrl` 偶尔带 `?imageView=...`，
 * 歌手搜索的 `picUrl` 偶尔带 `?param=130y130`，直接拼 `?param=` 会出现两个 `?`，
 * 图片服务返回 400 / 拿到 130px 小图。
 *
 * @param url 原始图片地址
 * @param param 尺寸参数（如 `param=500y500`）
 */
function imageWithParam(url: string | null | undefined, param: string): string | undefined {
    const httpsUrl = toHttps(url);
    if (!httpsUrl) {
        return undefined;
    }
    const base = httpsUrl.split("?")[0]?.trim();
    return base ? `${base}?${param}` : undefined;
}

/**
 * 歌单广场 / 列表封面（300×300）。
 *
 * @param url 原始封面
 */
function coverWithSize(url?: string | null): string | undefined {
    return imageWithParam(url, WY_SQUARE_COVER_PARAM);
}

/**
 * 业务码校验。
 *
 * 口径：**`code` 缺失视为可用**（极少数字段省略时不必当失败），给了就必须是 200
 * —— wy 的错误是带 `code` 的（`-460` 风控 / `301` 需要登录等），不会静默省略。
 *
 * @param code 原始业务码
 */
function isWyCodeOk(code: unknown): boolean {
    const numeric = toFiniteNumber(code);
    return numeric == null || numeric === 200;
}

/** 歌单广场的一页条数：缺省 50，钳到 `[1, 100]` */
function clampSquareLimit(limit?: number): number {
    const fallback = WY_SQUARE_PAGE_SIZE;
    const numeric = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, WY_SQUARE_MAX_PAGE_SIZE);
}

/** 页码归一：**一律 1-based**，非法值退回 1 */
function normalizePage(page?: number): number {
    const numeric = typeof page === "number" && Number.isFinite(page) ? Math.floor(page) : 1;
    return numeric > 0 ? numeric : 1;
}

/** 歌手搜索条数：缺省 5，钳到 `[1, 30]` */
function clampArtistSearchLimit(limit?: number): number {
    const fallback = WY_ARTIST_SEARCH_DEFAULT_LIMIT;
    const numeric = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, WY_ARTIST_SEARCH_MAX_LIMIT);
}

/** 歌手歌曲条数：缺省 100，钳到 `[1, 100]`（上限理由见 `WY_ARTIST_SONGS_MAX_LIMIT`） */
function clampArtistSongsLimit(limit?: number): number {
    const fallback = WY_ARTIST_SONGS_DEFAULT_LIMIT;
    const numeric = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, WY_ARTIST_SONGS_MAX_LIMIT);
}

/** 歌手专辑条数：缺省 50，钳到 `[1, 100]`（上限理由见 `WY_ARTIST_ALBUMS_MAX_LIMIT`） */
function clampArtistAlbumsLimit(limit?: number): number {
    const fallback = WY_ARTIST_ALBUMS_DEFAULT_LIMIT;
    const numeric = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, WY_ARTIST_ALBUMS_MAX_LIMIT);
}

/** 专辑 / 歌单搜索条数：缺省 30，钳到 `[1, 100]`（上限理由见 `WY_BRIEF_SEARCH_MAX_LIMIT`） */
function clampBriefSearchLimit(limit?: number): number {
    const fallback = WY_BRIEF_SEARCH_DEFAULT_LIMIT;
    const numeric = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, WY_BRIEF_SEARCH_MAX_LIMIT);
}

/** 「能落库也能展示」的歌曲：没有 id 或没有歌名的一律剔除 */
function isUsableSong(song: IRemoteSong): boolean {
    return Boolean(song.id && song.title);
}

/**
 * 错误 → 可读描述。
 *
 * 为什么要拼 `detail`：`assertVerdictOk` 抛的 `IWjError` 把「verdict / status / 前 200 字原文」
 * 全放在 `detail` 里，只打 `message` 会丢掉唯一能区分「限流」与「接口挂」的信息。
 *
 * @param error 任意抛出物
 */
function describeError(error: unknown): string {
    if (!(error instanceof Error)) {
        return String(error);
    }
    const detail = (error as { detail?: unknown }).detail;
    const base = `${error.name}: ${error.message}`;
    return typeof detail === "string" && detail ? `${base} | ${detail}` : base;
}

/**
 * 文本字段 → 纯文本（解 HTML 实体 + 去首尾空白）。
 *
 * wy 的昵称 / 归属地偶尔带实体（`R&amp;B` 这类），不解会原样显示成 `R&amp;B`。
 *
 * @param value 原始值（可能是 undefined / null / 非字符串）
 * @returns 解码后的文本；空内容返回空串
 */
function decodeWyText(value: unknown): string {
    const text = typeof value === "string" ? value : "";
    if (!text) {
        return "";
    }
    return (text.includes("&") ? he.decode(text) : text).trim();
}

/**
 * 评论正文清洗：**去标签 / 去实体 / 去表情占位符**，并压掉多余空白。
 *
 * 处理顺序（顺序错了会留下残渣）：
 * 1. `<br>` → 换行（先换，否则下一步会把换行信息一起吃掉）；
 * 2. 解 HTML 实体（`&nbsp;` / `&#38;` …）；
 * 3. 去「像标签」的片段（见 `COMMENT_TAG_PATTERN` 为何不一刀切）；
 * 4. 去表情占位符（`[呲牙]` / `[em:12]`，见 `COMMENT_EMOTICON_PATTERN`）；
 * 5. `\u00a0`（`&nbsp;` 解码产物）→ 空格，再压连续空白。
 *
 * @param value 原始正文
 * @returns 干净正文；全被洗掉（纯表情）时返回空串，由 `mapComment` 丢掉
 */
function cleanCommentText(value: unknown): string {
    const text = typeof value === "string" ? value : "";
    if (!text) {
        return "";
    }
    // `<br>` 先换成真换行，否则「剥标签」那步会把段落间隔一起吃掉
    const withBreaks = text.replace(/<br\s*\/?>/gi, "\n");
    const entityDecoded = withBreaks.includes("&") ? he.decode(withBreaks) : withBreaks;
    return entityDecoded
        .replace(COMMENT_TAG_PATTERN, "")
        .replace(COMMENT_EMOTICON_PATTERN, "")
        .replace(/\u00a0/g, " ")
        .replace(/[ \t\f\v]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** 评论条数：缺省 20，钳到 `[1, 100]`（上限理由见 `WY_COMMENT_MAX_PAGE_SIZE`） */
function clampCommentLimit(limit?: number): number {
    const fallback = WY_COMMENT_PAGE_SIZE;
    const numeric = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, WY_COMMENT_MAX_PAGE_SIZE);
}

/**
 * 一条 wy 评论 → `IRemoteComment`。
 *
 * 口径说明：
 * - `time` 是**毫秒** → `createAt` 归一成**秒**（契约要求，UI 自己乘 1000）；
 * - `ipLocation` 是对象，取 `.location`，空串不给（否则 UI 会渲染一个空的「IP属地」）；
 * - 正文清洗后为空（纯表情评论）→ 返回 `null`，由调用方丢掉（空气泡没有意义）。
 *
 * @param raw 平台评论对象
 * @returns 统一评论；不可展示返回 `null`
 */
function mapComment(raw: IWyCommentRaw): IRemoteComment | null {
    const text = cleanCommentText(raw?.content);
    if (!text) {
        return null;
    }
    const created = toFiniteNumber(raw?.time);
    const location = decodeWyText(raw?.ipLocation?.location);
    return {
        id: raw?.commentId != null ? String(raw.commentId) : undefined,
        nickName: decodeWyText(raw?.user?.nickname) || "网易云用户",
        avatar: toHttps(raw?.user?.avatarUrl),
        comment: text,
        like: toFiniteNumber(raw?.likedCount),
        createAt: created != null && created > 0 ? Math.floor(created / 1000) : undefined,
        location: location || undefined,
    };
}

/** `playlist/list` / `search/get?type=1000` 的一条 → `IRemoteSheetBrief` */
function mapSheetBrief(raw: IWySquarePlaylist): IRemoteSheetBrief {
    return {
        platform: "wy",
        id: raw?.id != null ? String(raw.id) : "",
        title: typeof raw?.name === "string" ? raw.name : "",
        // 精选推荐（`/api/personalized/playlist`）只给 `picUrl`，歌单列表给 `coverImgUrl`
        artwork: coverWithSize(raw?.coverImgUrl ?? raw?.picUrl),
        creator:
            typeof raw?.creator?.nickname === "string" && raw.creator.nickname.trim()
                ? raw.creator.nickname.trim()
                : undefined,
        description:
            typeof raw?.description === "string" && raw.description.trim()
                ? raw.description.trim()
                : undefined,
        songCount: toFiniteNumber(raw?.trackCount),
        playCount: toFiniteNumber(raw?.playCount),
    };
}

// ========== 账号推荐 5 分类（weapi）辅助 ==========

/**
 * 账号歌单（user/playlist 的一条）→ `IRemoteSheetBrief`。
 * 字段与 `IWySquarePlaylist` 基本兼容，复用 coverWithSize / toFiniteNumber 口径。
 */
function mapUserPlaylist(raw: IWyUserPlaylist): IRemoteSheetBrief {
    return {
        platform: "wy",
        id: raw?.id != null ? String(raw.id) : "",
        title: typeof raw?.name === "string" ? raw.name : "",
        artwork: coverWithSize(raw?.coverImgUrl),
        creator:
            typeof raw?.creator?.nickname === "string" && raw.creator.nickname.trim()
                ? raw.creator.nickname.trim()
                : undefined,
        description: typeof raw?.description === "string" ? raw.description.trim() : undefined,
        songCount: toFiniteNumber(raw?.trackCount),
        playCount: toFiniteNumber(raw?.playCount),
    };
}

/** weapi 请求地址前缀 */
const WY_WEAPI = `${WY_API}/weapi`;

/**
 * 私人 FM 的 `mode` / `submode` 参数构造（纯函数，单测直接打）。
 *
 * - `DEFAULT` / 空 → **不传**（默认流，与改造前的 `{}` 逐字一致）；
 * - `SCENE_RCMD` 必须带 `submode`，否则上游会拒 → 退化成不传（默认流）；
 * - 其它模式原样透传（`FAMILIAR` / `EXPLORE` / `PUZZLE_MODE_RCMD` …）。
 *
 * @param mode 模式
 * @param scene `SCENE_RCMD` 的场景 id
 * @returns weapi 明文参数
 */
export function buildWyFmModePayload(
    mode: unknown,
    scene: unknown,
): Record<string, unknown> {
    const trimmedMode = typeof mode === "string" ? mode.trim() : "";
    if (!trimmedMode || trimmedMode === "DEFAULT") {
        return {};
    }
    if (trimmedMode === "SCENE_RCMD") {
        const trimmedScene = typeof scene === "string" ? scene.trim() : "";
        return trimmedScene ? { mode: trimmedMode, submode: trimmedScene } : {};
    }
    return { mode: trimmedMode };
}

/** user/playlist 里的一张账号歌单（比 IWySquarePlaylist 多几个判别字段） */
interface IWyUserPlaylist {
    id?: number | string;
    name?: string;
    coverImgUrl?: string;
    description?: string;
    trackCount?: number;
    playCount?: number;
    creator?: { nickname?: string; userId?: number } | null;
    /** 5 = 「我喜欢的音乐」系统歌单；20 = 年度歌单等 */
    specialType?: number;
    /** true = 用户收藏的（非自己创建） */
    subscribed?: boolean;
    userId?: number;
}

/**
 * 发一个 weapi POST，返回解析后的 JSON body。
 *
 * 走传入的 `request`（默认即 `platformRequest` 的薄包装），从而继承 cookieProvider 注入的
 * 登录态与重试/去重，也便于单测注入假 request；weapi 的 body 是
 * `params=...&encSecKey=...` form-urlencoded 字符串。
 *
 * @param request 适配器请求函数（`createWyAdapter` 的 `deps.request ?? defaultRequest`）
 * @param path weapi 路径（如 `/user/playlist`）
 * @param payload 明文参数（会被 weapi 加密）
 * @param options 请求选项（`skipDedupe` 写请求必须打开；`encrypt` 仅供单测观测明文参数）
 * @returns 响应 body；网络失败返回 null（调用方按空处理）
 */
async function weapiRequest<T>(
    request: AdapterRequest,
    path: string,
    payload: Record<string, unknown>,
    options: {
        skipDedupe?: boolean;
        encrypt?: (payload: Record<string, unknown>) => { params: string; encSecKey: string };
    } = {},
): Promise<T | null> {
    const { params, encSecKey } = (options.encrypt ?? weapi)(payload);
    const body = new URLSearchParams({ params, encSecKey }).toString();
    try {
        const response = await request({
            platform: "wy",
            url: `${WY_WEAPI}${path}`,
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Referer: "https://music.163.com/",
                Origin: "https://music.163.com",
            },
            body,
            withAuth: true,
            autoDowngrade: false,
            dedupeKey: `wy:weapi:${path}:${JSON.stringify(payload)}`,
            /**
             * 写请求必须关掉合并。
             *
             * `platformRequest` 的 dedupe 会**在窗口期内直接返回上一次的响应**，
             * 对读接口是省一次请求，对写接口等于「用户点了两次、实际只写了一次」：
             * 先取消收藏、几秒内再收藏回来，第二次会拿到第一次的缓存响应
             * （表面 `code:200`，平台侧其实没加回去），本地与平台从此不一致。
             */
            skipDedupe: options.skipDedupe === true,
        });
        return (response.data as T) ?? null;
    } catch {
        return null;
    }
}

/**
 * 从 cookie 串里取一个键（`MUSIC_U=xxx; __csrf=yyy`）。
 *
 * ⚠️ `__csrf` 是**写操作**的必需品：`/weapi/song/like` 的 `csrf_token` 参数必须与
 * cookie 里的 `__csrf` **逐字节相同**，平台会校验两者是否一致。所以取不到就不能发请求
 * （发了也一定被拒，还白挨一次风控计数）。
 *
 * 只做「按 `;` 切 + 首个 `=` 切分」，**不 URL 解码**：网易云的 `MUSIC_U` 里可能出现
 * `%2B` 这类转义，解了反而与平台侧记录的原文不一致。
 *
 * @param cookie cookie 串（可能为 null）
 * @param key 键名
 * @returns 值；没有时返回空串
 */
function cookieValue(cookie: string | null, key: string): string {
    if (!cookie) {
        return "";
    }
    for (const part of cookie.split(";")) {
        const index = part.indexOf("=");
        if (index < 0) {
            continue;
        }
        if (part.slice(0, index).trim() === key) {
            return part.slice(index + 1).trim();
        }
    }
    return "";
}

/** 取当前账号 uid：`/weapi/w/nuser/account/get`，失败返回 null（未登录） */
async function resolveAccountUid(request: AdapterRequest): Promise<string | null> {
    const body = await weapiRequest<{
        code?: number;
        account?: { id?: number | string };
        profile?: { userId?: number | string };
    }>(request, "/w/nuser/account/get", {});
    const id = body?.account?.id ?? body?.profile?.userId;
    if (body?.code === 200 && id != null) {
        return String(id);
    }
    return null;
}

/**
 * 歌手（搜索 / 详情共用）→ `IRemoteArtistBrief`。
 *
 * 字段口径（实测）：
 * - `picUrl` → `avatar`（换 500×500 大图，搜结果里的 `?param=130y130` 会被丢掉）；
 * - `alias` / `alia` → `alias`（两个字段内容重复，合并去重）；
 * - `musicSize` → `songCount`，`albumSize` → `albumCount`。
 *
 * @param raw 平台歌手对象
 */
function mapArtistBrief(raw?: IWyArtistRaw | null): IRemoteArtistBrief {
    const aliases = normalizeArtists([...(raw?.alias ?? []), ...(raw?.alia ?? [])]);
    return {
        platform: "wy",
        id: raw?.id != null ? String(raw.id) : "",
        name: typeof raw?.name === "string" ? raw.name : "",
        avatar: imageWithParam(raw?.picUrl, WY_ARTIST_AVATAR_PARAM),
        alias: aliases.length ? aliases : undefined,
        songCount: toFiniteNumber(raw?.musicSize),
        albumCount: toFiniteNumber(raw?.albumSize),
    };
}

/**
 * 歌手名归一（**只**处理空白 / 全半角括号 / 大小写三件事）。
 *
 * 故意不做去重音、不去括号内容：归一的目的只是「比对是不是同一个人」，
 * 清得太狠会把两个不同歌手归一成同一个（`周杰伦（Jay）` → `周杰伦`），反而造成错配。
 *
 * @param name 原始名字
 */
function normalizeArtistKey(name?: string | null): string {
    if (typeof name !== "string") {
        return "";
    }
    return name
        .replace(/[\s\u3000]+/g, "")
        .replace(/[（]/g, "(")
        .replace(/[）]/g, ")")
        .replace(/[【]/g, "[")
        .replace(/[】]/g, "]")
        .toLowerCase();
}

/** 相关性档次：名字完全相等（最高） */
const ARTIST_SCORE_NAME_EXACT = 4;
/** 相关性档次：名字互相包含（`G.E.M.邓紫棋` ⊃ `邓紫棋`） */
const ARTIST_SCORE_NAME_PARTIAL = 3;
/** 相关性档次：别名完全相等（`Jay Chou` 命中 `周杰伦`） */
const ARTIST_SCORE_ALIAS_EXACT = 2;
/** 相关性档次：别名互相包含 */
const ARTIST_SCORE_ALIAS_PARTIAL = 1;

/**
 * 关键词与候选歌手的相关性打分（0 = 无关，直接丢弃）。
 *
 * **方向是单向的：只接受「候选名/别名包含关键词」，不接受「候选名是关键词的子串」。**
 * 反例（tx 侧同源问题，wy 同理）：关键词 `周杰伦 / 杨瑞代` 里，候选 `周杰伦` 是它的子串，
 * 一旦允许反向包含就会静默只进周杰伦一个人。拼接串本身由 `ARTIST_JOINT_PATTERN` 挡掉，
 * 而括号补充串（`周杰伦（Jay Chou）`）走「剥离括号后重搜」，不需要反向包含这条捷径。
 *
 * 为什么要把「无关」判 0：wy 的 `type=100` 搜歌手**不保证条条相关**，
 * 实测搜 `宇多田ヒカル` 的第 2~5 条是椎名林檎 / Charlie Puth / 米津玄師 / Sam Smith，
 * 搜 `李荣浩` 的第 2~3 条是周杰伦 / 毛不易。这些如果不丢，上层「取第一条」的兜底
 * 就有机会落到完全不相干的人身上。
 *
 * @param keyword 搜索关键词
 * @param candidate 候选歌手
 */
function scoreArtistMatch(keyword: string, candidate: IRemoteArtistBrief): number {
    const want = normalizeArtistKey(keyword);
    const name = normalizeArtistKey(candidate.name);
    if (!want || !name) {
        return 0;
    }
    if (name === want) {
        return ARTIST_SCORE_NAME_EXACT;
    }
    if (name.includes(want)) {
        return ARTIST_SCORE_NAME_PARTIAL;
    }
    const aliases = (candidate.alias ?? []).map(normalizeArtistKey).filter(Boolean);
    if (aliases.includes(want)) {
        return ARTIST_SCORE_ALIAS_EXACT;
    }
    if (aliases.some((alias) => alias.includes(want))) {
        return ARTIST_SCORE_ALIAS_PARTIAL;
    }
    return 0;
}

/**
 * 结果收紧：**只做保守剔除，绝不用数量重排**。
 *
 * ## 为什么不用 `songCount` 排序（重要，别改回去）
 *
 * 曾经按「歌曲数降序」排过一版，被硬反例推翻：
 * - tx 侧实测 `玛莎`（五月天成员）：平台首条是真歌手（5 首），后面的同名幽灵号报 **27 首**；
 * - tx 侧还见过死号能报到 833 首。
 * 也就是说**歌曲数可以被幽灵号刷**，用它排序等于主动把用户送进空壳页。
 * 所以档位相同时**一律保留平台原序**（平台自己按相关性排过，比我们的猜测可靠）。
 *
 * ## 仍然保留的两件事
 *
 * 1. **丢无关**（评分 0）：见 `scoreArtistMatch` 的注释；
 * 2. **同名山寨号压制**：完全同名但 `< 20` 首，且列表里存在 `≥ 50` 首的相关候选 → 剔除。
 *    这与「按数量排序」性质不同 —— 它是「同一批候选里某几条数量低到不成比例」的**剔除**，
 *    不是「用数量猜谁更像真人」。实测依据：搜 `邓紫棋` 平台给的是
 *    `G.E.M.邓紫棋`(420 首) + 4 个同名号(7/3/3/10 首)，上层「精确同名优先」会挑到 7 首的假号。
 *    反例已验证不误伤：`五月天`（802 首 vs 阿信 60 首）、`Beyond`（2603 首与同名 238 首）都不触发。
 *
 * @param keyword 搜索关键词
 * @param candidates 平台原始候选
 */
function rankArtists(keyword: string, candidates: IRemoteArtistBrief[]): IRemoteArtistBrief[] {
    const scored = candidates
        .map((artist, index) => ({ artist, index, score: scoreArtistMatch(keyword, artist) }))
        .filter((item) => item.score > 0);
    if (!scored.length) {
        return [];
    }

    // 「相关但不完全同名」候选里最丰富的那个，用来判定同名号是否只是山寨
    const richerSongs = scored
        .filter((item) => item.score !== ARTIST_SCORE_NAME_EXACT)
        .reduce((max, item) => Math.max(max, item.artist.songCount ?? 0), 0);

    const isShadowAccount = (item: { artist: IRemoteArtistBrief; score: number }): boolean =>
        item.score === ARTIST_SCORE_NAME_EXACT &&
        (item.artist.songCount ?? 0) < WY_ARTIST_SHADOW_MAX_SONGS &&
        richerSongs >= WY_ARTIST_SHADOW_RICHER_SONGS;

    return scored
        .filter((item) => !isShadowAccount(item))
        // 只按相关性档位分层；**同档内保持平台原序**（`index` 是稳定排序的兜底）
        .sort((left, right) => right.score - left.score || left.index - right.index)
        .map((item) => item.artist);
}

/**
 * 专辑元信息 + 曲目 → `IRemoteAlbum`（两个专辑接口共用这套映射）。
 *
 * 调用方只负责把「曲目」按各自的结构映射好传进来（v1 = `mapSong`，
 * 老接口 = `mapSearchSong`），元信息字段的口径完全一致。
 *
 * @param fallbackId 入参 id（平台没回 id 时用它兜底）
 * @param album 平台专辑对象
 * @param songs 已映射好的曲目
 */
function buildAlbum(
    fallbackId: string,
    album: IWyAlbumRaw | null | undefined,
    songs: IRemoteSong[],
): IRemoteAlbum {
    const artists = normalizeArtists([
        album?.artist?.name,
        ...(album?.artists ?? []).map((item) => item.name),
    ]);
    const usableSongs = songs.filter(isUsableSong);
    return {
        platform: "wy",
        id: album?.id != null ? String(album.id) : fallbackId,
        title: typeof album?.name === "string" ? album.name : "",
        artwork: imageWithParam(album?.picUrl, WY_ALBUM_COVER_PARAM),
        artist: artists.length ? artists.join("/") : undefined,
        publishDate: msToDateString(album?.publishTime),
        description:
            typeof album?.description === "string" && album.description.trim()
                ? album.description.trim()
                : undefined,
        company:
            typeof album?.company === "string" && album.company.trim()
                ? album.company.trim()
                : undefined,
        songs: usableSongs,
        total: toFiniteNumber(album?.size) ?? (usableSongs.length || undefined),
    };
}

/**
 * 专辑元信息 → `IRemoteAlbumBrief`（**搜索结果 / 列表**口径，不带曲目）。
 *
 * 与 `buildAlbum()` 的区别只有两处，其余字段口径**刻意保持一致**
 * （`artists` 归一 + `imageWithParam` 封面 + `msToDateString` 发行日），
 * 这样「搜索列表里看到的」和「点进详情看到的」是同一张专辑的同一套元信息。
 *
 * 1. 没有 `songs`（搜索接口不返回曲目）→ 曲目数读平台已算好的 `size`；
 * 2. `total` → `songCount`（字段名跟 `IRemoteAlbumBrief` 契约走）。
 *
 * @param raw 平台专辑对象（`search/get?type=10` 的 `result.albums[]`）
 * @returns 专辑摘要；缺 id / 缺专辑名时由调用方过滤（这里不返回 null，保持纯函数好用）
 */
function mapAlbumBrief(raw: IWyAlbumRaw): IRemoteAlbumBrief {
    const artists = normalizeArtists([
        raw?.artist?.name,
        ...(raw?.artists ?? []).map((item) => item.name),
    ]);
    return {
        platform: "wy",
        id: raw?.id != null ? String(raw.id) : "",
        title: typeof raw?.name === "string" ? raw.name.trim() : "",
        artwork: imageWithParam(raw?.picUrl, WY_ALBUM_COVER_PARAM),
        artist: artists.length ? artists.join("/") : undefined,
        publishDate: msToDateString(raw?.publishTime),
        company:
            typeof raw?.company === "string" && raw.company.trim()
                ? raw.company.trim()
                : undefined,
        songCount: toFiniteNumber(raw?.size),
    };
}

/**
 * `/api/album/sublist` 的一张专辑 → `IRemoteAlbumBrief`。
 *
 * 与 `mapAlbumBrief()` 的差异只有两处，其余口径刻意保持一致（`imageWithParam` 换大图、
 * 多人用 `/` 拼、曲目数读 `size`）：
 * 1. 收藏列表**没有** `publishTime` / `company` → 这两项留 `undefined`（不猜）；
 * 2. 曲目数在 `size`，缺失时留 `undefined`（不填 0，0 首是「空专辑」的意思）。
 *
 * @param raw `/api/album/sublist` 的 `data[]` 一条
 * @returns 专辑摘要；缺 id / 缺名时由调用方过滤
 */
function mapSublistAlbumBrief(raw: IWyAlbumSublistItem): IRemoteAlbumBrief {
    const artists = normalizeArtists((raw?.artists ?? []).map((item) => item?.name));
    return {
        platform: "wy",
        id: raw?.id != null ? String(raw.id) : "",
        title: typeof raw?.name === "string" ? raw.name.trim() : "",
        artwork: imageWithParam(raw?.picUrl, WY_ALBUM_COVER_PARAM),
        artist: artists.length ? artists.join("/") : undefined,
        songCount: toFiniteNumber(raw?.size),
    };
}

/** 默认请求实现（`platformRequest` 的薄包装，便于单测替换） */
const defaultRequest: AdapterRequest = async (options) => {
    const response = await platformRequest<unknown>({
        platform: options.platform,
        url: options.url,
        method: options.method,
        // ⚠️ `headers` 曾经在这里被漏掉：`IAdapterRequestOptions` 一直声明了它，
        // 但这条默认实现没往下传，于是「适配器想覆盖某个头」这个能力对 wy 是静默失效的。
        headers: options.headers,
        params: options.params,
        body: options.body,
        parse: options.parse,
        timeoutMs: options.timeoutMs,
        dedupeKey: options.dedupeKey,
        // 登录态相关：账号日推必须「带 cookie 且失败不匿名重试」，见 types.ts 的说明
        withAuth: options.withAuth,
        autoDowngrade: options.autoDowngrade,
        skipDedupe: options.skipDedupe,
        /**
         * F1：wy **搜索**端点全局限流（跨平台匹配 / 歌词搜索 / 搜索页共用）。
         *
         * 只对 `/api/search/get`（含 `/web`）生效：歌单详情、歌曲详情等无关请求
         * 不受影响；单测注入 `request` 替身时不会走到这里。
         */
        rateLimitKey: /\/api\/search\/get(\/web)?(?:\?|$)/.test(options.url) ? "wy:search" : undefined,
    });
    return {
        data: response.data,
        status: response.status,
        url: response.url,
        rawText: response.rawText,
        verdict: response.verdict,
        elapsedMs: response.elapsedMs,
        authed: response.authed,
    } as IAdapterResponse<unknown>;
};

/**
 * 创建网易云适配器。
 *
 * @param deps 依赖注入（单测传假 request）
 */
export function createWyAdapter(deps: IAdapterDeps = {}): IPlatformAdapter {
    const request = deps.request ?? defaultRequest;
    const batchSize = deps.songDetailBatchSize ?? DEFAULT_BATCH;

    /**
     * 适配器内部告警。
     *
     * ⚠️ 为什么需要这个兜底：生产实例是 `createWyAdapter()` **无参调用**（`wyAdapter`），
     * 所以 `deps.logger` **恒为 undefined** —— 早期直接写 `warn(...)` 等于
     * 所有失败都是**静默**的：上层只看到空数组，日志里一个字都没有，
     * 排查时无法区分「网络挂了」和「被筛子筛空了」。这里回落到 `console.warn`（dev 终端可见）。
     *
     * @param message 日志内容
     * @param extra 结构化附加信息（平台码 / id / 错误等）
     */
    const warn = (message: string, extra?: Record<string, unknown>): void => {
        if (deps.logger) {
            deps.logger.warn(message, extra);
            return;
        }
        // 兜底日志只允许出现在这里：主进程没有 UI，打包后唯一的可见面就是 stdout/日志文件
        // eslint-disable-next-line no-console
        console.warn(`[wy] ${message}`, extra ?? "");
    };

    /** 同上，非告警级别的过程信息 */
    const info = (message: string, extra?: Record<string, unknown>): void => {
        if (deps.logger) {
            deps.logger.info(message, extra);
            return;
        }
        // eslint-disable-next-line no-console
        console.info(`[wy] ${message}`, extra ?? "");
    };

    /**
     * 批量拉歌曲详情（第二跳）。
     *
     * 分批策略：`batchSize`（默认 200）→ 整批空返回时降为 50 再试一次 → 仍无数据就跳过该批。
     * 降批的理由：极端情况下 URL 过长会被网关 reject，降批能救回来。
     */
    async function fetchSongDetails(ids: number[]): Promise<Map<number, IWyTrack>> {
        const result = new Map<number, IWyTrack>();
        if (!ids.length) {
            return result;
        }
        const chunks: number[][] = [];
        for (let index = 0; index < ids.length; index += batchSize) {
            chunks.push(ids.slice(index, index + batchSize));
        }

        for (const chunk of chunks) {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/v1/song/detail`,
                params: { ids: `[${chunk.join(",")}]` },
                dedupeKey: `wy:song-detail:${chunk.length}:${chunk[0]}`,
            });
            assertVerdictOk(response, "wy", "song/detail");
            const data = response.data as IWySongDetailResponse;
            const songs = Array.isArray(data?.songs) ? data.songs : [];

            if (!songs.length && chunk.length > 50) {
                // 整批空返回：降批再试一次（只降一级，不递归）
                for (let index = 0; index < chunk.length; index += 50) {
                    const small = chunk.slice(index, index + 50);
                    const retryResponse = await request({
                        platform: "wy",
                        url: `${WY_API}/api/v1/song/detail`,
                        params: { ids: `[${small.join(",")}]` },
                        dedupeKey: `wy:song-detail:50:${small[0]}`,
                    });
                    assertVerdictOk(retryResponse, "wy", "song/detail(retry)");
                    const retryData = retryResponse.data as IWySongDetailResponse;
                    for (const song of retryData?.songs ?? []) {
                        if (song && typeof song.id === "number") {
                            result.set(song.id, song);
                        }
                    }
                }
                continue;
            }

            for (const song of songs) {
                if (song && typeof song.id === "number") {
                    result.set(song.id, song);
                }
            }
        }
        return result;
    }

    /**
     * 解析歌单（二段式）。
     *
     * @param sheetId 歌单 id
     */
    async function getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
        const id = String(sheetId ?? "").trim();
        if (!/^\d+$/.test(id)) {
            throw makeWjError("WJ-2001", `网易云歌单 id 非法：${sheetId}`, String(sheetId));
        }

        const response = await request({
            platform: "wy",
            url: `${WY_API}/api/v6/playlist/detail`,
            params: { id, n: 1000, s: 8 },
            dedupeKey: `wy:playlist:${id}`,
        });
        assertVerdictOk(response, "wy", "playlist/detail");

        const data = response.data as IWyPlaylistDetailResponse;
        const playlist = data?.playlist;
        if (!playlist) {
            throw makeWjError(
                "WJ-2002",
                "网易云歌单解析失败（歌单可能不存在或已删除）",
                `code=${data?.code} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const inlineTracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
        const trackIds = (playlist.trackIds ?? [])
            .map((item) => Number(item?.id))
            .filter((value) => Number.isFinite(value));

        const songMap = new Map<number, IWyTrack>();
        for (const track of inlineTracks) {
            if (track && Number.isFinite(Number(track.id))) {
                songMap.set(Number(track.id), track);
            }
        }

        // 第二跳：补内联缺失的（450 首歌单这里会有 444 首）
        const missingIds = trackIds.filter((songId) => !songMap.has(songId));
        if (missingIds.length) {
            info("wy 歌单需要补拉歌曲详情", {
                sheetId: id,
                inline: inlineTracks.length,
                missing: missingIds.length,
            });
            const fetched = await fetchSongDetails(missingIds);
            fetched.forEach((song, songId) => songMap.set(songId, song));
        }

        const order = trackIds.length
            ? trackIds
            : inlineTracks
                .map((track) => Number(track.id))
                .filter((value) => Number.isFinite(value));
        const songs: IRemoteSong[] = [];
        for (const songId of order) {
            const raw = songMap.get(songId);
            if (raw) {
                songs.push(mapSong(raw));
            }
        }

        if (!songs.length) {
            throw makeWjError(
                "WJ-2003",
                "该歌单没有可解析的歌曲（可能需要登录网易云）",
                `sheetId=${id}`,
            );
        }

        return {
            platform: "wy",
            id: String(playlist.id ?? id),
            title: typeof playlist.name === "string" ? playlist.name : "",
            artwork: toHttps(playlist.coverImgUrl),
            creator: playlist.creator?.nickname ? String(playlist.creator.nickname) : undefined,
            description: typeof playlist.description === "string" ? playlist.description : undefined,
            declaredTotal:
                typeof playlist.trackCount === "number" ? playlist.trackCount : songs.length,
            songCount: songs.length,
            degraded: false,
            songs,
        };
    }

    /**
     * 单曲详情（单曲链接降级导入用）。
     *
     * @param songId 数字 id
     */
    async function getSongDetail(songId: string): Promise<IRemoteSong> {
        const numericId = Number(songId);
        if (!Number.isFinite(numericId)) {
            throw makeWjError("WJ-2001", `网易云歌曲 id 非法：${songId}`, String(songId));
        }
        const response = await request({
            platform: "wy",
            url: `${WY_API}/api/v1/song/detail`,
            params: { ids: `[${numericId}]` },
            dedupeKey: `wy:song-detail:1:${numericId}`,
        });
        assertVerdictOk(response, "wy", "song/detail(single)");
        const data = response.data as IWySongDetailResponse;
        const song = (data?.songs ?? [])[0];
        if (!song) {
            throw makeWjError("WJ-2002", "没有解析到这首歌（可能已下架）", `songId=${songId}`);
        }
        return mapSong(song);
    }

    /**
     * 搜索。
     *
     * @param keyword 关键词
     * @param page 页码（1 起）
     */
    async function search(keyword: string, page = 1): Promise<IPlatformSearchResult> {
        const trimmed = String(keyword ?? "").trim();
        const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
        const pageSize = WY_SEARCH_PAGE_SIZE;

        if (!trimmed) {
            return {
                platform: "wy",
                keyword: "",
                page: safePage,
                pageSize,
                total: 0,
                isEnd: true,
                songs: [],
            };
        }

        const response = await request({
            platform: "wy",
            url: `${WY_API}/api/search/get`,
            params: {
                s: trimmed,
                type: 1,
                limit: pageSize,
                offset: (safePage - 1) * pageSize,
            },
            dedupeKey: `wy:search:${trimmed}:${safePage}`,
        });
        assertVerdictOk(response, "wy", "search");

        const data = response.data as IWySearchResponse;
        const rawSongs = Array.isArray(data?.result?.songs) ? data.result?.songs ?? [] : [];
        /** 平台声明的命中总数；**缺失时不要拿「本页条数」顶替**（否则第 1 页就会被判成最后一页） */
        const declaredTotal =
            typeof data?.result?.songCount === "number" ? data.result.songCount : undefined;
        const songs = rawSongs.map(mapSearchSong);

        return {
            platform: "wy",
            keyword: trimmed,
            page: safePage,
            pageSize,
            total: declaredTotal ?? songs.length,
            /**
             * 到底判定：**空页 / 已达平台声明总数**，条数比只在「总数缺失」时作兜底。
             *
             * ⚠️ 顺序不能反。`songs.length < pageSize` 放在第一个条件会误判：
             * 平台会剔掉无版权/失效条目（同一 family 的 tx 歌单实测 `npg=30 → 29 条`），
             * 只要第 1 页回来 29 条就会判 `isEnd: true`，用户在歌曲 tab 只能看到第一页，
             * 而 `songCount` 明明还有几百 —— 这是「UI 只能看一页」级别的故障。
             */
            isEnd:
                songs.length === 0 ||
                (declaredTotal != null
                    ? safePage * pageSize >= declaredTotal
                    : songs.length < pageSize),
            songs,
        };
    }

    /**
     * 按关键词搜**专辑**（`/api/search/get?type=10`，**免登录**）。
     *
     * 与 `search()` 共用同一个端点，只把 `type` 从 `1`（歌曲）换成 `10`（专辑），
     * 分页同样是 `offset = (page-1)*limit` + `limit`。
     *
     * 返回值是**摘要**（`IRemoteAlbumBrief`，不带曲目）：搜索接口本来就不返回曲目，
     * 点进专辑页再走 `getAlbumDetail()` 拉全量。
     *
     * 失败 / 关键词为空 / 平台回异常码 → `{ items: [], isEnd: true }`，**不抛错**
     * （搜索页四个分页是并排渲染的，一格失败不该拖垮整页）。
     *
     * @param keyword 关键词
     * @param page 页码（1-based）
     * @param limit 每页条数（缺省 30，钳到 `[1, 100]`）
     */
    async function searchAlbums(
        keyword: string,
        page = 1,
        limit?: number,
    ): Promise<ISearchPage<IRemoteAlbumBrief>> {
        const trimmed = String(keyword ?? "").trim();
        const safePage = normalizePage(page);
        const safeLimit = clampBriefSearchLimit(limit);
        const EMPTY: ISearchPage<IRemoteAlbumBrief> = { items: [], isEnd: true };
        if (!trimmed) {
            return EMPTY;
        }

        try {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/search/get`,
                params: {
                    s: trimmed,
                    type: WY_SEARCH_TYPE_ALBUM,
                    limit: safeLimit,
                    offset: (safePage - 1) * safeLimit,
                },
                dedupeKey: `wy:album-search:${trimmed}:${safePage}:${safeLimit}`,
            });
            assertVerdictOk(response, "wy", "search/get(album)");

            const data = response.data as IWyAlbumSearchResponse;
            if (!isWyCodeOk(data?.code)) {
                // 实测平台会回 `code:405`（操作频繁）/ `-460`（风控）
                warn("wy 专辑搜索返回异常码，返回空结果", {
                    keyword: trimmed,
                    page: safePage,
                    code: data?.code,
                });
                return EMPTY;
            }

            const rawList = Array.isArray(data?.result?.albums) ? data.result?.albums ?? [] : [];
            // 没有 id / 没有专辑名的条目直接剔除：空壳卡片比少一张更糟
            const items = rawList
                .map(mapAlbumBrief)
                .filter((album) => album.id.length > 0 && album.title.length > 0)
                /**
                 * ⚠️ **必须 slice**：实测「周杰伦」专辑搜索在 `offset >= 300` 时
                 * 平台会**忽略 `limit` 一次性返回全量 592 条**（offset=350/560 都是 592）。
                 * 不裁会让 UI 一次拿到 592 张专辑，无限滚动直接卡死。
                 */
                .slice(0, safeLimit);
            const total = toFiniteNumber(data?.result?.albumCount);

            return {
                items,
                total,
                // 空页 / 已达总数 → 到底；总数未知时退回「本页是否取满」
                isEnd:
                    items.length === 0 ||
                    (total != null
                        ? safePage * safeLimit >= total
                        : items.length < safeLimit),
            };
        } catch (error) {
            warn("wy 专辑搜索失败，返回空结果", {
                keyword: trimmed,
                page: safePage,
                error: describeError(error),
            });
            return EMPTY;
        }
    }

    /**
     * 按关键词搜**歌单**（`/api/search/get?type=1000`，**免登录**）。
     *
     * 同上，只把 `type` 换成 `1000`。`result.playlists[]` 的字段与歌单广场
     * （`playlist/list`）完全一致，所以直接复用 `mapSheetBrief()`，不另写一份映射。
     *
     * ⚠️ 返回体里每条还带 `track`（该歌单第一首歌的完整详情）——**不要**去映射它：
     * 列表页不需要曲目，点进去走 `getSheetDetail()`，多解析一份只会白耗 CPU。
     *
     * 失败 / 关键词为空 / 平台回异常码 → `{ items: [], isEnd: true }`，**不抛错**。
     *
     * @param keyword 关键词
     * @param page 页码（1-based）
     * @param limit 每页条数（缺省 30，钳到 `[1, 100]`）
     */
    async function searchSheets(
        keyword: string,
        page = 1,
        limit?: number,
    ): Promise<ISearchPage<IRemoteSheetBrief>> {
        const trimmed = String(keyword ?? "").trim();
        const safePage = normalizePage(page);
        const safeLimit = clampBriefSearchLimit(limit);
        const EMPTY: ISearchPage<IRemoteSheetBrief> = { items: [], isEnd: true };
        if (!trimmed) {
            return EMPTY;
        }

        try {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/search/get`,
                params: {
                    s: trimmed,
                    type: WY_SEARCH_TYPE_PLAYLIST,
                    limit: safeLimit,
                    offset: (safePage - 1) * safeLimit,
                },
                dedupeKey: `wy:sheet-search:${trimmed}:${safePage}:${safeLimit}`,
            });
            assertVerdictOk(response, "wy", "search/get(playlist)");

            const data = response.data as IWySheetSearchResponse;
            if (!isWyCodeOk(data?.code)) {
                warn("wy 歌单搜索返回异常码，返回空结果", {
                    keyword: trimmed,
                    page: safePage,
                    code: data?.code,
                });
                return EMPTY;
            }

            const rawList = Array.isArray(data?.result?.playlists)
                ? data.result?.playlists ?? []
                : [];
            const items = rawList
                .map(mapSheetBrief)
                .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0)
                // 与专辑搜索同理：平台深翻会忽略 `limit` 多给，统一裁到本页条数
                .slice(0, safeLimit);
            const total = toFiniteNumber(data?.result?.playlistCount);

            return {
                items,
                total,
                // 空页 / 已达总数 → 到底；总数未知时退回「本页是否取满」
                isEnd:
                    items.length === 0 ||
                    (total != null
                        ? safePage * safeLimit >= total
                        : items.length < safeLimit),
            };
        } catch (error) {
            warn("wy 歌单搜索失败，返回空结果", {
                keyword: trimmed,
                page: safePage,
                error: describeError(error),
            });
            return EMPTY;
        }
    }

    /**
     * 给搜索结果补封面（**一次批量请求**，不是逐条请求）。
     *
     * 设计取舍：`search()` 默认不补封面。搜索是「边输边搜」的高频操作，
     * 每页多打一次 `song/detail` 会翻倍请求量，而列表常没等封面加载完就被新结果替换。
     * 由 UI 在「结果稳定展示」时调本函数补一次即可（30 条 = 1 次请求）。
     *
     * @param songs 搜索结果
     * @returns 补好封面的新数组（不修改入参）
     */
    async function hydrateSearchCovers(songs: IRemoteSong[]): Promise<IRemoteSong[]> {
        const ids = songs.map((song) => Number(song.id)).filter((value) => Number.isFinite(value));
        if (!ids.length) {
            return songs;
        }
        const detailMap = await fetchSongDetails(ids);
        return songs.map((song) => {
            const detail = detailMap.get(Number(song.id));
            if (!detail) {
                return song;
            }
            const artwork = toHttps(detail.al?.picUrl ?? detail.al?.cover);
            return artwork ? { ...song, artwork } : song;
        });
    }

    /**
     * 拉某个榜单歌单的前 `limit` 首（热歌 / 新歌共用）。
     *
     * 复用 `playlist/detail`（`n=1000&s=8`）：榜单歌单实测一次就把 200 首完整 track
     * 内联在 `playlist.tracks` 里（普通歌单才只给 6 首）。但**不能假设平台永远如此** ——
     * 内联不足时按 `trackIds` 走 `song/detail` 补齐，与 `getSheetDetail` 同一条链路，
     * 所以这里不会因为「平台某天又变成只给 6 首」而静默返回 6 首。
     *
     * @param playlistId 榜单歌单 id
     * @param limit 需要的条数（已钳制）
     */
    async function fetchRankPlaylist(playlistId: string, limit: number): Promise<IRemoteSong[]> {
        const response = await request({
            platform: "wy",
            url: `${WY_API}/api/v6/playlist/detail`,
            params: { id: playlistId, n: 1000, s: 8 },
            dedupeKey: `wy:rank:${playlistId}`,
        });
        assertVerdictOk(response, "wy", "playlist/detail(rank)");

        const data = response.data as IWyPlaylistDetailResponse;
        const playlist = data?.playlist;
        if (!playlist) {
            throw makeWjError(
                "WJ-2002",
                "网易云榜单解析失败（榜单可能已下线）",
                `playlistId=${playlistId} code=${data?.code} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const inlineTracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
        const songMap = new Map<number, IWyTrack>();
        const inlineOrder: number[] = [];
        for (const track of inlineTracks) {
            const songId = Number(track?.id);
            if (!Number.isFinite(songId)) {
                continue;
            }
            songMap.set(songId, track);
            inlineOrder.push(songId);
        }

        const trackIds = (playlist.trackIds ?? [])
            .map((item) => Number(item?.id))
            .filter((value) => Number.isFinite(value));
        // `trackIds` 是权威顺序（与歌单详情一致）；缺失时退回内联顺序
        const order = trackIds.length ? trackIds : inlineOrder;

        // 只为「本次真正要返回的那几首」补详情 —— 不要为 200 首榜单打满 batch
        const targets = order.slice(0, limit);
        const missingIds = targets.filter((songId) => !songMap.has(songId));
        if (missingIds.length) {
            info("wy 榜单需要补拉歌曲详情", {
                playlistId,
                inline: inlineTracks.length,
                missing: missingIds.length,
            });
            const fetched = await fetchSongDetails(missingIds);
            fetched.forEach((song, songId) => songMap.set(songId, song));
        }

        const songs: IRemoteSong[] = [];
        for (const songId of targets) {
            const raw = songMap.get(songId);
            if (!raw) {
                continue;
            }
            const mapped = mapSong(raw);
            // 没有 id / 没有歌名的条目无法落库也无法展示，直接剔除
            if (!mapped.id || !mapped.title) {
                continue;
            }
            songs.push(mapped);
        }
        return songs;
    }

    /**
     * 每日推荐（`discovery/recommend/songs`）。
     *
     * 匿名可用的**通用推荐列表**（不是登录后的个性化推荐），与账号无关；
     * 实测恒定 31 首且 `limit` 参数被忽略，所以 `limit` 只能用于**截断**上报。
     *
     * @param limit 需要的条数（已钳制）
     */
    async function fetchDailyRecommend(limit: number): Promise<IRemoteSong[]> {
        const response = await request({
            platform: "wy",
            url: `${WY_API}/api/v3/discovery/recommend/songs`,
            dedupeKey: "wy:feed:daily",
        });
        assertVerdictOk(response, "wy", "discovery/recommend/songs");

        const data = response.data as IWyDailyRecommendResponse;
        const list = Array.isArray(data?.data?.dailySongs) ? data.data?.dailySongs ?? [] : [];
        return list
            .map(mapSong)
            .filter((song) => song.id && song.title)
            .slice(0, limit);
    }

    /**
     * 按名字搜歌手（`search/get/web?type=100`，**免登录**）。
     *
     * 与歌曲搜索的区别只有 `type`：`1` = 歌曲、`100` = 歌手。
     * 用途是「只有歌手名、没有歌手 id」的场景（点歌名旁边的歌手名）。
     *
     * 这个方法的返回值会被上层当成「就是这个歌手」直接用，所以匹配**宁可空也不将就**：
     * 1. **多歌手拼接串**（`周杰伦 / 杨瑞代`、`周杰伦&温岚`）→ 不发请求，直接 `[]`，
     *    让上层按分隔符拆（错配比空严重）；
     * 2. 结果过一遍 `rankArtists`：丢无关、按相关性 + 数据量排序、剔除同名山寨号；
     * 3. `/api/search/get/web` 被限流（实测 `code:405`，且老端点 `/api/search/get` 同时仍然正常）
     *    时换老端点重试一次 —— 两个变体是**不同频控桶**；
     * 4. 一次都搜不到时，去掉括号补充再搜一次（`周杰伦（Jay Chou）` 这类展示写法）。
     *
     * 失败 / 关键词为空 / 平台回异常码 → **空数组**（契约：调用方会继续试下一家平台）。
     *
     * @param keyword 歌手名
     * @param limit 条数（缺省 5，钳到 `[1, 30]`）
     */
    async function searchArtists(keyword: string, limit?: number): Promise<IRemoteArtistBrief[]> {
        const trimmed = String(keyword ?? "").trim();
        if (!trimmed) {
            return [];
        }
        if (ARTIST_JOINT_PATTERN.test(trimmed)) {
            info("wy 歌手搜索入参是多歌手拼接串，跳过（应由上层拆分）", {
                keyword: trimmed,
            });
            return [];
        }

        const safeLimit = clampArtistSearchLimit(limit);
        const primary = await fetchArtistCandidates(trimmed, safeLimit, "web");
        if (primary.list.length) {
            return primary.list;
        }

        // 括号补充只是展示写法：老端点能认（但首条会给「周杰伦jay」这种小号，靠 rankArtists 丢掉），
        // `/web` 变体是否认没定论 —— 所以「整串没搜到」时剥掉括号再补一枪，成本只在空结果路径上。
        const stripped = stripArtistParenTail(trimmed);

        // `/api/search/get/web` 与 `/api/search/get` 是**两个不同频控桶**：
        // 实测密集请求后 `/web` 变体会持续回 `code:405「操作频繁，请稍候再试」`，
        // 而同一时刻老端点 `/api/search/get` 仍然正常 200。
        // 所以「接口异常」时换老端点重试一次，避免整条兜底链路因为一个变体被限流而失效。
        if (!primary.ok) {
            info("wy 歌手搜索主端点异常，换老端点重试", { keyword: trimmed });
            const legacy = await fetchArtistCandidates(trimmed, safeLimit, "legacy");
            if (legacy.list.length || !stripped) {
                return legacy.list;
            }
            return (await fetchArtistCandidates(stripped, safeLimit, "legacy")).list;
        }

        if (!stripped) {
            return [];
        }
        info("wy 歌手搜索为空，去掉括号补充后重试", {
            keyword: trimmed,
            retryKeyword: stripped,
        });
        return (await fetchArtistCandidates(stripped, safeLimit, "web")).list;
    }

    /**
     * 歌手搜索的一枪（请求 + 收紧 + 截断）。
     *
     * @param keyword 已 trim 的关键词
     * @param safeLimit 已钳制的条数
     * @param endpoint `web` = `/api/search/get/web`（主用）/ `legacy` = `/api/search/get`（兜底）
     * @returns `list` 收好的候选；`ok=false` 表示**接口异常**（与「平台确实没有这个人」区分开）
     */
    async function fetchArtistCandidates(
        keyword: string,
        safeLimit: number,
        endpoint: "web" | "legacy",
    ): Promise<{ list: IRemoteArtistBrief[]; ok: boolean }> {
        const url =
            endpoint === "web" ? `${WY_API}/api/search/get/web` : `${WY_API}/api/search/get`;
        try {
            const response = await request({
                platform: "wy",
                url,
                params:
                    endpoint === "web"
                        ? { s: keyword, type: 100, limit: safeLimit }
                        : { s: keyword, type: 100, limit: safeLimit, offset: 0 },
                dedupeKey: `wy:artist-search:${endpoint}:${keyword}:${safeLimit}`,
            });
            assertVerdictOk(response, "wy", `search/get(artist,${endpoint})`);

            const data = response.data as IWyArtistSearchResponse;
            if (!isWyCodeOk(data?.code)) {
                // 实测平台会回 `code:405 "操作频繁，请稍候再试"`
                warn("wy 歌手搜索返回异常码", {
                    keyword,
                    endpoint,
                    code: data?.code,
                });
                return { list: [], ok: false };
            }

            const rawList = Array.isArray(data?.result?.artists) ? data.result?.artists ?? [] : [];
            const mapped = rawList
                .map(mapArtistBrief)
                .filter((artist) => artist.id.length > 0 && artist.name.length > 0);
            return { list: rankArtists(keyword, mapped).slice(0, safeLimit), ok: true };
        } catch (error) {
            warn("wy 歌手搜索失败，返回空列表", {
                keyword,
                endpoint,
                error: describeError(error),
            });
            return { list: [], ok: false };
        }
    }

    /**
     * 歌手歌曲（`/api/v1/artist/songs`，**免登录**，必须 `order=hot`）。
     *
     * ⚠️ `limit` 只能 ≤ 100：传 200 不会报错，而是返回**完全不相干的歌**并把
     * `total` 从 589 改成 1071（实测，详见 `WY_ARTIST_SONGS_MAX_LIMIT`）。
     * 所以这里先钳死再发请求 —— 这是唯一能防住那个坑的地方。
     *
     * `offset = (page - 1) * limit`；`hasMore` 用 `total` 自己算（不信 `more`）。
     *
     * 失败 / id 非法 → 空页（不抛错）。
     *
     * @param artistId 歌手 id（数字）
     * @param page 页码（1-based）
     * @param limit 每页条数（缺省 100，钳到 `[1, 100]`）
     */
    async function getArtistSongs(
        artistId: string,
        page: number,
        limit?: number,
    ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }> {
        const empty = { songs: [] as IRemoteSong[], hasMore: false };
        const id = String(artistId ?? "").trim();
        const safePage = normalizePage(page);
        const safeLimit = clampArtistSongsLimit(limit);
        if (!/^\d+$/.test(id)) {
            return empty;
        }
        const offset = (safePage - 1) * safeLimit;

        try {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/v1/artist/songs`,
                params: { id, offset, limit: safeLimit, order: "hot" },
                dedupeKey: `wy:artist-songs:${id}:${safePage}:${safeLimit}`,
            });
            assertVerdictOk(response, "wy", "v1/artist/songs");

            const data = response.data as IWyArtistSongsResponse;
            if (!isWyCodeOk(data?.code)) {
                warn("wy 歌手歌曲返回异常码，返回空页", {
                    artistId: id,
                    code: data?.code,
                });
                return empty;
            }

            const rawSongs = Array.isArray(data?.songs) ? data.songs : [];
            const songs = rawSongs.map(mapSearchSong).filter(isUsableSong);
            const total = toFiniteNumber(data?.total);
            const hasMore =
                total != null ? offset + songs.length < total : songs.length >= safeLimit;
            return { songs, hasMore, total };
        } catch (error) {
            warn("wy 歌手歌曲拉取失败，返回空页", {
                artistId: id,
                page: safePage,
                limit: safeLimit,
                error: describeError(error),
            });
            return empty;
        }
    }

    /**
     * 歌手专辑列表（`/api/artist/albums/<id>`，**免登录**，列表页口径：不带曲目）。
     *
     * ## 为什么只发一次请求
     * 该接口用 `limit` / `offset` 分页，`more` 标「还有没有下一页」。但歌手页的
     * 「专辑」分区是横向滑动的卡片行，一屏最多十几张 —— 单次 `limit`（≤100）已经远超
     * 需要，翻页只会让一次页面打开变成两次以上请求。要更多时由调用方自己传更大的
     * `limit`（或将来补 `offset` 参数），**不要**在这里偷偷翻页。
     *
     * ## 字段映射：复用 `buildAlbum()`
     * `hotAlbums[]` 的元信息字段与 `/api/v1/album/<id>` 的 `album` 对象一致，
     * 所以直接喂给 `buildAlbum(id, album, [])`：
     * - `songs` 传**空数组**（契约要求列表页不带曲目，点进去再走 `getAlbumDetail`）；
     * - `publishDate` 由 `msToDateString()` 按 **UTC+8** 格式化 —— 这是本适配器唯一
     *   处理过时区的地方，不再另写一份（实测《叶惠美》`1059580800000` → `2003-07-31`，
     *   若按 UTC 取会错成 07-30）；
     * - `artwork` 走 `imageWithParam(picUrl, "param=500y500")`，顺手 https 化并清掉原 query；
     * - `total` 读 `size`（平台已算好的曲目数，列表接口不返回 `songs`，数不出来）。
     *
     * @param artistId 数字歌手 id
     * @param limit 最多返回多少张（已钳制）
     * @returns 专辑列表（平台顺序＝发行时间倒序；`songs` 恒为空）
     * @throws {IWjError} 网络 / HTTP 层失败（`code` 异常不抛，直接回空数组）
     */
    async function fetchArtistAlbums(artistId: string, limit: number): Promise<IRemoteAlbum[]> {
        const response = await request({
            platform: "wy",
            url: `${WY_API}/api/artist/albums/${artistId}`,
            params: { limit, offset: 0 },
            dedupeKey: `wy:artist-albums:${artistId}:${limit}`,
        });
        assertVerdictOk(response, "wy", "artist/albums");

        const data = response.data as IWyArtistAlbumsResponse;
        if (!isWyCodeOk(data?.code)) {
            // 404 = 歌手不存在 / 400 = id 非法，都属于「没有数据」而不是「接口挂了」
            warn("wy 歌手专辑列表返回异常码，返回空列表", {
                artistId,
                code: data?.code,
            });
            return [];
        }

        const rawList = Array.isArray(data?.hotAlbums) ? data.hotAlbums : [];
        const albums: IRemoteAlbum[] = [];
        const seen = new Set<string>();
        for (const raw of rawList) {
            const id = raw?.id != null ? String(raw.id) : "";
            const title = typeof raw?.name === "string" ? raw.name.trim() : "";
            // 没有 id / 没有专辑名的条目直接丢：空壳卡片比少一张更糟
            if (!id || !title || seen.has(id)) {
                continue;
            }
            seen.add(id);
            albums.push(buildAlbum(id, raw, []));
            if (albums.length >= limit) {
                break;
            }
        }
        return albums;
    }

    /**
     * 歌手详情 + 第一页热门歌曲（`/api/artist/<id>`，**免登录**）。
     *
     * 该接口一次就给出元信息 + `hotSongs`（实测恒定 50 首，按 `popularity` 降序），
     * 所以 `limit ≤ 50` 时**一次请求**就能满足；只有要更多时才补一发 `artist/songs`。
     *
     * 字段缺口（实测，如实留空而不是编造）：
     * - `briefDesc` 长度恒为 0 → `description` 为 `undefined`（不为简介再额外发请求，成本不值）；
     * - **没有粉丝数字段**（`fansSize` 只有搜索接口给）→ `fansCount` 为 `undefined`；
     * - 歌曲总数取 `artist.musicSize`。
     *
     * 失败 / id 非法 → 空歌手（`name: ""`，`songs: []`），不抛错。
     *
     * @param artistId 歌手 id（数字）
     * @param limit 歌曲条数（缺省 100，钳到 `[1, 100]`）
     */
    async function getArtistDetail(artistId: string, limit?: number): Promise<IRemoteArtist> {
        const id = String(artistId ?? "").trim();
        const empty: IRemoteArtist = { platform: "wy", id, name: "", songs: [] };
        const safeLimit = clampArtistSongsLimit(limit);
        if (!/^\d+$/.test(id)) {
            return empty;
        }

        try {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/artist/${id}`,
                dedupeKey: `wy:artist:${id}`,
            });
            assertVerdictOk(response, "wy", "artist/detail");

            const data = response.data as IWyArtistDetailResponse;
            const artist = data?.artist;
            if (!isWyCodeOk(data?.code) || !artist || typeof artist.name !== "string") {
                warn("wy 歌手详情为空，返回空歌手", {
                    artistId: id,
                    code: data?.code,
                });
                return empty;
            }

            const brief = mapArtistBrief(artist);
            const total = toFiniteNumber(artist.musicSize);
            const hotSongs = Array.isArray(data.hotSongs) ? data.hotSongs : [];
            let songs = hotSongs.map(mapSearchSong).filter(isUsableSong).slice(0, safeLimit);

            // `hotSongs` 实测固定 50 首：调用方要更多（如 100）时补一页，顺序仍是热度序
            const needsMore = songs.length < safeLimit && (total == null || total > songs.length);
            if (needsMore) {
                const page = await getArtistSongs(id, 1, safeLimit);
                if (page.songs.length > songs.length) {
                    songs = page.songs;
                }
            }

            const briefDesc = typeof artist.briefDesc === "string" ? artist.briefDesc.trim() : "";
            return {
                ...brief,
                description: briefDesc ? briefDesc : undefined,
                songs,
                total,
                /**
                 * `wy` 的 `/api/v1/artist/songs` 用 `offset` 正常翻页（实测第 1/2 页零重复），
                 * 单页 `limit` 上限 100（传 200 会串数据）。591 首要翻 6 页。
                 */
                hasMoreSongs: total != null && total > songs.length,
            };
        } catch (error) {
            warn("wy 歌手详情拉取失败，返回空歌手", {
                artistId: id,
                error: describeError(error),
            });
            return empty;
        }
    }

    /**
     * 专辑详情 + 完整曲目（**免登录**）。
     *
     * 两跳（都是实测结论）：
     * 1. `/api/v1/album/<id>`：元信息在 `album`，曲目在**顶层 `songs[]`**、结构是
     *    `dt`/`al`/`ar`（详情结构）→ `mapSong`；
     * 2. 兜底 `/api/album/<id>`：曲目在 `album.songs[]`、结构是
     *    `duration`/`album`/`artists`（搜索结构）→ `mapSearchSong`。
     *
     * 为什么第一跳用 v1：老接口对部分专辑直接回 `code:-462`（风控文案
     * 「请绑定手机后再试哦~」），而同一张专辑走 v1 正常 —— 所以 v1 主用、老接口兜底。
     *
     * `publishTime` 是**毫秒**时间戳，转 `YYYY-MM-DD` 塞进 `publishDate`。
     *
     * 失败 / id 非法 → 空专辑（`title: ""`，`songs: []`），不抛错。
     *
     * @param albumId 专辑 id（数字）
     */
    async function getAlbumDetail(albumId: string): Promise<IRemoteAlbum> {
        const id = String(albumId ?? "").trim();
        const empty: IRemoteAlbum = { platform: "wy", id, title: "", songs: [] };
        if (!/^\d+$/.test(id)) {
            return empty;
        }

        // 第一跳：v1（曲目在顶层 songs[]，详情结构）
        let primary: IRemoteAlbum | null = null;
        try {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/v1/album/${id}`,
                dedupeKey: `wy:album:${id}`,
            });
            assertVerdictOk(response, "wy", "v1/album/detail");

            const data = response.data as IWyAlbumResponse;
            if (isWyCodeOk(data?.code) && data?.album) {
                const rawSongs = Array.isArray(data.songs) ? data.songs : [];
                primary = buildAlbum(id, data.album, rawSongs.map(mapSong));
            } else {
                warn("wy 专辑 v1 接口返回异常，尝试老接口兜底", {
                    albumId: id,
                    code: data?.code,
                });
            }
        } catch (error) {
            warn("wy 专辑 v1 接口失败，尝试老接口兜底", {
                albumId: id,
                error: describeError(error),
            });
        }

        if (primary && primary.songs.length) {
            return primary;
        }

        // 第二跳：老接口（曲目在 album.songs[]，搜索结构）
        let fallback: IRemoteAlbum | null = null;
        try {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/album/${id}`,
                dedupeKey: `wy:album:legacy:${id}`,
            });
            assertVerdictOk(response, "wy", "album/detail(legacy)");

            const data = response.data as IWyAlbumResponse;
            if (isWyCodeOk(data?.code) && data?.album) {
                const rawSongs = Array.isArray(data.album.songs) ? data.album.songs : [];
                fallback = buildAlbum(id, data.album, rawSongs.map(mapSearchSong));
            } else {
                warn("wy 专辑老接口同样失败", { albumId: id, code: data?.code });
            }
        } catch (error) {
            warn("wy 专辑老接口失败", {
                albumId: id,
                error: describeError(error),
            });
        }

        if (fallback && fallback.songs.length) {
            return fallback;
        }
        // 曲目都拿不到时，宁可回「有标题没曲目」也不要回全空（UI 至少能显示专辑名）
        return primary ?? fallback ?? empty;
    }

    const adapter: IPlatformAdapter = {
        platform: "wy",
        displayName: "网易云音乐",
        tier: 1,
        /** T02 实测：公共歌单 + 搜索均免登录可用 */
        verified: true,
        async parseSheet(urlLike: string): Promise<IParseSheetResult> {
            try {
                // 短链先展开（非短链原样返回，不额外发请求）
                const parsed = parseSheetLink(await resolveUrlLike(urlLike));
                if (parsed.platform !== "wy") {
                    throw makeWjError(
                        "WJ-2001",
                        "这不是网易云音乐的链接，请检查后重试",
                        `platform=${parsed.platform} reason=${parsed.reason ?? ""}`,
                    );
                }
                if (parsed.needsResolve) {
                    throw makeWjError(
                        "WJ-2001",
                        "这是网易云短链，请打开后复制完整链接再试",
                        parsed.reason,
                    );
                }
                if (!parsed.sheetId) {
                    throw makeWjError(
                        "WJ-2001",
                        "链接里没有解析到歌单或歌曲 id，请检查链接",
                        parsed.reason ?? urlLike,
                    );
                }
                if (parsed.kind === "song") {
                    return { kind: "song", song: await getSongDetail(parsed.sheetId) };
                }
                return { kind: "sheet", sheet: await getSheetDetail(parsed.sheetId) };
            } catch (error) {
                throw toAdapterError(error, "wy", "parseSheet");
            }
        },
        async search(keyword: string, page?: number) {
            try {
                return await search(keyword, page);
            } catch (error) {
                throw toAdapterError(error, "wy", "search");
            }
        },
        parseSongId(urlLike: string): string | null {
            const parsed = parseSheetLink(urlLike);
            return parsed.platform === "wy" && parsed.kind === "song" ? parsed.sheetId : null;
        },
        async getSheetDetail(sheetId: string) {
            try {
                return await getSheetDetail(sheetId);
            } catch (error) {
                throw toAdapterError(error, "wy", "getSheetDetail");
            }
        },
        hydrateSearchCovers,

        /**
         * 按名字搜歌手（`tx → kw → wy` 优先级里的**最后兜底**）。
         *
         * 失败返回空数组，绝不抛错 —— 调用方靠空数组切下一家平台。
         */
        searchArtists,

        /**
         * 按关键词搜专辑（`search/get?type=10`，免登录）。
         *
         * 返回**摘要**（不带曲目）；点进专辑页再走 `getAlbumDetail`。
         * 失败返回空页（`items: []` / `isEnd: true`），不抛错。
         */
        searchAlbums,

        /**
         * 按关键词搜歌单（`search/get?type=1000`，免登录）。
         *
         * 返回 `IRemoteSheetBrief`（与歌单广场同一套结构）；点进去走 `getSheetDetail`。
         * 失败返回空页，不抛错。
         */
        searchSheets,

        /**
         * 歌手详情 + 第一页热门歌曲。
         *
         * 失败返回空歌手（`name: ""`、`songs: []`）。
         */
        getArtistDetail,

        /**
         * 歌手歌曲（分页、热度序）。失败返回空页。
         */
        getArtistSongs,

        /**
         * 专辑详情 + 曲目。失败返回空专辑。
         */
        getAlbumDetail,

        /**
         * 歌手专辑列表（免登录，**列表页口径：不带曲目**）。
         *
         * 接口：`GET /api/artist/albums/<id>?limit=<≤100>&offset=0`
         *
         * 实测（本轮亲自验，字段名以实测为准）：
         * | 歌手 | id | 专辑数 = `hotAlbums.length` = `artist.albumSize` |
         * | --- | --- | --- |
         * | 周杰伦 | 6452 | 48 |
         * | 林俊杰 | 3684 | 85（`limit=100` 一次取全，`more=false`） |
         * | 邓紫棋 | 7763 | 62（`limit=100` 一次取全） |
         *
         * `hotAlbums.length` 与 `artist.albumSize` 完全相等 → 说明 `limit=100` 时
         * 没有截断，「共 N 张」可以直接用 `IRemoteArtistBrief.albumCount`。
         * 本接口比酷我**多了数字单曲 / Remix**（周杰伦 wy 48 / kw 38），
         * 所以两家歌手页的专辑数不一样是正常的平台差异。
         *
         * 失败 / id 非法 / 歌手不存在（`code:404`）→ 空数组，**不抛错**。
         *
         * @param artistId 数字歌手 id
         * @param limit 最多返回多少张（缺省 50，上限 100）
         */
        async getArtistAlbums(artistId: string, limit?: number): Promise<IRemoteAlbum[]> {
            const id = String(artistId ?? "").trim();
            // 平台只认纯数字 id（非数字会回 `code:400 参数错误`）—— 本地先挡掉，省一次请求
            if (!/^\d+$/.test(id)) {
                return [];
            }
            const safeLimit = clampArtistAlbumsLimit(limit);
            try {
                return await fetchArtistAlbums(id, safeLimit);
            } catch (error) {
                warn("wy 歌手专辑列表拉取失败，返回空列表", {
                    artistId: id,
                    limit: safeLimit,
                    error: describeError(error),
                });
                return [];
            }
        },

        /**
         * 歌曲评论（**只读**，免登录）。
         *
         * ## 接口
         * `GET /api/v1/resource/comments/R_SO_4_<数字songId>?limit=<N>&offset=<O>`
         * - `R_SO_4_` 前缀 = 单曲（song）资源；`offset = (page - 1) * limit`；
         * - 响应 `{ code, total, more, hotComments[], comments[] }`。
         *
         * ## 实测的坑
         * 1. **`limit` 上限 100**：传 200 不报错，而是静默降级成 **20 条**（见
         *    `WY_COMMENT_MAX_PAGE_SIZE`）—— 所以这里必须钳死，别指望「传大点一次拉完」；
         * 2. **深分页有硬顶**（实测 2026-11，《晴天》`total=1969907`）：
         *    | `offset` | `limit` | 结果 |
         *    | --- | --- | --- |
         *    | 0 / 500 / 1000 | 100 | 100 条，`more:true` |
         *    | **1001** | 99 / 100 | **0 条**，`more:false` |
         *    | 1050 / 1200 / 1900 / 2000 | 100 | 0 条，`more:false` |
         *
         *    也就是说「`offset ≤ 1000` 才有数据」，而 `total` 报的 196 万是**看得见摸不着**
         *    的。超过这个 `offset` 平台仍然回 `code:200` + 空数组（不是错误），
         *    所以本方法把它当「**翻到底了**」处理（`ok:true` + `comments:[]` + `hasMore:false`），
         *    **不是**「请求失败」—— 否则 UI 底部会显示「加载失败，点击重试」，越点越空。
         *    这里刻意**不**在本地按「offset > 1000 就早退」加硬编码闸门：闸门写死哪天平台
         *    放宽上限，用户就再也翻不到后面的评论；多发一次「注定为空」的请求不会有副作用
         *    （空页 → `hasMore:false` → UI 停止翻页），把「上限是多少」这件事留给平台自己说；
         * 3. 冷门歌（0 评论）返回 `code:200, total:0, comments:[], more:false` ——
         *    这是**成功**（`ok:true` + 空数组 = UI 显示「暂无评论」），不是失败；
         * 4. **不要用** `/api/v6/comment/list`：实测 404（需要加密参数）。
         *
         * ## `ok` 语义
         * 抛异常 / HTTP 失败 / `code` 非 200 / 响应无法解析 → `ok:false`（UI 显示「无法获取评论」）；
         * 请求成功但 0 条 → `ok:true` + `comments:[]`。**这两件事必须分清。**
         *
         * ## 排序（`sort`）
         * ⚠️ 该接口**没有可用的排序参数**：实测 `sortType=1/2/3` 三次返回**完全相同**的
         * 列表（既不是点赞降序也不是时间降序）。所以这里忽略 `sort`、如实返回平台的
         * 「推荐」顺序，由渲染层（`useComment`）对每一页按所选列做本地排序。
         * 响应里的 `hotComments`（15 条，点赞降序）是另一组数据，**不合并**：
         * 与 `comments` 有重叠，合并会让同一条评论出现两次、分页也对不上账。
         *
         * @param songId 数字歌曲 id
         * @param page 页码（**1-based**）
         * @param limit 每页条数（缺省 20，上限 100）
         * @param sort 排序口径（本平台不支持，忽略；见上方说明）
         */
        async getComments(
            songId: string,
            page: number,
            limit?: number,
            sort?: CommentSort,
        ): Promise<IRemoteCommentPage> {
            const failed: IRemoteCommentPage = { comments: [], hasMore: false, ok: false };
            const id = String(songId ?? "").trim();
            // 平台只认纯数字 id（`R_SO_4_abc` 会回 code:400），本地先挡掉省一次请求
            if (!/^\d+$/.test(id)) {
                return failed;
            }
            const safePage = normalizePage(page);
            const size = clampCommentLimit(limit);
            const offset = (safePage - 1) * size;

            try {
                const response = await request({
                    platform: "wy",
                    url: `${WY_API}/api/v1/resource/comments/R_SO_4_${id}`,
                    params: { limit: size, offset },
                    dedupeKey: `wy:comment:${id}:${offset}:${size}`,
                });
                assertVerdictOk(response, "wy", "resource/comments");

                const data = response.data as IWyCommentsResponse;
                if (!isWyCodeOk(data?.code)) {
                    throw makeWjError(
                        "WJ-2002",
                        "网易云评论接口返回异常，请稍后再试",
                        `songId=${id} offset=${offset} code=${data?.code} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const rawList = Array.isArray(data?.comments) ? data.comments : [];
                const comments = rawList
                    .map(mapComment)
                    .filter((item): item is IRemoteComment => Boolean(item));
                const total = toFiniteNumber(data?.total);
                // 平台的 `more` 是权威口径（深分页硬顶时它会变 false，而 total 仍然很大）
                const hasMore = data?.more === true && comments.length > 0;

                return { comments, total, hasMore, ok: true };
            } catch (error) {
                warn("wy 评论拉取失败，返回 ok:false（UI 显示「无法获取评论」）", {
                    songId: id,
                    page: safePage,
                    limit: size,
                    error: describeError(error),
                });
                return failed;
            }
        },

        /**
         * 公开推荐新歌（**免登录**）。
         *
         * 用 `/api/personalized/newsong`，未登录状态返回平台通用的推荐列表
         * （不是个性化推荐，但足以让首页有内容）。
         */
        async getRecommendNewSongs(limit = 30): Promise<IRemoteSong[]> {
            const safeLimit = Math.min(Math.max(Math.floor(limit) || 30, 1), 100);
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/personalized/newsong`,
                params: { limit: safeLimit },
                dedupeKey: `wy:newsong:${safeLimit}`,
            });
            const data = response.data as { result?: unknown[] };
            const list = Array.isArray(data?.result) ? data.result : [];
            // 注意：`personalized/newsong` 的 `song` 用的是**搜索结构**（artists / album / duration），
            // 不是详情结构（ar / al / dt），所以要用 mapSearchSong。
            // 封面走顶层的 `picUrl`（搜索结果里没有封面 URL）。
            return list
                .map((item: { song?: IWySearchSong; picUrl?: string } & IWySearchSong) => {
                    const mapped = mapSearchSong(item?.song ?? item);
                    if (!mapped.artwork && item?.picUrl) {
                        mapped.artwork = toHttps(item.picUrl);
                    }
                    return mapped;
                })
                .filter((song: IRemoteSong) => song.id && song.title);
        },

        /**
         * 公开推荐歌单（**免登录**）。
         *
         * 只返回歌单元信息（不拉取歌曲列表）——首页卡片只需要封面和标题，
         * 点进去时再走 `getSheetDetail` 拉全量。
         */
        async getRecommendPlaylists(limit = 6): Promise<IRemoteSheet[]> {
            const safeLimit = Math.min(Math.max(Math.floor(limit) || 6, 1), 30);
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/personalized/playlist`,
                params: { limit: safeLimit },
                dedupeKey: `wy:rec-playlist:${safeLimit}`,
            });
            const data = response.data as { result?: unknown[] };
            const list = Array.isArray(data?.result) ? data.result : [];
            return list
                .filter((item: { id?: number; name?: string }) => item?.id && item?.name)
                .map((item: { id: number; name: string; picUrl?: string; copywriter?: string }) => ({
                    platform: "wy" as const,
                    id: String(item.id),
                    title: item.name,
                    artwork: toHttps(item.picUrl),
                    description: item.copywriter,
                    declaredTotal: 0,
                    songCount: 0,
                    degraded: false,
                    songs: [] as IRemoteSong[],
                }));
        },

        /**
         * 榜单列表（**免登录**）。
         *
         * `/api/toplist` 返回网易云全部榜单（实测 65 个，均带封面）。
         * 返回结构复用 `IRemoteSheet`，`songs` 为空——点进榜单时才拉详情。
         */
        async getToplists(): Promise<IRemoteSheet[]> {
            const response = await request({
                platform: "wy",
                url: `${WY_API}/api/toplist`,
                dedupeKey: "wy:toplist",
            });
            const data = response.data as { list?: unknown[] };
            const list = Array.isArray(data?.list) ? data.list : [];
            return list
                .filter((item: { id?: number; name?: string }) => item?.id && item?.name)
                .map(
                    (item: {
                        id: number;
                        name: string;
                        coverImgUrl?: string;
                        updateFrequency?: string;
                    }) => ({
                        platform: "wy" as const,
                        id: String(item.id),
                        title: item.name,
                        artwork: toHttps(item.coverImgUrl),
                        description: item.updateFrequency,
                        declaredTotal: 0,
                        songCount: 0,
                        degraded: false,
                        songs: [] as IRemoteSong[],
                    }),
                );
        },

        /**
         * 榜单详情（**wy 是唯一一个「榜单 id = 歌单 id」的平台**）。
         *
         * 依据：`/api/toplist` 返回的 `id` 本身就是歌单 id —— 网易云的榜单在数据模型上
         * 就是一张官方歌单（如热歌榜 `3778678`），`playlist/detail` 能直接打开。
         * 所以这里**委托 `getSheetDetail`**，不另写一套歌曲映射：省掉一份重复的字段映射，
         * 也顺带白拿到「内联 6 首 + `trackIds` 二段式补齐」这套已经踩过坑的实现。
         *
         * 其它平台（tx / kg / kw）的榜单 id 与歌单 id 是两套独立编号，必须各自实现，
         * 所以「点进榜单」这件事**不能**在调用方统一走 `getSheetDetail`。
         *
         * 失败返回**空歌单**（不抛错）：排行榜页是多平台并排的，一家挂了不该整页报错。
         */
        async getToplistDetail(toplistId: string): Promise<IRemoteSheet> {
            const id = String(toplistId ?? "").trim();
            try {
                return await getSheetDetail(id);
            } catch (error) {
                warn("wy 榜单详情拉取失败，返回空歌单", {
                    toplistId: id,
                    error: describeError(error),
                });
                return {
                    platform: "wy",
                    id,
                    title: "",
                    declaredTotal: 0,
                    songCount: 0,
                    degraded: false,
                    songs: [],
                };
            }
        },

        /**
         * 歌单广场的分类标签（**免登录**）。
         *
         * 接口：`GET /api/playlist/catalogue`（**不需要任何 header**，实测 200）。
         * 映射口径：
         * 1. 第一组固定是「全部」（`tag.id = "全部"`，实测 `cat=全部` 有数据）；
         * 2. 其余按 `categories` 的 key 升序（0 语种 / 1 风格 / 2 场景 / 3 情感 / 4 主题），
         *    组内取 `sub` 里 `category === Number(key)` 的标签；
         * 3. `tag.id` = **中文名**（列表接口的 `cat` 参数要的是名字，不是数字）。
         *
         * 失败返回 `[]`（契约：分类拿不到 = UI 显示「暂无分类」，不该炸整页）。
         */
        async getSheetTags(): Promise<ISheetTagGroup[]> {
            try {
                const response = await request({
                    platform: "wy",
                    url: `${WY_API}/api/playlist/catalogue`,
                    dedupeKey: "wy:square:tags",
                });
                assertVerdictOk(response, "wy", "playlist/catalogue");

                const data = response.data as IWyCatalogueResponse;
                if (!isWyCodeOk(data?.code)) {
                    throw makeWjError(
                        "WJ-2002",
                        "网易云歌单分类接口返回异常，请稍后再试",
                        `code=${data?.code} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const categories = data?.categories ?? {};
                const subTags = Array.isArray(data?.sub) ? data.sub : [];

                const groups: ISheetTagGroup[] = [
                    {
                        id: "all",
                        name: "全部",
                        tags: [{ id: WY_SQUARE_ALL_TAG_ID, name: "全部" }],
                    },
                ];

                const keys = Object.keys(categories)
                    .filter((key) => Number.isFinite(Number(key)))
                    .sort((left, right) => Number(left) - Number(right));

                for (const key of keys) {
                    const groupName = String(categories[key] ?? "").trim();
                    if (!groupName) {
                        continue;
                    }
                    const seen = new Set<string>();
                    const tags: ISheetTagGroup["tags"] = [];
                    for (const item of subTags) {
                        if (Number(item?.category) !== Number(key)) {
                            continue;
                        }
                        const name = typeof item?.name === "string" ? item.name.trim() : "";
                        if (!name || seen.has(name)) {
                            continue;
                        }
                        seen.add(name);
                        tags.push({ id: name, name });
                    }
                    if (!tags.length) {
                        continue;
                    }
                    groups.push({ id: key, name: groupName, tags });
                }

                return groups;
            } catch (error) {
                warn("wy 歌单分类拉取失败，返回空分类", {
                    error: describeError(error),
                });
                return [];
            }
        },

        /**
         * 歌单广场：按分类取歌单（**免登录**）。
         *
         * 接口：`GET /api/playlist/list?cat=&limit=&offset=&total=true&order=hot`
         * - `offset = (page - 1) * limit`，`limit` 实测上限 **100**（传 150 只回 100）；
         * - 歌单数组在**顶层 `playlists[]`**（不在 `data` 下），另有 `total` / `more`；
         * - `hasMore` 用 `total` 算，**不用 `more`**（越界时 `more` 会撒谎）。
         *
         * 失败返回空页（`{ sheets: [], hasMore: false }`），由上层渲染空态。
         */
        async getSheetSquare(query: ISheetSquareQuery): Promise<ISheetSquarePage> {
            const page = normalizePage(query?.page);
            const limit = clampSquareLimit(query?.limit);
            const tagId =
                typeof query?.tagId === "string" && query.tagId.trim()
                    ? query.tagId.trim()
                    : WY_SQUARE_ALL_TAG_ID;
            const offset = (page - 1) * limit;

            try {
                const response = await request({
                    platform: "wy",
                    url: `${WY_API}/api/playlist/list`,
                    params: {
                        cat: tagId,
                        limit,
                        offset,
                        total: true,
                        order: "hot",
                    },
                    dedupeKey: `wy:square:${tagId}:${page}:${limit}`,
                });
                assertVerdictOk(response, "wy", "playlist/list");

                const data = response.data as IWySquareResponse;
                if (!isWyCodeOk(data?.code)) {
                    throw makeWjError(
                        "WJ-2002",
                        "网易云歌单广场接口返回异常，请稍后再试",
                        `cat=${tagId} code=${data?.code} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const rawList = Array.isArray(data?.playlists) ? data.playlists : [];
                const sheets = rawList
                    .map(mapSheetBrief)
                    .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0);
                const total = toFiniteNumber(data?.total);
                // `sheets.length > 0` 是**必要的兜底**：平台的 `total` 可能远大于它真正
                // 愿意分页的深度（越界后返回空数组），只看 total 会让 UI 无限下拉。
                const hasMore =
                    total != null
                        ? sheets.length > 0 && offset + sheets.length < total
                        : sheets.length >= limit;

                return { sheets, total, hasMore };
            } catch (error) {
                warn("wy 歌单广场拉取失败，返回空页", {
                    cat: tagId,
                    page,
                    limit,
                    error: describeError(error),
                });
                return { sheets: [], hasMore: false };
            }
        },

        /**
         * 首页 feed（**三类全免登录可用**，T-feed 实测）。
         *
         * - `daily` → `discovery/recommend/songs`（匿名通用推荐，固定 31 首，无分页）；
         * - `hot`   → 榜单歌单 `3778678`（200 首，按 `limit` 截断）；
         * - `new`   → 榜单歌单 `3779629`（100 首，按 `limit` 截断）。
         *
         * @param kind 卡片类型
         * @param limit 条数上限（钳到 `[1, 100]`）
         */
        async getFeed(kind: FeedKind, limit?: number): Promise<IRemoteSong[]> {
            const safeLimit = clampFeedLimit(limit, FEED_DEFAULT_LIMIT[kind] ?? FEED_DEFAULT_LIMIT.hot);
            if (kind === "daily") {
                return fetchDailyRecommend(safeLimit);
            }
            return fetchRankPlaylist(WY_FEED_TOPLIST_IDS[kind], safeLimit);
        },

        /**
         * 账号个性化每日推荐（**需要登录**）。
         *
         * ## 实测修正：v3 本身就带个性化，v2 是多余的
         *
         * 调研文档说 v2 个性化、v3 是「公共兜底」（匿名给 30 首）。**本次真机实测推翻了一半**：
         *
         * | 请求 | 首三首 |
         * | --- | --- |
         * | v3 匿名 | 你瞒我瞒 / 赤と青 / 错位时空（34 首）|
         * | v3 带 MUSIC_U | Goldfish Song / 老人と海 / 果实（30 首）|
         * | v2 带 MUSIC_U | 与 v3 带 cookie **完全相同** |
         *
         * 结论：**v3 在带 cookie 时就是个性化的**，v2 只是同一份数据的老路径
         * （而且它的 song 结构和 v3 不同 —— `artists[]`/`album` 而不是 `ar[]`/`al`，
         * 套用 v3 的 `mapSong` 会丢歌手）。所以这里直接用 v3，不再维护第二套映射。
         *
         * ## 为什么必须看 `authed`
         *
         * v3 匿名也能返回一批歌（公共兜底）。如果只看「有数据」，
         * 凭证过期的账号会被当成「个性化成功」，用户会看到一批不是自己的歌
         * 却被告知是「每日推荐」。所以：**本次请求没带上凭证 → 返回空数组**，
         * 由上层决定要不要退回公共推荐（并如实标注来源）。
         *
         * @param limit 条数上限（钳到 `[1, 100]`）
         * @returns 个性化推荐；未登录 / 凭证缺失时为空数组
         */
        async getAccountDailyRecommend(limit?: number): Promise<IRemoteSong[]> {
            const safeLimit = clampFeedLimit(limit, FEED_DEFAULT_LIMIT.daily);
            try {
                const response = await request({
                    platform: "wy",
                    url: `${WY_API}/api/v3/discovery/recommend/songs`,
                    withAuth: true,
                    // 匿名重试在这里没有意义：没凭证就该老实返回空
                    autoDowngrade: false,
                    // 与公共日推分开：带了凭证和不带凭证是两份不同的数据
                    dedupeKey: "wy:account-daily",
                });

                if (response.verdict !== "ok") {
                    if (response.verdict !== "authFailed") {
                        warn("账号日推失败", {
                            verdict: response.verdict,
                            status: response.status,
                        });
                    }
                    return [];
                }

                /**
                 * 关键判据：请求没带凭证 → 这批是公共兜底，不是这个账号的推荐。
                 * 不判这一条，凭证过期的用户会看到「个性化推荐」标签 + 别人的歌单。
                 */
                if (response.authed === false) {
                    warn("账号日推：本次请求未携带凭证，按未登录处理", {});
                    return [];
                }

                const data = response.data as IWyDailyRecommendResponse;
                const list = Array.isArray(data?.data?.dailySongs) ? data.data?.dailySongs ?? [] : [];
                return list
                    .map(mapSong)
                    .filter((song) => song.id && song.title)
                    .slice(0, safeLimit);
            } catch (error) {
                warn("账号日推异常，按未登录处理", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 账号推荐 5 分类（对齐 liziair；真机 2026-11-17 逐接口验证）。
         *
         * | kind | 数据源 | 登录 |
         * | --- | --- | --- |
         * | daily | `/weapi/v2/discovery/recommend/songs` | 需登录（匿名给公共兜底，这里不认） |
         * | featured | `/api/personalized/playlist`（明文，复用 getRecommendPlaylists） | 免登录 |
         * | liked | `/weapi/user/playlist` 找 specialType=5 → `/weapi/v3/playlist/detail` | 需登录 |
         * | playlists | `/weapi/user/playlist` 取创建的+收藏的（剔除 specialType） | 需登录 |
         * | radio | `/weapi/v1/radio/get`（私人 FM 歌曲流） | 免登录（登录更个性化） |
         *
         * 「最近播放」不在此列 —— 它走 MD 本地历史（见需求）。
         *
         * @param kind 分类 key
         * @param limit 条数上限
         * @param page 第几页（**仅 `featured` 用**，1 起，默认 1）
         */
        async getAccountFeed(kind: AccountFeedKind, limit = 30, page = 1): Promise<IAccountFeedPage> {
            const safeLimit = Math.min(Math.max(Math.floor(limit) || 30, 1), 100);
            /** 页码（只有 `featured` 用；非法值回 1，与改造前一致） */
            const safePage = Math.max(1, Math.floor(Number(page) || 1));
            const empty = (over: Partial<IAccountFeedPage> = {}): IAccountFeedPage => ({
                available: false,
                needLogin: false,
                itemType: "song",
                items: [],
                hasMore: false,
                ...over,
            });

            try {
                switch (kind) {
                    case "featured": {
                        /**
                         * 精选 = 平台推荐歌单（免登录，明文接口已验证可用）。
                         *
                         * **换一批**：`/api/personalized/playlist` 本身每次请求就会返回一批
                         * 新的个性化推荐（这也是改动前「只有网易云换一批有效」的原因），
                         * 这里再按 `page` 透传 `offset`（`(page-1) * limit`，该接口的公开参数
                         * 就是 `limit` / `offset`）。
                         *
                         * `offset === 0` 时不带这个参数：第 1 页的请求与改造前逐字符一致。
                         *
                         * **兜底**：`offset` 超出可推荐范围时接口会回空 `result`。那时退回
                         * 不带 `offset` 再问一次 —— 宁可少一层「往后翻」的效果，也不能让
                         * 探索页的「推荐歌单」栏在点了若干次换一批之后整栏消失。
                         */
                        const offset = (safePage - 1) * safeLimit;
                        const fetchFeatured = (withOffset: boolean) =>
                            request({
                                platform: "wy",
                                url: `${WY_API}/api/personalized/playlist`,
                                params: withOffset
                                    ? { limit: safeLimit, offset }
                                    : { limit: safeLimit },
                                // 带 / 不带 offset 是两次不同的请求，合并键要分开
                                dedupeKey: `wy:account-featured:${safeLimit}:${withOffset ? safePage : 0}`,
                            });
                        const readList = (
                            data: unknown,
                        ): IWySquarePlaylist[] => {
                            const payload = data as { result?: IWySquarePlaylist[] } | null;
                            return Array.isArray(payload?.result) ? payload.result : [];
                        };
                        let list = readList((await fetchFeatured(offset > 0)).data);
                        if (!list.length && offset > 0) {
                            list = readList((await fetchFeatured(false)).data);
                        }
                        return {
                            available: true,
                            needLogin: false,
                            itemType: "sheet" as const,
                            items: list.slice(0, safeLimit).map(mapSheetBrief),
                            hasMore: false,
                        };
                    }
                    case "daily": {
                        const songs = await this.getAccountDailyRecommend?.(safeLimit) ?? [];
                        // 未登录时 getAccountDailyRecommend 返回空 —— 用 uid 判据区分「未登录」和「真没数据」
                        const uid = await resolveAccountUid(request);
                        if (!uid) {
                            return empty({ needLogin: true });
                        }
                        return { available: true, needLogin: false, itemType: "song", items: songs, hasMore: false };
                    }
                    case "liked":
                    case "playlists": {
                        const uid = await resolveAccountUid(request);
                        if (!uid) {
                            return empty({ needLogin: true, itemType: "sheet" });
                        }
                        const body = await weapiRequest<{ code?: number; playlist?: IWyUserPlaylist[]; more?: boolean }>(
                            request, "/user/playlist",
                            { uid, limit: 100, offset: 0 },
                        );
                        const all = Array.isArray(body?.playlist) ? body.playlist : [];
                        let sheets: IWyUserPlaylist[];
                        if (kind === "liked") {
                            // 「我喜欢的音乐」= specialType 5 的那张系统歌单
                            sheets = all.filter((p) => p?.specialType === 5);
                        } else {
                            // 收藏歌单 = 自己创建的（specialType 非 5/20）+ 收藏的（subscribed）
                            // 剔除「我喜欢的」(5) 和年度歌单(20) 这类系统歌单
                            sheets = all.filter((p) => p?.specialType !== 5 && p?.specialType !== 20);
                        }
                        const briefs = sheets.slice(0, safeLimit).map(mapUserPlaylist);
                        return {
                            available: true,
                            needLogin: false,
                            itemType: "sheet",
                            items: briefs,
                            hasMore: body?.more === true,
                        };
                    }
                    case "radio": {
                        /**
                         * 私人 FM：`/weapi/v1/radio/get` 返回 `data[]`，**是 legacy 结构**
                         * （`artists[]` / `album.picUrl` / `duration` 毫秒），不是 v3 的
                         * `ar` / `al` / `dt`。映射统一走 {@link mapSong}（两套结构都吃得下），
                         * 不要再在这里另写一份映射 —— 只读 v3 字段会让封面与歌手一起空掉。
                         *
                         * 实测（2026-11-18）：每次固定回 3 条（不是 30），`limit` 只能往下截。
                         */
                        const body = await weapiRequest<{ code?: number; data?: IWyTrack[] }>(
                            request, "/v1/radio/get",
                            {},
                        );
                        if (body?.code !== 200) {
                            return empty();
                        }
                        const songs = (Array.isArray(body.data) ? body.data : [])
                            .map(mapSong)
                            .filter((s) => s.id && s.title)
                            .slice(0, safeLimit);
                        return { available: true, needLogin: false, itemType: "song", items: songs, hasMore: false };
                    }
                    default:
                        return empty();
                }
            } catch {
                return empty();
            }
        },

        /**
         * **平台私人 FM（可按模式）** —— `weapi/v1/radio/get` + `mode` / `submode`。
         *
         * 网易云没有明文可用的 `/personal/fm/mode`（那是 NeteaseCloudMusicApi 的服务端代理路由），
         * 但它的 **weapi 原接口本身接受 `mode` / `submode`** —— 已实测（2026-12-01，登录账号）：
         *
         * | 参数 | 结果 |
         * | --- | --- |
         * | `{}`（默认） | `code:200`，3 首 |
         * | `{ mode:'FAMILIAR' }` | `code:200`，3 首（内容不同） |
         * | `{ mode:'EXPLORE' }` | `code:200`，3 首（内容不同） |
         * | `{ mode:'SCENE_RCMD', submode:'CURE' }` | `code:200`，2 首 |
         * | `{ mode:'PUZZLE_MODE_RCMD' }` | `code:200`，5 首 |
         *
         * 四组内容互不相同 ⇒ 参数真实生效。`SCENE_RCMD` 缺 `submode` 时上游会拒，
         * 这里**退化到默认流**（与上游 Folia 的降级口径一致），不把空数组当成「没歌」。
         *
         * 每次固定回 3~5 首（`limit` 只能往下截），无限播放靠调用方持续续批。
         *
         * 约定：**永不抛异常**，失败回空数组。
         *
         * @param options `mode` / `scene`（`SCENE_RCMD` 的 submode）+ `limit`
         * @returns 统一歌曲结构
         */
        async getPersonalFm(
            options?: { mode?: string; scene?: string | null; limit?: number },
        ): Promise<IRemoteSong[]> {
            const mode = typeof options?.mode === "string" ? options.mode.trim() : "";
            const scene = typeof options?.scene === "string" ? options.scene.trim() : "";
            const payload = buildWyFmModePayload(mode, scene);
            const body = await weapiRequest<{ code?: number; data?: IWyTrack[] }>(
                request,
                "/v1/radio/get",
                payload,
            );
            /**
             * 真机排查必需的打点（只记参数与结果，不记 cookie）：
             * `body === null` = 请求失败（网络 / 加密 / 拦截）；
             * `code !== 200` = 平台拒绝；
             * `data.length === 0` = 平台回了空流。
             *
             * 这三者在 UI 上都表现为「没歌」，日志里必须能区分开。
             */
            if (!body) {
                warn("私人 FM 请求无响应", { mode: mode || null, scene: scene || null });
                return [];
            }
            const rawList = Array.isArray(body.data) ? body.data : [];
            if (body.code !== 200) {
                warn("私人 FM 返回非 200", {
                    code: body.code ?? null,
                    mode: mode || null,
                    scene: scene || null,
                    count: rawList.length,
                });
                return [];
            }
            const safeLimit =
                typeof options?.limit === "number" && Number.isFinite(options.limit)
                    ? Math.max(1, Math.floor(options.limit))
                    : undefined;
            const songs = rawList
                .map(mapSong)
                .filter((song) => song.id && song.title)
                .slice(0, safeLimit ?? rawList.length);
            info("私人 FM 返回", {
                mode: mode || null,
                scene: scene || null,
                code: body.code,
                rawCount: rawList.length,
                count: songs.length,
            });
            return songs;
        },

        /**
         * **账号「我喜欢的音乐」**（需要登录，全量曲目）。
         *
         * ## 三步走（少一步都拿不到全量）
         *
         * 1. `resolveAccountUid()` → 未登录直接 `needLogin:true`（这个接口没有匿名版本，
         *    用空列表冒充「没收藏」会让清理链路误删）；
         * 2. `/user/playlist` 找 `specialType === 5` 的**系统歌单**（id 每个账号不同）；
         * 3. `/v3/playlist/detail` 拿 `trackIds`（**全量 id**）→ 再按 id 批量
         *    `song/detail` 换元数据（v3 的 `tracks` 只给前 `n` 首，不能当全量）。
         *
         * ⚠️ **不要复用 `getAccountFeed("liked")`**：那个返回的是歌单**摘要**
         * （`itemType: "sheet"`），连一首歌都没有。
         *
         * @param options.limit 最多读多少首（缺省 = 全量，受保护上限约束）
         * @returns 四态页（**永不抛异常**）
         */
        async getLikedSongs(options?: { limit?: number }): Promise<ILikedSongsPage> {
            const failed = (): ILikedSongsPage => ({
                available: false,
                needLogin: false,
                whole: false,
                songs: [],
            });
            try {
                const uid = await resolveAccountUid(request);
                if (!uid) {
                    return { available: true, needLogin: true, whole: false, songs: [] };
                }
                const listBody = await weapiRequest<{
                    code?: number;
                    playlist?: IWyUserPlaylist[];
                }>(request, "/user/playlist", { uid, limit: 1000, offset: 0 });
                const playlists = Array.isArray(listBody?.playlist) ? listBody.playlist : [];
                const liked = playlists.find((item) => item?.specialType === 5);
                const likedId = liked?.id != null ? String(liked.id) : "";
                if (!likedId) {
                    // 登录了但账号没有这张系统歌单（极端）：语义上是「一首都没有」，
                    // 与 qishui 的「歌单不可用」不同 —— 网易云的系统歌单总是存在的，
                    // 拿不到说明是接口异常，所以这里仍然按「不可用」处理（保守）。
                    warn("账号『我喜欢的音乐』歌单未找到", { hasUid: Boolean(uid) });
                    return failed();
                }

                const detail = await weapiRequest<{
                    code?: number;
                    playlist?: {
                        trackIds?: Array<{ id?: number }>;
                        trackCount?: number;
                    };
                }>(request, "/v3/playlist/detail", { id: likedId, n: 1, s: 0 });
                const trackIds = Array.isArray(detail?.playlist?.trackIds)
                    ? detail.playlist.trackIds
                    : [];
                const ids = trackIds
                    .map((item) => Number(item?.id))
                    .filter((id) => Number.isFinite(id) && id > 0);
                if (!ids.length) {
                    // 歌单存在但确实没有歌：可用的空列表
                    return {
                        available: true,
                        needLogin: false,
                        whole: true,
                        total: 0,
                        songs: [],
                    };
                }

                const requestedLimit = Math.floor(options?.limit ?? ids.length);
                const limit = Number.isFinite(requestedLimit)
                    ? Math.max(1, Math.min(ids.length, requestedLimit))
                    : ids.length;
                const wanted = ids.slice(0, limit);
                const detailMap = await fetchSongDetails(wanted);
                const songs: IRemoteSong[] = [];
                const missing: number[] = [];
                for (const id of wanted) {
                    const raw = detailMap.get(id);
                    if (!raw) {
                        missing.push(id);
                        continue;
                    }
                    const mapped = mapSong(raw);
                    if (mapped.id) {
                        songs.push(mapped);
                    }
                }
                if (missing.length) {
                    // 拿不到详情的科目（版权失效 / 下架）就是「读不全」，不能声称 whole
                    warn("账号『我喜欢的音乐』部分曲目详情缺失", { missing: missing.length });
                }
                return {
                    available: true,
                    needLogin: false,
                    whole: missing.length === 0 && wanted.length === ids.length,
                    total: ids.length,
                    songs,
                };
            } catch (error) {
                warn("账号『我喜欢的音乐』读取失败，按不可用返回", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return failed();
            }
        },

        /**
         * 账号「收藏的专辑」（**明文接口 + 登录 cookie**）。
         *
         * 接口：`GET https://music.163.com/api/album/sublist?limit=&offset=0&total=true`
         * （真网络实测 2026-11-18：带 cookie 时 `code:200`，网易云收藏的 4 张专辑全在
         * 顶层 `data[]` 里；**未带 cookie 回 `code:301`**，所以未登录必须显式判 uid）。
         *
         * 判据顺序：
         * 1. `resolveAccountUid()` 拿不到 uid → `needLogin:true`（该接口没有匿名版本，
         *    不能用「空列表」冒充「没收藏」）；
         * 2. 业务码非 200 / 请求 verdict 非 ok → `available:false`（失败静默）；
         * 3. 成功 → 逐条映射，缺 id 或缺名的丢掉（点进去也是空页）。
         *
         * @param limit 条数上限（钳到 `[1,100]`）
         * @returns 收藏的专辑页；**永不抛异常**
         */
        async getAccountAlbums(limit = 30): Promise<IAccountAlbumPage> {
            const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 30));
            const empty = (over: Partial<IAccountAlbumPage> = {}): IAccountAlbumPage => ({
                available: false,
                needLogin: false,
                items: [],
                ...over,
            });

            try {
                const uid = await resolveAccountUid(request);
                if (!uid) {
                    return empty({ needLogin: true });
                }
                const response = await request({
                    platform: "wy",
                    url: `${WY_API}/api/album/sublist`,
                    params: { limit: safeLimit, offset: 0, total: "true" },
                    withAuth: true,
                    // 匿名重试没有意义：没 cookie 该接口只会回 code:301
                    autoDowngrade: false,
                    dedupeKey: `wy:account-albums:${uid}:${safeLimit}`,
                });
                if (response.verdict !== "ok") {
                    warn("账号收藏专辑失败", { verdict: response.verdict, status: response.status });
                    return empty();
                }
                const data = response.data as IWyAlbumSublistResponse | null;
                if (!isWyCodeOk(data?.code)) {
                    warn("账号收藏专辑返回非 200", { code: data?.code });
                    return empty();
                }
                const list = Array.isArray(data?.data) ? data.data : [];
                const items = list
                    .map(mapSublistAlbumBrief)
                    .filter((album) => album.id.length > 0 && album.title.length > 0)
                    .slice(0, safeLimit);
                if (!items.length) {
                    // 登录了但真的一张都没收藏：可用，只是空（UI 显示空态而不是登录引导）
                    return { available: true, needLogin: false, items: [] };
                }
                return { available: true, needLogin: false, items };
            } catch (error) {
                warn("账号收藏专辑异常，按无数据返回", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty();
            }
        },

        /**
         * **收藏写入**：把一首歌加进 / 移出当前账号的「我喜欢的音乐」。
         *
         * 端点：`POST /weapi/song/like`，明文参数四个 ——
         *
         * | 参数 | 值 | 说明 |
         * | --- | --- | --- |
         * | `trackId` | 数字歌曲 id | 本适配器的 `id` 口径就是数字 id |
         * | `like` | `true` / `false` | 目标状态（双向同步） |
         * | `userid` | 当前账号 uid | 由 {@link resolveAccountUid} 取（与请求体里的 uid 必须同源） |
         * | `csrf_token` | cookie 里的 `__csrf` | **必填**，与 cookie 不一致会被拒 |
         *
         * ## 为什么必须自己读 cookie
         *
         * `weapiRequest` 只会把 cookie 塞进请求头（`withAuth`），拿不到「cookie 里是什么」。
         * 而 `csrf_token` 必须与 cookie 里的 `__csrf` **一致**，只能靠 `deps.cookieProvider`
         * （生产由 `src/main/platform-auth-setup.ts` 注入 `CredentialService`）读明文串自己解析。
         *
         * 取不到 `__csrf` → **直接回 `not_logged_in`，一个请求都不发**：没有 csrf 的写入
         * 100% 被拒，白发一次只是白白增加风控计数。
         *
         * ## `__csrf` 的来源（已核对，风险已被降级）
         *
         * `src/shared/platform-auth/main/providers/wy.ts` 的扫码登录在处理 803 时用
         * `applySetCookies(jar, response.setCookie)` **整串收**所有 Set-Cookie，
         * `serializeCookieJar(jar)` 后整串加密存进 `payload.cookie`；登录侧只强制校验
         * `MUSIC_U` 存在（`CODE_MISSING_MUSIC_U`），不校验 `__csrf`。
         *
         * 结论：**只要网易云下发了 `__csrf`，它就会被存下来**，这里的取值路径没有问题。
         * 剩下的不确定只是「平台是否一定下发」，只能真机确认。
         *
         * ## Plan B（**仅记录思路，未实现**）
         *
         * 若真机出现「明明登录了，但 cookie 里就是没有 `__csrf`」：
         * 有资料表明服务端只校验**参数与 Cookie 是否一致**，并不校验这个值是不是它下发的
         * —— 那么可以自造一个随机 32 位十六进制串，**同时**放进
         * `Cookie: __csrf=<值>` 与参数 `csrf_token=<值>`。
         *
         * ⚠️ 这是**未验证的假设**，必须真机试过（成功写入 + 平台侧真的出现该歌）才能上线；
         * 在此之前保持「取不到就 `not_logged_in`」的保守行为，不要先写上去赌。
         *
         * ## 为什么不用 `/api/like`
         *
         * 明文 `https://music.163.com/api/like` **已下线**（实测 `{"code":404,"message":"接口未找到"}`），
         * 只有 weapi 这条路可用；`code !== 200`（403 / 301 多为未登录或风控）一律按失败处理。
         *
         * ## 幂等
         *
         * 平台侧已经是目标状态时接口**仍回 `code:200`**，所以这里不用额外读一次状态：
         * 重复收藏 / 重复取消都是天然幂等的。
         *
         * @param input 平台 + 歌曲 id
         * @param liked `true` 收藏 / `false` 取消
         * @returns 结果（**永不抛异常**）
         */
        async setSongLiked(input: ISetSongLikedInput, liked: boolean): Promise<ISetSongLikedResult> {
            /** 本平台只写自己的歌：跨平台的 id 传进来是调用方 bug，不猜 */
            if (!input || input.platform !== "wy") {
                return { ok: false, reason: "unsupported", detail: "platform_mismatch" };
            }
            const trackId = String(input.id ?? "").trim();
            if (!/^\d+$/.test(trackId) || trackId === "0") {
                return { ok: false, reason: "failed", detail: "invalid_song_id" };
            }

            const readCookie = deps.cookieProvider ?? getPlatformHttpConfig().cookieProvider;
            let cookie: string | null = null;
            try {
                cookie = readCookie ? await readCookie("wy") : null;
            } catch {
                // 读凭证失败一律按未登录（凭证服务在退出 / 切号时可能短暂不可用）
                cookie = null;
            }
            const csrf = cookieValue(cookie, "__csrf");
            if (!csrf) {
                // 没有 csrf 就没有账号身份：不读 uid、不发请求
                return { ok: false, reason: "not_logged_in", detail: "missing_csrf" };
            }

            const uid = await resolveAccountUid(request);
            if (!uid) {
                return { ok: false, reason: "not_logged_in", detail: "missing_uid" };
            }

            const body = await weapiRequest<{ code?: number; data?: unknown }>(
                request,
                "/song/like",
                { trackId, like: liked, userid: uid, csrf_token: csrf },
                // 写请求不能走请求合并（合并会把重复点击变成「只写一次」）；
                // `encrypt` 只是给单测观察明文参数用的口子，生产为 undefined
                { skipDedupe: true, encrypt: deps.wyWeapiEncryptor },
            );
            if (!body) {
                warn("收藏写入请求失败（网络 / 超时）", { songId: trackId, liked });
                return { ok: false, reason: "failed", detail: "request_failed" };
            }
            const code = toFiniteNumber(body.code);
            if (code !== 200) {
                // 只记业务码，不记 cookie / csrf / uid
                warn("收藏写入返回非 200", { songId: trackId, liked, code });
                return { ok: false, reason: "failed", detail: `code=${code ?? "unknown"}` };
            }
            return { ok: true, reason: "ok" };
        },
    };

    return adapter;
}

/** 默认实例（无依赖注入；T14 直接 `import { wyAdapter }`） */
export const wyAdapter = createWyAdapter();

/**
 * @file platform-adapter/main/adapters/kg.ts
 * @description
 * 酷狗音乐适配器（R4）：歌单链接解析 + 歌单全量曲目拉取 + 专辑封面/专辑名补全。
 *
 * 实测来源：`docs/spike-kg-kw-sheet.md`（本适配器的每一条结论都有状态码/响应片段背书）。
 *
 * 接口（**免登录、免签名、标准 JSON**，无 JSONP）：
 * 1. `GET /api/v3/special/song?specialid=&page=&pagesize=300&version=9108` 曲目列表（主力）
 * 2. `GET /api/v3/special/info?specialid=&version=9108`                     歌单名/封面/作者/简介
 * 3. `GET /api/v3/album/info?albumid=&version=9108`                         专辑名/专辑封面（补全用）
 *
 * ⚠️ 四个必踩的坑（都在 spike 里实测过，别「优化」掉）：
 *
 * 1. **域名只能走 `http`**：`https://mobilecdn.kugou.com` 的 TLS 证书 altname 是腾讯云 CDN
 *    泛域名（`*.cdn.myqcloud.com` 等），**不含 `mobilecdn.kugou.com`**，Node/axios 直接抛
 *    `ERR_TLS_CERT_ALTNAME_INVALID`。改成 https 会让整个适配器 100% 失败。
 *
 * 2. **失败模式是「伪成功」**：不存在的歌单返回 `HTTP 200 + status:1 + data.total:0 + info:[]`。
 *    **HTTP 状态码与 `status` 都无法区分「空歌单」和「歌单不存在」**，必须判
 *    `total === 0 || info.length === 0`。与 tx 的 `code:0 + subcode:1` 是同一类陷阱。
 *
 * 3. **42 个字段里没有 `songname`/`singername`/`albumname`/`imgurl`**：歌名与歌手只能从
 *    `filename`（`"歌手 - 歌名"`）里切；专辑名与封面必须调 `album/info` 二次补全。
 *    另有 `remark` 看着像专辑名，但实测只有 4/6 与 `albumname` 一致（影视原声类会写单曲用途），
 *    **不能当专辑名用**。
 *
 * 4. **`special/info.songcount` ≠ `special/song.total`**：实测某歌单前者 191、后者 187（差 4 首，
 *    推断为版权失效曲）。**统一以 `special/song.total` 为准**，否则 UI 会出现 191/187 这种
 *    不可能的数字。
 *
 * 搜索：`search()` 走 `mobilecdn.kugou.com/api/v3/search/song`（免登录、**status 判成败**、
 * `pagesize` 硬顶 30）。搜索接口**不返回封面以外的专辑信息**，但每首自带
 * `trans_param.union_cover` 模板，所以大多数结果不用二次请求；少数缺封面的由
 * `hydrateSearchCovers()` 走 `album/info` 补（该接口**不支持逗号批量**，只能逐个请求，
 * 靠 `fetchAlbumMeta` 的去重 + 缓存把请求数压下来）。
 */

import { createHash, randomBytes } from "node:crypto";

import { getPlatformHttpConfig, platformRequest } from "@shared/platform-http/main/index";
import { makeWjError } from "@shared/utils/error";
import { parseSheetLink } from "../url-parser";
import { resolveUrlLike } from "../short-link";
import { assertVerdictOk, toAdapterError } from "../errors";
import { stripBracketed } from "../normalize";
import { clampFeedLimit, FEED_DEFAULT_LIMIT } from "../feed";
import { pickRemoteBridge, REMOTE_PAGE_LIMIT, type IRemoteBridgeLike } from "../remote-bridge";
import type {
    AccountFeedKind,
    AdapterRequest,
    FeedKind,
    IAccountAlbumPage,
    IAccountFeedPage,
    IAdapterDeps,
    IAdapterResponse,
    IPlatformAdapter,
    IPlatformSearchResult,
    IParseSheetResult,
    IRemoteAlbumBrief,
    IRemoteAlbum,
    IRemoteArtist,
    IRemoteArtistBrief,
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    ILikedSongsPage,
    ISearchPage,
    ISetSongLikedInput,
    ISetSongLikedResult,
    ISheetSquarePage,
    ISheetSquareQuery,
    ISheetTagGroup,
} from "../types";

/**
 * kg 接口根地址 —— **必须是 `http`**。
 *
 * `https://mobilecdn.kugou.com` 的证书是腾讯云 CDN 泛域名，altname 里没有这个 host，
 * 握手阶段直接失败（实测 `ERR_TLS_CERT_ALTNAME_INVALID`）。见文件头「坑 1」。
 */
const KG_API = "http://mobilecdn.kugou.com";

/** 客户端版本号（实测传与不传行为一致，带上更稳） */
const KG_CLIENT_VERSION = "9108";

/**
 * 酷狗「每日推荐」接口（App / H5 同一个，**匿名也返回 30 首**，登录后个性化）。
 *
 * ⚠️ **必须用 `http://`**：`https://everydayrec.service.kugou.com` 用的是
 * `*.kugou.com` 通配证书，三级域名不在 altname 里，Node/Electron 直接
 * `ERR_TLS_CERT_ALTNAME_INVALID`（实测报错：`is not in the cert's altnames:
 * DNS:*.kugou.com, DNS:kugou.com`）。这与 `KG_API` 是同一个坑。
 */
const KG_DAILY_URL = "http://everydayrec.service.kugou.com/everyday_song_recommend";
/** Android 版签名盐值（客户端内置，不是密钥） */
const KG_ANDROID_SALT = "OIlwieks28dk2k092lksi2UIkp";
/** 每日推荐用的 appid / clientver（与官方 Android 端一致） */
const KG_DAILY_APPID = "1005";
const KG_DAILY_CLIENTVER = "20489";

/**
 * 设备信息（**进程内固定**）。
 *
 * 每次请求换 `mid` 会让平台把每个请求当成新设备，个性化推荐直接退化成热歌；
 * 固定一份更像真机，也让风控把同一个会话认成同一台设备。
 */
const KG_DEVICE = {
    mid: randomBytes(16).toString("hex"),
    dfid: "-",
    uuid: "-",
} as const;

/**
 * 云列表（`get_all_list`）的两个 `type` —— 真网络实测（2026-11-18）。
 *
 * - `2`：歌单（默认收藏 / 我喜欢 / 自建 / 收藏），原有 `liked` / `playlists` 用它；
 * - `5`：**收藏的专辑**（每条的 `musiclib_id` 都能被 `api/v3/album/info` 反查命中）。
 *
 * ⚠️ 别用 `1`：它比 `5` 多出没有 `musiclib_id` 的官方合集（`source:1`），
 * 那些条目过不了 `album/info`，当专辑卡展示就是坏链。
 */
const KG_CLOUDLIST_TYPE_PLAYLISTS = 2;
const KG_CLOUDLIST_TYPE_ALBUMS = 5;

/** 单页曲目数：实测 `pagesize=1000` 不被 clamp，按 `total` 封顶；取 300 兼顾体积与请求数 */
export const KG_SONG_PAGE_SIZE = 300;

/**
 * 「库曲目」单页条数（`pubsongs` / `v4/get_list_all_file` 共用）。
 *
 * 实测 `pagesize=300` 一次能拿 300 首（417 首 = 2 页）；再大没有验证过，不冒进。
 */
export const KG_LIBRARY_PAGE_SIZE = 300;

/**
 * 库曲目接口：**编辑歌单 / 任何有 `global_collection_id` 的合集**。
 *
 * ⚠️ 必须打 `gateway.kugou.com` 且**不带 `x-router`**（加 `pubsongs.kugou.com`
 * 或 `pubsongscdn.kugou.com` 都直接 404）；签名口径见
 * `signedGatewayGet`（业务参数全部进查询串 + 参与签名）。
 */
const KG_PUBSONGS_LIST_URL = "https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt";

/** 账号云列表曲目接口（`x-router: cloudlist.service.kugou.com`，需 token/userid） */
const KG_CLOUDLIST_SONGS_URL = "https://gateway.kugou.com/v4/get_list_all_file";

/** 分页硬上限（300 × 40 = 12000 首）：防止 `total` 异常时死循环 */
export const KG_MAX_PAGES = 40;

/** 封面尺寸占位符替换值（实测 100/240/480/800 全部 200 image/jpeg） */
export const KG_COVER_SIZE = 240;

/** 专辑补全的最大查询数：超出后放弃补全（避免 1000 首歌单打出几百次请求） */
export const KG_MAX_ALBUM_LOOKUPS = 200;

/** 专辑补全的并发数 */
const KG_ALBUM_CONCURRENCY = 6;

/**
 * 首页 feed「热歌」用的官方总榜 rankid。
 *
 * 酷狗只有这一个榜单走的是**标准 JSON API**（`/api/v3/rank/song`）；
 * 新歌榜没有对应的总榜接口（只有 HTML 榜单页），见 `getFeed` 注释。
 */
export const KG_HOT_RANK_ID = "8888";

/** `rank/song` 单页曲目上限（实测 `pagesize > 100` 不生效） */
export const KG_RANK_PAGE_SIZE = 100;

/**
 * **歌曲搜索**单页条数（`search/song` 的 `pagesize`）。
 *
 * ⚠️ **硬顶 30**：实测传 50 / 100 会**静默只返回 30 条**（`status` 仍为 1、
 * `info` 里有 30 条真实数据）—— 不报错、不降级成空，就是少给。
 * 所以这里钳死 30，且**不能**把「返回条数 < 请求条数」当失败（那是正常行为）。
 */
export const KG_SEARCH_PAGE_SIZE = 30;

/**
 * **歌手搜索**单页条数（`search/singer`）。
 *
 * ⚠️ 该接口**既不吃 `pagesize` 也不吃 `page`**（2026-11 匿名实测）：
 * - `pagesize=5` 仍回 **10 条**；`pagesize=20` 还是 10 条；
 * - `page=2` 回的是**同一批 10 条**（不是第 11~20 名）。
 *
 * 所以这里是「一次固定给 10 条」的硬顶，**不要**在适配器里假装能翻页 ——
 * 那只会让 UI 翻出一模一样的第二页。调用方要更少时按 `limit` 截断即可。
 */
export const KG_ARTIST_SEARCH_PAGE_SIZE = 10;

/** 歌手搜索缺省条数（与 `IPlatformAdapter.searchArtists` 契约的「默认 5」一致） */
export const KG_ARTIST_SEARCH_DEFAULT_LIMIT = 5;

/** 歌手歌曲缺省条数（`singer/song` 实测 `pagesize=100/200` 都生效，契约上限 100） */
export const KG_ARTIST_SONG_DEFAULT_LIMIT = 100;

/** 歌手歌曲单页上限（与 `getArtistSongs` 契约一致） */
export const KG_ARTIST_SONG_MAX_LIMIT = 100;

/** 歌手专辑列表缺省条数（与 `getArtistAlbums` 契约「默认 50」一致） */
export const KG_ARTIST_ALBUM_DEFAULT_LIMIT = 50;

/** 歌手专辑列表最多返回条数（一次性取完，不做适配器内部翻页） */
export const KG_ARTIST_ALBUM_MAX_LIMIT = 100;

/**
 * 歌手头像模板尺寸（`singer/info.imgurl` 里是 `{size}` 占位符）。
 *
 * ⚠️ **只有详情接口给头像**：`search/singer` 的条目只有 `singerid` + `singername`，
 * 所以搜索结果的头像一律留空（UI 用占位图），**不要**用 id 拼一个假地址。
 */
export const KG_ARTIST_AVATAR_SIZE = 240;

/* ---------------------------------------------------------- 私人 FM 参数 */

/** 酷狗私人 FM 的获取模式（包内 `interface.d.ts` 的 `FmMode`） */
export const KG_FM_MODES = ["normal", "small", "peak"] as const;

/** 合法模式 */
export type KgFmMode = (typeof KG_FM_MODES)[number];

/** 酷狗私人 FM 的 AI 推荐池（包内 `FmSongPoolId`：0/1/2 = Alpha/Beta/Gamma） */
export const KG_FM_POOL_IDS = [0, 1, 2] as const;

/**
 * 归一酷狗私人 FM 的 `mode`（纯函数）。
 *
 * 只认包内声明过的三个值；其它（含空串 / 非字符串）返回 `undefined`
 * —— 调用方应当**省略**这个参数，让包用它自己的默认值 `normal`，而不是传个假的。
 *
 * @param value 外部传入的模式
 * @returns 合法模式或 `undefined`
 */
export function normalizeKgFmMode(value: unknown): KgFmMode | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return (KG_FM_MODES as readonly string[]).includes(trimmed)
        ? (trimmed as KgFmMode)
        : undefined;
}

/**
 * 归一酷狗私人 FM 的 `song_pool_id`（纯函数）。
 *
 * 入参是**字符串**（`scene` 字段跨平台统一为「平台选择 id」），只认 `0` / `1` / `2`；
 * 其它值返回 `undefined`（省略参数 = 包内默认 0）。
 *
 * @param value 外部传入的选择 id
 * @returns 合法池 id 或 `undefined`
 */
export function normalizeKgFmPoolId(value: unknown): 0 | 1 | 2 | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    if (!/^\d$/.test(trimmed)) {
        return undefined;
    }
    const parsed = Number(trimmed);
    return (KG_FM_POOL_IDS as readonly number[]).includes(parsed)
        ? (parsed as 0 | 1 | 2)
        : undefined;
}

/** 专辑元信息缓存上限（防止长跑进程无限增长） */
const KG_ALBUM_CACHE_LIMIT = 800;

/**
 * 酷狗短链/分享页的**明确文案**。
 *
 * 为什么不是 `WJ-2001`「链接无效」：链接本身是有效的，只是酷狗把真 id 藏在了 App 端 ——
 * 落点 `activity.kugou.com/share/v-xxx/index.html` 是个 13KB 空壳页（无曲目、6 个 JS 里
 * 都不含 `global_specialid`），纯 HTTP 客户端**无法**还原成数字 specialid。
 * 用户能做的是「复制完整歌单链接」，所以错误码用 `WJ-2005`（拿不到最终地址），文案直接给动作。
 */
export const KG_SHORT_LINK_MESSAGE = "酷狗短链打开后是空页面，请复制完整歌单链接";

/** 单曲链接（`www.kugou.com/mixsong/xxx.html`）暂不支持导入时的文案 */
export const KG_SONG_LINK_MESSAGE = "酷狗单曲链接暂不支持导入，请改用歌单链接";

/** `filename` 里歌手与歌名的分隔符 */
const ARTIST_SEPARATOR = " - ";

/**
 * 「版本标记」白名单：`filename` 后半段命中它时，说明那一段不是歌手而是版本说明。
 *
 * 例：`"晴天 - Live"` 的正确解读是「歌名 = 晴天 - Live」，而不是「歌手 = 晴天」。
 */
const VERSION_MARKER =
    /^(?:live|现场|伴奏|纯音乐|instrumental|inst\.?|off\s*vocal|remix|混音|remaster(?:ed)?|重制|demo|acoustic|不插电|cover|翻唱|radio\s*edit|edit|dj\s*版|女声版|男声版|片段|完整版|高音质|无损|版)$/i;

/**
 * 一次 `special/song` 响应。
 *
 * `status`：1 = 成功，0 = 参数不合法（`error` 里带中文原因）。**全部是 HTTP 200**。
 */
interface IKgSongResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: { total?: number; info?: IKgSong[] } | null;
}

/**
 * 「每日推荐」的一首歌。
 *
 * 字段名与搜索/歌单**不一致**（平台历史包袱）：
 * - 歌手在 `author_name` / `singerinfo[].name`，不是 `singername`；
 * - 时长在 `time_length`（秒），不是 `duration`；
 * - 封面模板在 `sizable_cover`，不在 `trans_param.union_cover`。
 * 所以进 `mapSong` 之前要先过 `normalizeDailySong`。
 */
interface IKgDailySong extends IKgSong {
    author_name?: string;
    time_length?: number;
    sizable_cover?: string;
    singerinfo?: Array<{ name?: string }> | null;
}

/** `everyday_song_recommend` 响应 */
interface IKgDailyResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: { song_list?: IKgDailySong[]; song_list_size?: number } | null;
}

/** 一首歌（只声明用到的字段；其余 34 个字段原样留在 `$raw`） */
interface IKgSong {
    hash?: string;
    filename?: string;
    duration?: number;
    album_id?: number | string;
    album_audio_id?: number | string;
    audio_id?: number | string;
    remark?: string;
    /**
     * 歌名（**只有搜索/榜单类接口有**，歌单的 `special/song` 没有）。
     *
     * 有值时优先用它：`filename` 是 `歌手 - 歌名` 拼串，切出来的歌名会带上
     * `(Live)` 之类的后缀歧义，而 `songname` 是平台标注的权威歌名。
     */
    songname?: string;
    /** 歌手名（搜索/榜单类接口有；多人用 `、` 分隔） */
    singername?: string;
    /** 专辑名（搜索/榜单类接口有） */
    album_name?: string;
    /**
     * 附加信息（搜索接口每首都带）。
     *
     * `union_cover` 是**带 `{size}` 占位符的封面模板**
     * （`http://imge.kugou.com/stdmusic/{size}/20250125/xxx.jpg`），
     * 走 `coverFromTemplate` 就能直接当封面用 —— 这样大多数搜索结果**不需要**
     * 再发一次 `album/info` 补封面（见 `hydrateSearchCovers`）。
     */
    trans_param?: { union_cover?: string; [key: string]: unknown } | null;
    [key: string]: unknown;
}

/** `special/info` 响应 */
interface IKgSpecialInfoResponse {
    status?: number;
    error?: string;
    data?: {
        specialid?: number | string;
        specialname?: string;
        songcount?: number;
        imgurl?: string;
        nickname?: string;
        intro?: string;
        playcount?: number;
        /**
         * 歌单的「合集 id」，形如 `collection_3_520033111_104_0`。
         *
         * 2026-11-18 真网络实测（8 张广场歌单逐条）：**每张都有**，且它是
         * `/pubsongs/v2/get_other_list_file_nofilt` 唯一认的曲目入参（见
         * {@link fetchLibrarySongs}）。用 `specialid` 去打这个接口只会得到
         * `error_code:20010`。
         */
        global_specialid?: string;
    } | null;
}

/**
 * 「库曲目」——`pubsongs/v2/get_other_list_file_nofilt` 与 `v4/get_list_all_file`
 * 两套接口返回的歌曲是**同一形状**（41 / 34 个字段，核心字段完全重合）。
 *
 * ## 为什么它比 `special/song` 好
 *
 * `special/song` 的 42 个字段里**没有封面、没有专辑名**，旧实现只能靠
 * `album/info` 逐张补全（417 首 = 417 个不同 `album_id`，硬顶 200 次请求）。
 * 实测（2026-11-18）：一张 224 首的广场歌单，`parseSheet` 冷启动 **9287ms**、
 * 160 首的 **5110ms** —— 用户看到的就是「点开歌单一直加载中」。
 *
 * 这两个接口每首歌**自带** `cover`（`stdmusic/{size}` 模板）与 `albuminfo.name`，
 * 一次 300 首；换过来之后同一张歌单降到百毫秒级，且不再有 200 次补全请求。
 */
interface IKgLibrarySong {
    hash?: string;
    /** `"歌手 - 歌名"`（`special/song` 叫 `filename`，这里叫 `name`） */
    name?: string;
    /** 毫秒 */
    timelen?: number;
    album_id?: number | string;
    /** `stdmusic/{size}` 封面模板 */
    cover?: string;
    albuminfo?: { name?: string; id?: number | string } | null;
    singerinfo?: Array<{ name?: string }> | null;
    extname?: string;
    [key: string]: unknown;
}

/** `pubsongs/v2/get_other_list_file_nofilt` 响应（`begin_idx` 分页） */
interface IKgLibraryListResponse {
    status?: number;
    error_code?: number;
    errmsg?: string;
    data?: {
        /** 声明总数（比 `special/song.total` 多算几首非曲目条目，实测 419 vs 417） */
        count?: number;
        songs?: IKgLibrarySong[];
    } | null;
}

/** `v4/get_list_all_file`（账号云列表曲目）响应（`page` 分页） */
interface IKgCloudListSongsResponse {
    status?: number;
    error_code?: number;
    data?: {
        count?: number;
        info?: IKgLibrarySong[];
    } | null;
}

/** `album/info` 响应 */
interface IKgAlbumInfoResponse {
    status?: number;
    data?: { albumname?: string; imgurl?: string; singername?: string } | null;
}

/** 专辑补全结果 */
interface IKgAlbumMeta {
    album?: string;
    artwork?: string;
}

/**
 * 歌单广场的伪标签 id / 名称（酷狗**没有真实分类**）。
 *
 * 实测三条路都不通：
 * 1. PC 歌单广场只有 5 个排序 tab、每个 40 条固定内容（不是分类）；
 * 2. `mobilecdn.kugou.com` 的 `tag/list` 子级全空；
 * 3. `special/list?tagid=` 直接 `Access Deny`。
 *
 * 所以 `getSheetTags()` 只返回**一组一个伪标签**，UI 会显示为「推荐」。
 * 这是**降级**而不是伪造分类 —— 宁可少一个维度，也不要给一个点了没变化的假分类。
 */
export const KG_SQUARE_TAG_ID = "recommend";
export const KG_SQUARE_TAG_NAME = "推荐歌单";

/** 歌单广场：每页条数（`m.kugou.com/plist/index` 固定 30 条/页，参数改不了） */
export const KG_SQUARE_PAGE_SIZE = 30;

/**
 * 歌单广场：页码硬上限（600 条 / 30 = 20 页）。
 *
 * ⚠️ `page >= 21` 会回 `total: 0` **外加 1 条垃圾数据**（实测 page=21 时
 * `total:0, has_next:0, info.length:1`），所以必须在上限处截断，不能越界请求。
 */
export const KG_SQUARE_MAX_PAGES = 20;

/** `m.kugou.com/plist/index` 响应 */
interface IKgSquareResponse {
    plist?: {
        pagesize?: number;
        list?: {
            total?: number;
            /** 0/1（不是布尔） */
            has_next?: number | boolean;
            info?: IKgSquareSheet[];
        };
    };
}

/** `plist/index` 里的一个歌单 */
interface IKgSquareSheet {
    specialid?: number | string;
    specialname?: string;
    /** 形如 `https://imgessl.kugou.com/soft/collection/{size}/20251125/xxx.jpg`，**必须替换 `{size}`** */
    imgurl?: string;
    intro?: string;
    songcount?: number;
    playcount?: number;
    username?: string;
}

/**
 * `/api/v3/search/album` 的一个条目（**专辑搜索**）。
 *
 * 字段与 `album/info` 不同：这里**自带 `songcount`**。
 * ⚠️ `album/info` 的 `songcount` 实测恒为 0，**不要**拿它当曲目数 ——
 * 专辑卡片的「N 首」只能来自本条 `songcount`，也**不要**为此再发一次详情请求。
 */
interface IKgSearchAlbum {
    albumid?: number | string;
    albumname?: string;
    singername?: string;
    songcount?: number;
    imgurl?: string;
}

/** `search/album` 响应（与 `search/song` 同壳：`status` + `data.total` + `data.info`） */
interface IKgSearchAlbumResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: { total?: number; info?: IKgSearchAlbum[] } | null;
}

/**
 * `/api/v3/search/special` 的一个条目（**歌单搜索**）。
 *
 * 与歌单广场的 `IKgSquareSheet` 几乎同形，**只有创建者字段不同**：
 * 这里是 `nickname`，广场那边是 `username` —— 进 `mapSquareSheet` 之前要换名，
 * 否则卡片上的创建者会永远为空（而不是显示「未知」）。
 */
interface IKgSearchSheet {
    specialid?: number | string;
    specialname?: string;
    nickname?: string;
    songcount?: number;
    playcount?: number;
    imgurl?: string;
}

/** `search/special` 响应（外壳与 `search/album` 完全一致） */
interface IKgSearchSheetResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: { total?: number; info?: IKgSearchSheet[] } | null;
}

/**
 * `/api/v3/search/singer` 的一个条目（**歌手搜索**）。
 *
 * ⚠️ 只有这两个字段：**没有头像、没有别名、没有粉丝数**。
 * 头像只在 `singer/info.imgurl` 里有，所以搜索结果的头像留空（UI 占位），
 * 不要拿 `singerid` 去拼一个「看起来像」的图片地址。
 */
interface IKgSearchSinger {
    singerid?: number | string;
    singername?: string;
}

/**
 * `search/singer` 响应。
 *
 * ⚠️ 与歌曲/专辑/歌单搜索的 `{ status, data: { total, info } }` **外壳不同**：
 * 这里是 `data` **直接就是数组**，也没有 `total` —— 所以别套 `data.info`。
 */
interface IKgSearchSingerResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: IKgSearchSinger[] | null;
}

/** `/api/v3/singer/info` 的详情（只声明用到的字段） */
interface IKgSingerInfo {
    singerid?: number | string;
    singername?: string;
    /** 歌曲总数（周杰伦实测 1875） */
    songcount?: number;
    /** 专辑总数（周杰伦实测 49） */
    albumcount?: number;
    /** 头像模板（`{size}` 占位符，走 `coverFromTemplate`） */
    imgurl?: string;
    /** 别名（实测常为空串；有值时是展示用的拼串） */
    alias?: string;
    /** 短简介（约百字） */
    intro?: string;
    /** 长简介（可达数千字，含换行） */
    profile?: string;
}

/** `singer/info` 响应 */
interface IKgSingerInfoResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: IKgSingerInfo | null;
}

/**
 * `singer/song` 响应（外壳与 `search/song` 一致：`data.total` + `data.info`）。
 *
 * 每条曲目就是普通的 `IKgSong`：没有 `singername`，歌名/歌手在 `filename`
 * （`"周杰伦 - 发如雪"`），专辑名/封面在 `album_name` + `trans_param.union_cover`
 * —— 所以能直接复用 `mapSong(raw, albumMetaOfSearchItem(raw))`。
 */
interface IKgSingerSongResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: { total?: number; info?: IKgSong[] } | null;
}

/** `/api/v3/singer/album` 的一个条目（**歌手页专辑列表**） */
interface IKgSingerAlbum {
    albumid?: number | string;
    albumname?: string;
    singername?: string;
    /** 曲目数（本接口**直接可用**） */
    songcount?: number;
    /** 发行时间，形如 `2026-03-25 00:00:00` */
    publishtime?: string;
    /** 封面模板（`{size}` 占位符） */
    imgurl?: string;
}

/** `singer/album` 响应 */
interface IKgSingerAlbumResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: { total?: number; info?: IKgSingerAlbum[] } | null;
}

/**
 * 榜单详情（`/api/v3/rank/song`）的 `pagesize` 上限。
 *
 * 实测 `pagesize=500` 生效（TOP500 榜正好 500 首一次拿全）。这是**分页大小**，
 * 与 `KG_RANK_PAGE_SIZE`（feed 用的 100）不是一个东西：feed 只要前 N 首，
 * 榜单详情要的是全量。
 */
export const KG_TOPLIST_PAGE_SIZE = 500;

/** 榜单详情分页硬上限（500 × 4 = 2000 首）：防止 `total` 异常时死循环 */
export const KG_TOPLIST_MAX_PAGES = 4;

/**
 * 榜单封面尺寸占位符替换值。
 *
 * 与歌单不同，榜单/专辑图模板的 `{size}` 用 **480**（`album_sizable_cover` 走的是
 * `stdmusic/{size}` 这套模板；不替换就是死链，替换成 240 也能出图但榜单页是**大图**，
 * 用 480 更清楚）。
 */
export const KG_TOPLIST_COVER_SIZE = 480;

/** `m.kugou.com/rank/list?json=true` 响应 */
interface IKgRankListResponse {
    rank?: {
        total?: number;
        list?: IKgRankBrief[];
    } | null;
}

/**
 * `rank/list` 里的一个榜单。
 *
 * ⚠️ 两个编号：**`rankid` 才是详情接口要的那个**（`/api/v3/rank/song?rankid=`），
 * 同项里的 `id` 是另一套自增编号，拿它去打详情接口打不开（返回空 `info`）。
 */
interface IKgRankBrief {
    rankid?: number | string;
    /** ❌ 不是详情接口的参数，见上方说明 */
    id?: number | string;
    rankname?: string;
    /** 榜单大图（`stdmusic/{size}` 模板） */
    album_img_9?: string;
    /** 榜单图标（`mcommon/{size}` 模板，尺寸很小，不适合当封面） */
    img_9?: string;
    /** 榜单说明（多行 `\r\n`，自带「更新频率：…」） */
    intro?: string;
    /** 更新频率文案（如「每天」「工作日」） */
    update_frequency?: string;
    play_times?: number;
}

/**
 * `/api/v3/rank/song` 里的一首歌。
 *
 * 与 `special/song` 的 42 字段**不同**：这里**有** `songname` / `authors` / `album_sizable_cover`，
 * 所以不需要 `splitFilename` 那套猜测，也不要走 `album/info` 二次补全
 * （榜单一次 500 首 → 补全就是 500 次请求，不可接受）。
 *
 * ⚠️ 仍然**没有专辑名**（只有 `album_id`），所以 `album` 必须留 `undefined`。
 */
interface IKgRankSong {
    /** 歌曲 id（播放/歌词/封面三件套的缓存键） */
    hash?: string;
    songname?: string;
    /** 歌手数组（多人时逐个列出） */
    authors?: Array<{ author_name?: string }>;
    /** 秒 */
    duration?: number;
    album_id?: number | string;
    /** 专辑封面模板（`stdmusic/{size}`，**必须替换 `{size}`**） */
    album_sizable_cover?: string;
    [key: string]: unknown;
}

/** `/api/v3/rank/song` 响应（外壳与 `special/song` 一致：`status` + `data.total` + `data.info`） */
interface IKgRankSongResponse {
    status?: number;
    errcode?: number;
    error?: string;
    data?: { total?: number; info?: IKgRankSong[] } | null;
}

/**
 * `cloudlist.service.kugou.com/v7/get_all_list` 返回的一条账号歌单。
 *
 * 字段名与歌单广场（`plist/index`）完全不同：`listid` + `name` + `count`，
 * 且「我喜欢」靠 `global_collection_id` 的 `*_2_0` 后缀识别（见
 * {@link isKgLikedCollection}）。2026-11-17 真网络实测 5 条账号歌单。
 */
export interface IKgUserPlaylist {
    listid?: number | string;
    name?: string;
    count?: number | string;
    pic?: string;
    list_create_username?: string;
    global_collection_id?: string;
    play_count?: number | string;
    [key: string]: unknown;
}

/** `get_all_list` 响应外壳 */
interface IKgUserPlaylistResponse {
    status?: number;
    error_code?: number;
    data?: { info?: IKgCloudListItem[] } | null;
}

/**
 * 云列表（`get_all_list`）里的一条**专辑类**条目。
 *
 * 真网络实测（2026-11-18，登录账号）：`get_all_list` 的 `type` 是「要哪一类云列表」：
 *
 * | `type` | 返回 |
 * | --- | --- |
 * | 1 | 收藏的「专辑类合集」4 条：**包含 1 条没有 `musiclib_id` 的官方合集**（`source:1`），它过不了 `album/info`，不能当专辑用 |
 * | 2 | 收藏/创建歌单 + 若干专辑类条目（原有 `playlists` / `liked` 用它） |
 * | 3 | 只有计数汇总对象，**计数实测全为 0**（不可信，别拿它判空） |
 * | 5 | **收藏的专辑** 3 条：全部是 `type:1` + `source:2` + 有 `musiclib_id`，逐个被 `album/info` 反查命中 |
 *
 * 所以「收藏的专辑」用 `type=5`，id 取 `musiclib_id`（缺省回落 `list_create_listid`）。
 */
export interface IKgCloudListItem extends IKgUserPlaylist {
    /** 音乐库专辑 id —— `api/v3/album/info?albumid=` 唯一认的 id */
    musiclib_id?: number | string;
    /** 条目类型：0 = 歌单 / 1 = 专辑类 */
    type?: number;
    /** 来源：1 = 官方 / 唱片公司合集（**没有** `musiclib_id`），2 = 音乐库专辑 */
    source?: number;
    /** 专辑类条目的歌手数组（多人逐个列出） */
    authors?: Array<{ author_name?: string; author_id?: number }> | null;
}

/** 适配器依赖（在通用依赖之上加 kg 专属的可调参数，主要给单测用） */export interface IKgAdapterDeps extends IAdapterDeps {
    /** 单页曲目数（默认 `KG_SONG_PAGE_SIZE` = 300） */
    songPageSize?: number;
    /** 是否补全专辑名/封面（默认 true） */
    enrichAlbums?: boolean;
    /** 专辑补全最大查询数（默认 `KG_MAX_ALBUM_LOOKUPS` = 200） */
    maxAlbumLookups?: number;
}

/*
 * T41 已把 `kg` 并入 `SheetPlatform`（`"wy" | "tx" | "kg" | "kw"`），
 * 所以这里原先那句 `const KG_PLATFORM = "kg" as IRemoteSong["platform"]` 的**类型断言已经可以去掉**，
 * 直接写字面量 `"kg"` 就能通过类型检查。留着这段注释是为了让后来人知道：
 * **别再为了「绕开窄联合」加 cast** —— 如果哪天又编译不过，说明枚举被收回去了，该找架构师而不是加 `as`。
 */

/** `http://` → `https://`（Electron 渲染进程会拦混合内容） */
function toHttps(url?: string | null): string | undefined {
    const trimmed = typeof url === "string" ? url.trim() : "";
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

/**
 * 把 `imgurl` 模板里的 `{size}` 占位符换成实际尺寸，并 https 化。
 *
 * @param imgurl 模板地址（形如 `http://imge.kugou.com/stdmusic/{size}/20260101/xxx.jpg`）
 * @param size 尺寸（默认 240）
 */
function coverFromTemplate(imgurl?: string | null, size = KG_COVER_SIZE): string | undefined {
    const trimmed = typeof imgurl === "string" ? imgurl.trim() : "";
    if (!trimmed) {
        return undefined;
    }
    return toHttps(trimmed.replace(/\{size\}/gi, String(size)));
}

/**
 * 数值字段归一：非有限值一律 `undefined`（**不给 `NaN`，也不瞎填 0**）。
 *
 * @param value 原始值（可能是字符串 / null / NaN）
 */
function toFiniteNumber(value: unknown): number | undefined {
    if (value === null || value === undefined || value === "") {
        return undefined;
    }
    const numeric = typeof value === "number" ? value : Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
}

/**
 * **歌曲搜索**的单页条数（只有一个合法值：30）。
 *
 * `search/song` 的 `pagesize` 硬顶 30，传多了会被**静默裁到 30**（不是报错），
 * 所以这里不做「按调用方需求缩放」，直接给常量 —— 免得调用方以为「传 60 能拿 60 条」。
 *
 * @returns 单页条数
 */
function clampSearchLimit(): number {
    return KG_SEARCH_PAGE_SIZE;
}

/**
 * **专辑 / 歌单搜索**的单页条数：缺省 30，钳到 `[1, KG_SEARCH_PAGE_SIZE]`。
 *
 * `search/album` 与 `search/special` 的 `pagesize` 同样是**硬顶 30**
 * （传 50 / 100 会被静默裁到 30），所以这里只能往下钳、不能放大 ——
 * 与歌曲搜索的 {@link clampSearchLimit} 同口径，只是允许调用方要得更少。
 *
 * @param limit 调用方期望条数（可缺省）
 * @returns 实际请求条数
 */
function clampBriefSearchLimit(limit?: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : KG_SEARCH_PAGE_SIZE;
    return Math.max(1, Math.min(numeric, KG_SEARCH_PAGE_SIZE));
}

/**
 * 页码归一：**一律 1-based**，并钳到 `[1, KG_SQUARE_MAX_PAGES]`。
 *
 * @param page 原始页码
 */
function normalizeSquarePage(page?: number): number {
    const numeric = typeof page === "number" && Number.isFinite(page) ? Math.floor(page) : 1;
    if (numeric <= 0) {
        return 1;
    }
    return Math.min(numeric, KG_SQUARE_MAX_PAGES);
}

/** `plist/index` 的一条 → `IRemoteSheetBrief` */
function mapSquareSheet(raw: IKgSquareSheet): IRemoteSheetBrief {
    return {
        platform: "kg",
        id: raw?.specialid != null ? String(raw.specialid) : "",
        title: typeof raw?.specialname === "string" ? raw.specialname : "",
        // `{size}` 必须替换，否则就是坏链（酷狗的图片模板不做兜底）
        artwork: coverFromTemplate(raw?.imgurl),
        creator:
            typeof raw?.username === "string" && raw.username.trim()
                ? raw.username.trim()
                : undefined,
        description: typeof raw?.intro === "string" && raw.intro.trim() ? raw.intro.trim() : undefined,
        songCount: toFiniteNumber(raw?.songcount),
        playCount: toFiniteNumber(raw?.playcount),
    };
}

/**
 * `search/album` 的一条 → `IRemoteAlbumBrief`（**不带曲目**，点开再走 `getAlbumDetail`）。
 *
 * 空壳（缺 `albumid` / 缺 `albumname`）原样保留空串，由调用方统一剔除 ——
 * 映射函数不做「静默丢数据」这类决策，便于单测逐字段断言。
 *
 * @param raw `search/album` 的 `data.info[]` 条目
 */
function mapSearchAlbum(raw: IKgSearchAlbum): IRemoteAlbumBrief {
    const artist =
        typeof raw?.singername === "string" && raw.singername.trim() ? raw.singername.trim() : undefined;
    return {
        platform: "kg",
        id: raw?.albumid != null ? String(raw.albumid) : "",
        title: typeof raw?.albumname === "string" ? raw.albumname : "",
        artist,
        artwork: coverFromTemplate(raw?.imgurl),
        // ⚠️ 曲目数只能取搜索条目自带的 `songcount`（`album/info` 恒 0）
        songCount: toFiniteNumber(raw?.songcount),
    };
}

/**
 * 歌手 id 归一：**只认纯数字 `singerid`**。
 *
 * 酷狗四个歌手接口（`singer/info` / `singer/song` / `singer/album` /
 * `search/singer`）一律只吃数字 `singerid`（周杰伦 = `3520`），传 `kg::3520`
 * 这种带前缀的写法时接口回 `status: 0` + 空 `data` —— 不抛错、**看起来像「这个歌手没有资料」**，
 * 排查起来极难（页面只显示「没有拿到这个歌手的资料」）。
 *
 * 宿主的 id 在各层之间会换形态：搜索结果给的是裸 `singerid`，
 * 而 Folia 侧是 `artist:kg:id:<singerid>`（`provider-search.ts` 的 `artistIdRef`）。
 * 目前每条链路都会自己拆一次前缀，但它们**没有一处是强制契约** —— 任何一次
 * 漏拆都会静默变成空页面，所以这里在适配器入口再收一次口子：
 *
 * - `3520` → `3520`
 * - `kg::3520` / `kg:3520` → `3520`
 * - `artist:kg:id:3520` → `3520`
 * - URL 编码过的 `artist%3Akg%3Aid%3A3520` → `3520`
 * - 拆不出数字（例如误把歌手名传进来）→ 空串，调用方按「id 为空」降级
 *
 * 不做「宽松猜测」（比如从任意字符串里抠数字）：`artist:kg:id:` 之外的输入
 * 一旦被猜错，用户就会进到别人的歌手页，比空页更糟。
 *
 * @param raw 任意形态的歌手 id（可空）
 * @returns 纯数字 singerid；认不出来时为空串
 */
export function normalizeKgArtistId(raw?: string | null): string {
    let text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
        return "";
    }
    // `artist%3Akg%3Aid%3A3520` 这类被编码过一次的形态
    if (text.includes("%3A") || text.includes("%3a")) {
        try {
            text = decodeURIComponent(text).trim();
        } catch {
            return "";
        }
    }
    if (/^\d+$/.test(text)) {
        return text;
    }
    // `kg::3520` / `kg:3520` / `artist:kg:id:3520` → 取最后一段
    const tail = text.split(":").pop()?.trim() ?? "";
    return /^\d+$/.test(tail) ? tail : "";
}

/** 带名字的歌手 id 形态前缀（`artist:<platform>:name:<编码名字>`） */
const KG_ARTIST_NAME_REF = /^artist:[^:]+:name:(.+)$/i;

/**
 * 拆「只有名字」的歌手 id（`artist:kg:name:%E5%91%A8%E6%9D%B0%E4%BC%A6`）。
 *
 * ## 为什么只认这一个形态，不认裸名字
 *
 * 裸名字（`"周杰伦"`）可能是**任何东西**：用户手输的搜索词、脏数据、别人的别名。
 * 猜错就会进到别人的歌手页，比空页更糟 —— 所以 `normalizeKgArtistId` 对它明确返回空串。
 * 而 `artist:<platform>:name:<...>` 是宿主/Folia 约定的**歌手 id**，语义确定，
 * 可以在 kg 侧做一次「精确同名」反查把它救成 `singerid`（见 `findArtistIdByName`）。
 *
 * 只解一层：`%3A` 形态先整体解码（与 `normalizeKgArtistId` 同一套），name 段再解一次。
 *
 * @param raw 任意形态的歌手 id（可空）
 * @returns 名字；不是 `name` 形态 / 解不出来时为空串
 */
export function parseKgArtistName(raw?: string | null): string {
    let text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
        return "";
    }
    if (text.includes("%3A") || text.includes("%3a")) {
        try {
            text = decodeURIComponent(text).trim();
        } catch {
            return "";
        }
    }
    const matched = KG_ARTIST_NAME_REF.exec(text);
    if (!matched) {
        return "";
    }
    let name = matched[1].trim();
    try {
        name = decodeURIComponent(name).trim();
    } catch {
        // 已经是明文（例如整体解码时把 `%E5…` 一起解掉了）→ 原样用
    }
    return name;
}

/**
 * 歌手搜索条数：缺省 5，钳到 `[1, KG_ARTIST_SEARCH_PAGE_SIZE]`。
 *
 * 平台一次固定只给 10 条（见 `KG_ARTIST_SEARCH_PAGE_SIZE`），所以这里只能往下钳；
 * 非法值（0 / 负数 / NaN）一律落回契约缺省的 5，而不是变成「一条都不给」。
 *
 * @param limit 调用方期望条数（可缺省）
 * @returns 实际返回条数上限
 */
function clampArtistSearchLimit(limit?: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit)
            ? Math.floor(limit)
            : KG_ARTIST_SEARCH_DEFAULT_LIMIT;
    if (numeric <= 0) {
        return KG_ARTIST_SEARCH_DEFAULT_LIMIT;
    }
    return Math.min(numeric, KG_ARTIST_SEARCH_PAGE_SIZE);
}

/**
 * 歌手歌曲单页条数：缺省 100，钳到 `[1, 100]`。
 *
 * @param limit 调用方期望条数（可缺省）
 */
function clampArtistSongLimit(limit?: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit)
            ? Math.floor(limit)
            : KG_ARTIST_SONG_DEFAULT_LIMIT;
    if (numeric <= 0) {
        return KG_ARTIST_SONG_DEFAULT_LIMIT;
    }
    return Math.min(numeric, KG_ARTIST_SONG_MAX_LIMIT);
}

/**
 * 歌手专辑列表条数：缺省 50，钳到 `[1, 100]`。
 *
 * @param limit 调用方期望条数（可缺省）
 */
function clampArtistAlbumLimit(limit?: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit)
            ? Math.floor(limit)
            : KG_ARTIST_ALBUM_DEFAULT_LIMIT;
    if (numeric <= 0) {
        return KG_ARTIST_ALBUM_DEFAULT_LIMIT;
    }
    return Math.min(numeric, KG_ARTIST_ALBUM_MAX_LIMIT);
}

/**
 * 页码归一：**一律 1-based**（非法值落回 1）。
 *
 * `singer/song` 的 `page` 实测正常分页（第 1/2 页零重复），所以不做页码上限钳制。
 *
 * @param page 原始页码
 */
function normalizeArtistPage(page?: number): number {
    const numeric = typeof page === "number" && Number.isFinite(page) ? Math.floor(page) : 1;
    return numeric > 0 ? numeric : 1;
}

/**
 * 歌手别名：平台给的是**展示用拼串**（实测周杰伦是空串），按常见分隔符拆开。
 *
 * 拆不开 / 空串 → `undefined`（不产生 `[""]` 这种空别名）。
 *
 * @param alias `singer/info.alias`
 * @returns 去重后的别名列表
 */
function splitKgArtistAlias(alias?: string): string[] | undefined {
    const raw = typeof alias === "string" ? alias.trim() : "";
    if (!raw) {
        return undefined;
    }
    const unique = Array.from(
        new Set(
            raw
                .split(/[/／、,，;；|]/)
                .map((part) => part.trim())
                .filter(Boolean),
        ),
    );
    return unique.length ? unique : undefined;
}

/**
 * 发行时间 → `YYYY-MM-DD`。
 *
 * `singer/album.publishtime` 形如 `2026-03-25 00:00:00`，只取日期部分；
 * 格式对不上时**原样返回**（不猜时区、不 `new Date()`，否则脏值会变成 1970）。
 *
 * @param value 平台原始字符串
 */
function toPublishDate(value?: string): string | undefined {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) {
        return undefined;
    }
    const matched = /^\d{4}-\d{2}-\d{2}/.exec(raw);
    return matched ? matched[0] : raw;
}

/**
 * `search/singer` 的一条 → `IRemoteArtistBrief`。
 *
 * ⚠️ **没有头像**：该接口只回 `singerid` + `singername`（实测），
 * 所以 `avatar` 明确为 `undefined`，由 UI 用占位图 —— **不要**拿 id 拼一个假地址。
 * 歌曲数 / 专辑数同样只有 `singer/info` 有，这里不填。
 *
 * @param raw 歌手搜索条目
 */
function mapArtistBrief(raw: IKgSearchSinger): IRemoteArtistBrief {
    return {
        platform: "kg",
        id: raw?.singerid != null ? String(raw.singerid).trim() : "",
        name: typeof raw?.singername === "string" ? raw.singername.trim() : "",
        avatar: undefined,
    };
}

/**
 * `singer/info` 的详情 → `IRemoteArtistBrief`（**含头像**）。
 *
 * 头像 `imgurl` 是 `{size}` 占位模板，必须过 `coverFromTemplate` 替换，
 * 否则就是一张打不开的坏图。
 *
 * @param info 详情
 * @param fallbackId 平台没回 `singerid` 时用调用传来的 id
 */
function mapSingerBrief(info: IKgSingerInfo, fallbackId: string): IRemoteArtistBrief {
    return {
        platform: "kg",
        id: info?.singerid != null ? String(info.singerid).trim() : fallbackId,
        name: typeof info?.singername === "string" ? info.singername.trim() : "",
        avatar: coverFromTemplate(info?.imgurl, KG_ARTIST_AVATAR_SIZE),
        alias: splitKgArtistAlias(info?.alias),
        songCount: toFiniteNumber(info?.songcount),
        albumCount: toFiniteNumber(info?.albumcount),
    };
}

/**
 * `singer/album` 的一条 → `IRemoteAlbum`（**列表页口径：不带曲目**）。
 *
 * 点进去仍然走 `getAlbumDetail(albumid)`，与专辑搜索卡片同一条链路。
 * 曲目数取本条 `songcount`（本接口**直接可用**，不像 `album/info` 恒 0）。
 *
 * @param raw 歌手专辑条目
 */
function mapSingerAlbum(raw: IKgSingerAlbum): IRemoteAlbum {
    const artist =
        typeof raw?.singername === "string" && raw.singername.trim()
            ? raw.singername.trim()
            : undefined;
    return {
        platform: "kg",
        id: raw?.albumid != null ? String(raw.albumid).trim() : "",
        title: typeof raw?.albumname === "string" ? raw.albumname.trim() : "",
        artist,
        artwork: coverFromTemplate(raw?.imgurl),
        publishDate: toPublishDate(raw?.publishtime),
        songs: [],
        total: toFiniteNumber(raw?.songcount),
    };
}

/**
 * 酷狗「我喜欢」歌单的**行级 id 口径**（写操作的关键，事故复盘见下）。
 *
 * ## `fileid` 是「歌单内的行号」，不是歌曲 id
 *
 * 酷狗的 `playlist_tracks_del` 收的是 `fileids` —— 这个 id **属于某一个歌单**：
 * 同一首歌在不同歌单里的 `fileid` 完全不同。拿别的歌单的 `fileid` 去删，
 * 删掉的是**那个位置上的另一首歌**（Folia `kugouProvider.ts:1716-1730` 的事故复盘）。
 *
 * 所以删除的唯一合法路径是：**先读「我喜欢」歌单本身**，在里面按 `hash` 找到目标那一行，
 * 再拿它的 `fileid` 去删。本文件的 `findLikedRow` 就是干这个的。
 */
const KG_LIKED_PAGE_SIZE = 300;

/** 「我喜欢」最多读多少首（保护上限，不是业务上限） */
const KG_LIKED_DEFAULT_LIMIT = 3000;

/** `user_playlist` 分页上限（真实账号的云歌单不会超过 5 × 100） */
const KG_USER_PLAYLIST_MAX_PAGES = 5;

/**
 * 是否是酷狗账号的「我喜欢」系统歌单。
 *
 * 真网络实测（2026-11-17）：账号歌单列表里「我喜欢」的
 * `global_collection_id` 形如 `collection_3_2576239304_2_0`，
 * 倒数第二段 `2` + 末段 `0` 是它区别于普通收藏歌单的稳定标记。
 * 名称兜底只认**完全相等**的「我喜欢」，不认「我喜欢的歌单」这类普通自建歌单。
 *
 * @param raw 账号歌单
 * @returns 是否「我喜欢」
 */
export function isKgLikedCollection(raw: IKgUserPlaylist): boolean {
    const id = typeof raw?.global_collection_id === "string" ? raw.global_collection_id.trim() : "";
    if (/^collection_.*_2_0$/i.test(id)) {
        return true;
    }
    return typeof raw?.name === "string" && raw.name.trim() === "我喜欢";
}

/** 账号歌单 → `IRemoteSheetBrief`（`id` 用 `listid`，可直接拼歌单详情路由） */
export function mapKgUserPlaylist(raw: IKgUserPlaylist): IRemoteSheetBrief | null {
    const id = raw?.listid != null ? String(raw.listid).trim() : "";
    const title = typeof raw?.name === "string" ? raw.name.trim() : "";
    if (!id || !title) {
        return null;
    }
    return {
        platform: "kg",
        id,
        title,
        artwork: coverFromTemplate(raw.pic),
        creator:
            typeof raw?.list_create_username === "string" && raw.list_create_username.trim()
                ? raw.list_create_username.trim()
                : undefined,
        songCount: toFiniteNumber(raw.count),
        playCount: toFiniteNumber(raw.play_count),
    };
}

/**
 * 账号「收藏的专辑」的一条 → `IRemoteAlbumBrief`（纯函数，单测覆盖）。
 *
 * ## id 只认 `musiclib_id`
 *
 * `api/v3/album/info?albumid=` 与 `api/v3/album/song?albumid=` **实测**都认
 * `musiclib_id`（真网络：3 张收藏专辑 → 6 / 6 / 10 首全部取到）。
 *
 * `list_create_listid` 故意**不做回落**：它是「用户收藏列表」自己的 id，与专辑 id
 * 不是同一个 id 空间，未经实测（也没有可实测的样本）。拿它去 `album/song` 大概率
 * 返回空曲目 —— 卡片能点开、进去是空页，比「这张不展示」更糟。缺 `musiclib_id`
 * 的条目（自建 / 官方合集）一律返回 null，由 {@link getAccountAlbums} 记数后丢弃。
 *
 * @param raw 云列表（`type=5`）的一条
 * @returns 专辑摘要；缺 `musiclib_id` / 缺名时 null
 */
export function mapKgUserAlbum(raw: IKgCloudListItem): IRemoteAlbumBrief | null {
    const rawId = raw?.musiclib_id;
    const id = rawId != null ? String(rawId).trim() : "";
    const title = typeof raw?.name === "string" ? raw.name.trim() : "";
    if (!id || !title) {
        return null;
    }
    const seen = new Set<string>();
    const artists: string[] = [];
    for (const author of raw?.authors ?? []) {
        const name = typeof author?.author_name === "string" ? author.author_name.trim() : "";
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        artists.push(name);
    }
    return {
        platform: "kg",
        id,
        title,
        // `pic` 是 `stdmusic/{size}` 模板，必须替换 `{size}` 才能用
        artwork: coverFromTemplate(raw.pic),
        artist: artists.length ? artists.join("/") : undefined,
        songCount: toFiniteNumber(raw.count),
    };
}

/**
 * 云列表（`type=2`）里的一条**是不是真歌单**。
 *
 * 真网络实测（2026-11-18，登录账号 9 条）：`type=2` 的返回是**混装**的 ——
 *
 * | `type` | `source` | `musiclib_id` | 是什么 | 能当歌单播吗 |
 * | --- | --- | --- | --- | --- |
 * | 0 | 1 | — | 默认收藏 / 我喜欢 / 自建 / 收藏 | ✅（`v4/get_list_all_file` 可读） |
 * | 1 | 1 | 无 | 官方「合集」（如《黑神话:悟空》原声带 OST，声明 50 首） | ❌ 曲目接口回 `total:0` |
 * | 1 | 2 | 有 | **音乐库专辑** | ❌ 该走专辑接口，不是歌单 |
 *
 * 后两类塞进「收藏歌单」就是坏卡：点开必然空页（正是用户报的「所有收藏歌单点进去
 * 都是空」的一部分）。专辑类条目已由 `getAccountAlbums(type=5)` 单独出卡，这里只放
 * 真歌单，避免同一张专辑在两个区各出现一次。
 *
 * @param raw 云列表条目
 * @returns 是否可作为歌单展示
 */
export function isKgPlaylistEntry(raw: IKgUserPlaylist): boolean {
    return Number(raw?.type ?? 0) !== 1;
}

/**
 * 把账号歌单列表收敛成 `liked` / `playlists` 两类（纯函数，单测覆盖）。
 *
 * 归并口径：平台自带「我喜欢」→ `liked`；其余（默认收藏 + 自建 + 收藏）→ `playlists`，
 * 两边互斥，避免首页「收藏歌单」区出现两张同名卡。`type=1` 的专辑/官方合集被剔除
 * （见 {@link isKgPlaylistEntry}）。
 *
 * @param list 原始列表
 * @param kind 目标分类
 * @param limit 条数上限
 * @returns 歌单摘要数组
 */
export function pickKgUserPlaylists(
    list: readonly IKgUserPlaylist[] | null | undefined,
    kind: "liked" | "playlists",
    limit = 30,
): IRemoteSheetBrief[] {
    if (!Array.isArray(list)) {
        return [];
    }
    const safeLimit = Math.max(1, Math.floor(limit) || 30);
    const items: IRemoteSheetBrief[] = [];
    for (const raw of list) {
        if (!isKgPlaylistEntry(raw)) {
            continue;
        }
        const liked = isKgLikedCollection(raw);
        if ((kind === "liked") !== liked) {
            continue;
        }
        const sheet = mapKgUserPlaylist(raw);
        if (sheet) {
            items.push(sheet);
        }
    }
    return items.slice(0, safeLimit);
}

/** 秒数归一（kg 的 `duration` 本身就是秒；非法值 0） */
function toSeconds(value?: number): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return 0;
    }
    return Math.round(value);
}

/**
 * 切分 `filename`（`"歌手 - 歌名"`）—— **方案 ②**。
 *
 * 规则：
 * 1. 只在**第一个** `" - "` 处切一刀，后半段整段当歌名（歌名里再出现 `" - "` 不动它）；
 * 2. 若后半段整段是「版本标记」（`Live` / `伴奏` / `Remix` / `(伴奏)` 这类），说明这一刀切错了
 *    —— 它描述的是歌名而不是歌手，把整串还给歌名、歌手留空；
 * 3. 没有分隔符（kg 里纯音乐/纯歌名的 `filename`）→ 整串当歌名。
 *
 * 为什么不做「一歌一请求」去调 `song/info` 拿准确字段：174 首要 174 次请求，
 * 为了极少数的歧义歌名不值。真切错了用户手动改一首，比拖慢整个歌单加载好。
 *
 * @param filename kg 的 `filename` 字段
 */
export function splitFilename(filename: string): { artist: string; title: string } {
    const text = String(filename ?? "")
        .replace(/\s+/g, " ")
        .trim();
    if (!text) {
        return { artist: "", title: "" };
    }

    const index = text.indexOf(ARTIST_SEPARATOR);
    if (index <= 0) {
        return { artist: "", title: text };
    }

    const head = text.slice(0, index).trim();
    const tail = text.slice(index + ARTIST_SEPARATOR.length).trim();
    if (!head || !tail) {
        return { artist: head, title: tail || head };
    }

    // 后半段是版本标记，或整段都在括号里（`"晴天 - (Live)"`）→ 是附注，不是歌手
    const tailIsAnnotation = Boolean(VERSION_MARKER.test(tail)) || stripBracketed(tail).trim() === "";
    if (tailIsAnnotation) {
        return { artist: "", title: text };
    }

    return { artist: head, title: tail };
}

/** 去重键：`hash` 优先，退化到 `album_audio_id` / `audio_id` */
function songKey(song: IKgSong): string {
    const hash = typeof song.hash === "string" ? song.hash.trim().toLowerCase() : "";
    if (hash) {
        return `hash:${hash}`;
    }
    for (const field of ["album_audio_id", "audio_id"] as const) {
        const value = song[field];
        if (value != null && String(value) !== "0" && String(value) !== "") {
            return `${field}:${String(value)}`;
        }
    }
    return "";
}

/**
 * 专辑 id 归一（`0`/空视为无）。
 *
 * 参数收窄成「只要有 `album_id`」：歌单的 `IKgSong` 与榜单的 `IKgRankSong`
 * 是两套字段集合，但这一列含义相同，共用同一份归一逻辑。
 *
 * @param song 含 `album_id` 的原始条目
 */
function albumIdOf(song: { album_id?: number | string }): string | undefined {
    const value = song.album_id;
    if (value == null) {
        return undefined;
    }
    const text = String(value).trim();
    return text && text !== "0" ? text : undefined;
}

/**
 * 歌曲 → `IRemoteSong`（**歌单 / 搜索共用同一套映射**）。
 *
 * ## 歌名与歌手的两种来源（别只留一条）
 * 1. **搜索/榜单类接口**直接给 `songname` / `singername` —— 优先用它们：
 *    `songname` 是平台标注的权威歌名，`filename` 则是 `歌手 - 歌名` 拼串，
 *    切出来会带上 `(Live)` 之类的后缀歧义；
 * 2. **歌单接口**（`special/song`）没有这两个字段，退回 `splitFilename`，
 *    **行为与改造前完全一致**（歌单那条链路一个字都没动）。
 *
 * @param raw 原始歌曲
 * @param albumMeta 专辑补全结果（可选；搜索接口自带 `album_name` / `union_cover` 时由调用方直接传入）
 */
function mapSong(raw: IKgSong, albumMeta?: IKgAlbumMeta): IRemoteSong {
    const explicitTitle = typeof raw.songname === "string" ? raw.songname.trim() : "";
    const explicitArtist = typeof raw.singername === "string" ? raw.singername.trim() : "";
    const { artist, title } = explicitTitle
        ? { artist: explicitArtist, title: explicitTitle }
        : splitFilename(String(raw.filename ?? ""));
    const albumId = albumIdOf(raw);
    return {
        platform: "kg",
        // 播放/歌词/封面三件套的缓存键就是 hash（落雪脚本用 hash ?? songmid ?? id 取值）
        id: typeof raw.hash === "string" ? raw.hash.trim() : "",
        title: title || String(raw.filename ?? ""),
        artist,
        artists: artist ? [artist] : [],
        duration: toSeconds(raw.duration),
        album: albumMeta?.album,
        albumId,
        artwork: albumMeta?.artwork,
        $raw: raw,
    };
}

/**
 * 「库曲目」（`pubsongs` / `v4/get_list_all_file`）→ `IRemoteSong`。
 *
 * ## 与 `mapSong` 的差异（不要合并成一份）
 *
 * | 字段 | `special/song`（`mapSong`） | 库曲目（本函数） |
 * | --- | --- | --- |
 * | 歌名/歌手 | `filename` = `"歌手 - 歌名"` | `name` = `"歌手 - 歌名[.mp3]"` + `singerinfo[]` |
 * | 专辑名 | **没有**，要 `album/info` 补 | `albuminfo.name` 自带 |
 * | 封面 | **没有**，要 `album/info` 补 | `cover` 模板自带 |
 * | 时长 | `duration`（**秒**） | `timelen`（**毫秒**） |
 *
 * 统一套用 `mapSong` 会得到「标题带 `.mp3`、专辑/封面全空」的半坏数据 ——
 * 这正是旧版只能靠 200 次 `album/info` 补全的原因。
 *
 * @param raw 库曲目原始条目
 * @returns 统一歌曲；没有 `hash` 时返回 `null`（不能播放也不能落库）
 */
function mapLibrarySong(raw: IKgLibrarySong): IRemoteSong | null {
    const id = typeof raw.hash === "string" ? raw.hash.trim() : "";
    if (!id) {
        return null;
    }
    // `name` 可能带扩展名（`v4` 接口实测 "李荣浩 - 模特.mp3"，`pubsongs` 无扩展名）
    const name = String(raw.name ?? "").replace(/\.(mp3|flac|m4a|ape|ogg|wav)$/i, "").trim();
    const { artist, title } = splitFilename(name);
    // `splitFilename` 认不出「歌手 - 歌名」时（少数条目只有歌名），用 `singerinfo` 兜歌手
    const singerNames: string[] = [];
    for (const singer of raw.singerinfo ?? []) {
        const singerName = typeof singer?.name === "string" ? singer.name.trim() : "";
        if (singerName && !singerNames.includes(singerName)) {
            singerNames.push(singerName);
        }
    }
    const resolvedArtist = artist || singerNames.join("/");
    const albumMeta = raw.albuminfo;
    const albumName =
        typeof albumMeta?.name === "string" && albumMeta.name.trim() ? albumMeta.name.trim() : undefined;
    const albumIdValue = albumMeta?.id ?? raw.album_id;
    return {
        platform: "kg",
        id,
        title: title || name,
        artist: resolvedArtist,
        artists: resolvedArtist ? resolvedArtist.split("/") : [],
        // `timelen` 是毫秒（实测 268000 → 4:28）
        duration: typeof raw.timelen === "number" && raw.timelen > 0 ? Math.round(raw.timelen / 1000) : 0,
        album: albumName,
        albumId:
            albumIdValue != null && String(albumIdValue) !== "0" ? String(albumIdValue) : undefined,
        artwork: coverFromTemplate(raw.cover),
        $raw: raw,
    };
}

/**
 * 把「每日推荐」的字段名对齐到 `mapSong` 的口径。
 *
 * @param raw 日推原始歌曲
 * @returns `mapSong` 能直接吃的对象
 */
function normalizeDailySong(raw: IKgDailySong): IKgSong {
    const singerFromInfo = Array.isArray(raw.singerinfo)
        ? raw.singerinfo
              .map((item) => (typeof item?.name === "string" ? item.name.trim() : ""))
              .filter(Boolean)
              .join("、")
        : "";
    const explicitArtist =
        typeof raw.author_name === "string" && raw.author_name.trim()
            ? raw.author_name.trim()
            : singerFromInfo;

    return {
        ...raw,
        singername: raw.singername || explicitArtist,
        duration:
            typeof raw.duration === "number"
                ? raw.duration
                : typeof raw.time_length === "number"
                  ? raw.time_length
                  : undefined,
    };
}

/**
 * 从 cookie 串里取一个键（`token=xxx; userid=123`）。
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

/**
 * 酷狗 Android 版签名：`MD5(盐 + 按 key 排序的 k=v 串 + body + 盐)`。
 *
 * ⚠️ `params` 必须是**实际发送的全部参数**（含 `dfid/mid/uuid/appid/clientver/
 * clienttime/token/userid/platform`），少一个平台就回 `status:0 参数错误`。
 *
 * @param params 参与签名的参数（不含 `signature`）
 * @param data 请求体原文（**必须与发送的字节完全一致**）
 * @returns 32 位小写 md5
 */
function signKgAndroid(params: Record<string, string>, data: string): string {
    const sorted = Object.keys(params)
        .sort()
        .map((key) => `${key}=${params[key]}`)
        .join("");
    return createHash("md5").update(`${KG_ANDROID_SALT}${sorted}${data}${KG_ANDROID_SALT}`).digest("hex");
}

/**
 * 搜索条目自带的专辑信息 → `IKgAlbumMeta`。
 *
 * 搜索接口每首都带 `album_name`，且 `trans_param.union_cover` 是可直接用的封面模板
 * （`{size}` 占位符交给 `coverFromTemplate`）—— 也就是说**搜索结果的封面大多不用二次请求**。
 *
 * @param raw 搜索条目
 * @returns 专辑元信息；两项都拿不到时返回 `undefined`
 */
function albumMetaOfSearchItem(raw: IKgSong): IKgAlbumMeta | undefined {
    const album = typeof raw.album_name === "string" && raw.album_name.trim()
        ? raw.album_name.trim()
        : undefined;
    const artwork = coverFromTemplate(raw.trans_param?.union_cover);
    if (!album && !artwork) {
        return undefined;
    }
    return { album, artwork };
}

/**
 * `rank/list` 的一条 → `IRemoteSheet`（**`songs` 为空**）。
 *
 * 口径：
 * - `id` 用 **`rankid`**（详情接口的参数），**不用** `id` —— 见 `IKgRankBrief`；
 * - 封面用 `album_img_9`（大图模板），缺失回退 `img_9`，两者都要把 `{size}` 换成 480；
 * - `description` 用 `intro`（多行文本，自带更新频率说明），没有 `update_frequency` 时
 *   不额外拼接 —— 只有一个词的「每天」当简介没有信息量。
 *
 * @param raw 榜单列表项
 */
function mapRankBrief(raw: IKgRankBrief): IRemoteSheet {
    return {
        platform: "kg",
        id: raw?.rankid != null ? String(raw.rankid).trim() : "",
        title: typeof raw?.rankname === "string" ? raw.rankname.trim() : "",
        artwork:
            coverFromTemplate(raw?.album_img_9, KG_TOPLIST_COVER_SIZE) ??
            coverFromTemplate(raw?.img_9, KG_TOPLIST_COVER_SIZE),
        description: typeof raw?.intro === "string" && raw.intro.trim() ? raw.intro.trim() : undefined,
        declaredTotal: 0,
        songCount: 0,
        degraded: false,
        songs: [],
    };
}

/**
 * `/api/v3/rank/song` 的一首歌 → `IRemoteSong`。
 *
 * 与 `mapSong`（歌单）的差异：
 * 1. 歌名/歌手**直接有字段**（`songname` / `authors[]`），不走 `splitFilename` 猜测；
 * 2. 封面用 `album_sizable_cover`（`{size}` → 480），不需要 `album/info` 二次补全；
 * 3. ⚠️ **没有专辑名**，`album` 恒为 `undefined` —— 不许拿歌名/`filename` 去凑。
 *
 * @param raw 榜单曲目
 * @returns 统一歌曲；没有 `hash` 或没有歌名时返回 `null`（既不能播放也不能展示）
 */
function mapRankSong(raw: IKgRankSong): IRemoteSong | null {
    const id = typeof raw.hash === "string" ? raw.hash.trim() : "";
    const title = typeof raw.songname === "string" ? raw.songname.trim() : "";
    if (!id || !title) {
        return null;
    }

    const seen = new Set<string>();
    const artists: string[] = [];
    for (const author of raw.authors ?? []) {
        const name = typeof author?.author_name === "string" ? author.author_name.trim() : "";
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        artists.push(name);
    }

    return {
        platform: "kg",
        id,
        title,
        artist: artists.join("/"),
        artists,
        duration: toSeconds(raw.duration),
        // ⚠️ 接口只给 `album_id`，没有专辑名 —— 留 undefined，不要瞎填
        album: undefined,
        albumId: albumIdOf(raw),
        artwork: coverFromTemplate(raw.album_sizable_cover, KG_TOPLIST_COVER_SIZE),
        $raw: raw,
    };
}

/** 默认请求实现（`platformRequest` 的薄包装，便于单测替换） */const defaultRequest: AdapterRequest = async (options) => {
    const response = await platformRequest<unknown>({
        platform: options.platform,
        url: options.url,
        method: options.method,
        headers: options.headers,
        params: options.params,
        body: options.body,
        parse: options.parse,
        timeoutMs: options.timeoutMs,
        dedupeKey: options.dedupeKey,
        withAuth: options.withAuth,
        autoDowngrade: options.autoDowngrade,
    });
    return {
        data: response.data,
        status: response.status,
        url: response.url,
        rawText: response.rawText,
        verdict: response.verdict,
        elapsedMs: response.elapsedMs,
    } as IAdapterResponse<unknown>;
};

/** 按批并发跑（顺序稳定，便于断言） */
async function runInChunks<T, R>(
    items: readonly T[],
    chunkSize: number,
    worker: (item: T) => Promise<R>,
): Promise<R[]> {
    const results: R[] = [];
    const size = Math.max(1, Math.floor(chunkSize) || 1);
    for (let index = 0; index < items.length; index += size) {
        const chunk = items.slice(index, index + size);
        results.push(...(await Promise.all(chunk.map((item) => worker(item)))));
    }
    return results;
}

/**
 * 创建酷狗适配器。
 *
 * @param deps 依赖注入（单测传假 request / 关掉专辑补全）
 */
export function createKgAdapter(deps: IKgAdapterDeps = {}): IPlatformAdapter {
    const request = deps.request ?? defaultRequest;
    const songPageSize = Math.max(1, Math.floor(deps.songPageSize ?? KG_SONG_PAGE_SIZE));
    const enrichAlbums = deps.enrichAlbums !== false;
    const maxAlbumLookups = Math.max(0, Math.floor(deps.maxAlbumLookups ?? KG_MAX_ALBUM_LOOKUPS));

    /** 专辑元信息缓存（`album_id` → 元信息；跨请求复用，重复导入几乎零成本） */
    const albumCache = new Map<string, IKgAlbumMeta>();

    /**
     * 校验 kg 的 `status`（1 = 成功）。
     *
     * 注意：**HTTP 状态码在这里没有区分力**，成功/参数错/空歌单一律 200。
     */
    function assertKgStatus(
        data: { status?: number; error?: string } | null | undefined,
        response: IAdapterResponse<unknown>,
        context: string,
    ): void {
        if (Number(data?.status) === 1) {
            return;
        }
        throw makeWjError(
            "WJ-2002",
            "酷狗接口返回异常，请稍后再试",
            `${context} | status=${data?.status ?? "(缺失)"} error="${data?.error ?? ""}" | ${response.rawText.slice(0, 200)}`,
        );
    }

    /**
     * 酷狗「每日推荐」（`everyday_song_recommend`）。
     *
     * ## 行为
     * - **匿名也能取 30 首**（实测 `song_list_size: 30`），登录后变成账号个性化；
     * - 请求要带 Android 签名，签名参数里必须有 `token` / `userid`（没登录就是 `0`）；
     * - 任何失败都返回 `[]` —— 日推少一家不该把首页整张卡拖空。
     *
     * ## 为什么不用 `getFeed("daily")` 的旧口径
     * 旧实现直接返回 `[]`，注释写「没有酷狗登录」。现在登录能力有了，而且这个接口
     * 匿名也给 30 首，所以 `getFeed("daily")` 也复用它（见 adapter 里的实现）。
     *
     * @param limit 期望条数（钳到 `[1, 100]`）
     * @returns 映射后的歌曲（按 `hash` 去重）
     */
    async function fetchDailyRecommend(limit: number): Promise<IRemoteSong[]> {
        const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 30));
        try {
            const readCookie = deps.cookieProvider ?? getPlatformHttpConfig().cookieProvider;
            const cookie = readCookie ? await readCookie("kg") : null;
            const token = cookieValue(cookie, "token");
            const userid = cookieValue(cookie, "userid") || "0";
            const platform = "android";
            const bodyText = JSON.stringify({ platform, userid });

            const params: Record<string, string> = {
                dfid: KG_DEVICE.dfid,
                mid: KG_DEVICE.mid,
                uuid: KG_DEVICE.uuid,
                appid: KG_DAILY_APPID,
                clientver: KG_DAILY_CLIENTVER,
                clienttime: String(Math.floor(Date.now() / 1000)),
                platform,
                userid,
            };
            if (token) {
                params.token = token;
            }
            params.signature = signKgAndroid(params, bodyText);

            const response = await request({
                platform: "kg",
                url: KG_DAILY_URL,
                method: "POST",
                headers: {
                    "x-router": "everydayrec.service.kugou.com",
                    dfid: KG_DEVICE.dfid,
                    mid: KG_DEVICE.mid,
                    clienttime: params.clienttime,
                    "Content-Type": "application/json",
                },
                params,
                body: bodyText,
                withAuth: true,
                autoDowngrade: false,
                dedupeKey: `kg:daily:${userid}`,
            });

            if (response.status >= 400) {
                return [];
            }
            const data = response.data as IKgDailyResponse | undefined;
            if (Number(data?.status) !== 1) {
                deps.logger?.warn("kg 每日推荐业务码非 1（返回空）", {
                    status: data?.status,
                    errcode: data?.errcode,
                    error: data?.error,
                });
                return [];
            }

            const list = Array.isArray(data?.data?.song_list) ? data.data.song_list : [];
            const songs: IRemoteSong[] = [];
            const seen = new Set<string>();
            for (const raw of list) {
                if (!raw) {
                    continue;
                }
                const mapped = mapSong(normalizeDailySong(raw), {
                    album: typeof raw.album_name === "string" ? raw.album_name : undefined,
                    artwork: coverFromTemplate(raw.sizable_cover),
                });
                if (!mapped.id || !mapped.title || seen.has(mapped.id)) {
                    continue;
                }
                seen.add(mapped.id);
                songs.push(mapped);
                if (songs.length >= safeLimit) {
                    break;
                }
            }
            return songs;
        } catch (error) {
            deps.logger?.warn("kg 每日推荐请求失败（返回空）", error);
            return [];
        }
    }

    /**
     * 拉当前账号的某类云列表（歌单 / 收藏的专辑）。
     *
     * 接口：`POST http://gateway.kugou.com/v7/get_all_list`（`x-router: cloudlist.service.kugou.com`）。
     * 与 `mobilecdn` 下的公开接口不同，这条**必须走网关 + Android 签名**；2026-11-17
     * 真网络实测：裸打 `mobilecdn/api/v3/special/user` 一律 `Access Deny`，网关签名可用。
     *
     * `token` / `userid` 从 `cookieProvider("kg")` 取（与扫码登录落盘字段一致），
     * 缺任一个就是未登录 —— 不匿名重试（匿名拿不到账号数据，只会掩盖问题）。
     *
     * ⚠️ `params` 里的每个参数都要进**签名**，也必须进**查询串**：签名算的是
     * 「参数排序拼串」，而服务端会用真实的查询串再算一遍 —— 只放 body 不放 query
     * 会被拒成 `error_code:20006`（凭证明明是好的，看起来却像掉线）。
     *
     * @param type 云列表类型（2 = 歌单 / 5 = 收藏的专辑，见 {@link IKgCloudListItem}）
     * @returns `{ needLogin, failed, list }`；失败回空列表 + `failed:true`，不抛
     */
    async function fetchCloudList(type: number): Promise<{
        needLogin: boolean;
        /** 请求失败（网络 / 非 200 / 业务码非 1，且不是「未登录」） */
        failed: boolean;
        list: IKgCloudListItem[];
    }> {
        /** 请求失败：与「账号真没有收藏」区分开（后者是 `{failed:false,list:[]}`） */
        const failedResult = { needLogin: false, failed: true, list: [] as IKgCloudListItem[] };
        try {
            const readCookie = deps.cookieProvider ?? getPlatformHttpConfig().cookieProvider;
            const cookie = readCookie ? await readCookie("kg") : null;
            const token = cookieValue(cookie, "token");
            const userId = cookieValue(cookie, "userid");
            if (!token || !userId) {
                return { needLogin: true, failed: false, list: [] };
            }

            const body = {
                userid: Number(userId),
                token,
                total_ver: 979,
                type,
                page: 1,
                pagesize: 100,
            };
            const bodyText = JSON.stringify(body);
            const params: Record<string, string> = {
                dfid: KG_DEVICE.dfid,
                mid: KG_DEVICE.mid,
                uuid: KG_DEVICE.uuid,
                appid: KG_DAILY_APPID,
                clientver: KG_DAILY_CLIENTVER,
                clienttime: String(Math.floor(Date.now() / 1000)),
                plat: "1",
                userid: userId,
                token,
                type: String(type),
                page: "1",
                pagesize: "100",
            };
            params.signature = signKgAndroid(params, bodyText);

            const response = await request({
                platform: "kg",
                url: "http://gateway.kugou.com/v7/get_all_list",
                method: "POST",
                headers: {
                    "x-router": "cloudlist.service.kugou.com",
                    "Content-Type": "application/json",
                    dfid: KG_DEVICE.dfid,
                    mid: KG_DEVICE.mid,
                    clienttime: params.clienttime,
                    "kg-rc": "1",
                },
                params,
                body: bodyText,
                withAuth: true,
                autoDowngrade: false,
                dedupeKey: `kg:account-cloudlist:${userId}:${type}`,
            });
            if (response.status >= 400) {
                return failedResult;
            }
            const data = response.data as IKgUserPlaylistResponse | undefined;
            if (Number(data?.status) !== 1) {
                // 20006 = 签名/凭证不合法；按「需要重新登录」处理，别把空列表当「没有歌单」
                deps.logger?.warn("kg 账号歌单接口返回异常", {
                    status: data?.status,
                    errorCode: data?.error_code,
                });
                return data?.error_code === 20006
                    ? { needLogin: true, failed: false, list: [] }
                    : failedResult;
            }
            return {
                needLogin: false,
                failed: false,
                list: Array.isArray(data?.data?.info) ? data.data.info : [],
            };
        } catch (error) {
            deps.logger?.warn("kg 账号云列表拉取失败", {
                type,
                error: error instanceof Error ? error.message : String(error),
            });
            return failedResult;
        }
    }

    /**
     * 拉当前账号的创建 + 收藏歌单（`type=2`）。
     *
     * @returns `{ needLogin, failed, list }`；失败回空列表 + `failed:true`，不抛
     */
    async function fetchAccountPlaylists(): Promise<{
        needLogin: boolean;
        failed: boolean;
        list: IKgCloudListItem[];
    }> {
        return fetchCloudList(KG_CLOUDLIST_TYPE_PLAYLISTS);
    }

    /**
     * 读当前账号的酷狗凭证（`token` + `userid`）。
     *
     * @returns 凭证；未登录（缺任一项）时 null
     */
    async function readKgCredential(): Promise<{ token: string; userId: string } | null> {
        const readCookie = deps.cookieProvider ?? getPlatformHttpConfig().cookieProvider;
        const cookie = readCookie ? await readCookie("kg") : null;
        const token = cookieValue(cookie, "token");
        const userId = cookieValue(cookie, "userid");
        return token && userId ? { token, userId } : null;
    }

    /**
     * 网关 Android 签名 GET：**业务参数全部进查询串 + 进签名**，body 为空串。
     *
     * 真网络实测（2026-11-18）：`pubsongs/v2/get_other_list_file_nofilt` 必须这样打 ——
     * 只要加 `x-router: pubsongs.kugou.com` 就 404（该路由由网关按路径自动分流）。
     *
     * @param url 网关完整地址
     * @param params 业务参数
     * @param dedupeKey 请求合并键
     */
    async function signedGatewayGet<T>(
        url: string,
        params: Record<string, string>,
        dedupeKey: string,
    ): Promise<T | null> {
        try {
            const credential = await readKgCredential();
            const clienttime = String(Math.floor(Date.now() / 1000));
            const query: Record<string, string> = {
                dfid: KG_DEVICE.dfid,
                mid: KG_DEVICE.mid,
                uuid: KG_DEVICE.uuid,
                appid: KG_DAILY_APPID,
                clientver: KG_DAILY_CLIENTVER,
                clienttime,
                ...params,
            };
            if (credential) {
                query.token = credential.token;
                query.userid = credential.userId;
            }
            query.signature = signKgAndroid(query, "");
            const response = await request({
                platform: "kg",
                url,
                headers: {
                    "Content-Type": "application/json",
                    dfid: KG_DEVICE.dfid,
                    mid: KG_DEVICE.mid,
                    clienttime,
                    "kg-rc": "1",
                },
                params: query,
                dedupeKey,
            });
            if (response.status >= 400) {
                return null;
            }
            return (response.data as T) ?? null;
        } catch (error) {
            deps.logger?.warn("kg 网关 GET 失败", {
                url,
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    /**
     * 读「库曲目」的公共参数（两个接口共用同一套过滤/扩展字段）。
     *
     * @param offset 起始下标 / 页码（由调用方决定语义）
     * @param pageSize 单页条数
     * @param collectionId 合集 id（`collection_3_<uid>_<listid>_0`）
     */
    function libraryQuery(offset: number, pageSize: number, collectionId: string): Record<string, string> {
        return {
            area_code: "1",
            begin_idx: String(offset),
            plat: "1",
            type: "1",
            mode: "1",
            personal_switch: "1",
            extend_fields: "abtags,hot_cmt,popularization",
            pagesize: String(pageSize),
            global_collection_id: collectionId,
        };
    }

    /**
     * 拉某张歌单的**库曲目**（`global_collection_id` 口径）。
     *
     * ## 为什么改用它（而不是 `special/song`）
     *
     * `special/song` 不给封面/专辑名，只能逐张 `album/info` 补全；一张 417 首的广场歌单
     * 有 417 个不同专辑 → 硬顶 200 次请求，实测 `parseSheet` 冷启动 **9287ms**（224 首）。
     * 这条接口每首歌自带 `cover` + `albuminfo.name`，300 首/页，实测单页 **47~145ms**。
     *
     * `global_collection_id` 来自 `special/info.global_specialid`（8/8 广场歌单实测都有），
     * **不能**用 `specialid` 直接打（会回 `error_code:20010`）。
     *
     * @param collectionId 合集 id
     * @returns `{ count, songs }`；请求失败返回 `{ count: 0, songs: [] }`
     */
    async function fetchLibrarySongs(
        collectionId: string,
    ): Promise<{ count: number; songs: IKgLibrarySong[] }> {
        const songs: IKgLibrarySong[] = [];
        /** 去重键：平台按「条目」翻页，同一条可能落在两页边界上 */
        const seen = new Set<string>();
        let declaredCount = 0;
        try {
            for (let page = 0; page < KG_MAX_PAGES; page += 1) {
                const offset = page * KG_LIBRARY_PAGE_SIZE;
                const body = await signedGatewayGet<IKgLibraryListResponse>(
                    KG_PUBSONGS_LIST_URL,
                    libraryQuery(offset, KG_LIBRARY_PAGE_SIZE, collectionId),
                    `kg:library-songs:${collectionId}:${offset}`,
                );
                if (!body || Number(body.status) !== 1) {
                    // 首页失败 = 接口不可用（交给上层回落 special/song）；后续页失败 = 数据不全，保留已拿到的
                    if (!songs.length) {
                        deps.logger?.warn("kg 库曲目接口不可用，回落到 special/song", {
                            collectionId,
                            status: body?.status,
                            errorCode: body?.error_code,
                        });
                    }
                    break;
                }
                if (!declaredCount) {
                    declaredCount = toFiniteNumber(body.data?.count) ?? 0;
                }
                const pageSongs = Array.isArray(body.data?.songs) ? body.data.songs : [];
                for (const raw of pageSongs) {
                    if (raw?.hash) {
                        songs.push(raw);
                    }
                }
                // 不满一页 = 到头了；声明的 count 是「条目口径」（实测比可播曲目多 2 首），
                // 所以以「取空/不满页」为主判据，count 只作提前收尾的辅助
                if (pageSongs.length < KG_LIBRARY_PAGE_SIZE) {
                    break;
                }
                if (declaredCount > 0 && songs.length >= declaredCount) {
                    break;
                }
            }
        } catch (error) {
            deps.logger?.warn("kg 库曲目拉取失败", {
                collectionId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
        return { count: declaredCount || songs.length, songs };
    }

    /**
     * 拉某个**账号云列表**（收藏 / 自建歌单）的曲目。
     *
     * ## 为什么云列表不能用 `special/song`
     *
     * 云列表条目的 id 叫 `listid`（实测就是 1、2、3…这种小整数，和 `specialid`
     * **不是同一个 id 空间**）。用 `special/song?specialid=3` 打过去得到
     * `status:1 + total:0 + info:[]`（伪成功），于是所有酷狗收藏歌单点开都是空的
     * —— 用户反馈的「酷狗所有收藏歌单点进去都是空」。
     *
     * 正确的接口是 `POST /v4/get_list_all_file`（`x-router: cloudlist.service.kugou.com`），
     * 入参 `listid` + 当前账号的 `token/userid`；真网络实测 listid=3 → `count:67`、
     * 一次 `pagesize=300` 拿全，且每首歌自带 `cover`/`albuminfo`。
     *
     * @param listId 云列表 `listid`
     * @param options.limit 最多读多少首（不传 / 非法 = 读到读完为止，上限 `KG_MAX_PAGES` 页）
     * @returns `{ count, songs, failed }`；未登录 / 失败返回空列表（`failed` 区分失败）
     */
    async function fetchCloudListSongs(
        listId: string,
        options: { limit?: number } = {},
    ): Promise<{ count: number; songs: IKgLibrarySong[]; failed: boolean }> {
        const credential = await readKgCredential();
        if (!credential) {
            return { count: 0, songs: [], failed: true };
        }
        const cap =
            typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
                ? Math.floor(options.limit)
                : Number.POSITIVE_INFINITY;
        const songs: IKgLibrarySong[] = [];
        const seen = new Set<string>();
        let declaredCount = 0;
        /** 请求是否在读完之前失败（与「歌单本来就这么少」区分） */
        let failed = false;
        try {
            for (let page = 1; page <= KG_MAX_PAGES; page += 1) {
                const data = {
                    listid: Number(listId) || listId,
                    userid: Number(credential.userId),
                    token: credential.token,
                    area_code: 1,
                    show_relate_goods: 0,
                    allplatform: 1,
                    show_cover: 1,
                    type: 0,
                    pagesize: KG_LIBRARY_PAGE_SIZE,
                    page,
                };
                const bodyText = JSON.stringify(data);
                const clienttime = String(Math.floor(Date.now() / 1000));
                const params: Record<string, string> = {
                    dfid: KG_DEVICE.dfid,
                    mid: KG_DEVICE.mid,
                    uuid: KG_DEVICE.uuid,
                    appid: KG_DAILY_APPID,
                    clientver: KG_DAILY_CLIENTVER,
                    clienttime,
                    token: credential.token,
                    userid: credential.userId,
                };
                params.signature = signKgAndroid(params, bodyText);
                const response = await request({
                    platform: "kg",
                    url: KG_CLOUDLIST_SONGS_URL,
                    method: "POST",
                    headers: {
                        "x-router": "cloudlist.service.kugou.com",
                        "Content-Type": "application/json",
                        dfid: KG_DEVICE.dfid,
                        mid: KG_DEVICE.mid,
                        clienttime,
                        "kg-rc": "1",
                    },
                    params,
                    body: bodyText,
                    withAuth: true,
                    autoDowngrade: false,
                    dedupeKey: `kg:cloudlist-songs:${credential.userId}:${listId}:${page}`,
                });
                if (response.status >= 400) {
                    failed = true;
                    break;
                }
                const body = response.data as IKgCloudListSongsResponse | undefined;
                if (Number(body?.status) !== 1) {
                    deps.logger?.warn("kg 云列表曲目接口返回异常", {
                        listId,
                        status: body?.status,
                        errorCode: body?.error_code,
                    });
                    failed = true;
                    break;
                }
                if (!declaredCount) {
                    declaredCount = toFiniteNumber(body?.data?.count) ?? 0;
                }
                const pageSongs = Array.isArray(body?.data?.info) ? body.data.info : [];
                for (const raw of pageSongs) {
                    const hash = typeof raw?.hash === "string" ? raw.hash.trim() : "";
                    if (!hash || seen.has(hash)) {
                        continue;
                    }
                    seen.add(hash);
                    songs.push(raw);
                    // 达到调用方要求的上限就停：剩下的不是「读失败」，只是本次没要
                    if (songs.length >= cap) {
                        return { count: declaredCount || songs.length, songs, failed: false };
                    }
                }
                if (pageSongs.length < KG_LIBRARY_PAGE_SIZE) {
                    break;
                }
                if (declaredCount > 0 && songs.length >= declaredCount) {
                    break;
                }
            }
        } catch (error) {
            deps.logger?.warn("kg 云列表曲目拉取失败", {
                listId,
                error: error instanceof Error ? error.message : String(error),
            });
            failed = true;
        }
        return { count: declaredCount || songs.length, songs, failed };
    }

    /**
     * 在账号云列表里按 `listid` 找条目（拿歌单名/封面/作者，同时确认「这个 id 确实属于本账号」）。
     *
     * **必须先在列表里确认存在**再走云列表曲目接口：`specialid` 与 `listid` 都是数字，
     * 一张被删掉的官方歌单（`special/song` 回 `total:0`）如果正好撞上本账号的某个
     * `listid`，不校验就会把「别人的歌单」显示成「你收藏的那张」。
     *
     * @param listId 云列表 `listid`
     * @returns 命中的条目；未登录 / 没这一条时 null
     */
    async function findCloudListEntry(listId: string): Promise<IKgCloudListItem | null> {
        const { needLogin, list } = await fetchAccountPlaylists();
        if (needLogin) {
            return null;
        }
        return list.find((item) => String(item?.listid ?? "").trim() === listId) ?? null;
    }

    /**
     * 拉歌单元信息（**失败不致命**：只影响歌单名/封面/作者，不该让整个歌单导入失败）。
     *
     * @param specialId 歌单 id
     */
    async function fetchSheetInfo(specialId: string): Promise<IKgSpecialInfoResponse["data"]> {
        try {
            const response = await request({
                platform: "kg",
                url: `${KG_API}/api/v3/special/info`,
                params: { specialid: specialId, version: KG_CLIENT_VERSION },
                dedupeKey: `kg:special-info:${specialId}`,
            });
            assertVerdictOk(response, "kg", "special/info");
            const data = response.data as IKgSpecialInfoResponse;
            if (Number(data?.status) !== 1) {
                deps.logger?.warn("kg special/info 返回非成功状态，歌单元信息降级为空", {
                    specialId,
                    status: data?.status,
                    error: data?.error,
                });
                return undefined;
            }
            return data.data ?? undefined;
        } catch (error) {
            deps.logger?.warn("kg special/info 拉取失败，歌单元信息降级为空", {
                specialId,
                error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
        }
    }

    /**
     * 拉全量曲目（按 `total` 封顶 + 按 `hash` 去重）。
     *
     * @param specialId 歌单 id
     */
    async function fetchAllSongs(specialId: string): Promise<{ total: number; songs: IKgSong[] }> {
        const seen = new Set<string>();
        const collected: IKgSong[] = [];
        let declaredTotal = -1;

        for (let page = 1; page <= KG_MAX_PAGES; page++) {
            const response = await request({
                platform: "kg",
                url: `${KG_API}/api/v3/special/song`,
                params: {
                    specialid: specialId,
                    page,
                    pagesize: songPageSize,
                    version: KG_CLIENT_VERSION,
                },
                dedupeKey: `kg:special-song:${specialId}:${page}`,
            });
            assertVerdictOk(response, "kg", "special/song");

            const data = response.data as IKgSongResponse;
            assertKgStatus(data, response, "special/song");

            const total = typeof data?.data?.total === "number" ? data.data.total : -1;
            if (declaredTotal < 0 && total >= 0) {
                declaredTotal = total;
            }

            const info = Array.isArray(data?.data?.info) ? data.data.info : [];

            // 坑 2：伪成功 —— 歌单不存在 / 已删除 / 本来就是空的，三种情况在响应体里长得一样
            if (page === 1 && (declaredTotal === 0 || info.length === 0)) {
                throw makeWjError(
                    "WJ-2003",
                    "酷狗歌单不存在、已删除，或者里面没有歌曲",
                    `specialid=${specialId} status=${data?.status} total=${declaredTotal}`,
                );
            }

            if (!info.length) {
                // 末页之后仍拿到空数组：正常收尾
                break;
            }

            for (const song of info) {
                const key = songKey(song);
                if (!key || seen.has(key)) {
                    continue;
                }
                seen.add(key);
                collected.push(song);
            }

            // 已拿够（`total` 是权威总数）
            if (declaredTotal >= 0 && collected.length >= declaredTotal) {
                break;
            }
            // 不满一页 = 到头了（`total` 缺失或偏大时的兜底）
            if (info.length < songPageSize) {
                break;
            }
        }

        if (pageLimitReached(collected.length, declaredTotal, songPageSize)) {
            deps.logger?.warn("kg 歌单曲目只拉到分页上限，可能不完整", {
                specialId,
                collected: collected.length,
                declaredTotal,
                maxPages: KG_MAX_PAGES,
            });
        }

        return {
            total: declaredTotal < 0 ? collected.length : declaredTotal,
            songs: collected,
        };
    }

    /**
     * 拉某张专辑的全量曲目（`/api/v3/album/song`）。
     *
     * 实测（2026-11-18，`albumid=175544399`）：`{ status:1, data:{ total:6, info:[...] } }`，
     * 曲目结构与 `special/song` **完全一致**（42 字段、没有 `songname` / `albumname`），
     * 所以映射直接复用 `mapSong` + `splitFilename`，专辑名/封面走 `album/info` 补全。
     *
     * @param albumId 专辑 id（数字，来自 `musiclib_id`）
     * @returns `{ total, songs }`；专辑不存在时抛 `WJ-2003`（与歌单同一套失败口径）
     */
    async function fetchAlbumSongs(albumId: string): Promise<{ total: number; songs: IKgSong[] }> {
        const seen = new Set<string>();
        const collected: IKgSong[] = [];
        let declaredTotal = -1;

        for (let page = 1; page <= KG_MAX_PAGES; page++) {
            const response = await request({
                platform: "kg",
                url: `${KG_API}/api/v3/album/song`,
                params: {
                    albumid: albumId,
                    page,
                    pagesize: songPageSize,
                    version: KG_CLIENT_VERSION,
                },
                dedupeKey: `kg:album-song:${albumId}:${page}`,
            });
            assertVerdictOk(response, "kg", "album/song");

            const data = response.data as IKgSongResponse;
            assertKgStatus(data, response, "album/song");

            const total = typeof data?.data?.total === "number" ? data.data.total : -1;
            if (declaredTotal < 0 && total >= 0) {
                declaredTotal = total;
            }
            const info = Array.isArray(data?.data?.info) ? data.data.info : [];

            // 与歌单同一个「伪成功」坑：专辑不存在 / 已下架也回 status:1 + 空 info
            if (page === 1 && (declaredTotal === 0 || info.length === 0)) {
                throw makeWjError(
                    "WJ-2003",
                    "酷狗专辑不存在、已下架，或者里面没有歌曲",
                    `albumid=${albumId} status=${data?.status} total=${declaredTotal}`,
                );
            }
            if (!info.length) {
                break;
            }
            for (const song of info) {
                const key = songKey(song);
                if (!key || seen.has(key)) {
                    continue;
                }
                seen.add(key);
                collected.push(song);
            }
            if (declaredTotal >= 0 && collected.length >= declaredTotal) {
                break;
            }
            if (info.length < songPageSize) {
                break;
            }
        }

        return {
            total: declaredTotal < 0 ? collected.length : declaredTotal,
            songs: collected,
        };
    }

    /**
     * 批量补全专辑名 + 专辑封面（**同请求内去重 + 跨请求缓存**）。
     *
     * 为什么必须去重：实测 174 首只对应 81 个 distinct `album_id`（同专辑最多复用 20 次），
     * 不去重就是 174 次请求。补全失败**不影响歌单**，对应歌曲只是没有封面。
     *
     * @param albumIds 专辑 id 列表
     */
    async function fetchAlbumMeta(albumIds: string[]): Promise<Map<string, IKgAlbumMeta>> {
        const result = new Map<string, IKgAlbumMeta>();
        const pending: string[] = [];

        for (const albumId of albumIds) {
            const cached = albumCache.get(albumId);
            if (cached) {
                result.set(albumId, cached);
                continue;
            }
            if (!pending.includes(albumId)) {
                pending.push(albumId);
            }
        }

        let targets = pending;
        if (targets.length > maxAlbumLookups) {
            deps.logger?.warn("kg 专辑补全数量超上限，超出部分不补封面", {
                pending: targets.length,
                limit: maxAlbumLookups,
            });
            targets = targets.slice(0, maxAlbumLookups);
        }

        const fetched = await runInChunks(targets, KG_ALBUM_CONCURRENCY, async (albumId) => {
            try {
                const response = await request({
                    platform: "kg",
                    url: `${KG_API}/api/v3/album/info`,
                    params: { albumid: albumId, version: KG_CLIENT_VERSION },
                    dedupeKey: `kg:album-info:${albumId}`,
                });
                if (response.verdict !== "ok") {
                    return { albumId, meta: null };
                }
                const data = response.data as IKgAlbumInfoResponse;
                if (Number(data?.status) !== 1 || !data?.data) {
                    return { albumId, meta: null };
                }
                const meta: IKgAlbumMeta = {
                    album:
                        typeof data.data.albumname === "string" && data.data.albumname.trim()
                            ? data.data.albumname.trim()
                            : undefined,
                    artwork: coverFromTemplate(data.data.imgurl),
                };
                return { albumId, meta };
            } catch (error) {
                // 单个专辑失败不影响整张歌单
                deps.logger?.warn("kg 专辑补全失败，跳过该专辑", {
                    albumId,
                    error: error instanceof Error ? error.message : String(error),
                });
                return { albumId, meta: null };
            }
        });

        for (const item of fetched) {
            if (!item.meta) {
                continue;
            }
            result.set(item.albumId, item.meta);
            if (albumCache.size < KG_ALBUM_CACHE_LIMIT) {
                albumCache.set(item.albumId, item.meta);
            }
        }

        return result;
    }

    /**
     * 解析歌单（全量）。**三条取数路径，按代价从低到高尝试**：
     *
     * | 顺序 | 场景 | 接口 | 代价 |
     * | --- | --- | --- | --- |
     * | 1 | 官方 / 编辑歌单（有 `global_specialid`） | `special/info` + `pubsongs/v2/get_other_list_file_nofilt` | 2 次请求起，自带封面/专辑名 |
     * | 2 | 老路径兜底（没有 `global_specialid`，或上面失败） | `special/info` + `special/song` + `album/info × N` | 最多 1 + N 次请求 |
     * | 3 | 账号云列表（`listid` 口径） | `get_all_list` + `v4/get_list_all_file` | 2 次请求，自带封面/专辑名 |
     *
     * ## 为什么必须加路径 1（用户反馈「点开一直加载中」）
     *
     * `special/song` 没有封面/专辑名，只能逐张 `album/info` 补；417 首 = 417 个不同
     * `album_id`（硬顶 200 次）。2026-11-18 真网络实测：224 首的歌单 `parseSheet`
     * **9287ms**、160 首的 **5110ms**，页面这段时间一直停在加载态。改用库曲目接口后
     * 单页 47~145ms，且封面天然齐全。
     *
     * ## 为什么必须加路径 3（用户反馈「所有收藏歌单点进去都是空」）
     *
     * 账号歌单的 id 是 `listid`（1、2、3…），不属于 `specialid` 空间；用
     * `special/song?specialid=3` 会拿到「伪成功」的空页。路径 3 只有在本账号云列表里
     * **确实存在这个 listid** 时才生效（见 {@link findCloudListEntry}）。
     *
     * @param sheetId 歌单 id（数字：`specialid` 或账号云列表的 `listid`）
     */
    async function getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
        const id = String(sheetId ?? "").trim();
        if (!/^\d+$/.test(id)) {
            throw makeWjError("WJ-2001", `酷狗歌单 id 非法：${sheetId}`, String(sheetId));
        }

        const info = await fetchSheetInfo(id);

        // ── 路径 1：库曲目（自带 cover / albuminfo，无需专辑补全） ──
        const collectionId =
            typeof info?.global_specialid === "string" ? info.global_specialid.trim() : "";
        if (collectionId) {
            const library = await fetchLibrarySongs(collectionId);
            if (library.songs.length) {
                const librarySongs = library.songs
                    .map(mapLibrarySong)
                    .filter((song): song is IRemoteSong => Boolean(song?.id && song.title));
                if (librarySongs.length) {
                    return {
                        platform: "kg",
                        id: info?.specialid != null ? String(info.specialid) : id,
                        title:
                            typeof info?.specialname === "string" && info.specialname.trim()
                                ? info.specialname.trim()
                                : `酷狗歌单 ${id}`,
                        artwork: coverFromTemplate(info?.imgurl),
                        creator:
                            typeof info?.nickname === "string" && info.nickname.trim()
                                ? info.nickname.trim()
                                : undefined,
                        description:
                            typeof info?.intro === "string" && info.intro.trim()
                                ? info.intro.trim()
                                : undefined,
                        /**
                         * 这里用**实际拿到的曲目数**做 `declaredTotal`，不用 `data.count`：
                         * 实测 `count` 是「条目口径」（419）而可播曲目是 417，直接上报会让
                         * 导入侧算出 2 首「截断」。库曲目已经翻到取空，`songs.length` 就是真总数。
                         */
                        declaredTotal: librarySongs.length,
                        songCount: librarySongs.length,
                        degraded: library.count > librarySongs.length + 2,
                        songs: librarySongs,
                    };
                }
            }
        }

        // ── 路径 2：老路径（special/song + 专辑补全）；失败先记下，可能还能走路径 3 ──
        let fallbackError: unknown = null;
        try {
            const listed = await fetchAllSongs(id);

            // 专辑补全：先按 album_id 去重，再批量取
            let albumMeta = new Map<string, IKgAlbumMeta>();
            if (enrichAlbums) {
                const albumIds: string[] = [];
                for (const song of listed.songs) {
                    const albumId = albumIdOf(song);
                    if (albumId) {
                        albumIds.push(albumId);
                    }
                }
                if (albumIds.length) {
                    albumMeta = await fetchAlbumMeta(albumIds);
                }
            }

            const songs: IRemoteSong[] = [];
            for (const raw of listed.songs) {
                const albumId = albumIdOf(raw);
                const mapped = mapSong(raw, albumId ? albumMeta.get(albumId) : undefined);
                // 没有 hash 的歌无法播放也无法落库，直接剔除（不能塞一个空 id 进歌单）
                if (!mapped.id) {
                    continue;
                }
                songs.push(mapped);
            }

            if (!songs.length) {
                throw makeWjError(
                    "WJ-2003",
                    "该歌单没有可解析的歌曲",
                    `specialid=${id} total=${listed.total} raw=${listed.songs.length}`,
                );
            }

            return {
                platform: "kg",
                id: info?.specialid != null ? String(info.specialid) : id,
                // 歌单名兜底成「酷狗歌单 {id}」：`special/info` 失败时给用户一个能认的标签，
                // 而不是空字符串（空标题在 UI 上看起来像坏了）
                title:
                    typeof info?.specialname === "string" && info.specialname.trim()
                        ? info.specialname.trim()
                        : `酷狗歌单 ${id}`,
                artwork: coverFromTemplate(info?.imgurl),
                creator:
                    typeof info?.nickname === "string" && info.nickname.trim()
                        ? info.nickname.trim()
                        : undefined,
                description:
                    typeof info?.intro === "string" && info.intro.trim() ? info.intro.trim() : undefined,
                // 坑 4：一律用 `special/song.total`，**不用** `special/info.songcount`
                declaredTotal: listed.total,
                songCount: songs.length,
                // 未登录也能拿全量（spike 实测 5 个歌单逐个吻合），不存在降级
                degraded: false,
                songs,
            };
        } catch (error) {
            fallbackError = error;
        }

        // ── 路径 3：账号云列表（listid 空间） ──
        const entry = await findCloudListEntry(id);
        if (entry) {
            if (!isKgPlaylistEntry(entry)) {
                // 专辑 / 官方合集：没有可用的曲目接口（实测 `v4` 回 count:0）。
                // 这类条目已经从「收藏歌单」卡片里剔除了（见 isKgPlaylistEntry），
                // 走到这里只可能是旧链接 / 手动改 URL，给一句准确的话而不是「空歌单」。
                throw makeWjError(
                    "WJ-2003",
                    "这是一张酷狗专辑 / 官方合集，不能按歌单打开",
                    `listid=${id} type=${String(entry.type)} musiclib=${String(entry.musiclib_id ?? "-")}`,
                );
            }
            const listed = await fetchCloudListSongs(id);
            const songs = listed.songs
                .map(mapLibrarySong)
                .filter((song): song is IRemoteSong => Boolean(song?.id && song.title));
            if (songs.length) {
                const brief = mapKgUserPlaylist(entry);
                return {
                    platform: "kg",
                    id,
                    title: brief?.title ?? `酷狗歌单 ${id}`,
                    artwork: brief?.artwork,
                    creator: brief?.creator,
                    description:
                        typeof entry?.intro === "string" && entry.intro.trim()
                            ? entry.intro.trim()
                            : undefined,
                    declaredTotal: songs.length,
                    songCount: songs.length,
                    degraded: false,
                    songs,
                };
            }
            // 云列表确实存在但一首歌都没有 → 如实给「空歌单」错误，不要伪装成「不存在」
            throw makeWjError(
                "WJ-2003",
                "该歌单没有可解析的歌曲",
                `listid=${id} count=${listed.count} raw=${listed.songs.length}`,
            );
        }

        // 三条路都没拿到：把老路径的错误抛出去（它带 `specialid` 与 total，最好排查）
        throw fallbackError instanceof Error
            ? fallbackError
            : makeWjError("WJ-2003", "该歌单没有可解析的歌曲", `id=${id}`);
    }

    /**
     * 解析专辑（全量曲目）。
     *
     * 为什么必须有它：账号「收藏的专辑」（{@link IKgCloudListItem}）暴露出来的 id 是
     * `musiclib_id`，用户点开卡片时 F / MD 都会走 `getAlbumDetail(albumId)` —— 这条
     * 缺失的话，专辑卡能显示却点开一片空白（等于半个坏功能）。
     *
     * 曲目走 {@link fetchAlbumSongs}，元信息走 `album/info`（复用 `fetchAlbumMeta` 的
     * 去重 + 缓存）；**曲目数不一致时以曲目接口的 `total` 为准**（与歌单同一口径）。
     *
     * @param albumId 专辑 id（数字）
     * @returns 专辑详情（含全量曲目）
     */
    async function getAlbumDetail(albumId: string): Promise<IRemoteAlbum> {
        const id = String(albumId ?? "").trim();
        if (!/^\d+$/.test(id)) {
            throw makeWjError("WJ-2001", `酷狗专辑 id 非法：${albumId}`, String(albumId));
        }

        const [meta, listed] = await Promise.all([fetchAlbumMeta([id]), fetchAlbumSongs(id)]);
        const albumMeta = meta.get(id);

        const songs: IRemoteSong[] = [];
        for (const raw of listed.songs) {
            // 专辑内每首歌的 album_id 与当前专辑一致，元信息直接复用，不再二次补全
            const mapped = mapSong(raw, albumMeta);
            if (!mapped.id || !mapped.title) {
                continue;
            }
            songs.push(mapped);
        }

        return {
            platform: "kg",
            id,
            title: albumMeta?.album ?? "",
            artwork: albumMeta?.artwork,
            artist: songs.find((song) => song.artist)?.artist,
            songs,
            total: listed.total === 0 ? songs.length : listed.total,
        };
    }

    /**
     * 拉热歌榜前 `limit` 首。
     *
     * 复用 `/api/v3/rank/song`：响应外壳与 `special/song` **完全一致**
     * （`status` + `data.total` + `data.info`），所以直接复用 `IKgSongResponse`
     * 与 `assertKgStatus`，也踩同一组坑（HTTP 200 伪成功、字段里没有 songname/singername）。
     *
     * 专辑名/封面走与歌单同一条补全链路（按 `album_id` 去重 + 跨请求缓存）：
     * 榜单曲目同样没有 `imgurl`，不补就只能显示占位图。
     *
     * @param limit 需要的条数（已钳制，≤ `KG_RANK_PAGE_SIZE`）
     */
    async function fetchHotRank(limit: number): Promise<IRemoteSong[]> {
        const response = await request({
            platform: "kg",
            url: `${KG_API}/api/v3/rank/song`,
            params: {
                rankid: KG_HOT_RANK_ID,
                page: 1,
                pagesize: Math.min(limit, KG_RANK_PAGE_SIZE),
                version: KG_CLIENT_VERSION,
            },
            dedupeKey: `kg:rank-song:${KG_HOT_RANK_ID}:${limit}`,
        });
        assertVerdictOk(response, "kg", "rank/song");

        const data = response.data as IKgSongResponse;
        assertKgStatus(data, response, "rank/song");

        const info = Array.isArray(data?.data?.info) ? data.data.info : [];

        let albumMeta = new Map<string, IKgAlbumMeta>();
        if (enrichAlbums && info.length) {
            const albumIds: string[] = [];
            for (const song of info) {
                const albumId = albumIdOf(song);
                if (albumId) {
                    albumIds.push(albumId);
                }
            }
            if (albumIds.length) {
                albumMeta = await fetchAlbumMeta(albumIds);
            }
        }

        const songs: IRemoteSong[] = [];
        for (const raw of info) {
            const albumId = albumIdOf(raw);
            const mapped = mapSong(raw, albumId ? albumMeta.get(albumId) : undefined);
            // 没有 hash 的歌无法播放也无法落库；没有歌名的卡片是一块空白，两者都剔除
            if (!mapped.id || !mapped.title) {
                continue;
            }
            songs.push(mapped);
            if (songs.length >= limit) {
                break;
            }
        }
        return songs;
    }

    /** 名字归一化（「精确同名」判据：NFKC + 去空白 + 小写） */
    const normalizeKgArtistName = (value: unknown): string =>
        String(value ?? "")
            .normalize("NFKC")
            .replace(/\s+/g, "")
            .toLocaleLowerCase();

    /**
     * 用名字反查 `singerid`（**只认精确同名，不猜**）。
     *
     * 存在的唯一原因：`artist:<platform>:name:<编码名字>` 这种 id 形态一旦漏拆，
     * 三个歌手接口会静默变成「空页 + `hasMore:false`」，页面只显示「到底了」——
     * 排查时看不出是 id 错了还是平台没数据。这里在适配器入口再救一次。
     *
     * 安全边界：
     * - 只认归一化后**完全相等**的那一条；`十分想见周杰伦` 这类包含匹配一律不采用；
     * - 同名多条时取平台相关度排序里的第一条（`searchArtists` 同一套口径）；
     * - 一条都没有 → 空串，调用方按「id 为空」降级（宁可空页也不进错人）。
     *
     * @param name 歌手名（已从 id 里拆出来的明文）
     * @returns 纯数字 `singerid`；反查不到为空串
     */
    async function findArtistIdByName(name: string): Promise<string> {
        const wanted = normalizeKgArtistName(name);
        if (!wanted) {
            return "";
        }
        try {
            const response = await request({
                platform: "kg",
                url: `${KG_API}/api/v3/search/singer`,
                params: {
                    format: "json",
                    keyword: name,
                    page: 1,
                    pagesize: KG_ARTIST_SEARCH_PAGE_SIZE,
                    version: KG_CLIENT_VERSION,
                },
                dedupeKey: `kg:artist-id-by-name:${name}`,
            });
            assertVerdictOk(response, "kg", "search/singer(name)");

            const data = response.data as IKgSearchSingerResponse;
            if (Number(data?.status) !== 1) {
                deps.logger?.warn("kg 歌手名字反查返回失败状态，按 id 为空处理", {
                    name,
                    status: data?.status,
                    error: data?.error,
                });
                return "";
            }
            const rawList = Array.isArray(data?.data) ? data.data ?? [] : [];
            for (const raw of rawList) {
                const brief = mapArtistBrief(raw);
                if (!brief.id || !brief.name) {
                    continue;
                }
                // 只认精确同名：包含匹配会进到别人的歌手页
                if (normalizeKgArtistName(brief.name) !== wanted) {
                    continue;
                }
                return brief.id;
            }
            return "";
        } catch (error) {
            const normalized = toAdapterError(error, "kg", "search/singer(name)");
            deps.logger?.warn("kg 歌手名字反查失败，按 id 为空处理", {
                name,
                code: normalized.code,
                message: normalized.message,
            });
            return "";
        }
    }

    /**
     * 歌手 id 归一（异步版）：先认数字形态，再把 `artist:…:name:…` 反查成 `singerid`。
     *
     * 正常链路（渲染层 / Folia）传进来的已经是 `singerid`，这里**一个请求都不多发**；
     * 只有「名字形态」这一种需要补一次搜索。
     *
     * @param raw 任意形态的歌手 id（可空）
     * @returns 纯数字 `singerid`；认不出来为空串
     */
    async function resolveArtistId(raw?: string | null): Promise<string> {
        const direct = normalizeKgArtistId(raw);
        if (direct) {
            return direct;
        }
        const name = parseKgArtistName(raw);
        if (!name) {
            return "";
        }
        const id = await findArtistIdByName(name);
        if (id) {
            deps.logger?.warn("kg 歌手 id 是名字形态，已按精确同名反查成 singerid", {
                name,
                singerid: id,
            });
        }
        return id;
    }

    /**
     * 歌手歌曲的一页（`/api/v3/singer/song`，免登录）。
     *
     * ## 实测（2026-11，匿名可用）
     * - `data.total` 是**真实总数**（周杰伦 = 1875）；
     * - `pagesize` 生效上限至少 200，这里按契约钳到 100；
     * - `page` 1-based，第 1/2 页零重复；
     * - 曲目条目**没有 `singername`**：歌名/歌手在 `filename`（`"周杰伦 - 发如雪"`），
     *   专辑名/封面在 `album_name` + `trans_param.union_cover` —— 所以直接复用
     *   `mapSong(raw, albumMetaOfSearchItem(raw))`，与歌曲搜索同一套映射。
     *
     * ## 失败语义
     * 抛错（`assertVerdictOk` / `assertKgStatus` / 网络层），交给调用方决定怎么降级。
     * 适配器对外的四个歌手方法都**不抛错**，各自 catch 后回落空值。
     *
     * @param artistId 数字歌手 id（`search/singer.singerid`）
     * @param page 页码（1-based）
     * @param limit 每页条数（已由调用方钳制）
     */
    async function fetchArtistSongs(
        artistId: string,
        page: number,
        limit: number,
    ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }> {
        const response = await request({
            platform: "kg",
            url: `${KG_API}/api/v3/singer/song`,
            params: {
                singerid: artistId,
                page,
                pagesize: limit,
                version: KG_CLIENT_VERSION,
            },
            dedupeKey: `kg:artist-songs:${artistId}:${page}:${limit}`,
        });
        assertVerdictOk(response, "kg", "singer/song");

        const data = response.data as IKgSingerSongResponse;
        assertKgStatus({ status: data?.status, error: data?.error }, response, "singer/song");

        const rawList = Array.isArray(data?.data?.info) ? data.data?.info ?? [] : [];
        const total = toFiniteNumber(data?.data?.total);
        const songs: IRemoteSong[] = [];
        const seen = new Set<string>();
        for (const raw of rawList) {
            const mapped = mapSong(raw, albumMetaOfSearchItem(raw));
            // 没有 hash 的歌既不能播放也不能落库；同页重复（平台偶发）也剔掉
            if (!mapped.id || seen.has(mapped.id)) {
                continue;
            }
            seen.add(mapped.id);
            songs.push(mapped);
        }
        // 平台可能忽略 pagesize 多给，先截断再判「还有没有下一页」
        const sliced = songs.slice(0, limit);
        const hasMore =
            sliced.length > 0 && (total != null ? page * limit < total : sliced.length >= limit);
        return { songs: sliced, hasMore, total };
    }

    /**
     * 取统一请求桥（`kugou`）。拿不到 = 能力不可用（单测 / 装配失败），**不抛错**。
     *
     * @returns 桥或 null
     */
    function likedBridge(): IRemoteBridgeLike | null {
        return pickRemoteBridge(deps.remoteBridge, "kugou");
    }

    /** 从桥的返回里取业务体（`body.data`；部分端点是 `body` 本体） */
    function kgBody(result: { ok: boolean; data?: unknown }): Record<string, unknown> | null {
        const data = result?.data;
        return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    }

    /** 业务体里挑第一个数组（各端点字段名不统一，按已知顺序命中） */
    function kgArray(body: Record<string, unknown> | null, keys: readonly string[]): unknown[] {
        if (!body) {
            return [];
        }
        for (const key of keys) {
            const value = body[key];
            if (Array.isArray(value)) {
                return value;
            }
        }
        return [];
    }

    /**
     * 业务体里挑第一个数组 —— **在 `kgArray` 之外多做一层已知嵌套解包**。
     *
     * 真实酷狗响应外层是 `{ status, data: { song_list | info | ... } }`，而桥返回的
     * `result.data` 已经是整份响应体，于是 `body.data` 是**对象**而不是数组：
     * `kgArray` 只看顶层会得到空列表（私人 FM 真机表现就是「上游 5 首 → 适配器 0 首」）。
     *
     * 只按**已知形态**解包，不做无限递归下钻：
     * 1. 顶层（原有行为，含 `body.data` 本身是数组的情形）；
     * 2. `body.data` 对象；
     * 3. `body.data.result` 对象（极少数端点的统一包装）。
     *
     * @param body 业务体
     * @param keys 候选数组字段名（按顺序命中）
     * @returns 命中的数组；一处都没有时返回**空数组**（不抛异常）
     */
    function kgNestedArray(body: Record<string, unknown> | null, keys: readonly string[]): unknown[] {
        if (!body) {
            return [];
        }
        const direct = kgArray(body, keys);
        if (direct.length > 0) {
            return direct;
        }
        // 只解一层 `body.data`，它下面再解一层 `result`；再深的形态不猜
        const data = body.data;
        if (!data || typeof data !== "object" || Array.isArray(data)) {
            return [];
        }
        const layers: Array<Record<string, unknown>> = [data as Record<string, unknown>];
        const result = (data as Record<string, unknown>).result;
        if (result && typeof result === "object" && !Array.isArray(result)) {
            layers.push(result as Record<string, unknown>);
        }
        for (const layer of layers) {
            const rows = kgArray(layer, keys);
            if (rows.length > 0) {
                return rows;
            }
        }
        return [];
    }

    /**
     * 找「我喜欢」系统歌单（`listid` + `global_collection_id`）。
     *
     * 两个 id 的用途**不同，不能互换**：
     * - `listid` → `playlist_tracks_add` / `playlist_tracks_del` 的 `listid`；
     * - `global_collection_id` → `playlist_track_all` 的 `id`（读曲目）。
     *
     * @param bridge 桥
     * @returns 三态：`ok`（带两个 id）/ `needLogin` / `unavailable`
     */
    async function findLikedCollection(
        bridge: IRemoteBridgeLike,
    ): Promise<
        | { kind: "ok"; listId: string; globalCollectionId: string }
        | { kind: "needLogin" }
        | { kind: "unavailable" }
    > {
        for (let page = 1; page <= KG_USER_PLAYLIST_MAX_PAGES; page++) {
            const result = await bridge.request<unknown>("user_playlist", {
                page,
                pagesize: 100,
            });
            if (!result.ok) {
                return result.error?.code === "auth-required"
                    ? { kind: "needLogin" }
                    : { kind: "unavailable" };
            }
            const body = kgBody(result as { ok: boolean; data?: unknown });
            const rows = kgArray(body, ["info", "list", "lists", "data"]) as IKgUserPlaylist[];
            const liked = rows.find((row) => isKgLikedCollection(row));
            if (liked) {
                const listId = liked.listid != null ? String(liked.listid).trim() : "";
                const globalCollectionId =
                    typeof liked.global_collection_id === "string"
                        ? liked.global_collection_id.trim()
                        : "";
                if (!listId || !globalCollectionId) {
                    deps.logger?.warn("kg 我喜欢歌单缺 listid / global_collection_id", {
                        hasListId: Boolean(listId),
                        hasGlobalId: Boolean(globalCollectionId),
                    });
                    return { kind: "unavailable" };
                }
                return { kind: "ok", listId, globalCollectionId };
            }
            // 本页不满说明已经是最后一页
            if (rows.length < 100) {
                break;
            }
        }
        // 账号存在但没有「我喜欢」歌单（从没收藏过）：不是错误，是一个空集合
        return { kind: "unavailable" };
    }

    /**
     * 通过**账号云列表**（`v7/get_all_list`）找「我喜欢」歌单 —— **订阅歌单回落**。
     *
     * ## 为什么需要它（用户报「一键同步酷狗提示不支持」）
     *
     * `findLikedCollection` 走远程桥的 `user_playlist`（kugoumusicapi 模块），
     * 这条链路一旦桥装配 / 登录态注入有问题就回 `unavailable`，而
     * `getLikedSongs` 把 `unavailable` 变成 `available:false`，合并摘要就显示「不支持」。
     *
     * 但首页「收藏歌单」里的「我喜欢」卡片走的是 `v7/get_all_list`（真机已验证可用）。
     * 所以读链路优先复用同一条接口：**账号歌单列表 → 名字 / id 命中「我喜欢」**。
     *
     * @returns 四态：`ok`（带 `listid`）/ `needLogin` / `empty`（确实没有）/ `failed`（请求失败）
     */
    async function findLikedCollectionViaCloudList(): Promise<
        | { kind: "ok"; listId: string; globalCollectionId?: string }
        | { kind: "needLogin" }
        | { kind: "empty" }
        | { kind: "failed" }
    > {
        const { needLogin, failed, list } = await fetchAccountPlaylists();
        if (needLogin) {
            return { kind: "needLogin" };
        }
        if (failed) {
            return { kind: "failed" };
        }
        const liked = list.find((row) => isKgLikedCollection(row));
        if (!liked) {
            // 列表读到了、里面确实没有「我喜欢」：这是「空」，不是失败
            return { kind: "empty" };
        }
        const listId = liked.listid != null ? String(liked.listid).trim() : "";
        if (!listId) {
            deps.logger?.warn("kg 我喜欢歌单缺 listid（云列表）");
            return { kind: "failed" };
        }
        const globalCollectionId =
            typeof liked.global_collection_id === "string" && liked.global_collection_id.trim()
                ? liked.global_collection_id.trim()
                : undefined;
        return { kind: "ok", listId, ...(globalCollectionId ? { globalCollectionId } : {}) };
    }

    /**
     * 从**账号云列表**读「我喜欢」曲目（`v4/get_list_all_file`，复用 `fetchCloudListSongs`）。
     *
     * 与桥路径 `playlist_track_all` 的差别：这条接口自带封面 / 专辑名 / 歌名，
     * 且是首页「收藏歌单」点开时同一条链路（真机已验证），失败时不抛。
     *
     * @param listId 「我喜欢」歌单的 `listid`
     * @param limit 最多读多少首
     * @returns `ok`（带歌曲 + 是否读全）/ `failed`
     */
    async function readLikedSongsViaCloudList(
        listId: string,
        limit: number,
    ): Promise<{ kind: "ok"; songs: IRemoteSong[]; whole: boolean } | { kind: "failed" }> {
        const { songs: rawSongs, failed } = await fetchCloudListSongs(listId, { limit });
        if (failed) {
            return { kind: "failed" };
        }
        const songs: IRemoteSong[] = [];
        const seen = new Set<string>();
        for (const raw of rawSongs) {
            const mapped = mapLibrarySong(raw);
            if (!mapped?.id || seen.has(mapped.id)) {
                continue;
            }
            seen.add(mapped.id);
            songs.push(mapped);
            if (songs.length >= limit) {
                break;
            }
        }
        // 云列表读取按 `limit` 提前停：`rawSongs.length < limit` 说明平台侧就这么多
        return { kind: "ok", songs, whole: rawSongs.length < limit };
    }

    /**
     * 读「我喜欢」歌单里的曲目（**行级 `fileid` 一起带出来**）。
     *
     * @param bridge 桥
     * @param globalCollectionId 歌单的 `global_collection_id`
     * @param options.limit 最多读多少首
     * @param options.stopAtHash 找到这个 hash 就提前停（删除时用，省掉整表读）
     * @returns `songs` + `whole`（是否真的读到底）+ 命中的行
     */
    async function readLikedRows(
        bridge: IRemoteBridgeLike,
        globalCollectionId: string,
        options: { limit?: number; stopAtHash?: string } = {},
    ): Promise<{
        kind: "ok" | "needLogin" | "unavailable";
        songs: IRemoteSong[];
        whole: boolean;
        row?: Record<string, unknown>;
    }> {
        const requested = Math.floor(options.limit ?? KG_LIKED_DEFAULT_LIMIT);
        const limit = Math.max(
            1,
            Math.min(KG_LIKED_DEFAULT_LIMIT, Number.isFinite(requested) ? requested : KG_LIKED_DEFAULT_LIMIT),
        );
        const songs: IRemoteSong[] = [];
        const seen = new Set<string>();
        let whole = false;
        const targetHash = (options.stopAtHash ?? "").toUpperCase();

        for (let page = 1; page <= REMOTE_PAGE_LIMIT; page++) {
            const result = await bridge.request<unknown>("playlist_track_all", {
                id: globalCollectionId,
                page,
                pagesize: KG_LIKED_PAGE_SIZE,
            });
            if (!result.ok) {
                const code = result.error?.code;
                return {
                    kind: code === "auth-required" ? "needLogin" : "unavailable",
                    songs: [],
                    whole: false,
                };
            }
            const body = kgBody(result as { ok: boolean; data?: unknown });
            const rows = kgArray(body, ["info", "list", "songs", "song_list", "data"]) as Array<
                Record<string, unknown>
            >;
            for (const row of rows) {
                const hash = typeof row?.hash === "string" ? row.hash.trim().toUpperCase() : "";
                if (targetHash && hash === targetHash) {
                    // ⚠️ 这里的 row 是**「我喜欢」歌单内的行**，它的 fileid 才是删除接口要的那个
                    return { kind: "ok", songs, whole: false, row };
                }
                if (!hash || seen.has(hash)) {
                    continue;
                }
                seen.add(hash);
                const mapped = mapSong(row as IKgSong);
                if (mapped.id) {
                    songs.push(mapped);
                }
                if (songs.length >= limit) {
                    return { kind: "ok", songs, whole: false };
                }
            }
            if (rows.length < KG_LIKED_PAGE_SIZE) {
                whole = true;
                break;
            }
        }
        return { kind: "ok", songs, whole };
    }

    const adapter: IPlatformAdapter = {
        platform: "kg",
        displayName: "酷狗音乐",
        tier: 1,
        /** spike 实测：5 个真实歌单（20/32/83/174/187 首）声明总数与实拿数逐个吻合 */
        verified: true,
        async parseSheet(urlLike: string): Promise<IParseSheetResult> {
            try {
                // 非短链原样返回；kg 短链不在 `SHORT_LINK_HOSTS` 里（见下方说明），不会发请求
                const resolved = await resolveUrlLike(urlLike);
                const parsed = parseSheetLink(resolved);

                if (parsed.platform !== "kg") {
                    throw makeWjError(
                        "WJ-2001",
                        "这不是酷狗音乐的链接，请检查后重试",
                        `platform=${parsed.platform} reason=${parsed.reason ?? ""}`,
                    );
                }

                // 短链与分享页落点：展开也没用（13KB 空壳页），直接给「复制完整链接」
                if (parsed.needsResolve || isUnresolvableKgLink(parsed.rawUrl)) {
                    throw makeWjError(
                        "WJ-2005",
                        KG_SHORT_LINK_MESSAGE,
                        `needsResolve=${parsed.needsResolve} reason=${parsed.reason ?? ""} url=${parsed.rawUrl ?? urlLike}`,
                    );
                }

                if (!parsed.sheetId) {
                    throw makeWjError(
                        "WJ-2001",
                        "链接里没有解析到歌单 id，请检查链接",
                        parsed.reason ?? urlLike,
                    );
                }

                if (parsed.kind === "song") {
                    throw makeWjError(
                        "WJ-2004",
                        KG_SONG_LINK_MESSAGE,
                        `mixsongId=${parsed.sheetId} url=${parsed.rawUrl ?? ""}`,
                    );
                }

                return { kind: "sheet", sheet: await getSheetDetail(parsed.sheetId) };
            } catch (error) {
                throw toAdapterError(error, "kg", "parseSheet");
            }
        },
        /**
         * 在线**歌曲**搜索（免登录）。
         *
         * ## 接口
         * `GET http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=<kw>&page=<p>&pagesize=<n>`
         *
         * ## 实测要点（2026-11）
         * - **必须走 `http`**（`KG_API` 本身就是 http）：https 的证书 altname 不含这个 host，
         *   握手直接 `SEC_E_WRONG_PRINCIPAL` / `ERR_TLS_CERT_ALTNAME_INVALID`；
         * - **成败看 `status === 1`**，`errcode` 永远是 0（别用 `errcode` 判错 ——
         *   那是 rank / 歌单接口的坑，套到搜索接口上会把失败当成成功）；
         * - `pagesize` **硬顶 30**：传 50/100 **静默只回 30 条**（`status` 仍 1、`info` 有 30 条
         *   真实数据）→ 别把「返回条数 < 请求条数」当失败，那是正常降级；
         * - `data.total` 是**真实总数**（搜「周杰伦」= 480、「叶惠美」= 146）；
         * - 空结果是 `{ status: 1, data: { total: 0, info: [] } }`（结构稳定，可以信）；
         * - 封面：每首自带 `trans_param.union_cover` 模板（`{size}` 占位），
         *   直接 `coverFromTemplate` 用，不必二次请求；极少数没有的由
         *   `hydrateSearchCovers()` 兜底补（`ipc.ts` 会自动调）。
         *
         * 失败 / 关键词为空 → 返回**空页且 `isEnd: true`**，**不抛错**
         * （`searchAllPlatforms` 是一次 IPC 拿全部平台，一家抛错会连累另外几家）。
         *
         * @param keyword 关键词
         * @param page 页码（**1-based**，直接透传给平台的 `page`）
         */
        async search(keyword: string, page = 1): Promise<IPlatformSearchResult> {
            const trimmed = String(keyword ?? "").trim();
            const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
            const pageSize = clampSearchLimit();
            const empty: IPlatformSearchResult = {
                platform: "kg",
                keyword: trimmed,
                page: safePage,
                pageSize,
                total: 0,
                isEnd: true,
                songs: [],
            };
            if (!trimmed) {
                return empty;
            }

            try {
                const response = await request({
                    platform: "kg",
                    url: `${KG_API}/api/v3/search/song`,
                    params: {
                        format: "json",
                        keyword: trimmed,
                        page: safePage,
                        pagesize: pageSize,
                        version: KG_CLIENT_VERSION,
                    },
                    dedupeKey: `kg:search:${trimmed}:${safePage}`,
                });
                assertVerdictOk(response, "kg", "search/song");

                const data = response.data as IKgSongResponse;
                // ⚠️ 判 `status`，不判 `errcode`（后者恒为 0，见方法头）
                if (Number(data?.status) !== 1) {
                    deps.logger?.warn("kg 歌曲搜索返回失败状态，返回空结果", {
                        keyword: trimmed,
                        page: safePage,
                        status: data?.status,
                        error: data?.error,
                    });
                    return empty;
                }

                const rawList = Array.isArray(data?.data?.info) ? data.data?.info ?? [] : [];
                const total = toFiniteNumber(data?.data?.total);
                const songs: IRemoteSong[] = [];
                const seen = new Set<string>();
                for (const raw of rawList) {
                    // 复用 `mapSong`（歌单同一套），专辑名/封面直接用搜索条目自带的
                    const mapped = mapSong(raw, albumMetaOfSearchItem(raw));
                    // 没有 hash 的歌既不能播放也不能落库，直接剔除
                    if (!mapped.id || seen.has(mapped.id)) {
                        continue;
                    }
                    seen.add(mapped.id);
                    songs.push(mapped);
                }
                // ⚠️ 先截断再判 `isEnd`（平台会按自己的上限多给，顺序反了会让 UI 白翻一轮）
                const sliced = songs.slice(0, pageSize);

                return {
                    platform: "kg",
                    keyword: trimmed,
                    page: safePage,
                    pageSize,
                    total: total != null ? Math.floor(total) : sliced.length,
                    isEnd:
                        sliced.length === 0 ||
                        (total != null
                            ? safePage * pageSize >= total
                            : sliced.length < pageSize),
                    songs: sliced,
                };
            } catch (error) {
                deps.logger?.warn("kg 歌曲搜索失败，返回空结果", {
                    keyword: trimmed,
                    page: safePage,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },

        /**
         * 在线**专辑**搜索（`/api/v3/search/album`，免登录）。
         *
         * ## 接口
         * `GET http://mobilecdn.kugou.com/api/v3/search/album?format=json&keyword=<kw>&page=<p>&pagesize=<n>`
         *
         * ## 实测要点（2026-11，匿名可用）
         * - `data.info[]`：`albumid` / `albumname` / `singername` / `songcount` / `imgurl`；
         * - **`songcount` 直接可用**：`album/info` 的同名字段实测恒为 0，
         *   所以曲目数只取本条，**不要**再发一次详情请求（30 条约等于 30 次白请求）；
         * - `imgurl` 是带 `{size}` 的封面模板，走 `coverFromTemplate` 即可；
         * - `page` **1-based**，`pagesize` **硬顶 30**（与歌曲搜索同一套限制）；
         * - 成败看 `status === 1`（`errcode` 恒为 0，不能用来判错）。
         *
         * 失败 / 关键词为空 / `status !== 1` → `{ items: [], isEnd: true }`，**不抛错**：
         * 搜索页四个分桶并行渲染，一格失败不该拖垮整页（IPC 层也还有一层兜底）。
         * 但**不抛错 ≠ 不归一**：catch 里用 `toAdapterError` 把异常换成可读的统一错误
         * 再落日志，避免日志里出现 `[object Object]`。
         *
         * @param keyword 关键词
         * @param page 页码（**1-based**，直接透传给平台的 `page`）
         * @param limit 每页条数（缺省 30，钳到 `[1, 30]`）
         */
        async searchAlbums(
            keyword: string,
            page = 1,
            limit?: number,
        ): Promise<ISearchPage<IRemoteAlbumBrief>> {
            const trimmed = String(keyword ?? "").trim();
            const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
            const pageSize = clampBriefSearchLimit(limit);
            const EMPTY: ISearchPage<IRemoteAlbumBrief> = { items: [], isEnd: true };
            if (!trimmed) {
                return EMPTY;
            }

            try {
                const response = await request({
                    platform: "kg",
                    url: `${KG_API}/api/v3/search/album`,
                    params: {
                        format: "json",
                        keyword: trimmed,
                        page: safePage,
                        pagesize: pageSize,
                        version: KG_CLIENT_VERSION,
                    },
                    dedupeKey: `kg:album-search:${trimmed}:${safePage}:${pageSize}`,
                });
                assertVerdictOk(response, "kg", "search/album");

                const data = response.data as IKgSearchAlbumResponse;
                // ⚠️ 判 `status`，不判 `errcode`（后者恒为 0）
                if (Number(data?.status) !== 1) {
                    deps.logger?.warn("kg 专辑搜索返回失败状态，返回空结果", {
                        keyword: trimmed,
                        page: safePage,
                        status: data?.status,
                        error: data?.error,
                    });
                    return EMPTY;
                }

                const rawList = Array.isArray(data?.data?.info) ? data.data?.info ?? [] : [];
                // 缺 id / 缺专辑名的空壳卡片比少一张更糟，直接剔除
                const items = rawList
                    .map(mapSearchAlbum)
                    .filter((album) => album.id.length > 0 && album.title.length > 0)
                    // 平台深翻可能忽略 `pagesize` 多给，统一裁到本页条数
                    .slice(0, pageSize);
                const total = toFiniteNumber(data?.data?.total);

                return {
                    items,
                    total,
                    // 空页 / 已达总数 → 到底；总数未知时退回「本页是否取满」
                    isEnd:
                        items.length === 0 ||
                        (total != null
                            ? safePage * pageSize >= total
                            : items.length < pageSize),
                };
            } catch (error) {
                const normalized = toAdapterError(error, "kg", "search/album");
                deps.logger?.warn("kg 专辑搜索失败，返回空结果", {
                    keyword: trimmed,
                    page: safePage,
                    code: normalized.code,
                    message: normalized.message,
                    detail: normalized.detail,
                });
                return EMPTY;
            }
        },

        /**
         * 在线**歌单**搜索（`/api/v3/search/special`，免登录）。
         *
         * ## 接口
         * `GET http://mobilecdn.kugou.com/api/v3/search/special?format=json&keyword=<kw>&page=<p>&pagesize=<n>`
         *
         * ## 实测要点（2026-11，匿名可用）
         * - `data.info[]`：`specialid` / `specialname` / `nickname` / `songcount` /
         *   `playcount` / `imgurl`；
         * - 与歌单广场的 `plist/index` **只有创建者字段不同**（那边叫 `username`），
         *   所以映射直接复用 `mapSquareSheet`，只把 `nickname` 换名成 `username`；
         * - `specialid` 就是「网络歌单页」的 id（`/main/musicsheet/kg/<specialid>`），
         *   点开走 `getSheetDetail`，与广场卡片同一套链路；
         * - `page` **1-based**，`pagesize` **硬顶 30**。
         *
         * 失败 / 关键词为空 / `status !== 1` → `{ items: [], isEnd: true }`，**不抛错**
         * （理由同 `searchAlbums`），但 catch 里仍用 `toAdapterError` 归一错误再落日志。
         *
         * @param keyword 关键词
         * @param page 页码（**1-based**）
         * @param limit 每页条数（缺省 30，钳到 `[1, 30]`）
         */
        async searchSheets(
            keyword: string,
            page = 1,
            limit?: number,
        ): Promise<ISearchPage<IRemoteSheetBrief>> {
            const trimmed = String(keyword ?? "").trim();
            const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
            const pageSize = clampBriefSearchLimit(limit);
            const EMPTY: ISearchPage<IRemoteSheetBrief> = { items: [], isEnd: true };
            if (!trimmed) {
                return EMPTY;
            }

            try {
                const response = await request({
                    platform: "kg",
                    url: `${KG_API}/api/v3/search/special`,
                    params: {
                        format: "json",
                        keyword: trimmed,
                        page: safePage,
                        pagesize: pageSize,
                        version: KG_CLIENT_VERSION,
                    },
                    dedupeKey: `kg:sheet-search:${trimmed}:${safePage}:${pageSize}`,
                });
                assertVerdictOk(response, "kg", "search/special");

                const data = response.data as IKgSearchSheetResponse;
                if (Number(data?.status) !== 1) {
                    deps.logger?.warn("kg 歌单搜索返回失败状态，返回空结果", {
                        keyword: trimmed,
                        page: safePage,
                        status: data?.status,
                        error: data?.error,
                    });
                    return EMPTY;
                }

                const rawList = Array.isArray(data?.data?.info) ? data.data?.info ?? [] : [];
                const items = rawList
                    // 复用广场映射：只把 `nickname` 换成它认识的 `username`
                    .map((raw) =>
                        mapSquareSheet({
                            specialid: raw?.specialid,
                            specialname: raw?.specialname,
                            imgurl: raw?.imgurl,
                            songcount: raw?.songcount,
                            playcount: raw?.playcount,
                            username: raw?.nickname,
                        }),
                    )
                    .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0)
                    .slice(0, pageSize);
                const total = toFiniteNumber(data?.data?.total);

                return {
                    items,
                    total,
                    isEnd:
                        items.length === 0 ||
                        (total != null
                            ? safePage * pageSize >= total
                            : items.length < pageSize),
                };
            } catch (error) {
                const normalized = toAdapterError(error, "kg", "search/special");
                deps.logger?.warn("kg 歌单搜索失败，返回空结果", {
                    keyword: trimmed,
                    page: safePage,
                    code: normalized.code,
                    message: normalized.message,
                    detail: normalized.detail,
                });
                return EMPTY;
            }
        },

        /**
         * 按名字搜**歌手**（`/api/v3/search/singer`，免登录）。
         *
         * ## 接口
         * `GET http://mobilecdn.kugou.com/api/v3/search/singer?format=json&keyword=<kw>&page=1&pagesize=<n>&version=9108`
         *
         * ## 实测要点（2026-11，匿名可用）
         * - `data` **直接就是数组**（不是 `data.info`），条目只有 `singerid` + `singername`；
         * - `pagesize` / `page` **都无效**：传 5 回 10 条，传 `page=2` 还是同一批 10 条；
         * - **没有头像**（`avatar` 恒 `undefined`，UI 用占位图，不编造地址）、没有别名、没有数量。
         *
         * 失败 / 关键词为空 / `status !== 1` → **空数组**，**不抛错**
         * （契约：调用方会接着试下一个平台）。
         *
         * @param keyword 歌手名
         * @param limit 条数（缺省 5，钳到 `[1, 10]`）
         */
        async searchArtists(keyword: string, limit?: number): Promise<IRemoteArtistBrief[]> {
            const trimmed = String(keyword ?? "").trim();
            if (!trimmed) {
                return [];
            }
            const safeLimit = clampArtistSearchLimit(limit);
            try {
                const response = await request({
                    platform: "kg",
                    url: `${KG_API}/api/v3/search/singer`,
                    params: {
                        format: "json",
                        keyword: trimmed,
                        page: 1,
                        pagesize: safeLimit,
                        version: KG_CLIENT_VERSION,
                    },
                    dedupeKey: `kg:artist-search:${trimmed}:${safeLimit}`,
                });
                assertVerdictOk(response, "kg", "search/singer");

                const data = response.data as IKgSearchSingerResponse;
                // ⚠️ 判 `status`，不判 `errcode`（后者恒为 0，与专辑/歌单搜索同一套坑）
                if (Number(data?.status) !== 1) {
                    deps.logger?.warn("kg 歌手搜索返回失败状态，返回空列表", {
                        keyword: trimmed,
                        status: data?.status,
                        error: data?.error,
                    });
                    return [];
                }

                const rawList = Array.isArray(data?.data) ? data.data ?? [] : [];
                // 缺 id / 缺名字的空壳卡片比少一张更糟，直接剔除
                const artists: IRemoteArtistBrief[] = [];
                const seen = new Set<string>();
                for (const raw of rawList) {
                    const mapped = mapArtistBrief(raw);
                    if (!mapped.id || !mapped.name || seen.has(mapped.id)) {
                        continue;
                    }
                    seen.add(mapped.id);
                    artists.push(mapped);
                    // 平台固定给 10 条，要更少时本地截断
                    if (artists.length >= safeLimit) {
                        break;
                    }
                }

                /**
                 * 补头像：`search/singer` 只回 id + name（实测），搜索卡默认用占位图。
                 * 头像只有 `singer/info` 有，这里逐条补拉 —— 与 `getArtistDetail` 共用
                 * `kg:artist-info:${id}` 这个 dedupeKey，点进详情时不会重复请求。
                 * 单条失败只让那张卡继续用占位图，绝不影响整批搜索结果。
                 */
                return await Promise.all(
                    artists.map(async (artist) => {
                        if (!artist.id) {
                            return artist;
                        }
                        try {
                            const infoResponse = await request({
                                platform: "kg",
                                url: `${KG_API}/api/v3/singer/info`,
                                params: { singerid: artist.id, version: KG_CLIENT_VERSION },
                                dedupeKey: `kg:artist-info:${artist.id}`,
                            });
                            assertVerdictOk(infoResponse, "kg", "singer/info");
                            const infoData = infoResponse.data as IKgSingerInfoResponse;
                            assertKgStatus(
                                { status: infoData?.status, error: infoData?.error },
                                infoResponse,
                                "singer/info",
                            );
                            const avatar = coverFromTemplate(
                                infoData?.data?.imgurl,
                                KG_ARTIST_AVATAR_SIZE,
                            );
                            return avatar ? { ...artist, avatar } : artist;
                        } catch {
                            // 补头像失败不影响搜索结果，卡片继续用占位图
                            return artist;
                        }
                    }),
                );
            } catch (error) {
                const normalized = toAdapterError(error, "kg", "search/singer");
                deps.logger?.warn("kg 歌手搜索失败，返回空列表", {
                    keyword: trimmed,
                    code: normalized.code,
                    message: normalized.message,
                    detail: normalized.detail,
                });
                return [];
            }
        },

        /**
         * 歌手歌曲（分页，`/api/v3/singer/song`，免登录，**按平台热度序**）。
         *
         * `data.total` 是真实总数（周杰伦 1875），`hasMore` 用它自己算（不信任何 `more` 字段）。
         * 失败 / id 为空 → `{ songs: [], hasMore: false }`，**不抛错**。
         *
         * @param artistId 歌手 id（`searchArtists` 返回的 `singerid`）
         * @param page 页码（1-based）
         * @param limit 每页条数（缺省 100，钳到 `[1, 100]`）
         */
        async getArtistSongs(
            artistId: string,
            page: number,
            limit?: number,
        ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }> {
            const id = await resolveArtistId(artistId);
            if (!id) {
                return { songs: [], hasMore: false };
            }
            const safePage = normalizeArtistPage(page);
            const size = clampArtistSongLimit(limit);
            try {
                return await fetchArtistSongs(id, safePage, size);
            } catch (error) {
                const normalized = toAdapterError(error, "kg", "getArtistSongs");
                deps.logger?.warn("kg 歌手歌曲拉取失败，返回空页", {
                    artistId: id,
                    page: safePage,
                    limit: size,
                    code: normalized.code,
                    message: normalized.message,
                });
                return { songs: [], hasMore: false };
            }
        },

        /**
         * 歌手详情 + 第一页热门歌曲（`/api/v3/singer/info` + `/api/v3/singer/song`）。
         *
         * ## 两个请求各管一段，**互不连坐**
         * - `singer/info`：名字 / 头像模板 / 简介（`profile` 优先，回退 `intro`）/
         *   `songcount` / `albumcount`；
         * - `singer/song`：第一页曲目（`page=1`，条数 = 调用方的 `limit`）+ `total`。
         *
         * 资料失败但曲目成功时，仍然返回曲目（`name` 保持空串，页面会落到
         * 「没拿到这个歌手的信息」）。**不**从 `filename` 里反推名字 ——
         * 合唱曲的 `filename` 是「A、B - 歌名」，反推会挂上别人的名字。
         *
         * 失败 / id 为空 → 空歌手（`name: ""`、`songs: []`），**不抛错**。
         *
         * @param artistId 歌手 id：纯数字 `singerid`，或 `artist:<平台>:id:<singerid>`；
         *   `artist:<平台>:name:<名字>` 会先按**精确同名**反查一次（见 `resolveArtistId`）
         * @param limit 歌曲条数（缺省 100，钳到 `[1, 100]`）
         */
        async getArtistDetail(artistId: string, limit?: number): Promise<IRemoteArtist> {
            const id = await resolveArtistId(artistId);
            const size = clampArtistSongLimit(limit);
            const empty: IRemoteArtist = { platform: "kg", id, name: "", songs: [] };
            if (!id) {
                return empty;
            }

            /** ① 资料（失败只少一段资料，不影响下面的曲目） */
            let brief: IRemoteArtistBrief | null = null;
            let description: string | undefined;
            try {
                const response = await request({
                    platform: "kg",
                    url: `${KG_API}/api/v3/singer/info`,
                    params: { singerid: id, version: KG_CLIENT_VERSION },
                    dedupeKey: `kg:artist-info:${id}`,
                });
                assertVerdictOk(response, "kg", "singer/info");

                const data = response.data as IKgSingerInfoResponse;
                assertKgStatus(
                    { status: data?.status, error: data?.error },
                    response,
                    "singer/info",
                );
                const info = data?.data;
                if (!info || typeof info.singername !== "string" || !info.singername.trim()) {
                    deps.logger?.warn("kg 歌手详情为空，只返回歌曲", { artistId: id });
                } else {
                    brief = mapSingerBrief(info, id);
                    const profile = typeof info.profile === "string" ? info.profile.trim() : "";
                    const intro = typeof info.intro === "string" ? info.intro.trim() : "";
                    description = profile || intro || undefined;
                }
            } catch (error) {
                const normalized = toAdapterError(error, "kg", "getArtistDetail(info)");
                deps.logger?.warn("kg 歌手详情拉取失败，只返回歌曲", {
                    artistId: id,
                    code: normalized.code,
                    message: normalized.message,
                });
            }

            /** ② 第一页歌曲 */
            let songs: IRemoteSong[] = [];
            let total = brief?.songCount;
            let hasMoreSongs = false;
            try {
                const page = await fetchArtistSongs(id, 1, size);
                songs = page.songs;
                total = page.total ?? total;
                hasMoreSongs = page.hasMore;
            } catch (error) {
                const normalized = toAdapterError(error, "kg", "getArtistDetail(songs)");
                deps.logger?.warn("kg 歌手歌曲拉取失败，返回空歌手", {
                    artistId: id,
                    limit: size,
                    code: normalized.code,
                    message: normalized.message,
                });
            }

            if (!brief) {
                // 资料没拿到：名字留空（页面走「没拿到信息」），但曲目照给
                return { ...empty, songs, total, hasMoreSongs };
            }
            return { ...brief, description, songs, total, hasMoreSongs };
        },

        /**
         * 歌手的专辑列表（`/api/v3/singer/album`，免登录，**列表页口径：不带曲目**）。
         *
         * 实测（2026-11）：`data.total` 是真实张数（周杰伦 49），每条带
         * `albumid` / `albumname` / `songcount` / `publishtime` / `imgurl`（`{size}` 模板）。
         * 点进专辑仍然走 `getAlbumDetail(albumid)`。
         *
         * 只发**一次**请求：`pagesize` 取调用方的 `limit`（≤100），不做适配器内部翻页
         * —— 歌手页的专辑是横向卡片行，一次拉够即可。
         *
         * 失败 / id 为空 → 空数组，**不抛错**。
         *
         * @param artistId 歌手 id
         * @param limit 最多多少张（缺省 50，钳到 `[1, 100]`）
         */
        async getArtistAlbums(artistId: string, limit?: number): Promise<IRemoteAlbum[]> {
            const id = await resolveArtistId(artistId);
            if (!id) {
                return [];
            }
            const size = clampArtistAlbumLimit(limit);
            try {
                const response = await request({
                    platform: "kg",
                    url: `${KG_API}/api/v3/singer/album`,
                    params: {
                        singerid: id,
                        page: 1,
                        pagesize: size,
                        version: KG_CLIENT_VERSION,
                    },
                    dedupeKey: `kg:artist-albums:${id}:${size}`,
                });
                assertVerdictOk(response, "kg", "singer/album");

                const data = response.data as IKgSingerAlbumResponse;
                if (Number(data?.status) !== 1) {
                    deps.logger?.warn("kg 歌手专辑列表返回失败状态，返回空列表", {
                        artistId: id,
                        status: data?.status,
                        error: data?.error,
                    });
                    return [];
                }

                const rawList = Array.isArray(data?.data?.info) ? data.data?.info ?? [] : [];
                const albums: IRemoteAlbum[] = [];
                const seen = new Set<string>();
                for (const raw of rawList) {
                    const mapped = mapSingerAlbum(raw);
                    if (!mapped.id || !mapped.title || seen.has(mapped.id)) {
                        continue;
                    }
                    seen.add(mapped.id);
                    albums.push(mapped);
                    if (albums.length >= size) {
                        break;
                    }
                }
                return albums;
            } catch (error) {
                const normalized = toAdapterError(error, "kg", "singer/album");
                deps.logger?.warn("kg 歌手专辑列表拉取失败，返回空列表", {
                    artistId: id,
                    limit: size,
                    code: normalized.code,
                    message: normalized.message,
                });
                return [];
            }
        },

        /**
         * 给搜索结果补封面（**只补没封面的**，按 `albumId` 去重 + 跨请求缓存）。
         *
         * 为什么还需要它：搜索接口大多数条目自带 `trans_param.union_cover`（已在 `search`
         * 里直接用掉了），但少数条目没有 —— 这些走一次 `album/info`
         * （复用 `fetchAlbumMeta`：同请求内按 albumId 去重、并发 6、结果进 `albumCache`）。
         *
         * ⚠️ `album/info` **不支持逗号批量**：实测 `albumid=966846,958909` 直接
         * `status:0` + 无 `data`，所以只能逐个请求 —— 这也是必须去重 + 缓存的原因。
         *
         * 补不到就保持 `undefined`（UI 自己有占位图），**不抛错**。
         *
         * @param songs 搜索结果
         * @returns 补过封面的新数组（不修改入参）
         */
        async hydrateSearchCovers(songs: IRemoteSong[]): Promise<IRemoteSong[]> {
            const list = Array.isArray(songs) ? songs : [];
            const missing: string[] = [];
            for (const song of list) {
                if (song.artwork) {
                    continue;
                }
                const albumId = typeof song.albumId === "string" ? song.albumId.trim() : "";
                if (albumId && !missing.includes(albumId)) {
                    missing.push(albumId);
                }
            }
            if (!missing.length) {
                return list;
            }

            let albumMeta: Map<string, IKgAlbumMeta>;
            try {
                albumMeta = await fetchAlbumMeta(missing);
            } catch (error) {
                // 补封面失败**不能**让搜索结果整体失败
                deps.logger?.warn("kg 搜索补封面失败，保持原样返回", {
                    albums: missing.length,
                    error: error instanceof Error ? error.message : String(error),
                });
                return list;
            }
            if (!albumMeta.size) {
                return list;
            }

            return list.map((song) => {
                if (song.artwork) {
                    return song;
                }
                const albumId = typeof song.albumId === "string" ? song.albumId.trim() : "";
                const meta = albumId ? albumMeta.get(albumId) : undefined;
                if (!meta?.artwork) {
                    return song;
                }
                return { ...song, artwork: meta.artwork, album: song.album ?? meta.album };
            });
        },
        parseSongId(urlLike: string): string | null {
            const parsed = parseSheetLink(urlLike);
            return parsed.platform === "kg" && parsed.kind === "song" ? parsed.sheetId : null;
        },
        async getSheetDetail(sheetId: string) {
            try {
                return await getSheetDetail(sheetId);
            } catch (error) {
                throw toAdapterError(error, "kg", "getSheetDetail");
            }
        },
        /**
         * 专辑详情（全量曲目）。
         *
         * 账号「收藏的专辑」卡片点开就走这里（id = 酷狗 `musiclib_id`）。
         * 失败归一成适配器错误，由 `performGetAlbumDetail` 收敛成空专辑。
         */
        async getAlbumDetail(albumId: string) {
            try {
                return await getAlbumDetail(albumId);
            } catch (error) {
                throw toAdapterError(error, "kg", "getAlbumDetail");
            }
        },

        /**
         * 首页 feed（**只有 `hot` 可用**）。
         *
         * - `hot` → `/api/v3/rank/song?rankid=8888`（酷狗热歌榜，标准 JSON）；
         * - `new` → **`[]`**：酷狗新歌**没有总榜 API**，只有 HTML 榜单页。
         *   抓 HTML 解析属于「结构一改就全废」的脆弱方案，不做 —— 宁可返回空。
         * - `daily` → 「每日推荐」接口（`everyday_song_recommend`）。**匿名也回 30 首**
         *   （实测 `song_list_size: 30`），登录后变成账号个性化；失败返回 `[]`。
         *
         * @param kind 卡片类型
         * @param limit 条数上限（钳到 `[1, 100]`）
         */
        async getFeed(kind: FeedKind, limit?: number): Promise<IRemoteSong[]> {
            const safeLimit = clampFeedLimit(limit, FEED_DEFAULT_LIMIT[kind] ?? FEED_DEFAULT_LIMIT.hot);
            if (kind === "daily") {
                return fetchDailyRecommend(safeLimit);
            }
            if (kind !== "hot") {
                return [];
            }
            return fetchHotRank(safeLimit);
        },
        /**
         * 平台私人 FM（`/v2/personal_recommend`，只读无限流）。
         *
         * 首页「电台」的酷狗私人 FM 卡点击后由刷歌引擎持续调用本方法。
         * 服务端按账号口味返回下一批（**状态化**：每次调用都是一批新歌），
         * 因此适配器内部不需要分页游标，调用方反复拉即可源源不断。
         *
         * ## 模式参数（**不再写死**）
         *
         * 包内文档（`kugoumusicapi/docs/README.md` §私人 FM）明确：
         * - `mode`：`normal` 发现 / `small` 小众 / `peak` 30s（默认 `normal`）；
         * - `song_pool_id`：手机版 AI 池 0/1/2（Alpha / Beta / Gamma）。
         *
         * 传进来的值先过 {@link normalizeKgFmMode} / {@link normalizeKgFmPoolId}，
         * 非法值**不发**（让包用默认值），绝不把脏参数塞给签名链路。
         * 池 id 走 `options.scene`（不同平台的 `scene` 语义各自定义，见 `shuffle-fm/source.ts`）。
         *
         * 上游固定返回 `data.song_list`（个别版本是 `recommend_list` / `list`），
         * 字段形状与「每日推荐」相近（`filename` / `hash` / `time_length` /
         * `sizable_cover` / `singerinfo`），也兼容库曲目形状（`name` / `timelen` /
         * `cover`）—— 两种都走 {@link normalizeDailySong} + {@link mapSong}。
         *
         * ⚠️ 桥返回的 `result.data` 是**整份响应体**，所以 `song_list` 在 `body.data` 里
         * 而不是顶层 —— 解析一律走 {@link kgNestedArray}（顶层 / `body.data` /
         * `body.data.result` 三种已知形态），不要退回只看顶层的 `kgArray`。
         *
         * 约定：**永不抛异常**，桥不可用 / 失败一律回空数组。
         *
         * @param options `limit` + `mode`（normal/small/peak）+ `scene`（FM 池 id 0/1/2）
         * @returns 统一歌曲结构
         */
        async getPersonalFm(
            options?: { mode?: string; scene?: string | null; limit?: number },
        ): Promise<IRemoteSong[]> {
            const bridge = likedBridge();
            if (!bridge) {
                deps.logger?.warn("kg 私人 FM 跳过：请求桥不可用");
                return [];
            }
            const limit = Math.max(1, Math.min(Math.floor(Number(options?.limit) || 20), 100));
            const mode = normalizeKgFmMode(options?.mode);
            const poolId = normalizeKgFmPoolId(options?.scene);
            try {
                const result = await bridge.request<unknown>("personal_fm", {
                    action: "play",
                    remain_songcnt: 0,
                    ...(mode ? { mode } : {}),
                    ...(poolId !== undefined ? { song_pool_id: poolId } : {}),
                });
                if (!result.ok) {
                    return [];
                }
                const body = kgBody(result as { ok: boolean; data?: unknown });
                // 真实响应是 `{ status, data: { song_list: [...] } }`，必须允许嵌套解包
                const rows = kgNestedArray(body, [
                    "song_list",
                    "recommend_list",
                    "list",
                    "info",
                    "songs",
                    "playlist",
                    "data",
                ]) as Array<IKgDailySong & { name?: string; timelen?: number; cover?: string }>;
                const songs: IRemoteSong[] = [];
                const seen = new Set<string>();
                for (const raw of rows) {
                    if (!raw || typeof raw !== "object") {
                        continue;
                    }
                    const base: IKgDailySong = { ...raw };
                    if (!base.filename && typeof raw.name === "string") {
                        base.filename = raw.name.replace(/\.(mp3|flac|m4a|ape|ogg|wav)$/i, "");
                    }
                    const normalized = normalizeDailySong(base);
                    if (
                        normalized.duration === undefined &&
                        typeof raw.timelen === "number" &&
                        raw.timelen > 0
                    ) {
                        normalized.duration = Math.round(raw.timelen / 1000);
                    }
                    // 封面兼容三种来源：日推/榜单的 `sizable_cover`、库曲目的 `cover`、
                    // 以及真实私人 FM 条目上的 `trans_param.union_cover`（模板占位）
                    const artwork =
                        coverFromTemplate(raw.sizable_cover ?? raw.cover) ??
                        coverFromTemplate(raw.trans_param?.union_cover);
                    const album =
                        typeof (raw as { album_name?: unknown }).album_name === "string"
                            ? String((raw as { album_name?: unknown }).album_name)
                            : undefined;
                    const mapped = mapSong(normalized, { album, artwork });
                    if (!mapped.id || !mapped.title || seen.has(mapped.id)) {
                        continue;
                    }
                    seen.add(mapped.id);
                    songs.push(mapped);
                    if (songs.length >= limit) {
                        break;
                    }
                }
                return songs;
            } catch (error) {
                deps.logger?.warn("kg 私人 FM 请求失败（返回空）", error);
                return [];
            }
        },
        /**
         * 账号「每日推荐」（规则：登录了几个平台就取几家）。
         *
         * 与 `getFeed("daily")` 是同一个接口，差别只在语义：这里由账号日推链路调用，
         * 有登录态时签名参数里会带 `token` / `userid`。
         *
         * @param limit 期望条数（默认 30）
         */
        async getAccountDailyRecommend(limit?: number): Promise<IRemoteSong[]> {
            return fetchDailyRecommend(limit ?? 30);
        },

        /**
         * 账号推荐 5 分类（2026-11-17 真网络逐类验证）。
         *
         * | kind | 数据源 | 登录 |
         * | --- | --- | --- |
         * | daily | `everyday_song_recommend`（匿名也回 30 首，登录后个性化） | 否 |
         * | featured | `getSheetSquare()`：公开推荐歌单（与 wy/tx 同为 `itemType:'sheet'`） | 否 |
         * | radio | `getFeed("hot")` + `getToplists()` 榜单详情（热歌并入电台，符合规则 b） | 否 |
         * | liked | `get_all_list` 里 `global_collection_id` 匹配 `collection_*_2_0` 的「我喜欢」 | 是 |
         * | playlists | `get_all_list` 的其余创建/收藏歌单 | 是 |
         *
         * 未登录分类返回 `{ available:false, needLogin:true }`，不支持 / 失败返回
         * `{ available:false }`，**一律不抛异常**。
         *
         * @param kind 分类 key
         * @param limit 条数上限（钳到 `[1,100]`）
         * @param page 第几页（**仅 `featured` 用**，1 起，默认 1）
         */
        async getAccountFeed(kind: AccountFeedKind, limit = 30, page = 1): Promise<IAccountFeedPage> {
            const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 30));
            /** 歌单广场的页码（1 起，非法值回 1） */
            const safePage = Math.max(1, Math.floor(Number(page) || 1));
            /**
             * 歌单广场只有 {@link KG_SQUARE_MAX_PAGES} 页（第 21 页接口回 `total:0`
             * + 一条垃圾数据）。超过就**绕回第 1 页**：连着点「换一批」时内容一直
             * 在换，而不是第 20 页之后永远停在同一批。
             */
            const squarePage = ((safePage - 1) % KG_SQUARE_MAX_PAGES) + 1;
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
                    case "daily": {
                        const songs = (await this.getAccountDailyRecommend?.(safeLimit)) ?? [];
                        if (!songs.length) {
                            return empty();
                        }
                        return {
                            available: true,
                            needLogin: false,
                            itemType: "song",
                            items: songs.slice(0, safeLimit),
                            hasMore: false,
                        };
                    }
                    case "featured": {
                        /**
                         * 精选 = **公开推荐歌单**，与 wy/tx 的 `itemType:'sheet'` 对齐。
                         *
                         * 不能再返回热歌：聚合器（`renderer/core/account-feed`）以首个有数据
                         * 平台的 `itemType` 为准、异类型整份跳过 —— 返回 song 会让三家同时登录时
                         * 酷狗内容被静默丢掉，只登录酷狗时 F 的推荐歌单页也会直接空。
                         *
                         * `getSheetSquare` 的 `tagId` 被适配器忽略（酷狗没有分类接口），
                         * 它本身就是「推荐歌单」全量流；`limit` 由适配器本地截断。
                         *
                         * **换一批**：`page` 透传给歌单广场（平台固定 30 条/页、上限 20 页），
                         * 所以同一入参再问一次能拿到下一批歌单；超过 20 页绕回第 1 页
                         * （见上面的 `squarePage`）。
                         */
                        const square = await this.getSheetSquare?.({
                            tagId: KG_SQUARE_TAG_ID,
                            page: squarePage,
                            limit: safeLimit,
                        });
                        const sheets = Array.isArray(square?.sheets)
                            ? square.sheets.slice(0, safeLimit)
                            : [];
                        if (!sheets.length) {
                            return empty({ itemType: "sheet" });
                        }
                        return {
                            available: true,
                            needLogin: false,
                            itemType: "sheet",
                            items: sheets,
                            hasMore: square?.hasMore === true,
                        };
                    }
                    case "radio": {
                        /**
                         * 电台 = 热歌榜 + 另一张官方榜单的并集（去重）。
                         *
                         * featured 改成歌单后，原来的热歌流不能丢（用户规则 b：最近热门→电台）。
                         * 热歌榜（8888）放最前；再从榜单列表里挑一张**不同于 8888** 的榜，
                         * 保证「电台」不是 `featured` 的重复内容。
                         */
                        const hot = (await this.getFeed?.("hot", safeLimit)) ?? [];
                        const toplists: IRemoteSheet[] = (await this.getToplists?.()) ?? [];
                        const station =
                            toplists.find((item) => item.id !== KG_HOT_RANK_ID) ?? toplists[0];
                        const detail = station ? await this.getToplistDetail?.(station.id) : undefined;
                        const ranked = Array.isArray(detail?.songs) ? detail.songs : [];

                        const songs: IRemoteSong[] = [];
                        const seen = new Set<string>();
                        for (const song of [...hot, ...ranked]) {
                            if (!song?.id || seen.has(song.id)) {
                                continue;
                            }
                            seen.add(song.id);
                            songs.push(song);
                            if (songs.length >= safeLimit) {
                                break;
                            }
                        }
                        if (!songs.length) {
                            return empty();
                        }
                        return {
                            available: true,
                            needLogin: false,
                            itemType: "song",
                            items: songs,
                            hasMore: hot.length + ranked.length > songs.length,
                        };
                    }
                    case "liked":
                    case "playlists": {
                        const { needLogin, list } = await fetchAccountPlaylists();
                        if (needLogin) {
                            return empty({ needLogin: true, itemType: "sheet" });
                        }
                        const sheets = pickKgUserPlaylists(list, kind, safeLimit);
                        if (!sheets.length) {
                            return empty({ itemType: "sheet" });
                        }
                        return {
                            available: true,
                            needLogin: false,
                            itemType: "sheet",
                            items: sheets,
                            hasMore: list.length > sheets.length,
                        };
                    }
                    default:
                        return empty();
                }
            } catch (error) {
                deps.logger?.warn("kg 账号推荐分类失败", {
                    kind,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty();
            }
        },

        /**
         * 账号「收藏的专辑」（真网络实测 2026-11-18）。
         *
         * 接口与账号歌单同一条：`POST /v7/get_all_list`（Android 签名），
         * 只是 `type` 换成 {@link KG_CLOUDLIST_TYPE_ALBUMS}（=5）。
         *
         * 判据：
         * 1. cookie 里缺 `token` / `userid`，或网关回 `error_code:20006` → `needLogin:true`；
         * 2. 其余失败 / 真没有收藏 → `available:false`：**这两种情况区分不出来**
         *    （网关失败也回空 `info`），与其编一个「空收藏」的结论，不如让 UI 隐藏这一栏；
         * 3. 成功 → 用 {@link mapKgUserAlbum} 映射，缺 `musiclib_id` 的官方合集被丢掉
         *    （它们过不了 `album/info`，展示出来就是坏链）。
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
                const { needLogin, list } = await fetchCloudList(KG_CLOUDLIST_TYPE_ALBUMS);
                if (needLogin) {
                    return empty({ needLogin: true });
                }
                const items: IRemoteAlbumBrief[] = [];
                let skipped = 0;
                for (const raw of list) {
                    const album = mapKgUserAlbum(raw);
                    if (album) {
                        items.push(album);
                    } else {
                        skipped += 1;
                    }
                    if (items.length >= safeLimit) {
                        break;
                    }
                }
                if (skipped > 0) {
                    // 缺 `musiclib_id` 的条目（自建 / 官方合集）一律丢弃：留着就是坏链
                    deps.logger?.warn("kg 收藏专辑：缺 musiclib_id 的条目已跳过（点进去没有曲目）", {
                        skipped,
                        total: list.length,
                    });
                }
                if (!items.length) {
                    return empty();
                }
                return { available: true, needLogin: false, items };
            } catch (error) {
                deps.logger?.warn("kg 收藏专辑失败", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty();
            }
        },

        /**
         * **收藏写入：按「探针未通过」判定为 unsupported** —— 一个请求都不发。
         *
         * ## 为什么是 unsupported 而不是「先写着试试」
         *
         * 无凭证探针（2026-11-29，本机直连 `https://gateway.kugou.com`，请求头只带
         * `dfid/mid/clienttime/kg-rc/UA`，**不带任何 cookie / token**，签名用
         * {@link signKgAndroid} 但 `userid=0 / token=""`）的实测结果（**全部脱敏，
         * 未打印任何凭证**）。
         *
         * ### 第一轮：先摸端点
         *
         * | 端点 | HTTP | 业务码 | 判读 |
         * | --- | --- | --- | --- |
         * | `POST /cloudlist/service?command=1`（加歌） | 404 | — | 路径不存在（openresty HTML） |
         * | `POST /cloudlist/service?command=2`（删歌） | 404 | — | 路径不存在 |
         * | `POST /cloudlist/service`（无 command） | 404 | — | 路径不存在 |
         * | `POST /cloudlist/add_song` | 404 | — | 路径不存在 |
         * | `POST /cloudlist/del_song` | 404 | — | 路径不存在 |
         * | `POST /v2/del_song` | 404 | — | 路径不存在 |
         * | `POST /v2/add_song` | 200 | `status:0 error_code:20010` | **无判读力**（见下） |
         * | 对照 `POST /v7/get_all_list`（线上已知可读） | 200 | `status:0 error_code:20010` | 20010 = 缺凭证 |
         *
         * ### 第二轮：加反例，确认「20010 不能证明路径存在」
         *
         * | 端点 | HTTP | 业务码 | 判读 |
         * | --- | --- | --- | --- |
         * | **反例** `POST /v2/add_song__nope__`（故意瞎写的路径） | 200 | `status:0 error_code:20010` | **与真候选同一个码** |
         * | **反例** `POST /cloudlist/__nope__`（故意瞎写） | 404 | — | `cloudlist/*` 的 404 是真 404 |
         * | `POST /v1/add_song` | 200 | 20010 | 无判读力 |
         * | `POST /v4/add_song` | 200 | 20010 | 无判读力 |
         * | `POST /v2/add_song?command=2`（想用查询串表达删除） | 200 | 20010 | 无判读力 |
         * | `POST /v2/add_song?action=del` | 200 | 20010 | 无判读力 |
         * | `POST /v2/add_song`（**不带** `x-router` 头） | 200 | 20010 | 无判读力（说明网关不看这个头） |
         * | `POST /v2/add_song`（**改成 GET**） | 200 | 20010 | 无判读力（说明也不是方法不匹配） |
         * | `POST /v2/delete_song` / `/v2/remove_song` | 404 | — | 路径不存在 |
         * | `POST https://mobilecdn.kugou.com/v2/add_song`（换主机） | 网络异常 | — | 该主机不可达，未采用 |
         *
         * ### 结论：为什么「20010」不能证明端点存在
         *
         * 看两轮里的**反例**：
         * 1. 故意写错的 `/v2/add_song__nope__` 与真候选 `/v2/add_song` 回的是
         *    **逐字节相同**的 `{"data":"","status":0,"error_code":20010}`；
         * 2. 线上**已知可用**的 `/v7/get_all_list` 在无凭证下也是这个码。
         *
         * 也就是说 `20010` 是网关在**路由匹配之前**做的「缺凭证 / 签名不合格」统一拒绝，
         * 它**不携带任何路径存在性信息**（若它代表「路径存在但未登录」，反例就该 404）。
         * 所以「`v2/add_song` 回 20010」既不能证明它存在、也不能证明它不存在 ——
         * **无凭证时无法判定**。
         *
         * 反过来，`cloudlist/*` 前缀下所有候选（含反例）都是真 404，说明那批确实没有。
         *
         * 按约定（「探针发现必须先登录才能判断端点存在 → 保守判 unsupported，不猜」），
         * 这里返回 unsupported。**猜错的代价**：用户点了♥️、本地显示已收藏、
         * 平台侧永远没有 —— 一个静默的数据不一致，比「暂不支持」糟得多。
         *
         * ### 复现方式（后人要复核时）
         *
         * 1. `POST https://gateway.kugou.com/v2/add_song`，body `{ userid:0, token:"", listid:"collection_0_0_2_0", type:0, data:[{hash:"0".repeat(32), name:"probe"}] }`；
         * 2. 查询串带 `dfid/mid/uuid/appid=1005/clientver=20489/clienttime/plat=1/signature`，
         *    头带 `x-router: cloudlist.service.kugou.com` + `Content-Type: application/json`；
         * 3. **必须同时**跑一条故意瞎写的路径（如 `/v2/add_song__nope__`）作反例 ——
         *    只测真候选会把 `20010` 误读成「端点存在」。
         *
         * ## 什么时候能升级成真实现
         *
         * 需要在**真机登录态**下复测 `v2/add_song`（`command=1` 加 / 删除方式待定），
         * 确认参数（`listid` 取「我喜欢」那条的 `global_collection_id`、
         * `data[].hash` 用本适配器的 `IRemoteSong.id`）与签名（{@link signKgAndroid}）
         * 都成立后再接。当前一律返回 unsupported，渲染层据此提示「酷狗暂不支持同步」，
         * **本地收藏照常保留**。
         *
         * @param input 平台 + 歌曲 id（kg 的 id 是 `hash`）
         * @param liked 目标状态（当前实现忽略）
         * @returns 恒为 `{ ok:false, reason:"unsupported" }`
         */
        /**
         * **账号「我喜欢」歌单**（读全量曲目，用于同步与兜底判定）。
         *
         * ## 为什么不用 `getAccountFeed("liked")`
         *
         * 那个返回的是**歌单摘要**（`itemType: "sheet"`），连一首歌都没有
          * （见本文件 `getAccountFeed` 的 `case "liked"`）。同步链路要的是歌曲本身。
          *
          * ## 数据来源（**专用接口优先 + 订阅歌单回落**，1.2.0）
          *
          * 1. **订阅歌单回落（优先）**：`v7/get_all_list`（账号歌单，与首页「收藏歌单」
          *    同一条已验证接口）→ 命中「我喜欢」→ `v4/get_list_all_file` 读曲目。
          *    这两条都是真机验证过、且不依赖远程桥装配的 HTTP 接口。
          * 2. **请求桥（兜底）**：`user_playlist` → `playlist_track_all`。桥可用时保留，
          *    但**不再**是唯一来源 —— 桥不可用不等于「平台不支持」。
          *
          * ## 三态（改造前 `available:false` 把失败也算成「不支持」）
          *
          * - 未登录 → `needLogin:true`（**不是空列表**）；
          * - 读到但确实没有「我喜欢」/ 歌单为空 → `available:true, songs:[]`（**空，不是失败**）；
          * - 请求失败 → `available:false` + `error`（合并摘要显示「读取失败」，不再显示「不支持」）；
          * - `whole:false` = 读到保护上限还没到底（调用方**禁止**据此判定「平台已取消」）。
          *
          * @param options.limit 最多读多少首（缺省 3000）
          * @returns 一页（**永不抛异常**）
          */
        async getLikedSongs(options?: { limit?: number }): Promise<ILikedSongsPage> {
            /**
             * 失败页：带上 `error` 让合并编排层归成「读取失败」，
             * **不能**留空 `error`（那会被当成「平台不支持」）。
             */
            const failed = (detail: string): ILikedSongsPage => ({
                available: false,
                needLogin: false,
                whole: false,
                songs: [],
                error: detail,
            });
            const requested = Math.floor(options?.limit ?? KG_LIKED_DEFAULT_LIMIT);
            const limit = Math.max(
                1,
                Math.min(
                    KG_LIKED_DEFAULT_LIMIT,
                    Number.isFinite(requested) ? requested : KG_LIKED_DEFAULT_LIMIT,
                ),
            );

            try {
                /** 请求桥：云列表拿到 `global_collection_id` 时可直接按 id 读，省一次 `user_playlist` */
                const bridge = likedBridge();
                // ── ① 订阅歌单回落（云列表，真机已验证） ──
                const cloud = await findLikedCollectionViaCloudList();
                if (cloud.kind === "needLogin") {
                    return { available: true, needLogin: true, whole: false, songs: [] };
                }
                if (cloud.kind === "empty") {
                    // 账号确实没有「我喜欢」：空集合，不是失败
                    return { available: true, needLogin: false, whole: true, total: 0, songs: [] };
                }
                if (cloud.kind === "ok") {
                    const read = await readLikedSongsViaCloudList(cloud.listId, limit);
                    if (read.kind === "ok") {
                        return {
                            available: true,
                            needLogin: false,
                            whole: read.whole,
                            total: read.songs.length,
                            songs: read.songs,
                        };
                    }
                    deps.logger?.warn("kg 我喜欢云列表曲目读取失败，回落到请求桥", {
                        listId: cloud.listId,
                    });
                    /**
                     * 云列表已经给出了 `global_collection_id`：桥可用时直接按它读曲目，
                     * 不必再列一次 `user_playlist`（少一次请求、少一次风控面）。
                     */
                    if (bridge && cloud.globalCollectionId) {
                        const bridgeRead = await readLikedRows(bridge, cloud.globalCollectionId, {
                            limit,
                        });
                        if (bridgeRead.kind === "needLogin") {
                            return { available: true, needLogin: true, whole: false, songs: [] };
                        }
                        if (bridgeRead.kind === "ok") {
                            return {
                                available: true,
                                needLogin: false,
                                whole: bridgeRead.whole,
                                total: bridgeRead.songs.length,
                                songs: bridgeRead.songs,
                            };
                        }
                    }
                }

                // ── ② 请求桥兜底（user_playlist → playlist_track_all） ──
                if (!bridge) {
                    deps.logger?.warn("kg 我喜欢读取失败：云列表与请求桥都不可用");
                    return failed(cloud.kind === "failed" ? "cloud_list_failed" : "bridge_unavailable");
                }
                const collection = await findLikedCollection(bridge);
                if (collection.kind === "needLogin") {
                    return { available: true, needLogin: true, whole: false, songs: [] };
                }
                if (collection.kind !== "ok") {
                    return failed("liked_collection_unavailable");
                }
                const read = await readLikedRows(bridge, collection.globalCollectionId, {
                    limit,
                });
                if (read.kind === "needLogin") {
                    return { available: true, needLogin: true, whole: false, songs: [] };
                }
                if (read.kind !== "ok") {
                    return failed("playlist_tracks_unavailable");
                }
                return {
                    available: true,
                    needLogin: false,
                    whole: read.whole,
                    total: read.songs.length,
                    songs: read.songs,
                };
            } catch (error) {
                // 桥约定不抛，这里兜住第三方实现违约
                deps.logger?.warn("kg 我喜欢读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return failed("read_threw");
            }
        },

        /**
         * **收藏写入**（酷狗「我喜欢」）。
         *
         * ## 加（`playlist_tracks_add`）
         *
         * 参数是 `"${name}|${HASH}|${albumId}|${mixSongId}"` —— 这是 KuGouMusicApi
         * 的 `module/playlist_tracks_add.js` 解析的格式（`data.split('|')`）。
         * 三个展示字段来自 `input.meta`（渲染层从歌曲自身带过来）；拿不到就退化成
         * `""|HASH|0|0`（歌单里那一行的名字会是空的，但 hash 对了，歌不会错）。
         *
         * ## 删（`playlist_tracks_del`）
         *
         * ⚠️ **`fileid` 是「我喜欢」歌单内的行号，不是歌曲 id**。
         * 拿别的歌单的 `fileid` 会删掉那个位置上的**另一首歌**（Folia 事故复盘）。
         * 所以这里必须：① 找到「我喜欢」歌单 → ② 在这个歌单里按 hash 定位行 →
         * ③ 用**那一行**的 `fileid` 删。读不到就判「本来就没有」，按成功返回（幂等）。
         *
         * @param input 平台 + hash（+ 可选展示元数据）
         * @param liked `true` 加收藏 / `false` 取消
         * @returns 结果（**永不抛异常**）
         */
        async setSongLiked(input: ISetSongLikedInput, liked: boolean): Promise<ISetSongLikedResult> {
            if (!input || input.platform !== "kg") {
                return { ok: false, reason: "unsupported", detail: "platform_mismatch" };
            }
            const hash = String(input.id ?? "").trim().toUpperCase();
            // 酷狗歌曲 id 就是 32 位 hex 的 hash；形态不对就别发请求
            if (!/^[A-F0-9]{32}$/.test(hash)) {
                return { ok: false, reason: "failed", detail: "invalid_hash" };
            }
            const bridge = likedBridge();
            if (!bridge) {
                deps.logger?.warn("kg 收藏写入不可用：请求桥未就绪", { liked });
                return { ok: false, reason: "failed", detail: "bridge_unavailable" };
            }

            try {
                const collection = await findLikedCollection(bridge);
                if (collection.kind === "needLogin") {
                    return { ok: false, reason: "not_logged_in", detail: "session_missing" };
                }
                if (collection.kind !== "ok") {
                    return { ok: false, reason: "failed", detail: "liked_collection_unresolved" };
                }

                if (liked) {
                    const digits = (value: undefined | string): string => {
                        const text = String(value ?? "").trim();
                        return /^\d{1,20}$/.test(text) ? text : "0";
                    };
                    const title = String(input.meta?.title ?? "").replace(/[|\r\n]/g, " ").trim();
                    const data = `${title}|${hash}|${digits(input.meta?.albumId)}|${digits(input.meta?.mixSongId)}`;
                    const result = await bridge.request<unknown>("playlist_tracks_add", {
                        listid: collection.listId,
                        data,
                    });
                    if (result.ok) {
                        return { ok: true, reason: "ok" };
                    }
                    if (result.error?.code === "auth-required") {
                        return { ok: false, reason: "not_logged_in", detail: "session_missing" };
                    }
                    deps.logger?.warn("kg 收藏写入失败", {
                        liked,
                        upstreamCode: result.error?.upstreamCode ?? "",
                    });
                    return { ok: false, reason: "failed", detail: "upstream_failed" };
                }

                // 删：必须先在「我喜欢」歌单里按 hash 找到**那一行**的 fileid
                const read = await readLikedRows(bridge, collection.globalCollectionId, {
                    stopAtHash: hash,
                });
                if (read.kind === "needLogin") {
                    return { ok: false, reason: "not_logged_in", detail: "session_missing" };
                }
                if (read.kind !== "ok") {
                    return { ok: false, reason: "failed", detail: "liked_tracks_unreadable" };
                }
                const fileId = read.row?.fileid;
                const fileIdText =
                    typeof fileId === "number" || typeof fileId === "string"
                        ? String(fileId).trim()
                        : "";
                if (!fileIdText) {
                    // 歌单里本来就没有这首歌：目标状态已达成（幂等），不报错
                    return { ok: true, reason: "ok" };
                }
                const result = await bridge.request<unknown>("playlist_tracks_del", {
                    listid: collection.listId,
                    fileids: fileIdText,
                });
                if (result.ok) {
                    return { ok: true, reason: "ok" };
                }
                if (result.error?.code === "auth-required") {
                    return { ok: false, reason: "not_logged_in", detail: "session_missing" };
                }
                deps.logger?.warn("kg 取消收藏失败", {
                    liked,
                    upstreamCode: result.error?.upstreamCode ?? "",
                });
                return { ok: false, reason: "failed", detail: "upstream_failed" };
            } catch (error) {
                deps.logger?.warn("kg 收藏写入异常", {
                    liked,
                    kind: error instanceof Error ? error.name : "object",
                });
                return { ok: false, reason: "failed", detail: "exception" };
            }
        },
        /**
         * 歌单广场的分类标签 —— **降级实现：只有一个伪标签**。
         *
         * 酷狗**未开放**任何可用的歌单分类接口（三条路都实测不通，见 `KG_SQUARE_TAG_ID`
         * 上方的说明）。所以这里返回「一组一个伪标签」：
         * `[{ id: "recommend", name: "推荐歌单", tags: [{ id: "recommend", name: "推荐歌单" }] }]`，
         * UI 会把它显示成一个叫「推荐」的标签，点它等于看 `plist/index` 的全量推荐流。
         *
         * **不要**在这里编造「华语 / 摇滚 / 电子」这类假分类：接口不认这些参数，
         * 点了也只会拿到同一批推荐数据，那是对用户的欺骗。
         */
        async getSheetTags(): Promise<ISheetTagGroup[]> {
            return [
                {
                    id: KG_SQUARE_TAG_ID,
                    name: KG_SQUARE_TAG_NAME,
                    tags: [{ id: KG_SQUARE_TAG_ID, name: KG_SQUARE_TAG_NAME }],
                },
            ];
        },

        /**
         * 歌单广场：按分类取歌单（**降级实现：`tagId` 被忽略**）。
         *
         * 接口：`GET https://m.kugou.com/plist/index?json=true&page=<page>`（不需要 header）
         * - `plist.list.info[]` / `plist.list.total`（600）/ `plist.list.has_next`（0/1）；
         * - **固定 30 条/页**，参数改不了，所以 `limit` 只用于截断上报，不参与请求；
         * - 上限 20 页（`page >= 21` 会回 `total:0` + 1 条垃圾数据）。
         *
         * 失败返回空页。
         */
        async getSheetSquare(query: ISheetSquareQuery): Promise<ISheetSquarePage> {
            const page = normalizeSquarePage(query?.page);
            // 平台固定 30 条/页；调用方要得更少就本地截断
            const requested =
                typeof query?.limit === "number" && Number.isFinite(query.limit)
                    ? Math.floor(query.limit)
                    : KG_SQUARE_PAGE_SIZE;
            const limit = requested > 0 ? requested : KG_SQUARE_PAGE_SIZE;
            const pageSize = KG_SQUARE_PAGE_SIZE;

            try {
                const response = await request({
                    platform: "kg",
                    url: "https://m.kugou.com/plist/index",
                    params: { json: "true", page },
                    dedupeKey: `kg:square:${page}`,
                });
                // ⚠️ 这里**不能**用 `assertVerdictOk`：`plist/index` 的响应体里
                // **没有 `status` 字段**（它不像 `/api/v3/*` 那样带 `status:1`），
                // 而 `classifyResponse` 对 kg 只认 `bizStatus === 1` → verdict 恒为 `unknown`
                // → 硬套断言会让每次调用都走 catch 返回空页（第一版就踩了这个坑，
                // 线上表现是「酷狗歌单广场永远空白」，接口其实是好的）。
                // 这里退回最朴素的口径：HTTP 层 ≥400 才算失败，业务问题靠响应体判断。
                if (response.status >= 400) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷狗歌单广场接口返回异常，请稍后再试",
                        `page=${page} status=${response.status} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const data = response.data as IKgSquareResponse;
                const rawList = Array.isArray(data?.plist?.list?.info) ? data.plist?.list?.info ?? [] : [];
                const sheets = rawList
                    .map(mapSquareSheet)
                    .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0)
                    .slice(0, limit);

                const total = toFiniteNumber(data?.plist?.list?.total);
                // `has_next` 是 0/1；到最后一页时为 0
                const hasNext = Number(data?.plist?.list?.has_next) === 1;
                // 双重判据：`has_next` 说还有，且没到 20 页硬上限
                const hasMore = hasNext && page < KG_SQUARE_MAX_PAGES && sheets.length > 0;

                return { sheets, total, hasMore: hasMore && page * pageSize < (total ?? Infinity) };
            } catch (error) {
                deps.logger?.warn("kg 歌单广场拉取失败，返回空页", {
                    page,
                    error: error instanceof Error ? error.message : String(error),
                });
                return { sheets: [], hasMore: false };
            }
        },
        /**
         * 榜单列表（**免登录、免 header**）。
         *
         * 接口：`GET https://m.kugou.com/rank/list?json=true`（实测 **55 条**）
         * - 响应 `rank.list[]`，每项 `{ rankid, id, rankname, album_img_9, img_9, intro, update_frequency }`；
         * - ⚠️ **`rankid` 才是详情接口要的编号**，同项里的 `id` 是另一套自增号，用了打不开；
         * - ⚠️ 封面模板里的 `{size}` **必须替换成 480**，不替换就是死链。
         *
         * ⚠️ 这里**不能**用 `assertVerdictOk`：`rank/list` 的响应体里**没有 `status` 字段**
         * （不像 `/api/v3/*` 那样带 `status:1`），`classifyResponse` 对 kg 只认
         * `bizStatus === 1` → verdict 恒为 `unknown` → 硬套断言会把好接口判成异常
         * （`sheet-square` 那次已经踩过，线上表现是「酷狗榜单永远空白」）。
         * 口径退回最朴素的一条：**HTTP ≥ 400 才算失败**。
         */
        async getToplists(): Promise<IRemoteSheet[]> {
            try {
                const response = await request({
                    platform: "kg",
                    url: "https://m.kugou.com/rank/list",
                    params: { json: "true" },
                    dedupeKey: "kg:toplist:list",
                });
                if (response.status >= 400) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷狗榜单列表接口返回异常，请稍后再试",
                        `status=${response.status} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const data = response.data as IKgRankListResponse;
                const rawList = Array.isArray(data?.rank?.list) ? data.rank?.list ?? [] : [];
                const sheets = rawList
                    .map(mapRankBrief)
                    .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0);
                if (sheets.length !== rawList.length) {
                    // 只告警不失败：个别条目缺 rankid/rankname 不影响整份榜单列表
                    deps.logger?.warn("kg 榜单列表有条目缺 rankid 或 rankname，已跳过", {
                        raw: rawList.length,
                        kept: sheets.length,
                    });
                }
                return sheets;
            } catch (error) {
                deps.logger?.warn("kg 榜单列表拉取失败，返回空列表", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 榜单详情（**免登录**）—— 返回**全量**曲目。
         *
         * 接口：`GET http://mobilecdn.kugou.com/api/v3/rank/song?rankid=<rankid>&page=1&pagesize=500`
         * - ⚠️ **只能 `http`**：`mobilecdn.kugou.com` 的 TLS 证书 altname 是腾讯云 CDN 泛域名，
         *   `https` 握手直接 `ERR_TLS_CERT_ALTNAME_INVALID`（见文件头「坑 1」）；
         * - `pagesize` 生效，上限 500（TOP500 榜一次拿全）；`page` 从 1 开始。
         *   这里按「拿满 `total` 或某页为空」翻页，上限 `KG_TOPLIST_MAX_PAGES` 防死循环；
         * - 响应外壳与 `special/song` 一致（`status` + `data.total` + `data.info`），
         *   所以能复用 `assertKgStatus`；但**曲目字段不同**，映射走 `mapRankSong`。
         *
         * 备用方案（**不要用**）：`https://m.kugou.com/rank/info?json=true&rankid=&page=`
         * 只能拿前 150 首（`page >= 6` 直接空），做不到「全量」。
         *
         * 失败返回**空歌单**（不抛错）。
         */
        async getToplistDetail(toplistId: string): Promise<IRemoteSheet> {
            const rankid = String(toplistId ?? "").trim();
            const empty: IRemoteSheet = {
                platform: "kg",
                id: rankid,
                title: "",
                declaredTotal: 0,
                songCount: 0,
                degraded: false,
                songs: [],
            };

            try {
                if (!/^\d+$/.test(rankid)) {
                    throw makeWjError("WJ-2001", `酷狗榜单 id 非法：${toplistId}`, String(toplistId));
                }

                const songs: IRemoteSong[] = [];
                const seen = new Set<string>();
                let declaredTotal = -1;

                for (let page = 1; page <= KG_TOPLIST_MAX_PAGES; page++) {
                    const response = await request({
                        platform: "kg",
                        url: `${KG_API}/api/v3/rank/song`,
                        params: { rankid, page, pagesize: KG_TOPLIST_PAGE_SIZE },
                        dedupeKey: `kg:rank-song:${rankid}:${page}`,
                    });
                    assertVerdictOk(response, "kg", "rank/song");
                    const data = response.data as IKgRankSongResponse;
                    assertKgStatus(data, response, "rank/song");

                    const total = toFiniteNumber(data?.data?.total);
                    if (declaredTotal < 0 && total != null && total >= 0) {
                        declaredTotal = total;
                    }

                    const info = Array.isArray(data?.data?.info) ? data.data.info : [];
                    if (!info.length) {
                        // 空页 = 到头（`total` 偏大时的兜底），也可能是榜单已下线
                        break;
                    }

                    for (const raw of info) {
                        const mapped = mapRankSong(raw);
                        if (!mapped || seen.has(mapped.id)) {
                            continue;
                        }
                        seen.add(mapped.id);
                        songs.push(mapped);
                    }

                    if (declaredTotal >= 0 && songs.length >= declaredTotal) {
                        break;
                    }
                    if (info.length < KG_TOPLIST_PAGE_SIZE) {
                        break;
                    }
                }

                if (declaredTotal > songs.length) {
                    deps.logger?.warn("kg 榜单曲目只拉到分页上限，可能不完整", {
                        rankid,
                        collected: songs.length,
                        declaredTotal,
                        maxPages: KG_TOPLIST_MAX_PAGES,
                    });
                }

                // 榜单名要从列表接口拿（`rank/song` 不带名字）；详情里不额外发一次列表请求 ——
                // 榜单名由 `getToplists()` 的条目带给 UI，这里只保证「歌是全的」，
                // 名字缺失时给一个能认的兜底（空标题在 UI 上看起来像坏了）。
                return {
                    ...empty,
                    title: `酷狗榜单 ${rankid}`,
                    declaredTotal: declaredTotal < 0 ? songs.length : declaredTotal,
                    songCount: songs.length,
                    degraded: false,
                    songs,
                };
            } catch (error) {
                deps.logger?.warn("kg 榜单详情拉取失败，返回空歌单", {
                    toplistId: rankid,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },

    };

    return adapter;
}

/** 是否到达分页上限（仅用于告警） */
function pageLimitReached(collected: number, declaredTotal: number, pageSize: number): boolean {
    if (declaredTotal <= 0) {
        return false;
    }
    return collected < declaredTotal && collected >= pageSize * KG_MAX_PAGES;
}

/**
 * 是否是「纯 HTTP 展开不了」的酷狗链接（短链 or 分享页落点）。
 *
 * @param rawUrl 命中的链接
 */
export function isUnresolvableKgLink(rawUrl: string | null): boolean {
    if (!rawUrl) {
        return false;
    }
    try {
        const host = new URL(rawUrl).hostname.toLowerCase();
        // `t1.kugou.com/xxx` 这类短链；落点是 activity.kugou.com 的分享空壳页
        return /^t\d*\.kugou\.com$/.test(host) || host === "activity.kugou.com";
    } catch {
        return false;
    }
}

/** 默认实例（直接 `import { kgAdapter }` 即可用） */
export const kgAdapter = createKgAdapter();

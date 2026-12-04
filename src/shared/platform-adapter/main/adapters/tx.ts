/**
 * @file platform-adapter/main/adapters/tx.ts
 * @description
 * QQ 音乐适配器（T09/T10 正式版）：链接解析 + 歌单解析 + 单曲 + 在线搜索。
 *
 * 接口（T02 实测，免登录）：
 * 1. 歌单 `GET c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg`
 *    `?disstid=&type=1&json=1&utf8=1&onlysong=0&new_format=1` → **JSONP**
 * 2. 单曲 `GET c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=&format=json`
 * 3. 搜索 `GET c.y.qq.com/soso/fcgi-bin/client_search_cp?w=&format=json&n=30&p=1&cr=1&new_json=1`
 *
 * ⚠️ 两个必踩的坑：
 * 1. **`Referer` 是 `c.y.qq.com` 的硬要求**（由 platform-http 统一注入）；
 *    缺了会返回 `code:0, subcode:1, "invalid referer"` + 空数据 —— `code` 仍是 0，
 *    只判 `code===0` 会把「风控拒绝」当成「空歌单」；
 * 2. **字段名随 `new_format` 变化**：`new_format=1` 用 `mid`/`name`/`album.name`/`album.mid`，
 *    不带该参数是 `songmid`/`songname`/`albumname`/`albummid`。本文件两者都兼容读取。
 *
 * 播放要用 **`mid`**（不是数字 `songid`）：落雪源的 `musicInfo.songmid` 对应它。
 *
 * ---
 *
 * ## 歌手 / 专辑四接口（`searchArtists` / `getArtistDetail` / `getArtistSongs` / `getAlbumDetail`）
 *
 * 4. 歌手搜索 `GET c.y.qq.com/soso/fcgi-bin/client_search_cp?w=&t=9&format=json&n=&p=1`
 *    → `data.singer.list[]`，id 用 **`singerMID`**（`singerID` 数字不用）；
 * 5. 歌手详情+热门 `GET c.y.qq.com/v8/fcg-bin/fcg_v8_singer_detail_cp.fcg?singermid=&format=json&utf8=1`
 * 6. 专辑详情 `GET c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg?albummid=&format=json&utf8=1`
 *
 * ⚠️ 这三个接口又踩了四个新的坑，**改这里之前务必读完**：
 *
 * 1. **`fcg_v8_singer_detail_cp` 的响应体**完全没有 `code` / `subcode`**（实测 top-level
 *    key 只有 `getMvids` / `getSingerInfo` / `getSongInfo` / `singerBrief` / `total_song` …）。
 *    `classifyResponse("tx", …)` 拿不到业务码 → `verdict` 恒为 `"unknown"` →
 *    **`assertVerdictOk` 会把这个接口的正常响应判成异常并抛错**。所以本文件对这个接口
 *    **不调 `assertVerdictOk`**，改用「响应体里是否有 `getSingerInfo` / `getSongInfo`」自校验。
 *    （同一个坑在专辑接口上不存在：`fcg_v8_album_info_cp` 有 `code:0`。）
 *
 * 2. **`begin` / `num` 参数对 `fcg_v8_singer_detail_cp` 无效**。实测
 *    `?singermid=…&begin=30&num=5` 返回的还是**同样那 30 首热门**，`getSongInfo` 长度不变、
 *    内容也不变。所以 `getArtistSongs` 的 `page > 1` **直接返回空数组**（不硬凑假数据），
 *    详情页/列表页靠 `total` 展示「共 N 首，展示热门前 30」。
 *
 * 3. **参数名是 `singermid`（不是 `singerMid` / `singerid`）**，值必须是**字符串 mid**
 *    （`0025NhlN2yWrP4`）；传数字 `singerID` 会拿不到数据。
 *
 * 4. **专辑接口不返回封面字段**（`data` 里只有 `color`，那是个色值）。封面必须用
 *    `ALBUM_COVER_TEMPLATE` 套 `albummid` 自己拼；歌手详情同样不回头像，
 *    用 `ARTIST_AVATAR_TEMPLATE` 套 `Fsinger_mid` 拼（实测 200 image/jpeg）。
 *
 * 另有两个数据口径细节：
 * - `singerBrief` 是**纯文本简介**（周杰伦 249 字 / 陈奕迅 569 字 / 专辑 desc 1461 字），
 *   里面可能有 `R&B` 这种字面 `&`，所以 `decodeEntities` 只解**合法实体**（`he` 的行为），
 *   不会把 `R&B` 弄坏；
 * - `Fother_name` 是外文名（`Jay Chou`），可能空串、也可能多人用 `/` 分隔 → 拆成 `alias[]`。
 */

import he from "he";

import { getPlatformHttpConfig, platformRequest } from "@shared/platform-http/main/index";
import {
    buildTxAuthBody,
    parseTxAuthCookie,
    type ITxAuthCredential,
} from "@shared/platform-http/main/tx-auth";
import { makeWjError } from "@shared/utils/error";
import { parseSheetLink } from "../url-parser";
import { resolveUrlLike } from "../short-link";
import { assertVerdictOk, toAdapterError } from "../errors";
import { clampFeedLimit, FEED_DEFAULT_LIMIT } from "../feed";
import type {
    AdapterRequest,
    CommentSort,
    FeedKind,
    IAdapterDeps,
    IAdapterResponse,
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
    IRemoteSongStats,
    ISearchPage,
    ILikedSongsPage,
    ISetSongLikedInput,
    ISetSongLikedResult,
    ISheetSquarePage,
    ISheetSquareQuery,
    ISheetTagGroup,
    ITxLikedReader,
    ITxSongLikeWriter,
} from "../types";

const TX_API = "https://c.y.qq.com";
/** musicu 网关（**只走 POST**；`format=json` 不能少，否则回 protobuf 二进制） */
const TX_MUSICU_API = "https://u.y.qq.com/cgi-bin/musicu.fcg";
/** 搜索单页上限：实测 `n=30` 生效 */
export const TX_SEARCH_PAGE_SIZE = 30;
/** tx `totalnum` 的平台硬顶 */
export const TX_SEARCH_TOTAL_CAP = 999;
/** 专辑封面模板（实测 200 image/jpeg） */
const ALBUM_COVER_TEMPLATE = "https://y.gtimg.cn/music/photo_new/T002R300x300M000{mid}.jpg";
/**
 * 歌手头像模板（实测 `T001R300x300M0000025NhlN2yWrP4.jpg` → 200 image/jpeg）。
 *
 * 用途：**`fcg_v8_singer_detail_cp` 不返回头像**，而详情页又必须有图，
 * 所以用 `Fsinger_mid` 套这个模板自己拼。搜索接口虽然自带 `singerPic`，
 * 但那种 URL 带 `_11` / `_4` / `_0` 之类后缀且**偶尔与实际 mid 不匹配**
 * （实测 `陈奕迅@H3MBAND` 的 `singerMID=0010mmKD2TDr0P`，`singerPic` 里却是
 * `003GPzZz2b7OZj`），所以搜索走 `singerPic`、详情走模板，两者都不要互相替代。
 */
const ARTIST_AVATAR_TEMPLATE = "https://y.gtimg.cn/music/photo_new/T001R300x300M000{mid}.jpg";

/** 歌手搜索默认条数（契约：`searchArtists` 默认 5） */
export const TX_ARTIST_SEARCH_DEFAULT_LIMIT = 5;
/** 歌手搜索条数上限（`client_search_cp` 的 `n` 支持到 30，再多也没意义） */
export const TX_ARTIST_SEARCH_MAX_LIMIT = 30;
/**
 * 歌手热门歌曲硬顶。
 *
 * **平台事实**：`fcg_v8_singer_detail_cp` 的 `getSongInfo` 固定只回**热门前 30 首**
 * （实测周杰伦 30 首、陈奕迅 29 首），`begin` / `num` 无效（见文件头坑 2），
 * 所以「多要一点」这件事在 tx 这边是不存在的 —— 30 就是天花板。
 */
export const TX_ARTIST_HOT_SONG_LIMIT = 30;

/**
 * 首页 feed 用到的**官方总榜 topid**（免登录、公开）。
 *
 * - `26` 热歌榜
 * - `27` 新歌榜
 *
 * 为什么不走 `music.recommend.RecommendFeed`（每日推荐）：该接口实测返回
 * `code:40000`（未登录拒绝），而要拿到登录态必须先实现整套 QQ 登录流程，
 * 所以本期的 `daily` 直接返回空数组（见 `getFeed` 注释）。
 */
export const TX_FEED_TOPIDS = {
    hot: 26,
    new: 27,
} as const;

/** `fcg_v8_toplist_cp` 单页曲目上限（实测 `song_num > 100` 不生效） */
export const TX_TOPLIST_PAGE_SIZE = 100;

/** 歌单广场：单页默认条数 */
export const TX_SQUARE_PAGE_SIZE = 30;
/** 歌单广场：单页硬顶（实测 `ein` 传 99/119 都只回 60 条） */
export const TX_SQUARE_MAX_PAGE_SIZE = 60;

/**
 * 专辑 / 歌单搜索：缺省条数（与歌曲搜索的 30 保持一致）
 */
export const TX_BRIEF_SEARCH_DEFAULT_LIMIT = 30;

/**
 * 专辑 / 歌单搜索：单页**硬顶 60**。
 *
 * ⚠️ 三条实测（`s=周杰伦`，2026-11），两个接口的坑不一样但结论一致：
 * - **专辑**（`client_search_cp?t=8`，参数 `n`）：`n=60` 回 60 条；`n=61/70/99`
 *   **静默降级成 60 条**；`n=100` 直接 `subcode:-10002` + **空列表** + `totalnum:0`
 *   —— 不是报错，是「看起来搜不到」，最容易被误判成「没这张专辑」；
 * - **歌单**（musicu `num_per_page`）：`60` 回 59 条（`estimate_sum=300`）；
 *   `100` 回 **0 条**且 `req_1.code:0`（`meta.perpage` 还会回显 100，
 *   让人以为生效了）—— 同样静默。
 *
 * 所以这里**钳死 60**，绝不跟着调用方的 `limit` 往上加。
 */
export const TX_BRIEF_SEARCH_MAX_LIMIT = 60;

/**
 * 歌单搜索在 musicu 里的 `search_type` / `method`。
 *
 * ⚠️ 歌单搜索**不在** `client_search_cp` 上：`t=2` 实测只回
 * `{keyword, tab, taglist, zhida}` —— 连列表键都没有（`search_for_qq_cp` 的 `t=2`
 * 更差，稳定 `subcode:10003`）。只能走 musicu 网关：
 *
 * ```
 * POST u.y.qq.com/cgi-bin/musicu.fcg?format=json
 * { "comm": { "ct": 6, "cv": 0, "format": "json" },
 *   "req_1": { "module": "music.search.SearchCgiService",
 *              "method": "DoSearchForQQMusicMobile",
 *              "param": { "num_per_page": 60, "page_num": 1,
 *                         "query": "周杰伦", "search_type": 3 } } }
 * ```
 *
 * `search_type` 取值实测：`2` / `4` → `req_1.code:2001`（参数非法），**`3` 才是歌单**。
 *
 * ## 为什么用 `Mobile` 而不是 `Desktop`（重要）
 * `DoSearchForQQMusicDesktop` **能用但极不稳定**：`search_type=3` 时实测同样参数
 * 连打 4 次「晴天」全部 `req_1.code:2001` + 空列表（间隔 0.4s / 0.9s / 3s 都复现），
 * 通过率大概只有 1/3 —— 放进搜索页就是「歌单分页时有时无」。
 *
 * `DoSearchForQQMusicMobile` 实测 13 连打（含 8 次重复关键词）**全部 `code:0`**。
 * 代价是结果位置不同：在 **`data.body.item_songlist`**，而且它是**以数字为键的对象**
 * （`{"0":{…},"1":{…}}`）不是数组 —— 必须 `Object.values()` 取，见 `mapSearchSheetBrief` 的调用处。
 */
export const TX_SHEET_SEARCH_TYPE = 3;
export const TX_SHEET_SEARCH_METHOD = "DoSearchForQQMusicMobile";

/**
 * 歌单搜索**必须**自己带 `comm`，而且 `ct` **不能是 24**。
 *
 * | `comm` | 实测结果 |
 * | --- | --- |
 * | 缺省（`platform-http` 的 `ensureTxComm` 补成 `{ct:24, cv:0, format:"json"}`） | `code:0` + **列表永远空** |
 * | `{ct: 24, …}`（补全 web 端全套字段也一样） | 同上，永远空 |
 * | `{ct: 6, cv:0, format:"json"}` | 稳定 26~30 条 |
 *
 * `ct=24` 是 web 端的客户端类型，这条搜索链路上它**安静地返回空列表**：
 * 不报错、不风控，只是没有数据 —— 最容易被误判成「这个关键词没有歌单」。
 * `ensureTxComm` 只补**缺失**的 key，所以显式给一份 `ct: 6` 就不会被覆盖。
 */
const TX_SHEET_SEARCH_COMM = { ct: 6, cv: 0, format: "json" } as const;

/**
 * 歌单广场的排序维。
 *
 * `fcg_get_diss_by_tag` 每条标签自带 `allsorts`（最新 2 / 最热 3 / 评分 4 / 默认 1），
 * 但**UI 本期不提供排序切换**，所以固定「最热」并忽略 `allsorts` —— 少一个维度，
 * 用户也不会看到「排序切换了但内容没变」这种假功能。
 */
export const TX_SQUARE_SORT_ID = 3;

/** 歌单广场的「全部分类」标签 id（`fcg_get_diss_tag_conf` 的「热门」组里那一条） */
export const TX_SQUARE_ALL_TAG_ID = "10000000";

/** 评论一页的缺省条数（与渲染层「评论」面板的 `COMMENT_PAGE_SIZE` 对齐） */
export const TX_COMMENT_PAGE_SIZE = 20;

/**
 * 评论单页**硬上限 25**。
 *
 * ⚠️ 实测（`fcg_global_comment_h5.fcg`，topid=97773）：`pagesize` 传 10/25 分别回 10/25 条，
 * 但传 **26 或 50 会被静默降级成 10 条**（不报错、`code` 仍是 0）—— 和网易云的
 * 「传大反而更少」是同一种坑，所以必须钳死。
 */
export const TX_COMMENT_MAX_PAGE_SIZE = 25;

/** 「mid → 数字 songid」转换缓存上限（超出就整体清空，防止长会话无限增长） */
const TX_SONG_ID_CACHE_MAX = 500;

/**
 * 评论正文里的**表情占位符**（`[音频]` 这类）。
 *
 * 实测 QQ 音乐的 `rootcommentcontent` 会把表情写成方括号短名字（`'☺ [音频]'`），
 * UI 不渲染表情图，原样显示就是噪音，所以适配器内抹掉占位符、保留文字。
 */
const COMMENT_EMOTICON_PATTERN = /\[[^[\]\s<>]{1,16}\]/g;

/**
 * 「长得像标签」的片段（`<img src="...">` / `<br>` / `</a>`）。
 *
 * 刻意不用 `<[^>]*>` 一刀切：正文里真的会出现 `3<5` / `a>b`，一刀切会啃掉用户内容。
 */
const COMMENT_TAG_PATTERN = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/gi;

/**
 * 评论接口的单条（`fcg_global_comment_h5.fcg` 的 `comment.commentlist[]`）。
 *
 * 实测字段：`{ commentid, rootcommentcontent, nick, time(秒), praisenum, avatarurl }`。
 *
 * ⚠️ **正文在 `rootcommentcontent`，不是 `content`** —— QQ 音乐的评论是树形结构，
 * `content` 是「回复给别人的那一句」，跟错字段会拿到空字符串（症状是「有评论但正文全空」）。
 */
interface ITxCommentRaw {
    commentid?: string;
    /** 正文（**这才是要用的字段**） */
    rootcommentcontent?: string;
    nick?: string;
    /** **秒级**时间戳（与 wy 的毫秒不同） */
    time?: number;
    praisenum?: number;
    avatarurl?: string;
}

/**
 * 评论接口响应。
 *
 * ⚠️ 两个必须兼容的形态（实测）：
 * 1. **空评论时 `commentlist` 是 `null` 而不是 `[]`**（`topid=573960548` 实测），
 *    不兼容会在 `.map()` 上直接崩；
 * 2. `morecomment` 是「还有下一页」的权威口径（1/0），深翻时它会变 0。
 */
interface ITxCommentsResponse {
    code?: number;
    subcode?: number;
    comment?: { commentlist?: ITxCommentRaw[] | null; commenttotal?: number } | null;
    hot_comment?: { commentlist?: ITxCommentRaw[] | null; commenttotal?: number } | null;
    /** 1 = 还有下一页，0 = 到底 */
    morecomment?: number;
}

/** `fcg_play_single_song.fcg` 响应（mid → 数字 songid 那一跳） */
interface ITxSongIdResponse {
    code?: number;
    subcode?: number;
    data?: Array<{ id?: number | string; mid?: string }> | null;
}

/**
 * 收藏数接口（`music.musicasset.SongFavRead / GetSongFansNumberById`）响应。
 *
 * ⚠️ `m_numbers` **不能用**：晴天和 YOASOBI 都返回 `1000001`（被截断的假数据），
 * 只有 `m_show` 的展示文案（`"5700w+"`）是真的。
 */
interface ITxSongFavResponse {
    code?: number;
    req?: {
        code?: number;
        data?: {
            m_show?: Record<string, unknown> | null;
            m_numbers?: Record<string, unknown> | null;
        } | null;
    } | null;
}

/** 歌手（两种格式都有 `singer[]`，元素含 `name`） */
interface ITxSinger {
    id?: number;
    mid?: string;
    name?: string;
    title?: string;
}

/** 专辑（new_format=1 是对象；旧格式是 `albumname`/`albummid` 平铺字段） */
interface ITxAlbum {
    id?: number;
    mid?: string;
    pmid?: string;
    name?: string;
    title?: string;
}

/** 歌单/搜索里的一首歌（字段全可选，兼容 new_format 两套命名） */
interface ITxSong {
    // new_format=1
    id?: number;
    mid?: string;
    name?: string;
    title?: string;
    subtitle?: string;
    singer?: ITxSinger[];
    album?: ITxAlbum;
    interval?: number;
    // 旧格式
    songid?: number;
    songmid?: string;
    songname?: string;
    albumname?: string;
    albummid?: string;
    songorig?: string;
    // 搜索额外字段
    file?: { media_mid?: string; strMediaMid?: string };
}

/** `fcg_ucc_getcdinfo_byids_cp` 响应（JSONP 剥离后） */
interface ITxPlaylistResponse {
    code: number;
    subcode?: number;
    msg?: string;
    cdnum?: number;
    cdlist?: Array<{
        disstid: string | number;
        dissname?: string;
        desc?: string;
        logo?: string;
        pic_mid?: string;
        album_pic_mid?: string;
        nickname?: string;
        songnum?: number;
        total_song_num?: number;
        songlist?: ITxSong[];
    }>;
}

/** `client_search_cp` 响应 */
interface ITxSearchResponse {
    code: number;
    subcode?: number;
    data?: {
        keyword?: string;
        song?: { totalnum?: number; curnum?: number; list?: ITxSong[] };
    };
}

/** `fcg_play_single_song` 响应 */
interface ITxSingleSongResponse {
    code: number;
    data?: ITxSong[];
}

/**
 * `client_search_cp?t=8`（**专辑搜索**）的一条。
 *
 * 实测（`w=周杰伦`，2026-11）字段是**大驼峰 + 全大写 MID**，与歌曲搜索的
 * `new_format` 命名完全不是一套，别照抄 `ITxSong`：
 * ```json
 * { "albumID": 87495226, "albumMID": "0041WVfh2vtlJE", "albumName": "太阳之子",
 *   "albumPic": "http://y.gtimg.cn/...T002R180x180M0000041WVfh2vtlJE_1.jpg",
 *   "publicTime": "2026-03-25", "singerName": "周杰伦", "song_count": 13,
 *   "singerMID": "0025NhlN2yWrP4" }
 * ```
 *
 * ⚠️ `albumMID`（**大写 MID**）才是 `getAlbumDetail` 要的 id，`albumID` 是数字 id，
 * 传错会 `code:1101 para error`。
 * ⚠️ `albumPic` 是 **http** 且带 `_1` 尺寸后缀 —— 封面统一用 `ALBUM_COVER_TEMPLATE`
 * 套 `albumMID` 自己拼（与 `getAlbumDetail` 同一套，列表与详情封面才不会两个样子）。
 */
interface ITxAlbumSearchItem {
    albumID?: number;
    /** 专辑 mid（**大写 MID**）→ `IRemoteAlbumBrief.id` */
    albumMID?: string;
    albumName?: string;
    /** 封面（http，带尺寸后缀；不直接用，见上方说明） */
    albumPic?: string;
    /** 发行日期（`2026-03-25`，已经是 `YYYY-MM-DD`） */
    publicTime?: string;
    /** 歌手名（多人时平台用 `/` 分隔） */
    singerName?: string;
    singerMID?: string;
    /** 曲目数 */
    song_count?: number;
    [key: string]: unknown;
}

/** `client_search_cp?t=8`（专辑搜索）响应 */
interface ITxAlbumSearchResponse {
    code: number;
    subcode?: number;
    message?: string;
    data?: {
        keyword?: string;
        album?: {
            /** 命中总数（实测「周杰伦」= 837） */
            totalnum?: number;
            curnum?: number;
            curpage?: number;
            list?: ITxAlbumSearchItem[] | null;
        } | null;
    };
}

/**
 * musicu `DoSearchForQQMusicMobile`（**歌单搜索**，`search_type: 3`）的一条。
 *
 * 实测（`query=周杰伦`，2026-11）：
 * ```json
 * { "dissid": "7039749142",
 *   "dissname": "百听不厌的<em>周杰伦</em>",      // ⚠️ 带高亮标签
 *   "logo": "http://qpic.y.qq.com/music_cover/…/300?n=1",
 *   "nickname": "今晚月色很美",                   // 创建者昵称（不在 creator 对象里）
 *   "songnum": 99, "listennum": 418029043,
 *   "subhead": "周杰伦，英文名字JayChou…",         // 简介（纯文本，可能含 `<br>`）
 *   "createtime": "2019-06-28",
 *   "description": "99首  今晚月色很美  4.2亿次播放  " }
 * ```
 *
 * ⚠️ 与 `Desktop` 方法的字段**完全不同**（那边是 `dissname` 无高亮、`imgurl`、
 * `creator.name`、`song_count`、`introduction`）—— 换方法必须换映射，别复用。
 * ⚠️ `dissname` 里的 `<em>` 是**搜索高亮**，原样塞给 UI 会显示成一堆尖括号。
 */
interface ITxSheetSearchItem {
    /** 歌单 id（字符串）→ `IRemoteSheetBrief.id`，可直接喂 `getSheetDetail` */
    dissid?: string | number;
    /** 歌单名（**带 `<em>` 高亮**，必须剥标签） */
    dissname?: string;
    /** 封面（http，需 https 化） */
    logo?: string;
    /** 创建者昵称 */
    nickname?: string;
    /** 曲目数 */
    songnum?: number | string;
    /** 播放量（数字） */
    listennum?: number | string;
    /** 简介（纯文本，可能含 `<br>`） */
    subhead?: string;
    createtime?: string;
    [key: string]: unknown;
}

/**
 * musicu `DoSearchForQQMusicMobile` 响应（歌单）。
 *
 * 结构是「两层 code」：外层 `code` 恒为 0，**真正的结果码在 `req_1.code`**
 * （参数非法时 `2001`，此时 `body` 里全是空 —— 只判外层 code 会把
 * 「搜索参数写错」当成「没有结果」）。
 *
 * ⚠️ **结果列表是 `body.item_songlist`，而且它是「以数字为键的对象」
 * （`{"0":{…},"1":{…}}`）不是数组** —— 直接 `.map()` 会崩，必须 `Object.values()`。
 * 实测 30 条时 key 是 `"0"`~`"29"`；空结果时该键是 `{}`（空对象）或缺失。
 *
 * 总数在 `req_1.data.meta.estimate_sum`（实测「周杰伦」= 300），
 * `nextpage` 为 `-1` 表示到底。
 */
interface ITxSheetSearchResponse {
    code?: number;
    req_1?: {
        code?: number;
        subcode?: number;
        data?: {
            body?: {
                /** ⚠️ 数字键对象，不是数组 */
                item_songlist?: Record<string, ITxSheetSearchItem> | ITxSheetSearchItem[] | null;
            } | null;
            meta?: {
                /** 命中总数（**可靠的那个**，实测「周杰伦」= 299、「晴天」= 488） */
                sum?: number;
                /**
                 * 命中总数（估算值）。
                 *
                 * ⚠️ 实测**会抽风**：同参数同一分钟里见过 `300` 和 `101934` 两种值，
                 * 所以只在 `sum` 缺失时兜底，且不要用它做严谨判断。
                 */
                estimate_sum?: number;
                curpage?: number;
                perpage?: number;
                /** 下一页页码（`-1` = 到底；**这是 `isEnd` 最可靠的信号**） */
                nextpage?: number;
                /** 本页最后一条的下标（末页时 `ein + 1 === sum`） */
                ein?: number;
            } | null;
        } | null;
    } | null;
}

/**
 * `fcg_v8_toplist_cp`（总榜详情）响应。
 *
 * 结构特点：`songlist` 的每一项是 `{ rank, data }`，**真正的歌曲在 `data` 里**，
 * 而且用的是**旧字段命名**（`songmid` / `songname` / `albummid` / `albumname`）——
 * 本文件的 `mapSong` 两套命名都兼容，所以直接喂进去即可。
 */
interface ITxToplistResponse {
    code: number;
    subcode?: number;
    msg?: string;
    songlist?: Array<{ rank?: number; data?: ITxSong }>;
    /** 平台声明的曲目总数（实测与 `songlist.length` 一致，如 topid=26 是 300） */
    total_song_num?: number;
    /** 实际返回的曲目数（`song_begin` 之后这一段的条数） */
    cur_song_num?: number;
    topinfo?: {
        id?: number;
        /** 榜单 id 的字符串形态（实测 `topID: "4"`，与 `id` 同值） */
        topID?: string;
        title?: string;
        /** 榜单名（实测 `"巅峰榜·流行指数"`，比 `title` 更常用；缺省时回退 `title`） */
        ListName?: string;
        /** 榜单说明，**富文本**（含 `<br>`，里面就有「更新频率：每日更新」） */
        info?: string;
        /** 榜单封面（T003 榜单图；列表接口的 `picUrl` 与之同源） */
        pic_v12?: string;
        /** 榜单封面（另一档尺寸，`pic_v12` 缺失时兜底） */
        pic_album?: string;
    };
}

/**
 * `fcg_myqq_toplist`（榜单列表）响应。
 *
 * ⚠️ 与本文件歌单广场那两个接口的关键差异：**这是 UTF-8**（`content-type` 是
 * `application/json`），不是 GBK。`platform-http` 会按 charset 解码，正常走
 * `parse: "json"` 即可，**不要**照抄歌单广场的 GBK 假设。
 *
 * 实测 `data.topList` 固定 **25 条**，无分页参数可用。
 */
interface ITxToplistListResponse {
    code: number;
    subcode?: number;
    msg?: string;
    data?: { topList?: ITxToplistBrief[] };
}

/** `fcg_myqq_toplist` 里的一个榜单（**没有更新频率字段**） */
interface ITxToplistBrief {
    /** 数字 topid（详情接口的 `topid` 就是它） */
    id?: number | string;
    /** 榜单名（如「巅峰榜·热歌」） */
    topTitle?: string;
    /** 榜单封面（形如 `http://y.gtimg.cn/music/photo_new/T003R300x300M000xxx.jpg`） */
    picUrl?: string;
    /** 播放量（大数字，`IRemoteSheet` 没有对应字段，暂不落库） */
    listenCount?: number;
}

/**
 * `fcg_get_diss_tag_conf`（歌单分类）响应。
 *
 * ⚠️ **响应是 GBK**：`content-type` 自称 `application/x-javascript;charset=gb2312`，
 * 按 utf-8 解会全是乱码（见 `requestGbkJson`）。
 */
interface ITxTagConfResponse {
    code: number;
    subcode?: number;
    msg?: string;
    data?: {
        categories?: Array<{
            categoryGroupName?: string;
            items?: Array<{
                /** 标签 id：列表接口的 `categoryId` 就是它 */
                categoryId?: number | string;
                categoryName?: string;
                /** 排序维（最新/最热/评分/默认），本期忽略 —— 见 `TX_SQUARE_SORT_ID` */
                allsorts?: unknown;
            }>;
        }>;
    };
}

/** `fcg_get_diss_by_tag`（按分类取歌单）响应，同样是 GBK */
interface ITxSquareResponse {
    code: number;
    subcode?: number;
    msg?: string;
    data?: {
        /** 该标签下歌单总数 */
        sum?: number;
        sin?: number;
        ein?: number;
        list?: ITxSquareSheet[];
    };
}

/**
 * `fcg_get_diss_by_tag` 里的一个歌单。
 *
 * ⚠️ **不返回歌曲数**（没有 `songcount` 字段），所以 `songCount` 留 `undefined`，
 * 不能瞎填 0 —— 那会让 UI 显示「0 首」，比不显示更糟。
 */
interface ITxSquareSheet {
    dissid?: string | number;
    dissname?: string;
    /** 封面（实测是 `http://qpic.y.qq.com/...?n=1`，需 https 化） */
    imgurl?: string;
    introduction?: string;
    listennum?: number;
    creator?: { name?: string };
}

/**
 * `client_search_cp?t=9`（**歌手**搜索）里的一个歌手。
 *
 * ⚠️ 只用 `singerMID`（字符串），**不用 `singerID`（数字）** —— 后续
 * `fcg_v8_singer_detail_cp` 只认 mid。`singerName_hilight` 是 `<em>` 包裹的
 * HTML 高亮串，**不要用**（会把尖括号显示给用户）。
 */
interface ITxSingerSearchItem {
    /** 歌手 mid（如 `0025NhlN2yWrP4`）→ `IRemoteArtistBrief.id` */
    singerMID?: string;
    /** 数字歌手 id（**不用**） */
    singerID?: number;
    /** 歌手名 */
    singerName?: string;
    /** 头像（`http://y.gtimg.cn/...T001R150x150M000{mid}_11.jpg`，需 https 化） */
    singerPic?: string;
    /** 专辑数 → `albumCount` */
    albumNum?: number;
    /** 歌曲数 → `songCount` */
    songNum?: number;
    /** MV 数（契约没有对应字段，忽略） */
    mvNum?: number;
}

/**
 * `client_search_cp?t=9` 响应。
 *
 * 与歌曲搜索（`t` 缺省）共用同一个 endpoint，但结果挂在 `data.singer` 上；
 * 两者都是 `code:0 + subcode:0`，所以 `assertVerdictOk` 可以正常用。
 */
interface ITxSingerSearchResponse {
    code: number;
    subcode?: number;
    message?: string;
    data?: {
        keyword?: string;
        singer?: {
            /** 命中总数（实测「周杰伦」是 7；本适配器只用 `list`） */
            totalnum?: number;
            curnum?: number;
            list?: ITxSingerSearchItem[];
        };
    };
}

/**
 * `fcg_v8_singer_detail_cp`（歌手详情）响应。
 *
 * ⚠️ **没有 `code` / `subcode`**（见文件头坑 1），所以本文件对该接口不做
 * `assertVerdictOk`，只校验 `getSingerInfo` / `getSongInfo` 是否存在。
 *
 * ⚠️ `getSongInfo` 固定 30 首热门，`begin` / `num` 无效（见文件头坑 2）。
 */
interface ITxSingerDetailResponse {
    /** 歌手基础信息（`F` 前缀是平台历史遗留命名，不要「规范化」掉） */
    getSingerInfo?: {
        /** 歌手 mid —— 与请求参数 `singermid` 同值 */
        Fsinger_mid?: string;
        /** 歌手名 */
        Fsinger_name?: string;
        /** 外文名 / 别名（`Jay Chou` / `Eason Chan`；可能是空串，也可能 `/` 分隔） */
        Fother_name?: string;
        /** 数字歌手 id（**不用**） */
        Fsinger_id?: string;
        /** 地区码 / 流派码（契约没有对应字段，忽略） */
        Farea?: string;
        Fgenre?: string;
    };
    /** **纯文本**简介（可能较长，实测 249~1461 字；含 `R&B` 这种字面 `&`） */
    singerBrief?: string;
    /** 是否有简介（实测 `true`；简介本体在 `singerBrief`，这里只是标志位） */
    getSingerDesc?: boolean;
    /** 歌曲总数（实测周杰伦 979 / 陈奕迅 1400）→ `IRemoteArtist.total` */
    total_song?: number;
    /** 专辑总数（周杰伦 32 / 陈奕迅 103）→ `IRemoteArtist.albumCount` */
    total_album?: number;
    /** MV 总数（契约没有对应字段，忽略） */
    total_mv?: number;
    /**
     * 热门歌曲（**固定 30 首**，按平台热度排序）。
     *
     * 元素用**旧字段命名**（`songmid`/`songname`/`albummid`/`albumname`/
     * `singer[{id,mid,name}]`/`interval`），**没有** `new_format` 的 `mid`/`name`；
     * 本文件的 `mapSong` 两套命名都兼容（`pickMid` 等已处理）。
     */
    getSongInfo?: ITxSong[];
}

/**
 * `fcg_v8_album_info_cp`（专辑详情）响应。
 *
 * 与歌手详情不同，这个接口**有** `code`（成功 `code:0 + subcode:0`）；
 * `albummid` 传错时返回 `code:1101 + "para error!"`。
 */
interface ITxAlbumDetailResponse {
    code: number;
    subcode?: number;
    message?: string;
    data?: {
        /** 专辑名 → `IRemoteAlbum.title` */
        name?: string;
        /** 专辑 mid → `IRemoteAlbum.id` */
        mid?: string;
        /** 专辑歌手名（多人时平台用 `/` 分隔）→ `IRemoteAlbum.artist` */
        singername?: string;
        /** 歌手 mid（契约没有对应字段，忽略） */
        singermid?: string;
        /** 发行日期（`2019-09-16`）→ `IRemoteAlbum.publishDate` */
        aDate?: string;
        /** 唱片公司（`杰威尔音乐有限公司`）→ `IRemoteAlbum.company` */
        company?: string;
        /** 专辑文案（很长，保留原样）→ `IRemoteAlbum.description` */
        desc?: string;
        /** 曲目总数 → `IRemoteAlbum.total` */
        total_song_num?: number;
        /** 曲目总数（另一档口径，实测与 `total_song_num` 同值） */
        total?: number;
        /** 本页条数 / 起始偏移（实测 `song_begin:0` 一次给全量，没有分页参数） */
        cur_song_num?: number;
        song_begin?: number;
        /** 曲目（结构同歌单歌曲，用 `mapSong`） */
        list?: ITxSong[];
    };
}

/**
 * 歌手搜索**候选池**下限。
 *
 * 为什么要比 `limit` 多要：`limit=5` 时如果真人在第 6~10 位（名字被别名/装饰包住，
 * 或前面挤了几条翻唱号），只取 5 条会「一个可信候选都没有」→ 白降级到别的平台。
 * 多要 5 条只多 5 行 JSON，换来的是召回率。**注意这不是返回条数**，返回照样按 `limit` 截断。
 */
const ARTIST_SEARCH_POOL_MIN = 10;

/**
 * 「同名不同人」的数量级门槛：候选歌曲数低于**兼容子集**最大值的 10% 视为噪音。
 *
 * ⚠️ 基数是「**方向筛之后**的子集最大值」，**不是整池最大值** —— 这个区别是本条规则
 * 能不能用的关键。整池里混着名字完全不含关键词的大牌（搜 `邱凯伟` 会带出
 * `周杰伦(1013 首)`），若拿整池算基数，阈值会被抬到 100+ 首，`邱凯伟`(12 首) 这种
 * 真歌手就被错杀了。见 `selectTrustworthyArtists` 的实现顺序（先筛方向，再算阈值）。
 *
 * 依据是实测：
 * - `宇多田ヒカル` → `宇多田光 (宇多田ヒカル)` 473 首 vs 一个**空壳同名号** 1 首；
 * - `邓紫棋` → `G.E.M.邓紫棋` 755 首 vs `邓紫棋的留声机` 57 / `邓紫棋的棋士` 10 / `云南邓紫棋` 8；
 * - `Taylor Swift` → `Taylor Swift` 1214 首 vs `Taylor Swifte` 27 / `Tribute Band` 4；
 * - `五月天` → `五月天` 790 首 vs `五月天 阿信` 63 / `五月天 怪兽` 35。
 *
 * 真实歌手与「翻唱号 / 粉丝号 / 同名小众音乐人」的曲目量级普遍差一个数量级，
 * 所以 10% 是分界线；取太严（如 50%）会误杀 `Adele` 那种
 * 「真身 200 首 vs 另一个同名 EDM 音乐人 26 首」的合法共存。
 *
 * ⚠️ **已知残余风险（记录，暂不修）**：若目标本身歌少、又恰好是某个大牌名的子串
 * （`阿信` ⊂ `五月天 阿信`、`Beyond` ⊂ `Above & Beyond`），基数会被那个大牌抬高，
 * 目标可能被错杀。tx 实测尚未出现「本该匹配却被错杀」的实例（`阿信` 那组真正的失败
 * 原因是平台索引里有大量**幽灵号**，与本规则无关，详见 `selectTrustworthyArtists` 末尾）。
 */
const ARTIST_SONG_COUNT_NOISE_RATIO = 0.1;

/**
 * 歌手拼接串的分隔符（与 `renderer/core/artist` 的 `DISPLAY_SEPARATORS` 同口径）。
 *
 * 命中说明调用方**漏了拆分**、把 `周杰伦 / 杨瑞代` 整串丢进来了。
 * 平台的 `client_search_cp` 遇到分隔符不会报错，而是**悄悄只按第一个名字搜**
 * （实测 `周杰伦 / 杨瑞代` 与 `周杰伦&温岚` 返回的都是周杰伦那 5 条），
 * 于是「周杰伦/杨瑞代」这首歌点进的是周杰伦一个人的页面 —— 静默丢数据。
 * 见 `selectTrustworthyArtists` 里的守卫。
 */
const ARTIST_JOIN_SEPARATOR = /[/／、,，&＆;；×✕]|\s+vs\.?\s+|\s+feat\.?\s+|\s+ft\.?\s+/i;

/**
 * 名字对比归一化。
 *
 * ⚠️ **规则必须与 `renderer/core/artist/index.ts` 的 `normalizeForMatch` 完全一致** ——
 * 两处口径一旦分叉，「适配器筛出来的候选」和「renderer 挑中的那条」就会对不上。
 * 这里不能直接 import renderer 的（分层：main 侧适配器不得依赖渲染进程代码），
 * 所以是**有意重复**，改一边必须同步另一边。
 *
 * 只做三件事：去空白（含全角空格）、全角括号转半角、小写。
 * **不删括号内容** —— `Beyond` / `Beyond (黄家驹)` 要能区分开。
 *
 * @param name 原始名字
 */
function normalizeArtistName(name: string): string {
    return name
        .replace(/[\s\u3000]+/g, "")
        .replace(/[（]/g, "(")
        .replace(/[）]/g, ")")
        .replace(/[【]/g, "[")
        .replace(/[】]/g, "]")
        .toLowerCase();
}

/**
 * 从搜索候选里筛出**敢拿去跳转**的那些。
 *
 * `renderer/core/artist.pickBestArtist` 的兜底是「都不匹配就取第一条」，
 * 所以这个函数是**唯一能拦住错配的地方**：返回空数组 = 调用方降级到下一个平台，
 * 远好过把用户送进别人的歌手页。
 *
 * 三道筛（**只筛，不排序** —— 见返回处的说明）：
 * 1. **方向筛**：只接受「候选名 **包含** 关键词」。
 *    反过来（候选名是关键词的子串）一律拒绝 —— 否则 `周杰伦 / 杨瑞代` 会被错配成
 *    `周杰伦`，用户以为点进了合作歌手页，实际只看到一个人的歌。
 * 2. **拼接串守卫**：关键词含分隔符且没有任何候选名整体等于关键词 → 返回空，让上层去拆。
 *    （`AC/DC` 这种「名字里本来就有斜杠」的不会被误杀，因为它能整体命中候选名。）
 * 3. **数量级噪源筛**：见 `ARTIST_SONG_COUNT_NOISE_RATIO`。
 *    ⚠️ 基数取的是**方向筛之后的子集**，不是整个候选池 —— 这一点很关键：
 *    `邱凯伟` 的池子里混着 `周杰伦(1013 首)`，它在算阈值**之前**就被方向筛剔掉了，
 *    所以不会把阈值抬到 101 首把 12 首的目标错杀。
 *
 * ## 已知残余风险：关键词只是「别人名字的后缀」
 *
 * 方向筛用的是「包含」，所以**当关键词恰好是另一个人名字的后缀时会命中不同的人**
 * （`冠佑` → `刘冠佑`）。tx 实测这一类的**实际危害很低**，因为结果只有两种：
 *
 * - **正确**（8 个测试名里 6 个）：`青峰`→`吴青峰`(204 首, 小情歌)、`俊杰`→`林俊杰`(1019)、
 *   `紫棋`→`G.E.M.邓紫棋`、`奕迅`→`陈奕迅`、`荣浩`→`李荣浩`、`杰伦`→`周杰伦` ——
 *   平台相关性把真身排在第 1，后缀命中反而帮了忙；
 * - **落到幽灵号**（2 个）：`冠佑`→`刘冠佑`、`信宏`→`街角偶遇陈信宏`，这两个号
 *   `getSingerInfo` 都不存在，所以歌手页拿到的是 `name: ""` → 由页面的
 *   「暂无资料」兜底，**用户不会看到别人的歌**。
 *
 * ⚠️ **不要为了 `冠佑` 去加「长度 ≤2 只认精确同名」之类的启发式** ——
 * 它会连带杀掉上面 6 个正确命中（`阿信`→`五月天 阿信` 也是靠包含关系才命中的）。
 * 这和「按歌曲数重排」是同一类错误：拿不可信信号去猜。
 * kw 侧有同样的已知案例（kw 无「五月天冠佑」，`冠佑`→`刘冠佑` 且那个号是真人），
 * 两边的一致结论都是**记录不修**。
 *
 * @param keyword 用户/调用方给的歌手名（单个名字，已 trim）
 * @param candidates 平台返回的候选（保持平台相关性顺序）
 * @returns 可信候选（**保持平台相关性顺序**）；一个都不可信时返回 `[]`
 */
function selectTrustworthyArtists(
    keyword: string,
    candidates: IRemoteArtistBrief[],
): IRemoteArtistBrief[] {
    if (!candidates.length) {
        return [];
    }
    const want = normalizeArtistName(keyword);
    if (!want) {
        return [];
    }

    // ---- 1. 方向筛：候选名必须**包含**关键词 ----
    const matched = candidates.filter((item) => {
        const name = normalizeArtistName(item.name ?? "");
        return name.length > 0 && name.includes(want);
    });
    if (!matched.length) {
        return [];
    }

    // ---- 2. 拼接串守卫 ----
    if (
        ARTIST_JOIN_SEPARATOR.test(keyword) &&
        !matched.some((item) => normalizeArtistName(item.name ?? "") === want)
    ) {
        return [];
    }

    // ---- 3. 数量级噪源筛 ----
    const countOf = (item: IRemoteArtistBrief): number =>
        typeof item.songCount === "number" && Number.isFinite(item.songCount) && item.songCount > 0
            ? item.songCount
            : 0;
    const best = matched.reduce((max, item) => Math.max(max, countOf(item)), 0);
    // `best === 0` 说明这首歌手搜索结果一条 songNum 都没有 → 没有判据可用，全部保留
    const threshold = best > 0 ? best * ARTIST_SONG_COUNT_NOISE_RATIO : 0;
    const kept =
        threshold > 0 ? matched.filter((item) => countOf(item) >= threshold) : matched;

    // ---- 顺序：原样保留**平台相关性顺序**，绝不重排 ----
    // 这是本轮压测得出的一条硬结论，推翻了本文件上一版的「按歌曲数降序」：
    // `songNum` 在 tx 的搜索索引里**与歌手真实性/知名度弱相关** —— 幽灵号可以有很高的
    // `songNum`（实测 `阿信` 幽灵号 song=213、`怪兽` 幽灵号 song=833，而它们的
    // `getSingerInfo` 整个字段都不存在、0 首可播歌）。按它排序会主动把幽灵号抬到首位：
    //   `玛莎` 平台顺序 [玛莎(5) 真人, 玛莎(27) 幽灵, …, 玛莎拉(27)]
    //          → 按歌曲数排会把 27 首的幽灵排第一，用户进空页；平台顺序选的是 5 首的真人。
    //   `Taylor` 平台顺序 [Taylor Swift, Taylor, James Taylor(1796), …]
    //          → 按歌曲数排会把 James Taylor 排第一。
    // 实测的 20+ 个关键词里，**平台相关性顺序的 [0] 全部就是目标本人**
    // （周杰伦/陈奕迅/邓紫棋/Adele/宇多田ヒカル/Beyond/五月天/Coldplay/AC/DC/玛莎…），
    // 所以这里最正确的动作是「什么都不做」。
    //
    // ⚠️ 与过滤的分工：过滤只负责**剔除明显不可信的候选**（幽灵号/翻唱号），
    //    顺序交给平台；`renderer/core/artist.pickBestArtist` 还会在这之上做一次
    //    「完全同名优先」，那是它的事，不要在这里重复实现。
    return kept;
}

/** 取第一个非空字符串 */
function firstString(values: Array<string | undefined>): string {
    return values.find((value): value is string => typeof value === "string" && value.trim().length > 0) ?? "";
}

/** 歌名 */
function pickTitle(song: ITxSong): string {
    return firstString([song.name, song.songname, song.title]);
}

/** songmid（**播放必须用它**） */
function pickMid(song: ITxSong): string {
    return firstString([song.mid, song.songmid]);
}

/** albummid */
function pickAlbumMid(song: ITxSong): string {
    return firstString([song.album?.mid, song.albummid]);
}

/** 专辑名 */
function pickAlbumName(song: ITxSong): string | undefined {
    const name = firstString([song.album?.name, song.album?.title, song.albumname]);
    return name || undefined;
}

/** 歌手数组（去空去重保序） */
function pickArtists(song: ITxSong): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const singer of song.singer ?? []) {
        const trimmed = firstString([singer?.name, singer?.title]).trim();
        if (!trimmed || seen.has(trimmed)) {
            continue;
        }
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

/** 封面：优先用 albummid 拼官方模板（实测 200 image/jpeg） */
function pickArtwork(song: ITxSong): string | undefined {
    const albumMid = pickAlbumMid(song);
    return albumMid ? ALBUM_COVER_TEMPLATE.replace("{mid}", albumMid) : undefined;
}

/** tx 的 `interval` 本身就是秒 */
function toSeconds(interval?: number): number {
    if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) {
        return 0;
    }
    return Math.round(interval);
}

/** `get_recommend_feed` 的响应（只声明用到的层级，货架结构递归读取） */
interface ITxRecommendFeedResponse {
    req?: { code?: number; data?: unknown };
}

/**
 * 从 `get_recommend_feed` 的货架结构里递归收集歌曲对象。
 *
 * 识别条件：有 `mid`/`songmid` + 有 `name`/`title`/`songname` + 有 `singer`。
 * 歌单卡（只有 `cover`/`title`/`cnt`）不满足，不会被误收。
 *
 * @param node 任意节点
 * @param out 收集结果
 * @param depth 递归深度保护
 */
function collectRecommendSongs(node: unknown, out: ITxSong[], depth = 0): void {
    if (depth > 8 || !node || typeof node !== "object") {
        return;
    }
    if (Array.isArray(node)) {
        for (const item of node) {
            collectRecommendSongs(item, out, depth + 1);
        }
        return;
    }
    const record = node as Record<string, unknown>;
    const hasMid = typeof record.mid === "string" || typeof record.songmid === "string";
    const hasTitle =
        typeof record.name === "string" ||
        typeof record.title === "string" ||
        typeof record.songname === "string";
    const hasSinger = Array.isArray(record.singer) || typeof record.singer === "string";
    if (hasMid && hasTitle && hasSinger) {
        out.push(record as unknown as ITxSong);
        // 命中歌曲后不再深入：同一首歌的内部不会再嵌套「另一首歌」
        return;
    }
    for (const value of Object.values(record)) {
        collectRecommendSongs(value, out, depth + 1);
    }
}

/** 歌曲 → `IRemoteSong` */
function mapSong(raw: ITxSong): IRemoteSong {
    const artists = pickArtists(raw);
    return {
        platform: "tx",
        // 落雪源要 songmid，所以统一 id = mid
        id: pickMid(raw),
        title: pickTitle(raw),
        artist: artists.join("/"),
        artists,
        duration: toSeconds(raw.interval),
        album: pickAlbumName(raw),
        albumId: pickAlbumMid(raw) || undefined,
        artwork: pickArtwork(raw),
        $raw: raw,
    };
}

/** 歌单封面：`pic_mid`/`album_pic_mid` 可拼模板；否则回退 `logo` */
function pickSheetArtwork(playlist: {
    pic_mid?: string;
    album_pic_mid?: string;
    logo?: string;
}): string | undefined {
    const picMid = firstString([playlist.pic_mid, playlist.album_pic_mid]);
    if (picMid) {
        return ALBUM_COVER_TEMPLATE.replace("{mid}", picMid);
    }
    if (playlist.logo) {
        const logo = playlist.logo.trim();
        return logo.startsWith("http://") ? `https://${logo.slice(7)}` : logo;
    }
    return undefined;
}

/**
 * `http://` → `https://`（Electron 渲染进程会拦混合内容）。
 *
 * @param url 原始地址
 * @returns https 地址；空值返回 undefined
 */
function toHttpsUrl(url?: string | null): string | undefined {
    const trimmed = typeof url === "string" ? url.trim() : "";
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.startsWith("//")) {
        return `https:${trimmed}`;
    }
    return trimmed.replace(/^http:\/\//i, "https://");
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
 * 解码 HTML 实体。
 *
 * 实测依据：`fcg_get_diss_tag_conf` 的标签名里带转义实体 ——
 * 「流派」组里的 `R&#38;B`（真实应是 `R&B`）、`KTV&#38;...`。
 * 直接把 `R&#38;B` 显示在标签栏里就是一眼可见的脏数据，所以这里统一解一次。
 *
 * @param text 原始文本
 */
function decodeEntities(text: string): string {
    return text.includes("&") ? he.decode(text) : text;
}

/**
 * 评论正文清洗：**去标签 / 去实体 / 去表情占位符**，并压掉多余空白。
 *
 * 处理顺序：`<br>` → 换行 → 解实体 → 去「像标签」的片段 → 去表情占位符 → 压空白。
 * 顺序写反的后果：先剥标签会把 `<br>` 的换行信息一起吃掉，长评论会挤成一坨。
 *
 * @param value 原始正文
 * @returns 干净正文；全是表情（洗成空串）时返回空串，由 `mapComment` 丢掉
 */
function cleanCommentText(value: unknown): string {
    const text = typeof value === "string" ? value : "";
    if (!text) {
        return "";
    }
    const withBreaks = text.replace(/<br\s*\/?>/gi, "\n");
    const entityDecoded = decodeEntities(withBreaks);
    return entityDecoded
        .replace(COMMENT_TAG_PATTERN, "")
        .replace(COMMENT_EMOTICON_PATTERN, "")
        .replace(/\u00a0/g, " ")
        .replace(/[ \t\f\v]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** 评论条数：缺省 20，钳到 `[1, 25]`（上限理由见 `TX_COMMENT_MAX_PAGE_SIZE`） */
function clampCommentLimit(limit?: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit)
            ? Math.floor(limit)
            : TX_COMMENT_PAGE_SIZE;
    if (numeric <= 0) {
        return TX_COMMENT_PAGE_SIZE;
    }
    return Math.min(numeric, TX_COMMENT_MAX_PAGE_SIZE);
}

/**
 * 一条 QQ 音乐评论 → `IRemoteComment`。
 *
 * 口径说明：
 * - 正文取 **`rootcommentcontent`**（不是 `content`，见 `ITxCommentRaw` 的注释）；
 * - `time` 本来就是**秒级**，不用再换算（三家里只有 Tx 是干净的，wy 是毫秒）；
 * - 正文清洗后为空（纯表情 / 纯音频）→ 返回 `null`，由调用方丢掉。
 *
 * @param raw 平台评论对象
 * @returns 统一评论；不可展示返回 `null`
 */
function mapComment(raw: ITxCommentRaw): IRemoteComment | null {
    const text = cleanCommentText(raw?.rootcommentcontent);
    if (!text) {
        return null;
    }
    const created = toFiniteNumber(raw?.time);
    return {
        id: typeof raw?.commentid === "string" && raw.commentid ? raw.commentid : undefined,
        nickName: normalizePlainText(raw?.nick) ?? "QQ 音乐用户",
        avatar: toHttpsUrl(raw?.avatarurl),
        comment: text,
        like: toFiniteNumber(raw?.praisenum),
        // **秒级**：`< 1e11` 视为秒（防御性处理，实测平台一直给秒）
        createAt:
            created != null && created > 0
                ? created < 1e11
                    ? Math.floor(created)
                    : Math.floor(created / 1000)
                : undefined,
    };
}

/**
 * tx 的 mid 合法性（歌曲 / 歌手 / 专辑共用）。
 *
 * 实测形态：`0025NhlN2yWrP4` / `000I5jJB3blWeN` / `001qvvgF38HVc4` ——
 * 都是**字母 + 数字**，长度 14 左右。这里只做宽松校验（长度 + 字符集），
 * 不硬编码 14：老歌出现过 10 位的 mid（如 `000GDz8k03UOaI` 也是 14，但历史数据更杂）。
 *
 * @param mid 待校验的 mid
 */
function isValidMid(mid: string): boolean {
    return /^[0-9A-Za-z]{6,32}$/.test(mid);
}

/**
 * 歌手搜索条数：缺省 5，钳到 `[1, 30]`。
 *
 * @param limit 调用方传入的条数
 */
function clampArtistSearchLimit(limit?: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit)
            ? Math.floor(limit)
            : TX_ARTIST_SEARCH_DEFAULT_LIMIT;
    if (numeric <= 0) {
        return TX_ARTIST_SEARCH_DEFAULT_LIMIT;
    }
    return Math.min(numeric, TX_ARTIST_SEARCH_MAX_LIMIT);
}

/**
 * 歌手歌曲条数：缺省 30，钳到 `[1, 30]`（平台硬顶，见 `TX_ARTIST_HOT_SONG_LIMIT`）。
 *
 * @param limit 调用方传入的条数
 */
function clampArtistSongLimit(limit?: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit)
            ? Math.floor(limit)
            : TX_ARTIST_HOT_SONG_LIMIT;
    if (numeric <= 0) {
        return TX_ARTIST_HOT_SONG_LIMIT;
    }
    return Math.min(numeric, TX_ARTIST_HOT_SONG_LIMIT);
}

/**
 * 简介 / 文案归一：解 HTML 实体 + 去首尾空白（**保留内部换行**，专辑文案靠它分段）。
 *
 * @param raw 原始文本
 * @returns 归一后的文本；空/缺失返回 `undefined`（不给空串）
 */
function normalizePlainText(raw?: string | null): string | undefined {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
        return undefined;
    }
    const plain = decodeEntities(text).trim();
    return plain || undefined;
}

/**
 * 外文名 / 别名拆分。
 *
 * 实测：`Fother_name` 可能是**空串**（部分小众歌手），也可能是 `Jay Chou` 这种单值；
 * 多人时平台用 `/` 分隔（顺带兼容中文顿号 `、` 与英文逗号，避免脏串进 UI）。
 *
 * @param raw `Fother_name` 原值
 * @returns 去重保序的别名数组；无有效值时 `undefined`
 */
function splitAlias(raw?: string | null): string[] | undefined {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
        return undefined;
    }
    const seen = new Set<string>();
    const result: string[] = [];
    for (const part of decodeEntities(text).split(/[/、,，]/)) {
        const name = part.trim();
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        result.push(name);
    }
    return result.length ? result : undefined;
}

/**
 * 歌手搜索结果的一条 → `IRemoteArtistBrief`。
 *
 * 口径：`id` **必须是 `singerMID`**（详情/歌曲接口只认 mid）；
 * `songNum` / `albumNum` 允许是 0（实测 `陈奕迅@H3MBAND` 就是 `0/0`），
 * 不做「0 当缺失」的处理 —— 那是平台真实数据。
 *
 * @param raw 搜索项
 */
function mapArtistBrief(raw: ITxSingerSearchItem): IRemoteArtistBrief {
    const id = typeof raw?.singerMID === "string" ? raw.singerMID.trim() : "";
    return {
        platform: "tx",
        id,
        name: typeof raw?.singerName === "string" ? decodeEntities(raw.singerName).trim() : "",
        // 搜索结果自带头像（`http://` → `https://`，Electron 拦混合内容）
        avatar: toHttpsUrl(raw?.singerPic),
        // 搜索接口不返回外文名，别名只能从详情接口拿
        alias: undefined,
        songCount: toFiniteNumber(raw?.songNum),
        albumCount: toFiniteNumber(raw?.albumNum),
    };
}

/**
 * 歌单广场接口的业务码校验。
 *
 * 口径与 tx 其它接口一致的三件套：`code === 0` **且** `subcode !== 1`
 * （`subcode:1` 是「invalid referer」这类风控拒绝，此时 `code` 仍是 0）；
 * 差别只有一处：**`code` 缺失视为可用**，避免接口某天不返回 code 时整页空白。
 *
 * @param data 响应体（含 code / subcode）
 */
function isTxCodeOk(data: { code?: number; subcode?: number } | null | undefined): boolean {
    const code = toFiniteNumber(data?.code);
    if (code != null && code !== 0) {
        return false;
    }
    return Number(data?.subcode) !== 1;
}

/** 歌单广场的一页条数：缺省 30，钳到 `[1, 60]`（平台单页硬顶） */
function clampSquareLimit(limit?: number): number {
    const fallback = TX_SQUARE_PAGE_SIZE;
    const numeric =
        typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, TX_SQUARE_MAX_PAGE_SIZE);
}

/** 页码归一：**一律 1-based**，非法值退回 1 */
function normalizePage(page?: number): number {
    const numeric = typeof page === "number" && Number.isFinite(page) ? Math.floor(page) : 1;
    return numeric > 0 ? numeric : 1;
}

/** 专辑 / 歌单搜索条数：缺省 30，钳到 `[1, 60]`（上限理由见 `TX_BRIEF_SEARCH_MAX_LIMIT`） */
function clampBriefSearchLimit(limit?: number): number {
    const fallback = TX_BRIEF_SEARCH_DEFAULT_LIMIT;
    const numeric =
        typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, TX_BRIEF_SEARCH_MAX_LIMIT);
}

/**
 * `client_search_cp?t=8` 的一条 → `IRemoteAlbumBrief`。
 *
 * @param raw 原始专辑
 * @returns 专辑摘要；缺 `albumMID` 或缺专辑名返回 `null`（跳过而不是产出空壳卡片）
 */
function mapSearchAlbumBrief(raw: ITxAlbumSearchItem): IRemoteAlbumBrief | null {
    const mid = typeof raw?.albumMID === "string" ? raw.albumMID.trim() : "";
    const title = normalizePlainText(raw?.albumName) ?? "";
    if (!mid || !title) {
        return null;
    }
    return {
        platform: "tx",
        id: mid,
        title,
        // 搜索给的 `albumPic` 是 http + `_1` 后缀；统一用模板拼，和详情页封面一致
        artwork: ALBUM_COVER_TEMPLATE.replace("{mid}", mid),
        artist: normalizePlainText(raw?.singerName),
        publishDate: normalizePlainText(raw?.publicTime),
        // 搜索接口不返回唱片公司 —— 留 undefined，不瞎填
        company: undefined,
        songCount: toFiniteNumber(raw?.song_count),
    };
}

/**
 * 去搜索高亮标签（`<em>`）+ 解 HTML 实体 + 压空白。
 *
 * 为什么必须做：`DoSearchForQQMusicMobile` 的 `dissname` 是
 * `百听不厌的<em>周杰伦</em>` —— 原样渲染就是一堆尖括号。
 * `normalizePlainText` 只解实体、不剥标签，所以这里先剥再走它。
 *
 * 只剥「像标签」的片段（`COMMENT_TAG_PATTERN`），不用 `<[^>]*>` 一刀切：
 * 歌单名里真的会出现 `->`、`3<5` 这种字符。
 *
 * @param raw 原始文本
 * @returns 纯文本；空内容返回 undefined
 */
function stripSearchMarkup(raw?: string | null): string | undefined {
    const text = typeof raw === "string" ? raw : "";
    if (!text.trim()) {
        return undefined;
    }
    return normalizePlainText(text.replace(/<br\s*\/?>/gi, " ").replace(COMMENT_TAG_PATTERN, ""));
}

/**
 * musicu 歌单搜索的一条 → `IRemoteSheetBrief`。
 *
 * @param raw 原始歌单
 * @returns 歌单摘要；缺 `dissid` 或缺标题返回 `null`
 */
function mapSearchSheetBrief(raw: ITxSheetSearchItem): IRemoteSheetBrief | null {
    const id = raw?.dissid != null ? String(raw.dissid).trim() : "";
    // `dissname` 带 `<em>` 高亮，必须剥标签
    const title = stripSearchMarkup(raw?.dissname) ?? "";
    if (!id || !title) {
        return null;
    }
    return {
        platform: "tx",
        id,
        title,
        artwork: toHttpsUrl(raw?.logo),
        // 这个方法的创建者是平铺字段 `nickname`（不是 `creator.name`）
        creator:
            typeof raw?.nickname === "string" && raw.nickname.trim()
                ? raw.nickname.trim()
                : undefined,
        // `subhead` 是简介（可能含 `<br>`），压成纯文本给列表副标题用
        description: stripSearchMarkup(raw?.subhead),
        // 这里**有**曲目数（与歌单广场接口不同），如实给
        songCount: toFiniteNumber(raw?.songnum),
        playCount: toFiniteNumber(raw?.listennum),
    };
}

/** `fcg_get_diss_by_tag` 的一条 → `IRemoteSheetBrief` */
function mapSquareSheet(raw: ITxSquareSheet): IRemoteSheetBrief {
    return {
        platform: "tx",
        id: raw?.dissid != null ? String(raw.dissid) : "",
        title: typeof raw?.dissname === "string" ? decodeEntities(raw.dissname) : "",
        artwork: toHttpsUrl(raw?.imgurl),
        creator:
            typeof raw?.creator?.name === "string" && raw.creator.name.trim()
                ? raw.creator.name.trim()
                : undefined,
        description:
            typeof raw?.introduction === "string" && raw.introduction.trim()
                ? raw.introduction.trim()
                : undefined,
        // 列表接口不返回歌曲数 —— 留 undefined，不瞎填 0
        songCount: undefined,
        playCount: toFiniteNumber(raw?.listennum),
    };
}

/**
 * 榜单说明归一：`topinfo.info` 是**富文本**。
 *
 * 实测原文形如：
 * `1.榜单定义：…<br>2.更新频率：每日更新。<br>3.排序依据：…`
 * 直接把 `<br>` 丢进 UI 会原样显示出尖括号，所以这里转成换行、剥掉残余标签，
 * 再解一次 HTML 实体。缺失/空白一律 `undefined`（不给空串）。
 *
 * @param raw 原始富文本
 */
function normalizeToplistDescription(raw?: string | null): string | undefined {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
        return undefined;
    }
    const plain = decodeEntities(text.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).trim();
    return plain || undefined;
}

/**
 * `fcg_myqq_toplist` 的一条 → `IRemoteSheet`（**`songs` 为空**）。
 *
 * 口径：榜单列表只给「名字 + 封面 + 播放量」，没有曲目也没有更新频率，
 * 所以 `declaredTotal` / `songCount` 都填 0（契约允许），`description` 留空 ——
 * 点进榜单时 `getToplistDetail` 会带回真正的说明与全量曲目。
 *
 * @param raw 列表项
 */
function mapToplistBrief(raw: ITxToplistBrief): IRemoteSheet {
    return {
        platform: "tx",
        id: raw?.id != null ? String(raw.id).trim() : "",
        title: typeof raw?.topTitle === "string" ? decodeEntities(raw.topTitle).trim() : "",
        // 列表封面是 `http://y.gtimg.cn/...`，必须 https 化（Electron 会拦混合内容）
        artwork: toHttpsUrl(raw?.picUrl),
        description: undefined,
        declaredTotal: 0,
        songCount: 0,
        degraded: false,
        songs: [],
    };
}

/** 默认请求实现（薄包装 `platformRequest`） */
const defaultRequest: AdapterRequest = async (options) => {
    const response = await platformRequest<unknown>({
        platform: options.platform,
        url: options.url,
        method: options.method,
        // 之前这里漏传 `headers`：tx 的 musicu POST 一直靠 `Content-Type` 才能正确反序列化，
        // 丢了它虽然实测还能靠 `platformRequest` 的默认值兜住，但「适配器想覆盖头」这个能力是失效的。
        headers: options.headers,
        params: options.params,
        body: options.body,
        parse: options.parse,
        timeoutMs: options.timeoutMs,
        dedupeKey: options.dedupeKey,
        withAuth: options.withAuth,
        autoDowngrade: options.autoDowngrade,
        skipDedupe: options.skipDedupe,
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
 * 「我喜欢」歌单的两个识别口径。
 *
 * ⚠️ `dirId` 与 `tid` 是**两个东西**：
 * - `dirId = 201` 是「我喜欢」的**固定序号**（所有账号都是 201）；
 * - `tid`（如 `8768409528`）是这个歌单的**全局 id**。
 * 读歌接口的参数名是 **`dirid`**，值必须是 `dirId`；把 `tid` 传给 `dirid` 会
 * `code=0` 但 `songlist=[]`（实测），而把 `dirId` 传给 `disstid` 也是空列表 —— 两种静默失败。
 */
const TX_FAVORITE_DIR_ID = 201;
const TX_FAVORITE_DIR_NAME = "我喜欢";

/** 用户歌单列表（`GetPlaylistByUin`）里的一条 */
interface ITxUserPlaylist {
    /** 自建歌单序号（201 = 我喜欢） */
    dirId?: number;
    /** 全局歌单 id（**不是读歌参数要的那个**） */
    tid?: number;
    dirName?: string;
    songNum?: number;
    uin?: string | number;
    [key: string]: unknown;
}

/**
 * 从 `GetPlaylistByUin` 的响应里取歌单数组。
 *
 * @param payload musicu 响应
 * @returns 歌单数组（字段缺失时为空数组）
 */
function extractUserPlaylists(payload: unknown): ITxUserPlaylist[] {
    const data = (payload as { req?: { data?: { v_playlist?: unknown } } })?.req?.data;
    const list = data?.v_playlist;
    return Array.isArray(list) ? (list as ITxUserPlaylist[]) : [];
}

/**
 * 从用户歌单里挑出「我喜欢」。
 *
 * 优先级：`dirName === "我喜欢"` → `dirId === 201` → 第一个歌单。
 * 一个都没有时返回 null（上层回落到公共推荐）。
 *
 * @param playlists 歌单数组
 * @returns 选中的歌单；没有歌单返回 null
 */
function pickFavoritePlaylist(playlists: ITxUserPlaylist[]): ITxUserPlaylist | null {
    if (!playlists.length) {
        return null;
    }
    const byName = playlists.find(
        (item) => typeof item?.dirName === "string" && item.dirName.trim() === TX_FAVORITE_DIR_NAME,
    );
    if (byName) {
        return byName;
    }
    const byId = playlists.find((item) => Number(item?.dirId) === TX_FAVORITE_DIR_ID);
    return byId ?? playlists[0];
}

/**
 * 从 `uniform_get_Dissinfo` 的响应里取出曲目数组。
 *
 * 空歌单时 `songlist` 可能是空数组，也可能整个字段缺失 —— 都按空处理。
 *
 * @param payload musicu 响应
 * @returns 原始曲目数组（未映射）
 */
function extractDissSongs(payload: unknown): ITxSong[] {
    const data = (payload as { req?: { data?: { songlist?: unknown } } })?.req?.data;
    const list = data?.songlist;
    return Array.isArray(list) ? (list as ITxSong[]) : [];
}

/**
 * 默认的收藏写入端口：**惰性**取内置 `qq-api` 数据面的 `setSongLiked`。
 *
 * 为什么不在文件顶部 `import { getMeloPlatformData } from "@main/qq-api/data"`：
 * 那个模块经 `./client` 连到 `qq-api/manager`（`node:child_process` + 端口探测 + 子进程
 * 生命周期）。适配器被大量 `node:test` 用例直接 import，顶层依赖会让每个用例都顺带加载
 * 一个子进程管理器；而且 `platform-adapter` 是被渲染侧共享的纯逻辑层，不该往上依赖 `src/main`。
 *
 * 惰性 require 只在实际点♥️时发生一次（Node 的 require 缓存保证后续调用零成本）。
 *
 * @returns 写入端口；qq-api 数据面不可用（极端情况：模块缺失）时 `null`
 */
/**
 * 默认「我喜欢」读取端口（惰性 `require`，理由同 {@link resolveDefaultTxSongLikeWriter}）。
 *
 * @returns 读取端口；`qq-api` 数据面不可用时 `null`
 */
function resolveDefaultTxLikedReader(): ITxLikedReader | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const module = require("@main/qq-api/data") as typeof import("@main/qq-api/data");
        const data = module.getMeloPlatformData();
        if (!data || typeof data.getLikedSongs !== "function") {
            return null;
        }
        return (page, limit) => data.getLikedSongs(page, limit);
    } catch {
        return null;
    }
}

function resolveDefaultTxSongLikeWriter(): ITxSongLikeWriter | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const module = require("@main/qq-api/data") as typeof import("@main/qq-api/data");
        const data = module.getMeloPlatformData();
        if (!data || typeof data.setSongLiked !== "function") {
            return null;
        }
        return (input) => data.setSongLiked(input);
    } catch {
        return null;
    }
}

/**
 * 创建 QQ 音乐适配器。
 *
 * @param deps 依赖注入（单测传假 request）
 */
export function createTxAdapter(deps: IAdapterDeps = {}): IPlatformAdapter {
    const request = deps.request ?? defaultRequest;

    /**
     * 读登录态 cookie（明文串，**只在本函数内存里用，不落任何日志**）。
     *
     * 生产路径 = `platform-http` 的全局 `cookieProvider`（`src/main/platform-auth-setup.ts`
     * 注入 `CredentialService` 的 payload）；单测注入 `deps.cookieProvider`，不改全局配置。
     *
     * @param platform 平台标识
     * @returns cookie 串；未登录 / 读失败返回空串
     */
    async function resolveCookie(platform: string): Promise<string> {
        const provider = deps.cookieProvider ?? getPlatformHttpConfig().cookieProvider;
        if (!provider) {
            return "";
        }
        try {
            return (await provider(platform)) ?? "";
        } catch {
            // 读凭证失败一律按「未登录」处理（PRD：未登录是正常态，不要抛）
            return "";
        }
    }

    /**
     * `mid → 数字 songid` 缓存（评论翻页 + 收藏数共用）。
     *
     * 为什么必须有缓存：本适配器的歌曲 id 口径是 **mid**，而评论 / 收藏数两个接口
     * 要的是**数字 songid**。评论是逐页拉的，不做缓存的话每翻一页都要多打一次转换请求
     * （翻 10 页 = 10 次多余的请求，还多 10 次被限流的机会）。
     */
    const songIdCache = new Map<string, number>();
    /**
     * 转换请求的在途表（同一个 mid 并发请求时只打一次）。
     *
     * 场景：评论首屏和收藏数是**并发**发起的（都在歌曲详情抽屉里），没有这张表就会
     * 在同一个 mid 上打出两次完全相同的转换请求。
     */
    const songIdInflight = new Map<string, Promise<number | null>>();

    /**
     * 把「本适配器的歌曲 id（mid）」转成「评论 / 收藏数接口要的数字 songid」。
     *
     * ⚠️ 这个转换**不可省**：`fcg_global_comment_h5.fcg` 的 `topid` 和
     * `GetSongFansNumberById` 的 `v_songId` 都要数字 id，传 mid 会拿到空数据。
     *
     * - 纯数字 id：直接用（**跳过转换**，省一次请求）；
     * - 合法 mid：`fcg_play_single_song.fcg?songmid=` 取 `data[0].id`，并落缓存；
     * - 非法 id / 查不到（接口回 `data: []`）/ 请求失败：返回 `null`，
     *   由调用方转成 `ok:false` / `{}`，**不抛错**。
     *
     * @param songId 歌曲 id（mid 或数字）
     * @returns 数字 songid；转不出来为 `null`
     */
    async function resolveNumericSongId(songId: string): Promise<number | null> {
        const key = String(songId ?? "").trim();
        if (!key) {
            return null;
        }
        // 本来就是数字 id → 不转换（有些老歌 / 榜单条目直接给数字）
        if (/^\d+$/.test(key)) {
            const numeric = toFiniteNumber(key);
            return numeric != null && numeric > 0 ? numeric : null;
        }
        if (!isValidMid(key)) {
            return null;
        }
        const cached = songIdCache.get(key);
        if (cached != null) {
            return cached;
        }
        const pending = songIdInflight.get(key);
        if (pending) {
            return pending;
        }

        const task = (async (): Promise<number | null> => {
            try {
                const response = await request({
                    platform: "tx",
                    url: `${TX_API}/v8/fcg-bin/fcg_play_single_song.fcg`,
                    params: { songmid: key, format: "json" },
                    dedupeKey: `tx:song-id:${key}`,
                });
                assertVerdictOk(response, "tx", "fgc_play_single_song");

                const data = response.data as ITxSongIdResponse;
                if (!isTxCodeOk(data)) {
                    deps.logger?.warn("tx mid → songid 转换返回异常码", {
                        songmid: key,
                        code: data?.code,
                        subcode: data?.subcode,
                    });
                    return null;
                }
                const numeric = toFiniteNumber(data?.data?.[0]?.id);
                if (numeric == null || numeric <= 0) {
                    // 常见于不存在的 mid：`{ code:0, data:[] }`（不是错误，是「查无此歌」）
                    return null;
                }
                if (songIdCache.size >= TX_SONG_ID_CACHE_MAX) {
                    songIdCache.clear();
                }
                songIdCache.set(key, numeric);
                return numeric;
            } catch (error) {
                deps.logger?.warn("tx mid → songid 转换失败", {
                    songmid: key,
                    error: error instanceof Error ? error.message : String(error),
                });
                return null;
            } finally {
                songIdInflight.delete(key);
            }
        })();

        songIdInflight.set(key, task);
        return task;
    }

    /**
     * 拉歌单广场的 **GBK** 响应并解析成 JSON（两个接口专用）。
     *
     * 关于 GBK，实测结论与关键取舍：
     * 1. `fcg_get_diss_tag_conf` / `fcg_get_diss_by_tag` 的响应体是 **GBK 字节**，
     *    `content-type` 自称 `application/x-javascript;charset=gb2312`，按 utf-8 解全是乱码；
     * 2. **不需要自己写 `new TextDecoder("gbk")`**：`platform-http` 的 `decodeBody`
     *    已经按 `content-type` 的 charset 走 `iconv-lite`（`gb2312`/`gbk` → `gb18030`）解码，
     *    实测 `rawText` 里的中文完全正常（「热门 / 语种 / 国语」都对），
     *    所以 `parse: "json"` 直接就能拿到正确对象；
     * 3. ⚠️ **绝对不能用 `parse: "text"`**：那样 `payload` 是字符串，
     *    `classifyResponse` 判不出业务码，`verdict` 恒为 `unknown`，
     *    `assertVerdictOk` 会直接把每次调用打成异常（本适配器第一版就是这么踩的，
     *    线上表现是「分类/歌单一律空」，而接口其实一直是好的）；
     * 4. 两个接口都要 `Referer: https://y.qq.com/`，由 `platform-http` 的
     *    `PLATFORM_HEADERS` 统一注入，本函数不重复设头。
     *
     * @param args.url 接口地址
     * @param args.params query 参数
     * @param args.context 日志/错误里的上下文
     * @param args.dedupeKey 请求合并键
     * @throws {IWjError} `WJ-2002` 请求失败或响应无法解析
     */
    async function requestSquareJson<T>(args: {
        url: string;
        params: Record<string, string | number | boolean>;
        context: string;
        dedupeKey: string;
    }): Promise<T> {
        const response = await request({
            platform: "tx",
            url: args.url,
            params: args.params,
            parse: "json",
            dedupeKey: args.dedupeKey,
        });
        assertVerdictOk(response, "tx", args.context);

        const payload = response.data;
        if (payload && typeof payload === "object") {
            return payload as T;
        }

        // 兜底：注入的 request 没解析、或响应被 JSONP 包了一层 → 自己从文本解一次
        const text =
            typeof payload === "string" && payload.trim()
                ? payload.trim()
                : typeof response.rawText === "string"
                    ? response.rawText.trim()
                    : "";
        if (text) {
            try {
                return JSON.parse(text) as T;
            } catch {
                // 落到下面的统一错误（带响应片段，便于发现接口变更）
            }
        }

        throw makeWjError(
            "WJ-2002",
            "QQ 音乐歌单广场返回内容无法解析，接口可能已变更",
            `${args.context} | ${response.rawText.slice(0, 200)}`,
        );
    }

    /**
     * 解析歌单。
     *
     * 校验三件套：`code===0 && subcode!==1 && cdlist.length>0`
     * —— 只判 `code===0` 会把 `invalid referer` 当成「空歌单」。
     *
     * @param sheetId 歌单 disstid
     */
    async function getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
        const id = String(sheetId ?? "").trim();
        if (!/^\d+$/.test(id)) {
            throw makeWjError("WJ-2001", `QQ 音乐歌单 id 非法：${sheetId}`, String(sheetId));
        }

        const response = await request({
            platform: "tx",
            url: `${TX_API}/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg`,
            params: {
                disstid: id,
                type: 1,
                json: 1,
                utf8: 1,
                onlysong: 0,
                new_format: 1,
            },
            // 该接口固定返回 JSONP：`jsonCallback({...})`
            parse: "jsonp",
            dedupeKey: `tx:playlist:${id}`,
        });
        assertVerdictOk(response, "tx", "ucc_getcdinfo");

        const data = response.data as ITxPlaylistResponse;
        if (Number(data?.code) !== 0 || (data?.subcode != null && Number(data.subcode) === 1)) {
            throw makeWjError(
                "WJ-2002",
                "QQ 音乐歌单解析失败（接口拒绝了本次请求）",
                `code=${data?.code} subcode=${data?.subcode} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const playlist = (data.cdlist ?? [])[0];
        if (!playlist) {
            throw makeWjError(
                "WJ-2002",
                "QQ 音乐歌单不存在或已删除",
                `code=${data?.code} cdnum=${data?.cdnum ?? 0} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const rawSongs = Array.isArray(playlist.songlist) ? playlist.songlist : [];
        const songs = rawSongs.map(mapSong).filter((song) => song.id.length > 0);
        if (!songs.length) {
            throw makeWjError(
                "WJ-2003",
                "该歌单没有可解析的歌曲（可能需要登录 QQ 音乐）",
                `disstid=${id} songnum=${playlist.songnum ?? 0}`,
            );
        }

        return {
            platform: "tx",
            id: String(playlist.disstid ?? id),
            title: typeof playlist.dissname === "string" ? playlist.dissname : "",
            artwork: pickSheetArtwork(playlist),
            creator:
                typeof playlist.nickname === "string" && playlist.nickname
                    ? playlist.nickname
                    : undefined,
            description:
                typeof playlist.desc === "string" && playlist.desc ? playlist.desc : undefined,
            declaredTotal:
                typeof playlist.songnum === "number"
                    ? playlist.songnum
                    : typeof playlist.total_song_num === "number"
                        ? playlist.total_song_num
                        : songs.length,
            songCount: songs.length,
            degraded: false,
            songs,
        };
    }

    /**
     * 单曲详情（单曲链接降级导入用）。
     *
     * @param songMid 歌曲 mid（不是数字 songid）
     */
    async function getSongDetail(songMid: string): Promise<IRemoteSong> {
        const mid = String(songMid ?? "").trim();
        if (!/^[0-9A-Za-z]+$/.test(mid)) {
            throw makeWjError("WJ-2001", `QQ 音乐歌曲 mid 非法：${songMid}`, String(songMid));
        }
        const response = await request({
            platform: "tx",
            url: `${TX_API}/v8/fcg-bin/fcg_play_single_song.fcg`,
            params: { songmid: mid, format: "json", platform: "yqq", new_json: 1 },
            parse: "json",
            dedupeKey: `tx:single:${mid}`,
        });
        assertVerdictOk(response, "tx", "play_single_song");

        const data = response.data as ITxSingleSongResponse;
        const raw = Array.isArray(data?.data) ? data.data[0] : undefined;
        if (!raw) {
            throw makeWjError(
                "WJ-2002",
                "没有解析到这首歌（可能已下架）",
                `songmid=${mid} code=${data?.code} | ${response.rawText.slice(0, 200)}`,
            );
        }
        const song = mapSong(raw);
        // 单曲接口偶尔不回 mid，用入参兜底（否则 id 为空会导致落库失败）
        return song.id ? song : { ...song, id: mid };
    }

    /**
     * 搜索。
     *
     * 分页边界：`n=30` 生效；`totalnum` **硬顶 999**（`p=34` 只返回 9 条）。
     *
     * @param keyword 关键词
     * @param page 页码（1 起）
     */
    async function search(keyword: string, page = 1): Promise<IPlatformSearchResult> {
        const trimmed = String(keyword ?? "").trim();
        const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
        const pageSize = TX_SEARCH_PAGE_SIZE;

        if (!trimmed) {
            return {
                platform: "tx",
                keyword: "",
                page: safePage,
                pageSize,
                total: 0,
                isEnd: true,
                songs: [],
            };
        }

        const response = await request({
            platform: "tx",
            url: `${TX_API}/soso/fcgi-bin/client_search_cp`,
            params: {
                w: trimmed,
                format: "json",
                n: pageSize,
                p: safePage,
                cr: 1,
                new_json: 1,
            },
            parse: "json",
            dedupeKey: `tx:search:${trimmed}:${safePage}`,
        });
        assertVerdictOk(response, "tx", "client_search");

        const data = response.data as ITxSearchResponse;
        const rawSongs = Array.isArray(data?.data?.song?.list) ? data.data?.song?.list ?? [] : [];
        /** 平台声明的命中总数；**缺失时不要拿「本页条数」顶替**（否则第 1 页就会被判成最后一页） */
        const declaredTotal =
            typeof data?.data?.song?.totalnum === "number" ? data.data.song.totalnum : undefined;
        // 没有 mid 的歌既不能播放也不能落库，剔除——**这会让 songs.length 小于 pageSize**
        const songs = rawSongs.map(mapSong).filter((song) => song.id.length > 0);

        return {
            platform: "tx",
            keyword: trimmed,
            page: safePage,
            pageSize,
            total: declaredTotal ?? songs.length,
            /**
             * 到底判定：**空页 / 已达平台声明总数**，条数比只在「总数缺失」时作兜底。
             *
             * ⚠️ 顺序不能反：上面 `.filter(song.id)` 会剔掉没有 mid 的条目，
             * 平台也可能剔掉无版权条目（同 family 的歌单搜索实测 `npg=30 → 29 条`）。
             * 一旦 `songs.length < pageSize` 放在第一个条件位，第 1 页回来 29 条就判
             * `isEnd: true` —— 用户在歌曲 tab 只能看到第一页，而 `totalnum` 明明还有几百。
             */
            isEnd:
                songs.length === 0 ||
                (declaredTotal != null
                    ? safePage * pageSize >= declaredTotal
                    : songs.length < pageSize),
            totalCapped: (declaredTotal ?? 0) >= TX_SEARCH_TOTAL_CAP,
            songs,
        };
    }

    /**
     * 按关键词搜**专辑**（`client_search_cp?t=8`，**免登录，需 Referer**）。
     *
     * 与歌曲搜索共用 `client_search_cp`，只把 `t` 换成 `8`（歌手的 `t` 是 `9`）。
     * 参数 `n` / `p` 与歌曲搜索同义，但 `n` 的**天花板是 60**（见
     * `TX_BRIEF_SEARCH_MAX_LIMIT`）—— 超过 60 不是变慢，是**静默少给或直接空**。
     *
     * 失败 / 关键词为空 / `subcode:-10002`（参数超限）→ `{ items: [], isEnd: true }`，
     * **不抛错**（搜索页四个分页并排渲染，一格失败不该拖垮整页）。
     *
     * @param keyword 关键词
     * @param page 页码（1-based）
     * @param limit 每页条数（缺省 30，钳到 `[1, 60]`）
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
                platform: "tx",
                url: `${TX_API}/soso/fcgi-bin/client_search_cp`,
                params: { w: trimmed, t: 8, format: "json", n: safeLimit, p: safePage },
                parse: "json",
                dedupeKey: `tx:album-search:${trimmed}:${safePage}:${safeLimit}`,
            });
            assertVerdictOk(response, "tx", "client_search(t=8)");

            const data = response.data as ITxAlbumSearchResponse;
            if (!isTxCodeOk(data)) {
                throw makeWjError(
                    "WJ-2002",
                    "QQ 音乐专辑搜索接口返回异常，请稍后再试",
                    `w=${trimmed} code=${data?.code} subcode=${data?.subcode} msg=${data?.message ?? ""}`,
                );
            }

            const rawList = Array.isArray(data?.data?.album?.list) ? data.data?.album?.list ?? [] : [];
            const items = rawList
                .map(mapSearchAlbumBrief)
                .filter((album): album is IRemoteAlbumBrief => album != null);
            const total = toFiniteNumber(data?.data?.album?.totalnum);

            return {
                items,
                total,
                isEnd:
                    items.length === 0 ||
                    (total != null
                        ? safePage * safeLimit >= total
                        : items.length < safeLimit),
            };
        } catch (error) {
            deps.logger?.warn("tx 专辑搜索失败，返回空结果", {
                keyword: trimmed,
                page: safePage,
                error: error instanceof Error ? error.message : String(error),
            });
            return EMPTY;
        }
    }

    /**
     * 按关键词搜**歌单**（musicu `DoSearchForQQMusicMobile`，**免登录**）。
     *
     * ⚠️ 走的是 musicu 网关而**不是** `client_search_cp`：后者 `t=2` 实测只回
     * `{keyword, tab, taglist, zhida}`，连列表键都没有（原因与 `method` 的取舍
     * 见 `TX_SHEET_SEARCH_METHOD` / `TX_SHEET_SEARCH_COMM`）。
     *
     * 两个细节必须照做，否则「安静地没有数据」：
     * 1. **显式带 `comm: { ct: 6, … }`** —— `ct: 24`（`ensureTxComm` 的缺省）永远空列表；
     * 2. 结果在 `body.item_songlist`，是**数字键对象**，要 `Object.values()`。
     *
     * 两层 code 都要看：外层 `code` 恒 0，**真正的结果码在 `req_1.code`**。
     *
     * ## 已知平台行为：翻页偶尔重复 1 条（**不是参数错误，别去「修」它**）
     * Mobile 接口是「先按 `page_num` 切页、再过滤失效条目」，所以第 2 页有时会与第 1 页
     * 重复 **1 条**（实测「周杰伦」间歇复现：多数时候零重叠，偶尔重复 1 条、且第 2 页只有 29 条）。
     * 参数写错的表现是**整页重复**，不是 1 条 —— 调用方按 `platform + id` 去重即可
     * （渲染层 `useSearch` 翻页追加时就是这么做的）。
     * 适配器这边**无法**修：`search()` 是无状态的，拿不到上一页的 id 集合。
     *
     * 失败 / 关键词为空 / `req_1.code != 0` → `{ items: [], isEnd: true }`，**不抛错**。
     *
     * @param keyword 关键词
     * @param page 页码（1-based，对应 `page_num`）
     * @param limit 每页条数（缺省 30，钳到 `[1, 60]`）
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
                platform: "tx",
                url: TX_MUSICU_API,
                method: "POST",
                params: { format: "json" },
                headers: { "Content-Type": "application/json" },
                body: {
                    // ⚠️ 必须显式给：`ct: 24` 在这条链路上永远返回空列表
                    comm: TX_SHEET_SEARCH_COMM,
                    req_1: {
                        module: "music.search.SearchCgiService",
                        method: TX_SHEET_SEARCH_METHOD,
                        param: {
                            num_per_page: safeLimit,
                            page_num: safePage,
                            query: trimmed,
                            search_type: TX_SHEET_SEARCH_TYPE,
                        },
                    },
                },
                parse: "json",
                dedupeKey: `tx:sheet-search:${trimmed}:${safePage}:${safeLimit}`,
            });
            assertVerdictOk(response, "tx", "DoSearchForQQMusicMobile(sheet)");

            const data = response.data as ITxSheetSearchResponse;
            const reqCode = toFiniteNumber(data?.req_1?.code);
            if (reqCode != null && reqCode !== 0) {
                // 实测参数非法是 `2001`，此时 `body` 里全是空 —— 必须当成失败留痕
                deps.logger?.warn("tx 歌单搜索返回异常码，返回空结果", {
                    keyword: trimmed,
                    page: safePage,
                    reqCode,
                });
                return EMPTY;
            }

            // ⚠️ `item_songlist` 是「数字键对象」，不是数组（见 `ITxSheetSearchResponse`）
            const rawContainer = data?.req_1?.data?.body?.item_songlist;
            const rawList: ITxSheetSearchItem[] = Array.isArray(rawContainer)
                ? rawContainer
                : rawContainer && typeof rawContainer === "object"
                    ? (Object.values(rawContainer) as ITxSheetSearchItem[])
                    : [];
            const items = rawList
                .map(mapSearchSheetBrief)
                .filter((sheet): sheet is IRemoteSheetBrief => sheet != null);
            const meta = data?.req_1?.data?.meta;
            // `sum` 才是可靠总数；`estimate_sum` 实测会抽风（见过 101934），只做兜底
            const total = toFiniteNumber(meta?.sum) ?? toFiniteNumber(meta?.estimate_sum);
            const nextPage = toFiniteNumber(meta?.nextpage);
            /**
             * 到底判定：**优先信平台的 `nextpage`**（`-1` 或不超过当前页 = 没有下一页）。
             *
             * 为什么不只看「本页是否满」：实测「晴天」第 1 页只有 **29 条**（平台自己不满页），
             * 但第 2 页**有数据** —— 按「不满即到底」会把后面 400 多个歌单全判死。
             */
            const isEnd =
                items.length === 0 ||
                (nextPage != null
                    ? nextPage <= safePage
                    : total != null
                        ? safePage * safeLimit >= total
                        : items.length < safeLimit);

            return { items, total, isEnd };
        } catch (error) {
            deps.logger?.warn("tx 歌单搜索失败，返回空结果", {
                keyword: trimmed,
                page: safePage,
                error: error instanceof Error ? error.message : String(error),
            });
            return EMPTY;
        }
    }

    /**
     * 拉某个总榜的前 `limit` 首（热歌 / 新歌共用）。
     *
     * ⚠️ 与歌单接口同样的坑：**`code:0` 不代表成功**。缺 Referer 时返回
     * `code:0 + subcode:1 + 空 songlist`，只判 `code===0` 会把「风控拒绝」当成「空榜单」。
     * 所以这里和 `getSheetDetail` 用同一套三件套校验。
     *
     * @param topid 榜单 id（26 热歌 / 27 新歌）
     * @param limit 需要的条数（已钳制）
     */
    async function fetchToplist(topid: number, limit: number): Promise<IRemoteSong[]> {
        const response = await request({
            platform: "tx",
            url: `${TX_API}/v8/fcg-bin/fcg_v8_toplist_cp.fcg`,
            params: {
                topid,
                format: "json",
                page: "detail",
                type: "top",
                song_begin: 0,
                song_num: limit,
                g_tk: 5381,
                loginUin: 0,
                hostUin: 0,
                inCharset: "utf8",
                outCharset: "utf-8",
                notice: 0,
                platform: "yqq.json",
                needNewCode: 0,
            },
            parse: "json",
            dedupeKey: `tx:toplist:${topid}:${limit}`,
        });
        assertVerdictOk(response, "tx", "fcg_v8_toplist_cp");

        const data = response.data as ITxToplistResponse;
        if (Number(data?.code) !== 0 || (data?.subcode != null && Number(data.subcode) === 1)) {
            throw makeWjError(
                "WJ-2002",
                "QQ 音乐榜单解析失败（接口拒绝了本次请求）",
                `topid=${topid} code=${data?.code} subcode=${data?.subcode} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const rawList = Array.isArray(data?.songlist) ? data.songlist : [];
        const songs: IRemoteSong[] = [];
        for (const item of rawList) {
            // 没有 mid 的歌既不能播放也不能落库，直接剔除
            const mapped = mapSong(item?.data ?? {});
            if (!mapped.id) {
                continue;
            }
            songs.push(mapped);
            if (songs.length >= limit) {
                break;
            }
        }
        return songs;
    }

    /**
     * 拉歌手详情**原始响应**（`getArtistDetail` / `getArtistSongs` 共用）。
     *
     * 一次请求同时拿到：歌手基础信息 + 简介 + 歌曲总数 + **热门前 30 首**
     * （`getSongInfo`）—— 所以详情页和歌曲列表页都只花一个请求，不要拆成两次打。
     *
     * ⚠️ **本函数故意不调 `assertVerdictOk`**：`fcg_v8_singer_detail_cp` 的响应体
     * 完全没有 `code` / `subcode`（实测），`classifyResponse("tx", …)` 因此返回
     * `"unknown"`，而 `assertVerdictOk` 对非 `"ok"` 一律抛错 —— 调了就会把**每一次**
     * 正常响应都打成「接口异常」。这里换成两道自校验：HTTP 层 + 结构层。
     *
     * @param singerMid 歌手 mid（**不是**数字 singerID）
     * @throws {IWjError} `WJ-2002` 请求失败 / 响应结构不符（歌手不存在时也走这里）
     */
    async function requestSingerDetail(singerMid: string): Promise<ITxSingerDetailResponse> {
        const response = await request({
            platform: "tx",
            url: `${TX_API}/v8/fcg-bin/fcg_v8_singer_detail_cp.fcg`,
            // ⚠️ 参数名是 `singermid`（全小写，无驼峰），值必须是字符串 mid
            params: { singermid: singerMid, format: "json", utf8: 1 },
            parse: "json",
            dedupeKey: `tx:artist:detail:${singerMid}`,
        });

        // 结构校验前先看 HTTP 层（该接口没有业务码可用，status 是唯一硬信号）
        const status = toFiniteNumber(response?.status);
        if (status != null && status >= 400) {
            throw makeWjError(
                "WJ-2002",
                "QQ 音乐歌手接口返回异常，请稍后再试",
                `singermid=${singerMid} status=${status} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const payload = response?.data;
        if (!payload || typeof payload !== "object") {
            throw makeWjError(
                "WJ-2002",
                "QQ 音乐歌手接口返回内容无法解析，接口可能已变更",
                `singermid=${singerMid} | ${String(response?.rawText ?? "").slice(0, 200)}`,
            );
        }

        const data = payload as ITxSingerDetailResponse;
        // 正常响应的硬标志：`getSingerInfo`（mid 无效时这个字段直接缺失）。
        // `getSongInfo` 允许是空数组 —— 有歌手确实一首热门都没有。
        if (!data.getSingerInfo || typeof data.getSingerInfo !== "object") {
            throw makeWjError(
                "WJ-2002",
                "QQ 音乐没有解析到这个歌手（可能已下线）",
                `singermid=${singerMid} | ${response.rawText.slice(0, 200)}`,
            );
        }
        return data;
    }

    /**
     * 读一个 musicu 单请求响应里的 `req.code`（解析不出返回 undefined）。
     *
     * @param payload 响应体
     * @returns 业务码
     */
    function readTxReqCode(payload: unknown): number | undefined {
        return toFiniteNumber((payload as { req?: { code?: unknown } } | null)?.req?.code);
    }

    /**
     * 列出「当前账号」的自建歌单（`PlaylistBaseRead / GetPlaylistByUin`）。
     *
     * ⚠️ **必须手动拼 `authst` comm**（见 `@shared/platform-http/main/tx-auth`）：
     * 只靠 `Cookie` 头时网关按匿名处理 —— `code` 仍是 0，但 `v_playlist` 为空。
     * `ct: 24` 的 web 形状同样会「成功但没有数据」。
     *
     * @param credential 登录态三元组
     * @returns 歌单数组（可能为空）；失败返回 null
     */
    async function fetchUserPlaylists(
        credential: ITxAuthCredential,
    ): Promise<ITxUserPlaylist[] | null> {
        const response = await request({
            platform: "tx",
            url: TX_MUSICU_API,
            method: "POST",
            params: { format: "json" },
            headers: { "Content-Type": "application/json" },
            body: buildTxAuthBody(credential, {
                module: "music.musicasset.PlaylistBaseRead",
                method: "GetPlaylistByUin",
                param: { uin: credential.musicId },
            }),
            withAuth: true,
            // 匿名重试在这里毫无意义（没登录就是没有歌单），还会把「未登录」伪装成「空歌单」
            autoDowngrade: false,
            dedupeKey: `tx:user-playlists:${credential.musicId}`,
        });

        if (response.verdict !== "ok") {
            deps.logger?.warn("tx 用户歌单拉取失败（verdict 异常）", {
                verdict: response.verdict,
                status: response.status,
            });
            return null;
        }
        const code = readTxReqCode(response.data);
        if (code !== 0) {
            deps.logger?.warn("tx 用户歌单拉取失败（业务码非 0）", { code });
            return null;
        }
        return extractUserPlaylists(response.data);
    }

    /**
     * 读某个自建歌单的曲目（`srfDissInfo.aiDissInfo / uniform_get_Dissinfo`）。
     *
     * ⚠️ 参数名是 **`dirid`**（值是 `dirId`，不是全局 `tid`）。
     * 实测：`{dirid: 201}` → 30 首 + `total_song_num=253`；
     * `{disstid: 201}` → `code=0` 但 `songlist=[]`（静默失败，最容易被当成「空歌单」）。
     *
     * `song_num` 实测 30 / 60 / 100 都按量返回（没有静默降级）。
     *
     * @param credential 登录态三元组
     * @param dirId 自建歌单序号（「我喜欢」= 201）
     * @param songNum 需要的条数
     * @param options.begin 起始偏移（默认 0；分页读「我喜欢」时用）
     * @returns 原始曲目数组（可能为空）；失败返回 null
     */
    async function fetchDissSongs(
        credential: ITxAuthCredential,
        dirId: number,
        songNum: number,
        options: { begin?: number } = {},
    ): Promise<ITxSong[] | null> {
        const begin =
            typeof options.begin === "number" && Number.isFinite(options.begin) && options.begin > 0
                ? Math.floor(options.begin)
                : 0;
        const response = await request({
            platform: "tx",
            url: TX_MUSICU_API,
            method: "POST",
            params: { format: "json" },
            headers: { "Content-Type": "application/json" },
            body: buildTxAuthBody(credential, {
                module: "music.srfDissInfo.aiDissInfo",
                method: "uniform_get_Dissinfo",
                param: {
                    // ⚠️ 必须是 dirid（见上）
                    dirid: dirId,
                    userinfo: 1,
                    tag: 1,
                    orderlist: 1,
                    song_begin: begin,
                    song_num: songNum,
                    onlysonglist: 0,
                    enc_host_uin: "",
                },
            }),
            withAuth: true,
            autoDowngrade: false,
            dedupeKey: `tx:diss-songs:${credential.musicId}:${dirId}:${begin}:${songNum}`,
        });

        if (response.verdict !== "ok") {
            deps.logger?.warn("tx 歌单曲目拉取失败（verdict 异常）", {
                dirId,
                verdict: response.verdict,
                status: response.status,
            });
            return null;
        }
        const code = readTxReqCode(response.data);
        if (code !== 0) {
            deps.logger?.warn("tx 歌单曲目拉取失败（业务码非 0）", { dirId, code });
            return null;
        }
        return extractDissSongs(response.data);
    }

    /** 「我喜欢」读取的统一结果（专用接口与订阅歌单回落共用） */
    type TxLikedReadResult =
        | { kind: "ok"; songs: IRemoteSong[]; whole: boolean }
        | { kind: "needLogin" }
        | { kind: "failed"; detail: string };

    /**
     * 把 `ITxSong[]` 映射成统一歌曲并截断（去重 + 丢掉没有 mid 的脏条目）。
     *
     * @param rawSongs 原始曲目
     * @param limit 上限
     * @returns 归一后的歌曲
     */
    function mapTxLikedSongs(rawSongs: ITxSong[], limit: number): IRemoteSong[] {
        const songs: IRemoteSong[] = [];
        const seen = new Set<string>();
        for (const raw of rawSongs) {
            const mapped = mapSong(raw);
            if (!mapped.id || seen.has(mapped.id)) {
                continue;
            }
            seen.add(mapped.id);
            songs.push(mapped);
            if (songs.length >= limit) {
                break;
            }
        }
        return songs;
    }

    /**
     * **订阅歌单回落**：从「账号歌单列表 → 名字 / dirId 命中『我喜欢』→ 拉曲目」读收藏。
     *
     * ## 为什么需要它（用户报「一键同步 QQ 提示不支持」）
     *
     * 专用接口走内置 `qq-api` 数据面（`/user/liked-songs`，真机 500 → 内部再回落
     * `/user/playlist` + `/user/playlist-detail`）。一旦这条数据面链路失败 / 未就绪，
     * 旧实现直接回 `available:false`，合并摘要就显示「不支持」——但首页「收藏歌单」
     * 里的 QQ「我喜欢」卡片（`PlaylistBaseRead` + `uniform_get_Dissinfo`）是能用的。
     *
     * 所以这里复用**同一条已可用的歌单链路**做回落，而不是新写接口：
     * ① `GetPlaylistByUin` 列歌单 → ② 只认名字 `我喜欢` 或 `dirId=201` → ③ `dirId` 读曲目。
     *
     * ⚠️ 不拿「第一个歌单」兜底：那会把用户某个自建歌单当成「我喜欢」整份同步进来。
     *
     * @param limit 最多读多少首
     * @returns 统一结果（**永不抛异常**）
     */
    async function readLikedViaAccountPlaylist(limit: number): Promise<TxLikedReadResult> {
        try {
            const cookie = await resolveCookie("tx");
            if (!cookie) {
                return { kind: "needLogin" };
            }
            const credential = parseTxAuthCookie(cookie);
            if (!credential) {
                return { kind: "needLogin" };
            }
            const playlists = await fetchUserPlaylists(credential);
            if (!playlists) {
                return { kind: "failed", detail: "user_playlists_unavailable" };
            }
            if (playlists.length === 0) {
                // 账号一个歌单都没有 → 没有「我喜欢」，是空不是失败
                return { kind: "ok", songs: [], whole: true };
            }
            const favorite = pickFavoritePlaylist(playlists);
            const isLiked =
                favorite != null &&
                ((typeof favorite.dirName === "string" && /我喜欢/.test(favorite.dirName)) ||
                    Number(favorite.dirId) === TX_FAVORITE_DIR_ID);
            if (!favorite || !isLiked) {
                // 列表里确实没有「我喜欢 / 我喜欢的音乐」：空集合（不是把别的歌单当它）
                return { kind: "ok", songs: [], whole: true };
            }
            const dirId = toFiniteNumber(favorite.dirId);
            if (dirId == null || dirId <= 0) {
                return { kind: "failed", detail: "liked_playlist_missing_dirid" };
            }
            /** 分页读（`uniform_get_Dissinfo` 一次给 100 首最稳，见 {@link fetchDissSongs}） */
            const pageSize = 100;
            const rawSongs: ITxSong[] = [];
            for (let begin = 0; begin < limit; begin += pageSize) {
                const wanted = Math.min(pageSize, limit - begin);
                const page = await fetchDissSongs(credential, dirId, wanted, { begin });
                if (!page) {
                    return rawSongs.length
                        ? { kind: "ok", songs: mapTxLikedSongs(rawSongs, limit), whole: false }
                        : { kind: "failed", detail: "playlist_tracks_unavailable" };
                }
                rawSongs.push(...page);
                if (page.length < wanted) {
                    break;
                }
            }
            return {
                kind: "ok",
                songs: mapTxLikedSongs(rawSongs, limit),
                whole: rawSongs.length < limit,
            };
        } catch (error) {
            deps.logger?.warn("tx 我喜欢订阅歌单回落异常", {
                kind: error instanceof Error ? error.name : "object",
            });
            return { kind: "failed", detail: "fallback_threw" };
        }
    }

    /**
     * 账号「每日 30 首」的原始歌曲（`music.recommend.RecommendFeed / get_recommend_feed`）。
     *
     * ## 为什么递归收集，而不是写死 `v_shelf[0].v_niche[0].v_card[0].v_song`
     *
     * 该接口返回的是**货架结构**：`v_shelf[] → v_niche[] → v_card[] → v_song[]`，
     * 不同账号 / 灰度下货架数量与嵌套层级都会变（有时歌曲直接挂在 `v_card` 上）。
     * 写死路径会在某天安静地返回空数组；递归识别「像歌曲的对象」不受结构变动影响。
     *
     * @param credential 登录凭证
     * @param limit 期望条数（至少请求 30）
     * @returns 原始歌曲列表；失败 / 业务码非 0 时 `null`
     */
    async function fetchRecommendFeed(
        credential: ITxAuthCredential,
        limit: number,
    ): Promise<ITxSong[] | null> {
        const response = await request({
            platform: "tx",
            url: TX_MUSICU_API,
            method: "POST",
            params: { format: "json" },
            headers: { "Content-Type": "application/json" },
            body: buildTxAuthBody(credential, {
                module: "music.recommend.RecommendFeed",
                method: "get_recommend_feed",
                param: {
                    From: "0",
                    Size: Math.max(limit, 30),
                    Offset: 0,
                    Direction: 0,
                },
            }),
            withAuth: true,
            autoDowngrade: false,
            dedupeKey: `tx:recommend-feed:${credential.musicId}:${limit}`,
        });

        if (response.verdict !== "ok") {
            deps.logger?.warn("tx 每日30首拉取失败（verdict 异常）", {
                verdict: response.verdict,
                status: response.status,
            });
            return null;
        }
        const code = readTxReqCode(response.data);
        if (code !== 0) {
            deps.logger?.warn("tx 每日30首拉取失败（业务码非 0）", { code });
            return null;
        }

        const songs: ITxSong[] = [];
        const payload = (response.data as ITxRecommendFeedResponse | undefined)?.req?.data;
        collectRecommendSongs(payload, songs);
        return songs;
    }

    const adapter: IPlatformAdapter = {
        platform: "tx",
        displayName: "QQ 音乐",
        tier: 1,
        /** T02 实测：公共歌单 + 搜索免登录可用，但 `c.y.qq.com` 必须带 Referer */
        verified: true,
        async parseSheet(urlLike: string): Promise<IParseSheetResult> {
            try {
                // 短链先展开（非短链原样返回，不额外发请求）
                const parsed = parseSheetLink(await resolveUrlLike(urlLike));
                if (parsed.platform !== "tx") {
                    throw makeWjError(
                        "WJ-2001",
                        "这不是 QQ 音乐的链接，请检查后重试",
                        `platform=${parsed.platform} reason=${parsed.reason ?? ""}`,
                    );
                }
                if (parsed.needsResolve) {
                    throw makeWjError(
                        "WJ-2001",
                        "这是 QQ 音乐短链，请打开后复制完整链接再试",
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
                throw toAdapterError(error, "tx", "parseSheet");
            }
        },
        async search(keyword: string, page?: number) {
            try {
                return await search(keyword, page);
            } catch (error) {
                throw toAdapterError(error, "tx", "search");
            }
        },
        parseSongId(urlLike: string): string | null {
            const parsed = parseSheetLink(urlLike);
            return parsed.platform === "tx" && parsed.kind === "song" ? parsed.sheetId : null;
        },
        async getSheetDetail(sheetId: string) {
            try {
                return await getSheetDetail(sheetId);
            } catch (error) {
                throw toAdapterError(error, "tx", "getSheetDetail");
            }
        },

        /**
         * 歌单广场的分类标签（**免登录**，但**必须带 Referer**）。
         *
         * 接口：`GET /splcloud/fcgi-bin/fcg_get_diss_tag_conf.fcg?format=json`
         * - 缺 Referer 会返回 `code:101` 且没有 `data`（**不是** `code:0`），所以要先判 `code === 0`；
         * - 响应 GBK，走 `requestGbkJson`；
         * - 结构 `data.categories[]`：每项 `{ categoryGroupName, items: [{ categoryId, categoryName }] }`，
         *   实测 6 组 65 个标签（热门 1 / 语种 9 / 流派 16 / 主题 17 / 心情 9 / 场景 13）；
         * - **忽略 `allsorts`**（每条标签的排序维），UI 本期不做排序切换。
         *
         * 失败返回 `[]`。
         */
        async getSheetTags(): Promise<ISheetTagGroup[]> {
            try {
                const data = await requestSquareJson<ITxTagConfResponse>({
                    url: `${TX_API}/splcloud/fcgi-bin/fcg_get_diss_tag_conf.fcg`,
                    params: { format: "json" },
                    context: "fcg_get_diss_tag_conf",
                    dedupeKey: "tx:square:tags",
                });
                if (!isTxCodeOk(data)) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐歌单分类接口返回异常，请稍后再试",
                        `code=${data?.code} subcode=${data?.subcode}`,
                    );
                }

                const groupList = Array.isArray(data?.data?.categories) ? data.data?.categories ?? [] : [];
                const groups: ISheetTagGroup[] = [];
                groupList.forEach((group, index) => {
                    const items = Array.isArray(group?.items) ? group.items : [];
                    const seen = new Set<string>();
                    const tags: ISheetTagGroup["tags"] = [];
                    for (const item of items) {
                        const id = item?.categoryId != null ? String(item.categoryId).trim() : "";
                        const name =
                            typeof item?.categoryName === "string"
                                ? decodeEntities(item.categoryName.trim())
                                : "";
                        if (!id || !name || seen.has(id)) {
                            continue;
                        }
                        seen.add(id);
                        tags.push({ id, name });
                    }
                    if (!tags.length) {
                        return;
                    }
                    const groupName =
                        typeof group?.categoryGroupName === "string" && group.categoryGroupName.trim()
                            ? group.categoryGroupName.trim()
                            : `分组 ${index + 1}`;
                    // 分组 id 直接用平台给的分组名（6 组互不重复），比下标稳定
                    groups.push({ id: groupName, name: groupName, tags });
                });

                return groups;
            } catch (error) {
                deps.logger?.warn("tx 歌单分类拉取失败，返回空分类", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 歌单广场：按分类取歌单（**免登录**，需 Referer，响应 GBK）。
         *
         * 接口：`GET /splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?categoryId=&sortId=3&sin=&ein=&format=json`
         * - ⚠️ **`sin` / `ein` 是偏移，不是页码**（`ein` 是闭区间右端，`ein = sin + limit - 1`）；
         * - ⚠️ **单页硬顶 60**：实测 `ein = 99 / 119` 都只回 60 条，且响应里 `ein` 被改写成 `sin+59`；
         * - `sortId` 固定 3（最热），见 `TX_SQUARE_SORT_ID`；
         * - 总数在 `data.sum`，`hasMore = sin + 本页条数 < sum`。
         *
         * 失败返回空页。
         */
        async getSheetSquare(query: ISheetSquareQuery): Promise<ISheetSquarePage> {
            const page = normalizePage(query?.page);
            const limit = clampSquareLimit(query?.limit);
            const tagId =
                typeof query?.tagId === "string" && query.tagId.trim()
                    ? query.tagId.trim()
                    : TX_SQUARE_ALL_TAG_ID;
            const sin = (page - 1) * limit;
            // 闭区间右端：limit = 30 → ein = sin + 29
            const ein = sin + limit - 1;

            try {
                const data = await requestSquareJson<ITxSquareResponse>({
                    url: `${TX_API}/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg`,
                    params: {
                        categoryId: tagId,
                        sortId: TX_SQUARE_SORT_ID,
                        sin,
                        ein,
                        format: "json",
                    },
                    context: "fcg_get_diss_by_tag",
                    dedupeKey: `tx:square:${tagId}:${page}:${limit}`,
                });
                if (!isTxCodeOk(data)) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐歌单广场接口返回异常，请稍后再试",
                        `categoryId=${tagId} code=${data?.code} subcode=${data?.subcode}`,
                    );
                }

                const rawList = Array.isArray(data?.data?.list) ? data.data?.list ?? [] : [];
                const sheets = rawList
                    .map(mapSquareSheet)
                    .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0);
                const sum = toFiniteNumber(data?.data?.sum);
                // `sheets.length > 0` 兜底：`sum` 可能大于平台真正愿意分页的深度
                //（越界后 `list` 为空），只看 sum 会让 UI 无限下拉。
                const hasMore =
                    sum != null
                        ? sheets.length > 0 && sin + sheets.length < sum
                        : sheets.length >= limit;

                return { sheets, total: sum, hasMore };
            } catch (error) {
                deps.logger?.warn("tx 歌单广场拉取失败，返回空页", {
                    categoryId: tagId,
                    page,
                    limit,
                    error: error instanceof Error ? error.message : String(error),
                });
                return { sheets: [], hasMore: false };
            }
        },

        /**
         * 榜单列表（**免登录，需 Referer**）。
         *
         * 接口：`GET /v8/fcg-bin/fcg_myqq_toplist.fcg?format=json&g_tk=5381&uin=0&needNewCode=1&platform=h5`
         * - 实测 `data.topList[]` **固定 25 条**，没有分页参数；
         * - 每项只有 `id`（数字 topid）/ `topTitle` / `picUrl` / `listenCount`，
         *   **没有更新频率**（说明文字只在详情接口的 `topinfo.info` 里）；
         * - ⚠️ 响应是 **UTF-8**，与歌单广场那两个 GBK 接口不同，直接 `parse: "json"`。
         *
         * 失败返回 `[]`（契约：榜单列表拿不到 = 该平台显示空态，不该炸整页）。
         */
        async getToplists(): Promise<IRemoteSheet[]> {
            try {
                const data = await requestSquareJson<ITxToplistListResponse>({
                    url: `${TX_API}/v8/fcg-bin/fcg_myqq_toplist.fcg`,
                    params: { format: "json", g_tk: 5381, uin: 0, needNewCode: 1, platform: "h5" },
                    context: "fcg_myqq_toplist",
                    dedupeKey: "tx:toplist:list",
                });
                if (!isTxCodeOk(data)) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐榜单列表接口返回异常，请稍后再试",
                        `code=${data?.code} subcode=${data?.subcode} msg=${data?.msg ?? ""}`,
                    );
                }

                const rawList = Array.isArray(data?.data?.topList) ? data.data?.topList ?? [] : [];
                return rawList
                    .map(mapToplistBrief)
                    .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0);
            } catch (error) {
                deps.logger?.warn("tx 榜单列表拉取失败，返回空列表", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 榜单详情（**免登录，需 Referer**）—— 返回**全量**曲目。
         *
         * 接口：`GET /v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=<id>&format=json&song_begin=0&tpl=3&type=top`
         * - ⚠️ **`num` / `song_num` 参数无效**（本文件 feed 那条路径传了 `song_num`，
         *   但平台压根不认），`song_begin` 是**偏移**且传 0 时**一次返回全量**
         *   （实测 topid=26 → 300 首、topid=4 → 100 首）；
         * - `songlist[]` 每项是 `{ cur_count, data }`，歌曲在 `data` 里且用旧字段名；
         * - 歌曲 id 必须是 **`songmid`**（不是数字 `songid`），否则播放取不到址；
         * - 封面优先用 `albummid` 拼官方模板，`albummid` 为空时回退 `topinfo.pic_v12`
         *   （榜单自己的图）—— 没有封面的行在 UI 上是一块空白。
         *
         * 失败返回**空歌单**（不抛错）。
         */
        async getToplistDetail(toplistId: string): Promise<IRemoteSheet> {
            const topid = String(toplistId ?? "").trim();
            const empty = (title: string): IRemoteSheet => ({
                platform: "tx",
                id: topid,
                title,
                declaredTotal: 0,
                songCount: 0,
                degraded: false,
                songs: [],
            });

            try {
                if (!/^\d+$/.test(topid)) {
                    throw makeWjError("WJ-2001", `QQ 音乐榜单 id 非法：${toplistId}`, String(toplistId));
                }

                const data = await requestSquareJson<ITxToplistResponse>({
                    url: `${TX_API}/v8/fcg-bin/fcg_v8_toplist_cp.fcg`,
                    params: { topid, format: "json", song_begin: 0, tpl: 3, type: "top" },
                    context: "fcg_v8_toplist_cp(detail)",
                    dedupeKey: `tx:toplist:detail:${topid}`,
                });
                if (!isTxCodeOk(data)) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐榜单解析失败（接口拒绝了本次请求）",
                        `topid=${topid} code=${data?.code} subcode=${data?.subcode}`,
                    );
                }

                const topinfo = data?.topinfo;
                // 榜单自带的封面：`albummid` 缺失时的兜底（`pic_v12` 是榜单图，最贴题）
                const fallbackArtwork = toHttpsUrl(topinfo?.pic_v12) ?? toHttpsUrl(topinfo?.pic_album);

                const rawList = Array.isArray(data?.songlist) ? data.songlist : [];
                const songs: IRemoteSong[] = [];
                for (const item of rawList) {
                    // 没有 mid 的歌既不能播放也不能落库，直接剔除
                    const mapped = mapSong(item?.data ?? {});
                    if (!mapped.id) {
                        continue;
                    }
                    songs.push(
                        mapped.artwork || !fallbackArtwork
                            ? mapped
                            : { ...mapped, artwork: fallbackArtwork },
                    );
                }

                const title =
                    firstString([topinfo?.ListName, topinfo?.title]).trim() || `QQ 音乐榜单 ${topid}`;
                if (!songs.length) {
                    // 空榜单不等于异常：平台会返回合法的空 `songlist`（如已下线的活动榜），
                    // 这里保留标题让 UI 能显示「这个榜单暂时没有歌曲」
                    return { ...empty(title), artwork: fallbackArtwork };
                }

                const declaredTotal = toFiniteNumber(data?.total_song_num) ?? songs.length;
                return {
                    platform: "tx",
                    id: topinfo?.topID ? String(topinfo.topID) : topid,
                    title,
                    artwork: fallbackArtwork,
                    description: normalizeToplistDescription(topinfo?.info),
                    declaredTotal,
                    songCount: songs.length,
                    degraded: false,
                    songs,
                };
            } catch (error) {
                deps.logger?.warn("tx 榜单详情拉取失败，返回空歌单", {
                    toplistId: topid,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty("");
            }
        },

        /**
         * 歌曲评论（**只读**，免登录）。
         *
         * ## 接口
         * `GET c.y.qq.com/base/fcgi-bin/fcg_global_comment_h5.fcg?biztype=1&topid=<数字songid>&cmd=<6|8>&pagenum=<0起>&pagesize=<N>`
         * - `pagenum = page - 1`（平台 **0-based**，契约 `page` 是 1-based）；
         * - 响应 `{ code, comment: { commentlist[], commenttotal }, morecomment }`。
         *
         * ## 排序（`cmd`）—— 实测 2026-11，晴天 `topid=97773`
         * | `cmd` | 含义 | `commenttotal` | `pagenum` 是否生效 |
         * | --- | --- | --- | --- |
         * | `8` | 最新评论（时间倒序） | 230665 | ✅ 正常翻页 |
         * | `6` | **热评池**（按点赞降序） | 3999 | ❌ **被忽略**：`pagenum=0/1` 返回同一批 |
         *
         * 所以 `hot` 模式**只给第一页**（`page > 1` 直接回空页 + `hasMore:false`）——
         * 否则 UI 会一直翻页拿到同一批热评，整列重复。
         *
         * ## 实测的坑（这是三家最麻烦的一家）
         * 1. ⚠️ **要的是数字 `songid`，本适配器的 id 是 `mid`** —— 必须先转
         *    （`resolveNumericSongId`，带缓存 + 在途合并）。传 mid 会拿到空数据；
         * 2. ⚠️ **正文在 `rootcommentcontent`，不是 `content`**（见 `ITxCommentRaw`）；
         * 3. ⚠️ **`pagesize` 上限 25**：26 以上静默降级成 10 条（见 `TX_COMMENT_MAX_PAGE_SIZE`）；
         * 4. ⚠️ **空评论时 `commentlist` 是 `null` 不是 `[]`**（冷门歌 `topid=573960548` 实测），
         *    不兼容会在 `.map()` 上崩；
         * 5. `hot_comment` 是**另一组**热门评论（与 `comment.commentlist` 有重叠但不相同），
         *    这里**不合并**：合并会让同一层列表出现重复 id，分页也对不上账。
         *
         * ## `ok` 语义
         * 转换失败 / 抛异常 / 业务码异常 → `ok:false`；请求成功但 0 条 → `ok:true` + `[]`。
         *
         * @param songId 歌曲 mid（已是纯数字时跳过转换）
         * @param page 页码（**1-based**）
         * @param limit 每页条数（缺省 20，上限 25）
         * @param sort 排序：`hot`（默认，热评池，仅第一页）/ `time`（最新，可翻页）
         */
        async getComments(
            songId: string,
            page: number,
            limit?: number,
            sort: CommentSort = "hot",
        ): Promise<IRemoteCommentPage> {
            const failed: IRemoteCommentPage = { comments: [], hasMore: false, ok: false };
            const mid = String(songId ?? "").trim();
            if (!mid) {
                return failed;
            }
            const safePage = normalizePage(page);
            // 热评池没有分页（见上方表格）：继续翻只会重复第一页，按「到底了」处理
            if (sort === "hot" && safePage > 1) {
                return { comments: [], hasMore: false, ok: true };
            }

            const numericId = await resolveNumericSongId(mid);
            if (numericId == null) {
                // id 非法 / 平台查无此歌 → 「无法获取」，不是「暂无评论」
                deps.logger?.warn("tx 评论：无法把歌曲 id 转成数字 songid", { songId: mid });
                return failed;
            }

            const size = clampCommentLimit(limit);
            const pagenum = safePage - 1;
            const cmd = sort === "time" ? 8 : 6;

            try {
                const response = await request({
                    platform: "tx",
                    url: `${TX_API}/base/fcgi-bin/fcg_global_comment_h5.fcg`,
                    params: {
                        biztype: 1,
                        topid: numericId,
                        cmd,
                        pagenum,
                        pagesize: size,
                    },
                    dedupeKey: `tx:comment:${numericId}:${cmd}:${pagenum}:${size}`,
                });
                assertVerdictOk(response, "tx", "fcg_global_comment_h5");

                const data = response.data as ITxCommentsResponse;
                if (!isTxCodeOk(data)) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐评论接口返回异常，请稍后再试",
                        `topid=${numericId} cmd=${cmd} pagenum=${pagenum} code=${data?.code} subcode=${data?.subcode} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                // ⚠️ 空评论时是 null，不是 []
                const rawList = Array.isArray(data?.comment?.commentlist)
                    ? data.comment.commentlist
                    : [];
                const comments = rawList
                    .map(mapComment)
                    .filter((item): item is IRemoteComment => Boolean(item));
                const total = toFiniteNumber(data?.comment?.commenttotal);
                // `morecomment` 是权威口径；缺失时退回「总数算」的兜底
                const moreFlag = toFiniteNumber(data?.morecomment);
                const hasMore =
                    comments.length > 0 &&
                    (moreFlag != null
                        ? moreFlag === 1
                        : total != null && pagenum * size + comments.length < total);
                // 热评池只有第一页：平台会一直回 morecomment=1，但翻页拿的是同一批数据
                const effectiveHasMore = sort === "hot" ? false : hasMore;

                return { comments, total, hasMore: effectiveHasMore, ok: true };
            } catch (error) {
                deps.logger?.warn("tx 评论拉取失败，返回 ok:false（UI 显示「无法获取评论」）", {
                    songId: mid,
                    numericId,
                    page: safePage,
                    limit: size,
                    sort,
                    error: error instanceof Error ? error.message : String(error),
                });
                return failed;
            }
        },

        /**
         * 歌曲互动数据 —— **只给收藏数，而且只有展示文案**。
         *
         * ## 接口
         * `POST u.y.qq.com/cgi-bin/musicu.fcg?format=json`
         * ```json
         * { "comm": { "ct": 24, "cv": 0, "uin": 0 },
         *   "req": { "module": "music.musicasset.SongFavRead",
         *            "method": "GetSongFansNumberById",
         *            "param": { "v_songId": [<数字songid>] } } }
         * ```
         * 取 `req.data.m_show["<songId>"]`（如 `"5700w+"`）→ `favoriteText`。
         *
         * ## 实测的坑
         * 1. ⚠️ **绝对不能用 `m_numbers`**：它被截断 —— 晴天（`97773`）和 YOASOBI
         *    都返回 `1000001`，是**假数据**；真实观感在 `m_show`（`"5700w+"`）；
         * 2. 所以 `favoriteText` 是**字符串**不是 number（契约见 `IRemoteSongStats`），
         *    自己转数字会得到一个假精确的值；
         * 3. 冷门歌返回 `m_show: ""`（实测 `573960548`）→ 给 `undefined`，
         *    **不给空字符串**（空串会让 UI 渲染出一个空的收藏数标签）；
         * 4. 同样要先做 mid → 数字 songid 转换（复用 `resolveNumericSongId` 的缓存）。
         *
         * ## 为什么 wy / kw 不实现这个方法
         * wy 的 `starredNum` / `playedNum` 字段已废弃（实测恒为 0），`popularity` 是热度分；
         * kw 的 `musicInfo` 只有 `isstar`（布尔）。**宁可不显示，也不要拿播放量顶替。**
         *
         * 失败 / 转不出数字 id → 返回 `{ failed: true }`（UI 自然不显示，**不抛错**），
         * 让缓存层知道「这次没问到」，下次挂载可以重试；
         * **只有** `m_show` 为空（平台确实没这个数据）才返回 `{}` —— 那个会被缓存。
         *
         * @param songId 歌曲 mid（已是纯数字时跳过转换）
         */
        async getSongStats(songId: string): Promise<IRemoteSongStats> {
            const mid = String(songId ?? "").trim();
            if (!mid) {
                // 没有 id 谈不上「失败」：`performGetSongStats` 已经挡掉这种情况，
                // 这里保持返回 `{}` 与历史行为一致
                return {};
            }
            const numericId = await resolveNumericSongId(mid);
            if (numericId == null) {
                // mid → 数字 songid 转换失败：可能是网络，也可能是平台查无此歌。
                // 无法区分，一律按「这次没问到」处理（不缓存，下次重试）
                deps.logger?.warn("tx 收藏数：无法把歌曲 id 转成数字 songid", { songId: mid });
                return { failed: true };
            }

            try {
                const response = await request({
                    platform: "tx",
                    url: TX_MUSICU_API,
                    method: "POST",
                    params: { format: "json" },
                    headers: { "Content-Type": "application/json" },
                    // ⚠️ `format: "json"` 不能少（见 `platform-http` 的 `ensureTxComm`）：
                    //    缺了会返回 protobuf 二进制，`JSON.parse` 直接崩
                    body: {
                        comm: { ct: 24, cv: 0, uin: 0 },
                        req: {
                            module: "music.musicasset.SongFavRead",
                            method: "GetSongFansNumberById",
                            param: { v_songId: [numericId] },
                        },
                    },
                    dedupeKey: `tx:song-stats:${numericId}`,
                });
                assertVerdictOk(response, "tx", "SongFavRead/GetSongFansNumberById");

                const data = response.data as ITxSongFavResponse;
                if (!isTxCodeOk(data) || (data?.req?.code != null && Number(data.req.code) !== 0)) {
                    deps.logger?.warn("tx 收藏数接口返回异常码", {
                        songId: mid,
                        numericId,
                        code: data?.code,
                        reqCode: data?.req?.code,
                    });
                    // 异常码 = 这次失败（可能是风控/临时故障），不等于「没有收藏数」
                    return { failed: true };
                }

                const raw = data?.req?.data?.m_show?.[String(numericId)];
                const favoriteText = typeof raw === "string" ? raw.trim() : "";
                if (!favoriteText) {
                    // 冷门歌：`m_show: ""` → 不给空串（空串会被 UI 当成「有值」渲染出空标签）。
                    // 这是**平台确实没给数据**，可以缓存，所以不带 `failed`。
                    return {};
                }
                return { favoriteText };
            } catch (error) {
                deps.logger?.warn("tx 收藏数拉取失败，返回 failed 标记（UI 不显示、缓存层不落盘）", {
                    songId: mid,
                    numericId,
                    error: error instanceof Error ? error.message : String(error),
                });
                return { failed: true };
            }
        },

        /**
         * 首页 feed（`hot` / `new` 免登录可用，`daily` 在本方法里为空）。
         *
         * - `hot` → `fcg_v8_toplist_cp?topid=26`（热歌榜）；
         * - `new` → `fcg_v8_toplist_cp?topid=27`（新歌榜）；
         * - `daily` → **`[]`**。`music.recommend.RecommendFeed / get_recommend_feed`
         *   匿名调用虽返回 `code:0`，但没有歌曲卡（只有歌单/视频卡），等于没有数据。
         *   登录后的个性化数据走 `getAccountDailyRecommend()`（优先每日 30 首），
         *   这里**不拿热歌榜冒充每日推荐** —— 那会让用户以为是自己的推荐。
         *
         * @param kind 卡片类型
         * @param limit 条数上限（钳到 `[1, 100]`）
         */
        async getFeed(kind: FeedKind, limit?: number): Promise<IRemoteSong[]> {
            const safeLimit = clampFeedLimit(limit, FEED_DEFAULT_LIMIT[kind] ?? FEED_DEFAULT_LIMIT.hot);
            if (kind === "daily") {
                return [];
            }
            return fetchToplist(TX_FEED_TOPIDS[kind], safeLimit);
        },

        /**
         * 账号个性化推荐（**需要登录**）。
         *
         * ## 取数优先级
         *
         * 1. `music.recommend.RecommendFeed / get_recommend_feed` —— 平台「每日 30 首」。
         *    该方法匿名调用也会返回 `code:0`（只是没有歌曲卡），登录后才有内容；
         * 2. 拿不到时回退读「我喜欢」歌单 —— 上层会把与收藏重复的歌过滤掉。
         *
         * 回退链路：
         *
         * ```
         * ① cookie            → { musicId, musicKey }        （parseTxAuthCookie）
         * ② GetPlaylistByUin  → v_playlist[]                 （列自建歌单）
         * ③ uniform_get_Dissinfo { dirid } → songlist[]      （读某个歌单的曲目）
         * ```
         *
         * ## 三个必须照做的形状（错一个就是「安静地没有数据」）
         *
         * 1. **手动拼 `authst` comm**（`buildTxAuthBody`）：只靠 Cookie 头时网关按匿名处理，
         *    `code` 仍是 0 但 `v_playlist` 为空；`ct:24` 形状同样会空；
         * 2. 读歌参数名是 **`dirid`**，值是 `dirId`（「我喜欢」固定 **201**）——
         *    传 `disstid` 时必须给**全局 `tid`**（`8768409528`），给 201 会
         *    `code=0` + `songlist=[]`；
         * 3. `GetPlaylistByUin` 的列表字段是 **`v_playlist`**，每条有
         *    `dirId` / `tid` / `dirName` / `songNum`（**没有 `disstid`**）。
         *
         * ## 失败口径
         *
         * 任一环节失败 / `code !== 0` → **空数组 + warn，不抛错**：
         * 首页是多卡并发的，这张卡炸掉会拖垮整页。空数组由上层回落到公共推荐。
         * 用户没有「我喜欢」或它是空的时候同样返回空数组。
         *
         * @param limit 条数上限（钳到 `[1, 100]`）
         * @returns 该账号「我喜欢」的歌曲；未登录 / 失败 / 空歌单时为空数组
         */
        async getAccountDailyRecommend(limit?: number): Promise<IRemoteSong[]> {
            const safeLimit = clampFeedLimit(limit, FEED_DEFAULT_LIMIT.daily);

            try {
                const cookie = await resolveCookie("tx");
                if (!cookie) {
                    deps.logger?.warn("账号日推：没有登录态 cookie，按未登录处理", {});
                    return [];
                }
                const credential = parseTxAuthCookie(cookie);
                if (!credential) {
                    deps.logger?.warn(
                        "账号日推：cookie 里解析不出 musicKey/musicId（缺 qqmusic_key 或 wxuin），按未登录处理",
                        {},
                    );
                    return [];
                }

                /**
                 * 优先取平台「每日 30 首」（`get_recommend_feed`）。
                 * 拿不到（接口灰度 / 业务码非 0 / 空列表）再回退「我喜欢」，
                 * 回退数据里的已收藏歌曲会由上层按身份过滤。
                 */
                const feedRaw = await fetchRecommendFeed(credential, safeLimit);
                if (feedRaw && feedRaw.length) {
                    const seenFeed = new Set<string>();
                    const feedSongs: IRemoteSong[] = [];
                    for (const raw of feedRaw) {
                        const mapped = mapSong(raw);
                        if (!mapped.id || !mapped.title || seenFeed.has(mapped.id)) {
                            continue;
                        }
                        seenFeed.add(mapped.id);
                        feedSongs.push(mapped);
                        if (feedSongs.length >= safeLimit) {
                            break;
                        }
                    }
                    if (feedSongs.length) {
                        return feedSongs;
                    }
                }

                const playlists = await fetchUserPlaylists(credential);
                if (!playlists || !playlists.length) {
                    deps.logger?.warn("账号日推：该账号没有可读的歌单", {
                        musicIdLength: credential.musicId.length,
                    });
                    return [];
                }

                const favorite = pickFavoritePlaylist(playlists);
                const dirId = toFiniteNumber(favorite?.dirId);
                if (dirId == null || dirId <= 0) {
                    deps.logger?.warn("账号日推：选中的歌单没有 dirId（读歌接口要的就是它）", {
                        dirName: favorite?.dirName,
                        tid: favorite?.tid,
                    });
                    return [];
                }

                const rawSongs = await fetchDissSongs(credential, dirId, safeLimit);
                if (!rawSongs || !rawSongs.length) {
                    // 空歌单不是异常：用户可能刚清空「我喜欢」
                    deps.logger?.warn("账号日推：歌单里没有曲目", {
                        dirId,
                        dirName: favorite?.dirName,
                    });
                    return [];
                }

                // 去重键是 `platform + id`；同一歌单里理论上不该重复，但平台偶有脏数据
                const seen = new Set<string>();
                const songs: IRemoteSong[] = [];
                for (const raw of rawSongs) {
                    const mapped = mapSong(raw);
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
                deps.logger?.warn("账号日推异常，返回空数组（上层回落到公共推荐）", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 按名字搜歌手（**免登录，需 Referer**）。
         *
         * 接口：`GET /soso/fcgi-bin/client_search_cp?w=<名字>&t=9&format=json&n=<条数>&p=1`
         * - `t=9` 是**歌手**类型（缺省 `t` 是歌曲、`t=8` 是专辑），所以复用同一个 endpoint；
         * - 结果在 `data.singer.list[]`，`id` 取 **`singerMID`**（详情/歌曲接口只认 mid）；
         * - `singerPic` 是 `http://y.gtimg.cn/...` → 必须 `toHttpsUrl`
         *   （Electron 渲染进程会拦混合内容）；
         * - ⚠️ **不要用** `singerName_hilight`（里面是 `<em>周杰伦</em>` 这种 HTML）；
         * - `songNum` / `albumNum` 允许是 0（实测 `陈奕迅@H3MBAND` 就是 `0/0`），照实透传。
         *
         * ⚠️ **这不是「原样透传平台的搜索结果」**，而是「按名字解析歌手」：
         * 平台搜 `Adele` 会同时返回真人（`Adele (阿黛尔)` 200 首）和一个同名 EDM 音乐人
         * （`Adele` 26 首），搜 `宇多田ヒカル` 会返回真人（345 首）和一个 **0 首的空壳同名号**。
         * 调用方唯一的下游是「点歌手名跳转」，所以这里必须先筛掉不可信的候选 ——
         * 详情见 `selectTrustworthyArtists`。返回空数组是**正确结果**（上层降级到酷我），
         * 返回错的人是最坏结果。
         *
         * 失败返回 `[]`（契约：搜歌手失败 = 调用方跳过该平台，不该炸点歌名交互）。
         *
         * @param keyword 单个歌手名
         * @param limit 返回条数上限（默认 5，钳到 `[1, 30]`）
         */
        async searchArtists(keyword: string, limit?: number): Promise<IRemoteArtistBrief[]> {
            const trimmed = String(keyword ?? "").trim();
            if (!trimmed) {
                return [];
            }
            const safeLimit = clampArtistSearchLimit(limit);
            // 候选池留余量，筛完再按 limit 截断（见 ARTIST_SEARCH_POOL_MIN）
            const poolSize = Math.min(
                Math.max(safeLimit, ARTIST_SEARCH_POOL_MIN),
                TX_ARTIST_SEARCH_MAX_LIMIT,
            );

            try {
                const response = await request({
                    platform: "tx",
                    url: `${TX_API}/soso/fcgi-bin/client_search_cp`,
                    params: { w: trimmed, t: 9, format: "json", n: poolSize, p: 1 },
                    parse: "json",
                    dedupeKey: `tx:artist:search:${trimmed}:${poolSize}`,
                });
                // 这个 endpoint 有正常的 code/subcode（`code:0 + subcode:0`），可以走统一校验
                assertVerdictOk(response, "tx", "client_search(t=9)");

                const data = response.data as ITxSingerSearchResponse;
                if (!isTxCodeOk(data)) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐歌手搜索接口返回异常，请稍后再试",
                        `w=${trimmed} code=${data?.code} subcode=${data?.subcode} msg=${data?.message ?? ""}`,
                    );
                }

                const rawList = Array.isArray(data?.data?.singer?.list)
                    ? data.data?.singer?.list ?? []
                    : [];
                // 没有 mid 的歌手既进不了详情页也拼不出头像，映射阶段就剔除
                const candidates = rawList
                    .map(mapArtistBrief)
                    .filter((item) => item.id.length > 0 && item.name.length > 0);

                return selectTrustworthyArtists(trimmed, candidates).slice(0, safeLimit);
            } catch (error) {
                deps.logger?.warn("tx 歌手搜索失败，返回空列表", {
                    keyword: trimmed,
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 按关键词搜专辑（`client_search_cp?t=8`，免登录）。
         *
         * 返回**摘要**（`id` = `albumMID`，不带曲目）；点进专辑页再走 `getAlbumDetail`。
         * 失败返回空页（`items: []` / `isEnd: true`），不抛错。
         */
        searchAlbums,

        /**
         * 按关键词搜歌单（musicu `DoSearchForQQMusicDesktop` + `search_type=3`，免登录）。
         *
         * 返回 `IRemoteSheetBrief`（`id` = `dissid`）；点进去走 `getSheetDetail`。
         * 失败返回空页，不抛错。
         */
        searchSheets,

        /**
         * 歌手详情 + 热门前 30 首（**免登录，需 Referer**）。
         *
         * 接口：`GET /v8/fcg-bin/fcg_v8_singer_detail_cp.fcg?singermid=<mid>&format=json&utf8=1`
         * - 一个请求拿全：`getSingerInfo`（名字 / 外文名）+ `singerBrief`（纯文本简介）
         *   + `total_song` / `total_album` + `getSongInfo`（**固定 30 首热门**）；
         * - ⚠️ 响应**没有 `code`**，所以走 `requestSingerDetail`（不调 `assertVerdictOk`）；
         * - ⚠️ 不返回头像 → 用 `ARTIST_AVATAR_TEMPLATE` 套 `Fsinger_mid` 拼；
         * - `Fother_name` 空串 → `alias` 为 `undefined`（不给 `[""]`）。
         *
         * 失败返回**空歌手**（`name: ""` + `songs: []`），不抛错。
         *
         * @param artistId 歌手 mid
         * @param limit 歌曲条数（默认 30，钳到 `[1, 30]`；平台硬顶 30）
         */
        async getArtistDetail(artistId: string, limit?: number): Promise<IRemoteArtist> {
            const mid = String(artistId ?? "").trim();
            const empty: IRemoteArtist = { platform: "tx", id: mid, name: "", songs: [] };

            try {
                if (!isValidMid(mid)) {
                    throw makeWjError(
                        "WJ-2001",
                        `QQ 音乐歌手 mid 非法：${artistId}`,
                        String(artistId),
                    );
                }

                const detail = await requestSingerDetail(mid);
                const info = detail.getSingerInfo;
                const safeLimit = clampArtistSongLimit(limit);
                const rawSongs = Array.isArray(detail.getSongInfo) ? detail.getSongInfo : [];
                const songs = rawSongs
                    .map(mapSong)
                    // 没有 mid 的歌既不能播放也不能落库，直接剔除
                    .filter((song) => song.id.length > 0)
                    .slice(0, safeLimit);

                const resolvedMid = firstString([info?.Fsinger_mid]).trim() || mid;
                const total = toFiniteNumber(detail.total_song);

                return {
                    platform: "tx",
                    id: resolvedMid,
                    name:
                        typeof info?.Fsinger_name === "string"
                            ? decodeEntities(info.Fsinger_name).trim()
                            : "",
                    // 详情接口不返回头像 → 模板拼（实测 200 image/jpeg）
                    avatar: ARTIST_AVATAR_TEMPLATE.replace("{mid}", resolvedMid),
                    alias: splitAlias(info?.Fother_name),
                    description: normalizePlainText(detail.singerBrief),
                    // 粉丝数要额外的「关注关系」接口（需登录态），本期不取，留 undefined
                    fansCount: undefined,
                    songCount: total,
                    albumCount: toFiniteNumber(detail.total_album),
                    songs,
                    total,
                    /**
                     * `tx` 一次只给 30 首热门，且 `begin`/`num` 实测无效 —— 第 2 页必然空。
                     * 首屏就告诉调用方「不能翻」，省掉一次注定为空的请求。
                     * 「一共 979 首」这件事交给 `total`，两个字段各管一件事。
                     */
                    hasMoreSongs: false,
                };
            } catch (error) {
                deps.logger?.warn("tx 歌手详情拉取失败，返回空歌手", {
                    artistId: mid,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },

        /**
         * 歌手歌曲（**tx 这一版只有第一页**）。
         *
         * ⚠️ **实测硬结论**：`fcg_v8_singer_detail_cp` 的 `begin` / `num` 参数**无效** ——
         * `?singermid=…&begin=30&num=5` 返回的仍是同样那 30 首热门（条数和内容都不变）。
         * 所以：
         * - `page === 1` → 返回 `getSongInfo`（最多 30 首，实测周杰伦 30 / 陈奕迅 29），
         *   `total` 填平台声明的 `total_song`（979 / 1400），让 UI 能显示
         *   「共 979 首，展示热门前 30」；
         * - `page > 1` → **返回空数组 + `hasMore: false`**。不拿重复的 30 首糊弄 UI
         *   （那会让用户看到「第二页和第一页一模一样」这种明显 bug）。
         *
         * 失败返回 `{ songs: [], hasMore: false }`，不抛错。
         *
         * @param artistId 歌手 mid
         * @param page 页码（1-based；>1 一律空）
         * @param limit 每页条数（默认 30，钳到 `[1, 30]`）
         */
        async getArtistSongs(
            artistId: string,
            page: number,
            limit?: number,
        ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }> {
            const mid = String(artistId ?? "").trim();
            const safePage = normalizePage(page);
            const safeLimit = clampArtistSongLimit(limit);
            const empty = (): { songs: IRemoteSong[]; hasMore: boolean } => ({
                songs: [],
                hasMore: false,
            });

            try {
                if (!isValidMid(mid)) {
                    throw makeWjError(
                        "WJ-2001",
                        `QQ 音乐歌手 mid 非法：${artistId}`,
                        String(artistId),
                    );
                }

                // begin/num 实测无效（返回同一批 30 首）→ tx 这一版不支持翻页
                if (safePage > 1) {
                    return empty();
                }

                const detail = await requestSingerDetail(mid);
                const rawSongs = Array.isArray(detail.getSongInfo) ? detail.getSongInfo : [];
                const songs = rawSongs
                    .map(mapSong)
                    .filter((song) => song.id.length > 0)
                    .slice(0, safeLimit);
                const total = toFiniteNumber(detail.total_song);

                /**
                 * `hasMore` 一律 false —— 这里的语义是「**还能不能再拿一页**」，不是「平台还有多少」。
                 *
                 * tx 这个接口一次就给这 30 首热门，`begin`/`num` 无效，第 2 页必然空。
                 * 如果按 `total > songs.length` 返回 true，任何做了「滚动到底加载更多」的列表
                 * 都会白请求一次再停下（首屏就会看到一次空的 loading）。
                 *
                 * 「共 979 首」这种信息由 `total` 表达，UI 用它渲染
                 * 「共 N 首，展示热门前 30」，两个字段各管一件事。
                 */
                return { songs, hasMore: false, total };
            } catch (error) {
                deps.logger?.warn("tx 歌手歌曲拉取失败，返回空页", {
                    artistId: mid,
                    page: safePage,
                    limit: safeLimit,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty();
            }
        },

        /**
         * 专辑详情 + 曲目（**免登录，需 Referer**）。
         *
         * 接口：`GET /v8/fcg-bin/fcg_v8_album_info_cp.fcg?albummid=<mid>&format=json&utf8=1`
         * - `data.list[]` 是**全量**曲目（`song_begin:0` 一次给完，没有分页参数），
         *   结构同歌单歌曲 → 直接 `mapSong`；
         * - ⚠️ **响应里没有封面字段**（`data.color` 是色值，不是图）→ 封面必须用
         *   `ALBUM_COVER_TEMPLATE` 套 `albummid` 自己拼；
         * - `albummid` 传错时返回 `code:1101 + "para error!"`（`subcode` 也是 1101），
         *   `isTxCodeOk` 判定为失败 → 走空结果；
         * - `total_song_num` 与 `total` 实测同值，前者缺失时才回退后者。
         *
         * 失败返回**空专辑**（`title: ""` + `songs: []`），不抛错。
         *
         * @param albumId 专辑 mid（**不是**数字 albumid）
         */
        async getAlbumDetail(albumId: string): Promise<IRemoteAlbum> {
            const mid = String(albumId ?? "").trim();
            const empty: IRemoteAlbum = { platform: "tx", id: mid, title: "", songs: [] };

            try {
                if (!isValidMid(mid)) {
                    throw makeWjError(
                        "WJ-2001",
                        `QQ 音乐专辑 mid 非法：${albumId}`,
                        String(albumId),
                    );
                }

                const response = await request({
                    platform: "tx",
                    url: `${TX_API}/v8/fcg-bin/fcg_v8_album_info_cp.fcg`,
                    // ⚠️ 参数名是 `albummid`（全小写）
                    params: { albummid: mid, format: "json", utf8: 1 },
                    parse: "json",
                    dedupeKey: `tx:album:${mid}`,
                });
                assertVerdictOk(response, "tx", "fcg_v8_album_info_cp");

                const data = response.data as ITxAlbumDetailResponse;
                if (!isTxCodeOk(data)) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐专辑接口返回异常，请稍后再试",
                        `albummid=${mid} code=${data?.code} subcode=${data?.subcode} msg=${data?.message ?? ""}`,
                    );
                }

                const album = data?.data;
                if (!album) {
                    throw makeWjError(
                        "WJ-2002",
                        "QQ 音乐没有解析到这张专辑（可能已下架）",
                        `albummid=${mid} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const resolvedMid = firstString([album.mid]).trim() || mid;
                const rawList = Array.isArray(album.list) ? album.list : [];
                const songs = rawList.map(mapSong).filter((song) => song.id.length > 0);
                const total =
                    toFiniteNumber(album.total_song_num) ??
                    toFiniteNumber(album.total) ??
                    songs.length;

                return {
                    platform: "tx",
                    id: resolvedMid,
                    title: normalizePlainText(album.name) ?? "",
                    // 接口不返回封面 → 必须用模板套 albummid 拼
                    artwork: ALBUM_COVER_TEMPLATE.replace("{mid}", resolvedMid),
                    artist: normalizePlainText(album.singername),
                    publishDate: normalizePlainText(album.aDate),
                    // 专辑文案很长（实测 1461 字），保留原样，只解实体 + 去首尾空白
                    description: normalizePlainText(album.desc),
                    company: normalizePlainText(album.company),
                    songs,
                    total,
                };
            } catch (error) {
                deps.logger?.warn("tx 专辑详情拉取失败，返回空专辑", {
                    albumId: mid,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },

        /**
         * **账号「我喜欢」**（需要登录）。
         *
         * ## 为什么要走端口而不是自己发请求
         *
         * QQ 音乐的「我喜欢」是 `dirid=201` 那套云盘歌单，接口在 `qq-api` 子进程数据面里
         * （`/user/liked-songs`），签名与会话都在那边。适配器直接 `require("@main/qq-api/data")`
         * 会把子进程管理器拖进每个 adapter 单测 —— 所以照 `txSongLikeWriter` 的做法
         * 抽成 {@link ITxLikedReader} 端口。
         *
         * ⚠️ 上游标注 **UNVERIFIED**（`data.ts` 的 `getLikedSongs` 注释）：真机联调前
         * 这个能力只能保证「不崩、不误删」，具体能否读到数据要联调确认。
         *
         * @param options.limit 最多读多少首（缺省 3000）
         * @returns 四态页（**永不抛异常**）
         */
        async getLikedSongs(options?: { limit?: number }): Promise<ILikedSongsPage> {
            /**
             * 失败页必须带 `error`：合并编排层据此归成「读取失败」，
             * 否则会被当成「平台不支持」（用户报的「QQ 提示不支持」就是这么来的）。
             */
            const failed = (detail: string): ILikedSongsPage => ({
                available: false,
                needLogin: false,
                whole: false,
                songs: [],
                error: detail,
            });
            // ⚠️ 这里**不能**简写成 `deps.txLikedReader ?? resolveDefaultTxLikedReader()`。
            // `??` 只在「值为 null / undefined」时回落，于是把两种**语义完全不同**的情况混成一种：
            //   ① 调用方**显式传 `null`** = 明确禁用（单测用它证明「零懒加载」）；
            //   ② 调用方**压根没传这个键** = 生产环境，应回落到惰性 `require("@main/qq-api/data")`。
            // 用 `??` 时 ① 也会走 ②，单测里就仍然把 qq-api 数据面（连同子进程管理器）拖进来（实测 773ms/次）。
            // 改用 `in` 判断「这个键到底存不存在」：只有**完全没给这个键**才回落生产实现，
            // 显式给 `null` 就尊重调用方的禁用意图（零懒加载）。
            const reader =
                "txLikedReader" in deps ? (deps.txLikedReader ?? null) : resolveDefaultTxLikedReader();
            const requested = Math.floor(options?.limit ?? 3000);
            const limit = Number.isFinite(requested) ? Math.max(1, requested) : 3000;

            /** 专用接口（qq-api 数据面）读取结果 */
            const readViaReader = async (): Promise<TxLikedReadResult> => {
                if (!reader) {
                    deps.logger?.warn("tx 我喜欢读取：qq-api 数据面未就绪，尝试订阅歌单回落");
                    return { kind: "failed", detail: "reader_unavailable" };
                }
                const songs: IRemoteSong[] = [];
                const seen = new Set<string>();
                let page = 1;
                let whole = false;
                for (let guard = 0; guard < 200; guard++) {
                    const result = await reader(page, Math.min(100, Math.max(1, limit - songs.length)));
                    if (result?.needLogin) {
                        return songs.length
                            ? { kind: "ok", songs, whole: false }
                            : { kind: "needLogin" };
                    }
                    if (result?.error) {
                        deps.logger?.warn("tx 我喜欢读取失败", { page });
                        return songs.length
                            ? { kind: "ok", songs, whole: false }
                            : { kind: "failed", detail: "liked_reader_failed" };
                    }
                    const items = Array.isArray(result?.items) ? result.items : [];
                    for (const item of items) {
                        const id = String(item?.id ?? "").trim();
                        if (!id || seen.has(id)) {
                            continue;
                        }
                        seen.add(id);
                        songs.push({
                            platform: "tx",
                            id,
                            title: String(item?.name ?? "").trim(),
                            artist: String(item?.singer ?? "").trim(),
                            artists: String(item?.singer ?? "")
                                .split("/")
                                .map((name) => name.trim())
                                .filter(Boolean),
                            duration: Number(item?.duration) || 0,
                            album: item?.album,
                            artwork: item?.cover,
                            $raw: item,
                        });
                    }
                    if (result?.hasMore !== true || items.length === 0) {
                        whole = true;
                        break;
                    }
                    if (songs.length >= limit) {
                        whole = false;
                        break;
                    }
                    page += 1;
                }
                return { kind: "ok", songs, whole: whole && songs.length < limit };
            };

            try {
                const primary = await readViaReader();
                /**
                 * ## 结果合并（**专用接口优先 + 订阅歌单回落**）
                 *
                 * 1. 专用接口**成功**（含空）→ 直接采用：空是「有能力但确实没有收藏」，
                 *    属于独立的一态，**不**拿回落去改写它；
                 * 2. 专用接口**失败 / 未登录 / 未就绪** → 回落「账号歌单 → 我喜欢 → 曲目」；
                 *    - 回落有歌 → 用它（修复「明明能订阅『我喜欢』却提示不支持」）；
                 *    - 回落成功但空 → 空集合（不是失败）；
                 *    - 回落也失败 → 失败（带 `error`，显示「读取失败」而不是「不支持」）。
                 */
                if (primary.kind === "ok") {
                    return {
                        available: true,
                        needLogin: false,
                        whole: primary.whole,
                        total: primary.songs.length,
                        songs: primary.songs,
                    };
                }
                const fallback = await readLikedViaAccountPlaylist(limit);
                if (fallback.kind === "ok") {
                    return {
                        available: true,
                        needLogin: false,
                        whole: fallback.whole,
                        total: fallback.songs.length,
                        songs: fallback.songs,
                    };
                }
                if (fallback.kind === "needLogin" || primary.kind === "needLogin") {
                    return { available: true, needLogin: true, whole: false, songs: [] };
                }
                return failed(
                    primary.kind === "failed" ? primary.detail : "liked_reader_unavailable",
                );
            } catch (error) {
                deps.logger?.warn("tx 我喜欢读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return failed("liked_read_threw");
            }
        },

        /**
         * **收藏写入**：把一首歌加进 / 移出当前账号的「我喜欢」。
         *
         * ## 为什么走内置 `qq-api` 而不是自己拼 musicu
         *
         * `resources/qq-api` 已经有 `POST /user/song/like`，并且**把三个坑都填好了**：
         * 1. **身份校验**：先 `music.pf_song_detail_svr/get_song_detail_yqq` 核对
         *    `id` / `mid` 是否指向同一首歌，不一致直接拒（不猜）；
         * 2. **幂等**：先 `music.musicasset.SongFavRead/IsSongFanByMid` 读当前状态，
         *    已经是目标状态就**不写**，直接回成功；
         * 3. **写入 + 复核**：`music.musicasset.PlaylistDetailWrite` 的 `AddSonglist` /
         *    `DelSonglist`（`dirId: 201`），写完再读一次确认真的生效。
         *
         * 自己拼一遍等于把这三步重写一次，而且签名 / comm 里的 `authst` 更容易写错。
         *
         * ## id 口径
         *
         * 本适配器的歌曲 id 是 **mid**，而写入接口要 `{ id: 数字, mid, type: 0 }`。
         * 数字 id 由 {@link resolveNumericSongId} 换算（带缓存 + 在途合并），
         * **换算不出来就不发请求**（`missing_song_id`）—— 不猜、不拿 mid 冒充。
         *
         * @param input 平台 + songmid
         * @param liked `true` 收藏 / `false` 取消
         * @returns 结果（**永不抛异常**）
         */
        async setSongLiked(input: ISetSongLikedInput, liked: boolean): Promise<ISetSongLikedResult> {
            if (!input || input.platform !== "tx") {
                return { ok: false, reason: "unsupported", detail: "platform_mismatch" };
            }
            const mid = String(input.id ?? "").trim();
            if (!isValidMid(mid)) {
                // mid 缺失 / 形态不对：写入接口要求 `^[A-Za-z0-9]{1,64}$`，缺了就没法写
                return { ok: false, reason: "failed", detail: "missing_mid" };
            }
            // 同 {@link getLikedSongs} 的 `txLikedReader`：用 `in` 区分「显式传 null（禁用）」与
            // 「没传这个键（走生产惰性 require）」，避免 `??` 把单测也拖进 qq-api 数据面。
            const writer =
                "txSongLikeWriter" in deps
                    ? (deps.txSongLikeWriter ?? null)
                    : resolveDefaultTxSongLikeWriter();
            if (!writer) {
                deps.logger?.warn("tx 收藏写入不可用：qq-api 数据面未就绪", { mid });
                return { ok: false, reason: "failed", detail: "writer_unavailable" };
            }
            const numericId = await resolveNumericSongId(mid);
            if (numericId == null) {
                deps.logger?.warn("tx 收藏写入跳过：拿不到数字 songid", { mid });
                return { ok: false, reason: "failed", detail: "missing_song_id" };
            }
            try {
                const result = await writer({ id: numericId, mid, liked });
                if (result?.ok) {
                    return { ok: true, reason: "ok" };
                }
                if (result?.needLogin) {
                    return { ok: false, reason: "not_logged_in", detail: "session_missing" };
                }
                deps.logger?.warn("tx 收藏写入失败", {
                    mid,
                    liked,
                    error: result?.error ?? "",
                });
                return { ok: false, reason: "failed", detail: "upstream_failed" };
            } catch (error) {
                deps.logger?.warn("tx 收藏写入异常", {
                    mid,
                    liked,
                    error: error instanceof Error ? error.message : String(error),
                });
                return { ok: false, reason: "failed", detail: "writer_exception" };
            }
        },
    };

    return adapter;
}

/** 默认实例 */
export const txAdapter = createTxAdapter();

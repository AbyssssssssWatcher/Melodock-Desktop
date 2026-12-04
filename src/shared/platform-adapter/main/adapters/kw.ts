/**
 * @file platform-adapter/main/adapters/kw.ts
 * @description
 * 酷我音乐适配器（R4）：歌单链接解析 + 歌单**全量**曲目拉取。
 *
 * ## 接口（免登录、免签名、标准 JSON）
 * `GET https://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid={id}&pn=0&rn=1000&encode=utf8
 *      &keyset=pl2012&identity=kuwo&pcmp4=1&vipver=MUSIC_9.1.0.0_W1&newver=1`
 *
 * 一次请求返回歌单元信息 + 全部曲目（`musiclist`），**不需要第二跳**。
 *
 * ## 实测（本次 task 亲自验的三个歌单）
 * | pid | 声明 total | 实拿 musiclist.length |
 * | --- | --- | --- |
 * | 2358858706 | 45 | 45 |
 * | 3662072012 | 240 | 240 |
 * | 2780723818 | 16 | 16 |
 *
 * ## 与酷狗的关键差异
 * - **域名走 https 正常**（酷狗是 http-only 证书问题，酷我没有）；
 * - **不需要 csrf / 特殊 header**（第二次连 UA 都没带也成功）；
 * - **字段齐全**：`name/artist/album/albumid/albumpic/duration` 都有，
 *   不需要像酷狗那样从 `filename` 里切歌手、也不需要二次查专辑；
 * - `duration` 是**秒的字符串**（`"249"`），别当毫秒。
 *
 * ## 响应里的坑
 * - 歌单不存在时返回 `HTTP 200 + total:0 + musiclist:[]`（**伪成功**），
 *   必须判 `total === 0 || musiclist.length === 0` → `WJ-2003`（该歌单没有可解析的歌曲）。
 * - `musiclist[].id` 是歌曲 rid（字符串数字），`albumid` 是数字字符串。
 *
 * 搜索：`search()` 走 `search.kuwo.cn/r.s?ft=music`（免登录、单引号伪 JSON、`pn` **0-based**）；
 * **歌手搜索 / 歌手歌曲 / 专辑详情 / 专辑搜索 / 歌单搜索**走的是同一域名下的其它 `ft`/`stype`，
 * 见下节。
 *
 * ## 歌手 / 专辑（`searchArtists` / `getArtistSongs` / `getArtistDetail` / `getAlbumDetail`）
 *
 * 全部走 `https://search.kuwo.cn/r.s`（`rformat=json`），**免登录、免签名**。三条实测接口：
 * | 用途 | `stype` / `ft` |
 * | --- | --- |
 * | 搜歌手 | `ft=artist&all=<关键词>` |
 * | 歌手歌曲 | `stype=artist2music&artistid=<数字id>` |
 * | 歌手专辑 | `stype=artist2album&ft=album&artistid=<数字id>` |
 * | 专辑详情 | `stype=albuminfo&albumid=<数字id>` |
 *
 * ### 坑 1：响应**不是合法 JSON**
 * key/value 用**单引号**包裹（`{'artist':'周杰伦',…}`），`JSON.parse` 直接失败。
 * 处理见 `parseLooseKwJson()`。实测本文件用到的三条接口里，字符串值中的撇号会被服务端
 * 转义成 HTML 实体 `&apos;`（用 `Guns N' Roses` 验过），所以「单引号 → 双引号」的全量替换
 * 是安全的；为防将来变更，`parseLooseKwJson()` 仍然先保护 `\'` 序列再替换。
 *
 * ### 坑 2：`pn` 是 **0-based**
 * `pn=0` 才是第一页。契约里 `page` 是 1-based，所以必须 `pn = page - 1`。
 * （`types.ts` 的方法注释写的是「kw 的 pn 从 1 开始」，与实测不符 —— 这里以实测为准。）
 *
 * ### 坑 3：**排序参数无效**
 * `artist2music` 加 `order=hot` / `sort=` 之类的参数全部被忽略，默认返回的**就是**热度序
 * （`pn=0` 前五：晴天 / 稻香 / 青花瓷 / 兰亭序 / 七里香）。所以不要试图「指定排序」。
 *
 * ### 坑 4：图片域名 `*.sycdn.kuwo.cn` **不支持 https**
 * `https://img1.sycdn.kuwo.cn/...` 直接 TLS 失败（curl 退出码 000）；
 * 同一路径在 `https://img1.kuwo.cn/...` 是 200。所以 `toKwImage()` 会把
 * `imgN.sycdn.kuwo.cn` 改写成 `imgN.kuwo.cn`（**不能只把 http 换成 https**）。
 *
 * ### 坑 5：字段名大小写不统一
 * | 接口 | 歌曲 id | 专辑 id | 专辑封面 |
 * | --- | --- | --- | --- |
 * | 歌单 `pl.svc` | `id` | `albumid` | `albumpic` |
 * | `artist2music` | `musicrid`（无 `MUSIC_` 前缀） | `albumid` | `web_albumpic_short`（相对路径） |
 * | `albuminfo` | `id` / `musicrid` | `albumId`（**驼峰**） | `web_albumpic_short` / `pic120` / `img` |
 * `readKwSongId()` / `pickKwSongCover()` 负责把这些差异吃掉，再交给 `mapSong()` 统一映射。
 *
 * ### 坑 6：`artist2album` **必须带 `ft=album`**
 * 同一个 `stype` 不带 `ft` 时走的是「歌手歌曲」分支 —— 返回 `abslist[]`（歌曲），
 * `total` 是歌曲数（周杰伦 1529），**根本没有专辑数组**。
 * 只有 `ft=album` 才会返回 `albumlist[]` + 专辑口径的 `total`（周杰伦 38）。
 * 这个参数不是可选的，也不在参数名上「暗示」了什么，所以单列一条。
 *
 * ### 坑 7：`artist2album` 的 `rn` **不能传 100**
 * 实测 `rn=100` 时响应把自己的 `rn` 改成 `10`、`SHOW=10`、只回 10 条，
 * 而 `total` 依然正确 —— **静默降级**，不报错、不告警。传 50 / 99 都正常。
 * 所以 `KW_ARTIST_ALBUM_PAGE_SIZE` 固定 50，绝不跟着调用方的 `limit` 传 100。
 *
 * ### 坑 8：`pn` 的语义是「**偏移 = pn × rn**」，不是纯页码
 * 实测 `rn=10&pn=1` 给第 11~20 张、`rn=20&pn=1` 给第 21 张往后、`rn=50&pn=1` 给空
 * （该歌手只有 38 张）。也就是说翻页时 **`rn` 必须保持恒定**，
 * 否则第 2 页的起点会跟着 `rn` 变、拿回重复条目。
 *
 * ### 坑 9：`artist2album` **不校验 artistid**
 * `artistid=999999999` → 正常回空（`total:0`，连 `albumlist` 都没有）；
 * 但 `artistid=0` → 回 **85 张别人的专辑**、`artistid=-1` → 回 30 张（李泉 / 채연…）。
 * 所以「传垃圾 id 会得到空结果」这个假设在这里不成立，适配器必须先挡掉非正整数 id，
 * 否则用户会看到「别人的专辑」。挡的位置见 `getArtistAlbums`。
 */

import { platformRequest } from "@shared/platform-http/main/index";
import { makeWjError } from "@shared/utils/error";
import { parseSheetLink } from "../url-parser";
import { resolveUrlLike } from "../short-link";
import { assertVerdictOk, toAdapterError } from "../errors";
import type {
    AdapterRequest,
    CommentSort,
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
    ISearchPage,
    ISheetSquarePage,
    ISheetSquareQuery,
    ISheetTagGroup,
} from "../types";

const KW_API = "https://nplserver.kuwo.cn/pl.svc";

/**
 * 歌手 / 专辑接口根地址（`rformat=json`，**返回单引号 JSON**）。
 *
 * 全部走 `search.kuwo.cn`：这是酷我为搜索/歌手/专辑提供的**老接口域**，
 * 免登录、免签名、不校验 Referer，实测 https 也是 200（所以这里用 https，
 * 免得 Electron 渲染进程遇到混合内容）。
 */
const KW_SEARCH_API = "https://search.kuwo.cn/r.s";

/**
 * 酷我**移动端 WAPI**根地址（歌单广场专用）。
 *
 * ⚠️ PC 端 `https://www.kuwo.cn/api/www/*` 已被 WAF 拦死：返回
 * `{"success":false,"message":"The request is illegal!"}`，cookie / csrf / Hm-Iuvt
 * 六种组合实测全部无效。**不要再试着走 PC 接口**。
 * 移动端 `/newh5app/wapi/api/www/*` 不需要任何 header、不需要签名，直接 200。
 */
const KW_WAPI = "https://m.kuwo.cn/newh5app/wapi/api/www/classify/playlist";

/** 歌单广场：单页默认条数 */
export const KW_SQUARE_PAGE_SIZE = 50;

/** 歌单广场：`rn` 上限（实测传 200 回 198 条，说明平台内部还做了去重/截断） */
export const KW_SQUARE_MAX_PAGE_SIZE = 200;

/** 歌单广场接口的默认「全部」标签 id（`曲风流派` 组的「流行」，实测 total 57 万+） */
export const KW_SQUARE_DEFAULT_TAG_ID = "393";

/**
 * 「专区」组的分组 id。
 *
 * 这一组在本接口下**大面积无数据**（17 个标签里 12 个 `total=0`），而 UI 会把
 * 第一组第一个标签当默认分类，所以 `getSheetTags()` 把它排到最后。
 * 保留常量而不是魔数，是为了让人一眼看出「这个 id 是有特殊含义的」，而不是随手写的。
 */
export const KW_SQUARE_EMPTY_PRONE_GROUP_ID = "68";

/** 单页取的条数：实测支持 1000，足够覆盖常见歌单 */
export const KW_PAGE_SIZE = 1000;

/** 酷我单曲链接的提示（单曲不能整张导入） */
export const KW_SONG_LINK_MESSAGE = "这是酷我单曲链接，暂时只能导入整张歌单";

/** 搜歌手的默认条数（调用方不传 `limit` 时用；与 `renderer.ts` 的默认值一致） */
export const KW_ARTIST_SEARCH_LIMIT = 5;

/** 搜歌手的单次条数上限：搜索结果只是给用户点选，不需要拉满一页 */
export const KW_ARTIST_SEARCH_MAX_LIMIT = 50;

/** 歌手歌曲的默认条数（`getArtistDetail` / `getArtistSongs` 的 `limit` 缺省值） */
export const KW_ARTIST_SONG_LIMIT = 100;

/**
 * 歌手歌曲单页条数上限。
 *
 * 实测 `rn=200` 也能返回 200 条，但 `types.ts` 记载的平台上限是 100，
 * 而「单页越大越容易触发风控」是酷我这类老接口的常态 —— 取 100 更稳。
 */
export const KW_ARTIST_SONG_MAX_LIMIT = 100;

/** 专辑详情单页条数（实测 100 正常；一般专辑 10~20 首，一页就拿全） */
export const KW_ALBUM_PAGE_SIZE = 100;

/** 专辑详情翻页硬上限（100 × 10 = 1000 首，防某天 `songnum` 与实际不一致时空转） */
export const KW_ALBUM_MAX_PAGES = 10;

/**
 * 歌手专辑列表的默认条数（`getArtistAlbums` 的 `limit` 缺省值）。
 *
 * 与单页条数一致：绝大多数歌手一次请求就能取全，少发一次请求少一次翻车机会。
 */
export const KW_ARTIST_ALBUM_LIMIT = 50;

/** 歌手专辑列表最多返回条数（`50 × 4`，与 `KW_ARTIST_ALBUM_MAX_PAGES` 对齐） */
export const KW_ARTIST_ALBUM_MAX_LIMIT = 200;

/**
 * 歌手专辑列表的单页条数 —— **不要传 100**。
 *
 * 实测（周杰伦 `336` / 张学友 `896` 都验过）：`rn=100` 时服务端把自己的 `rn`
 * 改成 `10` 并只回 10 条，`total` 仍然正确 —— 静默降级，不报错。
 * `rn=50` / `rn=99` 都正常，取 50 既避开这个坑又与默认 `limit` 对齐。
 */
export const KW_ARTIST_ALBUM_PAGE_SIZE = 50;

/** 歌手专辑列表翻页硬上限：超过就停，防「`total` 与实际条数不符」时空转 */
export const KW_ARTIST_ALBUM_MAX_PAGES = 4;

/**
 * 歌手头像基地址兜底。
 *
 * 搜索接口会把基地址放在顶层 `BASEPICPATH`（实测 `http://img1.kuwo.cn/star/starheads/`），
 * 万一哪天它缺了，用这个常量兜住（同一 host，路径段一致）。
 */
export const KW_ARTIST_HEAD_BASE = "https://img1.kuwo.cn/star/starheads/";

/**
 * 专辑封面基地址（用于 `web_albumpic_short` / `pic` 这类**相对路径**）。
 *
 * 实测 `https://img1.kuwo.cn/star/albumcover/120/s3s94/93/211513640.jpg` = 200，
 * 与 `pic120` 给的 `http://img2.kuwo.cn/star/albumcover/120/s3s94/93/211513640.jpg` 同一路径。
 */
export const KW_ALBUM_COVER_BASE = "https://img1.kuwo.cn/star/albumcover/";

/** 专辑 / 歌单搜索：缺省条数（与歌曲搜索的 30 保持一致） */
export const KW_BRIEF_SEARCH_DEFAULT_LIMIT = 30;

/**
 * **歌曲**搜索单页条数（`ft=music` 的 `rn`）。
 *
 * 实测 `rn=100` 正常（`SHOW=100`，`TOTAL` 不变）；再往上没实测过，不赌
 * —— 酷我的 `artist2album` 就有「`rn` 超限被静默降级成 10」的先例。
 */
export const KW_SEARCH_PAGE_SIZE = 100;
/**
 * 专辑 / 歌单搜索：单页**上限 100**。
 *
 * 实测（2026-11，`search.kuwo.cn/r.s`，`ft=album` / `ft=playlist`）：
 * `rn=100/200/300/500/1000` **都按请求条数返回**（用 `all=love` 验的：
 * `rn=500` 返回 350 条 = 该词命中上限），**没有** `ft=artist` / `artist2album`
 * 那种「`rn` 超限被静默降级成 10 条」的坑。
 *
 * 仍然钳到 100 的理由：单页越大越容易触发风控，而且搜索页一屏用不了 100 条。
 */
export const KW_BRIEF_SEARCH_MAX_LIMIT = 100;

/** `musiclist` 里的单曲（字段按实测响应） */
interface IKwSong {
    id?: string | number;
    name?: string;
    artist?: string;
    album?: string;
    albumid?: string | number;
    albumpic?: string;
    duration?: string | number;
    /// 其它字段（pay/bitSwitch/…）本适配器不消费，保留原始对象供上层
    [key: string]: unknown;
}

/** `pl.svc` 响应 */
interface IKwListResponse {
    title?: string;
    info?: string;
    total?: number;
    musiclist?: IKwSong[];
    /** 失败时的业务提示（实测正常响应里没有） */
    msg?: string;
    /** 业务状态码（实测正常响应里没有） */
    code?: string | number;
}

/**
 * 榜单列表页（**SSR 页面，没有 JSON 接口**）。
 *
 * 与歌单广场的 WAPI 不同：酷我的榜单列表只有这个 Nuxt 服务端渲染页，
 * 榜单数据以 `__NUXT__=(function(a,b,…){return {...}})(...)` 的形式内联在 HTML 里。
 */
const KW_RANKLIST_URL = "https://m.kuwo.cn/newh5app/ranklist";

/** 榜单详情（`bang/bang/musicList`）接口根地址 */
const KW_BANG_API = "https://m.kuwo.cn/newh5app/wapi/api/www/bang/bang/musicList";

/**
 * 评论接口根地址 —— **独立域 `comment.kuwo.cn`**。
 *
 * ⚠️ 不要试图走 `m.kuwo.cn/newh5app/wapi/comment/*` 或 `/api/www/*`：实测**全 404**。
 * 酷我的评论服务是单独一个老 CGI（`com.s`），参数是 `type=get_comment&f=web` 这套，
 * 与站内 WAPI 完全是两套东西。
 */
const KW_COMMENT_API = "https://comment.kuwo.cn/com.s";

/** 评论一页的缺省条数（与渲染层「评论」面板的 `COMMENT_PAGE_SIZE` 对齐） */
export const KW_COMMENT_PAGE_SIZE = 20;

/**
 * 评论单页**硬上限 30**。
 *
 * 实测 `rows=30` → 回 30 条（`pageSize:30`）；`rows=31` → 仍回 30 条（`pageSize` 被改成 30）。
 * 也就是说平台会自己钳，但钳完的分页账（`totalPage = total / pageSize`）是按它自己的
 * 口径算的，我们按同一个数走就不会错位，所以这里显式钳死。
 */
export const KW_COMMENT_MAX_PAGE_SIZE = 30;

/**
 * 评论正文里的**表情占位符**（`[发火]` / `[大哭]` 这类）。
 *
 * 实测酷我的 `msg` 形如 `晴天[发火]`、`[大哭]`——表情以「方括号包中文名」出现。
 * UI 不渲染表情图，原样显示是噪音，所以在适配器内抹掉占位符、保留文字。
 */
const KW_EMOTICON_PATTERN = /\[[^[\]\s<>]{1,16}\]/g;

/**
 * 「长得像标签」的片段（`<img src="...">` / `<br>` / `</a>`）。
 *
 * 刻意不用 `<[^>]*>` 一刀切：`3<5` / `a>b` 这种正文会被误吃。
 */
const KW_TAG_PATTERN = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/gi;

/**
 * 酷我评论时间的格式：`"YYYY-MM-DD HH:mm:ss"`。
 *
 * ⚠️ 是**不带时区的裸字符串**，且是**北京时间（UTC+8）**。解析时必须固定 -8 小时再取
 * `Date.UTC`，否则非 UTC+8 的机器上「3 小时前」会算成「11 小时前」甚至跨天。
 */
const KW_TIME_PATTERN = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/;

/** 酷我评论时区固定偏移（毫秒） */
const KW_PLATFORM_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 榜单详情单页条数：**`rn` 上限 30**。
 *
 * 实测传 50 / 100 直接返回 `code:-1`（不是「截断到 30」，是报错），所以只能 30/页；
 * 榜单共 50/100/300 首不等 → 适配器内部必须翻页。
 */
export const KW_TOPLIST_PAGE_SIZE = 30;

/** 榜单详情翻页硬上限（30 × 10 = 300 首，覆盖最长的 TOP300 榜）：防空转 */
export const KW_TOPLIST_MAX_PAGES = 10;

/** `__NUXT__` 里一个榜单块的起始标记（一个榜单 = 一段 `{sourceid:"…"}`） */
const KW_NUXT_BLOCK_MARKER = "{sourceid:\"";

/** `music_list` 标记：榜单块的字段区与曲目区在这里分界 */
const KW_NUXT_MUSIC_LIST_MARKER = "music_list:";

/** 单曲（`bang/bang/musicList` 的 `musicList[]`，字段与歌单 `musiclist` 基本一致） */
interface IKwToplistSong extends IKwSong {
    /** 数字歌曲 id（**不是** `id`，歌单那边才叫 `id`） */
    rid?: string | number;
    /** 封面（与 `albumpic` 同源，`albumpic` 缺失时兜底） */
    pic?: string;
}

/** `bang/bang/musicList` 响应 */
interface IKwToplistDetailResponse {
    code?: number;
    msg?: string;
    data?: {
        /** 榜单曲目总数（**数字**，如热歌榜 300） */
        num?: number | string;
        /** 榜单封面 */
        img?: string;
        /** 发布时间 */
        pub?: string;
        musicList?: IKwToplistSong[];
    };
}

/**
 * 酷我评论的一条（`comment.kuwo.cn/com.s` 的 `rows[]`）。
 *
 * 实测字段：`{ id, msg, time("YYYY-MM-DD HH:mm:ss"), like_num("0"), u_name, u_pic }`。
 * ⚠️ `like_num` 是**字符串**，`time` 是**裸时间字符串**（不是时间戳），都要单独归一。
 */
interface IKwCommentRow {
    id?: string | number;
    /** 正文（含 `[表情]` 占位符，见 `KW_EMOTICON_PATTERN`） */
    msg?: string;
    /** `"YYYY-MM-DD HH:mm:ss"`（北京时间，见 `KW_TIME_PATTERN`） */
    time?: string | number;
    /** 点赞数（**字符串**，如 `"0"`） */
    like_num?: string | number;
    u_name?: string;
    u_pic?: string;
}

/**
 * 评论接口响应 —— ⚠️ **两种形状都必须兼容**（实测 2026-11）。
 *
 * 1. 正常（有评论，或页码在范围内）：
 *    `{ result:"ok", rows:[…], total:24408, totalPage:814, currentPage:1, pageSize:30 }`
 * 2. **空结果**（0 评论 **或** 页码超出 `totalPage`）：
 *    `{ result:"ok", data:{ info:[], total:"0" } }` —— 没有 `rows` / `totalPage`，
 *    而且 `total` 是**字符串 `"0"`**。
 *
 * 按形状 1 写死的话，冷门歌（`sid=436993420`）会直接解析崩（`undefined.map`），
 * 而这是「正常的空结果」，不是错误 —— 所以必须两种都吃。
 */
interface IKwCommentsResponse {
    result?: string;
    rows?: IKwCommentRow[] | null;
    /** 数字（正常形状） */
    total?: string | number;
    totalPage?: string | number;
    currentPage?: string | number;
    pageSize?: string | number;
    /** 空结果时才有：`{ info: [], total: "0" }` */
    data?: { info?: IKwCommentRow[] | null; total?: string | number } | null;
}

/**
 * 还原 Nuxt 载荷里的字符串字面量。
 *
 * Nuxt 把 `/` 转义成 `\u002F`（`https:\u002F\u002Fh5static.kuwo.cn\u002F…`），
 * 不还原就是一串不能用的地址。顺手还原 `\"` 与 `\\`，避免引号把后面的字段吃掉。
 *
 * @param value 载荷里的原始字符串（已去掉外层引号）
 */
function unescapeNuxtString(value: string): string {
    return value
        .replace(/\\u002F/gi, "/")
        .replace(/\\"/g, "\"")
        .replace(/\\\\/g, "\\");
}

/**
 * 从榜单块里读一个**字符串**字段。
 *
 * 为什么不写死整段顺序正则：实测**字段顺序不固定** ——
 * 官方组是 `source,pub,pic`，特色组是 `source,pic,pub`（`name`/`id`/`intro` 的
 * 相对位置也会变）。所以只按「`,key:"` 或块首」定位单个字段。
 *
 * @param head 榜单块的字段区（已切掉 `music_list`）
 * @param key 字段名（`name` / `id` / `pic` / `intro`）
 */
function readNuxtString(head: string, key: string): string | undefined {
    const matched = new RegExp(`(?:^|,)${key}:"((?:[^"\\\\]|\\\\.)*)"`).exec(head);
    return matched && matched[1] != null ? unescapeNuxtString(matched[1]) : undefined;
}

/**
 * 封面归一：`\u002F` 已还原，这里只补协议。
 *
 * @param url 原始地址（可能是 `//host/x.png` 或 `http://…`）
 */
function normalizeToplistCover(url?: string | null): string | undefined {
    const text = typeof url === "string" ? url.trim() : "";
    if (!text) {
        return undefined;
    }
    if (text.startsWith("//")) {
        return `https:${text}`;
    }
    return toHttps(text);
}

/**
 * 解析榜单列表页的 SSR 载荷 → 榜单摘要列表。
 *
 * ## 为什么这样切
 *
 * 1. 页面里的 `__NUXT__` 是「函数 + 返回值」的混合串（`(function(a,b,…){return {...}})(…)`），
 *    **不是 JSON**：字段值是变量引用（`source:f` / `pub:g`），`JSON.parse` 直接失败。
 *    硬要还原就得实现一个 JS 解释器，不值得；
 * 2. 真正要的只有 5 个字符串字段，所以按 `{sourceid:"` 切块、块内单字段正则取值
 *    —— 已用真实页面验证 **22/22 命中**；
 * 3. ⚠️ **必须先切掉 `music_list:` 之后的曲目区**：曲目对象里也有 `name` / `id`
 *    （`{id:651621673,name:w,…}`），不切就会串字段（榜单名被换成某首歌的字段）。
 *
 * 对外**只返回扁平列表**（按页面顺序）：页面里其实分了「官方 / 特色 / 场景」三组，
 * 但契约里 `getToplists()` 没有分组维度，硬塞组信息只会让调用方多一套无用的分支。
 *
 * @param html 榜单页 HTML
 * @returns 榜单摘要列表（解析不出时为空数组，不抛错）
 */
export function parseKwToplistPage(html: string): IRemoteSheet[] {
    const text = typeof html === "string" ? html : "";
    if (!text) {
        return [];
    }
    // 只在 `__NUXT__` 之后切块：前面的 <head>/<script> 里也有 `{`，没必要全页扫
    const nuxtIndex = text.indexOf("__NUXT__");
    const body = nuxtIndex >= 0 ? text.slice(nuxtIndex) : text;
    const blocks = body.split(KW_NUXT_BLOCK_MARKER);
    if (blocks.length <= 1) {
        return [];
    }

    const seen = new Set<string>();
    const sheets: IRemoteSheet[] = [];
    for (const block of blocks.slice(1)) {
        const cutIndex = block.indexOf(KW_NUXT_MUSIC_LIST_MARKER);
        const head = cutIndex >= 0 ? block.slice(0, cutIndex) : block;
        // 切块时 `{sourceid:"` 已被吃掉，块首就是 sourceid 的值
        const sourceId = (/^(\d+)/.exec(block)?.[1] ?? "").trim();
        const title = readNuxtString(head, "name")?.trim() ?? "";
        if (!sourceId || !title || seen.has(sourceId)) {
            continue;
        }
        seen.add(sourceId);
        sheets.push({
            platform: "kw",
            // ⚠️ 详情接口要的是 **sourceid**（16 / 93 / 17…），不是同项的 `id`（489927…）
            id: sourceId,
            title,
            artwork: normalizeToplistCover(readNuxtString(head, "pic")),
            description: readNuxtString(head, "intro")?.trim() || undefined,
            declaredTotal: 0,
            songCount: 0,
            degraded: false,
            songs: [],
        });
    }
    return sheets;
}

/** 默认请求实现（`platformRequest` 薄包装，便于单测替换） */
const defaultRequest: AdapterRequest = async (options) => {
    const response = await platformRequest<unknown>({
        platform: options.platform,
        url: options.url,
        method: options.method,
        params: options.params,
        body: options.body,
        parse: options.parse,
        timeoutMs: options.timeoutMs,
        dedupeKey: options.dedupeKey,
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

/**
 * `http://` 图片升级成 `https://`（酷我返回的是 http，页面在 https 下会混合内容拦截）。
 *
 * @param url 原始地址
 * @returns https 地址；空值返回 undefined
 */
function toHttps(url: unknown): string | undefined {
    const text = typeof url === "string" ? url.trim() : "";
    if (!text) {
        return undefined;
    }
    return text.replace(/^http:\/\//i, "https://");
}

/**
 * 把 `musiclist` 里的一首歌映射成 `IRemoteSong`。
 *
 * @param song 原始歌曲
 * @returns 统一歌曲（平台 kw、id = rid）
 */
function mapSong(song: IKwSong): IRemoteSong | null {
    const id = song?.id != null ? String(song.id) : "";
    const title = typeof song?.name === "string" ? song.name.trim() : "";
    if (!id || !title) {
        return null;
    }
    const artist = typeof song?.artist === "string" ? song.artist.trim() : "";
    // 酷我多歌手用 `&` 连接（如「周杰伦&费玉清」）
    const artists = artist
        .split(/[&/]/)
        .map((item) => item.trim())
        .filter(Boolean);

    return {
        platform: "kw",
        id,
        title,
        artist,
        artists: artists.length > 0 ? artists : undefined,
        // `duration` 是**秒**的字符串
        duration: Number(song.duration) > 0 ? Math.round(Number(song.duration)) : 0,
        album: typeof song?.album === "string" && song.album.trim() ? song.album.trim() : undefined,
        albumId: song?.albumid != null ? String(song.albumid) : undefined,
        artwork: toHttps(song?.albumpic),
        // 原始对象保留（取址/歌词可能要用 rid、pay 等字段）
        $raw: song,
    };
}

/**
 * `artist2music` / `albuminfo` 里的单曲。
 *
 * 两个接口共用一套「扁平大对象」，但**字段名有差异**（见文件头「坑 5」）：
 * - 歌曲 id：`MUSICRID` / `musicrid` / `id` / `rid` 四选一；
 * - 专辑 id：`albumid`（小写）或 `albumId`（驼峰，`albuminfo` 用这个）；
 * - 封面：`albumpic`（绝对） / `web_albumpic_short`（相对） / `pic120`（绝对） /
 *   `img`（绝对，但常是 MV 截图，优先级最低）。
 */
interface IKwCatalogSong extends IKwSong {
    /** 数字歌曲 id（部分接口带 `MUSIC_` 前缀，需剥掉） */
    MUSICRID?: string | number;
    /** 数字歌曲 id（`artist2music` / `albuminfo` 的写法，实测**无前缀**） */
    musicrid?: string | number;
    /** 数字歌曲 id（榜单接口的写法） */
    rid?: string | number;
    /** 专辑 id 的驼峰写法（`albuminfo`） */
    albumId?: string | number;
    /** 专辑封面**相对路径**（如 `120/s3s94/93/211513640.jpg`），需拼基地址 */
    web_albumpic_short?: string;
    /** 专辑封面绝对地址（`albuminfo`） */
    pic120?: string;
}

/** `ft=artist`（搜歌手）响应 */
interface IKwArtistSearchResponse {
    /** 命中总数（**字符串**） */
    TOTAL?: string | number;
    /** 本页返回条数（**字符串**） */
    SHOW?: string | number;
    /** 关键词命中数（实测与 `TOTAL` 相同） */
    HIT?: string | number;
    /** 歌手头像基地址，如 `http://img1.kuwo.cn/star/starheads/` */
    BASEPICPATH?: string;
    /** 歌手列表 */
    abslist?: IKwArtistSearchItem[];
}

/** 搜索接口里的一位歌手 */
interface IKwArtistSearchItem {
    /** 数字歌手 id（如 `336`）→ `IRemoteArtistBrief.id` */
    ARTISTID?: string | number;
    /** 中文名 */
    ARTIST?: string;
    /** 外文名（实测**常为空串**，真正的外文名在 `AARTIST` 里） */
    FARTIST?: string;
    /** 外文名（`Jay&nbsp;Chou` / `JJ&nbsp;Lin`） */
    AARTIST?: string;
    /** 头像**相对路径**（如 `240/s4s56/58/291211030.jpg`），需拼 `BASEPICPATH` */
    PICPATH?: string;
    SONGNUM?: string | number;
    ALBUMNUM?: string | number;
    /** 简介（**只有搜索接口有**，带 `&nbsp;` 与 HTML 实体） */
    desc?: string;
    [key: string]: unknown;
}

/** `stype=artist2music`（歌手歌曲）响应 */
interface IKwArtistSongsResponse {
    /** 歌手名（**唯一能从该接口拿到的歌手信息**） */
    artist?: string;
    musiclist?: IKwCatalogSong[];
    /** 回显的页码（**0-based**） */
    pn?: string | number;
    /** 本页实际返回条数（字符串） */
    return?: string | number;
    /** 该歌手歌曲总数（字符串） */
    total?: string | number;
}

/** `stype=albuminfo`（专辑详情）响应 */
interface IKwAlbumResponse {
    albumid?: string | number;
    id?: string | number;
    /** 专辑名（**实测专辑名在这里**，`falbum` / `title` 都是空串） */
    name?: string;
    /** 专辑名的外文写法（实测为空串） */
    falbum?: string;
    /** 专辑名的另一个字段（实测为空串） */
    title?: string;
    /** 歌手名（带 `&nbsp;`） */
    artist?: string;
    artistid?: string | number;
    /** 外文歌手名（实测与 `artist` 相同） */
    fartist?: string;
    /** 外文歌手名（`Jay&nbsp;Chou`） */
    aartist?: string;
    /** 唱片公司 */
    company?: string;
    /** 封面（**已是 https**，优先用它） */
    hts_img?: string;
    /** 封面（http） */
    img?: string;
    /** 封面相对路径 */
    pic?: string;
    /** 专辑简介（实测长文本，也可能为空串） */
    info?: string;
    /** 发行日期（`2003-07-31`）—— 这是本接口里**唯一**的日期字段 */
    pub?: string;
    /** 语种（`普通话`） */
    lang?: string;
    /** 曲目数（字符串） */
    songnum?: string | number;
    musiclist?: IKwCatalogSong[];
}

/** 判「普通对象」（排除 null / 数组 / 原始值） */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `stype=artist2album&ft=album`（歌手专辑列表）响应。
 *
 * ⚠️ 与歌曲类接口的字段命名**完全不同**（全小写、无驼峰）：
 * 专辑数组在 `albumlist`（不是 `musiclist`），`total` 是**专辑数**。
 * 无效 artistid 时实测只回 `{'SHOW':'0','abslist':[],'pn':'0','rn':'50','total':'0'}`
 * —— **连 `albumlist` 键都没有**，所以这里必须允许它缺失。
 */
interface IKwArtistAlbumsResponse {
    /** 该歌手的专辑总数（字符串） */
    total?: string | number;
    /** 本页返回条数（字符串） */
    SHOW?: string | number;
    /** 回显的页码（**0-based**，与请求的 `pn` 一致） */
    pn?: string | number;
    /** 回显的单页条数（字符串；传 100 会被改写成 10，见文件头「坑 7」） */
    rn?: string | number;
    /** 专辑列表（无效 id 时**整个键都不出现**） */
    albumlist?: IKwArtistAlbumItem[];
}

/**
 * `ft=album`（**专辑搜索**）响应。
 *
 * 实测（`all=周杰伦&pn=0&rn=30`，2026-11）：
 * `{'SHOW':'30','UK':'…','albumlist':[30 条],'pn':'0','rn':'30','total':'103'}`。
 *
 * ⚠️ 三个「和别的接口不一样」的地方，别按直觉写：
 * 1. 列表在 **`albumlist`**，**不是** `abslist`（歌单搜索才是 `abslist`）；
 * 2. 命中总数在**小写 `total`**（字符串），而歌单搜索是大写 `TOTAL`；
 * 3. **空结果的响应结构会变**：`all=zzzzzzqqqq` 返回
 *    `{'pn':'0','rn':'30','total':'0','SHOW':'0','BASEPICPATH':'…','abslist':[]}`
 *    —— `albumlist` **键直接消失**，反而多出一个空的 `abslist`。
 *    所以只能读 `albumlist`（缺失即空），**不能**退回去读 `abslist`，
 *    否则「搜不到专辑」会莫名其妙变成「搜到一堆歌单」。
 */
interface IKwAlbumSearchResponse {
    /** 命中总数（**字符串**，小写 key） */
    total?: string | number;
    /** 本页返回条数（字符串） */
    SHOW?: string | number;
    /** 回显的页码（**0-based**，字符串） */
    pn?: string | number;
    /** 回显的单页条数（字符串） */
    rn?: string | number;
    /** 专辑列表（**空结果时整个键不出现**） */
    albumlist?: IKwArtistAlbumItem[] | null;
    /** 空结果时才会出现（且恒为空数组）—— 见上方说明，**不要**当专辑列表读 */
    abslist?: IKwArtistSearchItem[] | null;
}

/**
 * `ft=playlist`（**歌单搜索**）的一条。
 *
 * 实测（`all=周杰伦&pn=0&rn=30`，2026-11）：
 * `{'playlistid':'2867496601','name':'终于等到周杰伦…','nickname':'第一天',
 *   'hts_pic':'https://img1.kuwo.cn/star/userpl2015/…_700.jpg',
 *   'pic':'http://img1.kwcdn.kuwo.cn/…_240.jpg','songnum':'177','playcnt':'5669974',
 *   'intro':'…','tags':'华语;流行;90年代','sltype':'1'}`
 *
 * ⚠️ 字段名全是小写、无驼峰（与 `ft=artist` 的 `ARTISTID` / `ARTIST` 全大写**完全相反**）。
 * ⚠️ `playcnt` / `songnum` 是**字符串**，要转数字。
 * ⚠️ `pic` 是 http 的 `kwcdn` 域，`hts_pic` 才是 https —— 优先用后者。
 */
interface IKwSheetSearchItem {
    /** 歌单 id（字符串）→ `IRemoteSheetBrief.id` */
    playlistid?: string | number;
    name?: string;
    /** 创建者昵称 */
    nickname?: string;
    /** 封面（已是 https） */
    hts_pic?: string;
    /** 封面（http，`kwcdn` 域） */
    pic?: string;
    /** 曲目数（字符串） */
    songnum?: string | number;
    /** 播放量（字符串） */
    playcnt?: string | number;
    /** 简介 */
    intro?: string;
    /** 标签（`华语;流行`） */
    tags?: string;
    [key: string]: unknown;
}

/**
 * `ft=playlist`（歌单搜索）响应。
 *
 * 实测：`{'ARTISTPIC':'','HIT':'142','PN':'0','RN':'30','SHOW':'30',
 * 'TOTAL':'142','abslist':[30 条]}`；空结果是
 * `{'HIT':'0','PN':'0','RN':'30','SHOW':'0','TOTAL':'0','abslist':[]}`
 * —— **结构不变**（这点比专辑搜索友好），`abslist` 恒存在。
 */
interface IKwSheetSearchResponse {
    /** 命中总数（**大写 key**，字符串） */
    TOTAL?: string | number;
    /** 本页返回条数（字符串） */
    SHOW?: string | number;
    /** 回显的页码（**0-based**） */
    PN?: string | number;
    /** 回显的单页条数 */
    RN?: string | number;
    abslist?: IKwSheetSearchItem[] | null;
}

/**
 * `artist2album` 里的一张专辑。
 *
 * 字段实测（周杰伦 `artistid=336`）：
 * - 专辑 id：`albumid` 与 `id` **都有且相同**（如 `1293`），两个都读、取到就用，
 *   不赌哪一个将来会被砍；
 * - 专辑名在 **`name`**（`title` 恒为空串）。`falbum` 在这里**偶尔有值**
 *   （《七里香》= `Common&nbsp;Jasmine&nbsp;Orange`），但 `albuminfo` 的 `falbum`
 *   恒为空 —— 所以 `falbum` 只能当**外文名兜底**，绝不能当主名字；
 * - 发行日期在 **`pub`**（`2003-07-31`），本接口同样没有 `pubdate` / `releasedate`；
 * - 封面：`hts_img` **已是 https**（优先），`img` 是 `*.sycdn.kuwo.cn` 的 http 死链，
 *   `pic` 是相对路径；
 * - 曲目数在 `musiccnt`（字符串）；
 * - `artistpic` 是**歌手头像**，不是专辑封面，别拿去当 `artwork`。
 */
interface IKwArtistAlbumItem {
    albumid?: string | number;
    id?: string | number;
    /** 专辑名（**主字段**） */
    name?: string;
    /** 外文专辑名（实测多为空串） */
    falbum?: string;
    /** 另一个专辑名字段（实测恒为空串） */
    title?: string;
    artist?: string;
    artistid?: string | number;
    /** 外文歌手名（实测与 `artist` 相同） */
    fartist?: string;
    aartist?: string;
    /** 唱片公司 */
    company?: string;
    /** 发行日期（`2003-07-31`）—— 本接口唯一的日期字段 */
    pub?: string;
    /** 封面（已是 https） */
    hts_img?: string;
    /** 封面（`*.sycdn.kuwo.cn`，http-only） */
    img?: string;
    /** 封面相对路径 */
    pic?: string;
    /** 专辑简介（HTML 片段，带 `&lt;br&gt;` 与 `&nbsp;`） */
    info?: string;
    /** 曲目数（字符串） */
    musiccnt?: string | number;
    /** 专辑类型（`专辑` / `EP` / `单曲`…） */
    startype?: string;
    /** 语种（`普通话`） */
    lang?: string;
    [key: string]: unknown;
}

/** HTML 实体表（酷我的文本字段里出现过的都在这里） */
const KW_HTML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
    nbsp: " ",
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
    ensp: " ",
    emsp: " ",
    thinsp: " ",
});

/**
 * 还原酷我文本里的 HTML 实体与**双重转义的 `\uXXXX`**。
 *
 * ## 为什么必须做
 * 酷我把歌手名 / 歌名 / 简介里的空格全部写成 `&nbsp;`：
 * - 歌手名：`Guns&nbsp;N&apos;&nbsp;Roses`
 * - 歌名：`一开始&nbsp;(Demo)`
 * - 简介：整段 `&nbsp;` + `&quot;`
 *
 * 不还原的话 UI 上就是一堆 `&nbsp;` 字面量，而且「按歌手名匹配」永远匹配不上。
 *
 * ## 坑：`&` 会被**双重转义**成 `\\u0026`
 * 实测搜 `Beyond` 时，`ARTIST` / `desc` 里出现：
 * ```
 * 'Beyond&nbsp;\\\\u0026&nbsp;影视原声'   ← 响应原文（4 个反斜杠）
 * ```
 * 这是「先被 JSON 转义一次、再被平台转义一次」的结果：解析后拿到的是
 * `Beyond&nbsp;\\u0026&nbsp;影视原声`（2 个反斜杠），真正的意图是 `Beyond & 影视原声`。
 * 只解 HTML 实体的话，UI 上会显示成 `Beyond \u0026 影视原声` 这种鬼东西。
 * 所以这里额外用 `\\+uXXXX`（**一个或多个**反斜杠 + `u` + 4 位十六进制）兜一层，
 * 一次吃到干净字符 —— 用 `\\+` 而不是 `\\` 就是为了同时兼容单转义与双重转义。
 *
 * ## 实现要点
 * HTML 实体走**单次正则扫描**（不是多次 `replace` 串联）：串联时 `&amp;nbsp;` 这类
 * 双重转义会被解成 `&nbsp;`（字面量）还是空格，取决于替换顺序，容易出现
 * 「改一处坏一处」。单遍替换的语义是确定的一层解码，可预测。
 * `\uXXXX` 的还原放在实体还原**之后**：否则还原出来的 `&` 会被实体扫描再啃一遍。
 *
 * @param value 原始文本（可能是 undefined / null / 非字符串）
 * @returns 解码后的文本（已 trim；非字符串返回空串）
 */
function decodeKwText(value: unknown): string {
    const text = typeof value === "string" ? value : "";
    if (!text) {
        return "";
    }
    return text
        .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, entity: string) => {
            const lower = entity.toLowerCase();
            if (lower.startsWith("#x")) {
                const code = Number.parseInt(lower.slice(2), 16);
                return Number.isFinite(code) && code > 0 && code <= 0x10ffff
                    ? String.fromCodePoint(code)
                    : whole;
            }
            if (lower.startsWith("#")) {
                const code = Number.parseInt(lower.slice(1), 10);
                return Number.isFinite(code) && code > 0 && code <= 0x10ffff
                    ? String.fromCodePoint(code)
                    : whole;
            }
            return KW_HTML_ENTITIES[lower] ?? whole;
        })
        .replace(/\\+u([0-9a-fA-F]{4})/g, (whole, hex: string) => {
            const code = Number.parseInt(hex, 16);
            return Number.isFinite(code) && code > 0 ? String.fromCharCode(code) : whole;
        })
        .trim();
}

/**
 * 解析酷我的**单引号 JSON**（`r.s` 系列接口）。
 *
 * ## 响应长什么样
 * ```
 * {'artist':'周杰伦','musiclist':[{'name':'晴天',…}],'total':'1708'}
 * ```
 * key 与字符串值都用 `'` 包裹 —— 这不是 JSON，`JSON.parse` 直接抛。
 *
 * ## 为什么「全量 `'` → `"`」是安全的
 * 实测（`all=Guns N' Roses`）服务端会把字符串值里的撇号转成 HTML 实体 `&apos;`，
 * 响应里**不出现**裸 `'`，也不出现 `\'`。所以直接替换不会破坏内容。
 *
 * 但为了不把结论写死在一个假设上：替换前先把 `\'` 换成占位符，替换后还原成 `'`
 * （JSON 的双引号字符串里裸 `'` 是合法的）。这样即使将来服务端改成 `\'` 转义，
 * 解析依然正确。
 *
 * @param text 响应原文
 * @returns 解析出的对象；解析不出（空串 / 结构不是对象 / 语法错误）返回 `null`，**不抛错**
 */
export function parseLooseKwJson(text: string): Record<string, unknown> | null {
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) {
        return null;
    }

    // 1. 先按合法 JSON 试一次 —— 万一平台哪天改成标准 JSON，这里零成本命中
    try {
        const strict = JSON.parse(trimmed) as unknown;
        if (isRecord(strict)) {
            return strict;
        }
    } catch {
        // 落到单引号兼容分支
    }

    // 2. 保护 `\'`，再把作为**分隔符**的单引号换成双引号
    const APOS_PLACEHOLDER = "\u0000kw-escaped-apos\u0000";
    const prepared = trimmed
        .split("\\'")
        .join(APOS_PLACEHOLDER)
        .replace(/'/g, "\"")
        .split(APOS_PLACEHOLDER)
        .join("'");

    try {
        const parsed = JSON.parse(prepared) as unknown;
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * 从一次响应里取出负载对象。
 *
 * 默认会走 `parse: "text"`（必须如此：`r.s` 的响应不是 JSON，用 `parse: "json"`
 * 会在 `platformRequest` 内部直接抛 `PlatformHttpError(kind=parse)`，连原始文本都拿不到）。
 * 但单测注入的桩可能直接给对象，所以这里两种形态都吃。
 *
 * @param response 请求结果
 */
function loosePayloadOf(response: IAdapterResponse<unknown>): Record<string, unknown> | null {
    if (isRecord(response?.data)) {
        return response.data;
    }
    const text =
        typeof response?.data === "string"
            ? response.data
            : typeof response?.rawText === "string"
                ? response.rawText
                : "";
    return parseLooseKwJson(text);
}

/**
 * 酷我图片地址归一：`http` → `https`，并把**不支持 https 的 `sycdn` 域名**换掉。
 *
 * ## 为什么不能只换协议
 * `*.sycdn.kuwo.cn` 没有可用的 HTTPS 证书（curl 直接 000），
 * 但同一路径在 `*.kuwo.cn` 上是 200 —— 两张域名指向同一套 CDN。
 * 所以 `https://img1.sycdn.kuwo.cn/x.jpg` 是死链，必须改写成
 * `https://img1.kuwo.cn/x.jpg`。
 *
 * @param url 原始地址（可能是 `//host/x.jpg` / `http://` / 相对路径）
 * @returns https 绝对地址；空值返回 undefined
 */
function toKwImage(url: unknown): string | undefined {
    const text = typeof url === "string" ? url.trim() : "";
    if (!text) {
        return undefined;
    }
    const absolute = text.startsWith("//") ? `https:${text}` : text;
    return absolute
        .replace(/^http:\/\//i, "https://")
        .replace(/\.sycdn\.kuwo\.cn/gi, ".kuwo.cn");
}

/**
 * 把「基地址 + 相对路径」拼成图片地址（相对路径原样拼，绝对地址原样归一）。
 *
 * @param base 基地址（**应带结尾 `/`**，如 `https://img1.kuwo.cn/star/starheads/`）
 * @param path 相对路径（如 `240/s4s56/58/291211030.jpg`）或绝对地址
 * @returns https 地址；`path` 为空返回 undefined
 */
function joinKwAsset(base: string, path: unknown): string | undefined {
    const text = typeof path === "string" ? path.trim() : "";
    if (!text) {
        return undefined;
    }
    if (/^(?:https?:)?\/\//i.test(text)) {
        return toKwImage(text);
    }
    const prefix = base.endsWith("/") ? base : `${base}/`;
    return toKwImage(`${prefix}${text.replace(/^\/+/, "")}`);
}

/**
 * 读歌曲 id：`musicrid` → `MUSICRID` → `id` → `rid`，并剥掉 `MUSIC_` / `MP3_` / `MKV_` 前缀。
 *
 * `artist2music` 给的是裸数字（`228908`），歌单/榜单给的是 `MUSIC_1234567` 或 `rid`，
 * 所以这里必须四个字段都试一遍再统一化。
 *
 * @param raw 原始单曲
 * @returns 数字 id 字符串；拿不到返回空串
 */
function readKwSongId(raw: IKwCatalogSong): string {
    const candidates: unknown[] = [raw?.musicrid, raw?.MUSICRID, raw?.id, raw?.rid];
    for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) {
            continue;
        }
        const text = String(candidate).trim();
        if (!text) {
            continue;
        }
        return text.replace(/^(?:MUSIC_|MP3_|MKV_)/i, "");
    }
    return "";
}

/**
 * 读专辑封面：优先 `web_albumpic_short`（专辑封面），其次 `pic120`，最后 `albumpic` / `img`。
 *
 * ⚠️ `img` 放最后：`artist2music` 里的 `img` 实测是 **MV 截图**
 * （`img3.sycdn.kuwo.cn/wmvpic/…`），当封面用会显示成一张奇怪的剧照。
 *
 * @param raw 原始单曲
 */
function pickKwSongCover(raw: IKwCatalogSong): string | undefined {
    const short = typeof raw?.web_albumpic_short === "string" ? raw.web_albumpic_short.trim() : "";
    if (short) {
        return joinKwAsset(KW_ALBUM_COVER_BASE, short);
    }
    return toKwImage(raw?.pic120) ?? toKwImage(raw?.albumpic) ?? toKwImage(raw?.img);
}

/**
 * `artist2music` / `albuminfo` 的单曲 → `IKwSong`（喂给 `mapSong` 的中间形态）。
 *
 * 只做「字段名归一 + 文本实体还原 + 封面地址还原」三件事，
 * 真正的 `IRemoteSong` 映射仍然复用 `mapSong()` —— 避免出现第二套歌曲映射逻辑。
 * **原始对象整份摊平进来**（`...raw`），`$raw` 里因此保留了 `MINFO` / `formats` /
 * `payInfo` 等取址要用的字段。
 *
 * @param raw 原始单曲
 */
function toKwSongShape(raw: IKwCatalogSong): IKwSong {
    const albumId = raw?.albumid ?? raw?.albumId;
    return {
        ...raw,
        id: readKwSongId(raw),
        name: decodeKwText(raw?.name ?? raw?.songname),
        artist: decodeKwText(raw?.artist),
        album: decodeKwText(raw?.album),
        albumid: albumId != null ? String(albumId) : undefined,
        albumpic: pickKwSongCover(raw),
        // `duration` 是**秒**（字符串或数字），原样交给 `mapSong` 做 `Number()` 归一
        duration:
            typeof raw?.duration === "string" || typeof raw?.duration === "number"
                ? raw.duration
                : undefined,
    };
}

/**
 * 把一批 `artist2music` / `albuminfo` 单曲映射成 `IRemoteSong`（按 id 去重）。
 *
 * @param rawList 原始列表
 * @returns 统一歌曲列表（无 id / 无歌名的条目被丢弃）
 */
function mapCatalogSongs(rawList: IKwCatalogSong[] | undefined): IRemoteSong[] {
    const list = Array.isArray(rawList) ? rawList : [];
    const seen = new Set<string>();
    const songs: IRemoteSong[] = [];
    for (const raw of list) {
        const mapped = mapSong(toKwSongShape(raw));
        if (!mapped || seen.has(mapped.id)) {
            continue;
        }
        seen.add(mapped.id);
        songs.push(mapped);
    }
    return songs;
}

/**
 * 组装别名列表：`FARTIST` + `AARTIST`，去重、去掉与中文名相同的项。
 *
 * 实测 `FARTIST` 绝大多数是空串，真正的外文名在 `AARTIST`（`Jay&nbsp;Chou`），
 * 所以两个都要读。顺序按「先 FARTIST 后 AARTIST」，`FARTIST` 有值时它更像正式外文名。
 *
 * @param name 中文名（用来排除同名项）
 * @param candidates 候选外文名（原始、未解码）
 */
function buildKwAliases(name: string, candidates: unknown[]): string[] | undefined {
    const aliases: string[] = [];
    for (const candidate of candidates) {
        const text = decodeKwText(candidate);
        if (!text || text === name || aliases.includes(text)) {
            continue;
        }
        aliases.push(text);
    }
    return aliases.length > 0 ? aliases : undefined;
}

/**
 * 搜索接口的一条 → `IRemoteArtistBrief`。
 *
 * @param raw 原始歌手
 * @param basePicPath 顶层 `BASEPICPATH`（缺省用 `KW_ARTIST_HEAD_BASE`）
 * @returns 歌手摘要；缺 id 或名字返回 `null`
 */
function mapArtistBrief(
    raw: IKwArtistSearchItem,
    basePicPath?: string,
): IRemoteArtistBrief | null {
    const id = raw?.ARTISTID != null ? String(raw.ARTISTID).trim() : "";
    const name = decodeKwText(raw?.ARTIST);
    if (!id || !name) {
        return null;
    }
    return {
        platform: "kw",
        id,
        name,
        avatar: joinKwAsset(
            typeof basePicPath === "string" && basePicPath.trim()
                ? basePicPath.trim()
                : KW_ARTIST_HEAD_BASE,
            raw?.PICPATH,
        ),
        alias: buildKwAliases(name, [raw?.FARTIST, raw?.AARTIST]),
        songCount: toFiniteNumber(raw?.SONGNUM),
        albumCount: toFiniteNumber(raw?.ALBUMNUM),
    };
}

/**
 * `ft=music`（**歌曲搜索**）的一条。
 *
 * 实测（`all=周杰伦&pn=0`，2026-11）字段名**全大写**（与 `ft=album` 的小写、
 * `ft=artist` 的全大写又是一套，酷我的命名没有统一规律，照抄就对了）：
 *
 * - `NAME` / `SONGNAME` 都是歌名（`SONGNAME` 偶尔多带 `(片段)` 这类后缀，取 `NAME`）；
 * - `ARTIST` 中文名；`AARTIST` 外文名（多人用 `###` 分隔，如 `Jay&nbsp;Chou###Mayday`）；
 * - `ALBUM` 专辑名（**可以是空串**）；`ALBUMID` 专辑 id（`"0"` 表示没有专辑）；
 * - `DURATION` **秒**的字符串（`"269"`），不是毫秒；
 * - `DC_TARGETID` 数字歌曲 id（主键，如 `"51685512"`）；`MUSICRID` 同值但带 `MUSIC_` 前缀；
 * - `web_albumpic_short` 封面**相对路径**（如 `120/54/93/1964735275.jpg`），
 *   需拼 `KW_ALBUM_COVER_BASE`；没有专辑时是空串。
 *
 * ⚠️ `ARTIST` 里的 `&` 会被双重转义成 `\\u0026`（搜「周杰伦&五月天」实测
 * `"周杰伦\\\\u0026五月天"`），必须走 `decodeKwText` 还原，否则 UI 上显示成 `\u0026`。
 */
interface IKwSearchSongItem {
    /** 歌曲 id（主键）→ `IRemoteSong.id` */
    DC_TARGETID?: string | number;
    MUSICRID?: string | number;
    /** 歌名（主字段） */
    NAME?: string;
    /** 歌名（另一档写法，偶尔带 `(片段)` 后缀，只做兜底） */
    SONGNAME?: string;
    ARTIST?: string;
    /** 外文名（多人 `###` 分隔） */
    AARTIST?: string;
    ALBUM?: string;
    /** 专辑 id（`"0"` = 没有专辑） */
    ALBUMID?: string | number;
    /** 时长（**秒**） */
    DURATION?: string | number;
    /** 封面相对路径 */
    web_albumpic_short?: string;
    [key: string]: unknown;
}

/**
 * `ft=music`（歌曲搜索）响应。
 *
 * 实测顶层 key：`ARTISTPIC / HIT / HITMODE / HIT_BUT_OFFLINE / MSHOW / NEW / PN / RN /
 * SHOW / TOTAL / UK / abslist / searchgroup`，列表在 **`abslist`**（与 `ft=playlist` 同名同形）。
 *
 * ⚠️ 空结果时会少几个 key（`UK` / `HITMODE` / `NEW` 可能缺失），只保留 `abslist: []`
 * —— 所以读取时**必须**判 `Array.isArray`，不能假设 key 都在。
 */
interface IKwSongSearchResponse {
    /** 命中总数（**字符串**） */
    TOTAL?: string | number;
    /** 本页返回条数（字符串） */
    SHOW?: string | number;
    /** 回显的页码（**0-based**） */
    PN?: string | number;
    RN?: string | number;
    abslist?: IKwSearchSongItem[] | null;
}

/**
 * `ft=music` 的一条 → `IKwSong`（喂给 `mapSong` 的中间形态）。
 *
 * **只为搜索接口做字段名归一**（全大写 → `mapSong` 认的小写），真正的
 * `IRemoteSong` 映射仍然复用 `mapSong()` —— 搜索/歌单/榜单必须共用同一套映射，
 * 否则会出现「搜索结果能播、点进歌单播不了」这种最难查的 bug。
 *
 * `AARTIST`（外文名）**不拼进 `artist`**：多人时它用 `###` 分隔
 * （`Jay&nbsp;Chou###Mayday`），拼进去会变成「周杰伦(Jay Chou###Mayday)」这种脏串。
 * 它和整条原始对象一起留在 `$raw` 里，将来要展示英文名再取。
 *
 * @param raw 原始搜索条目（全大写字段）
 */
function toKwSearchSongShape(raw: IKwSearchSongItem): IKwSong {
    const albumIdText = raw?.ALBUMID != null ? String(raw.ALBUMID).trim() : "";
    // `ALBUMID: "0"` = 没有专辑；当成 id 会把详情页指向不存在的东西
    const albumId = albumIdText && albumIdText !== "0" ? albumIdText : undefined;
    const duration = raw?.DURATION;
    return {
        // 原始条目整份摊平（`$raw` 里因此保留 `MINFO` / `FORMATS` / `MUSICRID` 等取址字段）
        ...raw,
        id:
            raw?.DC_TARGETID != null
                ? String(raw.DC_TARGETID).trim()
                : readKwSongId(raw as IKwCatalogSong),
        name: decodeKwText(raw?.NAME) || decodeKwText(raw?.SONGNAME),
        artist: decodeKwText(raw?.ARTIST),
        album: decodeKwText(raw?.ALBUM),
        albumid: albumId,
        albumpic: joinKwAsset(KW_ALBUM_COVER_BASE, raw?.web_albumpic_short),
        duration:
            typeof duration === "string" || typeof duration === "number" ? duration : undefined,
    };
}

/**
 * 把一批 `ft=music` 条目映射成 `IRemoteSong`（按 id 去重）。
 *
 * @param rawList 原始列表
 * @returns 统一歌曲列表（无 id / 无歌名 / 重复的条目被丢弃）
 */
function mapSearchSongs(rawList: IKwSearchSongItem[] | undefined): IRemoteSong[] {
    const list = Array.isArray(rawList) ? rawList : [];
    const seen = new Set<string>();
    const songs: IRemoteSong[] = [];
    for (const raw of list) {
        const mapped = mapSong(toKwSearchSongShape(raw));
        if (!mapped || seen.has(mapped.id)) {
            continue;
        }
        seen.add(mapped.id);
        songs.push(mapped);
    }
    return songs;
}

/**
 * `ft=album` 的一条 → `IRemoteAlbumBrief`（搜索结果口径，不带曲目）。
 *
 * 字段口径**刻意与 `mapArtistAlbum()` / `getAlbumDetail()` 保持一致**
 * （`name` → `falbum` → `title`、`hts_img` → `img` → `pic`、`pub` 是唯一日期字段），
 * 这样「搜索结果里看到的」和「点进专辑页看到的」是同一张专辑的同一套元信息。
 *
 * 与 `mapArtistAlbum` 的两处差异（都是搜索接口的事实）：
 * - 曲目数在 **`musiccnt`**（`artist2album` 也用 `musiccnt`，这里同样读它）；
 * - 搜索接口多给 `PLAYCNT`（播放量），但 `IRemoteAlbumBrief` 没有这个字段，忽略。
 *
 * @param raw 原始专辑
 * @returns 专辑摘要；缺 id 或缺专辑名返回 `null`（跳过而不是产出空壳卡片）
 */
function mapSearchAlbumBrief(raw: IKwArtistAlbumItem): IRemoteAlbumBrief | null {
    const id =
        raw?.albumid != null
            ? String(raw.albumid).trim()
            : raw?.id != null
                ? String(raw.id).trim()
                : "";
    const title =
        decodeKwText(raw?.name) || decodeKwText(raw?.falbum) || decodeKwText(raw?.title);
    if (!id || !title) {
        return null;
    }
    return {
        platform: "kw",
        id,
        title,
        artwork:
            toKwImage(raw?.hts_img) ??
            toKwImage(raw?.img) ??
            joinKwAsset(KW_ALBUM_COVER_BASE, raw?.pic),
        artist: decodeKwText(raw?.artist) || decodeKwText(raw?.fartist) || undefined,
        publishDate: decodeKwText(raw?.pub) || undefined,
        company: decodeKwText(raw?.company) || undefined,
        songCount: toFiniteNumber(raw?.musiccnt),
    };
}

/**
 * `ft=playlist` 的一条 → `IRemoteSheetBrief`。
 *
 * @param raw 原始歌单
 * @returns 歌单摘要；缺 `playlistid` 或缺名字返回 `null`
 */
function mapSearchSheetBrief(raw: IKwSheetSearchItem): IRemoteSheetBrief | null {
    const id = raw?.playlistid != null ? String(raw.playlistid).trim() : "";
    const title = decodeKwText(raw?.name);
    if (!id || !title) {
        return null;
    }
    const intro = toPlainKwText(raw?.intro);
    return {
        platform: "kw",
        id,
        title,
        // `hts_pic` 已是 https；`pic` 是 http 的 kwcdn 域，`toKwImage` 会归一
        artwork: toKwImage(raw?.hts_pic) ?? toKwImage(raw?.pic),
        creator: decodeKwText(raw?.nickname) || undefined,
        description: intro || undefined,
        songCount: toFiniteNumber(raw?.songnum),
        playCount: toFiniteNumber(raw?.playcnt),
    };
}

/** 分页条数归一：非法 / ≤0 用 `fallback`，超过 `max` 钳到 `max` */
function clampLimit(limit: number | undefined, fallback: number, max: number): number {
    const numeric =
        typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, max);
}

/**
 * 简介文本归一：先还原 HTML 实体，再**剥掉标签**。
 *
 * 为什么必须剥：`artist2album` 的 `info` 是 HTML 片段，标签本身还被转义过
 * （`&lt;br&gt;&lt;br&gt;`）。`decodeKwText()` 会把它还原成字面量 `<br><br>`，
 * 直接塞进专辑卡片的 tooltip 就是一堆看得见的标签。这里顺手把连续空白压成一个空格
 * —— 段落分隔变成单空格，卡片提示语才读得通顺。
 *
 * 只用于**列表**的口径：`getAlbumDetail()` 依然原样给 `decodeKwText(info)`，
 * 那里是详情页，将来要渲染富文本，不能被这里「洗掉」结构。
 *
 * @param value 原始简介（未解码）
 * @returns 纯文本；空内容返回空串
 */
function toPlainKwText(value: unknown): string {
    const decoded = decodeKwText(value);
    if (!decoded) {
        return "";
    }
    return decoded
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * 评论正文清洗：**去标签 / 去表情占位符 / 压空白**，保留段落换行。
 *
 * 为什么不直接复用 `toPlainKwText`：那个是给**列表简介**用的，会把换行压成空格
 * （卡片 tooltip 只能一行）；评论是多行文本，压缩后会变成一大坨，所以这里单独一份，
 * 只把「行内」的连续空白压掉。
 *
 * 处理顺序：`<br>` → 换行 → 解实体（`decodeKwText`）→ 剥「像标签」的片段 →
 * 剥 `[表情]` 占位符 → 剩 GBK 空格（`\u00a0`）压掉。
 *
 * @param value 原始正文
 * @returns 干净正文；纯表情评论返回空串（由 `mapKwComment` 丢掉）
 */
function cleanKwCommentText(value: unknown): string {
    const decoded = decodeKwText(value);
    if (!decoded) {
        return "";
    }
    return decoded
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(KW_TAG_PATTERN, "")
        .replace(KW_EMOTICON_PATTERN, "")
        .replace(/\u00a0/g, " ")
        .replace(/[ \t\f\v]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/**
 * 酷我评论时间 → **秒级**时间戳。
 *
 * 平台给的是 `"2026-11-09 14:39:00"`（不带时区，北京时间），不是时间戳。
 * 所以：先按 UTC+8 反推出 UTC，再取毫秒 / 1000，**不依赖运行机器的本地时区**
 * （否则 CI/海外机器上算出来的「几分钟前」会偏 8 小时）。
 *
 * 兼容性：万一日后改成时间戳（10 位秒 / 13 位毫秒）也能吃。
 *
 * @param value 原始时间（字符串或数字）
 * @returns 秒级时间戳；解析不出 undefined
 */
function kwTimeToSeconds(value: unknown): number | undefined {
    if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value.trim()))) {
        const numeric = toFiniteNumber(value);
        if (numeric == null || numeric <= 0) {
            return undefined;
        }
        return numeric < 1e11 ? Math.floor(numeric) : Math.floor(numeric / 1000);
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) {
        return undefined;
    }
    const matched = KW_TIME_PATTERN.exec(text);
    if (!matched) {
        return undefined;
    }
    const year = Number(matched[1]);
    const month = Number(matched[2]);
    const day = Number(matched[3]);
    const hour = Number(matched[4]);
    const minute = Number(matched[5]);
    const second = matched[6] ? Number(matched[6]) : 0;
    if ([year, month, day, hour, minute, second].some((item) => !Number.isFinite(item))) {
        return undefined;
    }
    const ms = Date.UTC(year, month - 1, day, hour, minute, second) - KW_PLATFORM_TZ_OFFSET_MS;
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

/**
 * 一条酷我评论 → `IRemoteComment`。
 *
 * 口径说明：
 * - `u_pic` 走 `toKwImage`（会把不支持 https 的 `sycdn` 域换掉，见该函数）；
 * - `time` 是裸时间字符串 → `createAt` 归一成**秒**；
 * - 正文清洗后为空（纯表情评论）→ 返回 `null`，由调用方丢掉。
 *
 * @param raw 平台评论对象
 * @returns 统一评论；不可展示返回 `null`
 */
function mapKwComment(raw: IKwCommentRow): IRemoteComment | null {
    const text = cleanKwCommentText(raw?.msg);
    if (!text) {
        return null;
    }
    return {
        id: raw?.id != null ? String(raw.id) : undefined,
        nickName: decodeKwText(raw?.u_name) || "酷我用户",
        avatar: toKwImage(raw?.u_pic),
        comment: text,
        like: toFiniteNumber(raw?.like_num),
        createAt: kwTimeToSeconds(raw?.time),
    };
}

/**
 * `artist2album` 的一条 → `IRemoteAlbum`（**不带曲目**）。
 *
 * 契约规定列表页的 `songs` 一律给 `[]`（点进去再走 `getAlbumDetail`），
 * 所以这里不做任何曲目映射 —— 也就没有 `mapSong` 参与，`$raw` 无处可放（契约里
 * `IRemoteAlbum` 本来就没有这个字段）。
 *
 * 字段优先级**刻意与 `getAlbumDetail()` 保持一致**（`name` → `falbum` → `title`、
 * `hts_img` → `img` → `pic`），这样「列表里看到的」和「点进去看到的」是同一张专辑的
 * 同一套元信息，不会出现列表叫《范特西》详情叫《Fantasy》这种错位。
 *
 * @param raw 原始专辑
 * @returns 统一专辑；缺 id 或缺专辑名返回 `null`（跳过而不是产出空壳卡片）
 */
function mapArtistAlbum(raw: IKwArtistAlbumItem): IRemoteAlbum | null {
    const id =
        raw?.albumid != null
            ? String(raw.albumid).trim()
            : raw?.id != null
                ? String(raw.id).trim()
                : "";
    const title =
        decodeKwText(raw?.name) || decodeKwText(raw?.falbum) || decodeKwText(raw?.title);
    if (!id || !title) {
        return null;
    }

    const artist = decodeKwText(raw?.artist) || decodeKwText(raw?.fartist);
    const description = toPlainKwText(raw?.info);
    const total = toFiniteNumber(raw?.musiccnt);

    return {
        platform: "kw",
        id,
        title,
        artwork:
            toKwImage(raw?.hts_img) ??
            toKwImage(raw?.img) ??
            joinKwAsset(KW_ALBUM_COVER_BASE, raw?.pic),
        artist: artist || undefined,
        // 本接口唯一的日期字段；没有就留 undefined（契约要求原样字符串，不做格式转换）
        publishDate: decodeKwText(raw?.pub) || undefined,
        description: description || undefined,
        company: decodeKwText(raw?.company) || undefined,
        songs: [],
        total: total != null ? Math.floor(total) : undefined,
    };
}

/** `getTagList`（歌单分类）响应 */
interface IKwTagListResponse {
    code?: number;
    msg?: string;
    /** 8 组（专区 / 主题 / 心情 / 场景 / 年代 / 曲风流派 / 语言 / 有声系列） */
    data?: IKwTagGroup[];
}

/** 一组标签 */
interface IKwTagGroup {
    id?: string | number;
    name?: string;
    type?: string;
    /** 组内标签；`有声系列` 这组实测是空数组 */
    data?: IKwTagItem[];
}

/** 一个标签 */
interface IKwTagItem {
    id?: string | number;
    name?: string;
    digest?: string;
    img?: string;
    isnew?: string;
}

/** `getTagPlayList`（按分类取歌单）响应 */
interface IKwSquareResponse {
    code?: number;
    msg?: string;
    data?: {
        /** 该标签下歌单总数 */
        total?: number | string;
        rn?: number;
        pn?: number;
        data?: IKwSquareSheet[];
    };
}

/** `getTagPlayList` 里的一个歌单（**注意数值都是字符串**） */
interface IKwSquareSheet {
    id?: string | number;
    name?: string;
    img?: string;
    desc?: string;
    info?: string;
    /** 歌曲数，形如 `"25"` */
    total?: string | number;
    /** 播放量，形如 `"45274"` */
    listencnt?: string | number;
    /** 创建者昵称（不是 `username`） */
    uname?: string;
}

/**
 * 数值字段归一：非有限值一律 `undefined`（**不给 `NaN`，也不瞎填 0**）。
 *
 * 酷我的数值字段全是**字符串**（`total: "25"` / `listencnt: "45274"`），
 * 所以这里必须 `Number()` 转一次再判 `Number.isFinite`。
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
 * 业务码校验。
 *
 * 口径：**`code` 缺失视为可用**，给了就必须是 200
 * —— 酷我 WAPI 的失败会带 `code`（非 200）与 `msg`，不会静默省略。
 *
 * @param code 原始业务码
 */
function isKwCodeOk(code: unknown): boolean {
    const numeric = toFiniteNumber(code);
    return numeric == null || numeric === 200;
}

/** 歌单广场的一页条数：缺省 50，钳到 `[1, 200]` */
function clampSquareLimit(limit?: number): number {
    const fallback = KW_SQUARE_PAGE_SIZE;
    const numeric =
        typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    if (numeric <= 0) {
        return fallback;
    }
    return Math.min(numeric, KW_SQUARE_MAX_PAGE_SIZE);
}

/** 页码归一：**一律 1-based**，非法值退回 1 */
function normalizePage(page?: number): number {
    const numeric = typeof page === "number" && Number.isFinite(page) ? Math.floor(page) : 1;
    return numeric > 0 ? numeric : 1;
}

/** `getTagPlayList` 的一条 → `IRemoteSheetBrief` */
function mapSquareSheet(raw: IKwSquareSheet): IRemoteSheetBrief {
    const description =
        typeof raw?.desc === "string" && raw.desc.trim()
            ? raw.desc.trim()
            : typeof raw?.info === "string" && raw.info.trim()
                ? raw.info.trim()
                : undefined;
    return {
        platform: "kw",
        id: raw?.id != null ? String(raw.id) : "",
        title: typeof raw?.name === "string" ? raw.name : "",
        artwork: toHttps(raw?.img),
        creator:
            typeof raw?.uname === "string" && raw.uname.trim() ? raw.uname.trim() : undefined,
        description,
        songCount: toFiniteNumber(raw?.total),
        playCount: toFiniteNumber(raw?.listencnt),
    };
}

/** 歌手歌曲的一页（内部形态：`getArtistSongs` 与 `getArtistDetail` 共用同一次请求） */
interface IKwArtistSongPage {
    songs: IRemoteSong[];
    /** 是否还有下一页 */
    hasMore: boolean;
    /** 该歌手歌曲总数（接口没给时为 undefined） */
    total?: number;
    /** 歌手名（`artist2music` 顶层 `artist`；拿不到是空串） */
    artistName: string;
}

/**
 * 创建酷我适配器。
 *
 * @param deps 依赖（单测注入 `request`）
 * @returns 适配器
 */
export function createKwAdapter(deps: IAdapterDeps = {}): IPlatformAdapter {
    const request = deps.request ?? defaultRequest;

    /**
     * 按歌单 id 拉全量。
     *
     * @param sheetId 歌单 id
     * @returns 统一歌单
     * @throws {IWjError} `WJ-2002` 接口失败 / `WJ-2003` 没有可解析歌曲
     */
    async function getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
        const pid = String(sheetId ?? "").trim();
        if (!pid) {
            throw makeWjError("WJ-2001", "酷我歌单 id 为空", "sheetId empty");
        }

        const response = await request({
            platform: "kw",
            url: KW_API,
            params: {
                op: "getlistinfo",
                pid,
                pn: 0,
                rn: KW_PAGE_SIZE,
                encode: "utf8",
                keyset: "pl2012",
                identity: "kuwo",
                pcmp4: 1,
                vipver: "MUSIC_9.1.0.0_W1",
                newver: 1,
            },
            // 同参数并发去重
            dedupeKey: `kw:sheet:${pid}`,
        });
        assertVerdictOk(response, "kw", "getSheetDetail");

        const data = response.data as IKwListResponse;
        const rawList = Array.isArray(data?.musiclist) ? data.musiclist : [];
        const songs = rawList
            .map((song) => mapSong(song))
            .filter((song): song is IRemoteSong => Boolean(song));

        const total = Number(data?.total);
        const declaredTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : songs.length;

        // 伪成功：HTTP 200 + total:0 + 空列表 = 歌单不存在/无版权，不是「空歌单」
        if (songs.length === 0) {
            throw makeWjError(
                "WJ-2003",
                "该歌单没有可解析的歌曲（可能已被删除或全部无版权）",
                `pid=${pid} total=${data?.total ?? "?"} raw=${rawList.length}`,
            );
        }

        const title =
            typeof data?.title === "string" && data.title.trim()
                ? data.title.trim()
                : `酷我歌单 ${pid}`;

        return {
            platform: "kw",
            id: pid,
            title,
            // 酷我接口不给歌单封面：用第一首歌的专辑封面兜底（比空图好认）
            artwork: songs[0]?.artwork,
            description:
                typeof data?.info === "string" && data.info.trim() ? data.info.trim() : undefined,
            declaredTotal,
            songCount: songs.length,
            // 实测三个歌单声明数与实拿数逐个吻合，不存在降级
            degraded: false,
            songs,
        };
    }

    /**
     * 拉歌手歌曲的一页（`stype=artist2music`）。
     *
     * 接口要点：
     * - ⚠️ `pn` **0-based**，契约 `page` 是 1-based → 这里 `pn = page - 1`；
     * - ⚠️ **没有可用的排序参数**：`order` / `sort` 传了也被忽略，默认就是热度序
     *   （实测 `pn=0` 前五 = 晴天 / 稻香 / 青花瓷 / 兰亭序 / 七里香），
     *   所以**不要**再试图「指定按热度排序」；
     * - 顶层 `artist` 是**唯一**的歌手信息（该接口不给头像 / 简介 / 粉丝数）。
     *
     * @param artistId 数字歌手 id
     * @param page 页码（**1-based**）
     * @param limit 每页条数（已钳制）
     * @returns 一页歌曲 + `hasMore`
     * @throws {IWjError} 请求失败 / 响应无法解析
     */
    async function fetchArtistSongPage(
        artistId: string,
        page: number,
        limit: number,
    ): Promise<IKwArtistSongPage> {
        const response = await request({
            platform: "kw",
            url: KW_SEARCH_API,
            // ⚠️ 必须 text：`r.s` 的响应是单引号 JSON，交给平台层 parse 会直接抛「解析失败」
            parse: "text",
            params: {
                stype: "artist2music",
                artistid: artistId,
                // 契约 page 是 1-based，酷我的 pn 是 0-based
                pn: page - 1,
                rn: limit,
                rformat: "json",
                encoding: "utf8",
                vipver: 1,
                show_copyright_off: 1,
            },
            dedupeKey: `kw:artist:songs:${artistId}:${page}:${limit}`,
        });
        assertVerdictOk(response, "kw", "artist2music");

        const data = loosePayloadOf(response) as IKwArtistSongsResponse | null;
        if (!data) {
            throw makeWjError(
                "WJ-2002",
                "酷我歌手歌曲返回内容无法解析，接口可能已变更",
                `artistid=${artistId} pn=${page - 1} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const songs = mapCatalogSongs(data.musiclist);
        const total = toFiniteNumber(data.total);
        // 有总数就按总数判；没有就按「本页是否取满」判（与 `getSheetSquare` 同口径）
        const hasMore =
            total != null ? songs.length > 0 && page * limit < total : songs.length >= limit;

        return {
            songs,
            hasMore,
            total: total != null ? Math.floor(total) : undefined,
            artistName: decodeKwText(data.artist),
        };
    }

    /**
     * 按名字搜歌手（`ft=artist&all=<关键词>`）。
     *
     * 响应字段（实测）：
     * - `abslist[].ARTISTID` → id（数字串，如 `336`）
     * - `abslist[].ARTIST` → 名字（带 `&nbsp;`，必须还原成空格）
     * - `abslist[].FARTIST` / `AARTIST` → 外文名（实测 `FARTIST` 多为空串，
     *   `AARTIST` 才是 `Jay&nbsp;Chou`），两个都收进 `alias`
     * - `abslist[].PICPATH` + 顶层 `BASEPICPATH` → 头像
     * - `abslist[].SONGNUM` / `ALBUMNUM` → 歌曲数 / 专辑数
     *
     * @param keyword 关键词
     * @param limit 条数（已钳制）
     * @returns 歌手摘要列表
     * @throws {IWjError} 请求失败 / 响应无法解析
     */
    async function searchArtistBriefs(
        keyword: string,
        limit: number,
    ): Promise<IRemoteArtistBrief[]> {
        const response = await request({
            platform: "kw",
            url: KW_SEARCH_API,
            parse: "text",
            params: {
                all: keyword,
                ft: "artist",
                rformat: "json",
                encoding: "utf8",
                rn: limit,
                // 该接口 `pn` 同样是 0-based；本方法只取第一页
                pn: 0,
                vipver: 1,
            },
            dedupeKey: `kw:artist:search:${keyword}:${limit}`,
        });
        assertVerdictOk(response, "kw", "artist/search");

        const data = loosePayloadOf(response) as IKwArtistSearchResponse | null;
        if (!data) {
            throw makeWjError(
                "WJ-2002",
                "酷我歌手搜索返回内容无法解析，接口可能已变更",
                `keyword=${keyword} | ${response.rawText.slice(0, 200)}`,
            );
        }

        const basePicPath =
            typeof data.BASEPICPATH === "string" && data.BASEPICPATH.trim()
                ? data.BASEPICPATH.trim()
                : undefined;
        const rawList = Array.isArray(data.abslist) ? data.abslist : [];
        const seen = new Set<string>();
        const artists: IRemoteArtistBrief[] = [];
        for (const raw of rawList) {
            const brief = mapArtistBrief(raw, basePicPath);
            if (!brief || seen.has(brief.id)) {
                continue;
            }
            seen.add(brief.id);
            artists.push(brief);
        }
        return artists;
    }

    /**
     * 专辑详情（`stype=albuminfo`）。
     *
     * 实测字段（见 `IKwAlbumResponse`）：
     * - 专辑名在 **`name`**（`falbum` / `title` 都是空串 —— 别按名字猜）；
     * - 发行日期在 **`pub`**（`2003-07-31`），没有 `releasedate` / `publishdate`；
     * - 封面优先 `hts_img`（已是 https），其次 `img`，最后 `pic`（相对路径）；
     * - 简介在 `info`（可能为空串）；
     * - `musiclist` 按 `track` 顺序返回，`pn` 0-based，超过 100 首要翻页。
     *
     * @param albumId 数字专辑 id
     * @returns 统一专辑
     * @throws {IWjError} 请求失败 / 响应无法解析
     */
    async function fetchAlbumDetail(albumId: string): Promise<IRemoteAlbum> {
        const songs: IRemoteSong[] = [];
        const seen = new Set<string>();
        let meta: IKwAlbumResponse | null = null;
        let declaredTotal = -1;

        for (let page = 0; page < KW_ALBUM_MAX_PAGES; page++) {
            const response = await request({
                platform: "kw",
                url: KW_SEARCH_API,
                parse: "text",
                params: {
                    stype: "albuminfo",
                    albumid: albumId,
                    rn: KW_ALBUM_PAGE_SIZE,
                    // 这里直接用 0-based 的页号（循环变量即 pn）
                    pn: page,
                    rformat: "json",
                    encoding: "utf8",
                },
                dedupeKey: `kw:album:${albumId}:${page}`,
            });
            assertVerdictOk(response, "kw", "albuminfo");

            const data = loosePayloadOf(response) as IKwAlbumResponse | null;
            if (!data) {
                // 第一页就解析不出 → 真失败；后续页解析不出 → 当作到头，保留已拿到的部分
                if (page === 0) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷我专辑详情返回内容无法解析，接口可能已变更",
                        `albumid=${albumId} pn=${page} | ${response.rawText.slice(0, 200)}`,
                    );
                }
                break;
            }
            if (!meta) {
                meta = data;
                const total = toFiniteNumber(data.songnum);
                if (total != null && total >= 0) {
                    declaredTotal = Math.floor(total);
                }
            }

            const rawList = Array.isArray(data.musiclist) ? data.musiclist : [];
            if (!rawList.length) {
                break;
            }
            for (const song of mapCatalogSongs(rawList)) {
                if (seen.has(song.id)) {
                    continue;
                }
                seen.add(song.id);
                songs.push(song);
            }

            // 取满声明数 或 本页不满 → 收尾
            if (declaredTotal >= 0 && songs.length >= declaredTotal) {
                break;
            }
            if (rawList.length < KW_ALBUM_PAGE_SIZE) {
                break;
            }
        }

        if (!meta) {
            throw makeWjError("WJ-2002", "酷我专辑详情返回为空", `albumid=${albumId}`);
        }
        if (declaredTotal > songs.length) {
            deps.logger?.warn("kw 专辑曲目只拉到分页上限，可能不完整", {
                albumId,
                collected: songs.length,
                declaredTotal,
                maxPages: KW_ALBUM_MAX_PAGES,
            });
        }

        const title =
            decodeKwText(meta.name) || decodeKwText(meta.falbum) || decodeKwText(meta.title);
        const description = decodeKwText(meta.info);
        const artist = decodeKwText(meta.artist) || decodeKwText(meta.fartist);

        return {
            platform: "kw",
            id: meta.albumid != null ? String(meta.albumid) : albumId,
            title,
            artwork:
                toKwImage(meta.hts_img) ??
                toKwImage(meta.img) ??
                joinKwAsset(KW_ALBUM_COVER_BASE, meta.pic) ??
                songs[0]?.artwork,
            artist: artist || undefined,
            // 本接口唯一的日期字段；没有就留 undefined（契约要求原样字符串，不做格式转换）
            publishDate: decodeKwText(meta.pub) || undefined,
            description: description || undefined,
            company: decodeKwText(meta.company) || undefined,
            songs,
            total: declaredTotal >= 0 ? declaredTotal : songs.length,
        };
    }

    /**
     * 拉歌手的专辑列表（`stype=artist2album&ft=album`）。
     *
     * ## 为什么必须 `ft=album`
     * 同一 `stype` 不带 `ft` 时返回的是**歌曲**（`abslist[]`，周杰伦 1529 首），
     * 只有 `ft=album` 才给 `albumlist[]`（周杰伦 38 张）。
     *
     * ## 翻页的两个约束（都是实测）
     * 1. `rn` 固定 `KW_ARTIST_ALBUM_PAGE_SIZE`（50）—— 传 100 会被静默降级成 10；
     * 2. `pn` 的语义是「偏移 = pn × rn」，所以**翻页期间 `rn` 不能变**，
     *    否则第 2 页起点错位、拿回重复条目。因此这里不按「剩余条数」动态改 `rn`，
     *    而是固定 `rn` 翻整页，最后统一 `slice(0, limit)`。
     *
     * @param artistId 数字歌手 id
     * @param limit 最多返回多少张（已钳制）
     * @returns 专辑列表（按平台顺序、按 id 去重、`songs` 恒为空）
     * @throws {IWjError} 首页请求失败 / 首页响应无法解析（后续页失败只保留已拿到的部分）
     */
    async function fetchArtistAlbums(artistId: string, limit: number): Promise<IRemoteAlbum[]> {
        const albums: IRemoteAlbum[] = [];
        const seen = new Set<string>();
        let declaredTotal = -1;

        for (let page = 0; page < KW_ARTIST_ALBUM_MAX_PAGES; page++) {
            const response = await request({
                platform: "kw",
                url: KW_SEARCH_API,
                // ⚠️ 必须 text：`r.s` 的响应是单引号 JSON，交给平台层 parse 会直接抛「解析失败」
                parse: "text",
                params: {
                    stype: "artist2album",
                    // 少了这个参数就变成「歌手歌曲」，见方法头
                    ft: "album",
                    artistid: artistId,
                    pn: page,
                    rn: KW_ARTIST_ALBUM_PAGE_SIZE,
                    rformat: "json",
                    encoding: "utf8",
                },
                dedupeKey: `kw:artist:albums:${artistId}:${page}`,
            });
            assertVerdictOk(response, "kw", "artist2album");

            const data = loosePayloadOf(response) as IKwArtistAlbumsResponse | null;
            if (!data) {
                // 首页就解析不出 → 真失败；后续页 → 当作到头，保留已拿到的部分
                if (page === 0) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷我歌手专辑列表返回内容无法解析，接口可能已变更",
                        `artistid=${artistId} pn=${page} | ${response.rawText.slice(0, 200)}`,
                    );
                }
                break;
            }
            if (page === 0) {
                const total = toFiniteNumber(data.total);
                if (total != null && total >= 0) {
                    declaredTotal = Math.floor(total);
                }
            }

            // 无效 artistid 时连 `albumlist` 键都没有 → 这里就是「没有更多」
            const rawList = Array.isArray(data.albumlist) ? data.albumlist : [];
            if (!rawList.length) {
                break;
            }
            for (const raw of rawList) {
                const album = mapArtistAlbum(raw);
                // 没有 id / 没有专辑名的条目直接丢：空壳卡片比少一张更糟
                if (!album || seen.has(album.id)) {
                    continue;
                }
                seen.add(album.id);
                albums.push(album);
                if (albums.length >= limit) {
                    break;
                }
            }

            // 取够了 / 平台说没有了 / 本页没满 → 收尾
            if (albums.length >= limit) {
                break;
            }
            if (declaredTotal >= 0 && albums.length >= declaredTotal) {
                break;
            }
            if (rawList.length < KW_ARTIST_ALBUM_PAGE_SIZE) {
                break;
            }
        }

        return albums.slice(0, limit);
    }

    /**
     * 按关键词搜**专辑**（`ft=album`，**免登录**）。
     *
     * 接口：`GET search.kuwo.cn/r.s?all=<关键词>&ft=album&pn=<page-1>&rn=<limit>&rformat=json&encoding=utf8`
     *
     * ⚠️ **必须 `parse: "text"`**：`r.s` 的响应是单引号 JSON，
     * 交给平台层 `parse: "json"` 会直接抛「解析失败」，连原始文本都拿不到
     * （解析走 `parseLooseKwJson` / `loosePayloadOf`）。
     * ⚠️ 列表在 `albumlist`（**不是** `abslist`），总数在**小写 `total`**；
     * 空结果时 `albumlist` **键消失** —— 详见 `IKwAlbumSearchResponse`。
     *
     * 失败 / 关键词为空 / 响应无法解析 → `{ items: [], isEnd: true }`，**不抛错**。
     *
     * @param keyword 关键词
     * @param page 页码（1-based，酷我的 `pn` 是 0-based，这里换算）
     * @param limit 每页条数（缺省 30，钳到 `[1, 100]`）
     */
    async function searchAlbums(
        keyword: string,
        page = 1,
        limit?: number,
    ): Promise<ISearchPage<IRemoteAlbumBrief>> {
        const normalized = typeof keyword === "string" ? keyword.trim() : "";
        const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
        const size = clampLimit(limit, KW_BRIEF_SEARCH_DEFAULT_LIMIT, KW_BRIEF_SEARCH_MAX_LIMIT);
        const EMPTY: ISearchPage<IRemoteAlbumBrief> = { items: [], isEnd: true };
        if (!normalized) {
            return EMPTY;
        }

        try {
            const response = await request({
                platform: "kw",
                url: KW_SEARCH_API,
                // ⚠️ 必须 text：单引号 JSON，见方法头
                parse: "text",
                params: {
                    all: normalized,
                    ft: "album",
                    // 队列 `pn` 0-based
                    pn: safePage - 1,
                    rn: size,
                    rformat: "json",
                    encoding: "utf8",
                },
                dedupeKey: `kw:album-search:${normalized}:${safePage}:${size}`,
            });
            assertVerdictOk(response, "kw", "album/search");

            const data = loosePayloadOf(response) as IKwAlbumSearchResponse | null;
            if (!data) {
                throw makeWjError(
                    "WJ-2002",
                    "酷我专辑搜索返回内容无法解析，接口可能已变更",
                    `keyword=${normalized} pn=${safePage - 1} | ${response.rawText.slice(0, 200)}`,
                );
            }

            const rawList = Array.isArray(data.albumlist) ? data.albumlist : [];
            const items = rawList
                .map(mapSearchAlbumBrief)
                .filter((album): album is IRemoteAlbumBrief => album != null);
            const total = toFiniteNumber(data.total);

            return {
                items,
                total: total != null ? Math.floor(total) : undefined,
                // 空页 / 已达总数 → 到底；总数未知时退回「本页是否取满」
                isEnd:
                    items.length === 0 ||
                    (total != null ? safePage * size >= total : items.length < size),
            };
        } catch (error) {
            deps.logger?.warn("kw 专辑搜索失败，返回空结果", {
                keyword: normalized,
                page: safePage,
                error: error instanceof Error ? error.message : String(error),
            });
            return EMPTY;
        }
    }

    /**
     * 按关键词搜**歌单**（`ft=playlist`，**免登录**）。
     *
     * 接口同上，只把 `ft` 换成 `playlist`。列表在 `abslist[]`、总数在**大写 `TOTAL`**；
     * 空结果时结构**不变**（`abslist: []` 恒存在），比专辑搜索友好。
     *
     * 失败 / 关键词为空 / 响应无法解析 → `{ items: [], isEnd: true }`，**不抛错**。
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
        const normalized = typeof keyword === "string" ? keyword.trim() : "";
        const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
        const size = clampLimit(limit, KW_BRIEF_SEARCH_DEFAULT_LIMIT, KW_BRIEF_SEARCH_MAX_LIMIT);
        const EMPTY: ISearchPage<IRemoteSheetBrief> = { items: [], isEnd: true };
        if (!normalized) {
            return EMPTY;
        }

        try {
            const response = await request({
                platform: "kw",
                url: KW_SEARCH_API,
                parse: "text",
                params: {
                    all: normalized,
                    ft: "playlist",
                    pn: safePage - 1,
                    rn: size,
                    rformat: "json",
                    encoding: "utf8",
                },
                dedupeKey: `kw:sheet-search:${normalized}:${safePage}:${size}`,
            });
            assertVerdictOk(response, "kw", "playlist/search");

            const data = loosePayloadOf(response) as IKwSheetSearchResponse | null;
            if (!data) {
                throw makeWjError(
                    "WJ-2002",
                    "酷我歌单搜索返回内容无法解析，接口可能已变更",
                    `keyword=${normalized} pn=${safePage - 1} | ${response.rawText.slice(0, 200)}`,
                );
            }

            const rawList = Array.isArray(data.abslist) ? data.abslist : [];
            const items = rawList
                .map(mapSearchSheetBrief)
                .filter((sheet): sheet is IRemoteSheetBrief => sheet != null);
            const total = toFiniteNumber(data.TOTAL);

            return {
                items,
                total: total != null ? Math.floor(total) : undefined,
                // 空页 / 已达总数 → 到底；总数未知时退回「本页是否取满」
                isEnd:
                    items.length === 0 ||
                    (total != null ? safePage * size >= total : items.length < size),
            };
        } catch (error) {
            deps.logger?.warn("kw 歌单搜索失败，返回空结果", {
                keyword: normalized,
                page: safePage,
                error: error instanceof Error ? error.message : String(error),
            });
            return EMPTY;
        }
    }

    const adapter: IPlatformAdapter = {
        platform: "kw",
        displayName: "酷我音乐",
        tier: 1,
        /** 本次实测：2358858706=45/45、3662072012=240/240、2780723818=16/16 */
        verified: true,

        async parseSheet(urlLike: string): Promise<IParseSheetResult> {
            try {
                const resolved = await resolveUrlLike(urlLike);
                const parsed = parseSheetLink(resolved);

                if (parsed.platform !== "kw") {
                    throw makeWjError(
                        "WJ-2001",
                        "这不是酷我音乐的链接，请检查后重试",
                        `platform=${parsed.platform} reason=${parsed.reason ?? ""}`,
                    );
                }

                const sheetId = parsed.kind === "song" ? null : parsed.sheetId;
                if (!sheetId) {
                    throw makeWjError(
                        "WJ-2001",
                        parsed.kind === "song"
                            ? KW_SONG_LINK_MESSAGE
                            : "没有从酷我链接里取到歌单 id，请复制完整歌单链接",
                        `kind=${parsed.kind} url=${parsed.rawUrl ?? urlLike}`,
                    );
                }

                const sheet = await getSheetDetail(sheetId);
                return { kind: "sheet", sheet };
            } catch (error) {
                throw toAdapterError(error, "kw", "parseSheet");
            }
        },

        /**
         * 在线**歌曲**搜索（`ft=music`，免登录）。
         *
         * ## 接口
         * `GET https://search.kuwo.cn/r.s?all=<关键词>&ft=music&rformat=json&encoding=utf8&rn=<n>&pn=<page-1>`
         *
         * ## 实测要点（2026-11）
         * - `pn` 是**页码、0-based**（`pn=0` 才是第一页；不是 offset —— `pn=30` 会直接空）；
         * - `rn=100` 正常；本适配器钳到 100；
         * - `TOTAL` 是**真实总数**（搜「周杰伦」= 3600、「晴天」= 3568）；
         * - 响应是**单引号伪 JSON**，必须走 `parseLooseKwJson`（`parse: "text"`）；
         * - `ARTIST` 里的 `&` 会被双重转义成 `\\u0026`，要用 `decodeKwText` 还原；
         * - `ALBUMID` 为 `"0"` 时表示「没有专辑」，**不能**当专辑 id 用（会把详情页指到不存在的东西）；
         * - `web_albumpic_short` 是相对路径，需拼 `KW_ALBUM_COVER_BASE`（`joinKwAsset`）。
         *
         * ## ⚠️ `vipver=1` 不能去掉（这是本方法最反直觉的一处，改动前务必看完）
         *
         * 加上 `vipver=1` 之后，**无匹配关键词**会走「模糊兜底」：实测
         * `all=qz7x9v2k4m8p1w3n5` 返回 `TOTAL=6` + 6 条毫不相关的歌（`Flute (小猫DJ remix)` 之类），
         * 而**去掉 `vipver` 时同一个词是干净的 `TOTAL=0 / 0 条`**。
         *
         * 但去掉 `vipver` 会**明显伤召回**（两组参数实测对比）：
         * | 关键词 | 最小参数集（无 vipver） | 带 vipver=1 |
         * | --- | --- | --- |
         * | `YOASOBI` | 220 条，首条是「海のまにまに(任由海波荡漾)」 | **3600** 条，首条 `HEART BEAT` |
         * | `叶惠美` | 17 条，首条是「小渔村3303 叶惠美的想法（一）」 | **160** 条，首条「晴天」 |
         * | `Jay Chou` | 166 条 | **2688** 条 |
         *
         * 也就是说：去掉 `vipver` 换来「空结果更好看」，代价是**用户搜专辑名/英文名时搜不到真歌**
         * —— 后者是硬功能问题，前者只是「没搜到却显示 6 条不相关的」，而按项目约定
         * **平台给什么就显示什么，不在适配器里做相关性过滤**（排序在上层）。
         *
         * 所以：`vipver=1` 保留，模糊兜底作为**已知平台行为**接受。
         * 探针 `song` 子命令里专门有一条 `qz7x9v2k4m8p1w3n5` 用例来**盯住**这个行为，
         * 避免哪天有人以为「空结果应该有 0 条」而把它改回去。
         *
         * ## 两个「不要做」的事
         * 1. **不要**看 `lrc` 字段：实测塞的是 `[kuwo:...]` 这类污染数据，不是歌词；
         * 2. **不要**自己加相关性过滤（理由见上一节）。
         *
         * 失败 / 关键词为空 / 响应无法解析 → 返回**空页且 `isEnd: true`**，**不抛错**
         * （`searchAllPlatforms` 是一次 IPC 拿全部平台，一家抛错会连累另外几家）。
         *
         * @param keyword 关键词
         * @param page 页码（**1-based**，内部换算成 `pn = page - 1`）
         */
        async search(keyword: string, page = 1): Promise<IPlatformSearchResult> {
            const normalized = typeof keyword === "string" ? keyword.trim() : "";
            const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
            const pageSize = KW_SEARCH_PAGE_SIZE;
            const empty: IPlatformSearchResult = {
                platform: "kw",
                keyword: normalized,
                page: safePage,
                pageSize,
                total: 0,
                isEnd: true,
                songs: [],
            };
            if (!normalized) {
                return empty;
            }

            try {
                const response = await request({
                    platform: "kw",
                    url: KW_SEARCH_API,
                    // ⚠️ 必须 text：单引号 JSON，交给平台层 parse 会直接抛「解析失败」
                    parse: "text",
                    params: {
                        all: normalized,
                        ft: "music",
                        // 酷我的 pn 是 0-based 页码
                        pn: safePage - 1,
                        rn: pageSize,
                        rformat: "json",
                        encoding: "utf8",
                        vipver: 1,
                    },
                    dedupeKey: `kw:search:${normalized}:${safePage}`,
                });
                assertVerdictOk(response, "kw", "search/ft=music");

                const data = loosePayloadOf(response) as IKwSongSearchResponse | null;
                if (!data) {
                    deps.logger?.warn("kw 歌曲搜索响应无法解析，返回空结果", {
                        keyword: normalized,
                        page: safePage,
                        raw: response.rawText.slice(0, 200),
                    });
                    return empty;
                }

                // `abslist` 缺失 / 不是数组都当空（空结果时平台仍给 `abslist: []`，但别赌）
                const rawList = Array.isArray(data.abslist) ? data.abslist : [];
                const total = toFiniteNumber(data.TOTAL);
                const songs = mapSearchSongs(rawList)
                    // 平台深翻/超 total 时会多给，统一裁到本页条数（`slice` 必须在判 `isEnd` 之前）
                    .slice(0, pageSize);

                return {
                    platform: "kw",
                    keyword: normalized,
                    page: safePage,
                    pageSize,
                    total: total != null ? Math.floor(total) : songs.length,
                    isEnd:
                        songs.length === 0 ||
                        (total != null
                            ? safePage * pageSize >= total
                            : songs.length < pageSize),
                    songs,
                };
            } catch (error) {
                deps.logger?.warn("kw 歌曲搜索失败，返回空结果", {
                    keyword: normalized,
                    page: safePage,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },

        /**
         * 按名字搜歌手（免登录）。
         *
         * 接口：`GET https://search.kuwo.cn/r.s?all=<关键词>&ft=artist&rformat=json…`
         *
         * 这是酷我**唯一**能同时拿到「歌手 id / 头像 / 外文名 / 歌曲数 / 专辑数」的地方，
         * 也是 `kw` 作为第二优先级源（QQ 音乐搜不到时兜底）的主要价值。
         *
         * ⚠️ 契约错配（**不是这里漏写**）：响应里确实有 `desc`（简介），但
         * `IRemoteArtistBrief` **没有** `description` 字段（简介属于 `IRemoteArtist`，
         * 只由 `getArtistDetail` 返回），而 `getArtistDetail` 走的 `artist2music`
         * 接口又不给简介 → **酷我的歌手简介目前无处可放**。
         * 要补的话得改契约（`types.ts`），本适配器按「不改契约」的要求留空。
         *
         * 失败 / 无结果 → 空数组，**不抛错**（上层会接着试下一个平台）。
         *
         * @param keyword 歌手名
         * @param limit 条数（默认 5，上限 50）
         */
        async searchArtists(keyword: string, limit?: number): Promise<IRemoteArtistBrief[]> {
            const normalized = typeof keyword === "string" ? keyword.trim() : "";
            if (!normalized) {
                return [];
            }
            const size = clampLimit(limit, KW_ARTIST_SEARCH_LIMIT, KW_ARTIST_SEARCH_MAX_LIMIT);
            try {
                return await searchArtistBriefs(normalized, size);
            } catch (error) {
                deps.logger?.warn("kw 歌手搜索失败，返回空列表", {
                    keyword: normalized,
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 按关键词搜专辑（`ft=album`，免登录）。
         *
         * 列表在 `albumlist[]`（**不是** `abslist`），`id` = 数字 `albumid`，
         * 可直接喂给 `getAlbumDetail`。失败返回空页（`items: []` / `isEnd: true`），不抛错。
         */
        searchAlbums,

        /**
         * 按关键词搜歌单（`ft=playlist`，免登录）。
         *
         * 列表在 `abslist[]`，`id` = 数字 `playlistid`，可直接喂给 `getSheetDetail`。
         * 失败返回空页，不抛错。
         */
        searchSheets,

        /**
         * 歌手歌曲（分页，**热度序**）。
         *
         * 接口：`GET …/r.s?stype=artist2music&artistid=<id>&pn=<page-1>&rn=<limit>`
         *
         * ⚠️ 两点已实测确认：
         * 1. `pn` **0-based**（`pn=0` 才是第一页）；
         * 2. **排序参数无效** —— 不加 `order`/`sort` 时返回的就是热度序
         *    （`pn=0` 前五：晴天 / 稻香 / 青花瓷 / 兰亭序 / 七里香）。
         *    所以本方法**不传**任何排序参数，注释在此说明「不是漏了」。
         *
         * 失败 → `{ songs: [], hasMore: false }`，不抛错。
         *
         * @param artistId 数字歌手 id
         * @param page 页码（1-based）
         * @param limit 每页条数（默认 100，上限 100）
         */
        async getArtistSongs(
            artistId: string,
            page: number,
            limit?: number,
        ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }> {
            const id = String(artistId ?? "").trim();
            if (!id) {
                return { songs: [], hasMore: false };
            }
            const pageNumber = normalizePage(page);
            const size = clampLimit(limit, KW_ARTIST_SONG_LIMIT, KW_ARTIST_SONG_MAX_LIMIT);
            try {
                const result = await fetchArtistSongPage(id, pageNumber, size);
                return { songs: result.songs, hasMore: result.hasMore, total: result.total };
            } catch (error) {
                deps.logger?.warn("kw 歌手歌曲拉取失败，返回空页", {
                    artistId: id,
                    page: pageNumber,
                    limit: size,
                    error: error instanceof Error ? error.message : String(error),
                });
                return { songs: [], hasMore: false };
            }
        },

        /**
         * 歌手详情 + 第一页热门歌曲（免登录）。
         *
         * ⚠️ **酷我没有独立的歌手详情接口**，所以这里只能拼出来：
         *
         * | 字段 | 来源 | 实测结果 |
         * | --- | --- | --- |
         * | `name` | `artist2music` 顶层 `artist` | ✅ 有（`周杰伦`） |
         * | `songs` | 同上 `musiclist`（热度序第一页） | ✅ 有 |
         * | `total` | 同上 `total` | ✅ 有（`1708`） |
         * | `avatar` / `description` / `songCount` / `albumCount` | **只有搜歌手接口给** | ❌ 这里拿不到 |
         *
         * 为什么不顺手再搜一次歌手名去补头像/简介：那要拿 `artist2music` 返回的名字
         * 再发一次 `ft=artist` 搜索（多一跳），且搜索结果需要按 `ARTISTID` 二次匹配，
         * 匹配不上就会挂上**别人**的头像 —— 宁缺毋滥。UI 层对缺头像有占位兜底，
         * 缺简介也只是少一段文字，都比「头像认错人」要好。
         * 需要简介/头像的调用方请走 `searchArtists()`（那里字段齐全）。
         *
         * 失败 → 空歌手（`name: ""`、`songs: []`），不抛错。
         *
         * @param artistId 数字歌手 id
         * @param limit 歌曲条数（默认 100，上限 100）
         */
        async getArtistDetail(artistId: string, limit?: number): Promise<IRemoteArtist> {
            const id = String(artistId ?? "").trim();
            const empty: IRemoteArtist = { platform: "kw", id, name: "", songs: [], total: 0 };
            if (!id) {
                return empty;
            }
            const size = clampLimit(limit, KW_ARTIST_SONG_LIMIT, KW_ARTIST_SONG_MAX_LIMIT);
            try {
                const result = await fetchArtistSongPage(id, 1, size);
                const total = result.total ?? result.songs.length;
                return {
                    ...empty,
                    name: result.artistName,
                    songs: result.songs,
                    total,
                    /**
                     * `kw` 的 `artist2music` 支持 `pn` 翻页（实测第 1/2 页零重复），
                     * 所以只要平台说还有更多就能继续拿。`rn` 单页上限 100，
                     * 1708 首要翻 17 页 —— 列表是虚拟滚动，翻得起。
                     */
                    hasMoreSongs: total > result.songs.length,
                };
            } catch (error) {
                deps.logger?.warn("kw 歌手详情拉取失败，返回空歌手", {
                    artistId: id,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },

        /**
         * 专辑详情 + 曲目（免登录）。
         *
         * 接口：`GET …/r.s?stype=albuminfo&albumid=<id>&rn=100&pn=<0-based>`
         *
         * 字段映射见 `IKwAlbumResponse`；特别提醒：
         * - 专辑名在 **`name`**（`falbum` / `title` 实测都是空串）；
         * - 发行日期在 **`pub`**（`2003-07-31`），本接口没有 `releasedate`；
         * - 封面优先 `hts_img`（已是 https）。
         *
         * 超过一页（100 首）会内部翻页，上限 `KW_ALBUM_MAX_PAGES` 页。
         * 失败 → 空专辑（`title: ""`），不抛错。
         *
         * @param albumId 数字专辑 id
         */
        async getAlbumDetail(albumId: string): Promise<IRemoteAlbum> {
            const id = String(albumId ?? "").trim();
            const empty: IRemoteAlbum = { platform: "kw", id, title: "", songs: [] };
            if (!id) {
                return empty;
            }
            try {
                return await fetchAlbumDetail(id);
            } catch (error) {
                deps.logger?.warn("kw 专辑详情拉取失败，返回空专辑", {
                    albumId: id,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },

        /**
         * 歌手专辑列表（免登录，**列表页口径：不带曲目**）。
         *
         * 接口：`GET …/r.s?stype=artist2album&ft=album&artistid=<id>&pn=<0-based>&rn=50`
         *
         * 实测（本轮亲自验）：
         * | 歌手 | artistid | 专辑数（`total`） | 分页验证 |
         * | --- | --- | --- | --- |
         * | 周杰伦 | 336 | 38 | 一页取全 |
         * | 林俊杰 | 1062 | 40 | 一页取全 |
         * | 邓紫棋 | 5371 | 62 | 50 + 12，零重复 |
         * | 张学友 | 896 | 127 | 50 + 50 + 27，零重复 |
         *
         * ⚠️ 三点口径差异，别当 bug：
         * 1. 酷我不统计数字单曲 / Remix，同一歌手比网易云少（周杰伦 kw 38 / wy 48）；
         * 2. 搜歌手接口的 `ALBUMNUM` 与本接口的 `total` **不是一回事**
         *    （林俊杰 `ALBUMNUM=82`，专辑列表只有 40 张）—— 想显示「共 N 张」要用
         *    本接口的 `total`，不要用 `IRemoteArtistBrief.albumCount`；
         * 3. `total` 是**专辑数**，不是曲目数（曲目数在每张的 `musiccnt` 里）。
         *
         * 失败 / id 非法 / 歌手没有专辑 → 空数组，**不抛错**（契约要求，调用方据此退化成
         * 「从已加载歌曲的 `albumId` 反推」）。
         *
         * @param artistId 数字歌手 id
         * @param limit 最多返回多少张（缺省 50，上限 200）
         */
        async getArtistAlbums(artistId: string, limit?: number): Promise<IRemoteAlbum[]> {
            const id = String(artistId ?? "").trim();
            /**
             * ⚠️ 必须自己挡「假 id」：酷我**不校验** `artistid`，
             * 实测 `artistid=0` → 返回 85 张**别人的**专辑（DJ Wave / 井上诗…）、
             * `artistid=-1` → 返回 30 张（李泉 / 채연…）。
             * 也就是说传垃圾 id 不会得到空结果，而是得到「别人家的专辑」——
             * 对用户来说这是「进了周杰伦的页看到别人的专辑」，比空列表糟糕得多。
             * 合法 id 一律是正整数（搜索接口给的 `ARTISTID`），所以在这里挡掉 0 / 负数 / 非数字。
             */
            const numericId = /^\d+$/.test(id) ? Number(id) : Number.NaN;
            if (!Number.isFinite(numericId) || numericId <= 0) {
                return [];
            }
            const size = clampLimit(limit, KW_ARTIST_ALBUM_LIMIT, KW_ARTIST_ALBUM_MAX_LIMIT);
            try {
                return await fetchArtistAlbums(id, size);
            } catch (error) {
                deps.logger?.warn("kw 歌手专辑列表拉取失败，返回空列表", {
                    artistId: id,
                    limit: size,
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        parseSongId(urlLike: string): string | null {
            const parsed = parseSheetLink(urlLike);
            return parsed.platform === "kw" && parsed.kind === "song" ? parsed.sheetId : null;
        },

        async getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
            try {
                return await getSheetDetail(sheetId);
            } catch (error) {
                throw toAdapterError(error, "kw", "getSheetDetail");
            }
        },

        /**
         * 歌单广场的分类标签（**免登录、免 header**）。
         *
         * 接口：`GET /newh5app/wapi/api/www/classify/playlist/getTagList`（移动端 WAPI，200）
         * - 响应 `data[]`：每组 `{ id, name, type:"list", data: [{ id, name, digest, img }] }`；
         * - 实测 **8 组**，其中 `有声系列`（id `103`）**组内是空数组** → 直接丢弃该组，
         *   否则 UI 会出现一个点了没内容的空分组；
         * - 组 id / 标签 id 都转成字符串（接口给的是数字串）。
         *
         * 失败返回 `[]`。
         */
        async getSheetTags(): Promise<ISheetTagGroup[]> {
            try {
                const response = await request({
                    platform: "kw",
                    url: `${KW_WAPI}/getTagList`,
                    dedupeKey: "kw:square:tags",
                });
                assertVerdictOk(response, "kw", "getTagList");

                const data = response.data as IKwTagListResponse;
                if (!isKwCodeOk(data?.code)) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷我歌单分类接口返回异常，请稍后再试",
                        `code=${data?.code} msg=${data?.msg ?? ""} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const groupList = Array.isArray(data?.data) ? data.data : [];
                const groups: ISheetTagGroup[] = [];
                for (const group of groupList) {
                    const groupId = group?.id != null ? String(group.id) : "";
                    const groupName = typeof group?.name === "string" ? group.name.trim() : "";
                    const items = Array.isArray(group?.data) ? group.data : [];
                    const seen = new Set<string>();
                    const tags: ISheetTagGroup["tags"] = [];
                    for (const item of items) {
                        const id = item?.id != null ? String(item.id).trim() : "";
                        const name = typeof item?.name === "string" ? item.name.trim() : "";
                        if (!id || !name || seen.has(id)) {
                            continue;
                        }
                        seen.add(id);
                        tags.push({ id, name });
                    }
                    if (!groupId || !groupName || !tags.length) {
                        continue;
                    }
                    groups.push({ id: groupId, name: groupName, tags });
                }

                // ⚠️ 把「专区」组挪到末尾（**只调整顺序，不删任何标签**）。
                //
                // 理由（实测，不是猜）：UI 会把 `groups[0].tags[0].id` 当默认分类**立刻**发一次
                // `getSheetSquare`，而「专区」组 17 个标签里有 **12 个在这个接口下 total=0**
                // （211/87/1/156/6/17/18/3/20/109/164/166，见 `docs` 里的探测记录），
                // 且该组恰好排在第一位 —— 默认选中就会直接落在空数据上，用户看到的是
                // 「这个分类下暂时没有拿到歌单」，很容易被当成功能坏了。
                // 该组里确实有 5 个可用标签（13 轻音乐 / 12 国风 / 143 铃声 / 147 K歌 / 9 佛乐），
                // 所以不能整组丢弃，只能排到后面。
                const emptyProneIndex = groups.findIndex(
                    (group) => group.id === KW_SQUARE_EMPTY_PRONE_GROUP_ID,
                );
                // 注意边界：它在**第 1 位**（实测就是），所以不能用 `index > 0` 判断 —— 那会把
                // 唯一需要移动的情况漏掉（这条单测就是为此写的）。已在末尾时不动。
                if (emptyProneIndex >= 0 && emptyProneIndex < groups.length - 1) {
                    const [emptyProne] = groups.splice(emptyProneIndex, 1);
                    groups.push(emptyProne);
                }

                return groups;
            } catch (error) {
                deps.logger?.warn("kw 歌单分类拉取失败，返回空分类", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 歌单广场：按分类取歌单（**免登录、免 header**）。
         *
         * 接口：`GET /newh5app/wapi/api/www/classify/playlist/getTagPlayList`
         *
         * ⚠️ **两个参数名是雷区**：
         * 1. 标签参数名是 **`id`**（不是 `tagId`）；
         * 2. 页码参数名是 **`pn`**（不是 `page`）。
         *    写错任何一个都**不会报错** —— HTTP 200 + `code:200` + `data.total:0` + `data.data:[]`，
         *    静默返回空列表，排查起来极容易误判成「这个标签没歌单」。
         *
         * 其余口径：
         * - `rn` 上限 200（实测传 200 回 198 条）；
         * - 总数在 `data.total`，**是数字**；单条歌单的 `total`/`listencnt` 却是字符串；
         * - `hasMore = page * limit < total`。
         *
         * 失败返回空页。
         */
        async getSheetSquare(query: ISheetSquareQuery): Promise<ISheetSquarePage> {
            const page = normalizePage(query?.page);
            const limit = clampSquareLimit(query?.limit);
            const tagId =
                typeof query?.tagId === "string" && query.tagId.trim()
                    ? query.tagId.trim()
                    : KW_SQUARE_DEFAULT_TAG_ID;

            try {
                const response = await request({
                    platform: "kw",
                    url: `${KW_WAPI}/getTagPlayList`,
                    params: {
                        // ⚠️ 必须是 `id`，写 `tagId` 会静默返回空
                        id: tagId,
                        // ⚠️ 必须是 `pn`，写 `page` 会静默返回空
                        pn: page,
                        rn: limit,
                    },
                    dedupeKey: `kw:square:${tagId}:${page}:${limit}`,
                });
                assertVerdictOk(response, "kw", "getTagPlayList");

                const data = response.data as IKwSquareResponse;
                if (!isKwCodeOk(data?.code)) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷我歌单广场接口返回异常，请稍后再试",
                        `id=${tagId} code=${data?.code} msg=${data?.msg ?? ""} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const rawList = Array.isArray(data?.data?.data) ? data.data?.data ?? [] : [];
                const sheets = rawList
                    .map(mapSquareSheet)
                    .filter((sheet) => sheet.id.length > 0 && sheet.title.length > 0);
                const total = toFiniteNumber(data?.data?.total);
                // `sheets.length > 0` 兜底：酷我的 `total` 是「近亿」量级（实测某标签 57 万），
                // 而平台真正的可分页深度远小于它，越界后 `data.data` 为空 —— 只看 total
                // 会让 UI 无限下拉到永远。
                const hasMore =
                    total != null
                        ? sheets.length > 0 && page * limit < total
                        : sheets.length >= limit;

                return { sheets, total, hasMore };
            } catch (error) {
                deps.logger?.warn("kw 歌单广场拉取失败，返回空页", {
                    id: tagId,
                    page,
                    limit,
                    error: error instanceof Error ? error.message : String(error),
                });
                return { sheets: [], hasMore: false };
            }
        },
        /**
         * 榜单列表（**免登录**）—— 解析 SSR 页面（**没有 JSON 接口**）。
         *
         * - 请求：`GET https://m.kuwo.cn/newh5app/ranklist`，`parse: "text"`；
         * - 解析：见 `parseKwToplistPage`（真实页面实测 22/22 命中，分 3 组但对外扁平）；
         * - 解析不出（页面结构变了 / 返回空）时**不抛错**：返回 `[]` 并告警一条 ——
         *   榜单页是多平台并排的，酷狗/网易云正常时不该因为酷我空而整页报错。
         *
         * ⚠️ 这里**不能**用 `assertVerdictOk`：`parse: "text"` 的 payload 是字符串，
         * `classifyResponse` 判不出业务码、verdict 恒为 `unknown`，硬套断言会把
         * 每次调用都打成异常（tx 歌单广场第一版就是这么踩的）。只判 HTTP 层。
         */
        async getToplists(): Promise<IRemoteSheet[]> {
            try {
                const response = await request({
                    platform: "kw",
                    url: KW_RANKLIST_URL,
                    parse: "text",
                    dedupeKey: "kw:toplist:list",
                });
                if (response.status >= 400) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷我榜单页面返回异常，请稍后再试",
                        `status=${response.status} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                const html =
                    typeof response.rawText === "string" && response.rawText
                        ? response.rawText
                        : typeof response.data === "string"
                            ? response.data
                            : "";
                const sheets = parseKwToplistPage(html);
                if (!sheets.length) {
                    deps.logger?.warn("kw 榜单页面解析出 0 条，页面结构可能已变更", {
                        htmlLength: html.length,
                    });
                }
                return sheets;
            } catch (error) {
                deps.logger?.warn("kw 榜单列表拉取失败，返回空列表", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return [];
            }
        },

        /**
         * 歌曲评论（**只读**，免登录）。
         *
         * ## 接口
         * `GET comment.kuwo.cn/com.s?type=get_comment&f=web&page=<1起>&rows=<N>&digest=15&sid=<数字rid>&uid=0&prod=newWeb`
         * - `page` 从 **1** 开始（与契约 `page` 同口径，不用换算）；
         * - 响应 `{ result, rows[], total, totalPage, currentPage, pageSize }`。
         *
         * ## 实测的坑
         * 1. ⚠️ **0 评论时响应结构会变**：从 `{rows, total, totalPage}` 变成
         *    `{ result:"ok", data:{ info:[], total:"0" } }` —— 没有 `rows`、`total` 还是**字符串**。
         *    同一形态在**页码超过 `totalPage`** 时也会出现（实测 `page=1000` vs `totalPage=814`）。
         *    按正常形状写死会解析崩，必须两种都吃（见 `IKwCommentsResponse`）；
         * 2. ⚠️ `rows` 上限 **30**（传 31 会被钳回 30 并改 `pageSize`）；
         * 3. `msg` 里含表情占位符（实测 `晴天[发火]`）→ 要清洗；
         * 4. **不要走** `m.kuwo.cn/newh5app/wapi/comment/*` 或 `/api/www/*`（实测全 404），
         *    评论服务在**独立域** `comment.kuwo.cn`。
         *
         * ## `total` 的口径（刻意只信第一页）
         * 结构变异的空结果里 `total` 恒为 `"0"`，即使这首歌有 2 万条评论（页码越界时）。
         * 所以只在 **`page === 1`** 时采信变异形状里的 `total`（那时「0 条」才是真话），
         * 越界页返回 `total: undefined` —— 否则 UI 会把「翻到底了」显示成「共 0 条评论」。
         *
         * ## `ok` 语义
         * 抛异常 / HTTP 失败 / 响应无法解析 → `ok:false`；请求成功但 0 条 → `ok:true` + `[]`。
         *
         * ## 排序（`sort`）
         * ⚠️ 这个老 CGI 没有排序参数（`order` 等实测无效果），所以这里忽略 `sort`、
         * 如实返回平台顺序，由渲染层（`useComment`）对每一页做本地排序。
         *
         * @param songId 数字歌曲 rid
         * @param page 页码（**1-based**）
         * @param limit 每页条数（缺省 20，上限 30）
         * @param sort 排序口径（本平台不支持，忽略；见上方说明）
         */
        async getComments(
            songId: string,
            page: number,
            limit?: number,
            sort?: CommentSort,
        ): Promise<IRemoteCommentPage> {
            const failed: IRemoteCommentPage = { comments: [], hasMore: false, ok: false };
            const rid = String(songId ?? "").trim();
            // 酷我只认数字 rid
            if (!/^\d+$/.test(rid)) {
                return failed;
            }
            const safePage = normalizePage(page);
            const size = clampLimit(limit, KW_COMMENT_PAGE_SIZE, KW_COMMENT_MAX_PAGE_SIZE);

            try {
                const response = await request({
                    platform: "kw",
                    url: KW_COMMENT_API,
                    // `com.s` 是老 CGI，不吃平台层的 JSON 解析（同 `r.s` 的理由），统一走宽松解析
                    parse: "text",
                    params: {
                        type: "get_comment",
                        f: "web",
                        page: safePage,
                        rows: size,
                        digest: 15,
                        sid: rid,
                        uid: 0,
                        prod: "newWeb",
                    },
                    dedupeKey: `kw:comment:${rid}:${safePage}:${size}`,
                });
                assertVerdictOk(response, "kw", "comment/get_comment");

                const data = loosePayloadOf(response) as IKwCommentsResponse | null;
                if (!data) {
                    throw makeWjError(
                        "WJ-2002",
                        "酷我评论返回内容无法解析，接口可能已变更",
                        `sid=${rid} page=${safePage} | ${response.rawText.slice(0, 200)}`,
                    );
                }
                // ⚠️ 正常响应带 `result: "ok"`；失败会有别的值（实测未见，防御性判断）
                if (typeof data.result === "string" && data.result && data.result !== "ok") {
                    throw makeWjError(
                        "WJ-2002",
                        "酷我评论接口返回异常，请稍后再试",
                        `sid=${rid} result=${data.result} | ${response.rawText.slice(0, 200)}`,
                    );
                }

                // 两种形状：正常走 `rows`，变异形状走 `data.info`
                const rawList = Array.isArray(data.rows)
                    ? data.rows
                    : Array.isArray(data?.data?.info)
                        ? data.data.info
                        : [];
                const comments = rawList
                    .map(mapKwComment)
                    .filter((item): item is IRemoteComment => Boolean(item));

                const totalFromNormal = toFiniteNumber(data.total);
                const totalFromVariant = toFiniteNumber(data?.data?.total);
                const total =
                    totalFromNormal ?? (safePage === 1 ? totalFromVariant : undefined);
                const totalPage = toFiniteNumber(data.totalPage);
                const currentPage = toFiniteNumber(data.currentPage) ?? safePage;
                const hasMore =
                    comments.length > 0 &&
                    (totalPage != null
                        ? currentPage < totalPage
                        : total != null && safePage * size < total);

                return { comments, total, hasMore, ok: true };
            } catch (error) {
                deps.logger?.warn("kw 评论拉取失败，返回 ok:false（UI 显示「无法获取评论」）", {
                    songId: rid,
                    page: safePage,
                    limit: size,
                    error: error instanceof Error ? error.message : String(error),
                });
                return failed;
            }
        },

        /**
         * 榜单详情（**免登录**）—— 返回**全量**曲目。
         *
         * 接口：`GET /newh5app/wapi/api/www/bang/bang/musicList?bangId=<sourceid>&pn=<page>&rn=30`
         * - ⚠️ `bangId` 必须是**列表里的 `sourceid`**（16 / 93 / 17…），
         *   不是同项那个 `id`（489927…）—— 用错编号拿到空列表；
         * - ⚠️ `pn` **从 1 开始**，`rn` **上限 30**（传 50/100 直接 `code:-1`）；
         * - 榜单共 50 / 100 / 300 首不等，所以内部从 `pn=1` 翻页，直到取满 `data.num`
         *   或某页返回空（上限 `KW_TOPLIST_MAX_PAGES` = 10 页 = 300 首，防死循环）。
         *
         * 曲目字段与歌单一致（`rid` / `name` / `artist` / `album` / `duration`（秒）/
         * `albumpic`），所以直接复用 `mapSong`，只把 `rid` 垫到 `id` 上。
         * 榜单详情接口**不返回榜单名**（只有 `num` / `img` / `pub`），标题给兜底文案。
         *
         * 失败返回**空歌单**（不抛错）。
         */
        async getToplistDetail(toplistId: string): Promise<IRemoteSheet> {
            const bangId = String(toplistId ?? "").trim();
            const empty: IRemoteSheet = {
                platform: "kw",
                id: bangId,
                title: bangId ? `酷我榜单 ${bangId}` : "",
                declaredTotal: 0,
                songCount: 0,
                degraded: false,
                songs: [],
            };

            try {
                if (!bangId) {
                    throw makeWjError("WJ-2001", "酷我榜单 id 为空", String(toplistId));
                }

                const songs: IRemoteSong[] = [];
                const seen = new Set<string>();
                let declaredTotal = -1;
                let artwork: string | undefined;

                for (let page = 1; page <= KW_TOPLIST_MAX_PAGES; page++) {
                    const response = await request({
                        platform: "kw",
                        url: KW_BANG_API,
                        params: { bangId, pn: page, rn: KW_TOPLIST_PAGE_SIZE },
                        dedupeKey: `kw:toplist:detail:${bangId}:${page}`,
                    });
                    assertVerdictOk(response, "kw", "bang/musicList");

                    const data = response.data as IKwToplistDetailResponse;
                    if (!isKwCodeOk(data?.code)) {
                        throw makeWjError(
                            "WJ-2002",
                            "酷我榜单接口返回异常，请稍后再试",
                            `bangId=${bangId} pn=${page} code=${data?.code} msg=${data?.msg ?? ""} | ${response.rawText.slice(0, 200)}`,
                        );
                    }

                    const total = toFiniteNumber(data?.data?.num);
                    if (declaredTotal < 0 && total != null && total >= 0) {
                        declaredTotal = total;
                    }
                    if (!artwork) {
                        artwork = normalizeToplistCover(data?.data?.img);
                    }

                    const rawList = Array.isArray(data?.data?.musicList) ? data.data.musicList : [];
                    if (!rawList.length) {
                        // 空页 = 到头（`num` 偏大时的兜底），也可能是 `bangId` 无效
                        break;
                    }

                    for (const raw of rawList) {
                        if (raw?.rid == null) {
                            continue;
                        }
                        // 歌单那边的字段名是 `id`，榜单是 `rid` —— 垫一层后复用同一个映射
                        const mapped = mapSong({ ...raw, id: raw.rid });
                        if (!mapped || seen.has(mapped.id)) {
                            continue;
                        }
                        seen.add(mapped.id);
                        songs.push(mapped);
                    }

                    // 已取满（`num` 是权威总数）或本页不满 → 收尾
                    if (declaredTotal >= 0 && songs.length >= declaredTotal) {
                        break;
                    }
                    if (rawList.length < KW_TOPLIST_PAGE_SIZE) {
                        break;
                    }
                }

                if (declaredTotal > songs.length) {
                    deps.logger?.warn("kw 榜单曲目只拉到分页上限，可能不完整", {
                        bangId,
                        collected: songs.length,
                        declaredTotal,
                        maxPages: KW_TOPLIST_MAX_PAGES,
                    });
                }

                return {
                    ...empty,
                    artwork: artwork ?? songs[0]?.artwork,
                    declaredTotal: declaredTotal < 0 ? songs.length : declaredTotal,
                    songCount: songs.length,
                    degraded: false,
                    songs,
                };
            } catch (error) {
                deps.logger?.warn("kw 榜单详情拉取失败，返回空歌单", {
                    toplistId: bangId,
                    error: error instanceof Error ? error.message : String(error),
                });
                return empty;
            }
        },
    };

    return adapter;
}

/** 默认实例（无依赖注入；上层直接 `import { kwAdapter }`） */
export const kwAdapter = createKwAdapter();

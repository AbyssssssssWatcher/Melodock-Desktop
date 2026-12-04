/**
 * @file platform-adapter/main/types.ts
 * @description
 * 平台适配器的对外契约（T09/T10 正式版）。
 *
 * 设计要点：
 * 1. **`IRemoteSong` 直接兼容 `IMusic.IMusicItem`**（`platform` + `id` + `title` + `artist` + `duration` + `artwork`），
 *    这样 `replaceSheetMusicList(songs)` 拿到就能落库，导入歌单不需要中间转换层；
 * 2. **错误统一是 `IWjError`**（`code: WJ-2001/2002/2003/2004`），由 `parseSheet` 区分
 *    「链接无效」（用户输入问题）与「接口挂了」（可重试）；
 * 3. **`request` 可注入**：单测用假请求跑离线 fixture，不打真实网络。
 */

/**
 * 适配器可处理（搜索 / 解析）的平台。
 *
 * 与 `RESOLVABLE_PLATFORMS`（`src/common/constant.ts`）的关系是 **`SheetPlatform ⊇ RESOLVABLE_PLATFORMS`**：
 * 本联合类型还包含**只做搜索、不做链接解析**的平台（当前是 `mg` 咪咕 —— 见
 * `adapters/migu.ts` 的 `importSource: false`）。`RESOLVABLE_PLATFORMS` 保持「六家链接解析」
 * 口径不变，`platform-enums.test.ts` 守着这层包含关系。
 *
 * ⚠️ 「能解析歌单」≠「能登录」：`kg` / `kw` / `qishui` 只做歌单解析与聚合，没有账号体系；
 * 能不能登录只认 `ACCOUNT_PLATFORMS`（`src/common/constant.ts`，严格 `wy` / `tx`）。
 * `hw` / `am` 不在这里 —— 它们只到「链接识别 + `IMPORT_ONLY`」，没有适配器实现
 * （见 `url-parser.NO_AUDIO_SOURCES`）；「能识别」对应的是另一套 `ParsedPlatform`。
 *
 * 关于 `qishui`：它曾经被判定「不可解析」（分享页 CSR 空壳 + `X-Argus` 签名），
 * 该结论已被实测推翻 —— 详见 `adapters/qishui.ts` 文件头。现在它是**真实实现**，
 * 但只覆盖「歌单 / 单曲元信息」，**不提供播放取址**（luna 只给列表不给播放地址）。
 */
import type { RemoteBridgeResolver } from "./remote-bridge";

export type SheetPlatform = "wy" | "tx" | "kg" | "kw" | "qishui" | "bodian" | "mg";

/** 统一歌曲结构（与 `IMusic.IMusicItem` 兼容，可直接喂 `replaceSheetMusicList`） */
export interface IRemoteSong extends IMusic.IMusicItem {
    /** 平台 */
    platform: SheetPlatform;
    /** 歌曲 id：wy = 数字 id 字符串；tx = **mid**（不是 songid）；kg = `hash`；qishui = 数字 track_id */
    id: string;
    /** 歌名 */
    title: string;
    /** 歌手（`/` 分隔，与 MF 的 `IMusicItem.artist` 一致） */
    artist: string;
    /** 歌手数组（保留多歌手，便于聚合去重与统计） */
    artists?: string[];
    /** 时长（秒，整数） */
    duration: number;
    /** 专辑名 */
    album?: string;
    /** 专辑 id：wy = 数字 album id；tx = albummid */
    albumId?: string;
    /** 封面（https 绝对地址；接口未给时为 undefined 由 UI 占位） */
    artwork?: string;
    /**
     * 原始平台对象（保留平台特有字段，供取址 / 歌词 / 聚合复用）。
     *
     * - wy：`fee` / `pay` / `al` / `ar` …
     * - tx：`file`（各档位 `media_mid`）/ `pay` …
     * - kg：`320hash` / `sqhash` / `mvhash` / `privilege` / `pay_type` /
     *   `filesize` / `extname` / `trans_param`（**取址要用，不许在映射时丢掉**）
     * - qishui：luna 的整条 `track`（`bit_rates` / `audition_info` / `vid` …；
     *   ⚠️ **不含播放地址**，汽水只做列表导入，播放走用户自己的音源）
     */
    $raw?: unknown;
}

/** 统一歌单结构 */
export interface IRemoteSheet {
    platform: SheetPlatform;
    /** 歌单 id */
    id: string;
    title: string;
    artwork?: string;
    creator?: string;
    description?: string;
    /** 平台声明的歌曲总数（**歌曲口径**，不含视频 / 非歌曲条目） */
    declaredTotal: number;
    /** 实际解析到的歌曲数 */
    songCount: number;
    /** 是否需要登录才能看全（未登录解析私密歌单时为 true） */
    degraded: boolean;
    songs: IRemoteSong[];
    /**
     * 适配器附加的诊断信息（**不落库**，只给导入边界文案用）。
     *
     * 目前只有 qishui 用：`{ skipped: { video, nonTrack } }` ——
     * 汽水的 `count_tracks` 统计 media 条数（含视频），跳过项必须单独报出来，
     * 否则用户会看到「另有 2 首超出平台返回上限未导入」这种错误解释。
     * `importer-decide.computeBoundary` 会读这里。
     */
    $raw?: unknown;
}

/**
 * 歌单广场的**单个分类标签**。
 *
 * 各平台语义不同，`id` 的含义也各不相同（适配器自己解释，上层只透传）：
 * - `wy`：`id` = 中文标签名（接口的 `cat` 参数要的是名字，不是 id）
 * - `tx`：`id` = 数字 `categoryId`（另有隐式排序维 `sortId`，适配器内部固定用「最热」）
 * - `kw`：`id` = 数字标签 id（移动端 WAPI 的 `id` 参数）
 * - `kg`：**没有真实分类**，只提供伪标签（见 `kg.ts` 说明）
 */
export interface ISheetTag {
    /** 平台侧标签标识（见上方说明，适配器解释） */
    id: string;
    /** 展示名（中文） */
    name: string;
}

/** 分类分组（平台的「语种 / 风格 / 场景…」这一层） */
export interface ISheetTagGroup {
    /** 分组 id（平台给的，或适配器自己编的稳定串） */
    id: string;
    /** 分组名 */
    name: string;
    /** 组内标签 */
    tags: ISheetTag[];
}

/** 歌单广场查询 */
export interface ISheetSquareQuery {
    /** 标签 id（`ISheetTag.id`） */
    tagId: string;
    /** 页码，**从 1 开始**（适配器负责换算成各平台的 offset / sin / pn） */
    page: number;
    /** 每页条数，适配器会按平台上限钳制（wy 100 / tx 60 / kg 30 / kw 200） */
    limit?: number;
}

/**
 * 歌单广场里的**歌单摘要**（比 `IRemoteSheet` 轻）。
 *
 * 列表接口不返回曲目，所以这里没有 `songs` / `degraded`；
 * 点进去仍然复用「网络歌单页」，由 `getSheetDetail` 拉全量。
 */
export interface IRemoteSheetBrief {
    platform: SheetPlatform;
    /** 歌单 id（可直接拼进 `/main/musicsheet/<platform>/<id>`） */
    id: string;
    title: string;
    artwork?: string;
    creator?: string;
    description?: string;
    /** 平台声明的歌曲数（**tx 的列表接口不返回，为 undefined**） */
    songCount?: number;
    /** 播放量（`wy` / tx / kg / kw 都有，kw 返回字符串，适配器已转数字） */
    playCount?: number;
    /**
     * 该条目其实是「电台 / 推荐场景」而非普通歌单时给 `radio`。
     *
     * F 侧（`melodockNormalize` → `homeCards`）据此渲染「电台」徽标，并把点击从
     * 「打开歌单」改为「直接起 FM」。普通歌单 / 专辑不填（保持 undefined）。
     */
    type?: "playlist" | "radio";
    /**
     * `type: "radio"` 时随卡片带回的 FM 启动选择。
     *
     * 汽水的推荐场景是「以某个 scene 起一条私人 FM」，所以这里带
     * `{ mode: "SCENE_RCMD", scene: <场景 id> }`；点击时 F 会把它当作
     * `getPersonalFm` 的选择参数透传回来。
     */
    personalFm?: { mode: string; scene: string | null };
}

/**
 * 平台搜索结果的一页（**专辑 / 歌单搜索共用**）。
 *
 * 为什么不用 `IPlatformSearchResult`：那个是「歌曲搜索」的口径
 * （`keyword` / `page` / `pageSize` / `totalCapped`），而专辑 / 歌单搜索的
 * 调用方（搜索页的两个分页）只需要「这一页有什么 + 还有没有下一页」。
 *
 * `total` 缺失时调用方**只能靠 `isEnd` 判断**，不要按「本页是否满」自己推
 * —— kw 的 `TOTAL` 是字符串、wy 的 `hasMore` 与 `albumCount` 口径不同，已由适配器归一。
 */
export interface ISearchPage<T> {
    /** 本页条目（**已剔除缺 id / 缺标题的空壳**） */
    items: T[];
    /** 平台声明的命中总数（拿不到就 undefined） */
    total?: number;
    /** 是否已到末尾 */
    isEnd: boolean;
}

/**
 * 专辑摘要（搜索结果 / 列表用，**不带曲目**）。
 *
 * 与 `IRemoteAlbum` 的区别：`IRemoteAlbum` 带 `songs`，是「专辑详情」的口径；
 * 搜索接口不返回曲目，硬塞 `songs: []` 容易让人以为「这专辑是空的」。
 *
 * 点进去仍然复用 `getAlbumDetail(platform, id)` 拉全量曲目。
 */
export interface IRemoteAlbumBrief {
    platform: SheetPlatform;
    /** ⚠️ tx = albumMid（字符串）/ kw = 数字 albumid / wy = 数字 album id */
    id: string;
    title: string;
    artwork?: string;
    /** 歌手名，多人用 `/` 分隔（与本文件 `IRemoteAlbum.artist` 同口径） */
    artist?: string;
    /** 发行日期（原样字符串，各家格式可能不同） */
    publishDate?: string;
    /** 唱片公司 */
    company?: string;
    /** 曲目数 */
    songCount?: number;
}

/**
 * 歌手摘要（搜索结果 / 列表用）。
 *
 * ⚠️ `id` 语义各家不同：
 * - `tx`：`singerMID`（字符串，如 `0025NhlN2yWrP4`）
 * - `kw`：数字 `artistid`（如 `336`）
 * - `wy`：数字 artist id（如 `6452`）
 */
export interface IRemoteArtistBrief {
    platform: SheetPlatform;
    id: string;
    name: string;
    /** 头像（大图优先；拿不到时 undefined，UI 用占位） */
    avatar?: string;
    /** 外文名 / 别名（`Jay Chou` 这种），UI 可作副标题 */
    alias?: string[];
    songCount?: number;
    albumCount?: number;
}

/** 歌手详情（含第一页热门歌曲） */
export interface IRemoteArtist extends IRemoteArtistBrief {
    /** 简介（`tx` 有、`wy` 没有、`kw` 只有搜索接口里的 desc） */
    description?: string;
    /** 粉丝数（`kw` 有、`tx` 要额外请求、`wy` 没有） */
    fansCount?: number;
    /** 热门歌曲（已按平台热度排序） */
    songs: IRemoteSong[];
    /** 该歌手歌曲总数（用于「还有更多」判断） */
    total?: number;
    /**
     * 首屏之后**能不能再翻一页**（可选能力）。
     *
     * 和 `total` 是两件事，别混：
     * - `total` 是「平台上一共有多少首」（`tx` 周杰伦 = 979），用来渲染「共 979 首」；
     * - 本字段是「`getArtistSongs(page + 1)` 会不会给新数据」。
     *
     * 为什么必须有它：`getArtistDetail` 一次只给热门前 N 首，**光看 `total > songs.length`
     * 推不出能不能翻**。`tx` 的 `begin`/`num` 参数实测无效（第 2 页必然空），但
     * `total` 是 979，按总数推就会判成「还有下一页」—— 页面一加载底部就发一次
     * 注定为空的请求，用户看到 loading 闪一下再变「已经到底了」。
     *
     * 各平台实测：
     * - `tx`：**`false`**（一次 30 首，接口不支持翻页）
     * - `kw` / `wy`：`true`（`pn` / `offset` 正常）
     *
     * 缺失时调用方按 `false` 处理（宁可少翻页，不要白发请求）。
     */
    hasMoreSongs?: boolean;
}

/**
 * 单条评论（只读）。
 *
 * 字段是三家平台的交集，各家多出来的信息（`encrypt_uin` / `vip` / `beReplied`）
 * 一律不带 —— UI 只展示这些。
 */
export interface IRemoteComment {
    /** 评论 id（平台自己的，可能重复，不要当 React key 的唯一来源） */
    id?: string;
    /** 昵称 */
    nickName: string;
    /** 头像（https 绝对地址；拿不到时 undefined，UI 用占位） */
    avatar?: string;
    /** 正文（已清洗：去 HTML 标签 / 表情图占位符 / 实体） */
    comment: string;
    /** 点赞数 */
    like?: number;
    /**
     * 时间戳（**统一成秒级**）。
     *
     * 三家原始口径不同：wy 是毫秒、tx 是秒、kw 是 `"YYYY-MM-DD HH:mm:ss"` 字符串，
     * 适配器内部已归一，UI 直接乘 1000 给 `Date`。
     */
    createAt?: number;
    /** IP 归属地（只有 wy 稳定给） */
    location?: string;
}

/**
 * 评论排序。
 *
 * - `hot`：按点赞数 / 平台热度排序（默认）
 * - `time`：按时间倒序（最新在前）
 *
 * ⚠️ **平台能力不同**，调用方不要假设「传了就一定全局有序」：
 * - `tx`：**真排序**。`hot` → `cmd=6`（热评池，按点赞降序，实测忽略 `pagenum`，
 *   只能看第一页）；`time` → `cmd=8`（最新，时间倒序，可翻页）。
 * - `wy` / `kw`：接口**没有**排序参数（网易云的 `sortType` 实测被忽略，
 *   三个值返回完全相同的数据）。适配器如实返回平台的顺序，由渲染层
 *   （`useComment`）对**每一页**做本地排序 —— 跨页仍不是全局有序，
 *   但用户看到的每一屏是按所选列排好的。
 */
export type CommentSort = "hot" | "time";

/**
 * 评论一页。
 *
 * ⚠️ **`ok` 和 `comments` 是两件事**，UI 必须分开处理：
 * - `ok: false` → 请求失败 / 平台不支持 → 显示「无法获取评论」
 * - `ok: true` + `comments: []` → 平台明确说「这首歌没有评论」→ 显示「暂无评论」
 *
 * 不这么分的话，「网络挂了」和「真的没人评论」在界面上长得一模一样，
 * 用户会以为是歌冷门，实际是请求失败。
 */
export interface IRemoteCommentPage {
    comments: IRemoteComment[];
    /** 平台声明的评论总数（拿不到时 undefined） */
    total?: number;
    /** 是否还有下一页（平台按「本页是否满 + total」自己算） */
    hasMore: boolean;
    /**
     * 本次请求是否成功。
     *
     * 平台不支持 / 网络失败 / 解析失败 → `false`（此时 `comments` 为空数组，
     * 但调用方**不要**把它当成「没有评论」）。
     */
    ok: boolean;
}

/**
 * 歌曲的互动数据。
 *
 * ⚠️ 三项**都不是所有平台都有**，拿不到就是 `undefined`，UI 不显示即可：
 * - 评论数：三家都有（其实从 `getComments().total` 也能拿）
 * - 收藏数：**只有 QQ 音乐有**，且平台只给展示文案（`"5700w+"`），数字被截断
 * - 点赞数：三家都没有歌曲级的（`like` 只是单条评论的点赞）
 */
export interface IRemoteSongStats {
    /** 评论数 */
    commentCount?: number;
    /**
     * 收藏数的**展示文案**，原样展示，如 `"5700w+"`。
     *
     * 为什么不给 number：QQ 音乐的 `m_numbers` 把晴天和 YOASOBI 都返回成 `1000001`
     * （被截断），而 `m_show` 是 `"5700w+"` / `"230w+"`，后者才是用户看到的。
     * 自己转数字会得到一个假精确的值。
     */
    favoriteText?: string;
    /**
     * 本次查询**失败**（网络异常 / 接口返回异常码 / id 转换失败）。
     *
     * ⚠️ 与「平台确实没有这个字段」是两件事，绝不能混：
     * - `{}`（无此字段）= 平台就是没有收藏数（网易云 / 酷我），**可以缓存**；
     * - `{ failed: true }` = 这次没问到，下次可能就有，**不许缓存**。
     *
     * 历史缺陷：两者都返回 `{}`，而渲染进程的 10 分钟缓存把 `{}`
     * 当有效结果缓存 —— 一次网络抖动会让这首歌 10 分钟内都「没有收藏数」，
     * 用户看到的就是「收藏数时有时无」。
     *
     * 消费方（`renderer/core/media-source/song-social.ts` 的缓存层）拿到 `failed`
     * 会**跳过写缓存**（下次挂载重试），而不是把失败当成「平台没有」缓存 10 分钟。
     */
    failed?: boolean;
}


/** 专辑详情（含曲目） */
export interface IRemoteAlbum {
    platform: SheetPlatform;
    /** ⚠️ `tx` = `albumMid`；`kw` = 数字 `albumid`；`wy` = 数字 album id */
    id: string;
    title: string;
    artwork?: string;
    /** 专辑歌手名（可能多人，`/` 分隔） */
    artist?: string;
    /** 发行日期（原样字符串，如 `2003-07-31`；各家格式可能不同） */
    publishDate?: string;
    description?: string;
    /** 唱片公司 */
    company?: string;
    songs: IRemoteSong[];
    total?: number;
}

/** 歌单广场一页结果 */
export interface ISheetSquarePage {
    sheets: IRemoteSheetBrief[];
    /** 平台声明的该标签下总数（拿不到时 undefined，UI 只能靠 hasMore） */
    total?: number;
    /** 是否还有下一页（适配器按「本页是否满 + total」自己算，**不要直接信平台的 more 字段**） */
    hasMore: boolean;
}

/** 搜索结果 */
export interface IPlatformSearchResult {
    platform: SheetPlatform;
    keyword: string;
    /** 页码（从 1 开始） */
    page: number;
    pageSize: number;
    /** 平台声明的命中总数 */
    total: number;
    /** 是否已到末尾 */
    isEnd: boolean;
    /**
     * 平台返回的总数是否有硬顶（tx 的 `totalnum` 封顶 999）。
     * UI 应提示「已到平台返回上限」而不是「没有更多结果」。
     */
    totalCapped?: boolean;
    songs: IRemoteSong[];
}

/** `parseSheet` 的结果：歌单或单曲 */
export type IParseSheetResult =
    | { kind: "sheet"; sheet: IRemoteSheet }
    | { kind: "song"; song: IRemoteSong };

/**
 * 首页 feed 的三类卡片。
 *
 * - `daily` 每日推荐（平台个性化/匿名推荐列表）
 * - `hot`   热歌榜
 * - `new`   新歌榜
 *
 * 各平台的可得性**不一致**（实测结论见 `getFeed` 实现处的注释）：
 * wy 三类全有；tx 有 hot/new；kg 只有 hot；kw 三类皆无（不实现该方法）。
 */
export type FeedKind = "daily" | "hot" | "new";

/** 请求注入（默认 `platformRequest`） */
export interface IAdapterRequestOptions {
    platform: string;
    url: string;
    method?: "GET" | "POST";
    /**
     * 额外/覆盖请求头。
     *
     * 目前只有 qishui 用到：luna 接口用 `Luna/19.1.0 Android` 最稳（实测其它 UA 也行，
     * 但这不是我们该赌的地方），SSR 分享页则用桌面 Chrome UA。
     * 其它适配器的固定头由 `platform-http` 的 `PLATFORM_HEADERS` 统一注入，不需要传。
     */
    headers?: Record<string, string>;
    params?: Record<string, string | number | boolean | undefined | null>;
    body?: unknown;
    parse?: "json" | "jsonp" | "text" | "buffer";
    timeoutMs?: number;
    dedupeKey?: string;
    /**
     * 是否携带登录态（默认 `true`）。
     *
     * 需要主进程先 `configurePlatformHttp({ cookieProvider })` 注入凭证来源；
     * 没有凭证时自动匿名。目前只有「账号日推」这类**必须登录才有个性化**的接口
     * 会显式关心它。
     */
    withAuth?: boolean;
    /**
     * 鉴权失败时是否匿名重试一次（默认 `true`）。
     *
     * ⚠️ 账号日推必须传 `false`：接口的语义是「登录了才有个性化」，
     * 匿名重试只会再拿一次失败、还多打一次请求，更糟的是会把
     * `degraded` 后的结果当成正常数据。
     */
    autoDowngrade?: boolean;
    /** 关闭请求合并（默认 `false`） */
    skipDedupe?: boolean;
}

/** 请求返回（与 `platformRequest` 兼容的最小形态） */
export interface IAdapterResponse<T> {
    data: T;
    status: number;
    url: string;
    rawText: string;
    verdict: string;
    elapsedMs?: number;
    /**
     * 本次请求是否**真的带上了登录凭证**。
     *
     * `withAuth: true` 只是「允许带」——没有凭证时 `platformRequest` 会自动匿名，
     * 请求照样成功。所以「接口有返回」不等于「这是私人数据」：
     * 账号日推必须靠这个字段区分「个性化结果」和「匿名兜底的公共结果」。
     */
    authed?: boolean;
}

/** 可注入的请求函数 */
export type AdapterRequest = (
    options: IAdapterRequestOptions,
) => Promise<IAdapterResponse<unknown>>;

/**
 * 收藏写入（「同步到平台『我喜欢』」）的结果语义。
 *
 * ⚠️ **四态必须分开**，调用方要靠它决定提示文案：
 * - `ok`：平台侧已经是目标状态（**天然幂等**：本来就是这个状态也算成功）
 * - `not_logged_in`：没登录 / 凭证缺关键字段。**此时不应发请求**（见各适配器实现）
 * - `unsupported`：平台侧没有可用的写端点（当前只有 kg）
 * - `failed`：发出去了但失败（风控 / 业务码 / 网络）
 */
export type SetSongLikedReason = "ok" | "not_logged_in" | "unsupported" | "failed";

/**
 * 收藏写入时附带的展示元数据（**可选**，目前只有酷狗用）。
 *
 * 三个字段都来自「用户点♥️的那首歌」自身的数据：
 * - `title`：`IMusicItem.title`
 * - `albumId`：酷狗条目的 `album_id`
 * - `mixSongId`：酷狗条目的 `mixsongid`（官方客户端的混音 id）
 */
export interface ISetSongLikedMeta {
    /** 歌名（写进歌单行的展示名） */
    title?: string;
    /** 专辑 id（酷狗的 `album_id`） */
    albumId?: string;
    /** 混音 id（酷狗的 `mixsongid`；拿不到就是 0） */
    mixSongId?: string;
}

/**
 * 收藏写入的入参。
 *
 * 只带「平台 + 平台自己的歌曲 id」，**不跨平台匹配**：
 * 用户点♥️的那首歌本来就属于某个平台（日推 / 推荐歌单 / 搜索结果都带 `platform`），
 * 直接写那个平台的「我喜欢」——不做「把网易云的歌认成 QQ 音乐的歌」这种匹配。
 */
export interface ISetSongLikedInput {
    /** 平台 key（`wy` / `tx` / `kg` …） */
    platform: string;
    /**
     * 写接口需要的**展示元数据**（可选；只有酷狗真的用得上）。
     *
     * 为什么需要：酷狗的 `playlist_tracks_add` 收的是
     * `"${name}|${HASH}|${albumId}|${mixSongId}"` 这样一个字符串 —— 只有 `hash`
     * 是 id，另外三个是写进歌单行里的展示字段。缺了它们，加进去的那一行在
     * **官方客户端**里会显示成空名字的坏行。
     *
     * ⚠️ 这里只放三个**标量**，不放整份 `$raw`：跨 IPC 的载荷越小越好，
     * 而且 `$raw` 里可能夹着平台返回的敏感字段（不能因为「顺手」就整包传过去）。
     * 取不到时允许缺失（酷狗侧会退化成 `""|HASH|0|0`，见 `kg.ts` 的注释）。
     */
    meta?: ISetSongLikedMeta;
    /**
     * 歌曲 id（**本适配器的 id 口径**）：
     * - `wy`：数字歌曲 id 字符串
     * - `tx`：**songmid**（数字 songid 由适配器内部换算）
     * - `kg`：`hash`
     */
    id: string;
}

/** 收藏写入的结果 */
export interface ISetSongLikedResult {
    /** 是否成功（`reason === "ok"`） */
    ok: boolean;
    /** 结果分类（见 {@link SetSongLikedReason}） */
    reason: SetSongLikedReason;
    /**
     * 诊断信息（**内部用，不许直接展示，且不许包含任何凭证 / cookie / token**）。
     *
     * 只允许放业务码一类的短字符串，例如 `code=301`、`missing_mid`、`missing_csrf`。
     */
    detail?: string;
}

/**
 * tx 的收藏写入端口（**由主进程注入**，适配器自己不去 import 内置 `qq-api` 数据面）。
 *
 * 为什么抽成端口：`resources/qq-api` 的写路由跑在 `src/main/qq-api`（axios + 子进程管理），
 * 而 `platform-adapter` 是被单测与渲染侧共享的纯逻辑层。适配器直接 import 那个模块会把
 * 子进程管理器拖进每个引用 tx 适配器的测试里；抽成端口后，生产在 `tx.ts` 里惰性取实现，
 * 单测直接注入假实现。
 */
export interface ITxSongLikeWriter {
    /**
     * 调 `POST /user/song/like`。
     *
     * @param input 数字 songid + mid + 目标状态
     * @returns `ok` / `needLogin` / `error`（**不抛异常**，由 `data.ts` 收敛）
     */
    (input: { id: number; mid: string; liked: boolean }): Promise<{
        ok: boolean;
        /** 未登录（QQ 会话缺失 / 失效） */
        needLogin?: boolean;
        /** 失败原因（**不含凭证**） */
        error?: string;
    }>;
}

/**
 * tx 的「我喜欢」读取端口（**由主进程注入**，与 {@link ITxSongLikeWriter} 同源）。
 *
 * 返回的是 `qq-api` 数据面归一后的 `MeloPage<MeloSong>` 形状（这里用结构化子集声明，
 * 避免 `platform-adapter` 顶层依赖 `@main/qq-api/data`）。
 *
 * 约定：**不抛异常**；失败时 `items: []` + `error`；未登录时 `needLogin: true`。
 */
export interface ITxLikedReader {
    /**
     * 取一页「我喜欢」。
     *
     * @param page 页码（**1 基**）
     * @param limit 每页条数（适配器按平台上限钳制）
     * @returns 一页歌曲 + 是否还有下一页
     */
    (page: number, limit?: number): Promise<{
        items: Array<{
            /** songmid */
            id: string;
            /** 数字 songid（可选，本方法不需要） */
            songId?: string;
            name: string;
            /** 多歌手，` / ` 分隔 */
            singer: string;
            album?: string;
            /** 时长（秒） */
            duration?: number;
            /** 封面 */
            cover?: string;
        }>;
        hasMore: boolean;
        nextOffset?: number;
        needLogin?: boolean;
        error?: string;
    }>;
}

/** 适配器依赖 */
export interface IAdapterDeps {
    /** 请求实现（默认 `platformRequest`） */
    request?: AdapterRequest;
    /** 日志（默认不输出） */
    logger?: {
        info(message: string, extra?: unknown): void;
        warn(message: string, extra?: unknown): void;
    };
    /** 批量拉歌曲详情时的分片大小（默认 200；失败自动降 50） */
    songDetailBatchSize?: number;
    /**
     * 登录态 cookie 读取口（**读明文 cookie 串**，与 `platform-http` 的
     * `cookieProvider` 同源）。
     *
     * 为什么需要：`withAuth: true` 只能让出网口把 cookie 塞进请求头，
     * 拿不到「cookie 里到底是什么」；而 tx 的业务请求必须自己从 cookie 里
     * 取出 `musicId` / `musicKey` 拼 `authst` comm（见 `@shared/platform-http/main/tx-auth`）。
     *
     * 不注入时回落到 `getPlatformHttpConfig().cookieProvider`（生产路径），
     * 单测可注入假实现，避免改全局配置。
     *
     * @param platform 平台标识
     * @returns cookie 串；未登录返回 null
     */
    cookieProvider?: (platform: string) => Promise<string | null>;
    /**
     * tx 的收藏写入端口（可选）。
     *
     * 不注入时 `tx` 适配器会**惰性** `require("@main/qq-api/data")` 取生产实现；
     * 单测注入假实现，避免把 qq-api 子进程管理器拖进测试进程。
     *
     * **显式传 `null` = 明确禁用**（适配器用 `"txSongLikeWriter" in deps` 区分「没传」与「传 null」，
     * 不能用 `??` 判断，否则显式 null 也会回落到惰性实现）。
     */
    txSongLikeWriter?: ITxSongLikeWriter | null;
    /**
     * 统一请求桥的解析器（`qishui` / `bodian` / `kugou`）。
     *
     * 不注入时适配器会**惰性**取 `@main/remote-api-setup` 的 `getRemoteApi()`；
     * 单测注入假实现即可完全离线（见 `remote-bridge.ts`）。
     */
    remoteBridge?: RemoteBridgeResolver;
    /**
     * tx 的「我喜欢」读取端口（可选）。
     *
     * 与 {@link txSongLikeWriter} 同一个理由：`qq-api` 数据面带子进程管理器，
     * 不能让每个 adapter 单测都拖上它。不注入时惰性 `require("@main/qq-api/data")`。
     *
     * **显式传 `null` = 明确禁用**（适配器用 `"txLikedReader" in deps` 区分「没传」与「传 null」，
     * 不能用 `??` 判断，否则显式 null 也会回落到惰性实现、把 qq-api 拖进单测）。
     */
    txLikedReader?: ITxLikedReader | null;
    /**
     * weapi 加密函数（**仅 wy 用**，可选；缺省 = `wy-weapi.ts` 的 `weapi`）。
     *
     * 为什么留这个口子：weapi 的 `params` 是**双层 AES + 随机 16 位 secret**，
     * 密文不可逆 —— 想断言「发出去的四个明文参数对不对」（`trackId` / `like` /
     * `userid` / `csrf_token`），只能把「明文 → 密文」这一步换成可观测的替身。
     * 加密本身是纯函数，注入它不会改变生产行为。
     */
    wyWeapiEncryptor?: (payload: Record<string, unknown>) => {
        params: string;
        encSecKey: string;
    };
}

/** 平台适配器契约 */
export interface IPlatformAdapter {
    /** 平台标识 */
    platform: SheetPlatform | string;
    displayName: string;
    /**
     * 交付等级（ARCHITECTURE §7.1）：
     * - `1` = P0 交付、已实测可用（wy / tx / kg / kw / qishui）
     * - `0` = 仅接口位，不暴露 UI（当前无成员：汽水已升到 `1`）
     */
    tier: 0 | 1 | 2;
    /** 是否已实测可用（spike 结论） */
    verified: boolean;
    /**
     * **可作为导入源**（可选能力，默认 false）。
     *
     * 为什么要与 `verified` 解耦：`verified` 同时控制两件事 ——
     * 1. `listAdapters()`（→ `searchAllPlatforms` 聚合搜索、搜索结果 / F 页搜索的平台筛选）；
     * 2. 导入歌单页的平台下拉（`PlatformPicker`）。
     *
     * 波点（bodian）的账号读取已经落地、但**还没有真机实测通过**，产品只允许它
     * 出现在「导入源 + 账号面」，**绝不能**进搜索结果筛选。所以这里加一个独立能力位：
     * - `verified` 保持 `false` → `listAdapters()` / 搜索链路完全不变；
     * - `importSource: true` → 只进 `listImportAdapters()`（导入页下拉）。
     *
     * ⚠️ 这个字段**不影响**账号面（`getAccountFeed` / `getLikedSongs` 由账号平台清单驱动）。
     */
    importSource?: boolean;
    /**
     * 解析链接：歌单 → 歌单详情；单曲 → 单曲信息（TASKS 验收 4 的「单曲降级」）。
     *
     * @param urlLike 链接或分享文本
     * @throws {IWjError} `WJ-2001` 链接无效 / `WJ-2002` 接口失败 / `WJ-2003` 需登录 / `WJ-2004` 不支持
     */
    parseSheet(urlLike: string): Promise<IParseSheetResult>;
    /**
     * 在线搜索。
     *
     * 返回 `null` = **该平台没有搜索能力**（T11 验收 5），上层聚合搜索直接跳过，不抛错。
     *
     * 目前只有 `qishui` 返回 `null`（汽水的 luna 接口没有免签名搜索）。
     * `kg` / `kw` 的歌曲搜索已于 2026-11 补齐真实现（此前是返回 `null` 的桩）：
     * - `kg`：`mobilecdn.kugou.com/api/v3/search/song`（**判 `status === 1`**，`pagesize` 硬顶 30）
     * - `kw`：`search.kuwo.cn/r.s?ft=music`（单引号伪 JSON，`pn` **0-based**）
     */
    search(keyword: string, page?: number): Promise<IPlatformSearchResult | null>;
    /** 从链接里取歌曲 id（wy 数字 id / tx mid）；不是单曲链接返回 null */
    parseSongId(urlLike: string): string | null;
    /** 直接按歌单 id 解析（T14 导入流程用） */
    getSheetDetail(sheetId: string): Promise<IRemoteSheet>;
    /**
     * 给搜索结果补封面（可选能力）。
     *
     * wy 的搜索接口不返回封面 URL，需要额外一次批量 `song/detail`；
     * tx 天然带 `album.mid`，无需实现。
     */
    hydrateSearchCovers?(songs: IRemoteSong[]): Promise<IRemoteSong[]>;

    /**
     * 公开推荐新歌（**免登录**，部分平台支持）。
     *
     * 用于首页在没有账号登录时的降级填充。
     * 未实现该能力的平台返回 `undefined`（调用方需判空）。
     *
     * @param limit 条数上限
     */
    getRecommendNewSongs?(limit?: number): Promise<IRemoteSong[]>;

    /**
     * 公开推荐歌单（**免登录**，部分平台支持）。
     *
     * @param limit 条数上限
     */
    getRecommendPlaylists?(limit?: number): Promise<IRemoteSheet[]>;

    /**
     * 榜单列表（**免登录**，部分平台支持）。
     *
     * 返回的 `IRemoteSheet.songs` 为空——榜单详情复用 `getSheetDetail`。
     */
    getToplists?(): Promise<IRemoteSheet[]>;

    /**
     * 歌单广场的**分类标签**（免登录，部分平台支持）。
     *
     * 未实现的平台返回 `undefined`（调用方判空 → 该平台页显示「暂无分类」）。
     * 结构是两级：分组（语种 / 风格 / 场景…）→ 标签（华语 / 摇滚 / 深夜…）。
     */
    getSheetTags?(): Promise<ISheetTagGroup[]>;

    /**
     * 按分类取歌单广场的歌单（免登录，部分平台支持）。
     *
     * ⚠️ 各平台分页语义不同，**适配器内部负责换算**（`page` 一律 1-based）：
     * - `wy`：`offset = (page-1)*limit`，`limit` 上限 100
     * - `tx`：`sin/ein` 是偏移，单页硬顶 60，`ein = sin + limit - 1`
     * - `kw`：`pn` 是页码，`rn` 上限 200
     * - `kg`：`page` 直接透传（30/页，600 条封顶）
     */
    getSheetSquare?(query: ISheetSquareQuery): Promise<ISheetSquarePage>;

    /**
     * 榜单详情：某个榜单里的歌（免登录，部分平台支持）。
     *
     * ⚠️ 榜单 id **不是**歌单 id（wy 例外：wy 的榜单 id 本身就是歌单 id）。
     * 所以点进榜单不能复用 `getSheetDetail`，必须走这个方法：
     * - `tx`：数字 `topid`（4 / 26 / 27…）
     * - `kg`：数字 `rankid`（8888 / 6666 / 31345…）
     * - `kw`：数字 `sourceid` 字符串（16 / 93 / 17…，**不是 489927 那种自增 id**）
     *
     * 返回的 `IRemoteSheet.songs` 是**全量**（适配器内部翻页，已按平台上限封顶）。
     *
     * @param toplistId 榜单 id（`getToplists()` 返回项里的 `id`）
     */
    getToplistDetail?(toplistId: string): Promise<IRemoteSheet>;

    /**
     * 按名字搜歌手（免登录，部分平台支持）。
     *
     * 用于「点歌名旁边的歌手」这种场景 —— 那里我们只有**名字**、没有歌手 id。
     * 调用方按平台优先级依次尝试（`tx` → `kw` → `wy`）。
     *
     * @param keyword 歌手名
     * @param limit 返回条数（默认 5）
     */
    searchArtists?(keyword: string, limit?: number): Promise<IRemoteArtistBrief[]>;

    /**
     * 歌手详情 + 第一页热门歌曲（免登录，部分平台支持）。
     *
     * @param artistId 歌手 id（`IRemoteArtistBrief.id`）
     * @param limit 歌曲条数（默认 100，平台会各自钳制）
     */
    getArtistDetail?(artistId: string, limit?: number): Promise<IRemoteArtist>;

    /**
     * 歌手歌曲（分页，**必须按热度排序**）。
     *
     * 各平台分页语义不同，适配器内部换算（`page` 一律 1-based）：
     * - `tx`：`begin = (page-1)*limit`，`num` 上限 100
     * - `kw`：`pn` 从 1 开始，`rn` 上限 100；**该平台排序参数无效，默认就是热门**
     * - `wy`：`offset = (page-1)*limit`，`limit` 必须 ≤100（传 200 会导致结果错乱）
     *
     * @param artistId 歌手 id
     * @param page 页码（1-based）
     * @param limit 每页条数
     */
    getArtistSongs?(
        artistId: string,
        page: number,
        limit?: number,
    ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }>;

    /**
     * 专辑详情 + 曲目（免登录，部分平台支持）。
     *
     * @param albumId 专辑 id（`tx` = albumMid / `kw` = albumid / `wy` = 数字 id）
     */
    getAlbumDetail?(albumId: string): Promise<IRemoteAlbum>;

    /**
     * 歌手的专辑列表（免登录，**可选能力**）。
     *
     * 歌手页的「专辑」分区用它。不是所有平台都开放，各家情况实测：
     * - `wy`：`/api/artist/albums/{id}` 可用（周杰伦 48 张）
     * - `kw`：`stype=artist2album` 可用
     * - `tx`：**没有可用接口**（`fcg_v8_album_listby_singer.fcg` 返回空、
     *   musicu 的 `AlbumListSrv` 返回 `code:500003`）→ 不实现，页面从已加载歌曲的
     *   `albumId` 反推（见调用方）
     *
     * 失败返回空数组，不抛错。返回的专辑**不保证带曲目**（`songs` 为空），
     * 点进去再单独拉 `getAlbumDetail`。
     *
     * @param artistId 歌手 id
     * @param limit 最多返回多少张
     */
    getArtistAlbums?(artistId: string, limit?: number): Promise<IRemoteAlbum[]>;

    /**
     * 按关键词搜专辑（**免登录**，可选能力）。
     *
     * ## 各平台实测（2026-11）
     *
     * - `wy`：`/api/search/get?s=&type=10&limit=&offset=`（与歌曲搜索同一端点，只换 `type`）
     *   单页上限 **100**；`result.albumCount` 是命中总数；
     * - `tx`：`client_search_cp?t=8`，`n` **硬顶 60**（61~99 被静默降级成 60 条，
     *   100 直接回 `subcode:-10002` + **空列表**）；`data.album.totalnum` 是总数；
     * - `kw`：`search.kuwo.cn/r.s?ft=album`，列表在 **`albumlist[]`**（不是 `abslist`），
     *   总数在 **小写 `total`**；`pn` **0-based**；
     * - `kg` / `qishui`：**不实现**（连歌曲搜索都没有）。
     *
     * 失败 / 不支持 → `{ items: [], isEnd: true }`，**不抛错**。
     *
     * @param keyword 关键词
     * @param page 页码（**1-based**，适配器内部换算成各家的 offset / p / pn）
     * @param limit 每页条数（适配器按平台上限钳制）
     */
    searchAlbums?(keyword: string, page?: number, limit?: number): Promise<ISearchPage<IRemoteAlbumBrief>>;

    /**
     * 按关键词搜歌单（**免登录**，可选能力）。
     *
     * ## 各平台实测（2026-11）
     *
     * - `wy`：`/api/search/get?s=&type=1000&limit=&offset=`，列表 `result.playlists[]`，
     *   总数 `result.playlistCount`；
     * - `tx`：**不在 `client_search_cp` 上**（`t=2` 实测只回 `keyword/tab`，没有列表）——
     *   必须走 musicu 的 `music.search.SearchCgiService/DoSearchForQQMusicDesktop`
     *   且 `search_type=3`，列表在 `req_1.data.body.songlist.list[]`，
     *   总数在 `req_1.data.meta.estimate_sum`；`num_per_page` **硬顶 60**（100 起静默空列表）；
     * - `kw`：`search.kuwo.cn/r.s?ft=playlist`，列表 `abslist[]`，总数 **大写 `TOTAL`**；
     * - `kg` / `qishui`：**不实现**。
     *
     * 失败 / 不支持 → `{ items: [], isEnd: true }`，**不抛错**。
     *
     * @param keyword 关键词
     * @param page 页码（**1-based**）
     * @param limit 每页条数（适配器按平台上限钳制）
     */
    searchSheets?(keyword: string, page?: number, limit?: number): Promise<ISearchPage<IRemoteSheetBrief>>;

    /**
     * 歌曲评论（**只读**，免登录，可选能力）。
     *
     * ## 各平台实测（2026-11）
     *
     * - `wy`：`/api/v1/resource/comments/R_SO_4_<数字id>?limit=&offset=`
     *   `limit` 上限 100（传 200 会被降级回 20）；**深分页有硬顶** —— `offset >= 2000`
     *   直接返回空数组 + `more:false`（`total` 仍是 196 万但翻不到底）。
     * - `tx`：`fcg_global_comment_h5.fcg?biztype=1&topid=<数字songid>&cmd=8&pagenum=<0起>&pagesize=`
     *   `pagesize` 上限 **25**（26 以上会被静默降级成 10 条）；正文在 **`rootcommentcontent`**
     *   不是 `content`；空评论是 **`null`** 不是 `[]`。
     *   ⚠️ 这里要的是**数字 songid**，而本适配器的歌曲 id 是 **mid** —— 内部要先转
     *   （`fcg_play_single_song.fcg?songmid=` 能拿到）。
     * - `kw`：`comment.kuwo.cn/com.s?type=get_comment&f=web&page=<1起>&rows=&digest=15&sid=<rid>&uid=0&prod=newWeb`
     *   `rows` 上限 30；⚠️ **0 评论时响应结构会变**：从 `{rows, total, totalPage}` 变成
     *   `{data:{info:[], total:"0"}}`（`total` 还是字符串），不兼容会解析崩。
     *   注意酷我的评论走**独立域 `comment.kuwo.cn`**，`/api/www/*` 和 `newh5app/wapi/comment/*` 全 404。
     *
     * @param songId 歌曲 id（本适配器的 id 口径：wy 数字 / tx mid / kw 数字 rid）
     * @param page 页码（**1-based**，平台各自的分页语义由适配器内部换算）
     * @param limit 每页条数（平台会各自钳制）
     * @param sort 排序口径（`hot` 默认 / `time` 最新）；平台没有排序参数时忽略，
     *   由渲染层对每页做本地排序（见 `CommentSort` 的说明）
     */
    getComments?(
        songId: string,
        page: number,
        limit?: number,
        sort?: CommentSort,
    ): Promise<IRemoteCommentPage>;

    /**
     * 歌曲的互动数据（收藏数 / 评论数），可选能力。
     *
     * ## 只有部分平台有，不要硬凑
     *
     * 实测 2026-11：
     * - `tx`：**能拿收藏数**，但只有**展示文案**（`music.musicasset.SongFavRead/GetSongFansNumberById`
     *   返回 `m_show: "5700w+"`；同响应的 `m_numbers` 被截断成 `1000001`，**不能用**）。
     * - `wy`：**拿不到收藏数** —— `song/detail` 里的 `starredNum` / `playedNum` 实测恒为 0（字段已废弃），
     *   `popularity` 是热度分不是收藏数。只有评论数（从 `getComments` 的 `total` 来）。
     * - `kw`：**拿不到收藏数** —— `musicInfo` 只有 `isstar`（当前用户是否收藏，布尔），
     *   网页端本身就没有收藏计数。
     *
     * 所以调用方**不能假设这个字段一定有值**：拿不到就不显示，不要用播放量/热度分顶替。
     *
     * @param songId 歌曲 id
     */
    getSongStats?(songId: string): Promise<IRemoteSongStats>;

    /**
     * 首页 feed：`daily` = 每日推荐 / `hot` = 热歌 / `new` = 新歌。
     *
     * 这是**可选能力**：平台不支持某一类时，那一条分支返回空数组（不要抛错）；
     * 完全没有任何 feed 能力的平台（kw / qishui）**不实现该方法**，调用方用
     * `adapter.getFeed?.(...)` 判空即可 —— 语义与 `search()` 返回 `null` 一致。
     *
     * 契约要求：
     * 1. **不抛异常替代空结果**：首页是多卡并发的，一张卡失败不能拖垮整页；
     *    真正需要排查的错误由 `ipc.ts` 统一吞掉并回空数组；
     * 2. `limit` 由实现自行钳制（wy/tx/kg 都是 100 封顶），调用方不用关心平台上限；
     * 3. `daily` 在需要登录的平台（tx）返回空数组并在实现处写清原因，
     *    不返回「看起来像每日推荐」的替代数据 —— 那会让用户以为是自己的推荐。
     *
     * @param kind 卡片类型
     * @param limit 条数上限（不传 = 平台默认）
     * @returns 统一歌曲结构（已按 `limit` 截断）
     */
    getFeed?(kind: FeedKind, limit?: number): Promise<IRemoteSong[]>;

    /**
     * **账号个性化每日推荐**（需要登录态；未登录返回空数组）。
     *
     * 与 `getFeed("daily")` 的区别是「谁的数据」：
     * - `getFeed("daily")` = 平台给**所有人**的公共推荐（wy 的 v3 匿名接口，30 首固定）；
     * - 本方法 = 平台给**这个账号**的推荐（wy 的 v2 个性化接口 / tx 的「每日30首」歌单）。
     *
     * 实现约定：
     * 1. 必须传 `withAuth: true` + `autoDowngrade: false` —— 匿名重试在这里没有意义，
     *    只会把「没登录」伪装成「拿到了空推荐」；
     * 2. 未登录 / 凭证过期 → **空数组**（不要回落到公共推荐：那会让用户以为
     *    「登录了但推荐没变化」）；
     * 3. 条数由调用方按配额分配，实现按 `limit` 截断即可。
     *
     * @param limit 条数上限
     * @returns 个性化推荐歌曲；未登录 / 不支持 / 失败时为空数组
     */
    getAccountDailyRecommend?(limit?: number): Promise<IRemoteSong[]>;

    /**
     * **账号推荐 5 分类**（本轮新增，对齐 liziair 的统一划分）。
     *
     * 把每个平台散落的账号/推荐数据统一归到 5 个语义桶，供 MD 首页与 F 探索页共用：
     * - `daily`    每日推荐（账号个性化歌曲）
     * - `featured` 精选（平台推荐歌单）
     * - `liked`    我的喜欢（账号「我喜欢的音乐」歌单里的歌曲）
     * - `playlists` 我收藏的歌单（账号创建 + 收藏的歌单列表）
     * - `radio`    电台 / 私人 FM（平台的电台节目或私人 FM 歌曲流）
     *
     * 设计约束（沿用 `getAccountDailyRecommend` 的约定）：
     * 1. 需要登录的分类（liked / playlists / daily）在**未登录时返回空数组**，
     *    不回落公共数据 —— 让 UI 显示「登录后可见」而不是「登录了但内容没变」；
     * 2. 免登录分类（featured / 部分平台的 radio）匿名可取；
     * 3. 每个分类自带 `available` 与 `needLogin` 标记，**上层据此决定是否显示占位**；
     * 4. 不抛异常：网络 / 解析失败回 `available:false`，由调用方静默隐藏该栏。
     *
     * 各平台能力不一致（真机实测 2026-11-17，详见 `docs/account-feed-plan.md`），
     * 不支持的分类返回 `available:false`，不要编造数据填充。
     *
     * @param kind 分类 key
     * @param limit 条数上限（实现自行钳制）
     * @param page 第几页（**仅 `featured` 用**，1 起，默认 1；其余分类忽略它）
     */
    getAccountFeed?(kind: AccountFeedKind, limit?: number, page?: number): Promise<IAccountFeedPage>;

    /**
     * **账号「收藏的专辑」**（需要登录态，可选能力）。
     *
     * 与 5 分类是**并列的独立能力**，不要塞进 `AccountFeedKind`：
     * 5 分类的 `itemType` 只有 `song` / `sheet` 两种，专辑是第三种渲染形态，
     * 混进去会让 F 侧按 `itemType` 决定渲染的逻辑失效。
     *
     * 约定（与 `getAccountFeed` 一致）：
     * 1. 未登录 → `{ available:false, needLogin:true, items:[] }`；
     * 2. 平台不支持 / 请求失败 → `{ available:false, needLogin:false, items:[] }`；
     * 3. **绝不抛异常**，也**绝不编数据**。
     *
     * @param limit 条数上限（实现自行钳制）
     */
    getAccountAlbums?(limit?: number): Promise<IAccountAlbumPage>;

    /**
     * **平台自己的私人 FM**（可选能力）。
     *
     * 与 5 分类的 `radio` 是同一条上游（汽水 `feed{queue:'fm'}` / 波点 `personal_fm`），
     * 区别在于这里能带**启动选择参数**：汽水的推荐场景就是「以某个 `scene` 起一条 FM」，
     * F 点击「电台」磁贴时会把 `{ mode:'SCENE_RCMD', scene }` 透传到这里。
     *
     * 约定：**永不抛异常**；桥不可用 / 未登录 / 请求失败一律回空数组（上层静默降级）。
     *
     * @param options 启动选择（`mode` / `scene`）+ 条数
     * @returns 统一歌曲结构；失败时为空数组
     */
    getPersonalFm?(options?: { mode?: string; scene?: string | null; limit?: number }): Promise<IRemoteSong[]>;

    /**
     * **平台自己的「探索」歌曲流**（可选能力，目前只有汽水实现）。
     *
     * 汽水探索 = `feed{queue:'explore'}`：无 offset，靠进程内计数推进，一次 20 首。
     * 波点没有探索，不实现本方法（上层如实回空，不拿别家数据顶替）。
     *
     * 约定：**永不抛异常**；失败回空数组。
     *
     * @param limit 一次取多少首（默认 20）
     * @param options 分类偏好（`preference`，车机协议唯一可用的分类维度）+
     *   是否重置流头（`first`；不传 = 沿用进程内「第一次读才 true」的旧语义）
     * @returns 统一歌曲结构；失败时为空数组
     */
    getExploreFeed?(
        limit?: number,
        options?: { preference?: string | null; first?: boolean },
    ): Promise<IRemoteSong[]>;

    /**
     * **账号「我喜欢」歌单**（需要登录态，可选能力）。
     *
     * 与 `getAccountFeed("liked")` 的分工（两者**不是**重复实现）：
     * - `getAccountFeed("liked")` 是「首页 / 探索页要画的那一屏」，只保证够画；
     * - 本方法是「判定用的数据源」，必须能回答「**读全了吗**」—— 见
     *   {@link ILikedSongsPage} 的 `whole`。
     *
     * 约定（与前两个方法一致，不许破）：
     * 1. 未登录 → `{ available: true, needLogin: true, whole: false, songs: [] }`；
     * 2. 平台不支持 / 请求失败 → `available: false`，`songs: []`；
     * 3. **绝不抛异常**，也**绝不编数据**；
     * 4. 平台有硬顶（如汽水 / 波点单页 100 首、酷狗收藏夹分页有上限）时，
     *    没读完就把 `whole` 置 `false`，**不要**为了凑 `whole:true` 静默截断。
     *
     * @param options.limit 最多读多少首（不传 = 适配器自己按平台上限决定）
     */
    getLikedSongs?(options?: { limit?: number }): Promise<ILikedSongsPage>;

    /**
     * **收藏写入**：把一首歌加进 / 移出**当前登录账号**在该平台的「我喜欢」。
     *
     * ## 语义（四条硬约定）
     *
     * 1. **只写这首歌自己的平台**，不做跨平台匹配 —— `input.platform` 与
     *    `platform` 不一致时直接 `unsupported`（调用方本身已经按平台筛过，这里是兜底）；
     * 2. **双向**：`liked: true` 加收藏、`false` 取消收藏；
     * 3. **幂等**：平台侧已经是目标状态时按成功处理（`reason: "ok"`），
     *    不报错、不重试 —— 用户看到的「收藏」和平台上的状态必须能对上；
     * 4. **未登录不发请求**：凭证缺关键字段（`wy` 的 `__csrf` / `tx` 的会话）时
     *    直接回 `not_logged_in`，**连业务请求都不发**（省得白挨一次风控计数）。
     *
     * ## 各平台能力
     *
     * | 平台 | 端点 | 状态 |
     * | --- | --- | --- |
     * | `wy` | `POST /weapi/song/like`（`trackId` / `like` / `userid` / `csrf_token`） | 已实现 |
     * | `tx` | 内置 `qq-api` 的 `POST /user/song/like` | 已实现 |
     * | `kg` | 云列表写端点**未通过探针判定**（见 `kg.ts` 的 `setSongLiked` 注释） | `unsupported` |
     *
     * ⚠️ 未实现该能力的适配器（`kw` / `qishui`）**连方法都没有**，`ipc.ts` 会兜成
     * `unsupported`；调用方不要假设「有方法 = 一定成功」。
     *
     * @param input 平台 + 平台自己的歌曲 id
     * @param liked `true` = 加收藏；`false` = 取消收藏
     * @returns 结果（**永不抛异常**）
     */
    setSongLiked?(input: ISetSongLikedInput, liked: boolean): Promise<ISetSongLikedResult>;
}

/** 账号推荐 5 分类的 key（对齐 liziair，忽略「最近播放」——那走 MD 本地历史） */
export type AccountFeedKind = "daily" | "featured" | "liked" | "playlists" | "radio";

/**
 * 账号推荐分类的返回页。
 *
 * `items` 的类型随 kind 变：`daily/liked/radio` 是歌曲（`IRemoteSong`），
 * `featured/playlists` 是歌单摘要（`IRemoteSheetBrief`）。用判别字段 `itemType` 区分，
 * 上层（provider 层）按它转成 F 的 raw 结构。
 */
export interface IAccountFeedPage {
    /** 本分类是否可用（平台不支持 / 失败时为 false，UI 隐藏该栏） */
    available: boolean;
    /** 该分类是否需要登录（true 时未登录会返回空 items + needLogin:true） */
    needLogin: boolean;
    /** 条目类型：歌曲页 or 歌单页 */
    itemType: "song" | "sheet";
    /** 条目（类型由 `itemType` 决定） */
    items: Array<IRemoteSong | IRemoteSheetBrief>;
    /** 是否还有下一页（列表类分页用；歌曲流通常 false） */
    hasMore: boolean;
}

/**
 * 账号「收藏的专辑」的一页。
 *
 * 与 {@link IAccountFeedPage} 分开定义的原因：专辑条目**没有** `itemType` 判别字段
 * （一份就是一份专辑），硬塞进 5 分类会让 `song` / `sheet` 的判别逻辑多出一个
 * 不该存在的第三态。
 */
export interface IAccountAlbumPage {
    /** 本次取数是否可用（平台不支持 / 失败时为 false） */
    available: boolean;
    /** 是否需要登录（true 时未登录返回空 items + needLogin:true） */
    needLogin: boolean;
    /** 收藏的专辑摘要（无封面时 `artwork` 缺省，UI 用占位图） */
    items: IRemoteAlbumBrief[];
}

/**
 * 平台「我喜欢」歌单的一页（**兜底链路与同步链路的唯一数据源**）。
 *
 * ## 为什么不复用 `IAccountFeedPage`
 *
 * `IAccountFeedPage` 的 `liked` 分支是「渲染用的一屏」（30 首足够画卡片），
 * 而这里的调用方要的是**判定依据**：
 * - 同步链路（T04）拿它对比本地收藏，决定「加哪些 / 删哪些」；
 * - 兜底链路（T05）拿它判断「这首歌在平台侧到底有没有被取消」。
 *
 * 两者的差别全在 `whole` 这一个字段上 —— 见下。
 *
 * ## 四态必须分开（历史缺陷就在把它们混成一个"空数组"）
 *
 * | 组合 | 含义 | 调用方应该做什么 |
 * | --- | --- | --- |
 * | `available:true, needLogin:false, whole:true` | 完整读到了 | 可以据此**判定删除** |
 * | `available:true, needLogin:false, whole:false` | 只读到一部分 | **禁止**判定「平台已取消」 |
 * | `available:true, needLogin:true` | 未登录 | 提示登录，**不要**当成空列表 |
 * | `available:false`（无 `error`） | 平台确实没有该能力 | 静默跳过 / 提示「不支持」 |
 * | `available:false` + `error` | 有该能力，但本次请求失败 | 提示「读取失败」（**不是「不支持」**） |
 */
export interface ILikedSongsPage {
    /** 平台是否支持该能力且本次请求成功（false = 不支持 / 失败，**不是**"没有收藏"） */
    available: boolean;
    /**
     * 请求失败的归类原因（可选）。
     *
     * ## 为什么要把「不支持」和「失败」分开
     *
     * 改造前 `available:false` 同时表示「平台根本没有这个能力」和「有但本次请求挂了」，
     * 合并编排层（`plan-liked-merge.ts`）只能把它统一归类成 `unsupported`，于是
     * QQ / 酷狗的**网络失败**会被显示成「平台不支持同步」——用户会以为这个功能永远不可用，
     * 而不是「这次没读到，重试一下 / 重新登录」。
     *
     * 现在约定：
     * - `available:false` **且无 `error`** → 平台确实没有该能力（`unsupported`）；
     * - `available:false` **且 `error` 非空** → 有该能力但本次失败（`failed`）。
     *
     * 字段是字符串（不是枚举）以便跨 IPC 透传；只做「有没有」判断，不做文案映射。
     */
    error?: string;
    /** 是否因未登录而拿不到（与 `available:false` 区分：这个可以引导用户去登录） */
    needLogin: boolean;
    /**
     * 是否**完整**读完了这个账号的「我喜欢」。
     *
     * `false` 时 `songs` 只是「读到的部分」，调用方**绝对不能**据此判定
     * 「平台侧这些歌被取消了」—— 那会把用户半个收藏夹删掉。
     */
    whole: boolean;
    /** 平台声明的总数（拿不到时 undefined） */
    total?: number;
    /** 歌曲（可能只是前 N 首，看 `whole`） */
    songs: IRemoteSong[];
}


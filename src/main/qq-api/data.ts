/**
 * @file main/qq-api/data.ts
 * @description
 * QQ 音乐数据面（P0-2b）：把 `qq-api` 子进程的**原始回包**归一成 MeloDock 自己的形状。
 *
 * 路由、参数、真实字段一律以 `docs/qqapi-routes.md` 为准（那份文档是逐条真调出来的）。
 *
 * ## 未登录的约定（P0-3 依赖这条，别改）
 *
 * **所有方法都不抛 {@link NeedLoginError}**，而是返回空页 + `needLogin: true`：
 *
 * ```ts
 * { items: [], hasMore: false, nextOffset: 0, needLogin: true }
 * ```
 *
 * 理由：数据层要同时服务「Folia 资料库（空书架）」「MD 首页（未登录区块）」「探索页」，
 * 抛异常会让每个调用点都包一层 try/catch；空页 + 标志位让 UI 直接决定「显示登录引导」。
 * 传输层 / 上游 5xx 失败则在 `error` 字段里带原因（同样不抛），只有 `client.ts` 内部
 * 和 `getSimilarSongs` 这种「必须先换 id」的中间步骤才会抛出 `QqApiError`（会被本层收敛）。
 *
 * ## 哪些是实测、哪些是源码推导
 *
 * 公开能力（推荐歌单 / 榜单 / 专辑曲目 / 公开歌单 / 搜索 / song/batch）**全部实测**；
 * 受保护能力（收藏歌单 / 歌单曲目 / 收藏专辑 / 日推 / FM / 猜你喜欢 / 相似 / 喜欢列表）
 * 因为探测期间没人扫二维码，**返回字段是按源码 schema 推导**的，逐处标了
 * `UNVERIFIED: 待真机联调确认` —— 联调时先跑
 * `node tools/probe-qqapi-routes.mjs --login`，再回来核对字段名。
 *
 * ## 分页口径
 *
 * 对外统一 `page`(1 基) + `limit`，进上游换成 `offset`/`limit`；上游用游标的
 * （`/user/playlist` 的 `favoriteOffset`）直接把 `nextOffset` 透传回来。
 * `hasMore` 只认上游明确说的（`more === true` / `offset + 本页 < total`），不猜。
 */

import { NeedLoginError, QqApiError, qqGet, qqPost } from "./client";

/** 上游默认页大小（多数接口默认 20） */
const DEFAULT_LIMIT = 20;
/** 歌单曲目 / 专辑曲目默认一次拉满（上游上限 100） */
const TRACK_LIMIT = 100;
/** 本地切片类接口的参数上限（与上游一致，超出直接压回） */
const MAX_LIMIT = 100;
/** `/song/batch` 单次请求的 mid 个数（上游对单次条数敏感，保守取 10） */
const SONG_BATCH_SIZE = 10;

/** 统一的列表出参 */
export interface MeloPage<T> {
    /** 本页条目 */
    items: T[];
    /** 上游是否还有下一页 */
    hasMore: boolean;
    /** 下一页的 offset（游标式接口直接透传上游游标） */
    nextOffset: number;
    /** 未登录（QQ 会话缺失/失效）：UI 应显示登录引导 */
    needLogin?: boolean;
    /** 上游没有这个能力，需要宿主本地数据兜底（目前只有「最近播放」） */
    needLocalHistory?: boolean;
    /** 失败原因（传输层 / 5xx / 结构异常）；正常时不存在 */
    error?: string;
}

/** 归一的歌曲 */
export interface MeloSong {
    platform: "tx";
    /** songmid（QQ 的字符串 id） */
    id: string;
    /** 纯数字 songid（`/song/similar` 等接口要用） */
    songId?: string;
    name: string;
    /** 多歌手用 ` / ` 连接 */
    singer: string;
    album?: string;
    /** 时长（秒） */
    duration?: number;
    /** 封面（专辑图，300×300） */
    cover?: string;
}

/** 归一的歌单 */
export interface MeloPlaylist {
    /** disstid / tid / dirId（QQ 侧同一套歌单 id） */
    id: string;
    name: string;
    cover?: string;
    songCount?: number;
    playCount?: number;
    creator?: string;
}

/** 归一的专辑 */
export interface MeloAlbum {
    /** albummid */
    albumMid: string;
    name: string;
    singer?: string;
    cover?: string;
    publishTime?: string;
    trackCount?: number;
}

/** 归一的榜单 */
export interface MeloToplist {
    id: string;
    title: string;
    intro?: string;
    cover?: string;
    /** 统计周期（日榜 `2026-11-17`，周榜 `2026_46`） */
    period?: string;
    updateTime?: string;
    total?: number;
    listenNum?: number;
    preview?: { rank: number; title: string; singer?: string }[];
}

/** 榜单分组（巅峰榜 / 地区榜 / 特色榜 / 全球榜） */
export interface MeloToplistGroup {
    id: string;
    name: string;
    toplists: MeloToplist[];
}

/** 榜单详情：歌曲页 + 榜单元信息 */
export interface MeloToplistPage extends MeloPage<MeloSong> {
    toplist?: MeloToplist;
}

/**
 * 「猜你喜欢」模式目录里的一条（`TopConfigList` / `ConfigList` / `RecConfigList`）。
 *
 * 上游字段是 `{ Id, Name, Pic, Ext: { pool_id } }`，`pool_id` 是
 * `/user/guess-you-like/tracks?pool=` 的唯一合法入参 —— **没有 poolId 的条目取不到歌**，
 * 这里如实保留 `poolId` 缺省，调用方不得自己编一个（无 `poolId` = 该条目不可按池取歌）。
 */
export interface MeloRadioMode {
    /** 模式 / 场景 id（`Id`，与 pool 不是一回事） */
    id: string;
    /** 展示名（`Name`） */
    name: string;
    /** 封面（`Pic`） */
    cover?: string;
    /** 取歌池 id（`Ext.pool_id`）；缺失 = 该条目取不到歌 */
    poolId?: string;
}

/**
 * 「猜你喜欢」模式目录（`/user/guess-you-like/modes`）。
 *
 * - `primaryModes` = `TopConfigList`（主模式，实测按「熟悉 / 探索」之类的单选项下发）；
 * - `scenes` = `ConfigList`（场景）。
 *
 * 两者都**原样透出上游名字**，不在这里翻译或重新排序 —— UI 只负责展示，
 * 换了个账号 / 上游改了名字时不需要改代码。
 */
export interface MeloGuessYouLikeCatalog {
    primaryModes: MeloRadioMode[];
    scenes: MeloRadioMode[];
    /** 未登录（目录需登录才下发） */
    needLogin?: boolean;
    /** 失败原因（正常时不存在） */
    error?: string;
}

// ---------------------------------------------------------------------------
// 通用取值（上游字段大小写混杂，全部在这里兜住）
// ---------------------------------------------------------------------------

/** 安全取对象 */
function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 安全取数组 */
function asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

/** 取第一个非空字符串（数字也转成字符串） */
function firstString(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === "string" && value.trim()) {
            return value;
        }
        if (typeof value === "number" && Number.isFinite(value)) {
            return String(value);
        }
    }
    return "";
}

/** 取第一个有限数字 */
function firstNumber(...values: unknown[]): number | undefined {
    for (const value of values) {
        const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return undefined;
}

/** 歌曲 / 专辑封面：QQ 侧用 mid 拼图床 */
function coverUrlOf(mid: string, size = 300): string | undefined {
    return mid ? `https://y.gtimg.cn/music/photo_new/T002R${size}x${size}M000${mid}.jpg` : undefined;
}

/** 歌手数组 → `A / B` */
function singersOf(value: unknown): string {
    const list = asArray(value);
    const names = list
        .map((entry) => firstString(asRecord(entry).name, asRecord(entry).title))
        .filter(Boolean);
    return names.length ? names.join(" / ") : firstString(value);
}

/** page/limit → offset（1 基） */
function offsetOf(page: number, limit: number): number {
    const safePage = Number.isFinite(page) && page > 1 ? Math.trunc(page) : 1;
    return (safePage - 1) * clampLimit(limit);
}

/** limit 规整到 1..100 */
function clampLimit(limit: number, fallback = DEFAULT_LIMIT, max = MAX_LIMIT): number {
    const value = Number.isFinite(limit) ? Math.trunc(limit) : fallback;
    if (value < 1) {
        return fallback;
    }
    return Math.min(max, value);
}

/** 构造一份「未登录」空页 */
function loginPage<T>(): MeloPage<T> {
    return { items: [], hasMore: false, nextOffset: 0, needLogin: true };
}

/**
 * 把异常收敛成空页（不抛）。
 *
 * @param error 捕获到的异常
 * @returns 空页；未登录时带 `needLogin`，其它错误带 `error`
 */
function failPage<T>(error: unknown): MeloPage<T> {
    if (error instanceof NeedLoginError) {
        return loginPage<T>();
    }
    if (error instanceof QqApiError) {
        return { items: [], hasMore: false, nextOffset: 0, error: error.message };
    }
    return {
        items: [],
        hasMore: false,
        nextOffset: 0,
        error: error instanceof Error ? error.message : String(error),
    };
}

/**
 * 「我喜欢」歌单名（QQ 侧叫「我喜欢」/「我喜欢的音乐」）。
 *
 * 用宽松匹配：真机上这张歌单的 `dirName` 就是「我喜欢」，部分账号是「我喜欢的音乐」。
 */
const LIKED_PLAYLIST_NAME_PATTERN = /我喜欢/;

/**
 * 记录一次「`/user/liked-songs` 不可用 → 回落 playlist 真歌单路径」的日志（**不静默**）。
 *
 * 惰性 require logger：`data.ts` 是数据层，不希望在顶层拖入宿主 logger；
 * 且单测 / logger 不可用时必须**不能影响取数**，所以整体包 try。
 *
 * @param error 主路由失败的原因
 */
function logLikedRouteFallback(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const logger = require("@shared/logger/main").default as
            | { logInfo?: (message: string) => void }
            | undefined;
        logger?.logInfo?.(
            `[qq-api] /user/liked-songs 不可用，回落 /user/playlist 真歌单路径：${message}`,
        );
    } catch {
        // logger 不可用（测试环境 / 未初始化）：忽略，不影响取数
    }
}

// ---------------------------------------------------------------------------
// 归一函数（纯函数，单测直接打这些）
// ---------------------------------------------------------------------------

/**
 * 「猜你喜欢」模式目录条目归一（纯函数，单测直接打）。
 *
 * 兼容包内两种大小写（`id/name/cover/poolId` 与 `Id/Name/Pic/Ext.pool_id`），
 * 缺 `Id` 或 `Name` 的条目整条丢掉（没有名字无法展示，没有 id 无法回传选择）。
 *
 * @param raw 目录数组
 * @returns 归一条目（保持上游顺序）
 */
export function normalizeRadioModes(raw: unknown): MeloRadioMode[] {
    const list: MeloRadioMode[] = [];
    for (const entry of asArray(raw)) {
        const record = asRecord(entry);
        const ext = asRecord(record.Ext);
        const id = firstString(record.id, record.Id);
        const name = firstString(record.name, record.Name);
        if (!id || !name) {
            continue;
        }
        const cover = firstString(record.cover, record.Pic);
        const poolId = firstString(record.poolId, ext.pool_id);
        list.push({
            id,
            name,
            ...(cover ? { cover } : {}),
            ...(poolId ? { poolId } : {}),
        });
    }
    return list;
}

/**
 * 上游歌曲条目 → {@link MeloSong}。
 *
 * 兼容三种来源：
 * - 榜单 / 公开歌单 / 日推：`{id, mid, name, singer[], album{mid,name}, interval}`
 * - 专辑曲目（`/getAlbumInfo`）：`{songid, songmid, songname, singer[], albummid, albumname, interval}`
 * - 推荐类包装：`{track: {...}}`（相似歌曲 / 听歌排行 / 猜你喜欢）
 *
 * @param raw 原始条目
 * @returns 归一结果；没有 mid 时 null（无法点播）
 */
export function normalizeSong(raw: unknown): MeloSong | null {
    const entry = asRecord(raw);
    const source = asRecord(entry.track).mid ? asRecord(entry.track) : entry;
    const album = asRecord(source.album);

    const id = firstString(source.mid, source.songmid, source.songMid, source.media_mid);
    if (!id) {
        return null;
    }

    const songId = firstString(source.id, source.songid, source.songId);
    const name = firstString(source.name, source.title, source.songname);
    const albumName = firstString(album.name, album.title, source.albumname);
    const albumMid = firstString(album.mid, source.albummid);
    const duration = firstNumber(source.interval);

    return {
        platform: "tx",
        id,
        ...(songId ? { songId } : {}),
        name: name || id,
        singer: singersOf(source.singer),
        ...(albumName ? { album: albumName } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(albumMid ? { cover: coverUrlOf(albumMid) } : {}),
    };
}

/**
 * 歌单名。
 *
 * ## 为什么不能回落到 id
 *
 * `/user/playlist` 里**收藏来的条目可能只有 id 没有 `dissname`**（真机实测：三张收藏歌单
 * 的标题在 MD 首页与 Folia 歌单页上都显示成 `8768409528` 这样的数字）。id 是接口用的，
 * 拿去当名字等于把内部标识暴露给用户，而且看起来就像坏了。
 *
 * 兜底顺序按「越像名字越靠前」排：`dissname`（自建/收藏的正式字段）→ `name` / `title`
 * （推荐歌单口径）→ `dirname` / `dirName`（目录态歌单会带）→ **「未命名歌单」**。
 *
 * @param entry 上游条目
 * @returns 非空名字
 */
function playlistNameOf(entry: Record<string, unknown>): string {
    return (
        firstString(entry.dissname, entry.name, entry.title, entry.dirname, entry.dirName) ||
        "未命名歌单"
    );
}

/**
 * 上游歌单条目 → {@link MeloPlaylist}。
 *
 * 兼容两种来源：`/user/playlist`（`v_playlist[]` 原样）与 `/recommend/playlists`
 * （服务层已标准化成 tid/title/picurl/songnum/play_cnt/creator）。
 *
 * @param raw 原始条目
 * @returns 归一结果；没有 id 时 null
 */
export function normalizePlaylist(raw: unknown): MeloPlaylist | null {
    const entry = asRecord(raw);
    const creator = asRecord(entry.creator);
    const id = firstString(entry.tid, entry.dissid, entry.dirId, entry.dirid, entry.id);
    if (!id) {
        return null;
    }
    const songCount = firstNumber(entry.songcnt, entry.songnum, entry.songCount);
    const playCount = firstNumber(entry.play_cnt, entry.playCount, entry.listennum);
    const cover = firstString(
        entry.picurl,
        entry.bigpicUrl,
        entry.picUrl,
        entry.picurl,
        entry.coverUrl,
        entry.cover,
        entry.logo,
    );

    return {
        id,
        name: playlistNameOf(entry),
        ...(cover ? { cover } : {}),
        ...(songCount !== undefined ? { songCount } : {}),
        ...(playCount !== undefined ? { playCount } : {}),
        ...(firstString(creator.nick, entry.nickname, entry.nick) ? { creator: firstString(creator.nick, entry.nickname, entry.nick) } : {}),
    };
}

/**
 * 上游专辑条目 → {@link MeloAlbum}。
 *
 * 兼容 `/recommend/new-albums` 的 `{mid,name,singers[],publishDate,trackCount}` 与
 * `/user/albums` 的 `albumlist[]`（后者字段名未实测）。
 * UNVERIFIED: 待真机联调确认（收藏专辑分支）
 *
 * @param raw 原始条目
 * @returns 归一结果；没有 albummid 时 null
 */
export function normalizeAlbum(raw: unknown): MeloAlbum | null {
    const entry = asRecord(raw);
    const albumMid = firstString(entry.mid, entry.albumMid, entry.albummid);
    if (!albumMid) {
        return null;
    }
    const singers = Array.isArray(entry.singers) ? entry.singers : entry.singer;
    // 收藏专辑（albumlist）给的是 `singerName` 字符串，新碟给的是 `singers[]`
    const singer = singersOf(singers) || firstString(entry.singerName, entry.singername);
    const trackCount = firstNumber(entry.trackCount, entry.songCount, entry.total_song_num, entry.total);

    return {
        albumMid,
        name: firstString(entry.name, entry.albumName, entry.albumname, entry.title) || albumMid,
        ...(singer ? { singer } : {}),
        cover: coverUrlOf(albumMid),
        ...(firstString(entry.publishDate, entry.publish_date, entry.aDate) ? { publishTime: firstString(entry.publishDate, entry.publish_date, entry.aDate) } : {}),
        ...(trackCount !== undefined ? { trackCount } : {}),
    };
}

/**
 * 上游榜单 → {@link MeloToplist}（实测形状，见文档 9.1）。
 *
 * @param raw 原始条目
 * @returns 归一结果；没有 id 时 null
 */
export function normalizeToplist(raw: unknown): MeloToplist | null {
    const entry = asRecord(raw);
    const id = firstString(entry.id, entry.topId);
    if (!id) {
        return null;
    }
    const total = firstNumber(entry.total, entry.totalNum);
    const listenNum = firstNumber(entry.listenNum);
    const preview = asArray(entry.preview)
        .map((item) => {
            const row = asRecord(item);
            const rank = firstNumber(row.rank);
            const title = firstString(row.title);
            if (rank === undefined || !title) {
                return null;
            }
            return { rank, title, ...(firstString(row.singer) ? { singer: firstString(row.singer) } : {}) };
        })
        .filter((item): item is { rank: number; title: string; singer?: string } => item !== null);

    return {
        id,
        title: firstString(entry.title, entry.name) || id,
        ...(firstString(entry.intro) ? { intro: firstString(entry.intro) } : {}),
        ...(firstString(entry.cover, entry.headPicUrl) ? { cover: firstString(entry.cover, entry.headPicUrl) } : {}),
        ...(firstString(entry.period) ? { period: firstString(entry.period) } : {}),
        ...(firstString(entry.updateTime) ? { updateTime: firstString(entry.updateTime) } : {}),
        ...(total !== undefined ? { total } : {}),
        ...(listenNum !== undefined ? { listenNum } : {}),
        ...(preview.length ? { preview } : {}),
    };
}

/**
 * 上游榜单分组 → {@link MeloToplistGroup}（实测形状）。
 *
 * @param raw 原始条目
 * @returns 归一结果；分组没有可读榜单时 null
 */
export function normalizeToplistGroup(raw: unknown): MeloToplistGroup | null {
    const entry = asRecord(raw);
    const toplists = asArray(entry.toplists)
        .map(normalizeToplist)
        .filter((item): item is MeloToplist => item !== null);
    if (!toplists.length) {
        return null;
    }
    return {
        id: firstString(entry.id, entry.groupId) || "0",
        name: firstString(entry.name, entry.groupName) || "榜单",
        toplists,
    };
}

/**
 * 上游歌曲数组 → {@link MeloSong} 数组（丢弃无法点播的条目）。
 *
 * @param raw 原始数组
 * @returns 归一结果
 */
export function normalizeSongs(raw: unknown): MeloSong[] {
    return asArray(raw)
        .map(normalizeSong)
        .filter((item): item is MeloSong => item !== null);
}

/**
 * 把「本地已取到的整批数据」切成一页。
 *
 * 用于上游**不支持分页**的接口（专辑曲目、公开歌单）。
 *
 * @param all 全量条目
 * @param page 1 基页码
 * @param limit 页大小
 * @returns 分页结果
 */
export function slicePage<T>(all: T[], page: number, limit: number): MeloPage<T> {
    const size = clampLimit(limit, DEFAULT_LIMIT);
    const start = offsetOf(page, size);
    const items = all.slice(start, start + size);
    return {
        items,
        hasMore: start + items.length < all.length,
        nextOffset: start + items.length,
    };
}

/** 老路由（`{response:{code,...}}`）的业务码校验 */
function assertLegacyOk(pathname: string, response: Record<string, unknown>): void {
    const code = firstNumber(response.code);
    if (code === undefined || code === 0) {
        return;
    }
    throw new QqApiError(
        `QQ 上游返回业务错误：${pathname}（code=${code}）`,
        200,
        response,
    );
}

// ---------------------------------------------------------------------------
// 数据层
// ---------------------------------------------------------------------------

/**
 * QQ 音乐数据面的**传输端口**（只有写接口需要注入）。
 *
 * 为什么要这个口子：`qqPost` 是模块级 import，单测没法观测「发出去的 body 长什么样」，
 * 而 `/user/song/like` 的上游用 `exactObjectOf` **严格校验字段集合** ——
 * 少一个 `type`、多一个字段都会被直接打回 `input` 错误。把 `post` 抽成可注入的端口后，
 * 单测能逐字断言 body，生产仍然走 `qqPost`。
 */
export interface IQqDataDeps {
    /**
     * POST 实现（默认 {@link qqPost}）。
     *
     * @param pathname 路径
     * @param body JSON body
     * @param options 请求选项（写接口会传 `retryOnRateLimit:false` 等）
     */
    post?: (
        pathname: string,
        body?: unknown,
        options?: { retryOnRateLimit?: boolean; restartOnNetworkError?: boolean },
    ) => Promise<unknown>;
    /**
     * GET 实现（默认 {@link qqGet}；**单测注入假实现以观测路由 / 回落分支**）。
     *
     * 为什么把它也做成可注入：`getLikedSongs` 现在有「主路由 500 → 回落 playlist」
     * 两条路径，必须能在单测里精确驱动「哪条路由失败、哪条成功」。
     */
    get?: typeof qqGet;
}

/**
 * MeloDock 的 QQ 音乐数据面。
 *
 * 单例：{@link getMeloPlatformData}。方法之间不共享状态，并发调用安全。
 */
export class MeloPlatformData {
    /** 写接口的 POST 实现（默认 `qqPost`；单测注入假实现以观测 body） */
    private readonly post: NonNullable<IQqDataDeps["post"]>;
    /** GET 实现（默认 `qqGet`；单测注入假实现以观测路由 / 回落） */
    private readonly get: NonNullable<IQqDataDeps["get"]>;
    /**
     * 「我喜欢」真歌单 tid 的解析缓存：
     * `undefined` = 还没解析过；`null` = 解析过但没找到；字符串 = 找到的 tid。
     *
     * 缓存的意义：回落链路每翻一页都要知道 tid，不缓存就会每页都重新拉一次 `/user/playlist`。
     */
    private likedPlaylistTidCache: string | null | undefined = undefined;
    /**
     * 本次实例生命周期内「`/user/liked-songs` 是否还值得尝试」。
     *
     * 真机上该路由稳定 500 —— 第一次失败后置 `false`，后续翻页直接走 playlist 路径，
     * 不再每页都先打一次注定失败的请求（减少无谓请求与日志噪音）。未登录不算「不可用」。
     */
    private likedRouteUsable = true;

    /**
     * @param deps 依赖注入（只有单测会传；生产不传，走 `qqGet` / `qqPost`）
     */
    constructor(deps: IQqDataDeps = {}) {
        this.post = deps.post ?? (qqPost as NonNullable<IQqDataDeps["post"]>);
        this.get = deps.get ?? (qqGet as NonNullable<IQqDataDeps["get"]>);
    }

    // -----------------------------------------------------------------------
    // 1. 收藏歌单
    // -----------------------------------------------------------------------

    /**
     * 收藏歌单（自建 + 收藏，已由上游去重）。
     *
     * 上游：`GET /user/playlist?favoriteOffset=&playCount=1`（需登录）
     * UNVERIFIED: 待真机联调确认（条目字段名）
     *
     * @param page 1 基页码
     * @param limit 每页条数
     * @returns 歌单页
     */
    async getUserPlaylists(page = 1, limit = DEFAULT_LIMIT): Promise<MeloPage<MeloPlaylist>> {
        const size = clampLimit(limit);
        const offset = offsetOf(page, size);
        try {
            const body = await qqGet<Record<string, unknown>>("/user/playlist", {
                favoriteOffset: offset || undefined,
                playCount: 1,
            });
            const raw = asArray(body.playlist);
            const nextFavorite = firstNumber(body.nextFavoriteOffset);
            return {
                items: raw.map(normalizePlaylist).filter((item): item is MeloPlaylist => item !== null),
                hasMore: body.more === true,
                nextOffset: nextFavorite ?? offset + raw.length,
            };
        } catch (error) {
            return failPage<MeloPlaylist>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 2. 歌单曲目
    // -----------------------------------------------------------------------

    /**
     * 歌单曲目。
     *
     * 先用**私有**接口（能读自己的私有歌单），失败或 tid 非数字时退回**公开**接口
     * （`/getSongListDetail/<disstid>`，匿名可读，整单返回 → 本地切片）。
     *
     * UNVERIFIED: 待真机联调确认（私有分支的 songs 字段）
     *
     * @param tid 歌单 id（数字 disstid 或 `dirId` 字符串）
     * @param page 1 基页码
     * @param limit 每页条数
     * @returns 歌曲页
     */
    async getPlaylistTracks(tid: string | number, page = 1, limit = TRACK_LIMIT): Promise<MeloPage<MeloSong>> {
        const id = String(tid ?? "").trim();
        if (!id) {
            return { items: [], hasMore: false, nextOffset: 0, error: "缺少歌单 id" };
        }
        const size = clampLimit(limit, TRACK_LIMIT);
        const offset = offsetOf(page, size);

        if (/^\d+$/.test(id)) {
            try {
                const body = await qqGet<Record<string, unknown>>("/user/playlist-detail", {
                    tid: id,
                    offset,
                    limit: size,
                });
                const raw = asArray(body.songs);
                return {
                    items: normalizeSongs(raw),
                    hasMore: body.more === true,
                    nextOffset: offset + raw.length,
                };
            } catch (error) {
                // 未登录 / 不是你自己的歌单：退回公开接口（匿名能读公开歌单）
                if (!(error instanceof NeedLoginError) && !(error instanceof QqApiError)) {
                    return failPage<MeloSong>(error);
                }
            }
        }

        try {
            const body = await qqGet<Record<string, unknown>>(`/getSongListDetail/${encodeURIComponent(id)}`);
            const response = asRecord(body.response);
            assertLegacyOk("/getSongListDetail", response);
            const cdlist = asArray(response.cdlist);
            const songs = normalizeSongs(asRecord(cdlist[0]).songlist);
            return slicePage(songs, page, size);
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 3. 收藏专辑
    // -----------------------------------------------------------------------

    /**
     * 收藏专辑。
     *
     * 上游：`GET /user/albums?offset=&limit=`（需登录）
     * UNVERIFIED: 待真机联调确认（`albumlist[]` 字段名）
     *
     * @param page 1 基页码
     * @param limit 每页条数
     * @returns 专辑页
     */
    async getUserAlbums(page = 1, limit = DEFAULT_LIMIT): Promise<MeloPage<MeloAlbum>> {
        const size = clampLimit(limit);
        const offset = offsetOf(page, size);
        try {
            const body = await qqGet<Record<string, unknown>>("/user/albums", { offset, limit: size });
            const raw = asArray(body.albums);
            return {
                items: raw.map(normalizeAlbum).filter((item): item is MeloAlbum => item !== null),
                hasMore: body.more === true,
                nextOffset: offset + raw.length,
            };
        } catch (error) {
            return failPage<MeloAlbum>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 4. 专辑曲目
    // -----------------------------------------------------------------------

    /**
     * 专辑曲目（公开，无需登录；上游整张返回 → 本地切片）。
     *
     * 上游：`GET /getAlbumInfo?albummid=`（老路由：`{response:{code,data:{list[]}}}`
     *
     * @param albumMid 专辑 mid
     * @param page 1 基页码
     * @param limit 每页条数
     * @returns 歌曲页
     */
    async getAlbumTracks(albumMid: string, page = 1, limit = TRACK_LIMIT): Promise<MeloPage<MeloSong>> {
        const mid = String(albumMid ?? "").trim();
        if (!mid) {
            return { items: [], hasMore: false, nextOffset: 0, error: "缺少专辑 albummid" };
        }
        try {
            const body = await qqGet<Record<string, unknown>>("/getAlbumInfo", { albummid: mid });
            const response = asRecord(body.response);
            assertLegacyOk("/getAlbumInfo", response);
            const data = asRecord(response.data);
            return slicePage(normalizeSongs(data.list), page, limit);
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 5. 每日推荐
    // -----------------------------------------------------------------------

    /**
     * 每日推荐（固定 30 首，无分页）。
     *
     * 上游：`GET /user/daily-songs`（需登录）
     * UNVERIFIED: 待真机联调确认
     *
     * @returns 歌曲页（`hasMore` 恒 false）
     */
    async getDaily(): Promise<MeloPage<MeloSong>> {
        try {
            const body = await qqGet<Record<string, unknown>>("/user/daily-songs");
            const items = normalizeSongs(body.songs);
            return { items, hasMore: false, nextOffset: items.length };
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 6. 私人 FM
    // -----------------------------------------------------------------------

    /**
     * 私人 FM（上游每页固定 10 首，`page` 1..100）。
     *
     * 上游：`GET /user/personal-fm?page=`（需登录）
     * UNVERIFIED: 待真机联调确认
     *
     * @param page 1 基页码
     * @param limit 本页最多取几首（>10 无意义，上游一次只给 10）
     * @returns 歌曲页
     */
    async getPersonalFm(page = 1, limit = 10): Promise<MeloPage<MeloSong>> {
        const safePage = Number.isFinite(page) && page > 0 ? Math.min(100, Math.trunc(page)) : 1;
        const size = clampLimit(limit, 10, 10);
        try {
            const body = await qqGet<Record<string, unknown>>("/user/personal-fm", { page: safePage });
            const songs = normalizeSongs(body.songs);
            const items = songs.slice(0, size);
            return {
                items,
                hasMore: body.more === true,
                nextOffset: (safePage - 1) * 10 + items.length,
            };
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 7. 猜你喜欢
    // -----------------------------------------------------------------------

    /**
     * 猜你喜欢：基础一批 + 模式目录里的第一个模式再来一批（去重合并）。
     *
     * 上游：`GET /user/guess-you-like` + `/user/guess-you-like/modes` +
     * `/user/guess-you-like/tracks?pool=`（都需登录）
     * UNVERIFIED: 待真机联调确认
     *
     * @returns 歌曲页（`hasMore` 恒 false）
     */
    async getGuessYouLike(): Promise<MeloPage<MeloSong>> {
        try {
            const body = await qqGet<Record<string, unknown>>("/user/guess-you-like");
            const items = normalizeSongs(body.songs);
            const seen = new Set(items.map((song) => song.id));

            // 模式目录只是「多要一批」的加分项：失败不影响主结果
            try {
                const modes = await qqGet<Record<string, unknown>>("/user/guess-you-like/modes");
                const pool = firstString(
                    asRecord(asArray(modes.primaryModes)[0]).poolId,
                    asRecord(asArray(modes.scenes)[0]).poolId,
                    asRecord(asArray(modes.recommended)[0]).poolId,
                );
                if (pool) {
                    const tracks = await qqGet<Record<string, unknown>>("/user/guess-you-like/tracks", { pool });
                    for (const song of normalizeSongs(tracks.songs)) {
                        if (!seen.has(song.id)) {
                            seen.add(song.id);
                            items.push(song);
                        }
                    }
                }
            } catch {
                // 模式取数失败：只交基础一批
            }

            return { items, hasMore: false, nextOffset: items.length };
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    /**
     * 「猜你喜欢」模式目录：主模式（`TopConfigList`）+ 场景（`ConfigList`）。
     *
     * 上游：`GET /user/guess-you-like/modes`（需登录；包内实现声明了逐字段 schema，
     * 见 `qq-music-api/dist-esm/src/services/recommend/guessYouLikeModes.js`）。
     * 空目录是合法的「这个账号没有可选模式」，与失败分开返回。
     *
     * 约定：**永不抛异常**，未登录回 `needLogin:true` + 空目录。
     *
     * @returns 模式目录
     */
    async getGuessYouLikeModes(): Promise<MeloGuessYouLikeCatalog> {
        try {
            const body = await qqGet<Record<string, unknown>>("/user/guess-you-like/modes");
            return {
                primaryModes: normalizeRadioModes(body.primaryModes),
                scenes: normalizeRadioModes(body.scenes),
            };
        } catch (error) {
            if (error instanceof NeedLoginError) {
                return { primaryModes: [], scenes: [], needLogin: true };
            }
            return {
                primaryModes: [],
                scenes: [],
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    /**
     * 按模式目录的 `poolId` 取一批歌（`GET /user/guess-you-like/tracks?pool=`）。
     *
     * 上游包对 `pool` 有硬校验（`/^[1-9]\d{0,9}$/`），所以这里先过一遍 ——
     * 非法 id 直接回空页、**不发请求**（省一次风控计数）。
     *
     * @param poolId 模式目录条目的 `poolId`
     * @param limit 最多取几首（上游一次给 5 首，>5 无意义）
     * @returns 歌曲页（`hasMore` 恒 false）
     */
    async getGuessYouLikeTracks(
        poolId: string,
        limit = 10,
    ): Promise<MeloPage<MeloSong>> {
        const pool = typeof poolId === "string" ? poolId.trim() : "";
        if (!/^[1-9]\d{0,9}$/.test(pool)) {
            return { items: [], hasMore: false, nextOffset: 0 };
        }
        try {
            const body = await qqGet<Record<string, unknown>>(
                "/user/guess-you-like/tracks",
                { pool },
            );
            const items = normalizeSongs(body.songs).slice(0, clampLimit(limit, 10, 10));
            return { items, hasMore: false, nextOffset: items.length };
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 8. 推荐歌单（广场）
    // -----------------------------------------------------------------------

    /**
     * 推荐歌单（匿名可用；有会话时上游会自动按账号口径）。
     *
     * 上游：`GET /recommend/playlists?limit=`（`limit` ≤60；**没有 offset**，只能取第一页）
     *
     * @param page 只有 1 有效（>1 直接返回空页，上游不支持续读）
     * @param limit 1..60
     * @returns 歌单页
     */
    async getRecommendPlaylists(page = 1, limit = 25): Promise<MeloPage<MeloPlaylist>> {
        if (Number.isFinite(page) && page > 1) {
            // 上游 `From` 只能 0；硬翻会在本地造成无限重复，直接结束
            return { items: [], hasMore: false, nextOffset: 0 };
        }
        const size = clampLimit(limit, 25, 60);
        try {
            const body = await qqGet<Record<string, unknown>>("/recommend/playlists", { limit: size });
            return {
                items: asArray(body.playlists)
                    .map(normalizePlaylist)
                    .filter((item): item is MeloPlaylist => item !== null),
                hasMore: body.more === true,
                nextOffset: size,
            };
        } catch (error) {
            return failPage<MeloPlaylist>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 9. 榜单
    // -----------------------------------------------------------------------

    /**
     * 榜单列表（4 组 30 榜，匿名可用）。
     *
     * 上游：`GET /recommend/toplists`
     *
     * @returns 分组页（`hasMore` 恒 false）
     */
    async getToplists(): Promise<MeloPage<MeloToplistGroup>> {
        try {
            const body = await qqGet<Record<string, unknown>>("/recommend/toplists");
            const items = asArray(body.groups)
                .map(normalizeToplistGroup)
                .filter((item): item is MeloToplistGroup => item !== null);
            return { items, hasMore: false, nextOffset: items.length };
        } catch (error) {
            return failPage<MeloToplistGroup>(error);
        }
    }

    /**
     * 榜单详情（匿名可用）。
     *
     * 上游：`GET /recommend/toplist?id=&offset=&limit=`
     *
     * @param id 榜单 id（从 {@link getToplists} 的 `groups[].toplists[].id` 取）
     * @param page 1 基页码
     * @param limit 每页条数（≤100）
     * @returns 歌曲页 + 榜单元信息
     */
    async getToplistDetail(id: string | number, page = 1, limit = DEFAULT_LIMIT): Promise<MeloToplistPage> {
        const toplistId = String(id ?? "").trim();
        if (!toplistId) {
            return { items: [], hasMore: false, nextOffset: 0, error: "缺少榜单 id" };
        }
        const size = clampLimit(limit);
        const offset = offsetOf(page, size);
        try {
            const body = await qqGet<Record<string, unknown>>("/recommend/toplist", {
                id: toplistId,
                offset,
                limit: size,
            });
            const raw = asArray(body.songs);
            const items = normalizeSongs(raw);
            const toplist = normalizeToplist(body.toplist) ?? undefined;
            return {
                items,
                hasMore: body.more === true,
                nextOffset: offset + raw.length,
                ...(toplist ? { toplist } : {}),
            };
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 10. 相似歌曲
    // -----------------------------------------------------------------------

    /**
     * 按 songmid 批量取歌曲详情（`POST /song/batch`）。
     *
     * ## 为什么需要它
     *
     * Folia 资料库里的歌 id 是 `tx::<songmid>`，而宿主播放需要完整条目
     * （标题 / 歌手 / 专辑 / 时长 / 封面）。列表接口已经把详情写进了内存池，池命中就
     * 不需要网络；**只有池未命中**（应用重启后直接点历史队列里的歌）才走这里 ——
     * 一次 `song/batch` 把整批补齐，避免「一首歌打一次网络」。
     *
     * ## 为什么不带登录会话
     *
     * `song/batch` 匿名可用（文档实测 200），未登录也能补元数据；歌曲是否可播由
     * 取址链路决定，与这里无关。
     *
     * @param mids songmid 列表（自动去空、去重、分块，单块 10 个）
     * @returns 归一歌曲；查不到的 mid 不会出现在结果里
     */
    async getSongsByMids(mids: readonly string[]): Promise<MeloSong[]> {
        const unique = Array.from(
            new Set(mids.map((mid) => String(mid ?? "").trim()).filter((mid) => mid.length > 0)),
        );
        if (!unique.length) {
            return [];
        }

        const found: MeloSong[] = [];
        for (let start = 0; start < unique.length; start += SONG_BATCH_SIZE) {
            const chunk = unique.slice(start, start + SONG_BATCH_SIZE);
            try {
                const body = await qqPost<Record<string, unknown>>("/song/batch", {
                    songs: chunk.map((mid) => ({ mid })),
                });
                // 上游把详情放在 `songs`（无登录时）或 `results[].song`（带登录时），两段都读
                found.push(...normalizeSongs(body.songs));
                found.push(...normalizeSongs(asArray(body.results).map((item) => asRecord(item).song)));
            } catch {
                // 单块失败不影响其它块：本批查不到的歌由调用方按「没有元数据」处理
                continue;
            }
        }
        return found;
    }

    /**
     * 相似歌曲。
     *
     * 上游 `/song/similar` **只吃数字 songid**，而宿主内部只有 songmid，所以固定两步：
     * 1. `POST /song/batch {songs:[{mid}]}` 换出数字 `song.id`（匿名可用）；
     * 2. `GET /song/similar?id=<songId>`（需登录）。
     *
     * UNVERIFIED: 待真机联调确认（相似结果字段）
     *
     * @param songmid 歌曲 mid
     * @returns 歌曲页
     */
    async getSimilarSongs(songmid: string): Promise<MeloPage<MeloSong>> {
        const mid = String(songmid ?? "").trim();
        if (!mid) {
            return { items: [], hasMore: false, nextOffset: 0, error: "缺少 songmid" };
        }
        try {
            const batch = await qqPost<Record<string, unknown>>("/song/batch", { songs: [{ mid }] });
            const results = asArray(batch.results);
            const songId = firstString(
                asRecord(asRecord(results[0]).song).id,
                asRecord(asRecord(asArray(batch.songs)[0]).track).id,
            );
            if (!songId) {
                return { items: [], hasMore: false, nextOffset: 0, error: `无法把 songmid 换成 songid：${mid}` };
            }

            const body = await qqGet<Record<string, unknown>>("/song/similar", { id: songId });
            const items = normalizeSongs(body.songs).filter((song) => song.id !== mid);
            return { items, hasMore: false, nextOffset: items.length };
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    // -----------------------------------------------------------------------
    // 11. 最近播放（上游没有这个能力）
    // -----------------------------------------------------------------------

    /**
     * 最近播放：**QQ 音乐没有这个接口**（文档第 11 节已确认）。
     *
     * 固定返回空页 + `needLocalHistory: true`，由宿主用本地播放历史兜底
     * （可选近似：`/user/listening-rank`，但那是统计排行、不是时间序）。
     *
     * @returns 空页 + needLocalHistory
     */
    getRecentPlay(): Promise<MeloPage<MeloSong>> {
        return Promise.resolve({
            items: [],
            hasMore: false,
            nextOffset: 0,
            needLocalHistory: true,
        });
    }

    // -----------------------------------------------------------------------
    // 12. 喜欢歌曲
    // -----------------------------------------------------------------------

    /**
     * 「我喜欢」列表。
     *
     * ## 主路径 / 回落（用户「QQ 没同步过来」的根因）
     *
     * 历史遗留：`/user/liked-songs` 在真机上实测 **500（接口不存在/不可用）**，而
     * `tx.ts` 也把它标成 UNVERIFIED。所以这里：
     * 1. **先尝试** `/user/liked-songs`（可用时优先，保留旧实现）；
     * 2. 失败（非未登录）→ **自动回落到真歌单路径**并打日志：
     *    - `GET /user/playlist`，找 `dirName` 命中「我喜欢 / 我喜欢的音乐」的歌单 tid；
     *    - `GET /user/playlist-detail?tid=&offset=&limit=` 分页读曲目。
     *
     * ## 三态区分（绝不把失败洗成空）
     *
     * - **未登录**（`NeedLoginError`）：返回 `needLogin:true`，且**不再发第二次请求**
     *   （否则等于白打一次、还把「未登录」掩盖成「空」）；
     * - **已登录但没找到「我喜欢」歌单 / 歌单为空**：返回**空页**（无 `error` / `needLogin`），
     *   上层归一成 `available:true` 的空列表；
     * - **两次请求都失败（非未登录）**：返回带 `error` 的失败页。
     *
     * @param page 1 基页码
     * @param limit 每页条数（≤100）
     * @returns 歌曲页
     */
    async getLikedSongs(page = 1, limit = TRACK_LIMIT): Promise<MeloPage<MeloSong>> {
        const size = clampLimit(limit, TRACK_LIMIT);
        const offset = offsetOf(page, size);

        // ① 主路径：/user/liked-songs（真机可能 500；保留作为「可用时优先」的那条）
        if (this.likedRouteUsable) {
            try {
                const body = await this.get<Record<string, unknown>>("/user/liked-songs", {
                    offset,
                    limit: size,
                });
                const raw = asArray(body.songs);
                return {
                    items: normalizeSongs(raw),
                    hasMore: body.more === true,
                    nextOffset: offset + raw.length,
                };
            } catch (error) {
                if (error instanceof NeedLoginError) {
                    // 未登录：不再打第二条路由（别把「没登录」掩成「空」或「失败」）
                    return loginPage<MeloSong>();
                }
                // 500 / 路由不存在 / 传输失败：本次会话内不再重试坏路由，记录并回落
                this.likedRouteUsable = false;
                logLikedRouteFallback(error);
            }
        }

        // ② 回落：/user/playlist 找「我喜欢」→ /user/playlist-detail 分页读
        return this.getLikedSongsViaPlaylist(size, offset);
    }

    /**
     * 回落链路：从「真歌单」读「我喜欢」（`/user/playlist` → `/user/playlist-detail`）。
     *
     * @param size 本页条数
     * @param offset 本页 offset
     * @returns 歌曲页（未登录 / 空 / 失败三态与 {@link getLikedSongs} 一致）
     */
    private async getLikedSongsViaPlaylist(
        size: number,
        offset: number,
    ): Promise<MeloPage<MeloSong>> {
        let tid: string | null;
        try {
            tid = await this.resolveLikedPlaylistTid();
        } catch (error) {
            return failPage<MeloSong>(error);
        }
        if (!tid) {
            // 已登录但确实没有「我喜欢」歌单：这是「空」，不是错误（上层归一成 available:true）
            return { items: [], hasMore: false, nextOffset: offset };
        }
        try {
            const body = await this.get<Record<string, unknown>>("/user/playlist-detail", {
                tid,
                offset,
                limit: size,
            });
            const raw = asArray(body.songs);
            return {
                items: normalizeSongs(raw),
                hasMore: body.more === true,
                nextOffset: offset + raw.length,
            };
        } catch (error) {
            return failPage<MeloSong>(error);
        }
    }

    /**
     * 在 `/user/playlist` 里找 `dirName` 命中「我喜欢 / 我喜欢的音乐」的歌单 tid。
     *
     * 结果按实例缓存（见 {@link likedPlaylistTidCache}），避免每翻一页都重新拉歌单列表。
     *
     * @returns tid；找不到时 `null`
     */
    private async resolveLikedPlaylistTid(): Promise<string | null> {
        if (this.likedPlaylistTidCache !== undefined) {
            return this.likedPlaylistTidCache;
        }
        const body = await this.get<Record<string, unknown>>("/user/playlist", { playCount: 0 });
        const list = asArray(body.playlist);
        for (const entry of list) {
            const record = asRecord(entry);
            const name = firstString(
                record.dirName,
                record.dirname,
                record.dissname,
                record.name,
                record.title,
            );
            if (!LIKED_PLAYLIST_NAME_PATTERN.test(name)) {
                continue;
            }
            const id = firstString(
                record.tid,
                record.dissid,
                record.dirId,
                record.dirid,
                record.id,
            );
            if (id) {
                this.likedPlaylistTidCache = id;
                return id;
            }
        }
        this.likedPlaylistTidCache = null;
        return null;
    }

    // -----------------------------------------------------------------------
    // 13. 收藏写入（加/取消「我喜欢」）
    // -----------------------------------------------------------------------

    /**
     * 加 / 取消「我喜欢」。
     *
     * 上游：`POST /user/song/like`（需登录，**只 POST**），body 形状由路由强制校验：
     *
     * ```json
     * { "song": { "id": 123456, "mid": "003OUlho2HcRHC", "type": 0 }, "liked": true }
     * ```
     *
     * `type` 必须是 `0`（= 曲库歌曲，与 Android 响应里的 `type` 不是同一套编码），
     * `id` 必须是正整数，`mid` 必须匹配 `^[A-Za-z0-9]{1,64}$` —— 少一个、错一个都会被
     * 路由打回 `input` 错误，所以这里先自己挡一遍，避免白发一次请求。
     *
     * 上游已经把**幂等**做好了（先 `IsSongFanByMid` 读状态，已经是目标状态就不写），
     * 所以本层不需要自己读一次状态。
     *
     * ## 不重试
     *
     * 写请求一律 `retryOnRateLimit: false` + `restartOnNetworkError: false`：
     * 429 重放写请求可能变成「写两次」，重启子进程重放更是会把一次用户点击放大成
     * 一次写 + 一次卡顿。失败就失败，让用户在界面上重试。
     *
     * 约定与读方法一致：**不抛异常**，未登录回 `needLogin:true`，其它失败回 `error`。
     *
     * @param input 数字 songid + mid + 目标状态
     * @returns 写入结果
     */
    async setSongLiked(input: {
        id: number;
        mid: string;
        liked: boolean;
    }): Promise<{ ok: boolean; needLogin?: boolean; error?: string }> {
        const id = Number(input?.id);
        const mid = typeof input?.mid === "string" ? input.mid.trim() : "";
        const liked = input?.liked === true;
        if (!Number.isSafeInteger(id) || id <= 0) {
            return { ok: false, error: "缺少数字 songid" };
        }
        if (!/^[A-Za-z0-9]{1,64}$/.test(mid)) {
            return { ok: false, error: "缺少合法 songmid" };
        }

        try {
            const body = (await this.post(
                "/user/song/like",
                { song: { id, mid, type: 0 }, liked },
                { retryOnRateLimit: false, restartOnNetworkError: false },
            )) as Record<string, unknown>;
            const code = firstNumber(body?.code);
            if (code !== undefined && code !== 200) {
                // 上游成功形状是 `{ code:200, liked:<bool> }`；其余业务码一律按失败
                return { ok: false, error: `上游返回 code=${code}` };
            }
            return { ok: true };
        } catch (error) {
            if (error instanceof NeedLoginError) {
                return { ok: false, needLogin: true, error: "需要登录 QQ 音乐" };
            }
            return {
                ok: false,
                error: error instanceof QqApiError ? error.message : String(error),
            };
        }
    }
}

/** 单例（懒创建） */
let instance: MeloPlatformData | null = null;

/**
 * 取 QQ 音乐数据面单例。
 *
 * @returns 单例
 */
export function getMeloPlatformData(): MeloPlatformData {
    if (!instance) {
        instance = new MeloPlatformData();
    }
    return instance;
}

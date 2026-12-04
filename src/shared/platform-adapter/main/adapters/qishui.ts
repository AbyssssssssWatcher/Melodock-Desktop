/**
 * @file adapters/qishui.ts
 * @description
 * 汽水音乐（抖音）歌单 / 单曲解析适配器。
 *
 * ## 结论反转：它现在是**真实实现**，不再是什么都不做的空壳
 *
 * 上一版文件头写着三条「不可解析」的理由（分享页 CSR 空壳 / `nonce="argus-csp-token"` /
 * 需要 `X-Argus` 签名）。**三条都被实测推翻**，逐条留档以免后人再走一遍弯路：
 *
 * | 旧结论 | 实测结果 |
 * | --- | --- |
 * | 分享页是 CSR 空壳，HTML 里没有数据 | ❌ 错。`music.douyin.com/qishui/share/*` 是 **SSR 直出**：`window._ROUTER_DATA` 里就有 `playlist_page.medias[]` / `track_page.audioWithLyricsOption` |
 * | 接口必须带 `argus-csp-token` | ❌ 错。`beta-luna.douyin.com/luna/playlist/detail` 免 nonce、免签名、免登录，标准 JSON |
 * | 必须逆向 `X-Argus` 签名 | ❌ 不需要。上面两条路都不签名 |
 *
 * ## 现在用的两条路（都**不需要登录态**，所以 `withAuth: false`）
 *
 * 1. **主力：luna 歌单详情接口**（POST，标准 JSON，支持分页）
 *    `POST https://beta-luna.douyin.com/luna/playlist/detail`
 *    body `{"playlist_id":"<id>","cursor":"0","count":200}`
 *    → `playlist`（元信息，含 `count_tracks`）+ `media_resources[]`
 *      （每条 `entity.track_wrapper.track`）
 *
 * 2. **兜底：SSR 分享页**（luna 挂了才用）
 *    `GET https://music.douyin.com/qishui/share/playlist?playlist_id=<id>`
 *    → `_ROUTER_DATA.loaderData.playlist_page`：`medias[]`（`entity.track`）+ `playlistInfo`
 *
 * 单曲（`parseSheet` 的「单曲降级」）走 SSR 单曲页：
 * `GET https://music.douyin.com/qishui/share/track?track_id=<id>`
 * → `_ROUTER_DATA.loaderData.track_page.audioWithLyricsOption`
 *
 * ## 五个必踩的坑（都实测过，别「优化」掉）
 *
 * 1. **`count` 只影响请求次数，不存在「每页固定返回 N 条」**：同一个 295 首的歌单，
 *    `count=200` 只需 **2 次**请求（158 + 137），`count=50` 要 **8 次**
 *    （45+36+39+38+39+38+44+16），两种拿到的 id 集合**完全相同、唯一 295、零缺失**。
 *    所以 `count=200` 的唯一理由是**少打几次请求**（2 vs 8）。
 *    ⚠️ 别相信「每页 158 条」这种说法：158 只是那个 295 首歌单首页的实测值，
 *    58 / 41 / 11 条 media 的歌单首屏就是 58 / 41 / 11 条（一次性给全）。
 *    （早期版本这里写过「`count=50` 会静默丢 5 首」，那是把 `cursor` 当成条目偏移了；
 *     用完整翻页复测后该结论**已作废**，`cursor` 只是翻页令牌。）
 *
 * 2. **`next_cursor` 不是「已拿条数」**：295 首的歌单第一页给 158 条、`next_cursor="200"`，
 *    第二页给 137 条、`next_cursor="370"`；58 首的歌单 `next_cursor="60"`；
 *    11 条 media 的歌单 `next_cursor="15"`。它既不能当进度也不能当收尾依据 ——
 *    所以收尾必须多重判断：media 已拿够 `count_tracks` / 空页 /
 *    `next_cursor` 不前进（防死循环）+ 页数硬上限 50。
 *
 * 3. **`count_tracks` 统计的是 media 条数，其中**包含 `type:"video"` 的条目**。
 *    实测：某歌单 11 条 media 里 2 条是视频、另一张 41 条里 1 条是视频（`entity.video`，
 *    没有 `entity.track*`）。若直接把它当「歌曲总数」，跳过视频后
 *    `declaredTotal > songCount` 恒成立 → 用户会看到
 *    「另有 2 首超出平台返回上限未导入」这种**完全错误**的提示（曾经的真缺陷）。
 *    正确口径见 `summarizeMedia()`：`declaredTotal` 用**歌曲数**
 *    （`count_tracks - 跳过数`），`degraded` 只在「media 真的没翻完」时为 true，
 *    跳过项单独挂到 `$raw.skipped`（`computeBoundary` 会渲染成「跳过 N 条非歌曲、M 个视频」）。
 *
 * 4. **封面是半截地址**：`url_cover.urls[0]` 形如 `https://p3-luna.douyinpic.com/img/`，
 *    必须拼 `${urls[0]}${uri}~${template_prefix}-image.image`。直接用它当封面 URL 会 404。
 *    ⚠️ `template_prefix` 不同则缩略图规格不同，**别自己拼死字符串**。
 *
 * 5. **`duration` 单位不统一**：luna / SSR 歌单的 `track.duration` 是**毫秒**（215493），
 *    SSR 单曲页 `audioWithLyricsOption.duration` 是**秒（浮点）**（215.493）。
 *    两条路各用一个转换函数，混用会让时长差 1000 倍。
 *
 * ## 只做「列表导入」，**不做播放取址**（有意为之）
 *
 * luna 只给列表不给播放地址；`/luna/media-player` 有版本风控
 * （`1000062 应用版本有风险`），绕它属于「随时会挂的逆向」，不做。
 * SSR 单曲页里那个 `url` 也不能用：VIP 曲只给 60s 试听，塞进来会让播放变成
 * 「能播一半」的不稳定状态。播放交给用户自己配置的音源（落雪等）。
 *
 * ## 风险声明（写给未来的维护者）
 *
 * - `beta-luna.douyin.com` 是**测试环境域名**，随时可能改名 / 下线；
 * - 这两个接口**没有公开文档**，字段是抓包反推的，字节随时可能改；
 * - 一旦 luna 变了：`getSheetDetail` 会自动回退 SSR 分享页（只能拿前 158 首，
 *   `offset`/`cursor`/`page`/`limit` 参数实测全部无效），并置 `degraded`；
 * - 两条路都变 → 用户看到的是 `WJ-2002`「接口可能已变更」，而不是白屏。
 *
 * ## 搜索：`search()` 是**真实现**（1.2.0 起）
 *
 * 历史：早期这里返回 `null`（「该平台没有搜索能力」），是因为当时没找到可用的
 * 免签名搜索接口；1.2.0 起 `qishui-music-api` 的 `/search/` 用**公共 client token**
 * 就能查，**免登录可用**（详见本文件 `search` 实现的注释）。
 *
 * 契约（**没有变**）：失败返回**空页**（`total:0` + `isEnd:true`）而不是抛错；
 * 请求桥不可用时同样返回空页并留一条 `warn` 日志。聚合搜索据此跳过该平台、不拖垮整体。
 */

import { platformRequest } from "@shared/platform-http/main/index";
import { makeWjError } from "@shared/utils/error";
import { parseSheetLink } from "../url-parser";
import { toAdapterError } from "../errors";
import type {
    AccountFeedKind,
    AdapterRequest,
    IAccountFeedPage,
    IAdapterDeps,
    IAdapterResponse,
    ILikedSongsPage,
    IPlatformAdapter,
    IPlatformSearchResult,
    IParseSheetResult,
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    ISetSongLikedInput,
    ISetSongLikedResult,
} from "../types";
import { pickRemoteBridge, REMOTE_PAGE_LIMIT, type IRemoteBridgeLike } from "../remote-bridge";

/**
 * 车机搜索的**单页条数**。
 *
 * 包内 `search` 的 `limit` 会被 `Math.min(limit, 100)` 钳制，传更大没有意义；
 * 30 是车机接口的原生分页粒度。
 */
export const QISHUI_SEARCH_PAGE_SIZE = 30;

/**
 * 账号「我喜欢」最多读多少首（保护上限，不是业务上限）。
 *
 * 3 万首远超任何真实账号；到顶还没读完就把 `whole` 置 false，
 * 调用方**禁止**据此判定「平台已取消」。
 */
export const QISHUI_LIKED_DEFAULT_LIMIT = 30000;

/**
 * 「推荐场景」点开后取多少首 FM 歌曲。
 *
 * 汽水的场景不是歌单而是**私人 FM 频道**（`feed { scene }`），没有分页语义：
 * 一次取 60 首足够铺满页面；再多打只会消耗推荐池。
 */
export const QISHUI_SCENE_FEED_LIMIT = 60;

/** luna 歌单详情接口（免签名 / 免登录 / 标准 JSON） */
export const QISHUI_LUNA_PLAYLIST_URL = "https://beta-luna.douyin.com/luna/playlist/detail";

/** SSR 歌单分享页（兜底用；只能拿前 158 首） */
export const QISHUI_SHARE_PLAYLIST_URL = "https://music.douyin.com/qishui/share/playlist";

/** SSR 单曲分享页（`parseSheet` 的单曲降级 + `parseSongId` 的落点） */
export const QISHUI_SHARE_TRACK_URL = "https://music.douyin.com/qishui/share/track";

/** 短链域名（`https://qishui.douyin.com/s/<code>/`，302 里带真 id） */
export const QISHUI_SHORT_LINK_HOST = "qishui.douyin.com";

/**
 * 单页条数 —— **固定 200，不许改小**。
 *
 * 实测 `count=50` 时服务端只回 45 条却把 `cursor` 跳到 50，会静默丢歌；
 * 而 `count=200` 每页实际给 158 条，295 首的歌单两页拿全（0 缺失，910ms）。
 */
export const QISHUI_PAGE_SIZE = 200;

/** 分页硬上限（200 × 50 = 10000 首）：防止 `next_cursor` 异常时死循环 */
export const QISHUI_MAX_PAGES = 50;

/** luna 接口最稳的 UA（其它 UA 实测也 200，但没必要赌） */
export const QISHUI_LUNA_USER_AGENT = "Luna/19.1.0 Android";

/** SSR 分享页用桌面 Chrome UA（它是个网页，不是 App 接口） */
export const QISHUI_DESKTOP_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** 短链解析超时（302 是一跳，5s 足够） */
export const QISHUI_SHORT_LINK_TIMEOUT_MS = 5000;

/** 资源不存在 / 私密 / 已删除的业务码（响应体只有约 166 字节，好判定） */
export const QISHUI_RESOURCE_NOT_FOUND = 1000005;

/** 短链展开失败的文案（`WJ-2005`，与 `short-link.ts` 的口径一致） */
export const QISHUI_SHORT_LINK_MESSAGE =
    "汽水短链没打开，请复制完整分享链接（形如 https://qishui.douyin.com/s/xxx/）后重试";

/** 从短链 `Location` / 分享文本里取 id：`playlist_id=` 或 `track_id=`，一次搞定 */
const QISHUI_TARGET_PATTERN = /(?:playlist_id|track_id)=(\d{10,20})/;

/** 汽水 id 的合法形态（10~20 位数字） */
const QISHUI_ID_PATTERN = /^\d{10,20}$/;

/** 封面模板后缀（`url_cover` 拼装用） */
const QISHUI_COVER_SUFFIX = "-image.image";

/** 图片对象（封面 / 头像共用：`urls` 前缀 + `uri` + `template_prefix`） */
interface IQishuiUrlCover {
    uri?: string;
    urls?: string[];
    template_prefix?: string;
}

/** 歌手（实测是对象，带 `name` / `simple_display_name`） */
interface IQishuiArtist {
    id?: string | number;
    name?: string;
    simple_display_name?: string;
}

/** 专辑 */
interface IQishuiAlbum {
    id?: string | number;
    name?: string;
    url_cover?: IQishuiUrlCover | null;
}

/** 曲目（luna 与 SSR 页字段基本一致，只声明用到的；其余整条留在 `$raw`） */
interface IQishuiTrack {
    id?: string | number;
    name?: string;
    /** ⚠️ 毫秒 */
    duration?: number;
    artists?: Array<IQishuiArtist | string> | null;
    album?: IQishuiAlbum | null;
    /** 少数曲目把封面放在顶层而不是 `album.url_cover` */
    url_cover?: IQishuiUrlCover | null;
    media_type?: string;
    [key: string]: unknown;
}

/**
 * `media_resources[]` 的 `entity`：luna 走 `track_wrapper.track`，SSR 页走 `track`；
 * 视频条目走 `video`（**没有** track 包装，见文件头「坑 3」）。
 */
interface IQishuiEntity {
    track?: IQishuiTrack | null;
    track_wrapper?: { track?: IQishuiTrack | null } | null;
    video?: unknown;
}

/** 一条媒体资源（`type` 实测有 `"track"` 与 `"video"` 两种） */
interface IQishuiMediaResource {
    id?: string;
    type?: string;
    entity?: IQishuiEntity | null;
    index?: number;
}

/** 歌单作者 */
interface IQishuiOwner {
    id?: string | number;
    nickname?: string;
}

/** 歌单元信息（luna 的 `playlist` 与 SSR 的 `playlistInfo` 同构） */
interface IQishuiPlaylistInfo {
    id?: string | number;
    title?: string;
    url_cover?: IQishuiUrlCover | null;
    count_tracks?: number;
    owner?: IQishuiOwner | null;
    [key: string]: unknown;
}

/** luna `playlist/detail` 响应 */
interface IQishuiLunaPlaylistResponse {
    status_code?: number;
    status_info?: { status_msg?: string; log_id?: string } | null;
    next_cursor?: string | number;
    playlist?: IQishuiPlaylistInfo | null;
    media_resources?: IQishuiMediaResource[] | null;
}

/** SSR 单曲页的 `audioWithLyricsOption` */
interface IQishuiAudioWithLyricsOption {
    track_id?: string;
    status_code?: number;
    trackName?: string;
    /** 已经是 `"张杰 / HOYO-MiX"` 这种 `/` 连接形态 */
    artistName?: string;
    /** ⚠️ **秒（浮点）**，不是毫秒 */
    duration?: number;
    /** 已是完整 URL，不需要拼模板 */
    coverURL?: string;
    album_id?: string | number;
    trackInfo?: { album?: IQishuiAlbum | null } | null;
}

/** `window._ROUTER_DATA` 的最小结构（SSR 页直出的数据） */
interface IQishuiRouterData {
    loaderData?: {
        playlist_page?: {
            medias?: IQishuiMediaResource[] | null;
            playlistInfo?: IQishuiPlaylistInfo | null;
        } | null;
        track_page?: {
            track_id?: string;
            audioWithLyricsOption?: IQishuiAudioWithLyricsOption | null;
        } | null;
    } | null;
}

/** 短链解析结果 */
interface IQishuiTarget {
    kind: "sheet" | "song";
    id: string;
}

/** fetch 的最小结构（短链只读 `Location`，不跟到底） */
export interface IQishuiFetchResponse {
    status: number;
    headers: { get(name: string): string | null };
}

/** fetch 的最小签名（单测注入桩，不引入 undici 类型） */
export type QishuiFetch = (
    input: string,
    init?: {
        method?: string;
        redirect?: "follow" | "manual" | "error";
        headers?: Record<string, string>;
        signal?: AbortSignal;
    },
) => Promise<IQishuiFetchResponse>;

/** 汽水专属依赖（在通用依赖之上加可调参数，主要给单测用） */
export interface IQishuiAdapterDeps extends IAdapterDeps {
    /** 短链展开用的 fetch（默认全局 `fetch`） */
    fetchImpl?: QishuiFetch;
    /** 单页条数（默认 `QISHUI_PAGE_SIZE` = 200；单测调小以便造分页） */
    pageSize?: number;
    /** 页数上限（默认 `QISHUI_MAX_PAGES` = 50） */
    maxPages?: number;
}

/**
 * 单曲页时长（秒、浮点）→ 整数秒。
 *
 * @param value 秒（浮点）
 * @returns 整数秒；非法值 0
 */
function secondsFromFloat(value?: number): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return 0;
    }
    return Math.round(value);
}

/**
 * 接口时长（**毫秒**）→ 秒。
 *
 * @param value 毫秒
 * @returns 整数秒；非法值 0
 */
export function secondsFromMilliseconds(value?: number): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return 0;
    }
    return Math.round(value / 1000);
}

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
 * 拼封面地址（**最易踩的坑**，见文件头「坑 4」）。
 *
 * `url_cover` 的 `urls[0]` 只是域名前缀（`https://p3-luna.douyinpic.com/img/`），
 * 真地址必须再接 `uri` 与 `~${template_prefix}-image.image`。
 *
 * @param cover `url_cover` 对象
 * @returns 完整 https 地址；信息不全时 undefined（交给 UI 占位）
 */
export function buildQishuiCoverUrl(cover?: IQishuiUrlCover | null): string | undefined {
    if (!cover || typeof cover !== "object") {
        return undefined;
    }
    const urls = Array.isArray(cover.urls) ? cover.urls : [];
    const base = urls.find((item) => typeof item === "string" && item.trim().length > 0);
    const uri = typeof cover.uri === "string" ? cover.uri.trim() : "";
    if (!base || !uri) {
        return undefined;
    }
    const prefix = typeof cover.template_prefix === "string" ? cover.template_prefix.trim() : "";
    const host = base.trim().endsWith("/") ? base.trim() : `${base.trim()}/`;
    return toHttps(prefix ? `${host}${uri}~${prefix}${QISHUI_COVER_SUFFIX}` : `${host}${uri}`);
}

/**
 * 取歌手名数组（实测是对象数组；也容忍字符串数组这种历史形态）。
 *
 * @param artists 接口里的 `artists`
 * @returns 歌手名数组（已去空）
 */
export function artistNamesOf(artists?: Array<IQishuiArtist | string> | null): string[] {
    if (!Array.isArray(artists)) {
        return [];
    }
    const names: string[] = [];    for (const artist of artists) {
        if (typeof artist === "string") {
            const name = artist.trim();
            if (name) {
                names.push(name);
            }
            continue;
        }
        const name =
            typeof artist?.name === "string" && artist.name.trim()
                ? artist.name.trim()
                : typeof artist?.simple_display_name === "string"
                    ? artist.simple_display_name.trim()
                    : "";
        if (name) {
            names.push(name);
        }
    }
    return names;
}

/**
 * 把 `"张杰 / HOYO-MiX"` 这种串切成数组（单曲页用）。
 *
 * @param text 接口给的 `artistName`
 * @returns 歌手名数组
 */
export function splitArtistText(text?: string): string[] {
    if (typeof text !== "string") {
        return [];
    }
    return text
        .split("/")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

/** 从 `media_resources[]` / `medias[]` 的一条里取出 track（两种包装都兼容） */
function pickTrack(resource: IQishuiMediaResource): IQishuiTrack | null {
    const wrapperTrack = resource?.entity?.track_wrapper?.track;
    if (wrapperTrack && typeof wrapperTrack === "object") {
        return wrapperTrack;
    }
    const plainTrack = resource?.entity?.track;
    if (plainTrack && typeof plainTrack === "object") {
        return plainTrack;
    }
    return null;
}

/** 一条 media 的分类结果 */
interface IMediaClassification {
    /** 可映射的曲目；非曲目条目的为 null */
    track: IQishuiTrack | null;
    /** 需要计为「跳过」的类别；曲目条目为 null */
    skip: "video" | "nonTrack" | null;
}

/**
 * 判断一条 media 是「曲目」还是「视频 / 其它非歌曲条目」。
 *
 * 实测（见文件头「坑 3」）：视频条目的形态是 `{ id, type: "video", entity: { video } }`，
 * **没有** `entity.track` / `entity.track_wrapper`。它确实会算进 `count_tracks`，
 * 但绝不能算进「歌曲总数」，否则会误报 `degraded`。
 *
 * 判断顺序（宁可把曲目当曲目，不要把曲目当跳过）：
 * 1. 能取到 track → 曲目（即便 `type` 字段缺失或写了个我们不认识的值）；
 * 2. `type === "video"` 或有 `entity.video` → 视频；
 * 3. 其余（电台 / 播客 / 空壳条目）→ `nonTrack`。
 *
 * @param resource 一条 media
 * @returns 分类结果
 */
function classifyMedia(resource: IQishuiMediaResource): IMediaClassification {
    const track = pickTrack(resource);
    if (track) {
        return { track, skip: null };
    }
    const type = typeof resource?.type === "string" ? resource.type.trim().toLowerCase() : "";
    if (type === "video" || resource?.entity?.video != null) {
        return { track: null, skip: "video" };
    }
    return { track: null, skip: "nonTrack" };
}

/** 跳过项统计（结构即 `IRemoteSheet.$raw.skipped`，`computeBoundary` 直接吃） */
export interface IQishuiSkipped {
    /** 视频条数 */
    video: number;
    /** 其它非歌曲条目数（电台 / 播客 / 空壳） */
    nonTrack: number;
}

/**
 * 汇总一批 media：得到歌曲列表 + 跳过项。
 *
 * @param medias media 数组（luna 的 `media_resources` 或 SSR 的 `medias`）
 * @param seen 跨页去重集合（分页时由调用方持有）
 * @returns `songs`（已映射、已去重）与 `skipped`
 */
function collectMedias(
    medias: readonly IQishuiMediaResource[],
    seen: Set<string>,
): { songs: IRemoteSong[]; skipped: IQishuiSkipped } {
    const songs: IRemoteSong[] = [];
    const skipped: IQishuiSkipped = { video: 0, nonTrack: 0 };
    for (const media of medias) {
        const { track, skip } = classifyMedia(media);
        if (!track) {
            if (skip === "video") {
                skipped.video += 1;
            } else {
                skipped.nonTrack += 1;
            }
            continue;
        }
        const mapped = mapTrack(track);
        // 没有 id 的歌无法落库、没有歌名的卡片是块空白 —— 都算「非歌曲条目」，
        // 不能让它们把 `degraded` 顶起来（否则用户会看到凭空的「另有 N 首未导入」）
        if (!mapped.id || !mapped.title) {
            skipped.nonTrack += 1;
            continue;
        }
        if (seen.has(mapped.id)) {
            continue;
        }
        seen.add(mapped.id);
        songs.push(mapped);
    }
    return { songs, skipped };
}

/**
 * 计算「歌曲口径」的总数与 degraded。
 *
 * `count_tracks` 是 **media 条数（含视频）**，所以：
 * - `songTotal = max(0, mediaTotal - 跳过数)` —— 这才是能解释给用户的「共 N 首」；
 * - `degraded` **只在真的没翻完时**为 true（`fetchedMedia < mediaTotal`），
 *   与「跳过视频」彻底解耦；
 * - `truncated = songTotal - songs.length` 由 `computeBoundary` 算，跳过项不进 truncated。
 *
 * @param mediaTotal `count_tracks`（缺省 / 非法时传 0）
 * @param fetchedMedia 实际翻到的 media 条数（含视频与跳过项）
 * @param songs 已落库的歌曲
 * @param skipped 跳过项
 * @returns `{ declaredTotal, degraded }`
 */
export function summarizeMedia(args: {
    mediaTotal: number;
    fetchedMedia: number;
    songCount: number;
    skipped: IQishuiSkipped;
}): { declaredTotal: number; degraded: boolean } {
    const mediaTotal = Number.isFinite(args.mediaTotal) && args.mediaTotal > 0 ? Math.floor(args.mediaTotal) : 0;
    const skippedTotal = Math.max(0, args.skipped.video) + Math.max(0, args.skipped.nonTrack);
    if (mediaTotal <= 0) {
        // 平台没给总数：以实拿为准，不假装有缺失
        return { declaredTotal: Math.max(0, args.songCount), degraded: false };
    }
    const declaredTotal = Math.max(0, mediaTotal - skippedTotal);
    return {
        declaredTotal,
        // media 没翻完（分页上限 / 版权失效）才算降级
        degraded: args.fetchedMedia > 0 && args.fetchedMedia < mediaTotal,
    };
}

/**
 * 曲目 → `IRemoteSong`。
 *
 * @param raw luna / SSR 页给的 track
 * @returns 统一歌曲结构
 */
function mapTrack(raw: IQishuiTrack): IRemoteSong {
    const artists = artistNamesOf(raw.artists);
    const album = raw.album ?? undefined;
    return {
        platform: "qishui",
        // 汽水的 track_id 就是它的主键（落库 / 去重 / 后续人工补源都用它）
        id: raw.id != null ? String(raw.id).trim() : "",
        title: typeof raw.name === "string" ? raw.name.trim() : "",
        // 与 MF 约定一致：多歌启用 `/` 连接
        artist: artists.join("/"),
        artists,
        // 坑 5：luna / SSR 歌单的 duration 是**毫秒**
        duration: secondsFromMilliseconds(raw.duration),
        album: typeof album?.name === "string" && album.name.trim() ? album.name.trim() : undefined,
        albumId: album?.id != null && String(album.id).trim() ? String(album.id).trim() : undefined,
        artwork: buildQishuiCoverUrl(album?.url_cover ?? raw.url_cover),
        $raw: raw,
    };
}

/**
 * SSR 单曲页的 `audioWithLyricsOption` → `IRemoteSong`。
 *
 * @param trackId 曲目 id（接口没回时兜底用）
 * @param option 单曲页数据
 * @returns 统一歌曲结构
 */
function mapAudioOption(trackId: string, option: IQishuiAudioWithLyricsOption): IRemoteSong {
    const artists = splitArtistText(option.artistName);
    const album = option.trackInfo?.album ?? undefined;
    const albumId =
        option.album_id != null && String(option.album_id).trim()
            ? String(option.album_id).trim()
            : album?.id != null && String(album.id).trim()
                ? String(album.id).trim()
                : undefined;
    return {
        platform: "qishui",
        id: option.track_id != null && String(option.track_id).trim() ? String(option.track_id).trim() : trackId,
        title: typeof option.trackName === "string" ? option.trackName.trim() : "",
        artist: artists.join("/"),
        artists,
        // 单曲页的 duration 是**秒（浮点）**，与歌单接口不同（坑 5）
        duration: secondsFromFloat(option.duration),
        album: typeof album?.name === "string" && album.name.trim() ? album.name.trim() : undefined,
        albumId,
        // `coverURL` 已是完整地址（实测 `...~c5_375x375.jpg`，直接可用）
        artwork: toHttps(option.coverURL),
        $raw: option,
    };
}

/* -------------------------------------------------------------------------- */
/* 车机接口（`qishui-music-api`）的曲目映射                                     */
/* -------------------------------------------------------------------------- */

/**
 * 车机协议的曲目对象（`publicTrack` 的输出）。
 *
 * 与 luna 的 `IQishuiTrack` **完全不同的形状**，所以单独一套映射，不要合并：
 * - luna：`{ id, name, duration(ms), artists[], album{...} }`
 * - 车机：`{ id, base_info{ id, name, duration_ms, song_maker_team }, related_info{ album_link, artist_links }, display_info{ cover_url } }`
 *
 * 字段口径来自 Folia 的 `qishuiNormalize.normalizeQishuiSong`（同一套车机协议）。
 */
interface IQishuiCarTrack {
    id?: string | number;
    base_info?: {
        id?: string | number;
        name?: string;
        duration_ms?: number;
        song_maker_team?: { composers?: Array<{ id?: string; name?: string }> };
    };
    related_info?: {
        album_link?: { id?: string | number; name?: string };
        artist_links?: Array<{ id?: string | number; name?: string }>;
    };
    display_info?: { cover_url?: unknown };
}

/**
 * 车机的 `cover_url` → https 绝对地址。
 *
 * 两种形态都要认：对象（`{ urls[], uri, template_prefix }`，与 luna 的 `url_cover` 同构）
 * 与**纯字符串**（已经拼好的地址）。字符串直接返回的前提是 https —— 渲染进程会拦 http。
 *
 * @param raw `display_info.cover_url`
 * @returns https 地址或 undefined
 */
export function carCoverUrl(raw: unknown): string | undefined {
    if (typeof raw === "string") {
        const text = raw.trim();
        return text.startsWith("https://") ? text : toHttps(text);
    }
    if (raw && typeof raw === "object") {
        return buildQishuiCoverUrl(raw as IQishuiUrlCover);
    }
    return undefined;
}

/** 安全取对象 */
function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

/**
 * 车机曲目 → `IRemoteSong`。
 *
 * @param raw 车机曲目
 * @returns 统一歌曲结构；缺 id 时返回 null（脏数据直接丢，不占列表位）
 */
export function mapCarTrack(raw: unknown): IRemoteSong | null {
    const song = raw as IQishuiCarTrack;
    const base = asRecord(song?.base_info);
    const id = String(base.id ?? song?.id ?? "").trim();
    if (!/^\d{1,30}$/.test(id)) {
        return null;
    }
    const related = asRecord(song?.related_info);
    const album = asRecord(related.album_link);
    const artistLinks = Array.isArray(related.artist_links) ? related.artist_links : [];
    // 兜底：`artist_links` 缺失时用 `song_maker_team.composers`（车机偶尔只给这个）
    const composers = Array.isArray(song?.base_info?.song_maker_team?.composers)
        ? (song?.base_info?.song_maker_team?.composers as Array<{ name?: string }>)
        : [];
    const names = (artistLinks.length ? artistLinks : composers)
        .map((item) => String(item?.name ?? "").trim())
        .filter(Boolean);

    return {
        platform: "qishui",
        id,
        title: String(base.name ?? "").trim(),
        artist: names.join("/"),
        artists: names,
        duration: secondsFromMilliseconds(Number(base.duration_ms) || 0),
        album: String(album.name ?? "").trim() || undefined,
        albumId: album.id != null && String(album.id).trim() ? String(album.id).trim() : undefined,
        artwork: carCoverUrl(asRecord(song?.display_info).cover_url),
        $raw: raw,
    };
}

/**
 * 账号歌单（桥 `user_playlists` 的一条）→ `IRemoteSheetBrief`。
 *
 * ## 字段依据
 *
 * 车机协议里歌单对象的形状与 Folia 的 `qishuiNormalize.normalizeQishuiCollection`
 * （同一套接口）一致：
 * - id：`base_info.id`；
 * - 标题：`base_info.title` 优先，退 `base_info.name`（实测两种都存在过）；
 * - 封面：`display_info.url_cover`（与 luna 的 `url_cover` 同构，必须拼 `~模板后缀`）；
 * - 曲目数：`resource_cnt.track_cnt`；
 * - 作者：`relation_info.owner.nickname`；
 * - 简介：`base_info.desc` / `base_info.intro`。
 *
 * ⚠️ 不要用 `base_info.type === 1` 过滤掉「我喜欢」那张 —— 它就是一张真实歌单，
 * 而 `liked` 分类给的是**歌曲流**（没有歌单 id），过滤掉它会让「我喜欢」在
 * 首页「收藏歌单」里彻底看不见。
 *
 * @param raw 桥返回的一条歌单
 * @returns 歌单摘要；缺 id 返回 null（脏数据不占列表位）
 */
export function mapAccountSheet(raw: unknown): IRemoteSheetBrief | null {
    const item = asRecord(raw);
    const base = asRecord(item.base_info);
    const id = String(base.id ?? "").trim();
    if (!/^\d{1,30}$/.test(id)) {
        return null;
    }
    const title =
        typeof base.title === "string" && base.title.trim()
            ? base.title.trim()
            : typeof base.name === "string" && base.name.trim()
                ? base.name.trim()
                : "";
    const owner = asRecord(asRecord(item.relation_info).owner);
    const trackCount = Number(asRecord(item.resource_cnt).track_cnt);
    const description =
        typeof base.desc === "string" && base.desc.trim()
            ? base.desc.trim()
            : typeof base.intro === "string" && base.intro.trim()
                ? base.intro.trim()
                : "";
    return {
        platform: "qishui",
        id,
        title: title || `汽水歌单 ${id}`,
        artwork: buildQishuiCoverUrl(asRecord(item.display_info).url_cover as IQishuiUrlCover),
        creator:
            typeof owner.nickname === "string" && owner.nickname.trim()
                ? owner.nickname.trim()
                : undefined,
        description: description || undefined,
        songCount:
            Number.isFinite(trackCount) && trackCount > 0 ? Math.floor(trackCount) : undefined,
    };
}

/**
 * 汽水「推荐场景」（`feed_modes` 的一条）→ 歌单摘要。
 *
 * ## 数据口径（上游 `qishuiRecommendations.getRecommendedCollections`）
 *
 * 汽水的推荐不是「歌单」而是**场景电台**：`feed_modes` 返回
 * `{ id, name, group, coverUrl }`，点开场景等于以 `scene=<id>` 起一条私人 FM。
 * 本仓账号面只有 `song` / `sheet` 两种条目形态（`IAccountFeedPage.itemType`），
 * 所以这里映射成**歌单摘要**（`itemType: "sheet"`），id 用 `scene-<id>` 前缀，
 * 与真实歌单 id（纯数字）区分开。
 *
 * ⚠️ **id 形态是虚拟的**：Folia 点开 `playlist:qishui:scene-<id>` 时，适配器的
 * `getSheetDetail` 会识别 `scene-` 前缀并改用 `feed { queue:'fm', scene }` 取一批
 * FM 歌曲（见 `fetchSceneSheet`）—— 场景卡因此可播，但**不是**一个可分页的静态歌单。
 *
 * @param raw `feed_modes` 返回的一条
 * @returns 歌单摘要；缺 id / 缺名返回 null
 */
export function mapSceneSheet(raw: unknown): IRemoteSheetBrief | null {
    const item = asRecord(raw);
    const id = String(item.id ?? "").trim();
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!/^\d{1,30}$/.test(id) || !name) {
        return null;
    }
    const group = typeof item.group === "string" ? item.group.trim() : "";
    return {
        platform: "qishui",
        id: `scene-${id}`,
        title: name,
        artwork: carCoverUrl(item.coverUrl),
        description: group || undefined,
        /**
         * 场景卡是**电台**而不是普通歌单：带上 `type: "radio"` + `personalFm`
         * 让 F 侧渲染「电台」徽标，点击时直接以该 scene 起一条私人 FM。
         */
        type: "radio",
        personalFm: { mode: "SCENE_RCMD", scene: id },
    };
}

/** 默认请求实现（`platformRequest` 的薄包装，便于单测替换） */
const defaultRequest: AdapterRequest = async (options) => {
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
        // 汽水这套接口**不需要登录态**：带上 Cookie 只会让对方更容易风控我们
        withAuth: false,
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

/** 默认 fetch（Node 18+ / Electron 主进程自带） */
function defaultFetch(): QishuiFetch {
    const globalFetch = (globalThis as { fetch?: unknown }).fetch;
    if (typeof globalFetch !== "function") {
        throw makeWjError(
            "WJ-2005",
            QISHUI_SHORT_LINK_MESSAGE,
            "当前运行环境没有 fetch，无法展开汽水短链",
        );
    }
    return globalFetch as QishuiFetch;
}

/**
 * 校验 HTTP 状态。
 *
 * 注意：汽水**没有** `verdict` 分类分支（`classifyResponse` 里只有 wy/tx/kg/kw），
 * 所以这里不用 `assertVerdictOk`，直接看 HTTP 状态 —— 200 即业务成功，
 * 业务失败（如 `status_code:1000005`）由 `assertLunaPayloadOk` 判。
 *
 * @param response 响应
 * @param context 上下文（拼进 `detail`）
 * @throws {IWjError} `WJ-2002`
 */
function assertHttpOk(response: IAdapterResponse<unknown>, context: string): void {
    if (response.status === 200) {
        return;
    }
    throw makeWjError(
        "WJ-2002",
        `汽水音乐接口返回异常（HTTP ${response.status}），请稍后再试`,
        `${context} | status=${response.status} | ${response.rawText.slice(0, 200)}`,
    );
}

/**
 * 校验 luna 的业务码。
 *
 * @param data 响应体
 * @param response 原始响应（拼 detail 用）
 * @param sheetId 歌单 id
 * @throws {IWjError} `WJ-2001`（歌单不存在）/ `WJ-2002`（接口异常）
 */
function assertLunaPayloadOk(
    data: IQishuiLunaPlaylistResponse | null | undefined,
    response: IAdapterResponse<unknown>,
    sheetId: string,
): void {
    const statusCode = typeof data?.status_code === "number" ? data.status_code : 0;
    const statusMsg = data?.status_info?.status_msg ?? "";
    if (statusCode === QISHUI_RESOURCE_NOT_FOUND) {
        // 实测：不存在 / 已删除 / 私密 都是这一个码，响应体约 166 字节
        throw makeWjError(
            "WJ-2001",
            "汽水歌单不存在、已删除或设为私密",
            `playlist_id=${sheetId} status_code=${statusCode} msg=${statusMsg} | ${response.rawText.slice(0, 200)}`,
        );
    }
    if (statusCode !== 0) {
        throw makeWjError(
            "WJ-2002",
            "汽水音乐接口返回异常，请稍后再试",
            `playlist_id=${sheetId} status_code=${statusCode} msg=${statusMsg} | ${response.rawText.slice(0, 200)}`,
        );
    }
    if (!data?.playlist) {
        throw makeWjError(
            "WJ-2002",
            "汽水音乐返回的数据里没有歌单信息，接口可能已变更",
            `playlist_id=${sheetId} keys=${Object.keys(data ?? {}).join(",")} | ${response.rawText.slice(0, 200)}`,
        );
    }
}

/**
 * 从 HTML 里抠出 `window._ROUTER_DATA` 的 JSON 对象（括号配平，跳过字符串）。
 *
 * 为什么不用正则：这段 JSON 有几百 KB、内含 `}</script>` 之类的干扰字符，
 * 非贪婪正则一定会截断在错误位置（实测直接 `JSON.parse` 崩）。
 *
 * @param html 页面 HTML
 * @returns 解析后的对象；找不到 / 解析失败返回 null（调用方按「接口已变更」处理）
 */
export function extractRouterData(html: string): IQishuiRouterData | null {
    const text = typeof html === "string" ? html : "";
    const markerIndex = text.indexOf("_ROUTER_DATA");
    if (markerIndex < 0) {
        return null;
    }
    const start = text.indexOf("{", markerIndex);
    if (start < 0) {
        return null;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let index = start; index < text.length; index++) {
        const char = text[index];
        if (inString) {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (char === "\\") {
                escaped = true;
                continue;
            }
            if (char === "\"") {
                inString = false;
            }
            continue;
        }
        if (char === "\"") {
            inString = true;
            continue;
        }
        if (char === "{") {
            depth++;
            continue;
        }
        if (char === "}") {
            depth--;
            if (depth === 0) {
                end = index;
                break;
            }
        }
    }
    if (end < 0) {
        return null;
    }
    try {
        return JSON.parse(text.slice(start, end + 1)) as IQishuiRouterData;
    } catch {
        return null;
    }
}

/**
 * 从文本 / `Location` 里取汽水 id。
 *
 * @param text 长链接、Location 头或分享文本
 * @returns `{ kind, id }`；没命中返回 null
 */
export function extractQishuiTarget(text: string): IQishuiTarget | null {
    const match = QISHUI_TARGET_PATTERN.exec(typeof text === "string" ? text : "");
    if (!match) {
        return null;
    }
    return {
        kind: match[0].startsWith("track_id=") ? "song" : "sheet",
        id: match[1],
    };
}

/**
 * 是否汽水短链（`https://qishui.douyin.com/s/<code>/`）。
 *
 * @param url 链接
 * @returns 是否短链
 */
export function isQishuiShortLink(url: string): boolean {
    try {
        const parsed = new URL(String(url ?? "").trim());
        return (
            parsed.hostname.toLowerCase() === QISHUI_SHORT_LINK_HOST &&
            /^\/s\/[A-Za-z0-9_-]+\/?$/.test(parsed.pathname)
        );
    } catch {
        return false;
    }
}

/** `next_cursor` 归一（接口给字符串，理论上也可能给数字） */
function normalizeCursor(value: string | number | undefined | null): string {
    if (typeof value === "string") {
        return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
    }
    return "";
}

/**
 * `next_cursor` 是否在前进（防死循环的最后一道闸）。
 *
 * 两边都是数字时按数值比大小；否则只要求「变了」。
 *
 * @param current 当前 cursor
 * @param next 服务端给的 next_cursor
 */
function isCursorAdvancing(current: string, next: string): boolean {
    const currentNumber = Number(current);
    const nextNumber = Number(next);
    if (Number.isFinite(currentNumber) && Number.isFinite(nextNumber)) {
        return nextNumber > currentNumber;
    }
    return next !== current;
}

/**
 * 创建汽水适配器。
 *
 * @param deps 依赖注入（单测传假 request / fetch，并调小 pageSize）
 */
export function createQishuiAdapter(deps: IQishuiAdapterDeps = {}): IPlatformAdapter {
    const request = deps.request ?? defaultRequest;
    const pageSize = Math.max(1, Math.floor(deps.pageSize ?? QISHUI_PAGE_SIZE));
    const maxPages = Math.max(1, Math.floor(deps.maxPages ?? QISHUI_MAX_PAGES));

    /** 展开短链：只读 302 的 `Location`，**不跟到底**（跟到底会白拉几百 KB 的 H5） */
    async function resolveShortLink(link: string): Promise<IQishuiTarget> {
        const url = String(link ?? "").trim();
        const doFetch = deps.fetchImpl ?? defaultFetch();

        let response: IQishuiFetchResponse;
        try {
            response = await doFetch(url, {
                method: "GET",
                redirect: "manual",
                headers: { "User-Agent": QISHUI_DESKTOP_USER_AGENT },
                signal:
                    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                        ? AbortSignal.timeout(QISHUI_SHORT_LINK_TIMEOUT_MS)
                        : undefined,
            });
        } catch (error) {
            throw makeWjError(
                "WJ-2005",
                QISHUI_SHORT_LINK_MESSAGE,
                `短链请求失败：${error instanceof Error ? error.message : String(error)} | ${url}`,
            );
        }

        const location = response.headers.get("location") ?? response.headers.get("Location") ?? "";
        if (response.status < 300 || response.status >= 400 || !location) {
            // 实测无效短链是 `HTTP 200 + {"message":"404 not found"}`，不是 404
            throw makeWjError(
                "WJ-2005",
                QISHUI_SHORT_LINK_MESSAGE,
                `短链没有 302：status=${response.status} location="${location}" | ${url}`,
            );
        }

        const target = extractQishuiTarget(location);
        if (!target) {
            throw makeWjError(
                "WJ-2005",
                QISHUI_SHORT_LINK_MESSAGE,
                `302 的 Location 里没有 playlist_id/track_id：${location} | ${url}`,
            );
        }
        return target;
    }

    /**
     * 主力路径：luna 接口分页拉全量。
     *
     * @param sheetId 歌单 id
     * @returns 统一歌单
     */
    async function fetchSheetViaLuna(sheetId: string): Promise<IRemoteSheet> {
        const seen = new Set<string>();
        const songs: IRemoteSong[] = [];
        const skipped: IQishuiSkipped = { video: 0, nonTrack: 0 };
        let playlist: IQishuiPlaylistInfo | null = null;
        let mediaTotal = 0;
        let fetchedMedia = 0;
        let cursor = "0";
        let pagesFetched = 0;

        for (let page = 1; page <= maxPages; page++) {
            const response = await request({
                platform: "qishui",
                url: QISHUI_LUNA_PLAYLIST_URL,
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "User-Agent": QISHUI_LUNA_USER_AGENT,
                    Accept: "application/json",
                },
                body: { playlist_id: sheetId, cursor, count: pageSize },
                dedupeKey: `qishui:playlist-detail:${sheetId}:${cursor}`,
            });
            assertHttpOk(response, "playlist/detail");

            const data = response.data as IQishuiLunaPlaylistResponse | null | undefined;
            assertLunaPayloadOk(data, response, sheetId);

            pagesFetched = page;
            if (!playlist) {
                playlist = data?.playlist ?? null;
            }
            const countTracks = data?.playlist?.count_tracks;
            if (typeof countTracks === "number" && countTracks > mediaTotal) {
                mediaTotal = countTracks;
            }

            const resources = Array.isArray(data?.media_resources) ? data.media_resources : [];
            if (!resources.length) {
                // 末页之后拿到空数组 = 正常收尾
                break;
            }
            fetchedMedia += resources.length;
            const collected = collectMedias(resources, seen);
            songs.push(...collected.songs);
            skipped.video += collected.skipped.video;
            skipped.nonTrack += collected.skipped.nonTrack;

            // media 已拿够（`count_tracks` 是 media 条数，含视频 —— 见文件头「坑 3」）
            if (mediaTotal > 0 && fetchedMedia >= mediaTotal) {
                break;
            }

            const nextCursor = normalizeCursor(data?.next_cursor);
            if (!nextCursor || !isCursorAdvancing(cursor, nextCursor)) {
                // `next_cursor` 缺失 / 不前进 → 收尾（它不等于「已拿条数」，不能只靠它）
                break;
            }
            cursor = nextCursor;
        }

        const { declaredTotal, degraded } = summarizeMedia({
            mediaTotal,
            fetchedMedia,
            songCount: songs.length,
            skipped,
        });

        if (degraded) {
            deps.logger?.warn("qishui 歌单 media 没翻完，可能不完整", {
                sheetId,
                fetchedMedia,
                mediaTotal,
                songCount: songs.length,
                skipped,
                pages: pagesFetched,
            });
        }

        if (!songs.length) {
            throw makeWjError(
                "WJ-2003",
                "汽水歌单里没有可解析的歌曲",
                `playlist_id=${sheetId} mediaTotal=${mediaTotal} fetchedMedia=${fetchedMedia} skipped=${JSON.stringify(skipped)} pages=${pagesFetched}`,
            );
        }

        const info = playlist ?? {};
        return {
            platform: "qishui",
            id: info.id != null && String(info.id).trim() ? String(info.id).trim() : sheetId,
            title:
                typeof info.title === "string" && info.title.trim()
                    ? info.title.trim()
                    : `汽水歌单 ${sheetId}`,
            artwork: buildQishuiCoverUrl(info.url_cover),
            creator:
                typeof info.owner?.nickname === "string" && info.owner.nickname.trim()
                    ? info.owner.nickname.trim()
                    : undefined,
            // 歌曲口径（已扣掉视频 / 非歌曲条目），这样 UI 的「共 N 首」才对得上
            declaredTotal,
            songCount: songs.length,
            degraded,
            songs,
            // 跳过项：`computeBoundary` 会渲染成「跳过 M 条非歌曲、K 个视频」
            $raw: { skipped },
        };
    }

    /**
     * 兜底路径：SSR 分享页（**只能拿前 158 首**，SSR 上限，分页参数实测无效）。
     *
     * @param sheetId 歌单 id
     * @returns 统一歌单（`degraded` 按声明总数判定）
     */
    async function fetchSheetViaSharePage(sheetId: string): Promise<IRemoteSheet> {
        const response = await request({
            platform: "qishui",
            url: QISHUI_SHARE_PLAYLIST_URL,
            params: { playlist_id: sheetId },
            headers: {
                "User-Agent": QISHUI_DESKTOP_USER_AGENT,
                Accept: "text/html,application/xhtml+xml",
            },
            parse: "text",
            dedupeKey: `qishui:share-playlist:${sheetId}`,
        });
        assertHttpOk(response, "share/playlist");

        const html =
            typeof response.rawText === "string" && response.rawText
                ? response.rawText
                : typeof response.data === "string"
                    ? response.data
                    : "";
        const routerData = extractRouterData(html);
        const page = routerData?.loaderData?.playlist_page;
        if (!page) {
            throw makeWjError(
                "WJ-2002",
                "汽水分享页里没有歌单数据，接口可能已变更",
                `playlist_id=${sheetId} htmlLength=${html.length}`,
            );
        }

        const seen = new Set<string>();
        const medias = Array.isArray(page.medias) ? page.medias : [];
        const { songs, skipped } = collectMedias(medias, seen);

        if (!songs.length) {
            throw makeWjError(
                "WJ-2003",
                "汽水歌单里没有可解析的歌曲",
                `playlist_id=${sheetId} medias=${medias.length} skipped=${JSON.stringify(skipped)}`,
            );
        }

        const info = page.playlistInfo ?? {};
        const { declaredTotal, degraded } = summarizeMedia({
            mediaTotal: typeof info.count_tracks === "number" ? info.count_tracks : 0,
            fetchedMedia: medias.length,
            songCount: songs.length,
            skipped,
        });
        if (degraded) {
            deps.logger?.warn("qishui 走 SSR 兜底，只拿到前若干条 media", {
                sheetId,
                fetchedMedia: medias.length,
                mediaTotal: info.count_tracks ?? 0,
                songCount: songs.length,
                skipped,
            });
        }

        return {
            platform: "qishui",
            id: info.id != null && String(info.id).trim() ? String(info.id).trim() : sheetId,
            title:
                typeof info.title === "string" && info.title.trim()
                    ? info.title.trim()
                    : `汽水歌单 ${sheetId}`,
            artwork: buildQishuiCoverUrl(info.url_cover),
            creator:
                typeof info.owner?.nickname === "string" && info.owner.nickname.trim()
                    ? info.owner.nickname.trim()
                    : undefined,
            declaredTotal,
            songCount: songs.length,
            degraded,
            songs,
            $raw: { skipped },
        };
    }

    /**
     * 拉单曲（SSR 单曲页）。
     *
     * @param trackId 曲目 id
     * @returns 统一歌曲结构
     */
    async function fetchTrackDetail(trackId: string): Promise<IRemoteSong> {
        const response = await request({
            platform: "qishui",
            url: QISHUI_SHARE_TRACK_URL,
            params: { track_id: trackId },
            headers: {
                "User-Agent": QISHUI_DESKTOP_USER_AGENT,
                Accept: "text/html,application/xhtml+xml",
            },
            parse: "text",
            dedupeKey: `qishui:share-track:${trackId}`,
        });
        assertHttpOk(response, "share/track");

        const html =
            typeof response.rawText === "string" && response.rawText
                ? response.rawText
                : typeof response.data === "string"
                    ? response.data
                    : "";
        const option = extractRouterData(html)?.loaderData?.track_page?.audioWithLyricsOption;
        if (!option || typeof option.trackName !== "string" || !option.trackName.trim()) {
            throw makeWjError(
                "WJ-2001",
                "汽水单曲不存在或已删除",
                `track_id=${trackId} htmlLength=${html.length}`,
            );
        }
        return mapAudioOption(trackId, option);
    }

    /**
     * 解析歌单（luna 优先，失败回退 SSR 分享页）。
     *
     * @param sheetId 歌单 id
     * @returns 统一歌单
     */
    async function fetchSheetDetail(sheetId: string): Promise<IRemoteSheet> {
        const id = String(sheetId ?? "").trim();
        if (!QISHUI_ID_PATTERN.test(id)) {
            throw makeWjError("WJ-2001", `汽水歌单 id 非法：${sheetId}`, String(sheetId));
        }
        try {
            return await fetchSheetViaLuna(id);
        } catch (error) {
            const code = (error as { code?: string })?.code;
            // 歌单本身不存在 / 里面没歌：回退 SSR 也救不回来，别白打一次请求
            if (code === "WJ-2001" || code === "WJ-2003") {
                throw error;
            }
            deps.logger?.warn("qishui luna 拉取失败，回退 SSR 分享页（只能拿前 158 首）", {
                sheetId: id,
                error: error instanceof Error ? error.message : String(error),
            });
            return await fetchSheetViaSharePage(id);
        }
    }

    /** 解析链接（短链分流 → 单曲 / 歌单） */
    async function parseSheetInternal(urlLike: string): Promise<IParseSheetResult> {
        const text = String(urlLike ?? "").trim();
        if (!text) {
            throw makeWjError("WJ-2001", "请粘贴汽水音乐的歌单链接或分享文本", "输入为空");
        }

        const parsed = parseSheetLink(text);
        if (parsed.platform !== "qishui") {
            throw makeWjError(
                "WJ-2001",
                "这不是汽水音乐的链接，请检查后重试",
                `platform=${parsed.platform} reason=${parsed.reason ?? ""}`,
            );
        }

        let target: IQishuiTarget | null = null;
        if ((parsed.kind === "sheet" || parsed.kind === "song") && parsed.sheetId) {
            target = { kind: parsed.kind, id: parsed.sheetId };
        } else if (parsed.needsResolve && parsed.rawUrl && isQishuiShortLink(parsed.rawUrl)) {
            // 短链只能靠 302 拿真 id：这里才允许发请求
            target = await resolveShortLink(parsed.rawUrl);
        } else {
            // 兜底：文本里直接带 `playlist_id=` / `track_id=`（如 iesdouyin 中转页）
            target = extractQishuiTarget(parsed.rawUrl ?? text) ?? extractQishuiTarget(text);
        }

        if (!target) {
            throw makeWjError(
                "WJ-2001",
                "链接里没有解析到汽水歌单 / 单曲 id，请复制完整分享链接后重试",
                parsed.reason ?? text,
            );
        }

        if (target.kind === "song") {
            return { kind: "song", song: await fetchTrackDetail(target.id) };
        }
        return { kind: "sheet", sheet: await fetchSheetDetail(target.id) };
    }

    /* ---------------------------------------------------------------------- */
    /* 车机桥（`qishui-music-api`）—— 搜索 / 账号「我喜欢」                     */
    /* ---------------------------------------------------------------------- */

    /**
     * 取统一请求桥（`qishui`）。
     * @returns 桥或 null（不可用 = 该能力降级，不抛错）
     */
    function carBridge(): IRemoteBridgeLike | null {
        return pickRemoteBridge(deps.remoteBridge, "qishui");
    }

    /**
     * 「推荐场景」→ 可播歌单（`feed { queue: 'fm', scene }`）。
     *
     * ## 为什么场景卡点开要走这里
     *
     * 汽水的推荐场景（`feed_modes`）不是真实歌单：它的 id 是 `scene-<sceneId>`
     * （见 {@link mapSceneSheet}），没有对应的 `playlist_tracks`。上游点击场景的
     * 语义就是「以这个 scene 起一条私人 FM」，所以这里按同一口径取一批歌，
     * 交给 `playlistTracks` 当普通歌单播放。
     *
     * 失败时抛错，由 {@link getSheetDetail} 统一转成适配器错误（调用方回空页）。
     *
     * @param sceneId `feed_modes` 的场景 id（纯数字）
     * @param sheetId 原始 Folia id（`scene-<sceneId>`，原样回给调用方）
     * @returns 歌单（title 留空，调用方不依赖它）
     */
    async function fetchSceneSheet(sceneId: string, sheetId: string): Promise<IRemoteSheet> {
        const bridge = carBridge();
        if (!bridge) {
            throw new Error("Qishui scene feed needs the desktop bridge");
        }
        const result = await bridge.request<{ items?: unknown[]; hasMore?: boolean }>("feed", {
            queue: "fm",
            scene: sceneId,
            limit: QISHUI_SCENE_FEED_LIMIT,
        });
        if (!result.ok) {
            throw new Error("Qishui scene feed failed");
        }
        const rows = Array.isArray(result.data?.items) ? result.data.items : [];
        const songs = rows
            .map((row) => mapCarTrack(row))
            .filter((song): song is IRemoteSong => Boolean(song));
        return {
            platform: "qishui",
            id: sheetId,
            title: "",
            declaredTotal: songs.length,
            songCount: songs.length,
            degraded: false,
            songs,
        };
    }

    /**
     * 找账号的「我喜欢」歌单。
     *
     * ## 判据
     *
     * 汽水的「我喜欢」就是一张 `base_info.type === 1` 的普通歌单，**id 每个账号都不同**
     * （不是固定值），所以必须从 `user_playlists` 里翻出来。
     *
     * ## 四种结局必须分开（这是本轮最容易写错的地方）
     *
     * - `needLogin`：未登录 → 调用方回 `needLogin:true`；
     * - `unavailable`：请求失败 / 桥不可用 → 调用方回 `available:false`；
     * - `notFound`：**登录了但没有这张歌单** → 调用方回 `available:false`
     *   （⚠️ 绝不能回「空列表」：清理逻辑会把用户的整段收藏删光）；
     * - `ok`：带 id + ownerId。
     *
     * @param bridge 桥
     * @returns 四态
     */
    async function findLikedPlaylist(
        bridge: IRemoteBridgeLike,
    ): Promise<
        | { kind: "ok"; id: string; ownerId: string }
        | { kind: "needLogin" }
        | { kind: "unavailable" }
        | { kind: "notFound" }
    > {
        let offset = 0;
        for (let page = 0; page <= REMOTE_PAGE_LIMIT; page++) {
            const result = await bridge.request<{
                items?: unknown[];
                hasMore?: boolean;
                nextOffset?: number;
            }>("user_playlists", { limit: 100, offset });
            if (!result.ok) {
                return result.error?.code === "auth-required"
                    ? { kind: "needLogin" }
                    : { kind: "unavailable" };
            }
            const rows = Array.isArray(result.data?.items) ? result.data.items : [];
            for (const row of rows) {
                const item = asRecord(row);
                const base = asRecord(item.base_info);
                if (Number(base?.type) !== 1) {
                    continue;
                }
                const id = String(base?.id ?? "").trim();
                if (!id) {
                    continue;
                }
                const owner = asRecord(asRecord(item.relation_info).owner);
                return {
                    kind: "ok",
                    id,
                    ownerId: String(base?.owner_id ?? owner?.id ?? "").trim(),
                };
            }
            const next = Number(result.data?.nextOffset);
            if (result.data?.hasMore !== true || !Number.isSafeInteger(next) || next <= offset) {
                break;
            }
            offset = next;
        }
        return { kind: "notFound" };
    }

    /**
     * 读「我喜欢」歌单的曲目（**带元数据**，不是只有 id）。
     *
     * 为什么不直接调 `liked_songs`：那个包只回 `{ ids, whole, total }`
     * （`qishui-music-api/src/library.cjs:54-79`）—— 拿到 id 还要再逐批换元数据，
     * 白白多一轮请求。`playlist_tracks` 一次就给完整曲目。
     *
     * `liked_songs` 降级成**校验**：条数对不上只记日志，不改变结论
     * （它的 `whole` 与分页口径和我们不完全一致，不能拿它否定主路径）。
     *
     * @param bridge 桥
     * @param id 歌单 id
     * @param ownerId 歌单 owner
     * @param limit 最多读多少首
     */
    async function readLikedTracks(
        bridge: IRemoteBridgeLike,
        id: string,
        ownerId: string,
        limit: number,
    ): Promise<{
        kind: "ok" | "needLogin" | "unavailable";
        songs: IRemoteSong[];
        whole: boolean;
    }> {
        const songs: IRemoteSong[] = [];
        const seen = new Set<string>();
        let offset = 0;
        let whole = false;

        for (let page = 0; page <= REMOTE_PAGE_LIMIT; page++) {
            const result = await bridge.request<{
                items?: unknown[];
                hasMore?: boolean;
                nextOffset?: number;
            }>("playlist_tracks", { id, ownerId, limit: 100, offset });
            if (!result.ok) {
                return {
                    kind: result.error?.code === "auth-required" ? "needLogin" : "unavailable",
                    songs: [],
                    whole: false,
                };
            }
            const rows = Array.isArray(result.data?.items) ? result.data.items : [];
            for (const row of rows) {
                const mapped = mapCarTrack(row);
                if (!mapped || seen.has(mapped.id)) {
                    continue;
                }
                seen.add(mapped.id);
                songs.push(mapped);
                if (songs.length >= limit) {
                    return { kind: "ok", songs, whole: false };
                }
            }
            const next = Number(result.data?.nextOffset);
            if (
                result.data?.hasMore !== true ||
                !Number.isSafeInteger(next) ||
                next <= offset ||
                rows.length === 0
            ) {
                whole = result.data?.hasMore !== true;
                break;
            }
            offset = next;
        }

        return { kind: "ok", songs, whole };
    }

    /**
     * 汽水探索流是否已经启动过（`feed{queue:'explore'}` 的 `first` 只在第一次为 true）。
     *
     * 汽水没有 offset，靠**进程内计数**推进：第一次带 `first:true` 重置到流头，
     * 之后每次 `first:false` 会往后取新的一批 —— 这正是「换一批 = 整页重读」想要的效果。
     * 请求失败时保持 false，下次还能重新从头来。
     */
    let exploreStarted = false;
    const adapter: IPlatformAdapter = {
        platform: "qishui",
        displayName: "汽水音乐",
        /** 实测可用（luna 295/295 零缺失，详情见文件头）→ 进 `listAdapters()`，UI 选择器可见 */
        tier: 1,
        verified: true,
        async parseSheet(urlLike: string): Promise<IParseSheetResult> {
            try {
                return await parseSheetInternal(urlLike);
            } catch (error) {
                throw toAdapterError(error, "qishui", "parseSheet");
            }
        },
        /**
         * 在线搜索（**走车机接口的包**，需要账号会话之外的公共令牌）。
         *
         * 历史：这里曾经返回 `null`（「luna 没有免签名搜索」）。现在
         * `qishui-music-api` 的 `search` 走 `/search/` + 公共 client token，
         * 免登录可用，所以它是真实现。
         *
         * 契约不变：**失败返回空页而不是抛错**（聚合搜索是多平台并发的，
         * 一家挂掉不能拖垮整页）。
         *
         * @param keyword 关键词
         * @param page 页码（1 基）
         * @returns 搜索结果；桥不可用时 `total:0, isEnd:true`
         */
        async search(keyword: string, page = 1): Promise<IPlatformSearchResult | null> {
            const trimmed = String(keyword ?? "").trim();
            const safePage = Math.max(1, Math.floor(page) || 1);
            const empty: IPlatformSearchResult = {
                platform: "qishui",
                keyword: trimmed,
                page: safePage,
                pageSize: QISHUI_SEARCH_PAGE_SIZE,
                total: 0,
                isEnd: true,
                songs: [],
            };
            if (!trimmed) {
                return empty;
            }
            const bridge = carBridge();
            if (!bridge) {
                deps.logger?.warn("qishui 搜索跳过：请求桥不可用");
                return empty;
            }
            try {
                const result = await bridge.request<{
                    items?: unknown[];
                    hasMore?: boolean;
                    nextOffset?: number;
                }>("search", {
                    query: trimmed,
                    limit: QISHUI_SEARCH_PAGE_SIZE,
                    offset: (safePage - 1) * QISHUI_SEARCH_PAGE_SIZE,
                });
                if (!result.ok) {
                    deps.logger?.warn("qishui 搜索失败", {
                        operation: "search",
                        upstreamCode: result.error?.upstreamCode ?? "",
                    });
                    return empty;
                }
                const rows = Array.isArray(result.data?.items) ? result.data.items : [];
                const songs = rows
                    .map((row) => mapCarTrack(row))
                    .filter((song): song is IRemoteSong => Boolean(song));
                return {
                    platform: "qishui",
                    keyword: trimmed,
                    page: safePage,
                    pageSize: QISHUI_SEARCH_PAGE_SIZE,
                    total: songs.length,
                    isEnd: result.data?.hasMore !== true,
                    songs,
                };
            } catch {
                return empty;
            }
        },
        parseSongId(urlLike: string): string | null {
            const text = String(urlLike ?? "").trim();
            if (!text) {
                return null;
            }
            const parsed = parseSheetLink(text);
            if (parsed.platform === "qishui") {
                if (parsed.kind === "song" && parsed.sheetId) {
                    return parsed.sheetId;
                }
                // 短链要发网络请求，而本方法是同步的 → 不展开（交给 parseSheet）
                if (parsed.needsResolve) {
                    return null;
                }
            }
            const match = /track_id=(\d{10,20})/.exec(text);
            return match ? match[1] : null;
        },
        async getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
            try {
                const id = String(sheetId ?? "").trim();
                // 推荐场景卡：`scene-<id>` 不是真实歌单，按 FM 频道取一批歌
                const sceneMatch = /^scene-(\d{1,30})$/.exec(id);
                if (sceneMatch) {
                    return await fetchSceneSheet(sceneMatch[1] as string, id);
                }
                return await fetchSheetDetail(id);
            } catch (error) {
                throw toAdapterError(error, "qishui", "getSheetDetail");
            }
        },

        /**
         * **账号「我喜欢」歌单**（需要登录）。
         *
         * 主路径：`user_playlists` 找 `base_info.type === 1` → `playlist_tracks` 翻页取全量。
         *
         * ⚠️ **找不到「我喜欢」歌单必须回 `available:false`，不能回空列表**：
         * 汽水在账号从没收藏过 / 风控拦下时都可能拿不到那张歌单，而清理链路会把
         * 「空列表」解释成「平台侧这些歌都取消了」—— 一次误解就是整段收藏被删光。
         *
         * @param options.limit 最多读多少首（缺省 3000）
         * @returns 四态页（**永不抛异常**）
         */
        async getLikedSongs(options?: { limit?: number }): Promise<ILikedSongsPage> {
            const failed = (): ILikedSongsPage => ({
                available: false,
                needLogin: false,
                whole: false,
                songs: [],
            });
            const bridge = carBridge();
            if (!bridge) {
                deps.logger?.warn("qishui 我喜欢读取跳过：请求桥不可用");
                return failed();
            }
            const requested = Math.floor(options?.limit ?? QISHUI_LIKED_DEFAULT_LIMIT);
            const limit = Math.max(
                1,
                Math.min(
                    QISHUI_LIKED_DEFAULT_LIMIT,
                    Number.isFinite(requested) ? requested : QISHUI_LIKED_DEFAULT_LIMIT,
                ),
            );
            try {
                const playlist = await findLikedPlaylist(bridge);
                if (playlist.kind === "needLogin") {
                    return { available: true, needLogin: true, whole: false, songs: [] };
                }
                if (playlist.kind !== "ok") {
                    // notFound / unavailable 一律「不可用」——**不是**「一首都没有」
                    deps.logger?.warn("qishui 我喜欢歌单不可用", { reason: playlist.kind });
                    return failed();
                }
                const read = await readLikedTracks(bridge, playlist.id, playlist.ownerId, limit);
                if (read.kind === "needLogin") {
                    return { available: true, needLogin: true, whole: false, songs: [] };
                }
                if (read.kind !== "ok") {
                    return failed();
                }
                return {
                    available: true,
                    needLogin: false,
                    whole: read.whole,
                    total: read.songs.length,
                    songs: read.songs,
                };
            } catch (error) {
                deps.logger?.warn("qishui 我喜欢读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return failed();
            }
        },

        /**
         * **账号分类**（MD 首页四区 / F 资料库共用）。
         *
         * ## 1.2.0 起四类有真实数据，只有 `daily` 没有（按上游映射）
         *
         * | kind | 数据源（operation） | itemType |
         * | --- | --- | --- |
         * | `liked` | {@link getLikedSongs}（`user_playlists` 找 type=1 → `playlist_tracks`） | `song` |
         * | `playlists` | 桥 `user_playlists`（自建 + 收藏，含「我喜欢」那张） | `sheet` |
         * | `featured` | 桥 `feed_modes`（场景目录，推荐 / 探索用） | `sheet` |
         * | `radio` | 桥 `feed { queue: 'fm' }`（私人 FM） | `song` |
         * | `daily` | — | 车机协议**没有**账号日推 → `available:false` |
         *
         * ## 空结果 ≠ 能力不可用
         *
         * 登录成功、请求成功但列表为空 → **`available:true + 空 items`**（UI 显示空态）；
         * 只有「桥不可用 / 上游失败 / 协议形状不对 / 平台没这个能力」才回 `available:false`
         * （UI 整区隐藏）。把空列表回成 `available:false` 会让「收藏歌单 / 推荐」整块消失。
         *
         * 未登录：`user_playlists` 在白名单里是 auth-required 操作，桥在**发请求之前**
         * 就返回 `auth-required`，所以这里不会多打一次网络。
         *
         * @param kind 分类 key
         * @param limit 条数上限（钳到 `[1,100]`）
         * @returns 分类页（**永不抛异常**）
         */
        async getAccountFeed(kind: AccountFeedKind, limit = 30): Promise<IAccountFeedPage> {
            const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
            const unavailable = (itemType: "song" | "sheet"): IAccountFeedPage => ({
                available: false,
                needLogin: false,
                itemType,
                items: [],
                hasMore: false,
            });

            if (kind === "liked") {
                const page = (await this.getLikedSongs?.({ limit: safeLimit })) ?? {
                    available: false,
                    needLogin: false,
                    whole: false,
                    songs: [],
                };
                if (page.needLogin) {
                    return { available: true, needLogin: true, itemType: "song", items: [], hasMore: false };
                }
                if (!page.available) {
                    return unavailable("song");
                }
                const songs = page.songs.slice(0, safeLimit);
                // 登录了但一首都没收藏：**空列表不是能力不可用**。
                // `available:false` 会让上层整区隐藏（用户看到「收藏歌单」消失），
                // 这里明确回 `available:true + 空`，由 UI 显示空态。
                return {
                    available: true,
                    needLogin: false,
                    itemType: "song",
                    items: songs,
                    // `whole:false` = 没读全（读到保护上限 / 被截断），后面确实还有
                    hasMore: page.whole !== true,
                };
            }

            if (kind === "playlists") {
                const bridge = carBridge();
                if (!bridge) {
                    deps.logger?.warn("qishui 账号歌单跳过：请求桥不可用");
                    return unavailable("sheet");
                }
                try {
                    const result = await bridge.request<{
                        items?: unknown[];
                        hasMore?: boolean;
                        nextOffset?: number;
                    }>("user_playlists", { limit: safeLimit, offset: 0 });
                    if (!result.ok) {
                        return result.error?.code === "auth-required"
                            ? { available: true, needLogin: true, itemType: "sheet", items: [], hasMore: false }
                            : unavailable("sheet");
                    }
                    const rows = Array.isArray(result.data?.items) ? result.data.items : [];
                    const items: IRemoteSheetBrief[] = [];
                    const seen = new Set<string>();
                    for (const row of rows) {
                        const sheet = mapAccountSheet(row);
                        if (!sheet || seen.has(sheet.id)) {
                            continue;
                        }
                        seen.add(sheet.id);
                        items.push(sheet);
                        if (items.length >= safeLimit) {
                            break;
                        }
                    }
                    if (!items.length) {
                        // 账号里确实没有歌单：空列表 ≠ 能力不可用（见 liked 分支的同一口径）
                        return {
                            available: true,
                            needLogin: false,
                            itemType: "sheet",
                            items: [],
                            hasMore: false,
                        };
                    }
                    return {
                        available: true,
                        needLogin: false,
                        itemType: "sheet",
                        items,
                        hasMore: result.data?.hasMore === true,
                    };
                } catch (error) {
                    deps.logger?.warn("qishui 账号歌单读取异常", {
                        kind: error instanceof Error ? error.name : "object",
                    });
                    return unavailable("sheet");
                }
            }

            /**
             * `featured`：推荐场景（`feed_modes`，只读、免登录）。
             *
             * 上游 `qishuiRecommendations.getRecommendedCollections` 就是把
             * `feed_modes` 的场景映射成卡片；这里只映射成歌单摘要（见
             * {@link mapSceneSheet} 的已知边界）。
             *
             * 空场景目录是**合法的空结果**（包内 `feed.modes` 注释明确写了
             * "An explicitly empty catalogue is valid"）→ 回 `available:true + 空`，
             * **不要**回 `available:false`（那会让推荐区整块消失）。
             */
            if (kind === "featured") {
                const bridge = carBridge();
                if (!bridge) {
                    deps.logger?.warn("qishui 推荐场景跳过：请求桥不可用");
                    return unavailable("sheet");
                }
                try {
                    const result = await bridge.request<unknown>("feed_modes", {});
                    if (!result.ok) {
                        return result.error?.code === "auth-required"
                            ? { available: true, needLogin: true, itemType: "sheet", items: [], hasMore: false }
                            : unavailable("sheet");
                    }
                    if (!Array.isArray(result.data)) {
                        // 协议形状不对（`feed_mode_block` 缺失）= 真失败，不是空目录
                        return unavailable("sheet");
                    }
                    const items: IRemoteSheetBrief[] = [];
                    const seen = new Set<string>();
                    for (const row of result.data) {
                        const scene = mapSceneSheet(row);
                        if (!scene || seen.has(scene.id)) {
                            continue;
                        }
                        seen.add(scene.id);
                        items.push(scene);
                        if (items.length >= safeLimit) {
                            break;
                        }
                    }
                    return {
                        available: true,
                        needLogin: false,
                        itemType: "sheet",
                        items,
                        hasMore: false,
                    };
                } catch (error) {
                    deps.logger?.warn("qishui 推荐场景读取异常", {
                        kind: error instanceof Error ? error.name : "object",
                    });
                    return unavailable("sheet");
                }
            }

            /**
             * `radio`：私人 FM（`feed { queue: 'fm' }`，只读）。
             *
             * 与上游 `getPersonalFm` 同一条链路（不传 `scene` / `preference` 时就是
             * 默认频道）。空 `items` 是合法的「这一轮没有歌」→ `available:true + 空`。
             */
            if (kind === "radio") {
                const bridge = carBridge();
                if (!bridge) {
                    deps.logger?.warn("qishui 电台跳过：请求桥不可用");
                    return unavailable("song");
                }
                try {
                    const result = await bridge.request<{ items?: unknown[]; hasMore?: boolean }>("feed", {
                        queue: "fm",
                        limit: safeLimit,
                    });
                    if (!result.ok) {
                        return result.error?.code === "auth-required"
                            ? { available: true, needLogin: true, itemType: "song", items: [], hasMore: false }
                            : unavailable("song");
                    }
                    const rows = Array.isArray(result.data?.items) ? result.data.items : [];
                    const songs = rows
                        .map((row) => mapCarTrack(row))
                        .filter((song): song is IRemoteSong => Boolean(song))
                        .slice(0, safeLimit);
                    return {
                        available: true,
                        needLogin: false,
                        itemType: "song",
                        items: songs,
                        hasMore: result.data?.hasMore === true,
                    };
                } catch (error) {
                    deps.logger?.warn("qishui 电台读取异常", {
                        kind: error instanceof Error ? error.name : "object",
                    });
                    return unavailable("song");
                }
            }

            // daily：汽水车机协议没有日推，不编数据（`available:false` = 没这个能力）
            return unavailable("song");
        },

        /**
         * **平台自己的私人 FM**（`feed { queue: 'fm' }`），可带场景选择。
         *
         * 与 `getAccountFeed('radio')` 是同一条上游，区别只在于这里能带**启动选择**：
         * - `SCENE_RCMD` + `scene` → `feed{ queue:'fm', scene }`（推荐场景磁贴点击）
         * - `FAMILIAR` → `preference:'familiar'`；`EXPLORE` → `preference:'fresh'`
         * - 其余（含空）→ 默认频道
         *
         * 约定：永不抛异常，失败回空数组。
         *
         * @param options 选择参数（`mode` / `scene`）+ 条数
         * @returns 统一歌曲结构
         */
        async getPersonalFm(options?: { mode?: string; scene?: string | null; limit?: number }): Promise<IRemoteSong[]> {
            const bridge = carBridge();
            if (!bridge) {
                deps.logger?.warn("qishui 私人 FM 跳过：请求桥不可用");
                return [];
            }
            const limit = Math.max(1, Math.min(Math.floor(Number(options?.limit) || 20), 100));
            const mode = typeof options?.mode === "string" ? options.mode : "";
            const scene = typeof options?.scene === "string" ? options.scene.trim() : "";
            const params: Record<string, unknown> = { queue: "fm", limit };
            if (mode === "SCENE_RCMD" && scene) {
                params.scene = scene;
            } else if (mode === "FAMILIAR") {
                params.preference = "familiar";
            } else if (mode === "EXPLORE") {
                params.preference = "fresh";
            }
            try {
                const result = await bridge.request<{ items?: unknown[] }>("feed", params);
                if (!result.ok) {
                    return [];
                }
                const rows = Array.isArray(result.data?.items) ? result.data.items : [];
                return rows
                    .map((row) => mapCarTrack(row))
                    .filter((song): song is IRemoteSong => Boolean(song))
                    .slice(0, limit);
            } catch (error) {
                deps.logger?.warn("qishui 私人 FM 读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return [];
            }
        },

        /**
         * **平台自己的「探索」歌曲流**（`feed { queue: 'explore' }`）。
         *
         * 汽水探索没有 offset，靠进程内计数推进；一次 20 首单栏歌曲流。
         * 第一次带 `first:true` 重置流头，之后 `first:false` 向后取新的一批 ——
         * 对应 F 的「换一批 = 整页重读」。约定：永不抛异常，失败回空数组。
         *
         * ## 分类维度（`options.preference`）
         *
         * 车机协议里探索**没有 tab / offset**，唯一可用的分类维度是
         * `feed_preference.preference_mode`（包内注释给出的合法短名：`fresh` /
         * `familiar`，见 `qishui-music-api/src/feed.cjs:28`）。传了它就按该
         * 偏好新开一条独立队列（包的队列 key 是 `explore:<preference>`），
         * 不传就是默认探索流。
         *
         * ⚠️ 这是**真实请求参数**、不是本地伪造分类；上游是否按偏好区分内容
         * 需真机确认 —— 若被忽略，不同分类会返回相近的歌，本方法如实回结果。
         *
         * ## `options.first` 与共享流头
         *
         * 不传 `first` = 保留原有「进程内第一次读才 `first:true`」的语义（F 的
         * 「换一批」依赖它）；显式传了就按传入值走，**并且不改写共享的
         * {@link exploreStarted}`** —— 页面层的分类切换不该影响 F 的探索流头。
         *
         * @param limit 一次取多少首（默认 20，上限 50）
         * @param options 分类偏好（`preference`）+ 是否重置流头（`first`）
         * @returns 统一歌曲结构
         */
        async getExploreFeed(
            limit?: number,
            options?: { preference?: string | null; first?: boolean },
        ): Promise<IRemoteSong[]> {
            const bridge = carBridge();
            if (!bridge) {
                deps.logger?.warn("qishui 探索跳过：请求桥不可用");
                return [];
            }
            const safeLimit = Math.max(1, Math.min(Math.floor(Number(limit) || 20), 50));
            /** 显式给了 `first` 就走显式值，否则沿用进程内共享流头的旧语义 */
            const explicitFirst = typeof options?.first === "boolean";
            const first = explicitFirst ? options?.first === true : !exploreStarted;
            /** 只接受包内正则允许的短名（`^[a-z][a-z_]{0,31}$`），非法值直接忽略 */
            const rawPreference = typeof options?.preference === "string" ? options.preference.trim() : "";
            const preference = /^[a-z][a-z_]{0,31}$/.test(rawPreference) ? rawPreference : "";
            try {
                const result = await bridge.request<{ items?: unknown[] }>("feed", {
                    queue: "explore",
                    first,
                    limit: safeLimit,
                    ...(preference ? { preference } : {}),
                });
                if (!result.ok) {
                    return [];
                }
                if (!explicitFirst) {
                    exploreStarted = true;
                }
                const rows = Array.isArray(result.data?.items) ? result.data.items : [];
                return rows.map((row) => mapCarTrack(row)).filter((song): song is IRemoteSong => Boolean(song));
            } catch (error) {
                deps.logger?.warn("qishui 探索读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return [];
            }
        },

        /**
         * **收藏写入**（汽水「我喜欢」）。
         *
         * 端点：`like_song { id, liked }`（`id` 是汽水的 track id，纯数字）。
         * 幂等由平台侧保证（重复收藏同一首不会报错）。
         *
         * @param input 平台 + track id
         * @param liked `true` 收藏 / `false` 取消
         * @returns 结果（**永不抛异常**）
         */
        async setSongLiked(input: ISetSongLikedInput, liked: boolean): Promise<ISetSongLikedResult> {
            if (!input || input.platform !== "qishui") {
                return { ok: false, reason: "unsupported", detail: "platform_mismatch" };
            }
            const id = String(input.id ?? "").trim();
            // 纯数字且不为 0（包内 `mediaId` 也拒 `^0+$`，这里提前挡掉省一次请求）
            if (!/^[1-9]\d{0,29}$/.test(id)) {
                return { ok: false, reason: "failed", detail: "invalid_track_id" };
            }
            const bridge = carBridge();
            if (!bridge) {
                deps.logger?.warn("qishui 收藏写入不可用：请求桥未就绪", { liked });
                return { ok: false, reason: "failed", detail: "bridge_unavailable" };
            }
            try {
                const result = await bridge.request<unknown>("like_song", { id, liked });
                if (result.ok) {
                    return { ok: true, reason: "ok" };
                }
                if (result.error?.code === "auth-required") {
                    return { ok: false, reason: "not_logged_in", detail: "session_missing" };
                }
                deps.logger?.warn("qishui 收藏写入失败", {
                    liked,
                    upstreamCode: result.error?.upstreamCode ?? "",
                });
                return { ok: false, reason: "failed", detail: "upstream_failed" };
            } catch (error) {
                deps.logger?.warn("qishui 收藏写入异常", {
                    liked,
                    kind: error instanceof Error ? error.name : "object",
                });
                return { ok: false, reason: "failed", detail: "exception" };
            }
        },
    };

    return adapter;
}

/** 默认实例（直接 `import { qishuiAdapter }` 即可用） */
export const qishuiAdapter = createQishuiAdapter();

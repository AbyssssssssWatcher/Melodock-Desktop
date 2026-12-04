/**
 * @file album-view-model.ts
 * @description
 * 专辑页的**纯数据层**：把「路由参数 / 首屏兜底信息 / 平台返回的专辑」整理成
 * 页面可以直接渲染的展示模型。
 *
 * ## 为什么单独抽一个纯函数模块
 *
 * 这个页面唯一容易出错、又最难端到端验证的部分就是「适配器给的 `IRemoteAlbum`
 * 到底怎么映射成页面」：
 * - 适配器**失败不抛错**，返回 `{ platform, id, title: "", songs: [] }`，
 *   所以「没拿到」必须靠 `title` 与 `songs.length` 两个字段一起判断；
 * - `artist` 可能是 `"周杰伦 / 杨瑞代"` 这种多人串，页头要拆成多个可点击的歌手名；
 * - `publishDate` / `company` / `description` 各家平台给不给都不一样（QQ 音乐有简介，
 *   网易云没有），缺失时不能渲染出「发行日期：undefined」。
 *
 * 这些都是「输入 → 输出」的纯逻辑，不依赖 React、不碰 `window` / `history`，
 * 所以抽出来放在 `__tests__/album-view-model.test.ts` 里离线跑，比启动整个
 * Electron 去点页面可靠得多（适配器还在并行开发，页面跑不起来）。
 *
 * ## 为什么不 import `IAlbum.IAlbumItem`
 * 老类型是插件时代的产物（`date` / `musicList` / `description` 必填），
 * 与适配器契约 `IRemoteAlbum`（`publishDate` / `songs` / 全部可选）字段名都不一样。
 * 这里只认 `IRemoteAlbum`，老类型的兼容在页面里通过「路由 query + history.state 兜底」解决。
 */

import type {
    IRemoteAlbum,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";
import { RESOLVABLE_PLATFORMS } from "@/common/constant";
import { splitArtistDisplayNames } from "@/renderer/core/artist";

/**
 * 首屏兜底信息（来源：路由 query，其次 `history.state.usr.albumItem`）。
 *
 * 为什么需要它：专辑详情要发一次网络请求，几百毫秒内页面是空的。
 * 跳转来源（首页卡片、歌曲行右键、歌手页的专辑列表…）其实**已经知道**
 * 专辑名和封面，把它带在 URL 上，页面就能先把页头画出来再等数据。
 */
export interface IAlbumBrief {
    /** 专辑名 */
    title?: string;
    /** 封面 */
    artwork?: string;
    /** 专辑歌手名（可能多人 `/` 分隔） */
    artist?: string;
}

/** 页面展示模型（页头要用的字段全部在这里，页面只负责排版） */
export interface IAlbumViewModel {
    /** 平台 key（原样透传，连 `ArtistLink` 用它作为优先搜索平台） */
    platform: string;
    /** 专辑 id（原样透传，面包屑 / 调试用） */
    id: string;
    /** 专辑名（接口 > 兜底 > 占位，**永远不会是空串**） */
    title: string;
    /** 封面（接口 > 兜底；都没有就是 `undefined`，由页面用默认封面占位） */
    artwork?: string;
    /** 拆好的歌手名（空数组 = 没有任何歌手信息，页面不渲染这一项） */
    artistNames: string[];
    /** 发行日期（原样字符串，缺失时 `undefined`） */
    publishDate?: string;
    /** 唱片公司（缺失时 `undefined`） */
    company?: string;
    /** 专辑简介（缺失时 `undefined`；可能是几百字，页面做折叠） */
    description?: string;
    /** 实际拿到的曲目数（「共 N 首」用它，而不是平台声明的 `total`） */
    songCount: number;
    /** 是否有可播放曲目（决定「播放全部」按钮能不能点） */
    hasSongs: boolean;
}

/** 直链进来（没有任何兜底信息）时的标题占位 */
export const FALLBACK_ALBUM_TITLE = "专辑";

/**
 * 空串 / 纯空白 / `undefined` 统一收敛成 `undefined`。
 *
 * 各平台字段缺失的姿势不一样：有的是 `undefined`，有的是 `""`，有的是 `"   "`。
 * 页面里到处写 `?.trim() ||` 太啰嗦，收敛在入口处最省事。
 *
 * @param value 原始字段
 * @returns 去掉首尾空白后的字符串；没内容时 `undefined`
 */
function optionalText(value?: string | null): string | undefined {
    const text = value?.trim();
    return text ? text : undefined;
}

/**
 * 按顺序取第一个有内容的字符串。
 *
 * @param values 候选值（优先级从高到低）
 * @returns 第一个非空值（都已 trim）；全都为空时 `undefined`
 */
function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined {
    for (const value of values) {
        const text = optionalText(value);
        if (text) {
            return text;
        }
    }
    return undefined;
}

/**
 * 判断路由里的平台 key 是不是受支持的解析平台。
 *
 * `params.platform` 来自 URL（类型上是任意字符串：手改地址栏、历史脏数据），
 * 必须收敛成 `SheetPlatform` 才能喂给 `PlatformAdapter.getAlbumDetail`。
 *
 * 取值用 `RESOLVABLE_PLATFORMS`（与 `SheetPlatform` 同集合，有单测守着），
 * 不在这里另抄一份数组 —— 抄一份就会漏一个平台。
 *
 * @param value 路由里的平台 key
 * @returns 是否为受支持的平台
 */
export function isAlbumPlatform(value?: string | null): value is SheetPlatform {
    return (RESOLVABLE_PLATFORMS as readonly string[]).includes(value ?? "");
}

/**
 * 合并「路由 query」与「`history.state` 里的首屏信息」。
 *
 * **优先级：query > state**，逐个字段独立回落。
 *
 * 为什么 query 优先：`history.state.usr` 由 react-router 托管，
 * 刷新页面、从侧栏重新进入、前进后退之后它都可能丢；而 query 是 URL 的一部分，
 * 一直在。所以从「谁知道得更多」的角度看，query 反而更可靠 —— 它是**当前这一页**
 * 的地址，而 `history.state` 可能是上一个条目的残值。
 *
 * @param query 路由 query 解析出来的字段（`?title=&artwork=`）
 * @param fromState `history.state.usr.albumItem`（拿不到时传 `null`）
 * @returns 合并后的兜底信息（全部字段都可能缺）
 */
export function resolveAlbumBrief(
    query?: IAlbumBrief | null,
    fromState?: IAlbumBrief | null,
): IAlbumBrief {
    return {
        title: firstNonEmpty(query?.title, fromState?.title),
        artwork: firstNonEmpty(query?.artwork, fromState?.artwork),
        artist: firstNonEmpty(query?.artist, fromState?.artist),
    };
}

/**
 * 适配器是不是「什么都没拿到」。
 *
 * 契约规定失败不抛错，而是回 `{ platform, id, title: "", songs: [] }`，
 * 所以「空」要同时看两个字段：
 * - `title` 为空 —— 连专辑元信息都没解析出来；
 * - `songs` 为空 —— 有元信息但没有曲目（平台改版、未登录、接口被限流）。
 *
 * 两者**同时**成立才算彻底空。只有其中一个空时页面仍能显示一部分内容
 * （比如有标题没曲目：照样把页头画出来，列表位置给「拿不到曲目 + 重试」）。
 *
 * @param album 适配器返回的专辑（可能是 `null`）
 * @returns 是否完全没拿到
 */
export function isAlbumPayloadEmpty(album?: IRemoteAlbum | null): boolean {
    if (!album) {
        return true;
    }
    const hasTitle = Boolean(optionalText(album.title));
    const songs = Array.isArray(album.songs) ? album.songs : [];
    return !hasTitle && songs.length === 0;
}

/** 生成展示模型的入参 */
export interface IBuildAlbumViewModelParams {
    /** 路由里的平台 key（原样，可能是非法值，只在页头展示与跳转时用） */
    platform: string;
    /** 路由里的专辑 id（原样） */
    id: string;
    /** 适配器返回的专辑（还没拿到时传 `null`） */
    album?: IRemoteAlbum | null;
    /** 首屏兜底信息（见 `resolveAlbumBrief`） */
    brief?: IAlbumBrief | null;
}

/**
 * 把「平台返回的专辑 + 首屏兜底」映射成页面展示模型。
 *
 * 字段优先级一律是 **接口 > 兜底 > 占位/不回退到 `undefined`**：
 * 接口一回来就以接口为准（用户看到的信息永远是最新的），
 * 接口没回来时用兜底把页头先撑起来，两者都没有就显示「专辑」占位而不是空白。
 *
 * @param params 见 `IBuildAlbumViewModelParams`
 * @returns 展示模型
 */
export function buildAlbumViewModel(
    params: IBuildAlbumViewModelParams,
): IAlbumViewModel {
    const { platform, id, album = null, brief = null } = params;

    // 防御：适配器理论上一定给数组，但这是跨进程数据，宁可多判一次
    const songs: IRemoteSong[] = Array.isArray(album?.songs) ? album.songs : [];

    /**
     * 歌手名的取值顺序：接口 > 兜底。
     *
     * 拆成数组而不是直接拼串，是因为页头要给**每个**歌手单独一个 `ArtistLink`
     * （那个组件的 `name` 只接单个名字，传 `"A / B"` 会拿整串去搜索，搜不到）。
     * 拆法与全站一致，复用 `splitArtistDisplayNames`（保留原名，不做去重口径清洗）。
     */
    const artistNames = splitArtistDisplayNames(
        firstNonEmpty(album?.artist, brief?.artist),
    );

    return {
        platform,
        id,
        title:
            firstNonEmpty(album?.title, brief?.title) ?? FALLBACK_ALBUM_TITLE,
        artwork: firstNonEmpty(album?.artwork, brief?.artwork),
        artistNames,
        publishDate: optionalText(album?.publishDate),
        company: optionalText(album?.company),
        description: optionalText(album?.description),
        songCount: songs.length,
        hasSongs: songs.length > 0,
    };
}

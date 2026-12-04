/**
 * @file artist-view/hooks/artist-sections.ts
 * @description
 * 歌手页「平台 × 分区」两个正交维度的**数据模型 + 纯逻辑**。
 *
 * ## 为什么要有「切片（slice）」这一层
 *
 * 页面现在有两个互相垂直的维度：
 * - **平台**（顶部页签）：tx / kw / wy，搜到几个就有几个；
 * - **分区**（三个区块）：最热歌曲 / 全部歌曲 / 专辑。
 *
 * 两个维度组合起来有 3 × 3 种「该显示什么」，如果只用一个 `songs` 状态，
 * 切平台和切分区会互相污染（切到专辑再切回来，歌曲列表可能已经是别人的了）。
 *
 * 所以这里把「一个平台的全部数据」收成一个切片对象，页面**只读当前平台那一片**：
 *
 * ```ts
 * slices["kw"] = { detail, hotSongs, allSongs, nativeAlbums, ... }
 * ```
 *
 * 换平台 = 换一个切片来读（新平台的切片是空的，绝不可能读到上一个平台的歌）；
 * 换分区 = 读同一个切片里的不同字段（互不影响，切回来不用重新拉）。
 *
 * ## 为什么把 reducer 抽成纯函数
 *
 * 这里的每一步（拉首屏、翻下一页、拉专辑、专辑去重 / 降级）都对应一条实测过的
 * 平台行为，而它们「看不出对错」—— 只有在真实页面上翻几次才可能发现某一步错了。
 * 抽出来之后能在 Node 里直接断言，不用启动 Electron、也不用等适配器同事。
 */

import { RequestStateCode } from "@/common/constant";
import type {
    IRemoteAlbum,
    IRemoteArtist,
    IRemoteSong,
} from "@shared/platform-adapter/main/types";
import { normalizeForMatch } from "@/renderer/core/artist";
import {
    buildArtistFirstPage,
    mergeArtistPage,
    nextArtistState,
    resolveArtistTotal,
} from "./artist-page";

/**
 * 三个分区。
 *
 * `hot` / `all` 都是歌曲列表，差别在数据来源：
 * - `hot` = `getArtistDetail().songs`（平台给的**热门**，一次给完，不翻页）；
 * - `all` = `getArtistSongs(page)`（**尽力而为**地翻页，能读多少算多少）。
 */
export type ArtistSection = "hot" | "all" | "albums";

/** 分区顺序（页签顺序与渲染顺序共用一份，避免两处各写一份） */
export const ARTIST_SECTIONS: readonly ArtistSection[] = ["hot", "all", "albums"];

/**
 * 分区展示名。
 *
 * 页签文案与「收藏确认」里的那句「把『最热歌曲』里已加载的 30 首…」
 * 共用同一份，改文案只需要改这里。
 */
export const ARTIST_SECTION_LABELS: Record<ArtistSection, string> = {
    hot: "最热歌曲",
    all: "全部歌曲",
    albums: "专辑",
};

/**
 * 运行时校验分区 key。
 *
 * 分区是页签点出来的，理论上不会非法；但页签 key 是字符串，
 * 中间一旦被别的数据结构（比如 URL query）承接就可能变脏，这里收一次口子。
 *
 * @param value 任意字符串
 * @returns 是否是合法分区
 */
export function isArtistSection(value: string | undefined | null): value is ArtistSection {
    return value === "hot" || value === "all" || value === "albums";
}

/**
 * 一个平台的完整数据切片。
 *
 * 三个分区各有自己的状态字段，**互不覆盖**：
 * 拉专辑失败不能把歌曲列表的状态改成 `FINISHED`（那样「全部歌曲」会直接不翻页了）。
 */
export interface IArtistPlatformSlice {
    /** 平台 key（切片的主键，也用于日志） */
    platform: string;
    /** 歌手详情（首屏未回来 / 平台给空壳时为 `null`） */
    detail: IRemoteArtist | null;

    /** 最热歌曲（`getArtistDetail().songs`，已加载的那一批） */
    hotSongs: IRemoteSong[];
    /** 最热歌曲的状态：`IDLE` 未拉 / `PENDING_FIRST_PAGE` 在拉 / `FINISHED` 已落地 */
    hotState: RequestStateCode;

    /** 全部歌曲（`getArtistSongs` 累积结果） */
    allSongs: IRemoteSong[];
    /** 全部歌曲的状态：`IDLE` / `PENDING_REST_PAGE` / `PARTLY_DONE` / `FINISHED` */
    allState: RequestStateCode;
    /** 全部歌曲已经加载到第几页（0 = 第一页都还没拉） */
    allPage: number;

    /**
     * 平台原生的专辑列表（`getArtistAlbums` 的原始结果）。
     *
     * 注意是**原始**结果：去重与「从歌曲反推」都放在展示模型里做
     * （`selectArtistAlbums`），这样重渲染不会把降级结果写回状态。
     */
    nativeAlbums: IRemoteAlbum[];
    /** 专辑分区状态：`IDLE` / `PENDING_FIRST_PAGE` / `FINISHED` */
    albumState: RequestStateCode;
}

/** 空列表常量：过渡帧 / 没数据时返回同一个引用，避免下游 memo 反复失效 */
const EMPTY_SONGS: IRemoteSong[] = [];
const EMPTY_ALBUMS: IRemoteAlbum[] = [];

/**
 * 新建一个空切片。
 *
 * @param platform 平台 key
 * @returns 全部为「未开始」的空切片
 */
export function createArtistSlice(platform: string): IArtistPlatformSlice {
    return {
        platform,
        detail: null,
        hotSongs: EMPTY_SONGS,
        hotState: RequestStateCode.IDLE,
        allSongs: EMPTY_SONGS,
        allState: RequestStateCode.IDLE,
        allPage: 0,
        nativeAlbums: EMPTY_ALBUMS,
        albumState: RequestStateCode.IDLE,
    };
}

/* ── ① 最热歌曲 ──────────────────────────────────────── */

/**
 * 标记「最热歌曲开始拉取」。
 *
 * 保留旧歌（不清空）是为了 `retry` 时页面不会先闪成空态：
 * 新数据一到就整体覆盖，两条路径都不会读到「半新半旧」的列表。
 *
 * @param slice 切片
 * @returns 新切片
 */
export function beginHotLoad(slice: IArtistPlatformSlice): IArtistPlatformSlice {
    if (slice.hotState === RequestStateCode.PENDING_FIRST_PAGE) {
        return slice;
    }
    return { ...slice, hotState: RequestStateCode.PENDING_FIRST_PAGE };
}

/**
 * 首屏结果落地。
 *
 * 首屏一律**覆盖**（`buildArtistFirstPage` 只吃 `detail`，拿不到旧列表），
 * 所以换平台 / 换歌手都不可能把上一个歌手的歌留在列表里。
 *
 * 失败（`detail === null`）也走这里：落成空列表 + `FINISHED`，
 * 页面显示「没有拿到这个歌手的资料」，而不是一直转圈。
 *
 * @param slice 切片
 * @param detail 适配器返回的歌手详情（失败时为 `null`）
 * @returns 新切片
 */
export function finishHotLoad(
    slice: IArtistPlatformSlice,
    detail: IRemoteArtist | null,
): IArtistPlatformSlice {
    const firstPage = buildArtistFirstPage(detail);
    return {
        ...slice,
        detail: firstPage.detail,
        hotSongs: firstPage.songs,
        hotState: RequestStateCode.FINISHED,
    };
}

/**
 * 重试前把热门分区退回「未开始」。
 *
 * @param slice 切片
 * @returns 新切片
 */
export function resetHotSection(slice: IArtistPlatformSlice): IArtistPlatformSlice {
    return {
        ...slice,
        detail: null,
        hotSongs: EMPTY_SONGS,
        hotState: RequestStateCode.IDLE,
    };
}

/* ── ② 全部歌曲 ──────────────────────────────────────── */

/**
 * 现在能不能再要一页「全部歌曲」。
 *
 * - `IDLE`（第一页还没拉）→ 能；
 * - `PARTLY_DONE`（还有下一页且上一页有新增）→ 能；
 * - `PENDING_REST_PAGE`（在途）→ 不能（同一帧内连点也挡得住）；
 * - `FINISHED`（到底 / 失败 / 本页零新增）→ 不能。
 *
 * @param slice 切片
 * @returns 是否允许开始下一页
 */
export function canBeginAllPage(slice: IArtistPlatformSlice): boolean {
    if (slice.allState === RequestStateCode.IDLE) {
        return true;
    }
    return slice.allState === RequestStateCode.PARTLY_DONE;
}

/**
 * 下一页的页码。
 *
 * @param slice 切片
 * @returns 页码（1-based，第一次调用返回 1）
 */
export function nextArtistAllPage(slice: IArtistPlatformSlice): number {
    return slice.allPage + 1;
}

/**
 * 标记「开始拉第 N 页」。
 *
 * **页码在函数内部自增**（`allPage + 1`），调用方没有传页码的机会 ——
 * 这样「page 严格递增」是**类型层面**保证的，而不是靠调用方自觉。
 * 不允许开始时原样返回（引用不变 → 上游可以据此跳过状态写入）。
 *
 * @param slice 切片
 * @returns 新切片（或原切片，如果不允许开始）
 */
export function beginAllPage(slice: IArtistPlatformSlice): IArtistPlatformSlice {
    if (!canBeginAllPage(slice)) {
        return slice;
    }
    return {
        ...slice,
        allPage: slice.allPage + 1,
        allState: RequestStateCode.PENDING_REST_PAGE,
    };
}

/**
 * 「全部歌曲」一页结果落地。
 *
 * ⚠️ 三种情况都走这里，且都**不报错、不重试**：
 * 1. 正常一页 → 合并 + 继续；
 * 2. **空页 + `hasMore: false`** → 正常到底。这是 `tx` 的常态
 *    （它的 `begin` / `num` 参数实测无效，第 2 页必然空），
 *    所以这里绝对不能把它当错误；
 * 3. 请求抛错（`page` 为 `null`）→ 列表不变、状态收敛到 `FINISHED`
 *    （「尽力而为，能读多少算多少」：失败就停，不要无限重试）。
 *
 * @param slice 切片
 * @param page 适配器返回的一页（失败时为 `null`）
 * @returns 新切片
 */
export function finishAllPage(
    slice: IArtistPlatformSlice,
    page: { songs?: IRemoteSong[]; hasMore?: boolean } | null | undefined,
): IArtistPlatformSlice {
    const merged = mergeArtistPage(slice.allSongs, page?.songs);
    return {
        ...slice,
        allSongs: merged.songs,
        allState: nextArtistState({
            songCount: merged.songs.length,
            hasMore: Boolean(page?.hasMore),
            appendedCount: merged.appendedCount,
        }),
    };
}

/**
 * 重试前把「全部歌曲」退回未开始（页码一起归零，否则会接着上一轮的页码翻）。
 *
 * @param slice 切片
 * @returns 新切片
 */
export function resetAllSection(slice: IArtistPlatformSlice): IArtistPlatformSlice {
    return {
        ...slice,
        allSongs: EMPTY_SONGS,
        allState: RequestStateCode.IDLE,
        allPage: 0,
    };
}

/* ── ③ 专辑 ──────────────────────────────────────────── */

/**
 * 标记「专辑开始拉取」。
 *
 * @param slice 切片
 * @returns 新切片
 */
export function beginAlbumLoad(slice: IArtistPlatformSlice): IArtistPlatformSlice {
    if (slice.albumState === RequestStateCode.PENDING_FIRST_PAGE) {
        return slice;
    }
    return { ...slice, albumState: RequestStateCode.PENDING_FIRST_PAGE };
}

/**
 * 专辑结果落地。
 *
 * `albums === null`（请求失败）与空数组等价：都落成 `[]` + `FINISHED`，
 * 展示层会自动降级成「从已加载歌曲里反推」，用户不会看到一处失败的红字。
 *
 * @param slice 切片
 * @param albums 平台返回的专辑（失败时为 `null`）
 * @returns 新切片
 */
export function finishAlbumLoad(
    slice: IArtistPlatformSlice,
    albums: IRemoteAlbum[] | null,
): IArtistPlatformSlice {
    return {
        ...slice,
        nativeAlbums: Array.isArray(albums) ? albums : EMPTY_ALBUMS,
        albumState: RequestStateCode.FINISHED,
    };
}

/**
 * 重试前把专辑分区退回未开始。
 *
 * @param slice 切片
 * @returns 新切片
 */
export function resetAlbumSection(slice: IArtistPlatformSlice): IArtistPlatformSlice {
    return {
        ...slice,
        nativeAlbums: EMPTY_ALBUMS,
        albumState: RequestStateCode.IDLE,
    };
}

/**
 * 专辑去重 key：**专辑名 + 歌手名**两个维度。
 *
 * 用户明确要求按这两个维度去重。比较前必须归一化，否则三家的写法差异会让
 * 同一张专辑留下来好几份（实测差异：全角括号 `（Deluxe）` vs 半角 `(Deluxe)`、
 * 多一个空格、大小写不同）。归一化直接用 `normalizeForMatch`
 * （去空白 + 全半角括号统一 + 小写），与「按名字匹配歌手」同一套口径。
 *
 * @param album 专辑（只取 title / artist 两个字段，方便单测构造）
 * @param fallbackArtist 歌手页当前的歌手名（`artist` 缺失时兜底）
 * @returns 去重 key
 */
export function albumDedupeKey(
    album: Pick<IRemoteAlbum, "title"> & { artist?: string },
    fallbackArtist: string,
): string {
    const title = normalizeForMatch((album?.title ?? "").trim());
    const artist = (album?.artist ?? "").trim() || (fallbackArtist ?? "").trim();
    return `${title}::${normalizeForMatch(artist)}`;
}

/**
 * 按「专辑名 + 歌手名」去重，**保留先出现的那一张**。
 *
 * 没有 id 或没有名字的条目直接丢弃：前者点不进去（路由要 id），
 * 后者在 UI 上是一张无法辨认的空卡片，留着只会挤掉正常专辑。
 *
 * @param albums 输入专辑（可为空 / `null`）
 * @param fallbackArtist 歌手名兜底
 * @returns 去重后的专辑
 */
export function dedupeArtistAlbums(
    albums: readonly IRemoteAlbum[] | null | undefined,
    fallbackArtist: string,
): IRemoteAlbum[] {
    const seen = new Set<string>();
    const list: IRemoteAlbum[] = [];
    for (const album of albums ?? []) {
        if (!album || !album.id) {
            continue;
        }
        if (!(album.title ?? "").trim()) {
            continue;
        }
        const key = albumDedupeKey(album, fallbackArtist);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        list.push(album);
    }
    return list;
}

/**
 * 从已加载的歌曲里**反推**专辑（`tx` 的降级路径）。
 *
 * QQ 音乐没有可用的「歌手专辑列表」接口（见 `IRemoteAlbum` 那条契约注释），
 * 所以那边只能拿曲目里的 `album` / `albumId` 凑：按 `albumId` 去重，
 * 封面取该曲目的 `artwork`，歌手名用**歌手页当前这个人**（而不是曲目里的
 * `A/B` 合唱串，否则同一张专辑会因合唱写法不同被判成两张）。
 *
 * @param songs 已加载的歌曲（热门 + 全部歌曲）
 * @param artistName 歌手名
 * @returns 反推出的专辑（未去重，交给 `dedupeArtistAlbums`）
 */
export function buildAlbumsFromSongs(
    songs: readonly IRemoteSong[] | null | undefined,
    artistName: string,
): IRemoteAlbum[] {
    const seen = new Set<string>();
    const list: IRemoteAlbum[] = [];
    const pageArtist = (artistName ?? "").trim();
    for (const song of songs ?? []) {
        if (!song) {
            continue;
        }
        const albumId = (song.albumId ?? "").trim();
        const title = (song.album ?? "").trim();
        if (!albumId || !title) {
            continue;
        }
        // 曲目级别的去重键是 `albumId`：同一个 id 只会产出同一张专辑
        if (seen.has(albumId)) {
            continue;
        }
        seen.add(albumId);
        list.push({
            platform: song.platform,
            id: albumId,
            title,
            artwork: song.artwork,
            artist: pageArtist || (song.artist ?? "").trim() || undefined,
            songs: [],
        });
    }
    return list;
}

/**
 * 专辑分区最终展示什么。
 *
 * 两条数据源，按顺序：
 * 1. 平台原生的 `getArtistAlbums`（`kw` / `wy` 有）→ 去重后直接用；
 * 2. 上面为空（`tx` 恒为空）→ 从「热门 + 全部歌曲」已加载的曲目里反推。
 *
 * 注意第 2 步用的是**已加载**的曲目，所以「全部歌曲」翻得越多，反推出来的专辑越全。
 * 这是「尽力而为」的直接体现，不需要（也不应该）为它额外再发请求。
 *
 * @param slice 切片
 * @param artistName 歌手名（去重第二维 + 反推时的 `artist`）
 * @returns 去重后的专辑列表
 */
export function selectArtistAlbums(
    slice: IArtistPlatformSlice | null | undefined,
    artistName: string,
): IRemoteAlbum[] {
    if (!slice) {
        return EMPTY_ALBUMS;
    }
    const native = dedupeArtistAlbums(slice.nativeAlbums, artistName);
    if (native.length > 0) {
        return native;
    }
    return dedupeArtistAlbums(
        buildAlbumsFromSongs(
            [...slice.hotSongs, ...slice.allSongs],
            artistName,
        ),
        artistName,
    );
}

/**
 * 专辑卡片上的年份。
 *
 * 各平台 `publishDate` 的写法不一样（`2003-07-31` / `2003.07.31` / `2003年7月31日`），
 * 但都以前四位年份开头，所以只取那四位；取不到就整行不渲染，不显示「未知」占位。
 *
 * @param publishDate 平台给的发行日期原文
 * @returns 四位年份（拿不到时为空串）
 */
export function resolveAlbumYear(publishDate?: string | null): string {
    const matched = /^(\d{4})/.exec((publishDate ?? "").trim());
    return matched ? matched[1] : "";
}

/* ── 展示模型 ────────────────────────────────────────── */

/** 页面直接消费的视图模型（**只含当前平台**） */
export interface IArtistSectionView {
    /** 歌手详情 */
    detail: IRemoteArtist | null;
    /** 最热歌曲 */
    hot: {
        songs: IRemoteSong[];
        /** 直接喂 `MusicList`：`FINISHED` = 可展示，`PENDING_FIRST_PAGE` = 还在拉 */
        state: RequestStateCode;
    };
    /** 全部歌曲 */
    all: {
        songs: IRemoteSong[];
        state: RequestStateCode;
        /** 还能不能再翻一页（`state === PARTLY_DONE`） */
        hasMore: boolean;
    };
    /** 专辑 */
    albums: {
        list: IRemoteAlbum[];
        state: RequestStateCode;
    };
}

/**
 * 把「一个平台切片」翻译成页面用的视图模型。
 *
 * ## `hot.state` 为什么只有两种取值
 *
 * 热门分区**一次性展示，不提供翻页**（用户要求）。而 `MusicList` 的底部是
 * `BottomLoadingState`，只要状态出现 `PARTLY_DONE` 就会长出一个「加载更多」按钮，
 * 点它没有任何反应（我们没传 `onPageChange`）。所以这里把落地的状态一律压成
 * `FINISHED` —— 即使适配器说 `hasMoreSongs: true`（`kw` / `wy` 都是），
 * 那也只影响「全部歌曲」分区，不该让热门分区出现翻页入口。
 *
 * ## `all` / `albums` 的 `IDLE` 为什么算 `PENDING_FIRST_PAGE`
 *
 * `IDLE` 的语义是「还没拉」。分区是**懒加载**的（切到它才拉），所以用户此刻
 * 正在看这个分区而它还是 `IDLE`，说明请求马上要发出去 —— 显示 loading 才对。
 * 真正的「拉完了但没数据」是 `FINISHED`，走空态文案。
 *
 * @param slice 当前平台的切片（拿不到时视为「首屏加载中」）
 * @param artistName 歌手名（专辑去重的第二维）
 * @returns 视图模型
 */
export function buildArtistSectionView(
    slice: IArtistPlatformSlice | null | undefined,
    artistName: string,
): IArtistSectionView {
    const hotSettled = slice?.hotState === RequestStateCode.FINISHED;
    const allState = slice?.allState ?? RequestStateCode.IDLE;
    const albumState = slice?.albumState ?? RequestStateCode.IDLE;
    return {
        detail: slice?.detail ?? null,
        hot: {
            songs: slice?.hotSongs ?? EMPTY_SONGS,
            state: hotSettled
                ? RequestStateCode.FINISHED
                : RequestStateCode.PENDING_FIRST_PAGE,
        },
        all: {
            songs: slice?.allSongs ?? EMPTY_SONGS,
            state:
                allState === RequestStateCode.IDLE
                    ? RequestStateCode.PENDING_FIRST_PAGE
                    : allState,
            hasMore: allState === RequestStateCode.PARTLY_DONE,
        },
        albums: {
            /**
             * 专辑列表只在**拉完之后**才给：拉的过程中若先把「从歌曲反推」的结果交出去，
             * 用户会看到一屏卡片，等平台原生列表回来又整屏换掉 —— 两次都不是他要的。
             */
            list:
                albumState === RequestStateCode.FINISHED
                    ? selectArtistAlbums(slice, artistName)
                    : EMPTY_ALBUMS,
            state:
                albumState === RequestStateCode.IDLE
                    ? RequestStateCode.PENDING_FIRST_PAGE
                    : albumState,
        },
    };
}

/**
 * 某个平台的歌曲总数（顶部页签「选哪个」的判据）。
 *
 * 只有在热门分区**已经落地**之后才给出数字：没落地时返回 `undefined`，
 * 让上游知道「还不知道」，而不是把「还没加载」误当成 0 首。
 *
 * @param slice 切片
 * @returns 歌曲总数（未落地时为 `undefined`）
 */
export function resolveSliceSongCount(
    slice: IArtistPlatformSlice | null | undefined,
): number | undefined {
    if (!slice || slice.hotState !== RequestStateCode.FINISHED) {
        return undefined;
    }
    return resolveArtistTotal(slice.detail);
}

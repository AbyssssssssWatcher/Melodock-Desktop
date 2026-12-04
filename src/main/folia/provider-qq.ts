/**
 * @file main/folia/provider-qq.ts
 * @description
 * 把 {@link MeloPlatformData}（QQ 音乐账号数据）**映射成 Folia 期望的形状**（P0-3）。
 *
 * ## 形状契约（以 Folia 侧为准，不要改这里去迁就）
 *
 * | action | 宿主回包 |
 * | --- | --- |
 * | `playlists` / `albums` / `playlistTracks` / `albumTracks` | `{ items, hasMore, nextOffset }` |
 * | `daily` / `personalFm` / `recommendedPlaylists` | 数组 |
 * | `explore` | `{ sections: [{ id, title, items: [{kind,...}] }] }` |
 * | `song` | 单曲 raw 或 `null` |
 *
 * `albums` 有一处刻意的兜底：收藏专辑需要登录，而渲染层桥没有任何专辑来源 ——
 * 未登录时如果只用收藏专辑，「专辑」页会整页空白。所以收藏为空时用 QQ **公开新碟上架**
 * 填充（文案写明「新碟上架」，不冒充「我的收藏」）。
 *
 * 定义见 Folia `src/services/onlineMusic/melodock/{melodockProvider,melodockNormalize}.ts`。
 *
 * ## id 约定（P4 再和 `sheet:` 那套合并）
 *
 * | 类型 | id |
 * | --- | --- |
 * | 歌曲 | `tx::<songmid>` |
 * | 歌单 | `tx::playlist::<disstid>` |
 * | 专辑 | `tx::album::<albummid>` |
 * | 榜单 | `tx::toplist::<topId>` |
 *
 * 前缀不是装饰：`playlistTracks` 只收到一个字符串 id，必须靠前缀决定去读
 * 歌单（`/user/playlist-detail` 或 `/getSongListDetail`）还是榜单（`/recommend/toplist`）。
 *
 * ## 什么时候交回 `null`（＝让 provider-api 回落渲染层桥）
 *
 * 数据层「没东西可用」时一律 `null`，由 `provider-api.ts` 决定回落：
 * - `needLogin`（QQ 未登录）—— 回落本地歌单/日推，否则 F 资料库整页空；
 * - `error`（子进程 5xx / 超时）—— 同上；
 * - `items.length === 0` —— 空歌单墙不如本地的真实收藏；
 * - 不认识的 id 前缀 / 未知 action。
 *
 * ## 播放链路不动
 *
 * `audioSource` / `streamUrl` / `lyrics` 直接回 `null`（走回落分支，行为与改造前一致）。
 * QQ 歌曲的取址是 P4 的事，这里刻意不接。
 */

import type { IFoliaProviderSource } from "./provider-api";
import { qqGet } from "../qq-api/client";
import {
    getMeloPlatformData,
    normalizeAlbum,
    type MeloAlbum,
    type MeloPage,
    type MeloPlaylist,
    type MeloSong,
    type MeloToplist,
    type MeloToplistGroup,
} from "../qq-api/data";

/** 歌曲 id 前缀 */
export const TX_SONG_PREFIX = "tx::";
/** 歌单 id 前缀 */
export const TX_PLAYLIST_PREFIX = "tx::playlist::";
/** 专辑 id 前缀 */
export const TX_ALBUM_PREFIX = "tx::album::";
/** 榜单 id 前缀 */
export const TX_TOPLIST_PREFIX = "tx::toplist::";

/** Folia provider id（`melodockProvider.id`） */
const FOLIA_PROVIDER_ID = "melodock";

/**
 * 数据层接口（结构化，方便单测注入 mock）。
 *
 * 与 `MeloPlatformData` 的方法签名一致。
 */
export interface IQqPlatformData {
    getUserPlaylists(page?: number, limit?: number): Promise<MeloPage<MeloPlaylist>>;
    getPlaylistTracks(tid: string | number, page?: number, limit?: number): Promise<MeloPage<MeloSong>>;
    getUserAlbums(page?: number, limit?: number): Promise<MeloPage<MeloAlbum>>;
    getAlbumTracks(albumMid: string, page?: number, limit?: number): Promise<MeloPage<MeloSong>>;
    getDaily(): Promise<MeloPage<MeloSong>>;
    getPersonalFm(page?: number, limit?: number): Promise<MeloPage<MeloSong>>;
    getGuessYouLike(): Promise<MeloPage<MeloSong>>;
    getRecommendPlaylists(page?: number, limit?: number): Promise<MeloPage<MeloPlaylist>>;
    getToplists(): Promise<MeloPage<MeloToplistGroup>>;
    getToplistDetail(id: string | number, page?: number, limit?: number): Promise<MeloPage<MeloSong> & { toplist?: MeloToplist }>;
    getSimilarSongs(songmid: string): Promise<MeloPage<MeloSong>>;
    getRecentPlay(): Promise<MeloPage<MeloSong>>;
    getLikedSongs(page?: number, limit?: number): Promise<MeloPage<MeloSong>>;
    /**
     * 按 songmid 批量补歌曲详情（`song/batch`）。
     *
     * 池未命中时用它兜底；实现方必须**不抛错**（查不到就少给几首）。
     */
    getSongsByMids?(mids: readonly string[]): Promise<MeloSong[]>;
}

// ---------------------------------------------------------------------------
// 歌曲缓存：`song` action 只拿到一个 id，要靠之前的列表把名字/专辑补回来
// ---------------------------------------------------------------------------

/**
 * ⚠️ 挂 `globalThis`（与渲染层 `provider-source.ts` 同一套理由）：主进程 bundle 也可能
 * 因 HMR / 多入口各自持有一份模块实例，池分裂会让 `song` 永远查不到。
 */
const SONG_POOL_KEY = "__meloFoliaTxSongPool";

const sharedPool = (globalThis as Record<string, unknown>)[SONG_POOL_KEY];

/** Folia 的 `IMelodockSongRaw` */
interface IFoliaSongRaw {
    id: string;
    name: string;
    artists?: string[];
    album?: string;
    albumId?: string;
    coverUrl?: string;
    durationMs?: number;
}

/** Folia 的 `IMelodockCollectionRaw` */
interface IFoliaCollectionRaw {
    id: string;
    name: string;
    coverUrl?: string;
    description?: string;
    trackCount?: number;
    type?: string;
}

const songPool: Map<string, IFoliaSongRaw> =
    sharedPool instanceof Map ? (sharedPool as Map<string, IFoliaSongRaw>) : new Map<string, IFoliaSongRaw>();

(globalThis as Record<string, unknown>)[SONG_POOL_KEY] = songPool;

/**
 * 歌曲 → Folia raw，并顺手入池。
 *
 * @param song QQ 数据层的歌曲
 * @returns Folia raw
 */
function toSongRaw(song: MeloSong): IFoliaSongRaw {
    const id = `${TX_SONG_PREFIX}${song.id}`;
    const raw: IFoliaSongRaw = {
        id,
        name: song.name || "未知歌曲",
        artists: song.singer ? song.singer.split(" / ") : [],
        ...(song.album ? { album: song.album, albumId: `${id}-album` } : {}),
        ...(song.cover ? { coverUrl: song.cover } : {}),
        ...(song.duration !== undefined ? { durationMs: Math.max(0, Math.round(song.duration * 1000)) } : {}),
    };
    songPool.set(id, raw);
    return raw;
}

/**
 * QQ「我喜欢」在 `/user/playlist` 里的名字。
 *
 * 真机实测（2026-11-19）：该条目**只有 `dirName`**（`我喜欢`）、没有
 * `dissname` / `songcnt`，所以归一后 `name === "我喜欢"`、`songCount` 为空。
 * 这里按名字认它，两种历史形态都兜住（有的版本叫「我喜欢的音乐」）。
 */
const QQ_LIKED_PLAYLIST_NAMES: ReadonlySet<string> = new Set(["我喜欢", "我喜欢的音乐"]);

/** 「我喜欢」改名后的名字 —— 与渲染层各平台「我喜欢」卡同一套前缀规则 */
const QQ_LIKED_PLAYLIST_NAME = "QQ 音乐 · 我喜欢";

/**
 * 歌单 → Folia 集合 raw。
 *
 * ## 为什么「我喜欢」要改名
 *
 * 歌单页是「账号 + 本地」合并语义，同名冲突时**保留本地**（见
 * `provider-api.ts` 的 `resolveMergedCollection`）：MD 自己也有一张跨平台的「我喜欢」，
 * QQ 这张同样叫「我喜欢」，于是每次都被本地那张吃掉 —— 用户永远看不到 QQ 账号里的
 * 收藏。渲染层给网易云 / 酷狗也是同一套「<平台> · 我喜欢」的命名
 * （`provider-search.ts` 的 `toAccountLikedPlaylistRaw`），三张卡因此能并存且一眼分清。
 *
 * @param playlist QQ 歌单
 * @returns Folia raw
 */
function toPlaylistRaw(playlist: MeloPlaylist): IFoliaCollectionRaw {
    const liked = QQ_LIKED_PLAYLIST_NAMES.has(String(playlist.name ?? "").trim());
    return {
        id: `${TX_PLAYLIST_PREFIX}${playlist.id}`,
        name: liked ? QQ_LIKED_PLAYLIST_NAME : playlist.name || "未命名歌单",
        type: "playlist",
        description: liked
            ? "QQ 音乐 · 账号「我喜欢」"
            : playlist.creator
                ? `QQ 音乐 · ${playlist.creator}`
                : "QQ 音乐 · 收藏",
        ...(playlist.cover ? { coverUrl: playlist.cover } : {}),
        ...(playlist.songCount !== undefined ? { trackCount: playlist.songCount } : {}),
    };
}

/**
 * 专辑 → Folia 集合 raw。
 *
 * @param album QQ 专辑
 * @returns Folia raw
 */
function toAlbumRaw(album: MeloAlbum): IFoliaCollectionRaw {
    return {
        id: `${TX_ALBUM_PREFIX}${album.albumMid}`,
        name: album.name || "未命名专辑",
        type: "album",
        description: album.singer ? `QQ 音乐 · ${album.singer}` : "QQ 音乐 · 收藏专辑",
        ...(album.cover ? { coverUrl: album.cover } : {}),
        ...(album.trackCount !== undefined ? { trackCount: album.trackCount } : {}),
    };
}

/**
 * 榜单 → Folia 集合 raw（探索页卡片）。
 *
 * @param toplist QQ 榜单
 * @returns Folia raw
 */
function toToplistRaw(toplist: MeloToplist): IFoliaCollectionRaw {
    return {
        id: `${TX_TOPLIST_PREFIX}${toplist.id}`,
        name: toplist.title || "榜单",
        type: "playlist",
        description: ["QQ 音乐 · 榜单", toplist.updateTime].filter(Boolean).join(" · "),
        ...(toplist.cover ? { coverUrl: toplist.cover } : {}),
        ...(toplist.total !== undefined ? { trackCount: toplist.total } : {}),
    };
}

/**
 * 探索页的 `kind: 'collection'` 条目（Folia 侧要完整 `ProviderCollection`）。
 *
 * @param collection Folia 集合 raw
 * @returns `ProviderExploreItem`
 */
function toExploreCollection(collection: IFoliaCollectionRaw): Record<string, unknown> {
    return {
        kind: "collection",
        collection: {
            providerId: FOLIA_PROVIDER_ID,
            id: collection.id,
            name: collection.name,
            type: collection.type ?? "playlist",
            ...(collection.coverUrl ? { coverUrl: collection.coverUrl } : {}),
            ...(collection.description ? { description: collection.description } : {}),
            ...(collection.trackCount !== undefined ? { trackCount: collection.trackCount } : {}),
        },
    };
}

/** 读整数参数 */
function readInt(params: Record<string, unknown>, key: string, fallback: number): number {
    const raw = Number(params[key]);
    return Number.isFinite(raw) ? Math.trunc(raw) : fallback;
}

/** `offset` → 1 基 `page`（Folia 只用 offset/limit） */
function pageOf(offset: number, limit: number): number {
    const size = limit > 0 ? limit : 1;
    return Math.floor(Math.max(0, offset) / size) + 1;
}

/**
 * 把 QQ 数据层的一页转成 Folia 分页形状。
 *
 * 分页口径要换算：Folia 传 `offset/limit`，数据层吃 `page/limit`。
 *
 * @param page 数据层结果
 * @param offset Folia 的 offset
 * @param limit Folia 的 limit
 * @param map 条目映射
 * @returns Folia 分页；没有可用数据时 null
 */
function toFoliaPage(
    page: MeloPage<MeloSong>,
    offset: number,
    map: (song: MeloSong) => unknown,
): { items: unknown[]; hasMore: boolean; nextOffset: number } | null {
    if (page.needLogin || page.error || page.items.length === 0) {
        return null;
    }
    const items = page.items.map(map);
    const nextOffset = offset + page.items.length;
    return {
        items,
        hasMore: page.hasMore || nextOffset < page.nextOffset,
        nextOffset,
    };
}

/**
 * 集合页（歌单 / 专辑）专用的同构转换。
 *
 * @param page 数据层结果
 * @param offset Folia offset
 * @param map 条目映射
 * @returns Folia 分页；空 / 未登录 / 出错时 null（让上层回落本地数据）
 */
function toFoliaCollectionPage<T>(
    page: MeloPage<T>,
    offset: number,
    map: (item: T) => unknown,
): { items: unknown[]; hasMore: boolean; nextOffset: number } | null {
    if (page.needLogin || page.error || page.items.length === 0) {
        return null;
    }
    const items = page.items.map(map);
    const nextOffset = offset + page.items.length;
    return {
        items,
        hasMore: page.hasMore || nextOffset < page.nextOffset,
        nextOffset,
    };
}

/**
 * 歌曲列表（daily / personalFm）：空 → null，让上层回落。
 *
 * @param page 数据层结果
 * @returns raw 数组或 null
 */
function toSongList(page: MeloPage<MeloSong>): IFoliaSongRaw[] | null {
    if (page.needLogin || page.error || page.items.length === 0) {
        return null;
    }
    return page.items.map(toSongRaw);
}

/**
 * 私人 FM 的翻页上限：到顶后回到第 1 页。
 *
 * 上游一次给 10 首、页数有限；翻空时 `toSongList` 返回 null 让上层回落，
 * 所以这个上限只是防止页码无限增长。
 */
const PERSONAL_FM_MAX_PAGE = 20;

/**
 * 从 `tx::` 前缀里取出 QQ 的真实 id。
 *
 * @param raw Folia 传来的 id
 * @param prefix 前缀
 * @returns 去掉前缀的 id；前缀不匹配时原样返回
 */
function stripPrefix(raw: string, prefix: string): string {
    return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

/**
 * 未登录/收藏为空时的「专辑」页兜底：QQ 公开的**新碟上架**。
 *
 * 为什么不直接让专辑页空着：渲染层桥（`provider-source.ts`）没有专辑来源，
 * 未登录时 QQ 收藏专辑必然 `needLogin` → 两段都空 → F 的「专辑」页一片空白。
 * 新碟上架匿名可读（实测 200，4000+ 张），用它保证页面有内容；文案标成
 * 「新碟上架」而不是「我的收藏」，不误导用户。
 *
 * @param offset Folia offset
 * @param limit 页大小
 * @returns 集合页；拿不到时 null（让上层继续回落）
 */
async function loadPublicAlbums(
    offset: number,
    limit: number,
): Promise<{ items: unknown[]; hasMore: boolean; nextOffset: number } | null> {
    try {
        const body = await qqGet<Record<string, unknown>>("/recommend/new-albums", {
            area: 1,
            offset,
            limit,
        });
        const albums = (Array.isArray(body.albums) ? body.albums : [])
            .map(normalizeAlbum)
            .filter((album): album is MeloAlbum => album !== null);
        if (!albums.length) {
            return null;
        }
        return {
            items: albums.map((album) => ({
                ...toAlbumRaw(album),
                description: "QQ 音乐 · 新碟上架",
            })),
            /**
             * **必须 `hasMore: false`**。
             *
             * 新碟上架有 4000+ 张，而 Folia 的「专辑」页是无限滚动：只要 `hasMore` 为 true，
             * 它会以 `limit=50` 连翻（实测 offset 一路涨到 4120，页面一直停在「加载中」）。
             * 这份兜底只用来「让页面不空」，给一页就够。
             */
            hasMore: false,
            nextOffset: offset + albums.length,
        };
    } catch {
        return null;
    }
}

/**
 * 创建 QQ 版 provider 数据源。
 *
 * @param data 数据层（测试可注入 mock，默认取单例）
 * @param options 可注入的兜底（单测用；默认走 QQ 公开新碟）
 * @returns Folia provider 数据源；`null` 表示「这次没有可用的 QQ 数据，请回落」
 */
export function createQqProviderSource(
    data: IQqPlatformData = getMeloPlatformData(),
    options: { loadPublicAlbums?: (offset: number, limit: number) => Promise<{ items: unknown[]; hasMore: boolean; nextOffset: number } | null> } = {},
): IFoliaProviderSource {
    const publicAlbums = options.loadPublicAlbums ?? loadPublicAlbums;
    /**
     * 私人 FM 的翻页游标。
     *
     * Folia 把 `personalFm` 当「换一批」用、**不传 offset/limit**，所以翻页只能由宿主记：
     * 每次请求取下一页（上游一次 10 首），到 {@link PERSONAL_FM_MAX_PAGE} 后回第 1 页。
     * 改造前永远取 page 1 —— 用户点「换一批」看到的是同一批歌。
     */
    let personalFmPage = 0;
    return {
        async request(action: string, params: Record<string, unknown>): Promise<unknown> {
            const offset = Math.max(0, readInt(params, "offset", 0));
            const limit = Math.max(1, readInt(params, "limit", 200));
            /**
             * B1：F 首页选了某个平台时，这份 QQ（tx）数据源只在「没选平台」或「选的就是 tx」
             * 时回答。空 `platform` 是改造前的唯一形态 —— 这一行直接放行，A1 的取数链路
             * 逐字符不变；选了 wy / kg / kw 时返回 null，主进程回落到渲染层按平台取数，
             * 不会把 QQ 的歌单 / 专辑 / 日推混进别的平台筛选结果里。
             *
             * 补单曲详情（`song` action）不带 `platform`，不受影响。
             */
            const wantedPlatform = String(params.platform ?? "").trim();
            if (wantedPlatform && wantedPlatform !== "tx") {
                return null;
            }

            switch (action) {
                case "playlists": {
                    const page = await data.getUserPlaylists(pageOf(offset, limit), limit);
                    return toFoliaCollectionPage(page, offset, toPlaylistRaw);
                }

                case "albums": {
                    const page = await data.getUserAlbums(pageOf(offset, limit), limit);
                    const favorites = toFoliaCollectionPage(page, offset, toAlbumRaw);
                    // 未登录 / 没有收藏：用公开新碟兜底，避免「专辑」页空白
                    return favorites ?? publicAlbums(offset, limit);
                }

                case "playlistTracks": {
                    const id = String(params.id ?? "");
                    if (!id) {
                        return null;
                    }
                    const pageNo = pageOf(offset, limit);
                    if (id.startsWith(TX_TOPLIST_PREFIX)) {
                        // 「探索 → 榜单」点开后仍然走 playlistTracks：这里按前缀分流到榜单详情
                        const page = await data.getToplistDetail(stripPrefix(id, TX_TOPLIST_PREFIX), pageNo, limit);
                        return toFoliaPage(page, offset, toSongRaw);
                    }
                    if (id.startsWith(TX_ALBUM_PREFIX)) {
                        const page = await data.getAlbumTracks(stripPrefix(id, TX_ALBUM_PREFIX), pageNo, limit);
                        return toFoliaPage(page, offset, toSongRaw);
                    }
                    const page = await data.getPlaylistTracks(stripPrefix(id, TX_PLAYLIST_PREFIX), pageNo, limit);
                    return toFoliaPage(page, offset, toSongRaw);
                }

                case "albumTracks": {
                    const id = String(params.id ?? "");
                    if (!id) {
                        return null;
                    }
                    const page = await data.getAlbumTracks(stripPrefix(id, TX_ALBUM_PREFIX), pageOf(offset, limit), limit);
                    return toFoliaPage(page, offset, toSongRaw);
                }

                case "daily": {
                    return toSongList(await data.getDaily());
                }

                case "personalFm": {
                    // Folia 不传分页：宿主自己翻页，别永远给第 1 页（「换一批」要有变化）
                    personalFmPage = personalFmPage >= PERSONAL_FM_MAX_PAGE ? 1 : personalFmPage + 1;
                    return toSongList(await data.getPersonalFm(personalFmPage, Math.min(limit, 10)));
                }

                case "recommendedPlaylists": {
                    const page = await data.getRecommendPlaylists(1, Math.min(limit, 60));
                    if (page.needLogin || page.error || page.items.length === 0) {
                        return null;
                    }
                    return page.items.map(toPlaylistRaw);
                }

                case "explore": {
                    const sections = await buildExploreSections(data);
                    return sections.length ? { sections } : null;
                }

                case "song": {
                    const id = String(params.id ?? "");
                    if (!id.startsWith(TX_SONG_PREFIX)) {
                        return null;
                    }
                    // 池里有就直接给（列表时已经存过）
                    const pooled = songPool.get(id);
                    if (pooled) {
                        return pooled;
                    }
                    /**
                     * 池未命中：应用重启后直接点队列/历史里的歌就会走到这里。
                     *
                     * 允许**一次** `song/batch` 补元数据（任务明确许可）；查不到仍然给
                     * `null`，让上面的回落分支接手 —— 不能在这里编一个空标题条目，
                     * 那会让取址链路拿到半截对象崩在音源脚本里。
                     */
                    const mid = stripPrefix(id, TX_SONG_PREFIX);
                    if (!mid || typeof data.getSongsByMids !== "function") {
                        return null;
                    }
                    try {
                        const songs = await data.getSongsByMids([mid]);
                        const hit = songs.find((song) => song.id === mid);
                        return hit ? toSongRaw(hit) : null;
                    } catch {
                        return null;
                    }
                }

                // 播放 / 歌词链路刻意不动：返回 null → provider-api 走回落（与改造前一致）
                case "audioSource":
                case "streamUrl":
                case "lyrics":
                    return null;

                default:
                    return null;
            }
        },
    };
}

/**
 * 探索页：榜单（按分组摊平）+ 推荐歌单两栏。
 *
 * 榜单点开后 Folia 会拿 `kind:'collection'` 的 id 去调 `playlistTracks`，
 * 由上面的 `tx::toplist::` 分支接住。
 *
 * @param data 数据层
 * @returns sections（失败 / 空 → 空数组，调用方会回落）
 */
async function buildExploreSections(data: IQqPlatformData): Promise<unknown[]> {
    /**
     * 两栏各自独立失败：榜单挂了也要有推荐歌单（反之亦然）。
     *
     * 不用 `Promise.all([...])` 元组推断：两支的泛型不同时，TS 会把解构出来的
     * 元素推成联合类型，`items` 的字段名就对不上了（踩过一次，改成显式两段）。
     */
    let toplists: MeloPage<MeloToplistGroup> | null = null;
    let recommended: MeloPage<MeloPlaylist> | null = null;
    try {
        toplists = await data.getToplists();
    } catch {
        toplists = null;
    }
    try {
        recommended = await data.getRecommendPlaylists(1, 12);
    } catch {
        recommended = null;
    }

    const sections: unknown[] = [];

    const toplistItems = (toplists?.items ?? [])
        .flatMap((group) => group.toplists)
        .slice(0, 12)
        .map((toplist) => toExploreCollection(toToplistRaw(toplist)));
    if (toplistItems.length) {
        sections.push({ id: "toplists", title: "排行榜", items: toplistItems });
    }

    const playlistItems = (recommended?.items ?? [])
        .map((playlist) => toExploreCollection(toPlaylistRaw(playlist)));
    if (playlistItems.length) {
        sections.push({ id: "recommend", title: "推荐歌单", items: playlistItems });
    }

    return sections;
}
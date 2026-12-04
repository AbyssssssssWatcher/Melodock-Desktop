/**
 * @file renderer/core/folia/provider-search.ts
 * @description
 * 搜索 / 歌手 / 专辑 / 歌单结果 → Folia provider 的 **id 约定与 raw 形状**。
 *
 * ## 为什么单独一个纯模块
 *
 * `provider-source.ts` 要同时拿 IndexedDB、推荐引擎和平台适配器，单测进程里跑不起来；
 * 但「id 怎么拼、平台摘要怎么映射」是纯计算，正是最容易写错、也最值得单测的部分。
 * 这里不 import 任何会碰 `window` 的模块（只用 `import type`），可以直接离线跑。
 *
 * ## id 约定（Folia 只当不透明字符串用）
 *
 * | 类型 | 宿主 id | 谁能打开 |
 * | --- | --- | --- |
 * | 歌曲 | `<platform>::<songId>` | 播放队列 / 取址（raw id 分支） |
 * | 专辑 | `album:<platform>:<albumId>` | `/melo/provider/albumTracks` |
 * | 歌单 | `playlist:<platform>:<sheetId>` | `/melo/provider/playlistTracks` |
 * | 榜单 | `toplist:<platform>:<toplistId>` | 同上（`playlistTracks` 里按前缀分流到 `getToplistDetail`） |
 * | 歌手 | `artist:<platform>:id:<artistId>` | `/melo/provider/artist` |
 * | 歌手（只有名字） | `artist:<platform>:name:<编码后的名字>` | 同上，先按名字反查 |
 *
 * 歌手 id 有两种形态是**必须**的：平台搜索结果里的歌曲只带歌手名，没有歌手 id
 * （`IRemoteSong` 没有 `ar[].id` 这种字段），但 Folia 的「点歌手名进歌手页」需要一个 id。
 * 名字形态由宿主在打开歌手页时用 `searchArtists` 反查成真 id —— 这是 MeloDock 自己
 * 已有的能力（`renderer/core/artist` 的 `resolveArtist` 就是干这个的），不是编造数据。
 */

import type {
    IRemoteAlbum,
    IRemoteAlbumBrief,
    IRemoteArtistBrief,
    IRemoteSheetBrief,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/** 搜索结果类别（与 Folia 的搜索分页一致） */
export type IFoliaSearchKind = "song" | "album" | "playlist" | "artist";

/** 歌曲里的歌手引用（Folia `Artist` 的最小形状） */
export interface IFoliaSearchArtistRef {
    id: string;
    name: string;
}

/** 传给 Folia 的歌曲 raw（与主进程 `provider-qq.ts` 的 `IFoliaSongRaw` 同构） */
export interface IFoliaSearchSongRaw {
    id: string;
    name: string;
    artists?: IFoliaSearchArtistRef[];
    album?: string;
    albumId?: string;
    coverUrl?: string;
    durationMs?: number;
}

/** 传给 Folia 的集合 raw（歌单 / 专辑 / 歌手） */
export interface IFoliaSearchCollectionRaw {
    id: string;
    name: string;
    type: "playlist" | "album" | "artist" | "radio";
    coverUrl?: string;
    description?: string;
    trackCount?: number;
    albumCount?: number;
    /**
     * `type: "radio"` 时随卡片带回的 FM 启动选择（汽水场景）。
     *
     * 原样透传给 F：F 侧 `homeCards` 见 `personalFm` 就把这张卡当电台渲染，
     * 点击时直接把这份选择当作 `getPersonalFm` 的参数透传回来。
     */
    personalFm?: { mode: string; scene: string | null };
}

/** 歌手的 id 解析结果 */
export interface IFoliaArtistRef {
    /** 平台；`auto` 表示按名字跨平台反查（MeloDock 的 `resolveArtist`） */
    platform: SheetPlatform | "auto";
    /** `id`：平台真实 id；`name`：只有名字，需要反查 */
    mode: "id" | "name";
    value: string;
}

/** 宿主支持搜索的平台（汽水只给列表、不能播放取址，不列进搜索源） */
export const FOLIA_SEARCH_PLATFORMS: readonly SheetPlatform[] = ["tx", "wy", "kw", "kg"];

/**
 * 每个平台单页取多少条（合并后再按 Folia 的 offset/limit 切片）。
 *
 * 取 30 是因为 Folia 搜索页一页就是 30 条、平台适配器一页也基本是 30 条：
 * 第一屏每个平台只发 1 个请求（4 家 = 4 个），翻页时才按 `offset+limit` 追加。
 */
export const SEARCH_PER_PLATFORM_LIMIT = 30;

/** 一次搜索最多回多少条（防止 offset 无限翻把平台打爆） */
export const SEARCH_WINDOW_MAX = 200;

/** 能播放的平台集合（决定搜索结果 / 账号歌曲能不能点开） */
const PLAYABLE_PLATFORMS: ReadonlySet<string> = new Set(["tx", "wy", "kw", "kg", "qishui", "bodian"]);

/** 判断字符串是不是受支持的平台 */
export function isSearchPlatform(value: string): value is SheetPlatform {
    return (FOLIA_SEARCH_PLATFORMS as readonly string[]).includes(value);
}

/** 这个平台的结果能不能在 MeloDock 里播（不能播的平台不该出现在歌曲结果里） */
export function isPlayablePlatform(platform: string): boolean {
    return PLAYABLE_PLATFORMS.has(platform);
}

/** 歌曲 id：`<platform>::<songId>` */
export function songRefId(platform: string, songId: string): string {
    return `${platform}::${songId}`;
}

/** 专辑 id：`album:<platform>:<albumId>` */
export function albumRefId(platform: string, albumId: string): string {
    return `album:${platform}:${albumId}`;
}

/** 歌单 id：`playlist:<platform>:<sheetId>` */
export function playlistRefId(platform: string, sheetId: string): string {
    return `playlist:${platform}:${sheetId}`;
}

/**
 * 榜单 id：`toplist:<platform>:<toplistId>`。
 *
 * **不能**复用 `playlist:`：除网易云外，榜单 id 与歌单 id 是两套编号，
 * 拼成歌单链接再 `parseSheet` 必然打不开。点开榜单必须走
 * `PlatformAdapter.getToplistDetail(platform, id)`（见 `provider-source.ts` 的
 * `resolveToplistTracks`）。
 */
export function toplistRefId(platform: string, toplistId: string): string {
    return `toplist:${platform}:${toplistId}`;
}

/** 歌手 id：真实 id 形态 */
export function artistIdRef(platform: string, artistId: string): string {
    return `artist:${platform}:id:${artistId}`;
}

/** 歌手 id：只有名字的形态 */
export function artistNameRef(platform: string, name: string): string {
    return `artist:${platform}:name:${encodeURIComponent(name)}`;
}

/**
 * 拆专辑 / 歌单 id。
 *
 * ## 为什么门槛是「可播平台」而不是「搜索平台」
 *
 * `album:` / `playlist:` id 不只来自搜索：账号面（`liked` / `playlists` /
 * `featured` / `albums`）也会发同一套 id，其中包含汽水 / 波点 —— 它们**不进搜索**
 * （{@link FOLIA_SEARCH_PLATFORMS} 仍是四家），但账号歌单 / 收藏专辑必须能点开。
 * 可播平台（{@link isPlayablePlatform}）才是「这个 id 能不能交给适配器解析」的口径；
 * 搜索能搜谁由 {@link isSearchPlatform} 单独管。
 *
 * @param raw Folia 传来的 id
 * @param prefix `album` / `playlist`
 * @returns 平台与平台侧 id；形态不对时 null
 */
export function parseCollectionRef(raw: string, prefix: "album" | "playlist"): { platform: SheetPlatform; value: string } | null {
    const head = `${prefix}:`;
    if (!raw.startsWith(head)) {
        return null;
    }
    const rest = raw.slice(head.length);
    const separator = rest.indexOf(":");
    if (separator <= 0) {
        return null;
    }
    const platform = rest.slice(0, separator);
    const value = rest.slice(separator + 1);
    if (!isPlayablePlatform(platform) || !value) {
        return null;
    }
    return { platform: platform as SheetPlatform, value };
}

/**
 * 拆榜单 id（`toplist:<platform>:<toplistId>`）。
 *
 * @param raw Folia 传来的 id
 * @returns 平台与平台侧榜单 id；形态不对时 null
 */
export function parseToplistRef(raw: string): { platform: SheetPlatform; value: string } | null {
    const head = "toplist:";
    if (!raw.startsWith(head)) {
        return null;
    }
    const rest = raw.slice(head.length);
    const separator = rest.indexOf(":");
    if (separator <= 0) {
        return null;
    }
    const platform = rest.slice(0, separator);
    const value = rest.slice(separator + 1);
    if (!isSearchPlatform(platform) || !value) {
        return null;
    }
    return { platform, value };
}

/**
 * 拆歌手 id。
 *
 * 支持两种形态：
 * - `artist:<platform>:id:<artistId>`
 * - `artist:<platform>:name:<encodeURIComponent(name)>`（`platform` 可以是 `auto`）
 *
 * @param raw Folia 传来的 id
 * @returns 解析结果；形态不对时为 null
 */
export function parseArtistRef(raw: string): IFoliaArtistRef | null {
    if (!raw.startsWith("artist:")) {
        return null;
    }
    const rest = raw.slice("artist:".length);
    const first = rest.indexOf(":");
    if (first <= 0) {
        return null;
    }
    const platform = rest.slice(0, first);
    const tail = rest.slice(first + 1);
    const second = tail.indexOf(":");
    if (second <= 0) {
        return null;
    }
    const mode = tail.slice(0, second);
    const encoded = tail.slice(second + 1);
    if (mode !== "id" && mode !== "name") {
        return null;
    }
    // `auto` 只能按名字反查：没有平台就无法解释一个纯 id
    if (platform === "auto" && mode === "id") {
        return null;
    }
    const platformOk = platform === "auto" ? false : isSearchPlatform(platform);
    if (!platformOk && platform !== "auto") {
        return null;
    }
    let value: string;
    try {
        value = mode === "name" ? decodeURIComponent(encoded) : encoded;
    } catch {
        return null;
    }
    if (!value) {
        return null;
    }
    return {
        platform: platform === "auto" ? "auto" : (platform as SheetPlatform),
        mode,
        value,
    };
}

/**
 * 平台歌曲 → Folia raw，并补齐可点击的歌手 / 专辑引用。
 *
 * 专辑 id 只有在平台给了 `albumId` 时才带引用：没有 id 时宁可不显示专辑链接，
 * 也不要拼一个「看着能点、点了打不开」的假 id。
 *
 * @param song 平台适配器返回的歌曲
 * @returns Folia 歌曲 raw
 */
export function toSearchSongRaw(song: IRemoteSong): IFoliaSearchSongRaw {
    const platform = String(song.platform ?? "");
    const names = splitSongArtists(song);
    const artists: IFoliaSearchArtistRef[] = names.map((name) => ({
        id: artistNameRef(platform, name),
        name,
    }));
    const albumId = typeof song.albumId === "string" && song.albumId.trim()
        ? albumRefId(platform, song.albumId.trim())
        : undefined;
    return {
        id: songRefId(platform, String(song.id ?? "")),
        name: String(song.title ?? "").trim() || "未知歌曲",
        ...(artists.length ? { artists } : {}),
        ...(song.album ? { album: String(song.album) } : {}),
        ...(albumId ? { albumId } : {}),
        ...(song.artwork ? { coverUrl: String(song.artwork) } : {}),
        durationMs: Math.max(0, Math.round((Number(song.duration) || 0) * 1000)),
    };
}

/** 取歌手的展示名（`artists[]` 优先，回落到 `/` 分隔的 `artist`） */
function splitSongArtists(song: IRemoteSong): string[] {
    const list = Array.isArray(song.artists) && song.artists.length
        ? song.artists
        : String(song.artist ?? "").split("/");
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of list) {
        const name = String(item ?? "").trim();
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        names.push(name);
    }
    return names;
}

/** 专辑搜索摘要 → Folia 集合 raw */
export function toSearchAlbumRaw(album: IRemoteAlbumBrief): IFoliaSearchCollectionRaw {
    const platform = String(album.platform ?? "");
    return {
        id: albumRefId(platform, String(album.id ?? "")),
        name: String(album.title ?? "").trim() || "未命名专辑",
        type: "album",
        ...(album.artwork ? { coverUrl: String(album.artwork) } : {}),
        ...(album.artist ? { description: String(album.artist) } : {}),
        ...(Number.isFinite(Number(album.songCount)) ? { trackCount: Number(album.songCount) } : {}),
    };
}

/** 歌手专辑 → Folia 集合 raw */
export function toArtistAlbumRaw(album: IRemoteAlbum): IFoliaSearchCollectionRaw {
    const platform = String(album.platform ?? "");
    return {
        id: albumRefId(platform, String(album.id ?? "")),
        name: String(album.title ?? "").trim() || "未命名专辑",
        type: "album",
        ...(album.artwork ? { coverUrl: String(album.artwork) } : {}),
        ...(describeArtistAlbum(album) ? { description: describeArtistAlbum(album) } : {}),
        ...(album.songs.length ? { trackCount: album.songs.length } : {}),
    };
}

/** 歌手专辑的副标题：歌手 · 发行日期（有哪个用哪个） */
function describeArtistAlbum(album: IRemoteAlbum): string {
    return [String(album.artist ?? "").trim(), String(album.publishDate ?? "").trim()]
        .filter(Boolean)
        .join(" · ");
}

/** 歌单搜索摘要 → Folia 集合 raw（描述优先用歌单自己的简介，没有才用作者名） */
export function toSearchPlaylistRaw(sheet: IRemoteSheetBrief): IFoliaSearchCollectionRaw {
    const platform = String(sheet.platform ?? "");
    /** 汽水推荐场景是电台（`type:"radio"` + `personalFm`）；其余一律普通歌单。 */
    const isRadio = sheet.type === "radio";
    return {
        id: playlistRefId(platform, String(sheet.id ?? "")),
        name: String(sheet.title ?? "").trim() || "未命名歌单",
        type: isRadio ? "radio" : "playlist",
        ...(isRadio && sheet.personalFm
            ? { personalFm: { mode: sheet.personalFm.mode, scene: sheet.personalFm.scene } }
            : {}),
        ...(sheet.artwork ? { coverUrl: String(sheet.artwork) } : {}),
        /**
         * 描述优先用歌单自己的 `description`：
         * 汽水推荐场景的「分组」、波点「为你推荐」的副标题都存在这里，
         * 只回作者名会让这两类卡片丢失唯一的分组信息（作者字段它们本来就没有）。
         */
        ...(sheet.description
            ? { description: String(sheet.description) }
            : sheet.creator
                ? { description: String(sheet.creator) }
                : {}),
        ...(Number.isFinite(Number(sheet.songCount)) ? { trackCount: Number(sheet.songCount) } : {}),
    };
}

/**
 * 榜单摘要 → Folia 集合 raw（探索页「排行榜」一栏用）。
 *
 * ## 为什么 `type` 是 `playlist`
 *
 * Folia 的探索页只有 `song` / `collection` 两种条目；集合点开一律走
 * `catalog.getPlaylistTracks(id)`，宿主这边再由 id 前缀分流到
 * `PlatformAdapter.getToplistDetail`（见 {@link toplistRefId}）。
 *
 * ## 为什么不带 `trackCount`
 *
 * 榜单列表接口的 `songCount` 多数是 0 / 缺省（只有点进详情才知道真实条数），
 * 直接透传会让每张卡都写着「0 首」。这里只在平台**明确给了正数**时才带。
 *
 * @param sheet 平台适配器 `getToplists()` 返回的榜单摘要
 * @returns Folia 集合 raw
 */
export function toToplistCollectionRaw(sheet: IRemoteSheetBrief): IFoliaSearchCollectionRaw {
    const platform = String(sheet.platform ?? "");
    const label = accountPlatformLabel(platform);
    const trackCount = Number(sheet.songCount);
    return {
        id: toplistRefId(platform, String(sheet.id ?? "")),
        name: String(sheet.title ?? "").trim() || "未命名榜单",
        type: "playlist",
        ...(sheet.artwork ? { coverUrl: String(sheet.artwork) } : {}),
        ...(label ? { description: `${label} · 榜单` } : {}),
        ...(Number.isFinite(trackCount) && trackCount > 0 ? { trackCount } : {}),
    };
}

/** 歌手搜索摘要 → Folia 集合 raw（Folia 目前没有歌手搜索页签，留给后续） */
export function toSearchArtistRaw(brief: IRemoteArtistBrief): IFoliaSearchCollectionRaw {
    const platform = String(brief.platform ?? "");
    return {
        id: artistIdRef(platform, String(brief.id ?? "")),
        name: String(brief.name ?? "").trim() || "未知歌手",
        type: "artist",
        ...(brief.avatar ? { coverUrl: String(brief.avatar) } : {}),
        ...(Number.isFinite(Number(brief.songCount)) ? { trackCount: Number(brief.songCount) } : {}),
        ...(Number.isFinite(Number(brief.albumCount)) ? { albumCount: Number(brief.albumCount) } : {}),
    };
}

// ---------------------------------------------------------------------------
// 账号「我喜欢」→ 歌单卡（歌单页用；探索页不再出「我喜欢」那一栏）
// ---------------------------------------------------------------------------

/**
 * 账号平台的中文名（歌单卡命名用）。
 *
 * 与 MD 其它界面同一套显示名；没登记的平台直接回平台 key —— 宁可显示 `kw`，
 * 也不要显示一个空白前缀的「· 我喜欢」。
 */
const ACCOUNT_PLATFORM_LABELS: Readonly<Record<string, string>> = {
    wy: "网易云音乐",
    tx: "QQ 音乐",
    kg: "酷狗音乐",
    kw: "酷我音乐",
    qishui: "汽水音乐",
    bodian: "波点音乐",
};

/**
 * 平台 key → 中文显示名。
 *
 * @param platform 平台 key（`wy` / `tx` / `kg` / `kw` …）
 * @returns 中文名；未登记时回原 key
 */
export function accountPlatformLabel(platform: string): string {
    return ACCOUNT_PLATFORM_LABELS[platform] ?? platform;
}

/**
 * 账号「我喜欢」→ Folia 歌单卡（`type: 'playlist'`）。
 *
 * ## 为什么必须改名成 `<平台> · 我喜欢`
 *
 * 平台自己的「我喜欢」命名不统一：酷狗 / QQ 叫 `我喜欢`，网易云叫 `<昵称>喜欢的音乐`。
 * 前一种与 MD 本地那张**跨平台**的「我喜欢」同名，而主进程合并歌单页的规则是
 * 「同名保留本地」（`main/folia/provider-api.ts` 的 `resolveMergedCollection`）——
 * 不改名账号那张会被静默吞掉，用户根本看不到自己的平台收藏。
 *
 * 统一前缀还顺带解决平台**之间**重名：三家都叫「我喜欢」时，界面上是
 * 「网易云音乐 · 我喜欢 / QQ 音乐 · 我喜欢 / 酷狗音乐 · 我喜欢」三张能分清的卡，
 * 而不是三张一模一样的卡（或只剩一张）。
 *
 * id 仍是 `playlist:<platform>:<id>`：点开走 `playlistTracks` 的平台分支，
 * 与搜索结果的歌单同一条链路，不另造一套。
 *
 * @param brief 账号「我喜欢」里的歌单摘要（聚合器给的 `IRemoteSheetBrief`）
 * @returns Folia 集合 raw
 */
export function toAccountLikedPlaylistRaw(brief: IRemoteSheetBrief): IFoliaSearchCollectionRaw {
    const label = accountPlatformLabel(String(brief.platform ?? ""));
    return {
        ...toSearchPlaylistRaw(brief),
        name: `${label} · 我喜欢`,
        description: `${label} · 账号「我喜欢」`,
    };
}

/**
 * 去重键：跨平台的同一首歌不该在合并列表里出现 3 次。
 *
 * 用 `平台内部 id` 不可行（各平台 id 不同），所以按「歌名 + 歌手」归一化后比较。
 *
 * @param song 平台歌曲
 * @returns 去重键
 */
export function songDedupeKey(song: IRemoteSong): string {
    const names = splitSongArtists(song).join("/");
    return `${normalizeKey(song.title)}|${normalizeKey(names)}`;
}

/**
 * 从一批 Folia 歌曲 raw 里挑出「键还没发过」的部分，并把挑中的键记进 `sent`。
 *
 * 私人 FM 用它做**跨请求**去重：Folia 把 `personalFm` 当「换一批」用、不传 offset，
 * 所以「翻页」只能由宿主记「哪些已经发过」。这里只更新 `sent`，不改调用方的
 * 「发尽后重来」策略（见 `provider-source.ts` 的 `resolvePersonalFm`）。
 *
 * 键直接用 raw 的 `id`（即 `platform::songId`，见 {@link songRefId}）。
 *
 * @param raws Folia 歌曲 raw 列表
 * @param sent 已发过的键集合（**会被就地更新**）
 * @param limit 本次最多返回多少条（`<= 0` = 不限）
 * @returns 本次要发给 Folia 的 raw；候选全部发过时为空数组
 */
export function pickUnsentSongs<T extends { id?: unknown }>(
    raws: readonly T[],
    sent: Set<string>,
    limit: number,
): T[] {
    const out: T[] = [];
    for (const raw of raws) {
        const key = String(raw?.id ?? "");
        if (!key || sent.has(key)) {
            continue;
        }
        sent.add(key);
        out.push(raw);
        if (limit > 0 && out.length >= limit) {
            break;
        }
    }
    return out;
}

/** 专辑去重键（同名同歌手） */
export function albumDedupeKey(album: IRemoteAlbumBrief): string {
    return `${normalizeKey(album.title)}|${normalizeKey(album.artist)}`;
}

/** 歌单去重键（平台内 id 唯一，跨平台同名也可能是两张不同歌单，所以只按 id 去重） */
export function playlistDedupeKey(sheet: IRemoteSheetBrief): string {
    return `${sheet.platform}:${sheet.id}`;
}

/** 歌手去重键（同名歌手跨平台只留优先级最高的那个） */
export function artistDedupeKey(brief: IRemoteArtistBrief): string {
    return normalizeKey(brief.name);
}

/** 名字归一化：NFKC + 小写 + 去空白 */
function normalizeKey(value: unknown): string {
    return String(value ?? "").normalize("NFKC").replace(/\s+/g, "").toLocaleLowerCase();
}
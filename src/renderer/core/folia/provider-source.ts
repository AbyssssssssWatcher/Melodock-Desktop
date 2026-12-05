/**
 * @file renderer/core/folia/provider-source.ts
 * @description
 * 资料库数据源：回答主进程的 `/melo/provider/*`。
 *
 * 主进程收到 Folia 的 HTTP 请求后，通过 IPC 问主窗口；这里从 IndexedDB / 推荐引擎
 * 取数，再按 Folia 的 `UnifiedSong` 形状回传。
 *
 * 目前实现（按 action）：
 * - `playlists` / `playlistTracks`：MeloDock 的全部歌单与某个歌单的曲目；
 * - `albums`：账号「收藏的专辑」（wy / tx / kg 聚合，主进程再与 QQ primary 合并）；
 * - `accountFeed` / `accountAlbums`：账号 5 分类 / 收藏专辑的**原始聚合形状**；
 * - `daily` / `personalFm` / `recommendedPlaylists` / `explore`：推荐与探索；
 * - `search` / `artist` / `song` / `lyrics` / `audioSource`：搜索、歌手、单曲、歌词、取址；
 * - `accounts`：B1 已登录平台清单（F 宿主模式的平台筛选菜单用）；
 * - `refresh`：手动刷新的 60 秒节流记账（**不发平台请求**）。
 *
 * B1：`playlists` / `daily` / `personalFm` / `recommendedPlaylists` / `albums` / `explore`
 * 认 `params.platform`。有值时只出该平台的内容，空值时**逐字符保持**改造前的全平台聚合
 * （A1 的取数链路不受影响）。搜索的 platform 是它自己的 `context.platform`，与这里无关。
 */

import {
    addMusicToFavorite,
    getAllSheets,
    getSheetSongsForMerge,
    isFavoriteMusic,
    removeMusicFromFavorite,
} from "@renderer/core/music-sheet/frontend";
import { loadDailyShared, loadShuffleShared } from "@renderer/core/folia/shared-loaders";
import { FAVORITE_SHEET_ID } from "@/common/constant";
import { loadFeed } from "@renderer/core/home-feed";
import type { IFeedLoadOptions, IFeedResult } from "@renderer/core/home-feed";
import {
    loadAccountAlbums,
    loadAccountFeed,
    type IMergedAccountAlbumPage,
    type IMergedAccountFeedPage,
} from "@renderer/core/account-feed";
import { getRecentlyPlaylist } from "@renderer/core/recently-playlist";
import { splitRawId, toPlayItem, type IFoliaSongRaw } from "@renderer/core/folia/play-queue";
import {
    FOLIA_SEARCH_PLATFORMS,
    SEARCH_PER_PLATFORM_LIMIT,
    SEARCH_WINDOW_MAX,
    albumDedupeKey,
    artistDedupeKey,
    artistNameRef,
    isPlayablePlatform,
    parseArtistRef,
    parseCollectionRef,
    parseToplistRef,
    pickUnsentSongs,
    playlistDedupeKey,
    songDedupeKey,
    toAccountLikedPlaylistRaw,
    toArtistAlbumRaw,
    toSearchAlbumRaw,
    toSearchArtistRaw,
    toSearchPlaylistRaw,
    toSearchSongRaw,
    toToplistCollectionRaw,
    type IFoliaSearchKind,
} from "@renderer/core/folia/provider-search";
import {
    LOCAL_PAGE_LIMIT,
    findLocalPlayItem,
    pageLocalSongs,
} from "@renderer/core/folia/provider-local";
import localMusicListStore from "@renderer/core/local-music/store";
import { rotateWindow } from "@renderer/utils/rotate-window";
import { buildSheetUrl } from "@renderer/core/music-sheet/sheet-url";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type {
    IRemoteAlbumBrief,
    IRemoteArtist,
    IRemoteArtistBrief,
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";
import logger from "@shared/logger/renderer";
import { fsUtil } from "@shared/utils/renderer";
import { getPlatformName } from "@/common/platform-meta";

/** 歌单 id 前缀（Folia 只当字符串用） */
const SHEET_PREFIX = "sheet:";

/**
 * 探索页「排行榜」每平台最多几张卡。
 *
 * 取 8 是因为网易云 `getToplists` 一次返回 65 个榜单，全铺出来这一排会有几十屏、
 * 每张封面都要下载；4 平台各 8 张既能覆盖各家主要榜单，也不会把探索页拖长。
 */
const TOPLISTS_PER_PLATFORM = 8;

/**
 * 歌曲 id → 原始对象（后续取播放地址 / 歌词要用）。
 *
 * ⚠️ 挂在 `globalThis` 上而不是模块局部变量：这个模块会被 HMR / 多入口各加载一次，
 * 模块级 Map 会有多份实例 —— `playlistTracks` 写进 A 份、`audioSource` 从 B 份读，
 * 结果就是「池永远不命中」，取址时只能拿到一个没有标题的空 item，音源脚本直接报
 * `Cannot read properties of undefined (reading 'code')`（2026-11-16 实测）。
 */
const POOL_KEY = "__meloFoliaSongPool";

const sharedPool = (globalThis as Record<string, unknown>)[POOL_KEY];

const songPool: Map<string, IMusic.IMusicItem> =
    sharedPool instanceof Map ? (sharedPool as Map<string, IMusic.IMusicItem>) : new Map();

(globalThis as Record<string, unknown>)[POOL_KEY] = songPool;

/**
 * 搜索结果 / 歌手页 / 专辑页的歌曲池：key 是 raw id `<platform>::<songId>`。
 *
 * 与 {@link songPool} 分开是因为 id 形态不同（raw id 没有歌单外壳），而且它只服务
 * 「点开就播」这一条链路：Folia 回传的队列项就是 raw id，播放前由 {@link findSongForStream}
 * 从这里取完整条目（含 `$raw` / `qualities`，音源脚本要用）。
 *
 * 同样挂 `globalThis`，理由与上面一致（HMR / 多入口会有多份模块实例）。
 */
const RAW_POOL_KEY = "__meloFoliaRawSongPool";

const sharedRawPool = (globalThis as Record<string, unknown>)[RAW_POOL_KEY];

const rawSongPool: Map<string, IMusic.IMusicItem> =
    sharedRawPool instanceof Map ? (sharedRawPool as Map<string, IMusic.IMusicItem>) : new Map();

(globalThis as Record<string, unknown>)[RAW_POOL_KEY] = rawSongPool;

/**
 * 把一批平台歌曲记进 raw 池（只记住有 id 的）。
 *
 * @param songs 平台适配器返回的歌曲
 */
function rememberRawSongs(songs: readonly IRemoteSong[]): void {
    for (const song of songs) {
        if (!song || !song.id || !song.platform) {
            continue;
        }
        rawSongPool.set(`${song.platform}::${song.id}`, song);
    }
}

/** 一首歌的稳定 key */
const songKeyOf = (song: IMusic.IMusicItem): string => `${song.platform ?? "unknown"}::${song.id}`;

/**
 * 某首歌在快照里的 id。
 *
 * 带歌单前缀是为了同一首歌出现在多个歌单时各自可回查（Folia 的队列按行计）。
 *
 * @param sheetId 歌单 id
 * @param song 歌曲
 * @returns 快照歌曲 id
 */
const songIdOf = (sheetId: string, song: IMusic.IMusicItem): string =>
    `${SHEET_PREFIX}${sheetId}/song/${songKeyOf(song)}`;

const readInt = (params: Record<string, unknown>, key: string, fallback: number): number => {
    const raw = Number(params[key]);
    return Number.isFinite(raw) ? Math.trunc(raw) : fallback;
};

/**
 * B1：F 首页六个取数 action 的平台筛选值。
 *
 * 只有非空字符串才算「选中了某平台」；`undefined` / 空串 / 脏值一律按「全部平台」处理，
 * 与改造前（F 根本不带这个参数）完全一致 —— A1 的五条取数链路逐字符不变。
 */
const platformFilterOf = (params: Record<string, unknown>): string => {
    const raw = params.platform;
    return typeof raw === "string" ? raw.trim() : "";
};

/**
 * B1：按平台过滤一批带 `platform` 的条目。
 *
 * 空平台时**原样返回入参数组**（不复制、不过滤），保证 A1 的取数顺序与数组引用都不变；
 * 只有真的选了平台才 filter 出一份新数组。
 */
const filterByPlatform = <T>(
    items: readonly T[],
    platform: string,
    platformOf: (item: T) => string,
): readonly T[] => (platform ? items.filter(item => platformOf(item) === platform) : items);

/**
 * 一个带 `platform` 的条目（歌曲 / 专辑 / 榜单都可能）取平台 key。
 *
 * 写成泛型而不是 `(item: unknown) => string`：作为 {@link filterByPlatform} 的
 * `platformOf` 回调传入时，TS 才能从 `items` 推断出 T，不会把整批条目退化成 `unknown[]`。
 */
const platformKeyOf = <T,>(item: T): string => {
    const raw = (item as unknown as { platform?: unknown } | null)?.platform;
    return typeof raw === "string" ? raw.trim() : "";
};

/** B1：已登录平台在 F 菜单里的固定展示顺序（与 MD 左上角 BrandMenu 一致）。 */
const ACCOUNTS_ORDER: readonly string[] = ["wy", "tx", "kg", "kw"];

/** B1：`accounts` 回答里的一项。 */
interface IFoliaAccountItem {
    /** 平台 key（`wy` / `tx` / `kg` / `kw` …） */
    platform: string;
    /** 平台中文名（F 菜单里显示） */
    name: string;
    /** 账号头像；没有时 F 侧退回平台徽章 */
    avatarUrl: string | null;
}

/**
 * B1：已登录平台清单 + 头像。
 *
 * 只有渲染层的 `PlatformAuth` 知道登录态（主进程与 QQ 数据源都不知道），所以这里
 * 动态引入，避免把 preload 桥拖进不需要它的模块加载路径。只认 `status === "loggedIn"`：
 * `guest` / `expired` 都不算「已登录平台」，不能出现在 F 的菜单里。
 *
 * 读不到 / 桥缺失 / 抛错一律回空清单 —— F 侧据此不画任何平台项（不编造平台清单）。
 *
 * @returns `{ accounts }`；F 侧 `BravaisSeamAccountSwitcher` 的宿主菜单读它
 */
async function resolveAccounts(): Promise<{ accounts: IFoliaAccountItem[] }> {
    let raw: readonly IAccount.IPlatformAccount[] = [];
    try {
        const { default: PlatformAuth } = await import("@shared/platform-auth/renderer");
        raw = await PlatformAuth.getAccounts();
    } catch (error) {
        logger.logInfo("[folia] provider accounts 读不到登录态（回空清单）", { error: String(error) });
        return { accounts: [] };
    }
    const seen = new Set<string>();
    const accounts: IFoliaAccountItem[] = (Array.isArray(raw) ? raw : [])
        .filter((account) => account?.status === "loggedIn" && Boolean(account?.platform))
        .map((account) => {
            const platform = String(account.platform);
            const avatar = typeof account.avatarUrl === "string" ? account.avatarUrl.trim() : "";
            return { platform, name: getPlatformName(platform), avatarUrl: avatar || null };
        })
        .filter((item) => {
            if (seen.has(item.platform)) {
                return false;
            }
            seen.add(item.platform);
            return true;
        })
        .sort((left, right) => {
            const rank = (key: string): number => {
                const index = ACCOUNTS_ORDER.indexOf(key);
                return index < 0 ? ACCOUNTS_ORDER.length : index;
            };
            return rank(left.platform) - rank(right.platform);
        });
    logger.logInfo(`[folia] provider accounts → 已登录 ${accounts.length} 家`, {
        platforms: accounts.map((item) => item.platform),
    });
    return { accounts };
}

/**
 * 本地歌单在「我的」里的顺序：我喜欢 → 收藏 → 订阅 → 聚合。
 *
 * 与 `music-sheet/backend` 的 `SHEET_TYPE_RANK` 同一口径（那边是侧栏「我的」的排序）。
 * 主进程把账号歌单拼在最前面，所以这里只要保证**本地这一段**有序即可。
 */
const SHEET_TYPE_RANK: Record<string, number> = {
    favorite: 0,
    local: 1,
    subscribed: 2,
    aggregate: 3,
};

/** 歌单类型（老数据没有 `type` 时按 id 推断：`favorite` 是「我喜欢」，其余当收藏） */
const sheetTypeOf = (sheet: IMusic.IDBMusicSheetItem): string => {
    if (sheet.type) {
        return sheet.type;
    }
    return sheet.id === FAVORITE_SHEET_ID ? "favorite" : "local";
};

/** 歌单 → provider 的集合形状 */
const toPlaylistRaw = (sheet: IMusic.IDBMusicSheetItem): Record<string, unknown> => {
    const type = sheetTypeOf(sheet);
    const descriptionOf: Record<string, string> = {
        favorite: "MeloDock · 我喜欢",
        local: "MeloDock · 收藏",
        subscribed: "MeloDock · 订阅",
        aggregate: "MeloDock · 聚合",
    };
    return {
        id: `${SHEET_PREFIX}${sheet.id}`,
        /**
         * 「我喜欢」是 MD 的虚拟 likes 歌单：老库里的 `favorite` 行可能没落标题
         * （真机实测 `title` 为空），这里补一个兜底名，否则 Folia 上会显示
         * 「未命名歌单」，用户根本认不出那是「我喜欢」。
         */
        name: sheet.title?.trim() || (type === "favorite" ? "我喜欢" : "未命名歌单"),
        type: "playlist",
        ...(sheet.customCover || sheet.artwork ? { coverUrl: sheet.customCover || sheet.artwork } : {}),
        ...(Array.isArray(sheet.musicList) ? { trackCount: sheet.musicList.length } : {}),
        description: descriptionOf[type] ?? "MeloDock · 收藏",
    };
};

/** 歌曲 → provider 的歌曲形状 */
const toSongRaw = (
    sheetId: string,
    sheetTitle: string,
    song: IMusic.IMusicItem,
): Record<string, unknown> => {
    const id = songIdOf(sheetId, song);
    songPool.set(id, song);
    return {
        id,
        name: song.title || "未知歌曲",
        artists: song.artist
            ? [{ id: artistNameRef("auto", song.artist), name: song.artist }]
            : [{ id: artistNameRef("auto", "未知歌手"), name: "未知歌手" }],
        album: sheetTitle,
        albumId: `${SHEET_PREFIX}${sheetId}`,
        ...(song.artwork ? { coverUrl: song.artwork } : {}),
        durationMs: Math.max(0, Math.round((Number(song.duration) || 0) * 1000)),
    };
};

// ---------------------------------------------------------------------------
// 账号 5 分类（`renderer/core/account-feed`）→ Folia 的条目形状
//
// 5 分类（daily / featured / liked / playlists / radio）是**账号侧**的内容，
// 与「本地歌单 / 本地日推」是两回事，Folia 的三个分页按下面的映射消费：
//
// | Folia 分页 | 分类 | 入口 |
// | --- | --- | --- |
// | 推荐（电台） | daily + featured | `daily` / `recommendedPlaylists` |
// | 歌单（收藏） | liked（每平台一张「我喜欢」卡）+ playlists | `playlists`（叠加在本地四类之后） |
// | 探索 | 排行榜（4 平台）+ 热歌 / 新歌 + featured（radio 栏已按用户裁决移出） | `explore` |
//
// 账号「我喜欢」只以**歌单卡**形态出现在歌单页（2026-11-19 用户裁决：移出探索页）。
// 私人 FM 的**唯一入口**也在探索页（缝里的直达入口），但它的歌走 `personalFm` action
// （{@link resolvePersonalFm}，与 MD 首页「电台」同源），不在 `explore` 的栏里重复出现。
// ---------------------------------------------------------------------------

/**
 * 账号「我喜欢」页里的歌单 → Folia 歌单卡（每个平台一张）。
 *
 * ## 为什么单独一个函数
 *
 * 1. **要改名**：平台自己的名字不统一（QQ / 酷狗叫 `我喜欢`，网易云叫
 *    `<昵称>喜欢的音乐`）。叫 `我喜欢` 的那几张会与 MD 本地跨平台的「我喜欢」同名，
 *    被主进程的「同名保留本地」规则静默吞掉 —— 用户就永远看不到账号里的收藏。
 *    改名规则见 `provider-search.ts` 的 `toAccountLikedPlaylistRaw`。
 * 2. **只收歌单形态**：`itemType === "song"` 的平台（QQ 的 `/user/liked-songs`）
 *    给的是歌曲流，没有歌单 id，编一个 `playlist:` id 点开必然是空页。
 *    QQ 的「我喜欢」歌单由主进程 QQ 数据面回答（`tx::playlist::<tid>`），
 *    那里才是可点开、带曲目的那张，所以这里跳过歌曲形态不丢东西。
 *
 * @param page 聚合后的账号页（可能为 null）
 * @param seen 跨分类去重用的键集合
 * @returns 歌单 raw 列表（保持账号页原顺序）
 */
function accountLikedSheetRawOf(
    page: IMergedAccountFeedPage | null | undefined,
    seen: Set<string>,
): unknown[] {
    if (!page || !page.available || page.itemType !== "sheet") {
        return [];
    }
    const out: unknown[] = [];
    for (const item of page.items) {
        const brief = item as IRemoteSheetBrief;
        if (!brief?.id || !brief.platform) {
            continue;
        }
        const key = playlistDedupeKey(brief);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push(toAccountLikedPlaylistRaw(brief));
    }
    return out;
}

/**
 * 账号页里的歌单 → Folia 的歌单 raw。
 *
 * 只认 `itemType === "sheet"` 的页：聚合器按 `itemType` 决定渲染形态，
 * 把歌曲当成歌单交给 Folia 会让那一页整页错位。
 *
 * id 用 `playlist:<platform>:<id>`（与搜索结果同一套约定），点开由
 * `resolveSearchPlaylistTracks` 走平台适配器取曲目 —— 账号歌单不在 MD 的库里，
 * 不能编一个 `sheet:` id。
 *
 * @param page 聚合后的账号页（可能为 null）
 * @param seen 跨分类去重用的键集合
 * @returns 歌单 raw 列表（保持账号页原顺序）
 */
function accountSheetRawOf(
    page: IMergedAccountFeedPage | null | undefined,
    seen: Set<string>,
): unknown[] {
    if (!page || !page.available || page.itemType !== "sheet") {
        return [];
    }
    const out: unknown[] = [];
    for (const item of page.items) {
        const brief = item as IRemoteSheetBrief;
        if (!brief?.id || !brief.platform) {
            continue;
        }
        const key = playlistDedupeKey(brief);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push(toSearchPlaylistRaw(brief));
    }
    return out;
}

/**
 * 账号页里的歌曲 → Folia 的歌曲 raw（并记进 raw 池，取址要用）。
 *
 * @param page 聚合后的账号页（可能为 null）
 * @param seen 跨分类去重用的键集合
 * @returns 歌曲 raw 列表
 */
function accountSongRawOf(
    page: IMergedAccountFeedPage | null | undefined,
    seen: Set<string>,
): unknown[] {
    if (!page || !page.available || page.itemType !== "song") {
        return [];
    }
    const songs: IRemoteSong[] = [];
    for (const item of page.items) {
        const song = item as IRemoteSong;
        if (!song?.id || !song.platform || !isPlayablePlatform(String(song.platform))) {
            continue;
        }
        const key = songDedupeKey(song);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        songs.push(song);
    }
    rememberRawSongs(songs);
    return songs.map((song) => toSearchSongRaw(song));
}

/**
 * MD 内部歌曲（首页 feed 的 `IMusic.IMusicItem`）→ 平台歌曲摘要。
 *
 * 首页 feed 给的是 MD 自己的歌曲模型；转成 `IRemoteSong` 之后才能复用搜索那套
 * `toSearchSongRaw`，让探索页的歌与搜索结果同形（同一份 raw 池 → 同一套取址）。
 *
 * @param song MD 歌曲
 * @returns 平台歌曲摘要；不可播放的（没有 platform / id）为 null
 */
function toRemoteSongOf(song: IMusic.IMusicItem): IRemoteSong | null {
    const platform = String(song?.platform ?? "");
    const id = String(song?.id ?? "");
    if (!id || !isPlayablePlatform(platform)) {
        return null;
    }
    return {
        ...song,
        platform: platform as SheetPlatform,
        id,
        title: String(song.title ?? "").trim() || "未知歌曲",
        artist: String(song.artist ?? ""),
        duration: Number(song.duration) || 0,
    };
}

/**
 * MD 歌曲列表 → Folia 歌曲 raw（记池 + 去重）。
 *
 * @param songs MD 歌曲
 * @param seen 去重键集合
 * @returns 歌曲 raw 列表
 */
function mdSongRawOf(songs: readonly IMusic.IMusicItem[], seen: Set<string>): unknown[] {
    const remotes: IRemoteSong[] = [];
    for (const song of songs) {
        const remote = toRemoteSongOf(song);
        if (!remote) {
            continue;
        }
        const key = songDedupeKey(remote);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        remotes.push(remote);
    }
    rememberRawSongs(remotes);
    return remotes.map((song) => toSearchSongRaw(song));
}

/**
 * 收藏：全部歌单（我喜欢 + 收藏 + 订阅 + 聚合）。
 *
 * 排好序再切片：主进程把账号歌单拼在前面，本地这一段必须自己有序，否则
 * 「我喜欢」会漂到订阅后面去。`sort` 是稳定排序，同类型内部保留 `$$sortIndex` 的原顺序。
 */
async function resolvePlaylists(params: Record<string, unknown>): Promise<unknown> {
    const platform = platformFilterOf(params);
    const sheets = [...getAllSheets()].sort(
        (left, right) =>
            (SHEET_TYPE_RANK[sheetTypeOf(left)] ?? SHEET_TYPE_RANK.local) -
            (SHEET_TYPE_RANK[sheetTypeOf(right)] ?? SHEET_TYPE_RANK.local),
    );
    /**
     * 账号 5 分类的 `liked` / `playlists` 叠加在这里（用户裁决：歌单页 = liked + playlists）。
     *
     * 位置在**本地四类之后**：
     * - 主进程的合并规则按名字「先认领先赢」，本地那张「我喜欢」必须是先认领的那张
     *   （本地那张在 MD 里可管理、可播；账号那张只是平台服务器上的同名副本）；
     * - 输出顺序仍由主进程决定（账号收藏在最前），这里只管「本地段」的内容。
     *
     * 未登录 / 该平台不支持时聚合器给 `available:false`，这里就是空数组 ——
     * 静默跳过，不报错、不占位。
     */
    const accountSheets = await resolveAccountSheetRaw(platform);
    /**
     * B1：选了具体平台时，MD 自己的四类本地歌单（我喜欢 / 收藏 / 订阅 / 聚合）不属于
     * 任何一家平台，不出现在「该平台内容」里；空 platform 时原样拼回本地段，
     * 顺序与改造前逐字符一致（A1 的歌单页照旧出全部内容）。
     */
    const rows: unknown[] = platform
        ? accountSheets
        : [...sheets.map(toPlaylistRaw), ...accountSheets];
    const offset = Math.max(0, readInt(params, "offset", 0));
    const limit = Math.max(1, readInt(params, "limit", 200));
    const page = rows.slice(offset, offset + limit);
    return {
        items: page,
        hasMore: offset + page.length < rows.length,
        nextOffset: offset + page.length,
    };
}

/**
 * 账号源的歌单：**各平台的「我喜欢」** + 收藏歌单。
 *
 * 顺序：先「我喜欢」（每平台一张，见 {@link accountLikedSheetRawOf}），再收藏歌单。
 * 聚合器本身**不会抛异常**（一家平台失败只少一份数据），这里的 `catch` 只是防止
 * 桥缺失之类的意外把整页歌单带崩。
 *
 * 两个 kind 分开问而**不是**合成一次跨平台合并：`liked` 要改名成「平台 · 我喜欢」，
 * 与 `playlists` 的重命名规则不同；而且合并器以「首个有数据平台的 itemType」为准，
 * 一旦某家给的是歌曲流，整份 liked 会按另一种形态处理 —— 分开问最不容易互相牵连。
 *
 * @param platform B1：F 选中的平台；空串 = 全平台聚合（不传这个字段，逐字符照旧）
 * @returns 歌单 raw 列表；没登录 / 不支持时为空数组
 */
async function resolveAccountSheetRaw(platform: string = ""): Promise<unknown[]> {
    const platformArg = platform ? { platform } : {};
    const [liked, playlists] = await Promise.all([
        loadAccountFeed({ kind: "liked", limit: 60, ...platformArg }).catch(
            () => null as IMergedAccountFeedPage | null,
        ),
        loadAccountFeed({ kind: "playlists", limit: 60, ...platformArg }).catch(
            () => null as IMergedAccountFeedPage | null,
        ),
    ]);
    const seen = new Set<string>();
    return [...accountLikedSheetRawOf(liked, seen), ...accountSheetRawOf(playlists, seen)];
}

/** 点开一个歌单：取它的曲目 */
async function resolvePlaylistTracks(params: Record<string, unknown>): Promise<unknown> {
    const rawId = String(params.id ?? "");
    const sheetId = rawId.startsWith(SHEET_PREFIX) ? rawId.slice(SHEET_PREFIX.length) : rawId;
    const offset = Math.max(0, readInt(params, "offset", 0));
    const limit = Math.max(1, readInt(params, "limit", 200));
    if (!sheetId) {
        return { items: [], hasMore: false, nextOffset: offset };
    }

    const sheet = getAllSheets().find((item) => item.id === sheetId);
    if (!sheet) {
        return { items: [], hasMore: false, nextOffset: offset };
    }

    const groups = await getSheetSongsForMerge([sheetId]);
    const songs = (groups[0]?.songs ?? []).filter(
        (song): song is IMusic.IMusicItem => Boolean(song && song.id && (song.title || song.artist)),
    );
    const page = songs.slice(offset, offset + limit).map((song) => toSongRaw(sheetId, sheet.title, song));
    return {
        items: page,
        hasMore: offset + page.length < songs.length,
        nextOffset: offset + page.length,
    };
}

/**
 * 推荐：每日推荐（MeloDock 已有的多平台日推聚合）。
 *
 * **不要再切片**：`loadDailyAll` 已按「命中平台数 × 30 + 本地目标数」动态收口
 * （本地目标读 `recommend.dailyLocalCount`，默认 30，见 `core/home-feed/daily-all.ts`）。
 * 这里再 `slice(0, 60)` 会把尾部的歌吞掉，F 的日推比 MD 首页少。
 *
 * ## 为什么走 `loadDailyShared()` 而不是直接 `loadDailyAll()`
 *
 * 进 F 模式时「曲库快照预推」与「推荐页取数」会**同时**要日推。直接调会打两轮
 * 平台请求，慢网下两轮都很容易超过主进程 10 秒的应答窗口 —— 推荐页于是拿到
 * 空数组（用户看到的就是「推荐页永远空」）。`loadDailyShared` 把并发调用合流成
 * 一轮（见 `shared-loaders.ts`），既缩短真实耗时也避开限流。
 */
async function resolveDaily(params: Record<string, unknown>): Promise<unknown> {
    const result = await loadDailyShared();
    const allSongs = result.songs ?? [];
    /**
     * B1：日推是跨平台聚合（wy / tx / kg + 本地池），选中平台后按每首歌的 `platform` 过滤。
     * 空 platform 时 {@link filterByPlatform} 原样返回入参 —— A1 的日推逐字符不变。
     */
    const songs = filterByPlatform(allSongs, platformFilterOf(params), platformKeyOf);
    return songs.map((song) => toSongRaw("daily", "每日推荐", song));
}

/**
 * 私人 FM 已经发给 Folia 的歌曲键（`platform::id`）。
 *
 * Folia 不传分页（它把 `personalFm` 当「换一批」），所以**跨请求**去重只能由宿主记。
 * 一轮候选全部发过后清空重来 —— 否则电台会永久变空。
 */
const emittedPersonalFmKeys = new Set<string>();

/**
 * 复位私人 FM 的「已发过」记录（**只给单测用**）。
 *
 * 模块级状态会在同一进程的多个用例之间互相污染，生产代码任何地方都不该调它。
 */
export function resetPersonalFmEmission(): void {
    emittedPersonalFmKeys.clear();
}

/**
 * 推荐：私人 FM —— 与 MD 首页「电台」**同源**。
 *
 * 数据是账号 5 分类的 `radio`（wy / tx / kg 由 `core/account-feed` 轮转合并），
 * 与首页「电台」卡片、探索页的 radio 栏是同一份聚合结果。
 * 以前用的 `nextShuffleBatch` 是另一条链路（本地推荐引擎，首页「刷歌」才用它）——
 * 那不是「平台推的电台歌」，且与 MD 首页的电台完全对不上。
 *
 * 返回 `platform::id` 形态的 raw（`accountSongRawOf` → `toSearchSongRaw`），
 * **不是** `sheet:shuffle/song/...` 外壳：Folia 回传这个 id 时由 `rawSongPool` 命中。
 *
 * 去重两层：
 * 1. `accountSongRawOf` 的 `seen`：单次响应内按「歌名 + 歌手」去重（跨平台同一首留一条）；
 * 2. {@link emittedPersonalFmKeys}：跨请求按 `platform::id` 排除已发过的歌。
 *
 * @param params Folia 参数（认 `limit`，默认 50，上限 100）
 * @returns 歌曲 raw 列表
 */
async function resolvePersonalFm(params: Record<string, unknown>): Promise<unknown> {
    const limit = Math.max(1, Math.min(readInt(params, "limit", 50), 100));
    // B1：账号聚合器认 platform；空值时不下发这个字段，逐字符保持原来的跨平台 radio。
    const platform = platformFilterOf(params);

    /**
     * 汽水 / 波点：走**平台自己的私人 FM**（`getPersonalFm`）。
     *
     * 汽水推荐场景磁贴点击时，F 会把 `{ mode:'SCENE_RCMD', scene }` 透传回来 ——
     * 这里的 `scene` 来自 F 的请求参数 `scene`（或 `PersonalFmRequestOptions.submode`），
     * 最终落到汽水 `feed{ queue:'fm', scene }`；波点没有场景概念，选择参数被忽略。
     *
     * 与下面的聚合 `radio` 分开：聚合路径是跨平台账号电台，这里是单平台 FM 且能带选择。
     */
    if (platform === "qishui" || platform === "bodian") {
        const mode = typeof params.mode === "string" ? params.mode : "";
        const scene =
            typeof params.scene === "string"
                ? params.scene
                : typeof params.submode === "string"
                    ? params.submode
                    : "";
        const songs = await PlatformAdapter.getPersonalFm(platform as SheetPlatform, {
            ...(mode ? { mode } : {}),
            ...(scene ? { scene } : {}),
            limit: Math.min(limit * 2, 100),
        }).catch(() => [] as IRemoteSong[]);
        rememberRawSongs(songs);
        const raws = songs.map((song) => toSearchSongRaw(song));
        let picked = pickUnsentSongs(raws as Array<{ id?: unknown }>, emittedPersonalFmKeys, limit);
        if (picked.length === 0 && raws.length > 0) {
            emittedPersonalFmKeys.clear();
            picked = pickUnsentSongs(raws as Array<{ id?: unknown }>, emittedPersonalFmKeys, limit);
        }
        return picked;
    }

    // 其它平台：原有跨平台账号 radio 聚合（空平台 = 全平台，逐字符保持不变）
    const platformArg = platform ? { platform } : {};
    // 多要一些：排除「已发过」之后还要够 limit 首
    const page = await loadAccountFeed({ kind: "radio", limit: Math.min(limit * 2, 100), ...platformArg }).catch(
        () => null as IMergedAccountFeedPage | null,
    );
    const raws = accountSongRawOf(page, new Set<string>()) as Array<{ id?: unknown }>;
    let picked = pickUnsentSongs(raws, emittedPersonalFmKeys, limit);
    // 一轮候选全部发过：清空记录重来（否则 FM 会永久空）
    if (picked.length === 0 && raws.length > 0) {
        emittedPersonalFmKeys.clear();
        picked = pickUnsentSongs(raws, emittedPersonalFmKeys, limit);
    }
    return picked;
}

/**
 * 推荐 / 探索：平台推荐歌单（账号 5 分类的 `featured`，跨平台聚合）。
 *
 * Folia 的 `getRecommendedCollections(limit)` 要一个**裸数组**（不是分页），对应
 * `emptyProviderPayload("recommendedPlaylists")` 的 `[]`。推荐页把它铺成歌单网格。
 *
 * 静默约定：没登录 / 该分类不支持时给空数组 —— 推荐页照常显示日推，不弹错。
 */
async function resolveRecommendedPlaylists(params: Record<string, unknown>): Promise<unknown> {
    const limit = Math.max(1, Math.min(readInt(params, "limit", 35), 100));
    // B1：featured 只对选中的那家平台取；空值时逐字符保持原来的跨平台聚合。
    const platform = platformFilterOf(params);
    const platformArg = platform ? { platform } : {};
    const page = await loadAccountFeed({ kind: "featured", limit, ...platformArg }).catch(
        () => null as IMergedAccountFeedPage | null,
    );
    return accountSheetRawOf(page, new Set<string>());
}

/**
 * 收藏：账号「收藏的专辑」（跨平台聚合，分页）。
 *
 * Folia 的「专辑」页（`provider.getCollectionPage("albums")`）走 `albums` action。
 * 这条分支以前在渲染层是**空的**（只有 QQ primary 一侧有数据），所以三家都登录时
 * 专辑页只出现 QQ 的收藏 —— 这次把账号聚合器接上，wy / kg 的收藏专辑也能看到。
 *
 * 合并关系不变：主进程仍会把这里的结果与 QQ primary 的收藏**按名字去重合并**
 * （见 `main/folia/provider-api.ts` 的 `resolveMergedCollection`），所以两边都有的
 * 同一张专辑只会出现一次。
 *
 * 分页口径与其它集合 action 一致：一次向聚合器要 `offset + limit` 条，本地切片，
 * `hasMore` 按切片后是否还有剩余判断。
 *
 * @param params `{ offset, limit }`
 * @returns Folia 分页；聚合器没数据时是空页（不报错）
 */
async function resolveAccountAlbums(params: Record<string, unknown>): Promise<unknown> {
    const window = searchWindowOf(params);
    const cap = Math.min(window.offset + window.limit, SEARCH_WINDOW_MAX);
    // B1：账号聚合器认 platform；空值时不下发这个字段，逐字符保持原来的跨平台收藏专辑。
    const platform = platformFilterOf(params);
    const platformArg = platform ? { platform } : {};
    const page = await loadAccountAlbums({ limit: cap, ...platformArg }).catch(
        () => null as IMergedAccountAlbumPage | null,
    );
    const playable = (page?.items ?? []).filter((album) => isPlayablePlatform(String(album.platform ?? "")));
    // 双保险：聚合器已经按平台取过了，这里再按条目自身的 platform 裁一次，
    // 免得某家适配器把别家的专辑混进结果。空 platform 时这一层完全不生效。
    const items = (platform ? playable.filter((album) => platformKeyOf(album) === platform) : playable)
        .map(toSearchAlbumRaw);
    const slice = items.slice(window.offset, window.offset + window.limit);
    return {
        items: slice,
        hasMore: items.length > window.offset + slice.length,
        nextOffset: window.offset + slice.length,
    };
}

/** 探索页的一栏（Folia `ProviderExploreSection` 的宿主形状） */
interface IFoliaExploreSection {
    /** 栏 id（Folia 翻页 / 刷新时用来认栏，同页内唯一即可） */
    id: string;
    /** 栏标题（Folia 原样显示） */
    title: string;
    /** 条目：`{kind:'song',song}` 或 `{kind:'collection',collection}` */
    items: unknown[];
}

/**
 * 探索页的**读次序号**（每次 `resolveExplore` 请求 +1）。
 *
 * ## 为什么需要它
 *
 * Folia 的「换一批」在 MD 这一侧等于**整页重读**：MD 从不返回分页游标
 * （`nextCursor` / 每栏 `moreCursor`），F 侧于是把探索页当成「一次读完的整页」，
 * 按下「换一批」就带着同一个入参再问一次（见 F 的 `useExploreFeedStore` 里
 * `refreshReadsAnew` 分支）。而 `resolveExplore` 对同一入参是**确定性**的：
 * 最近播放读本机历史、热歌 / 新歌有 10 分钟内存缓存、排行榜固定取前 8 个、
 * 推荐歌单固定第 1 页 —— 于是「换一批」在除网易云以外的平台上点了等于没点。
 *
 * 所以这里按「第几次读」轮转取值：热歌 / 新歌在池子里换窗口起点、排行榜换起点、
 * 推荐歌单换页码。**这不是缓存**（没有 TTL、没有命中判断），只是一个取数偏移量，
 * 保证「连着点两次换一批，两次内容不同」。
 *
 * `round === 0`（本次启动的第一次读）必须与改造前**完全一致**：起点为 0 的窗口
 * 就是原来那一批，不读缓存以外的任何新东西（见 {@link resolveExplore} 里
 * `feedOptions` 的选择）。
 */
let exploreRead = 0;

/**
 * 环形窗口：按 `round` 轮转起点取 `count` 条；列表不够长时原样返回。
 *
 * 实现抽在 {@link rotateWindow}（`@renderer/utils/rotate-window`），因为账号聚合器
 * （`core/account-feed`）的 `featured` 本地轮转用的是**同一套语义**，两边必须一致。
 */

/**
 * 四平台排行榜（免登录）。
 *
 * 数据是 `PlatformAdapter.getToplists(platform)` —— wy / tx / kg / kw 各一次请求，
 * 与 MD 首页 / 排行榜页取的是同一份适配器数据，不另造一套。
 *
 * **每家独立失败**：`getToplists` 自己已经吞掉异常（返回 `[]`），这里再兜一层
 * try/catch，保证某一家适配器整体挂掉时探索页的其它栏照常出。
 *
 * 每个平台只取前 {@link TOPLISTS_PER_PLATFORM} 张：网易云一次返回 65 个榜单，
 * 全铺出来会把这一排拉成几十屏（而且每张卡都要拉封面）。
 *
 * **换一批**：每个平台内部按 `round` 轮转起点取那 8 张（{@link rotateWindow}）。
 * 榜单条数不足 8 家的平台（tx / kg / kw 常见只有几个官方榜）转起来内容不变 ——
 * 那是数据本身不够，不是没生效。
 *
 * @param wantedPlatform B1：F 选中的平台；空串 = 四家全问（改造前的行为）
 * @param round 读次序号（{@link exploreRead}，0 = 本次启动的第一次读）
 * @returns 按平台分组的榜单摘要（平台顺序 = {@link FOLIA_SEARCH_PLATFORMS}）
 */
async function loadPlatformToplists(wantedPlatform: string = "", round: number = 0): Promise<IRemoteSheet[]> {
    // B1：选中某平台时只问那一家；空平台时 targets 就是原来的完整列表，逐字符照旧。
    const targets = wantedPlatform
        ? FOLIA_SEARCH_PLATFORMS.filter((platform) => platform === wantedPlatform)
        : FOLIA_SEARCH_PLATFORMS;
    const perPlatform = await Promise.all(
        targets.map(async (platform) => {
            try {
                const sheets = await PlatformAdapter.getToplists(platform);
                return rotateWindow(sheets ?? [], round, TOPLISTS_PER_PLATFORM);
            } catch (error) {
                logger.logInfo("[folia] 排行榜失败", { platform, error: String(error) });
                return [] as IRemoteSheet[];
            }
        }),
    );
    return perPlatform.flat();
}

/**
 * 探索：MD 本地「最近播放」+ 排行榜 + MD 的热歌 / 新歌 + 账号 `featured`。
 *
 * ## 「最近播放」为什么由 MD 本地历史提供
 *
 * QQ 音乐**没有**最近播放接口（只有听歌排行 / 日推历史，都不是时间序播放流），
 * 而 Folia 自带的「最近播放」是它在自己页面里播放过的歌的本地记录 —— 用户看到的
 * 永远是「最近在 F 里点过的 QQ 歌」，与 MeloDock 首页侧栏那份跨平台历史对不上。
 *
 * 用户的裁决是「这个块的数据源改成本地的 MD 最近播放」，所以这一栏直接读
 * `core/recently-playlist` 的 store（应用启动时 `setupRecentlyPlaylist()` 已经灌好），
 * 与 MD 侧栏「最近播放」是**同一份**列表、同一个顺序。
 *
 * 条目走 {@link mdSongRawOf}：id 是 raw 形态（`<platform>::<id>`），完整条目进 raw 池，
 * 取址 / 点播与搜索结果同一条链路 —— 不需要另造一套 id。
 *
 * ## 为什么探索页由渲染层单一回答
 *
 * QQ 数据层也有一套 `explore`（榜单 + 推荐歌单），但它的栏 id / 口径与这里不同，
 * 两边同时答会在探索页上出现两栏「推荐歌单」。用户在 T03 的裁决是「探索页 =
 * 热歌 / 新歌 + 推荐歌单」，所以主进程把 `explore` 交给渲染层独占（见
 * `main/folia/provider-api.ts` 的 `RENDERER_ONLY_ACTIONS`）。
 *
 * 副作用是 QQ 数据面那一栏「排行榜」也一起消失了（用户 2026-11-19 反馈「探索页
 * 看不到排行榜了」）。**不只是 QQ**：排行榜在 MD 是四平台能力（`getToplists`），
 * 所以这一页用 {@link loadPlatformToplists} 自己出一栏 `toplists`，不再依赖 QQ 数据面。
 *
 * ## 账号「我喜欢」**不在**这里
 *
 * 用户 2026-11-19 裁决：探索页的「我喜欢」整栏移出，账号的「我喜欢」只作为**歌单卡**
 * 出现在歌单页（见 {@link resolveAccountSheetRaw}）。原因是「我喜欢」本质是一张歌单，
 * 放在探索页意味着歌单页少一张能点开的卡、而探索页多一栏与「最近播放」抢位置的内容。
 * 这里不再请求 `liked`，也省掉一次平台请求。
 *
 * ## 「私人 FM」栏**也不在这里**（用户 2026-11-19 裁决）
 *
 * 原先这里有一栏 `pushAccountSection(radio, "radio", "私人 FM")`，与推荐页的两个私人 FM
 * 入口（缝里的直达入口、墙上那张卡）是三份各自取数的数据 —— 用户看到「三个入口、内容都不同」。
 * 现在三者合并成**探索页缝里的一个入口**，歌由 `personalFm` action 提供（{@link resolvePersonalFm}，
 * 同样是这一份账号 `radio`，还带跨请求去重），所以这一页不再画「私人 FM」栏，也不再为它多打一次平台请求。
 *
 * ## 各栏成败互不牵连
 *
 * `loadAccountFeed` 本身不抛；`loadFeed` 失败时回 `{songs: []}`。所以任一家平台
 * 抽风只会少一栏，不会让整页空白。
 *
 * ## 「换一批」为什么对每栏、每平台都生效
 *
 * 返回值带 `refreshReadsAnew: true`（F 侧归一化认这个字段）：Folia 按下「换一批」
 * 就整页重读一遍，而不会去问某一栏的下一页 —— MD 本来也不返回分页游标。
 * 既然每次都是**同一个入参**再读一次，取值就必须带上读次序号 {@link exploreRead}：
 *
 * | 栏 | 换一批靠什么变 |
 * | --- | --- |
 * | 最近播放 | **不变**（本机历史，换一批不该动用户刚听过的歌） |
 * | 热歌 / 新歌 | 先取 4 倍窗口（最多 100），再按 `round` 在池子里轮转切一段 |
 * | 排行榜 | 每个平台内部按 `round` 轮转起点取 {@link TOPLISTS_PER_PLATFORM} 张 |
 * | 推荐歌单 | 页码 `round + 1`（wy / kg 能翻页）+ 轮次 `round`（tx 不能翻页 → 本地轮转） |
 *
 * 平台过滤口径（`platformFilterOf` / `filterByPlatform`）**逐字符未改**：
 * 轮转只改「取哪一段」，不改「哪些平台的内容算数」。
 *
 * @param params Folia 传来的参数（认 `limit`，默认每栏 30 条）
 * @returns `{ sections, refreshReadsAnew: true }`；一栏都没内容时是 `{ sections: [], ... }`
 */
async function resolveExplore(params: Record<string, unknown>): Promise<unknown> {
    const limit = Math.max(1, Math.min(readInt(params, "limit", 30), 100));
    /**
     * 本次是第几次读（0 = 本次启动的第一次读，见 {@link exploreRead}）。
     *
     * 自增放在函数最前：任何提前 return 的分支都不存在，所以「一次请求 = 一个轮次」
     * 是确定的（并发两次请求各自拿到不同的 round，互不覆盖）。
     */
    const round = exploreRead++;
    /**
     * B1：空 platform 时下面四路取数与改造前逐字符一致；选了平台时，
     * 账号 featured 只问那一家、热歌 / 新歌 / 最近播放按歌的 platform 裁、
     * 排行榜只问那一家（见 {@link loadPlatformToplists}）。
     */
    const platform = platformFilterOf(params);
    const platformArg = platform ? { platform } : {};

    /**
     * 汽水探索：走平台自己的 `feed { queue: 'explore' }`（单栏歌曲流）。
     *
     * **不再复用账号 `featured`（feed_modes 场景）冒充探索** —— 场景是「推荐」
     * 的电台磁贴（走 `personalFm`），探索是另一条「为你推荐」的歌曲流。
     * 汽水没有 offset，靠进程内计数推进；「换一批」= F 整页重读，由适配器内部的
     * `first` 标记实现（第一次重置流头、之后向后取新的一批）。
     */
    if (platform === "qishui") {
        const songs = await PlatformAdapter.getExploreFeed("qishui", limit).catch(() => [] as IRemoteSong[]);
        rememberRawSongs(songs);
        const items = songs.map((song) => ({ kind: "song", song: toSearchSongRaw(song) }));
        return items.length > 0
            ? { sections: [{ id: "stream", title: "为你推荐", items }], refreshReadsAnew: true }
            : { sections: [], refreshReadsAnew: true };
    }

    /**
     * 波点**没有探索**：如实回空（不用别家数据顶替）。用户选了波点时探索页为空，
     * 这是平台真实能力，不是故障。
     */
    if (platform === "bodian") {
        return { sections: [], refreshReadsAnew: true };
    }

    const emptyFeed: IFeedResult = { kind: "hot", songs: [], platforms: [], fallback: false };
    /**
     * 热歌 / 新歌的数据池大小：4 倍显示量（最多 100，`loadFeed` 自身也只到 100）。
     *
     * 池子必须**比窗口大**，轮转才挪得动：「换一批」时从池子里换个起点切 `limit` 条，
     * 栏里的条数与改造前一致（不会因为换一批变长），内容换一段。
     */
    const poolSize = Math.min(limit * 4, 100);
    /**
     * 第一次读（`round === 0`）**不绕过缓存**：与改造前逐字符一致 ——
     * 首页刚取过的那份 `hot` / `new`（10 分钟缓存）照旧复用，探索页首屏内容不变。
     * 之后每次「换一批」才绕过缓存（`bypassCache` 只跳过读、仍写回缓存），
     * 否则池子永远是同一份缓存，轮转也只是在旧数据里打转。
     *
     * `bypassCache` 的已知副作用（可接受，且是刻意的）：这一批新结果会**写回**缓存，
     * 首页那份热歌 / 新歌也跟着变成"刚换的这一批"。两者是**同一类数据**（同样的
     * `loadFeed` 合并口径），用户不会看到奇怪的跳变；换来的是「平台侧的池子本身很小
     * （只有 `limit` 条时轮转挪不动）也能靠新鲜数据换一批」。
     */
    const feedOptions: IFeedLoadOptions = round === 0 ? {} : { bypassCache: true };
    const [featured, hot, fresh, toplists] = await Promise.all([
        /**
         * 推荐歌单：`page` 给**能翻页**的平台（wy 的 offset / kg 的歌单广场页码），
         * `rotateRound` 给**不能翻页**的平台（tx 上游只有 limit），后者走本地轮转
         * —— 两个都不传的话，就只有「每次请求都会换一批」的 wy 会变。
         */
        loadAccountFeed({ kind: "featured", limit: 20, page: round + 1, rotateRound: round, ...platformArg }).catch(
            () => null as IMergedAccountFeedPage | null,
        ),
        loadFeed("hot", poolSize, feedOptions).catch(() => emptyFeed),
        loadFeed("new", poolSize, feedOptions).catch(() => emptyFeed),
        loadPlatformToplists(platform, round),
    ]);

    const sections: IFoliaExploreSection[] = [];
    const seenSongs = new Set<string>();
    const seenSheets = new Set<string>();

    /**
     * 本机「最近播放」（MD 侧栏那份本地历史）。
     *
     * 放**最前**：用户从 MD 首页点进 Folia，第一眼要看到的是自己刚听过的歌。
     * `getRecentlyPlaylist()` 是同步只读快照，store 没加载完时是空数组 —— 这时不产这一栏，
     * 探索页的其它栏照常。
     */
    const recentSongs = filterByPlatform(getRecentlyPlaylist(), platform, platformKeyOf);
    const recentItems = mdSongRawOf(recentSongs.slice(0, limit), seenSongs)
        .map((song) => ({ kind: "song", song }));
    if (recentItems.length > 0) {
        sections.push({ id: "recent", title: "最近播放", items: recentItems });
    }

    /**
     * 账号页 → 一栏：出歌就按歌曲给，出歌单就按歌单给。
     *
     * 不混着放：Folia 的界面按条目种类决定渲染形态（歌曲行 vs 封面卡），
     * 一栏里两种混排会破坏那一排的尺寸节奏。
     *
     * @param page 账号页
     * @param id 栏 id
     * @param title 栏标题
     * @returns 有内容时 push 一栏
     */
    const pushAccountSection = (
        page: IMergedAccountFeedPage | null | undefined,
        id: string,
        title: string,
    ): void => {
        if (!page?.available) {
            return;
        }
        const items = page.itemType === "song"
            ? accountSongRawOf(page, seenSongs).map((song) => ({ kind: "song", song }))
            : accountSheetRawOf(page, seenSheets).map((collection) => ({ kind: "collection", collection }));
        if (items.length > 0) {
            sections.push({ id, title, items });
        }
    };

    /**
     * MD 热歌 / 新歌（匿名也可用，所以「没登录账号」时探索页也不空）。
     *
     * **先按平台裁、再轮转**：池子是跨平台混合的，如果先在混合池上轮转再过滤，
     * 选了单一平台时某一段窗口里该平台的歌可能一条都没有 —— 换一批就会让这一栏
     * 变短甚至整栏消失。改成在「该平台的子集」里轮转，窗口里就总是那个平台的内容。
     *
     * 空平台（A1 默认态）时 `filterByPlatform` 原样返回入参，`round === 0` 的结果就是
     * 前 `limit` 条 —— 与改造前逐字符一致。轮转后这一栏没内容就整栏跳过，不报错、不占位。
     */
    const hotItems = mdSongRawOf(
        rotateWindow(filterByPlatform(hot.songs ?? [], platform, platformKeyOf), round, limit),
        seenSongs,
    ).map((song) => ({ kind: "song", song }));
    if (hotItems.length > 0) {
        sections.push({ id: "hot", title: "热歌速递", items: hotItems });
    }
    const freshItems = mdSongRawOf(
        rotateWindow(filterByPlatform(fresh.songs ?? [], platform, platformKeyOf), round, limit),
        seenSongs,
    ).map((song) => ({ kind: "song", song }));
    if (freshItems.length > 0) {
        sections.push({ id: "new", title: "新歌推荐", items: freshItems });
    }

    /**
     * 排行榜（4 平台）。
     *
     * 2026-11-19 用户反馈「探索页看不到排行榜磁贴了」：探索页改由渲染层独占之后，
     * QQ 数据面那一栏「排行榜」随整页一起被替换掉了（见上面「为什么探索页由渲染层
     * 单一回答」）。现在改由平台适配器直接取：tx / wy / kg / kw 的 `getToplists`
     * 都免登录可用，卡片按平台顺序排列、每平台最多 {@link TOPLISTS_PER_PLATFORM} 张。
     *
     * 卡片 id 是 `toplist:<platform>:<id>`（见 `provider-search.ts` 的
     * {@link toplistRefId}）：点开时 Folia 走 `playlistTracks`，在那里按前缀分流到
     * {@link resolveToplistTracks}（榜单 id 与歌单 id 不是一套编号，不能拼歌单链接）。
     */
    const toplistItems = toplists
        .filter((sheet) => Boolean(sheet?.id) && isPlayablePlatform(String(sheet.platform ?? "")))
        // B1：排行榜只问了选中平台（loadPlatformToplists），这里再按条目 platform 兜一层
        .filter((sheet) => !platform || platformKeyOf(sheet) === platform)
        .map((sheet) => ({ kind: "collection", collection: toToplistCollectionRaw(sheet) }));
    if (toplistItems.length > 0) {
        sections.push({ id: "toplists", title: "排行榜", items: toplistItems });
    }

    /**
     * 账号 `featured`：推荐歌单（与推荐页同一份数据，探索页按歌单卡片显示）。
     *
     * 账号「我喜欢」**不在这里**（`liked` 栏已按用户裁决移出探索页），
     * 只作为歌单卡出现在歌单页 —— 见 {@link resolveAccountSheetRaw}。
     */
    pushAccountSection(featured, "featured", "推荐歌单");

    /**
     * `refreshReadsAnew`：告诉 Folia「这一页每次刷新都是整页重读」。
     *
     * MD 不返回分页游标（`nextCursor` / 每栏 `moreCursor` 都没有），F 侧默认会把
     * 「换一批」当成「接着往后读一页」；带了这个标记，F 才会带着同一个入参重新问一遍
     * —— 而这一边靠 {@link exploreRead} 让重读真的换内容（见函数头表格）。
     */
    return { sections, refreshReadsAnew: true };
}

// ---------------------------------------------------------------------------
// 搜索 / 歌手 / 专辑 / 歌单：数据全部来自平台适配器（MeloDock 已接的聚合搜索）
// ---------------------------------------------------------------------------

/** 一次搜索请求的窗口（offset / limit 都钳制过） */
interface ISearchWindow {
    offset: number;
    limit: number;
}

/**
 * 读 offset / limit。
 *
 * @param params Folia 传来的参数
 * @returns 钳制后的窗口
 */
function searchWindowOf(params: Record<string, unknown>): ISearchWindow {
    return {
        offset: Math.max(0, readInt(params, "offset", 0)),
        limit: Math.min(Math.max(1, readInt(params, "limit", 20)), SEARCH_WINDOW_MAX),
    };
}

/** 一台平台搜索一页的形状（内部用） */
interface IPlatformSongPage {
    items: IRemoteSong[];
    isEnd: boolean;
}

/**
 * 在**一个**平台上取连续若干页歌曲。
 *
 * 单家失败只影响它自己那一份（返回已取到的部分 + `isEnd`），不能让整页搜索空白。
 *
 * @param platform 平台
 * @param query 关键词
 * @param pages 需要几页（`[1, pages]`）
 * @returns 该平台的歌曲
 */
async function searchSongsOnPlatform(
    platform: SheetPlatform,
    query: string,
    pages: number,
): Promise<IPlatformSongPage> {
    const items: IRemoteSong[] = [];
    let isEnd = false;
    for (let page = 1; page <= pages; page += 1) {
        try {
            const results = await PlatformAdapter.searchPlatform(platform, query, page);
            const hit = results?.find((item) => item.platform === platform) ?? results?.[0];
            const songs = hit?.songs ?? [];
            if (!songs.length) {
                isEnd = true;
                break;
            }
            items.push(...songs);
            if (hit?.isEnd) {
                isEnd = true;
                break;
            }
        } catch (error) {
            logger.logInfo(`[folia] 搜索失败（平台 ${platform} 第 ${page} 页）`, { query, error: String(error) });
            isEnd = true;
            break;
        }
    }
    return { items, isEnd };
}

/**
 * 在**一个**平台上取连续若干页专辑。
 *
 * @param platform 平台
 * @param query 关键词
 * @param pages 需要几页
 * @returns 该平台的一页
 */
async function searchAlbumsOnPlatform(
    platform: SheetPlatform,
    query: string,
    pages: number,
): Promise<{ items: IRemoteAlbumBrief[]; isEnd: boolean }> {
    const items: IRemoteAlbumBrief[] = [];
    let isEnd = false;
    for (let page = 1; page <= pages; page += 1) {
        try {
            const result = await PlatformAdapter.searchAlbums(platform, query, page, SEARCH_PER_PLATFORM_LIMIT);
            const pageItems = result?.items ?? [];
            if (!pageItems.length) {
                isEnd = true;
                break;
            }
            items.push(...pageItems);
            if (result?.isEnd) {
                isEnd = true;
                break;
            }
        } catch (error) {
            logger.logInfo(`[folia] 专辑搜索失败（平台 ${platform} 第 ${page} 页）`, { query, error: String(error) });
            isEnd = true;
            break;
        }
    }
    return { items, isEnd };
}

/**
 * 在**一个**平台上取连续若干页歌单。
 *
 * @param platform 平台
 * @param query 关键词
 * @param pages 需要几页
 * @returns 该平台的一页
 */
async function searchPlaylistsOnPlatform(
    platform: SheetPlatform,
    query: string,
    pages: number,
): Promise<{ items: IRemoteSheetBrief[]; isEnd: boolean }> {
    const items: IRemoteSheetBrief[] = [];
    let isEnd = false;
    for (let page = 1; page <= pages; page += 1) {
        try {
            const result = await PlatformAdapter.searchSheets(platform, query, page, SEARCH_PER_PLATFORM_LIMIT);
            const pageItems = result?.items ?? [];
            if (!pageItems.length) {
                isEnd = true;
                break;
            }
            items.push(...pageItems);
            if (result?.isEnd) {
                isEnd = true;
                break;
            }
        } catch (error) {
            logger.logInfo(`[folia] 歌单搜索失败（平台 ${platform} 第 ${page} 页）`, { query, error: String(error) });
            isEnd = true;
            break;
        }
    }
    return { items, isEnd };
}

/**
 * 多平台结果**轮转合并**后按 offset/limit 切片。
 *
 * 为什么轮转而不是「按平台成块」：每个平台自己的列表已按相关度排好，
 * 轮转能让第一屏就同时出现几家平台的结果；成块则会让第一屏被某个平台包场。
 * 同一首歌（同名同歌手）跨平台只留第一次出现的那条。
 *
 * @param lists 各平台的有序列表
 * @param keyOf 去重键
 * @param window offset / limit
 * @returns 本页条目与「是否还有更多」
 */
function sliceMergedPage<T>(
    lists: readonly T[][],
    keyOf: (item: T) => string,
    window: ISearchWindow,
    anyListOpen: boolean,
): { items: T[]; hasMore: boolean; nextOffset: number } {
    const merged: T[] = [];
    const seen = new Set<string>();
    const longest = lists.reduce((max, list) => Math.max(max, list.length), 0);
    for (let index = 0; index < longest; index += 1) {
        for (const list of lists) {
            const item = list[index];
            if (!item) {
                continue;
            }
            const key = keyOf(item);
            if (key && seen.has(key)) {
                continue;
            }
            if (key) {
                seen.add(key);
            }
            merged.push(item);
        }
    }
    const page = merged.slice(window.offset, window.offset + window.limit);
    return {
        items: page,
        hasMore: anyListOpen || merged.length > window.offset + page.length,
        nextOffset: window.offset + page.length,
    };
}

/**
 * `search` action：关键词 → 歌曲 / 专辑 / 歌单 / 歌手。
 *
 * 数据源是 MeloDock 自己的**聚合搜索**（平台适配器：tx / wy / kw / kg），
 * 不是 Folia 去连平台 —— 搜索页只是 MeloDock 的另一套 UI。
 *
 * @param params `{ query, kind, offset, limit }`
 * @returns Folia 分页（`{items,hasMore,nextOffset}`）
 */
async function resolveSearch(params: Record<string, unknown>): Promise<unknown> {
    const query = String(params.query ?? params.keyword ?? "").trim();
    const window = searchWindowOf(params);
    const kind = String(params.kind ?? params.type ?? "song") as IFoliaSearchKind;
    if (!query) {
        return { items: [], hasMore: false, nextOffset: window.offset };
    }

    const wanted = Math.min(window.offset + window.limit, SEARCH_WINDOW_MAX);
    const pages = Math.max(1, Math.ceil(wanted / SEARCH_PER_PLATFORM_LIMIT));
    // F 的平台筛选：context.platform 有值时只查那一家，空值维持原来的全平台聚合。
    const wantedPlatform = String(params.platform ?? "").trim();
    const platforms = wantedPlatform
        ? FOLIA_SEARCH_PLATFORMS.filter(platform => platform === wantedPlatform)
        : FOLIA_SEARCH_PLATFORMS;

    if (kind === "artist") {
        // 歌手接口没有分页参数（平台一次给一批），恒单页 —— 否则无限滚动会重复拉同一批
        const lists = await Promise.all(platforms.map(async (platform) => {
            try {
                return await PlatformAdapter.searchArtists(platform, query, SEARCH_PER_PLATFORM_LIMIT);
            } catch (error) {
                logger.logInfo(`[folia] 歌手搜索失败（平台 ${platform}）`, { query, error: String(error) });
                return [] as IRemoteArtistBrief[];
            }
        }));
        const merged = sliceMergedPage(lists, artistDedupeKey, window, false);
        return {
            items: merged.items.map((brief) => toSearchArtistRaw(brief)),
            hasMore: false,
            nextOffset: merged.nextOffset,
        };
    }

    if (kind === "album") {
        const lists: IRemoteAlbumBrief[][] = [];
        let anyOpen = false;
        for (const platform of platforms) {
            const page = await searchAlbumsOnPlatform(platform, query, pages);
            lists.push(page.items);
            anyOpen = anyOpen || !page.isEnd;
        }
        const merged = sliceMergedPage(lists, albumDedupeKey, window, anyOpen);
        return {
            items: merged.items.map((album) => toSearchAlbumRaw(album)),
            hasMore: merged.hasMore,
            nextOffset: merged.nextOffset,
        };
    }

    if (kind === "playlist") {
        const lists: IRemoteSheetBrief[][] = [];
        let anyOpen = false;
        for (const platform of platforms) {
            const page = await searchPlaylistsOnPlatform(platform, query, pages);
            lists.push(page.items);
            anyOpen = anyOpen || !page.isEnd;
        }
        const merged = sliceMergedPage(lists, playlistDedupeKey, window, anyOpen);
        return {
            items: merged.items.map((sheet) => toSearchPlaylistRaw(sheet)),
            hasMore: merged.hasMore,
            nextOffset: merged.nextOffset,
        };
    }

    const lists: IRemoteSong[][] = [];
    let anyOpen = false;
    for (const platform of platforms) {
        const page = await searchSongsOnPlatform(platform, query, pages);
        // 汽水之类只给列表、不能取址的平台不混进可播列表
        lists.push(page.items.filter((song) => isPlayablePlatform(String(song.platform ?? ""))));
        anyOpen = anyOpen || !page.isEnd;
    }
    const merged = sliceMergedPage(lists, songDedupeKey, window, anyOpen);
    rememberRawSongs(merged.items);
    return {
        items: merged.items.map((song) => toSearchSongRaw(song)),
        hasMore: merged.hasMore,
        nextOffset: merged.nextOffset,
    };
}

/** 名字归一化（用于「按名字在同一平台挑歌手」的精确匹配） */
const normalizeArtistName = (value: unknown): string =>
    String(value ?? "").normalize("NFKC").replace(/\s+/g, "").toLocaleLowerCase();

/**
 * 在一个平台上按名字找歌手，优先同名。
 *
 * @param platform 平台
 * @param name 歌手名
 * @returns 解析结果；找不到为 null
 */
async function findArtistOnPlatform(
    platform: SheetPlatform,
    name: string,
): Promise<{ platform: SheetPlatform; id: string; name: string } | null> {
    try {
        const list = await PlatformAdapter.searchArtists(platform, name, 10);
        const wanted = normalizeArtistName(name);
        const hit = (list ?? []).find((item) => normalizeArtistName(item.name) === wanted)
            ?? (list ?? [])[0];
        if (!hit?.id) {
            return null;
        }
        return { platform, id: String(hit.id), name: String(hit.name || name) };
    } catch (error) {
        logger.logInfo(`[folia] 歌手名反查失败（平台 ${platform}）`, { name, error: String(error) });
        return null;
    }
}

/**
 * Folia 歌手 id → 平台 + 平台歌手 id。
 *
 * 两种来源：
 * - `id` 形态：平台搜索结果 / 歌手搜索结果给的真实 id，直接用；
 * - `name` 形态：歌曲行只有歌手名（`IRemoteSong` 没有歌手 id），先在同一平台按名字搜，
 *   搜不到再交给 MeloDock 的跨平台解析（`core/artist.resolveArtist`，tx → kw → wy）。
 *
 * @param raw Folia 传来的歌手 id
 * @returns 平台与平台歌手 id；解析不出来为 null
 */
async function resolveArtistRef(raw: string): Promise<{ platform: SheetPlatform; id: string; name?: string } | null> {
    const parsed = parseArtistRef(String(raw ?? ""));
    if (!parsed) {
        return null;
    }
    if (parsed.platform !== "auto" && parsed.mode === "id") {
        return { platform: parsed.platform, id: parsed.value };
    }
    if (parsed.platform !== "auto") {
        const hit = await findArtistOnPlatform(parsed.platform, parsed.value);
        if (hit) {
            return hit;
        }
    }
    // 动态引入：`core/recommend` 会拉推荐引擎，顶层静态引入会让首屏依赖变重
    const { resolveArtist } = await import("@renderer/core/artist");
    const resolved = await resolveArtist(parsed.value);
    return resolved
        ? { platform: resolved.platform, id: resolved.id, name: resolved.name }
        : null;
}

/**
 * `artist` action：歌手详情 + 热门歌曲 + 专辑。
 *
 * `part` 区分 Folia 的三个调用：
 * - `detail`（默认）：`catalog.getArtistDetail` → `ProviderCollection`（含热门歌曲）；
 * - `songs`：`catalog.getArtistSongs` → 分页歌曲；
 * - `albums`：`catalog.getArtistAlbums` → 分页专辑。
 *
 * @param params `{ id, part, offset, limit }`
 * @returns 对应形状；解析不出歌手时 detail 给 null、分页给空页
 */
async function resolveArtist(params: Record<string, unknown>): Promise<unknown> {
    const rawId = String(params.id ?? "");
    const part = String(params.part ?? "detail");
    const window = searchWindowOf(params);
    const ref = await resolveArtistRef(rawId);
    if (!ref) {
        logger.logInfo("[folia] 歌手 id 解析不出来", { id: rawId });
        return part === "detail" ? null : { items: [], hasMore: false, nextOffset: window.offset };
    }

    if (part === "songs") {
        try {
            const pageNo = Math.floor(window.offset / window.limit) + 1;
            const result = await PlatformAdapter.getArtistSongs(ref.platform, ref.id, pageNo, window.limit);
            const songs = (result?.songs ?? []).filter((song) => isPlayablePlatform(String(song.platform ?? "")));
            rememberRawSongs(songs);
            return {
                items: songs.map((song) => toSearchSongRaw(song)),
                hasMore: Boolean(result?.hasMore),
                nextOffset: window.offset + songs.length,
            };
        } catch (error) {
            logger.logInfo("[folia] 歌手歌曲失败", { id: rawId, error: String(error) });
            return { items: [], hasMore: false, nextOffset: window.offset };
        }
    }

    if (part === "albums") {
        try {
            // 平台接口一次给一批（没有 offset），取到 `offset+limit` 再本地切片
            const cap = Math.min(window.offset + window.limit, SEARCH_WINDOW_MAX);
            const albums = await PlatformAdapter.getArtistAlbums(ref.platform, ref.id, cap);
            const page = albums.slice(window.offset, window.offset + window.limit).map(toArtistAlbumRaw);
            return {
                items: page,
                hasMore: albums.length >= cap,
                nextOffset: window.offset + page.length,
            };
        } catch (error) {
            logger.logInfo("[folia] 歌手专辑失败", { id: rawId, error: String(error) });
            return { items: [], hasMore: false, nextOffset: window.offset };
        }
    }

    try {
        const detail: IRemoteArtist = await PlatformAdapter.getArtistDetail(
            ref.platform,
            ref.id,
            Math.max(window.limit, 50),
        );
        const songs = (detail?.songs ?? []).filter((song) => isPlayablePlatform(String(song.platform ?? "")));
        if (!detail?.name && !songs.length) {
            // 平台明确没有这个歌手：不要编一张空卡片
            logger.logInfo("[folia] 歌手详情为空", { id: rawId, platform: ref.platform, artist: ref.id });
            return null;
        }
        rememberRawSongs(songs);
        return {
            id: rawId,
            name: String(detail.name || ref.name || "未知歌手"),
            type: "artist",
            ...(detail.avatar ? { coverUrl: String(detail.avatar) } : {}),
            ...(detail.description ? { description: String(detail.description) } : {}),
            ...(Number.isFinite(Number(detail.total)) ? { trackCount: Number(detail.total) } : {}),
            ...(Number.isFinite(Number(detail.albumCount)) ? { albumCount: Number(detail.albumCount) } : {}),
            songs: songs.map((song) => toSearchSongRaw(song)),
        };
    } catch (error) {
        logger.logInfo("[folia] 歌手详情失败", { id: rawId, error: String(error) });
        return null;
    }
}

/**
 * 搜索结果的专辑 → 曲目（`albumTracks` 分支）。
 *
 * 平台适配器的 `getAlbumDetail` 一次给全量曲目，这里按 offset/limit 切片。
 *
 * @param params `{ id, offset, limit }`
 * @returns Folia 分页；不是本层 id 形态时 null（交回主进程的 QQ 分支 / 空实现）
 */
async function resolveAlbumTracks(params: Record<string, unknown>): Promise<unknown> {
    const rawId = String(params.id ?? "");
    const ref = parseCollectionRef(rawId, "album");
    if (!ref) {
        return null;
    }
    const window = searchWindowOf(params);
    try {
        const album = await PlatformAdapter.getAlbumDetail(ref.platform, ref.value);
        const songs = (album?.songs ?? []).filter((song) => isPlayablePlatform(String(song.platform ?? "")));
        if (!songs.length) {
            return { items: [], hasMore: false, nextOffset: window.offset };
        }
        rememberRawSongs(songs);
        const page = songs.slice(window.offset, window.offset + window.limit);
        return {
            items: page.map((song) => toSearchSongRaw(song)),
            hasMore: window.offset + page.length < songs.length,
            nextOffset: window.offset + page.length,
        };
    } catch (error) {
        logger.logInfo("[folia] 专辑曲目失败", { id: rawId, error: String(error) });
        return { items: [], hasMore: false, nextOffset: window.offset };
    }
}

/**
 * 探索页的榜单 → 曲目（`playlistTracks` 里的 `toplist:` 前缀）。
 *
 * 榜单 id 与歌单 id 是两套编号（网易云例外），所以**不能**拼歌单链接走 `parseSheet` ——
 * 必须用 `PlatformAdapter.getToplistDetail(platform, id)`。适配器失败时返回空歌单
 * （不抛错），这里再兜一层：点开一张挂掉的榜单只看到空列表，不整页报错。
 *
 * @param params `{ id, offset, limit }`
 * @returns Folia 分页；不是 `toplist:` 形态时 null（交给后面的歌单分支）
 */
async function resolveToplistTracks(params: Record<string, unknown>): Promise<unknown> {
    const rawId = String(params.id ?? "");
    const ref = parseToplistRef(rawId);
    if (!ref) {
        return null;
    }
    const window = searchWindowOf(params);
    try {
        const sheet = await PlatformAdapter.getToplistDetail(ref.platform, ref.value);
        const songs = (sheet?.songs ?? []).filter((song) => isPlayablePlatform(String(song.platform ?? "")));
        if (!songs.length) {
            return { items: [], hasMore: false, nextOffset: window.offset };
        }
        rememberRawSongs(songs);
        const page = songs.slice(window.offset, window.offset + window.limit);
        return {
            items: page.map((song) => toSearchSongRaw(song)),
            hasMore: window.offset + page.length < songs.length,
            nextOffset: window.offset + page.length,
        };
    } catch (error) {
        logger.logInfo("[folia] 榜单曲目失败", { id: rawId, error: String(error) });
        return { items: [], hasMore: false, nextOffset: window.offset };
    }
}

/**
 * 平台歌单 → 曲目（按「平台 + 平台侧歌单 id」直接取，不拼链接）。
 *
 * 给**没有可拼接分享链接**的平台用（波点 `parseSheet` 恒 `WJ-2004`）。
 * 走渲染层桥的 `getSheetDetail`（主进程 `performGetSheetDetail` → 适配器
 * `getSheetDetail`），失败时回空页，不抛错。
 *
 * @param platform 平台 key
 * @param sheetId 平台侧歌单 id
 * @param window 分页窗口
 * @returns Folia 分页
 */
async function resolveDirectPlaylistTracks(
    platform: SheetPlatform,
    sheetId: string,
    window: ISearchWindow,
): Promise<unknown> {
    try {
        const sheet = await PlatformAdapter.getSheetDetail(platform, sheetId);
        const songs = (sheet?.songs ?? []).filter((song) =>
            isPlayablePlatform(String(song.platform ?? "")),
        );
        rememberRawSongs(songs);
        const page = songs.slice(window.offset, window.offset + window.limit);
        return {
            items: page.map((song) => toSearchSongRaw(song)),
            hasMore: window.offset + page.length < songs.length,
            nextOffset: window.offset + page.length,
        };
    } catch (error) {
        logger.logInfo("[folia] 歌单曲目失败（直取）", {
            platform,
            sheetId,
            error: String(error),
        });
        return { items: [], hasMore: false, nextOffset: window.offset };
    }
}

/**
 * 搜索结果的歌单 → 曲目（`playlistTracks` 分支）。
 *
 * 用 MeloDock 已有的「平台 + 远端 id → 标准链接 → `parseSheet`」链路，
 * 与订阅同步用的是同一套拼接（`sheet-url.buildSheetUrl`），不另写一份。
 *
 * @param params `{ id, offset, limit }`
 * @returns Folia 分页；不是本层 id 形态时 null
 */
async function resolveSearchPlaylistTracks(params: Record<string, unknown>): Promise<unknown> {
    const rawId = String(params.id ?? "");
    const ref = parseCollectionRef(rawId, "playlist");
    if (!ref) {
        return null;
    }
    const window = searchWindowOf(params);
    const url = buildSheetUrl(ref.platform, ref.value);
    /**
     * 走「直取」而不是「拼链接再解析」的三种情况：
     * 1. 平台拼不出分享链接（波点的 `parseSheet` 恒 `WJ-2004`）；
     * 2. `scene-`（汽水推荐场景）：不是真实歌单，要按 FM 频道取歌；
     * 3. `discover-`（波点「为你推荐」）：要回到 `ai_playlist_detail { index }` 取歌。
     *
     * 这两种虚拟 id 都**不能被当成链接拼**（拼出来必然打不开），所以必须直取。
     */
    if (!url || ref.value.startsWith("scene-") || ref.value.startsWith("discover-")) {
        return resolveDirectPlaylistTracks(ref.platform, ref.value, window);
    }
    try {
        const parsed = await PlatformAdapter.parseSheet(url);
        const songs = parsed?.kind === "sheet"
            ? parsed.sheet.songs.filter((song) => isPlayablePlatform(String(song.platform ?? "")))
            : [];
        rememberRawSongs(songs);
        const page = songs.slice(window.offset, window.offset + window.limit);
        return {
            items: page.map((song) => toSearchSongRaw(song)),
            hasMore: window.offset + page.length < songs.length,
            nextOffset: window.offset + page.length,
        };
    } catch (error) {
        logger.logInfo("[folia] 歌单曲目失败", { id: rawId, error: String(error) });
        return { items: [], hasMore: false, nextOffset: window.offset };
    }
}

/** 单曲详情：Folia 播放前会拿它校验队列项 */
async function resolveSong(params: Record<string, unknown>): Promise<unknown> {
    const id = String(params.id ?? "");
    // 与取址共用同一套补池逻辑：页面重载后池是空的，只查池会让队列项「不存在」，
    // Folia 于是跳过这首歌（表现为点歌没反应）。
    const song = await findSongForStream(id);
    if (!song) {
        return null;
    }
    const withoutPrefix = id.startsWith(SHEET_PREFIX) ? id.slice(SHEET_PREFIX.length) : id;
    const sheetId = withoutPrefix.split("/song/")[0] ?? "";
    const sheetTitle =
        sheetId === "daily"
            ? "每日推荐"
            : sheetId === "shuffle"
                ? "刷歌 / 私人 FM"
                : (getAllSheets().find((item) => item.id === sheetId)?.title ?? "");
    return toSongRaw(sheetId, sheetTitle, song);
}

/**
 * 播放地址：把 Folia 的播放请求转成**主进程同源代理地址**。
 *
 * ## 为什么不让 Folia 直接播平台直链
 *
 * 平台 CDN（网易云 / QQ / 酷狗）的音频地址带 Referer 校验、CORS 限制，有些还要求
 * 特定 Cookie；Folia 的 webview 直连会被拦掉，表现为「点了歌没声音」。所以统一由
 * 主进程代取字节流，Folia 播 `http://127.0.0.1:<port>/melo/audio/<id>`（同源）。
 *
 * ## 这里会顺手把播放交给宿主
 *
 * 资料库的点播走 `createLibraryPlaybackPort`（回传 `/melo/play`），但**探索页的歌曲**
 * 走 Folia 自己的 `onPlaySong`：它向 provider 要地址后由 Folia 自己播。宿主模式下
 * Folia 的音频是关掉的（`playbackAudioEnabled = !isMeloHosted()`），于是「Folia 不响、
 * 宿主也不知道要播」—— 用户看到的就是「点了最近播放里的歌、播放页空白」。
 *
 * 所以取址这一下顺手发起宿主播放（声音仍然只有 MD 的 trackPlayer 一份），Folia 拿到
 * 代理地址后自己的播放状态照常往前走。
 *
 * ## 不在这里暂停 MD
 *
 * 宿主播放页（`?melo=player`）的声音只来自 MeloDock，Folia 只负责画面；这里只回答
 * 「这首歌有没有可播地址」，绝不能因为一次探测请求就把宿主的 trackPlayer 停掉
 * （那会表现为「Folia 响、MD 反而停」）。真正的播放动作由 `/melo/play` 回传宿主执行。
 */
async function resolveAudioSource(params: Record<string, unknown>): Promise<unknown> {
    const id = String(params.id ?? "");
    if (!id) {
        return null;
    }
    // 探索页这类「Folia 自播」入口不会回传 /melo/play，只能在这里让宿主接住播放。
    void requestHostPlaybackForAudioSource(id);
    // 真实取址交给主进程：见 handleAudioProxy 的说明。
    return { url: `/melo/audio/${encodeURIComponent(id)}` };
}

/**
 * 电台歌 → 池条目（{@link VIRTUAL_SHEET_LOADERS} 的 `radio` 用）。
 *
 * `loadAccountFeed({ kind: "radio" })` 的 `items` 是平台歌曲摘要（`IRemoteSong`），
 * 字段与 `IMusic.IMusicItem` 同构，但要显式转成**最小完整对象**：
 * 池里的条目会被音源脚本读 `$` / `url` 等字段，半截对象会让脚本崩在
 * `reading 'code'`（2026-11-16 实测）。
 *
 * @returns 可用于重建队列条目的歌曲；未登录 / 没有 radio 时为空数组
 */
async function loadRadioSongsForPool(): Promise<IMusic.IMusicItem[]> {
    const page = await loadAccountFeed({ kind: "radio", limit: 100 }).catch(
        () => null as IMergedAccountFeedPage | null,
    );
    if (!page?.available || page.itemType !== "song") {
        return [];
    }
    return (page.items as IRemoteSong[])
        .filter((song) => Boolean(song?.id && song.platform && isPlayablePlatform(String(song.platform))))
        .map((song) => ({
            platform: String(song.platform),
            id: String(song.id),
            title: String(song.title ?? "").trim() || "未知歌曲",
            artist: String(song.artist ?? ""),
            duration: Number(song.duration) || 0,
            ...(song.artwork ? { artwork: String(song.artwork) } : {}),
        }));
}

/**
 * 虚拟歌单（不对应任何真实 sheet）的曲目来源。
 *
 * 推荐页的歌 id 可能带 `sheet:daily/song/...` / `sheet:radio/song/...` 这类外壳，
 * 去 `getSheetSongsForMerge` 里找永远是空 —— 池一旦丢失，这些歌就再也取不到地址。
 */
const VIRTUAL_SHEET_LOADERS: Record<string, () => Promise<IMusic.IMusicItem[]>> = {
    daily: async () => (await loadDailyShared()).songs ?? [],
    // 「刷歌」仍走本地推荐引擎（与首页刷歌同源，Folia 的 shuffle 页用）。
    // 走合流版本：同一时刻资料库快照也会要一批，两边共享同一轮计算。
    shuffle: async () => (await loadShuffleShared(60)).songs ?? [],
    // 私人 FM 与首页「电台」同源：Folia 重载后按 `sheet:radio/song/<platform>::<id>` 回查
    radio: loadRadioSongsForPool,
};

/** 把一批歌写进池（只填，不覆盖已有条目：池里那条可能是更完整的水合结果） */
const fillPool = (sheetId: string, songs: readonly IMusic.IMusicItem[]): void => {
    for (const song of songs) {
        if (!song || !song.id) {
            continue;
        }
        const key = songIdOf(sheetId, song);
        if (!songPool.has(key)) {
            songPool.set(key, song);
        }
    }
};

/**
 * 按快照 id 找回**完整**歌曲对象。
 *
 * 池只在 `playlistTracks` / `daily` / `personalFm` 时填充；Folia 页面重载后队列里仍是
 * 旧 id，池却是空的。所以池未命中时要回源重建一次（真实歌单走 `getSheetSongsForMerge`，
 * 虚拟歌单走 {@link VIRTUAL_SHEET_LOADERS}）。
 *
 * ⚠️ 不要退化成 `{ platform, id, title: "" }` 这种半截对象：音源脚本会去读
 * `song.url` / `song.$` 之类的字段，拿到 undefined 后在脚本里崩成
 * `Cannot read properties of undefined (reading 'code')`（2026-11-16 实测），
 * 表现为「Folia 点歌没声音、日志里一堆音源错误」。
 *
 * 资料库点播回传（`sheet:<sheet>/song/<platform>::<id>`）也走这里重建队列条目 ——
 * 见 `core/folia/play-queue.ts`。
 *
 * @param id 快照 id（`sheet:<sheet>/song/<platform>::<id>`）
 * @returns 完整歌曲；池与歌单都找不到时 `null`
 */
export async function findSongForStream(id: string): Promise<IMusic.IMusicItem | null> {
    /**
     * 本地曲库（`local::<MD5>`）：条目就在渲染进程的 `localMusicListStore`，
     * 取址是本机文件（`$$cacheFile` 走 `melodock-cache://`，普通文件走 `file://`）。
     *
     * **必须放在池与 raw 分支之前**：`local::` 拆开是「平台 = local」，那条分支会去
     * 主进程要一个不存在的平台，最后造出**没有 url** 的半截条目 ——
     * 本地插件取址只读 `musicItem.url`，结果就是「点了本地歌没声音」。
     */
    if (id.startsWith("local::")) {
        const md5 = id.slice("local::".length);
        const songs = localMusicListStore.getValue() ?? [];
        if (!songs.some((item) => item.id === md5)) {
            return null;
        }
        // 返回条目自带 url（`.mdc` 的缓存协议由 localPlayUrlOf 兜底改写）
        return findLocalPlayItem(songs, id, {
            fileUrl: (filePath: string) => fsUtil?.addFileScheme?.(filePath) ?? filePath,
        });
    }

    const pooled = songPool.get(id);
    if (pooled) {
        return pooled;
    }

    // 搜索 / 歌手页 / 专辑页回传的是 raw id（`<platform>::<songId>`），在 raw 池里
    const rawPooled = rawSongPool.get(id);
    if (rawPooled) {
        return rawPooled;
    }

    const match = /^sheet:(.+?)\/song\/([^:]+)::(.+)$/.exec(id);
    if (!match) {
        return null;
    }
    const [, sheetId] = match;
    if (!sheetId) {
        return null;
    }
    try {
        const loader = VIRTUAL_SHEET_LOADERS[sheetId];
        const songs = loader
            ? await loader()
            : ((await getSheetSongsForMerge([sheetId]))[0]?.songs ?? []);
        // 整批先入池：`shuffle` 每次重算出的歌可能不同，但同批里其它歌下次就不必再算了
        fillPool(sheetId, songs);
        return songPool.get(id) ?? null;
    } catch (error) {
        logger.logError(`[folia] 重建歌曲池失败：${sheetId}`, error as Error);
        return null;
    }
}

/**
 * raw provider id（`tx::<songmid>` 等）→ 播放条目。
 *
 * ## 为什么必须问主进程
 *
 * raw id 的标题 / 歌手 / 封面只在**主进程**的 QQ 歌曲池（`provider-qq.ts`）；
 * 渲染层的池只存 `sheet:` 外壳的条目。音频代理收到 raw id 时如果直接放弃，
 * `/melo/audio/<id>` 就只能是 404 —— Folia 侧表现为「这首点了没声音」，
 * 而宿主其实已经能播（队列条目由 `play-queue.ts` 走 IPC 补全过）。
 *
 * ## 为什么复用 `toPlayItem`
 *
 * 队列条目与取址条目必须是**同一种**构造：两处各写一份，迟早出现
 * 「点播能播、代理取不到址」的分叉（2026-11-17 实测过这个分叉）。
 *
 * @param id raw 歌曲 id（`<platform>::<id>`）
 * @returns 播放条目；不是 raw 形态、或主进程查不到时为 null
 */
async function findRawProviderSong(id: string): Promise<IMusic.IMusicItem | null> {
    if (!splitRawId(id)) {
        return null;
    }
    // 搜索 / 歌手页 / 专辑页刚取回来的条目就在本地池里，先看它（省一次 IPC）
    const pooled = rawSongPool.get(id);
    if (pooled) {
        return pooled;
    }
    const bridge = window["@main/folia"];
    if (!bridge?.resolveSongs) {
        return null;
    }
    try {
        const answers = await bridge.resolveSongs([id]);
        const raw = answers.find((item) => (item as IFoliaSongRaw | null)?.id === id) as
            | IFoliaSongRaw
            | undefined;
        return raw ? toPlayItem(raw) : null;
    } catch (error) {
        logger.logError(`[folia] raw id 补详情失败：${id}`, error as Error);
        return null;
    }
}

/**
 * 「同一串取址请求」的窗口。
 *
 * Folia 起播后会为队列里的后几首预取地址（`prefetchNearbySongs`），这些请求和
 * 「用户点的那一首」在同一个短窗口里到达。窗口内只认**第一次**取址，否则会出现
 * 「点了第一首、响的却是第三首」。
 */
const HOST_PLAY_BURST_MS = 2500;

/** 共享状态键（与歌曲池同理：HMR / 多入口会有多份模块实例） */
const HOST_PLAY_BURST_KEY = "__meloFoliaHostPlayBurst";

interface IHostPlayBurst {
    /** 上一次触发宿主播放的时间戳（0 表示还没触发过） */
    at: number;
    /** 触发过的那首歌（日志 / 排查用） */
    id: string;
}

const sharedBurst = (globalThis as Record<string, unknown>)[HOST_PLAY_BURST_KEY];

const hostPlayBurst: IHostPlayBurst =
    sharedBurst && typeof sharedBurst === "object" ? (sharedBurst as IHostPlayBurst) : { at: 0, id: "" };

(globalThis as Record<string, unknown>)[HOST_PLAY_BURST_KEY] = hostPlayBurst;

/**
 * 把「Folia 自播」的这首歌交给宿主播放。
 *
 * 探索页（最近播放 / 再听一次 / 平台 section）走 Folia 应用自己的 `onPlaySong`，
 * 不会回传 `/melo/play`；宿主模式下 Folia 的音频又是关掉的（见 {@link resolveAudioSource}
 * 的说明）。所以取址时由这里发起一次宿主播放 —— 声音只有 MD 一份，Folia 继续画界面。
 *
 * 三重防抖：
 * 1. **同一串取址只认第一首**（{@link HOST_PLAY_BURST_MS}）：预取不会把宿主切走；
 * 2. **已经在播这首歌就不再下发**：用户重复点同一首、或播放页重开时 Folia 会再取一次址；
 * 3. **解析不出来就什么都不做**：不构造半截条目（见 `play-queue.ts` 的说明）。
 *
 * @param id Folia 侧的歌曲 id（`tx::<mid>` / `sheet:...`）
 */
async function requestHostPlaybackForAudioSource(id: string): Promise<void> {
    const now = Date.now();
    if (now - hostPlayBurst.at < HOST_PLAY_BURST_MS) {
        return;
    }
    hostPlayBurst.at = now;
    hostPlayBurst.id = id;

    const song = (await findSongForStream(id)) ?? (await findRawProviderSong(id));
    if (!song) {
        logger.logInfo(`[folia] 取址时没有可播条目，跳过宿主播放：${id}`);
        return;
    }

    /**
     * 动态引入：`track-player` 顶层会拉 `media-source` / `lx-runtime`，和本模块
     * （它被 `mode-view` 在首屏引入）静态互引会成环。
     */
    const [{ default: trackPlayer }, { PlayerState }] = await Promise.all([
        import("@renderer/core/track-player"),
        import("@/common/constant"),
    ]);
    const current = trackPlayer.currentMusic;
    if (
        current?.platform === song.platform &&
        current?.id === song.id &&
        trackPlayer.playerState === PlayerState.Playing
    ) {
        return;
    }

    logger.logInfo(`[folia] 探索页取址 → 宿主播放：${song.title}`);
    void trackPlayer.playMusicWithReplaceQueue([song], song, { source: "folia" });
}

/**
 * 取址档位：跟 MeloDock 自己播放时的档位保持一致。
 *
 * 不能硬编码 `"high"`：用户偏好可能是 `standard`（省流量）或 `super`（无损）。
 * 用户在 MD 里能播的歌，到 Folia 里因为档位不同而取不到地址，会表现成
 * 「Folia 资料库里的歌点了不播」，但同一个 MD 播放页却正常。
 *
 * @returns 用户当前档位（无偏好时用设置的默认档位）
 */
async function playbackQuality(): Promise<IMusic.IQualityKey> {
    const [{ getUserPreference }, { default: AppConfig }] = await Promise.all([
        import("@renderer/utils/user-perference"),
        import("@shared/app-config/renderer"),
    ]);
    return getUserPreference("currentQuality") || AppConfig.getConfig("playMusic.defaultQuality");
}

/**
 * 内部取址：主进程的音频代理问这里要**平台真实地址**。
 *
 * Folia 不会直接看到这个地址，它只播代理 URL；这里返回的字符串仅用于主进程
 * `fetch` 上游字节。
 *
 * 三个选项各有原因：
 * - `skipPlaybackCache`：命中播放缓存时 `fetch` 会返回 `melodock-cache://` 自定义协议，
 *   主进程的 Node fetch 解析不了（会变成「代理 502」）；
 * - `preserveMetaOnFailure`：Folia 点歌失败不该落 MD 的「播放失败」库、也不该弹
 *   「所有音源均无法播放」的 Toast —— 那个 Toast 属于宿主的播放页，用户在 Folia 里
 *   看不到自己的操作和这条提示的因果关系；
 * - 只接受 `http(s)`：自定义协议（本地缓存 / blob）主进程取不了，按「没有音源」处理。
 */
async function resolveStreamUrl(params: Record<string, unknown>): Promise<unknown> {
    const id = String(params.id ?? "");
    if (!id) {
        return null;
    }
    /**
     * 两条来源都要问：
     * - `sheet:<sheet>/song/<platform>::<id>`：渲染层池 / 回源重建（老路径）；
     * - `tx::<songmid>`：主进程 QQ 歌曲池（见 {@link findRawProviderSong}）。
     * 少了第二条，资料库点播的 raw id 在代理这里就取不到字节（404）。
     */
    const song = (await findSongForStream(id)) ?? (await findRawProviderSong(id));
    if (!song) {
        logger.logInfo(`[folia] 取址跳过：池与歌单里都没有 ${id}`);
        return null;
    }
    // 动态引入：media-source 顶层引入会拉 track-player / lx-runtime，形成循环依赖。
    const { default: mediaSourceService } = await import("@renderer/core/media-source/singleton");
    const result = await mediaSourceService.fetch(song, await playbackQuality(), {
        skipPlaybackCache: true,
        preserveMetaOnFailure: true,
    });
    const url = result?.mediaSource?.url ?? null;
    if (!url || !/^https?:\/\//i.test(url)) {
        logger.logInfo("[folia] 取址结果不是 http 地址，按无音源处理", { id, url });
        return null;
    }
    return url;
}

/** 手动刷新的返回形状（F 侧据此提示「已刷新 / 太频繁，还剩 N 秒」） */
export interface IFoliaRefreshResult {
    /** 本次刷新是否被受理 */
    ok: boolean;
    /** 是否因为太频繁被节流 */
    throttled: boolean;
    /** 距离下次可刷新还剩多少毫秒（`0` = 现在就可以） */
    retryAfterMs: number;
}

/**
 * 计算一次「手动刷新」的结果（**只做节流记账，不发任何平台请求**）。
 *
 * ## 为什么这里不再自己计时
 *
 * 60 秒窗口**只能有一份**：F 资料库的刷新按钮走 HTTP `POST /melo/provider/refresh`，
 * MD 首页的刷新按钮走 IPC，两边如果各记一份，用户「先点首页、再点资料库」就能在
 * 一分钟内打出两轮平台请求 —— 正是这个冷却想规避的风控场景。所以权威计时留在主进程
 * （`main/folia/provider-api.ts` 的 `requestManualPlatformRefresh`），这里只转调。
 *
 * 正常情况下这条分支**不会被执行**：主进程在把请求交给渲染层之前就答完了 `refresh`
 * （见 `resolveProviderPayload`）。留着它是为了「万一哪天有人把 refresh 下放到渲染层」
 * 时不会悄悄分裂出第二份计时。
 *
 * @returns 节流结果；没有桥（单测 / 非 Electron 预览）时不做限制
 */
export async function resolveManualRefresh(): Promise<IFoliaRefreshResult> {
    const manualRefresh = window?.["@main/folia"]?.manualRefresh;
    if (typeof manualRefresh !== "function") {
        logger.logInfo("[folia] 没有 manualRefresh 桥，refresh 不做限制（非 Electron 环境）");
        return { ok: true, throttled: false, retryAfterMs: 0 };
    }
    try {
        return await manualRefresh();
    } catch (error) {
        // 桥失效不能把刷新按钮变砖：记账失败按「受理」处理，真正的取数由调用方决定
        logger.logError("[folia] manualRefresh 桥调用失败，按受理处理", error as Error);
        return { ok: true, throttled: false, retryAfterMs: 0 };
    }
}

/**
 * 当前正在播放的这首歌（`trackPlayer` 只能动态引入，见 {@link requestHostPlaybackForAudioSource}）。
 *
 * @returns 宿主此刻在播的歌；没有则为 null
 */
async function currentHostSong(): Promise<IMusic.IMusicItem | null> {
    const { default: trackPlayer } = await import("@renderer/core/track-player");
    return trackPlayer.currentMusic ?? null;
}

/**
 * 当前这首歌在宿主「我喜欢」里的状态。
 *
 * ♥️ 的**实心 / 空心**由宿主回答：种子曲库在 Folia 侧，收藏表在 MeloDock 侧，
 * Folia 自己判断永远是「未收藏」，点了也看不出变化。
 *
 * @returns `{ songId, liked }`；没有在播的歌时 `liked` 为 false
 */
async function resolveFavoriteState(): Promise<{ songId: string; liked: boolean }> {
    const song = await currentHostSong();
    if (!song) {
        return { songId: "", liked: false };
    }
    return { songId: String(song.id ?? ""), liked: isFavoriteMusic(song) };
}

/**
 * 切换当前播放这首歌在宿主「我喜欢」里的收藏。
 *
 * 这是 Folia 播放页 ♥️ 的唯一落点（`/melo/command {name:"favorite"}` 转成一次
 * provider 请求）。之所以走「请求 → 回答」而不是单向命令：按钮状态需要宿主回答的
 * 结果，单向命令只能让 Folia 猜，猜错就要等下一次换歌才修正。
 *
 * 写库是异步的（IndexedDB 事务），所以必须 `await` 完再回报状态，
 * 否则 Folia 拿到的会是写入前的旧值。
 *
 * @returns `{ ok, liked }`；失败时 `ok:false` 且 `liked` 保持切换前的值
 */
async function toggleFavorite(): Promise<{ ok: boolean; liked: boolean }> {
    const song = await currentHostSong();
    if (!song) {
        return { ok: false, liked: false };
    }
    const wasLiked = isFavoriteMusic(song);
    try {
        if (wasLiked) {
            await removeMusicFromFavorite(song);
        } else {
            await addMusicToFavorite(song);
        }
        logger.logInfo(`[folia] 收藏切换：${song.title} → ${wasLiked ? "取消" : "收藏"}`);
        return { ok: true, liked: !wasLiked };
    } catch (error) {
        logger.logError("[folia] 收藏切换失败", error as Error);
        return { ok: false, liked: wasLiked };
    }
}

/**
 * 一个 action 的答案。
 *
 * @param action 接口名
 * @param params 参数
 * @returns 数据；没实现的 action 返回 null（主进程会落空形状）
 */
async function resolveProviderAction(
    action: string,
    params: Record<string, unknown>,
): Promise<unknown> {
    switch (action) {
        case "accounts":
            // B1：已登录平台清单 + 头像（只由渲染层的 PlatformAuth 回答）
            return resolveAccounts();
        case "playlists":
            return resolvePlaylists(params);
        case "albums":
            // 收藏的专辑：账号聚合器（wy / tx / kg）——主进程会再与 QQ primary 按名字合并
            return resolveAccountAlbums(params);
        case "accountAlbums": {
            // 账号「收藏的专辑」的**原始形状**（不转 Folia raw），给需要自渲染的调用方
            const page = await loadAccountAlbums({
                platform: String(params.platform ?? ""),
                limit: Number(params.limit),
            });
            return page;
        }
        case "refresh":
            // 手动刷新：转调主进程那份唯一的 60 秒记账，**不发平台请求**（见 resolveManualRefresh）
            return resolveManualRefresh();
        case "playlistTracks": {
            // 探索页的榜单是 `toplist:<platform>:<id>`（走 getToplistDetail，不能拼歌单链接）；
            // 搜索结果的歌单是 `playlist:<platform>:<id>`；本地歌单是 `sheet:<id>`。
            // 只走本层能识别的那几种，认不出来再交给原来的本地歌单逻辑。
            const fromToplist = await resolveToplistTracks(params);
            if (fromToplist) {
                return fromToplist;
            }
            const fromSearch = await resolveSearchPlaylistTracks(params);
            return fromSearch ?? resolvePlaylistTracks(params);
        }
        case "albumTracks":
            // 搜索结果 / 歌手页的专辑是 `album:<platform>:<id>`
            return resolveAlbumTracks(params);
        case "search":
            return resolveSearch(params);
        case "artist":
            return resolveArtist(params);
        case "daily":
            // B1：认 params.platform（空值 = 原来的全平台聚合）
            return resolveDaily(params);
        case "accountFeed": {
            // 账号 5 分类：由聚合器按 kind 跨平台取数（wy/tx/kg），先把歌曲记进 raw 池
            const page = await loadAccountFeed({
                platform: String(params.platform ?? ""),
                kind: String(params.kind ?? ""),
                limit: Number(params.limit),
            });
            if (page.itemType === "song") {
                rememberRawSongs(page.items as IRemoteSong[]);
            }
            return page;
        }
        case "personalFm":
            // 私人 FM 与首页「电台」同源（账号 `radio`），并做跨请求去重
            return resolvePersonalFm(params);
        case "recommendedPlaylists":
            // 推荐页的歌单网格：账号 5 分类的 `featured`
            return resolveRecommendedPlaylists(params);
        case "explore":
            // 探索页：`radio` + 热歌 / 新歌 + `featured`（渲染层独占，见函数注释）
            return resolveExplore(params);
        case "audioSource":
            return resolveAudioSource(params);
        case "lyrics": {
            /**
             * 歌词与曲目信息都能当「起播信号」用，这里只用它来让宿主接管播放。
             *
             * 为什么不能只看 `audioSource`：Folia 会把它拿到的地址缓存起来
             * （`prefetchService` 的 `updatePrefetchedAudioUrl`），**同一首歌第二次起播**
             * 不再请求地址 —— 那时宿主就永远收不到信号（用户切到下一首、或再点一次
             * 上一首都会「没声音」）。而歌词每次起播都会重新取，且当前歌的歌词请求
             * 排在这一串的第一个，正好和 {@link requestHostPlaybackForAudioSource} 的
             * burst 去抖对齐：一串里只认第一首。
             */
            void requestHostPlaybackForAudioSource(String(params.id ?? ""));
            return null;
        }
        case "streamUrl":
            // 内部 action：主进程的音频代理要平台真实地址（不暴露给 Folia 页面）。
            return resolveStreamUrl(params);
        case "favoriteState":
            // 播放页 ♥️ 的当前状态（实心 / 空心），由宿主的「我喜欢」回答
            return resolveFavoriteState();
        case "toggleFavorite":
            // 播放页 ♥️ 的点击：写宿主的「我喜欢」并回报结果
            return toggleFavorite();
        case "song":
            return resolveSong(params);
        case "local": {
            /**
             * 本地曲库（本地同步第 1 步：**只出列表**）。
             *
             * 数据源是 `localMusicListStore`（文件监听器写入的已补全条目，
             * 含 `$$localPath` 与 `$$cacheFile`）。排序 / 分页 / 映射全在
             * `provider-local.ts` 的纯函数里，这里只负责取全量与传参。
             *
             * 每条 raw 都带 `folderName`（由 `provider-local.ts` 的
             * `localStorageFolderName` 算：`$$cacheFile` → 「缓存」，其余取
             * `$$localPath` 的父目录名，如 `F:\Music\a.mp3` → `Music`），
             * Folia 本地页的「文件夹」分类直接按它分组。
             *
             * 播放解析（`local::` 怎么取址）见 {@link findSongForStream} 顶部的本地分支。
             */
            const allLocalSongs = localMusicListStore.getValue() ?? [];
            const { items, hasMore, nextOffset } = pageLocalSongs(
                allLocalSongs,
                Number(params.offset ?? 0),
                params.limit === undefined ? LOCAL_PAGE_LIMIT : Number(params.limit),
            );
            logger.logInfo(`[folia] provider local → 本地曲库`, {
                offset: Number(params.offset ?? 0),
                size: items.length,
                hasMore,
                // 曲库总量：`size` 为 0 而这里也 0 时，说明宿主侧曲库本身是空的
                // （文件监听器还没灌完 / 用户没导入过），不是分页或映射的问题。
                total: allLocalSongs.length,
            });
            return { items, hasMore, nextOffset };
        }
        default:
            return null;
    }
}

/**
 * 是否已经挂上「主进程取数请求」的监听。
 *
 * 监听是**应用级**的：见 {@link setupFoliaProviderSource}。这里用模块级标记保证
 * 只挂一次（启动时 `bootstrap` 挂，`mode-view` 再调也不会叠第二份）。
 */
let providerRequestBound = false;

/**
 * 慢应答的记账阈值（毫秒）。
 *
 * 超过它就打一行「应答耗时」日志：毫秒级的本地读不会刷屏，而「打了平台接口」的
 * action 一定能被看见 —— 缺陷 A 的下一轮真机复验靠这行日志区分
 * 「没应答」与「答得太晚」。
 */
const SLOW_ANSWER_LOG_MS = 3_000;

/**
 * 订阅主进程的取数请求（`/melo/provider/*` 的应答者）。
 *
 * ## 为什么在启动时就挂（而不是等 Folia 模式挂载）
 *
 * 主进程的 `FoliaProviderBridge` 把请求 `webContents.send` 给主窗口，**超时**
 * （按 action 分类：本地读 8 秒、要打平台的 45 秒，见 `main/folia/provider-timeout.ts`）
 * 收不到回答就按「没有数据」返回空结构。Folia 页面（`<webview>`，本地 HTTP 托管）
 * 一挂载就会问 `/melo/provider/local`。如果监听还没挂上，这一次请求会
 * 空转到超时后拿到一个**合法的空页** —— 而 Folia 会把这份空数组记进会话缓存，
 * 于是「本地歌曲」页签整场都是空态（用户看到的是「始终空」）。
 *
 * 所以监听挪到 `document/bootstrap.ts`：应用一起来就能应答，与用户何时点开
 * 资料库无关。`mode-view` 里那次调用保留（幂等，不会重复挂）。
 *
 * ## 为什么不再随 mode-view 卸载解绑
 *
 * 数据全部来自 store / IndexedDB 的**读取时快照**，不持有任何组件闭包，
 * 长期挂着没有内存或陈旧数据问题；反过来，解绑会重新引入上面那个空转窗口。
 *
 * @returns 取消订阅（**应用级监听不提供解绑**：返回空函数，调用方可以照旧当清理函数用）
 */
export function setupFoliaProviderSource(): () => void {
    const bridge = window["@main/folia"];
    if (!bridge?.onProviderRequest || !bridge?.respondProvider) {
        return () => undefined;
    }
    if (providerRequestBound) {
        return () => undefined;
    }
    providerRequestBound = true;

    bridge.onProviderRequest((payload) => {
        const request = (payload ?? {}) as { id?: string; action?: string; params?: Record<string, unknown> };
        const id = String(request.id ?? "");
        if (!id) {
            return;
        }
        const action = String(request.action ?? "");
        const params = request.params ?? {};
        /**
         * 记一下耗时。
         *
         * 缺陷 A（「推荐 / 探索 / 账号 / 搜索页全空」）的排查卡在**分不清**「没应答」
         * 与「答得太晚」上：主进程 45 秒超时后按空数据回，日志里看不出区别。
         * 超过 3 秒就记一行（毫秒级读不刷屏），下次真机复验可以直接对上
         * 「这个 action 到底跑了多久、答案有没有回来」。
         */
        const startedAt = Date.now();
        const answer = (data: unknown): void => {
            const elapsed = Date.now() - startedAt;
            if (elapsed >= SLOW_ANSWER_LOG_MS) {
                logger.logInfo(`[folia] provider ${action} 应答耗时 ${elapsed}ms`, {
                    params,
                    hasData: data !== null && data !== undefined,
                });
            }
            bridge.respondProvider({ id, data });
        };
        void resolveProviderAction(action, params)
            .then(answer)
            .catch((error: unknown) => {
                logger.logError(`[folia] provider 取数失败：${action}`, error as Error);
                answer(null);
            });
    });

    return () => undefined;
}


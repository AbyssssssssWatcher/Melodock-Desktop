/**
 * @file platform-adapter/main/adapters/bodian.ts
 * @description
 * 波点音乐适配器（1.2.0 第一批接入）。
 *
 * ## 能力范围（**只有这些，不要凭空补**）
 *
 * | 能力 | 实现 | 数据来源 |
 * | --- | --- | --- |
 * | `search` | ✅ | 包 `search`（`resultList` + `bodianPagination`） |
 * | `getSheetDetail` | ✅ | 包 `playlist_detail` + `playlist_tracks`（`source` 4 = 公开 / 收藏；4 为空时用 5 = 自建） |
 * | `getLikedSongs` | ✅ | 包 `liked_songs`（**直接带元数据**，最好做的一家） |
 * | `setSongLiked` | ✅ | 包 `like_song`（系统红心歌单） |
 * | `getArtistDetail` / `getArtistSongs` / `getArtistAlbums` | ✅ | 包 `artist_detail` / `artist_songs` / `artist_albums` |
 * | `getAccountFeed` | ✅ **全 5 分类中除 `daily` 外** | `liked_songs` / `user_playlists` / `recommendations` + `home_module`+`ai_playlist_detail` / `personal_fm`（`daily` 平台没有 → `available:false`） |
 * | `getAccountAlbums` / `getAlbumDetail` | ✅ | 包 `user_albums` / `album_detail` + `album_tracks` |
 * | `parseSheet`（链接解析） | ❌ `WJ-2004` | 波点的分享链接格式没有官方文档，**不猜** |
 * | 播放取址 / 歌词 | ❌ | 走 A1 取数链路，适配器不开第二条路（桥也没放行 `audio`/`lyrics`） |
 *
 * ## 为什么所有请求都走「统一请求桥」
 *
 * 波点的每一个请求都要平台签名（`kuwotest` 前缀的 query 签名 + `uid`/`token` 头），
 * 签名算法在 `bodian-music-api` 里。适配器自己拼 HTTP 等于重新实现一遍签名 ——
 * 那是最容易出错、也最容易被平台变更打断的地方。所以这里只依赖
 * `IAdapterDeps.remoteBridge` 这个端口（单测注入假实现即可完全离线）。
 *
 * ## 三态约定（与本模块其它适配器一致）
 *
 * - 未登录：`getLikedSongs` 回 `needLogin:true`；`setSongLiked` 回 `not_logged_in`；
 * - 失败 / 桥不可用：`available:false`（**绝不编造空数据**）；
 * - **永不抛异常**（`parseSheet` 除外 —— 它按契约抛 `IWjError`）。
 */

import { makeWjError } from "@shared/utils/error";

import { toAdapterError } from "../errors";
import { pickRemoteBridge, REMOTE_PAGE_LIMIT, type IRemoteBridgeLike } from "../remote-bridge";
import type {
    AccountFeedKind,
    IAccountAlbumPage,
    IAccountFeedPage,
    IAdapterDeps,
    ILikedSongsPage,
    IPlatformAdapter,
    IPlatformSearchResult,
    IParseSheetResult,
    IRemoteAlbum,
    IRemoteAlbumBrief,
    IRemoteArtist,
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    ISetSongLikedInput,
    ISetSongLikedResult,
} from "../types";

/** 单页条数（包内 `limit` 上限 100） */
export const BODIAN_PAGE_SIZE = 100;

/** 歌单曲目最多读多少首（保护上限） */
export const BODIAN_SHEET_MAX_TRACKS = 3000;

/** 账号「我喜欢」最多读多少首（保护上限） */
export const BODIAN_LIKED_DEFAULT_LIMIT = 30000;

/**
 * 「为你推荐」所在的首页模块 id（上游 `bodianProvider.getBodianDiscoverCollections`
 * 的 `BODIAN_DISCOVER_MODULE_ID = 1`）。
 *
 * ⚠️ `ai_playlist_detail { index }` 的 `index` 来自这个模块返回的 `songList[].id`，
 * 单独调用没有意义（见 `allowlist.ts` 的风险表）。
 */
const BODIAN_DISCOVER_MODULE_ID = 1;

/**
 * 一次最多为「为你推荐」读几张详情。
 *
 * `home_module` 可能给十几张卡，每张都要一个 `ai_playlist_detail` 请求；
 * 20 张足够铺满一栏，也不会把账号打进频控。
 */
const BODIAN_DISCOVER_MAX_CARDS = 20;

/** 安全取对象 */
function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

/**
 * 封面地址归一。
 *
 * 波点的图片 CDN 是 `*.kuwo.cn`，证书**不覆盖嵌套子域**（`kwcdn` 系列），
 * 所以只把 `http://` 换成 `https://`，不改域名结构 —— 改域名会直接 404。
 *
 * @param value 原始地址
 * @returns https 地址或 undefined
 */
export function bodianCover(value: unknown): string | undefined {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) {
        return undefined;
    }
    return text.startsWith("http://") ? `https://${text.slice("http://".length)}` : text;
}

/**
 * 波点歌曲 → `IRemoteSong`。
 *
 * 字段口径来自 Folia 的 `bodianNormalize.normalizeBodianSong`（同一套接口）：
 * - 歌名优先 `songName`（带版本后缀），没有就退回 `name`；
 * - 歌手数组可能缺失，退回 `artist` / `artistId`；
 * - `duration` 是**秒**。
 *
 * @param raw 原始歌曲
 * @returns 统一歌曲结构；缺 id 返回 null
 */
export function mapBodianSong(raw: unknown): IRemoteSong | null {
    const item = asRecord(raw);
    const id = String(item.id ?? "").trim();
    if (!/^\d{1,20}$/.test(id)) {
        return null;
    }
    const artistsRaw = Array.isArray(item.artists) && item.artists.length
        ? item.artists
        : [{ id: item.artistId, name: item.artist }];
    const names = artistsRaw
        .map((artist) => String(asRecord(artist).name ?? "").trim())
        .filter(Boolean);
    return {
        platform: "bodian",
        id,
        title: String(item.songName ?? item.name ?? "").trim(),
        artist: names.join("/"),
        artists: names,
        duration: Math.max(0, Math.round(Number(item.duration) || 0)),
        album: String(item.album ?? "").trim() || undefined,
        albumId:
            item.albumId != null && String(item.albumId).trim()
                ? String(item.albumId).trim()
                : undefined,
        artwork: bodianCover(item.albumPic),
        $raw: raw,
    };
}

/** 分页体（包内 `bodianPagination`） */
interface IBodianPagination {
    nextOffset?: number;
    hasMore?: boolean;
}

/**
 * 账号歌单（桥 `user_playlists` 的一条）→ `IRemoteSheetBrief`。
 *
 * ## 字段依据
 *
 * 与 Folia 的 `bodianNormalize.normalizeBodianCollection`（同一套接口）一致：
 * - id：`id`（专辑形态还有 `albumId`，这里只收歌单，不认）；
 * - 标题：`name`；
 * - 封面：`pic`（`*.kuwo.cn`，只把 http 换 https，不改域名）；
 * - 曲目数：`musicCount` 优先、退 `musicCnt`；
 * - 作者：`creatorName`；
 * - 简介：`description` / `info` / `desc`。
 *
 * ## 为什么要剔除 `sourceType === 6`
 *
 * 波点的「收藏」是**歌单与专辑混在一个接口**（`service/collect/4/list`）里的：
 * `sourceType === 6` 就是专辑。包已经把 `collected.playLists` 过滤掉了专辑，
 * 这里再挡一次 —— 万一把专辑当歌单画成卡，点开是 `playlist_tracks` 取不到歌。
 *
 * @param raw 桥返回的一条歌单
 * @returns 歌单摘要；缺 id / 专辑条目返回 null
 */
export function mapAccountSheet(raw: unknown): IRemoteSheetBrief | null {
    const item = asRecord(raw);
    if (Number(item.sourceType) === 6) {
        return null;
    }
    const id = String(item.id ?? "").trim();
    if (!/^\d{1,20}$/.test(id)) {
        return null;
    }
    const trackCount = Number(item.musicCount ?? item.musicCnt);
    const description =
        String(item.description ?? item.info ?? item.desc ?? "").trim() || undefined;
    return {
        platform: "bodian",
        id,
        title: String(item.name ?? "").trim() || `波点歌单 ${id}`,
        artwork: bodianCover(item.pic),
        creator: String(item.creatorName ?? "").trim() || undefined,
        description,
        songCount:
            Number.isFinite(trackCount) && trackCount > 0 ? Math.floor(trackCount) : undefined,
    };
}

/**
 * 从专辑 / 歌手条目里取歌手名（去重、去空）。
 *
 * 波点的专辑条目可能给 `artists[]`（`{ id, name }`），也可能只给单个 `artist`。
 *
 * @param item 原始条目
 * @returns 歌手名数组（可能为空）
 */
function bodianArtistNames(item: Record<string, unknown>): string[] {
    const raw = Array.isArray(item.artists) && item.artists.length
        ? item.artists
        : [{ name: item.artist }];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const artist of raw) {
        const name = String(asRecord(artist).name ?? (typeof artist === "string" ? artist : "")).trim();
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        names.push(name);
    }
    return names;
}

/**
 * 波点专辑（`user_albums.albumList` / `artist_albums.resultList` 的一条）→ `IRemoteAlbumBrief`。
 *
 * 字段口径与 Folia 的 `bodianNormalize.normalizeBodianCollection(item, 'album')` 一致：
 * - id：**优先 `albumId`**（`album_tracks` / `album_detail` 只认它），退 `id`；
 * - 标题：`name`；
 * - 封面：`pic`（`*.kuwo.cn`，只把 http 换 https，不改域名）；
 * - 歌手：`artists[].name`（缺失时退 `artist`）；
 * - 曲目数：`musicCount` / `musicCnt`；
 * - 发行：`showtime`（原样字符串）。
 *
 * @param raw 原始专辑条目
 * @returns 专辑摘要；缺数字 id / 缺名返回 null
 */
export function mapBodianAlbumBrief(raw: unknown): IRemoteAlbumBrief | null {
    const item = asRecord(raw);
    const id = String(item.albumId ?? item.id ?? "").trim();
    const title = String(item.name ?? item.albumName ?? "").trim();
    if (!/^\d{1,20}$/.test(id) || !title) {
        return null;
    }
    const names = bodianArtistNames(item);
    const trackCount = Number(item.musicCount ?? item.musicCnt);
    const publishDate = String(item.showtime ?? item.publishTime ?? "").trim();
    return {
        platform: "bodian",
        id,
        title,
        artwork: bodianCover(item.pic),
        artist: names.length ? names.join("/") : undefined,
        ...(publishDate ? { publishDate } : {}),
        songCount:
            Number.isFinite(trackCount) && trackCount > 0 ? Math.floor(trackCount) : undefined,
    };
}

/**
 * 波点「为你推荐」专属歌单（`home_module` + `ai_playlist_detail`）→ 歌单摘要。
 *
 * 上游 `bodianProvider.getBodianDiscoverCollections` 的实现：
 * 先读 `home_module { moduleId: 1 }` 的 `songList`，每张卡再用 `card.id`（就是
 * `index`）请求 `ai_playlist_detail`。这里把 detail 归一成歌单摘要，id 用
 * `discover-<index>`（与真实歌单 id 区分）。
 *
 * ⚠️ `id` 是虚拟 id：Folia 点开时适配器的 `getSheetDetail` 识别 `discover-` 前缀，
 * 回到 `ai_playlist_detail { index }` 取 `musicList`（否则卡片点开是空页）。
 *
 * @param detail `ai_playlist_detail` 的返回体
 * @param index 卡片序号（`home_module` 给的 `card.id`）
 * @param fallbackTitle 卡片自己的标题（detail 没标题时用）
 * @returns 歌单摘要；缺标题返回 null
 */
export function mapBodianDiscoverSheet(
    detail: unknown,
    index: number,
    fallbackTitle?: unknown,
): IRemoteSheetBrief | null {
    const data = asRecord(detail);
    const title = String(data.title ?? data.name ?? fallbackTitle ?? "").trim();
    if (!title) {
        return null;
    }
    const songs = Array.isArray(data.musicList) ? data.musicList : [];
    const first = asRecord(songs[0]);
    const description = String(data.subTitle ?? data.description ?? "").trim();
    return {
        platform: "bodian",
        id: `discover-${index}`,
        title,
        artwork: bodianCover(first.albumPic),
        ...(description ? { description } : {}),
        ...(songs.length ? { songCount: songs.length } : {}),
    };
}

/**
 * 读波点的 `recommendations`（推荐歌单）。
 *
 * 返回体形状：`{ lists: Array<{ playLists?: unknown[] }> }`（见上游
 * `bodianProvider.recommendations.getRecommendedCollections`）。
 *
 * @param bridge 请求桥
 * @param limit 最多保留多少张
 * @returns `ok:false` = 上游失败（调用方据此区分「失败」与「确实没有」）
 */
async function readBodianRecommendationSheets(
    bridge: IRemoteBridgeLike,
    limit: number,
): Promise<{ ok: boolean; items: IRemoteSheetBrief[] }> {
    try {
        const result = await bridge.request<Record<string, unknown>>("recommendations", {});
        if (!result.ok) {
            return { ok: false, items: [] };
        }
        const lists = Array.isArray(asRecord(result.data).lists)
            ? (asRecord(result.data).lists as unknown[])
            : [];
        const items: IRemoteSheetBrief[] = [];
        const seen = new Set<string>();
        for (const group of lists) {
            const rows = Array.isArray(asRecord(group).playLists)
                ? (asRecord(group).playLists as unknown[])
                : [];
            for (const row of rows) {
                const sheet = mapAccountSheet(row);
                if (!sheet || seen.has(sheet.id)) {
                    continue;
                }
                seen.add(sheet.id);
                items.push(sheet);
                if (items.length >= limit) {
                    return { ok: true, items };
                }
            }
        }
        return { ok: true, items };
    } catch {
        return { ok: false, items: [] };
    }
}

/**
 * 读波点「为你推荐」的专属歌单（`home_module` + 逐张 `ai_playlist_detail`）。
 *
 * `ai_playlist_detail` 必须按 `home_module` 给的序号请求，**不能**单独调用；
 * 因此这里串行读，并把卡片数钳到 `limit`（上限见 `BODIAN_DISCOVER_MAX_CARDS`），
 * 避免一次刷出几十个详情请求。
 *
 * @param bridge 请求桥
 * @param limit 最多保留多少张
 * @returns `ok:false` = `home_module` 失败
 */
async function readBodianDiscoverSheets(
    bridge: IRemoteBridgeLike,
    limit: number,
): Promise<{ ok: boolean; items: IRemoteSheetBrief[] }> {
    try {
        const module = await bridge.request<Record<string, unknown>>("home_module", {
            moduleId: BODIAN_DISCOVER_MODULE_ID,
        });
        if (!module.ok) {
            return { ok: false, items: [] };
        }
        const cards = Array.isArray(asRecord(module.data).songList)
            ? (asRecord(module.data).songList as unknown[])
            : [];
        const items: IRemoteSheetBrief[] = [];
        const cap = Math.min(cards.length, limit, BODIAN_DISCOVER_MAX_CARDS);
        for (let position = 0; position < cap; position += 1) {
            const card = asRecord(cards[position]);
            const index = Number(card.id);
            if (!Number.isInteger(index) || index < 0) {
                continue;
            }
            const detail = await bridge.request<Record<string, unknown>>("ai_playlist_detail", { index });
            if (!detail.ok) {
                continue;
            }
            const sheet = mapBodianDiscoverSheet(detail.data, index, card.title);
            if (sheet) {
                items.push(sheet);
            }
        }
        return { ok: true, items };
    } catch {
        return { ok: false, items: [] };
    }
}

/**
 * 把 `user_playlists` 的三种形态（`liked` / `owned` / `collected`）摊平成数组。
 *
 * ## 为什么不是一个字段
 *
 * 波点的 `user_playlists` 一次回**三份**（见包 `src/library.cjs` 的
 * `user_playlists`）：
 * - `liked`：单个对象（系统「我喜欢」歌单，可能没有）；
 * - `owned`：自建歌单，包的原样返回可能是数组、也可能包成 `{ playLists }`；
 * - `collected`：收藏歌单 `{ playLists, bodianPagination }`。
 *
 * 只有 `collected` 认分页；`liked` / `owned` 只在第 1 页出现（包自身也是这么用的），
 * 所以这里只在 `offset === 0` 时收它们。
 *
 * @param data 桥返回体
 * @param offset 本次请求的 offset
 * @returns 待映射的原始歌单数组
 */
function accountPlaylistRows(data: Record<string, unknown>, offset: number): unknown[] {
    const rows: unknown[] = [];
    const listOf = (value: unknown): unknown[] => {
        if (Array.isArray(value)) {
            return value;
        }
        const list = asRecord(value).playLists;
        return Array.isArray(list) ? list : [];
    };
    if (offset === 0) {
        const liked = asRecord(data.liked);
        if (liked.id != null) {
            rows.push(liked);
        }
        rows.push(...listOf(data.owned));
    }
    rows.push(...listOf(data.collected));
    return rows;
}

/**
 * 读包返回里的分页信息。
 * @param data 包返回体
 * @returns 分页
 */
function paginationOf(data: unknown): IBodianPagination {
    const record = asRecord(data);
    return asRecord(record.bodianPagination) as IBodianPagination;
}

/**
 * 创建波点适配器。
 *
 * @param deps 依赖（单测注入假 `remoteBridge`）
 * @returns 适配器实例
 */
export function createBodianAdapter(deps: IAdapterDeps = {}): IPlatformAdapter {
    /**
     * 取桥。
     * @returns 桥或 null
     */
    function bridgeOf(): IRemoteBridgeLike | null {
        return pickRemoteBridge(deps.remoteBridge, "bodian");
    }

    /** 空搜索结果（失败时的统一出口） */
    function emptySearch(keyword: string, page: number): IPlatformSearchResult {
        return {
            platform: "bodian",
            keyword,
            page,
            pageSize: BODIAN_PAGE_SIZE,
            total: 0,
            isEnd: true,
            songs: [],
        };
    }

    /**
     * 翻页读一个 `{ list | resultList }` 形状的端点。
     *
     * @param bridge 桥
     * @param operation 操作名
         * @param field 列表字段名
     * @param limit 最多读多少首
     * @param extra 额外参数（如歌单 `source`）
     */
    async function readAllSongs(
        bridge: IRemoteBridgeLike,
        operation: string,
        field: "list" | "resultList",
        limit: number,
        extra: Record<string, unknown> = {},
    ): Promise<{ songs: IRemoteSong[]; whole: boolean; kind: "ok" | "needLogin" | "unavailable" }> {
        const songs: IRemoteSong[] = [];
        const seen = new Set<string>();
        let offset = 0;
        for (let page = 0; page <= REMOTE_PAGE_LIMIT; page++) {
            const result = await bridge.request<Record<string, unknown>>(operation, {
                ...extra,
                limit: BODIAN_PAGE_SIZE,
                offset,
            });
            if (!result.ok) {
                return {
                    songs: [],
                    whole: false,
                    kind: result.error?.code === "auth-required" ? "needLogin" : "unavailable",
                };
            }
            const data = asRecord(result.data);
            const rows = Array.isArray(data[field]) ? (data[field] as unknown[]) : [];
            for (const row of rows) {
                const mapped = mapBodianSong(row);
                if (!mapped || seen.has(mapped.id)) {
                    continue;
                }
                seen.add(mapped.id);
                songs.push(mapped);
                if (songs.length >= limit) {
                    return { songs, whole: false, kind: "ok" };
                }
            }
            const paging = paginationOf(data);
            const next = Number(paging.nextOffset);
            if (
                paging.hasMore !== true ||
                !Number.isSafeInteger(next) ||
                next <= offset ||
                rows.length === 0
            ) {
                return { songs, whole: paging.hasMore !== true, kind: "ok" };
            }
            offset = next;
        }
        return { songs, whole: false, kind: "ok" };
    }

    return {
        platform: "bodian",
        displayName: "波点音乐",
        /** 能力已实现，但**还没有真机实测通过**（登录 / 读写收藏都待联调） */
        tier: 1,
        verified: false,
        /**
         * **可作为导入源**（产品裁决 2026-11）。
         *
         * `verified:false` 保证 `listAdapters()`（→ `searchAllPlatforms` / 搜索结果筛选 /
         * F 页搜索）**不出现波点**；`importSource:true` 只让导入歌单页的平台下拉
         * （`listImportAdapters()`）出现它 —— 两者解耦，别把 `verified` 直接翻成 true。
         */
        importSource: true,

        /**
         * 链接解析：**暂不支持**。
         *
         * 波点的分享链接没有公开格式（不同端不一致，也没有可复现样本），
         * 按本仓约定「没有实测就不猜」，直接抛 `WJ-2004`。
         * 用户仍然可以：搜索 → 进歌单 → 订阅。
         *
         * @returns 永不返回
         */
        async parseSheet(): Promise<IParseSheetResult> {
            throw makeWjError(
                "WJ-2004",
                "波点音乐暂不支持链接导入，请用搜索进入歌单",
                "bodian",
            );
        },

        /**
         * 在线搜索。
         *
         * @param keyword 关键词
         * @param page 页码（1 基）
         * @returns 搜索结果；失败回空页（**不抛错**）
         */
        async search(keyword: string, page = 1): Promise<IPlatformSearchResult | null> {
            const trimmed = String(keyword ?? "").trim();
            const safePage = Math.max(1, Math.floor(page) || 1);
            if (!trimmed) {
                return emptySearch(trimmed, safePage);
            }
            const bridge = bridgeOf();
            if (!bridge) {
                deps.logger?.warn("bodian 搜索跳过：请求桥不可用");
                return emptySearch(trimmed, safePage);
            }
            try {
                const result = await bridge.request<Record<string, unknown>>("search", {
                    query: trimmed,
                    limit: BODIAN_PAGE_SIZE,
                    offset: (safePage - 1) * BODIAN_PAGE_SIZE,
                });
                if (!result.ok) {
                    deps.logger?.warn("bodian 搜索失败", { operation: "search" });
                    return emptySearch(trimmed, safePage);
                }
                const data = asRecord(result.data);
                const rows = Array.isArray(data.resultList) ? data.resultList : [];
                const songs = rows
                    .map((row) => mapBodianSong(row))
                    .filter((song): song is IRemoteSong => Boolean(song));
                return {
                    platform: "bodian",
                    keyword: trimmed,
                    page: safePage,
                    pageSize: BODIAN_PAGE_SIZE,
                    total: songs.length,
                    isEnd: paginationOf(data).hasMore !== true,
                    songs,
                };
            } catch (error) {
                deps.logger?.warn("bodian 搜索异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return emptySearch(trimmed, safePage);
            }
        },

        /**
         * 从链接里取歌曲 id：**不支持**（见 `parseSheet`）。
         * @returns 恒 null
         */
        parseSongId(): string | null {
            return null;
        },

        /**
         * 歌单详情 + 全量曲目。
         *
         * `source` 默认 4（公开 / 收藏歌单）；**自建歌单**（`user_playlists.owned`）不带
         * `sourceType`，曲目要按 `source=5` 读 —— 默认 4 一发为空时会用 5 补一次
         * （见方法内注释，依据 Folia `bodianNormalize.ts`）。
         *
         * @param sheetId 歌单 id
         * @returns 歌单
         */
        async getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
            const id = String(sheetId ?? "").trim();
            const bridge = bridgeOf();
            /**
             * 「为你推荐」专属歌单：id 是 `discover-<index>`（见
             * {@link mapBodianDiscoverSheet}），不是真实歌单 id —— 点开必须回到
             * `ai_playlist_detail { index }` 取 `musicList`，否则卡片点开是空页。
             *
             * ⚠️ 位宽必须与生成侧（{@link mapBodianDiscoverSheet} 直接拼 `card.id`）
             * 保持一致：早先写成 `\d{1,6}`，一旦 `home_module` 的卡片 id 是 8 位以上，
             * 这里就匹配不上 → 落进下面的「真实歌单」分支 → 非纯数字被拒 → 抛错 → 空页。
             * 15 位 = `Number` 安全整数上限，已覆盖上游可能给的任何 id 形态。
             */
            const discover = /^discover-(\d{1,15})$/.exec(id);
            if (discover) {
                if (!bridge) {
                    throw makeWjError("WJ-2002", "波点推荐歌单获取失败", id);
                }
                try {
                    const detail = await bridge.request<Record<string, unknown>>("ai_playlist_detail", {
                        index: Number(discover[1]),
                    });
                    if (!detail.ok) {
                        throw makeWjError("WJ-2002", "波点推荐歌单获取失败", id);
                    }
                    const data = asRecord(detail.data);
                    const rows = Array.isArray(data.musicList) ? (data.musicList as unknown[]) : [];
                    const songs = rows
                        .map((row) => mapBodianSong(row))
                        .filter((song): song is IRemoteSong => Boolean(song));
                    return {
                        platform: "bodian",
                        id,
                        title: String(data.title ?? "").trim(),
                        description: String(data.subTitle ?? "").trim() || undefined,
                        declaredTotal: songs.length,
                        songCount: songs.length,
                        degraded: false,
                        songs,
                    };
                } catch (error) {
                    throw toAdapterError(error, "bodian", "getSheetDetail");
                }
            }
            if (!bridge || !/^\d{1,20}$/.test(id)) {
                throw makeWjError("WJ-2002", "波点歌单详情获取失败", id);
            }
            try {
                const detail = await bridge.request<Record<string, unknown>>("playlist_detail", {
                    id,
                });
                if (!detail.ok) {
                    throw makeWjError("WJ-2002", "波点歌单详情获取失败", id);
                }
                const info = asRecord(detail.data);
                /**
                 * 自建歌单要换 `source` 才读得到曲目。
                 *
                 * `service/playlist/userCreate`（`user_playlists.owned`）返回的歌单**不带
                 * `sourceType`**，它的曲目必须按 `source=5` 读；收藏 / 公开歌单是包默认的
                 * `source=4`（依据：Folia `bodianNormalize.ts` 的
                 * `const source = Number(item.sourceType ?? (type === 'album' ? 6 : item.isOwned ? 5 : 4))`）。
                 *
                 * 先按默认 4 读一次（公开 / 收藏歌单一发就有歌，不会多打请求）；
                 * 只有「一发空」时才用 5 补一次 —— 账号歌单卡片点开就是靠这一跳救回来的。
                 */
                let read = await readAllSongs(bridge, "playlist_tracks", "list", BODIAN_SHEET_MAX_TRACKS, {
                    id,
                });
                if (read.kind === "ok" && read.songs.length === 0) {
                    const owned = await readAllSongs(
                        bridge,
                        "playlist_tracks",
                        "list",
                        BODIAN_SHEET_MAX_TRACKS,
                        { id, source: 5 },
                    );
                    if (owned.songs.length > 0) {
                        read = owned;
                    }
                }
                const declaredTotal = Number(info.musicCount ?? info.musicCnt ?? read.songs.length) || 0;
                return {
                    platform: "bodian",
                    id,
                    title: String(info.name ?? "").trim(),
                    artwork: bodianCover(info.pic),
                    creator:
                        String(info.nickname ?? asRecord(info.userInfo).nickname ?? "").trim() ||
                        undefined,
                    description: String(info.description ?? info.info ?? "").trim() || undefined,
                    declaredTotal,
                    songCount: read.songs.length,
                    degraded: !read.whole,
                    songs: read.songs,
                };
            } catch (error) {
                throw toAdapterError(error, "bodian", "getSheetDetail");
            }
        },

        /**
         * **账号「我喜欢」**（需要登录）。
         *
         * 波点这一条最好做：`liked_songs` 直接回 `{ list, total, bodianPagination }`，
         * 元数据齐全，不需要二次补全。
         *
         * 边界：账号还没有「我喜欢」歌单时包回 `{ list: [], total: 0 }`（**没有分页字段**）。
         * 语义上「没有这张歌单」= 一首都没收藏，所以这里按**完整空列表**处理
         * （而不是 qishui 那种 `available:false`）—— 波点的红心歌单是系统建的，
         * 不存在「有歌却拿不到」的中间态。
         *
         * @param options.limit 最多读多少首（缺省 30000）
         * @returns 四态页（**永不抛异常**）
         */
        async getLikedSongs(options?: { limit?: number }): Promise<ILikedSongsPage> {
            const failed = (): ILikedSongsPage => ({
                available: false,
                needLogin: false,
                whole: false,
                songs: [],
            });
            const bridge = bridgeOf();
            if (!bridge) {
                deps.logger?.warn("bodian 我喜欢读取跳过：请求桥不可用");
                return failed();
            }
            const requested = Math.floor(options?.limit ?? BODIAN_LIKED_DEFAULT_LIMIT);
            const limit = Math.max(
                1,
                Math.min(
                    BODIAN_LIKED_DEFAULT_LIMIT,
                    Number.isFinite(requested) ? requested : BODIAN_LIKED_DEFAULT_LIMIT,
                ),
            );
            try {
                const read = await readAllSongs(bridge, "liked_songs", "list", limit);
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
                deps.logger?.warn("bodian 我喜欢读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return failed();
            }
        },

        /**
         * **账号分类**（MD 首页四区 / F 资料库共用）。
         *
         * ## 1.2.0 起按上游 `bodianProvider` 映射补齐四类（只有 `daily` 没有）
         *
         * | kind | 数据源（operation） | itemType |
         * | --- | --- | --- |
         * | `liked` | {@link getLikedSongs}（包 `liked_songs`，直接带元数据） | `song` |
         * | `playlists` | 桥 `user_playlists`（`liked` + `owned` + `collected`，见 {@link accountPlaylistRows}） | `sheet` |
         * | `featured` | `recommendations.lists[].playLists` + 「为你推荐」（`home_module` → `ai_playlist_detail`） | `sheet` |
         * | `radio` | 桥 `personal_fm`（`{ musicList }`） | `song` |
         * | `daily` | — | 波点没有账号日推 → `available:false` |
         *
         * ## 空结果 ≠ 能力不可用
         *
         * 请求成功但列表为空 → `available:true + 空 items`（UI 显示空态）；
         * 只有「桥不可用 / 上游失败 / 协议形状不对 / 平台没这个能力」才回 `available:false`。
         * 推荐流（`featured`）两个来源都失败才算不可用，任何一个成功就按「可用 + 可能为空」回。
         *
         * 未登录：`user_playlists` / `liked_songs` 在白名单里是 auth-required 操作，
         * 桥在**发请求之前**就返回 `auth-required` —— 这里只回 needLogin，不多打网络。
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
                // 空列表 ≠ 能力不可用（同一口径见 qishui）：回 available:true + 空，
                // 由 UI 显示空态，而不是把整区隐藏。
                return {
                    available: true,
                    needLogin: false,
                    itemType: "song",
                    items: songs,
                    hasMore: page.whole !== true,
                };
            }

            if (kind === "playlists") {
                const bridge = bridgeOf();
                if (!bridge) {
                    deps.logger?.warn("bodian 账号歌单跳过：请求桥不可用");
                    return unavailable("sheet");
                }
                try {
                    const result = await bridge.request<Record<string, unknown>>("user_playlists", {
                        limit: safeLimit,
                        offset: 0,
                    });
                    if (!result.ok) {
                        return result.error?.code === "auth-required"
                            ? { available: true, needLogin: true, itemType: "sheet", items: [], hasMore: false }
                            : unavailable("sheet");
                    }
                    const data = asRecord(result.data);
                    const items: IRemoteSheetBrief[] = [];
                    const seen = new Set<string>();
                    for (const row of accountPlaylistRows(data, 0)) {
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
                        // 只有 collected 一类认分页（liked / owned 一次给全）
                        hasMore: paginationOf(data.collected).hasMore === true,
                    };
                } catch (error) {
                    deps.logger?.warn("bodian 账号歌单读取异常", {
                        kind: error instanceof Error ? error.name : "object",
                    });
                    return unavailable("sheet");
                }
            }

            /**
             * `featured`：推荐（`recommendations` + 「为你推荐」专属歌单）。
             *
             * 上游 `bodianProvider.recommendations.getRecommendedCollections` 的组合：
             * `discover`（`home_module` → `ai_playlist_detail`）在前、`regular`
             * （`recommendations.lists[].playLists`）在后，按 id 去重后截断。
             *
             * 区分三种结果：
             * - 两个请求都失败 → `available:false`（能力暂时不可用）；
             * - 成功但没有卡片 → `available:true + 空`（平台确实没推荐）；
             * - 成功且有卡片 → 正常返回。
             */
            if (kind === "featured") {
                const bridge = bridgeOf();
                if (!bridge) {
                    deps.logger?.warn("bodian 推荐跳过：请求桥不可用");
                    return unavailable("sheet");
                }
                const [regular, discover] = await Promise.all([
                    readBodianRecommendationSheets(bridge, safeLimit),
                    readBodianDiscoverSheets(bridge, safeLimit),
                ]);
                if (!regular.ok && !discover.ok) {
                    return unavailable("sheet");
                }
                const items: IRemoteSheetBrief[] = [];
                const seen = new Set<string>();
                for (const sheet of [...discover.items, ...regular.items]) {
                    if (!sheet || seen.has(sheet.id)) {
                        continue;
                    }
                    seen.add(sheet.id);
                    items.push(sheet);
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
            }

            /**
             * `radio`：私人 FM（`personal_fm`，只读）。
             *
             * 上游 `bodianProvider.recommendations.getPersonalFm`：`{ musicList }`。
             * 上游把失败收敛成空数组；这里要区分「失败」与「这一轮没有歌」，
             * 所以 `!ok` 才回 `available:false`，形状正确但列表为空回 `available:true + 空`。
             */
            if (kind === "radio") {
                const bridge = bridgeOf();
                if (!bridge) {
                    deps.logger?.warn("bodian 电台跳过：请求桥不可用");
                    return unavailable("song");
                }
                try {
                    const result = await bridge.request<Record<string, unknown>>("personal_fm", {});
                    if (!result.ok) {
                        return result.error?.code === "auth-required"
                            ? { available: true, needLogin: true, itemType: "song", items: [], hasMore: false }
                            : unavailable("song");
                    }
                    const data = asRecord(result.data);
                    if (!Array.isArray(data.musicList)) {
                        // 协议形状不对 = 真失败，不是「没有歌」
                        return unavailable("song");
                    }
                    const songs = (data.musicList as unknown[])
                        .map((row) => mapBodianSong(row))
                        .filter((song): song is IRemoteSong => Boolean(song))
                        .slice(0, safeLimit);
                    return {
                        available: true,
                        needLogin: false,
                        itemType: "song",
                        items: songs,
                        hasMore: false,
                    };
                } catch (error) {
                    deps.logger?.warn("bodian 电台读取异常", {
                        kind: error instanceof Error ? error.name : "object",
                    });
                    return unavailable("song");
                }
            }

            // daily：波点没有账号日推接口（日推由 MD 自己的 daily 聚合负责），不编数据
            return unavailable("song");
        },

        /**
         * **账号「收藏的专辑」**（需要登录）。
         *
         * 端点：桥 `user_albums { limit, offset }` → `{ albumList, total, bodianPagination }`
         * （与 Folia `bodianLibrary.getUserAlbums` 同一条链路）。
         *
         * 判据（与 `getAccountFeed` 一致）：
         * 1. 未登录（`auth-required`）→ `{ available:true, needLogin:true }`；
         * 2. 桥不可用 / 上游失败 → `available:false`；
         * 3. 成功但没有收藏 → `available:true + 空`（空列表 ≠ 能力不可用）。
         *
         * @param limit 条数上限（钳到 `[1,100]`）
         * @returns 收藏的专辑页；**永不抛异常**
         */
        async getAccountAlbums(limit = 30): Promise<IAccountAlbumPage> {
            const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 30));
            const empty = (over: Partial<IAccountAlbumPage> = {}): IAccountAlbumPage => ({
                available: false,
                needLogin: false,
                items: [],
                ...over,
            });
            const bridge = bridgeOf();
            if (!bridge) {
                deps.logger?.warn("bodian 收藏专辑跳过：请求桥不可用");
                return empty();
            }
            try {
                const result = await bridge.request<Record<string, unknown>>("user_albums", {
                    limit: safeLimit,
                    offset: 0,
                });
                if (!result.ok) {
                    return result.error?.code === "auth-required"
                        ? { available: true, needLogin: true, items: [] }
                        : empty();
                }
                const data = asRecord(result.data);
                // 空对象（`{}`）是包对「没有收藏」的表达；只有字段缺失才算协议错误
                const rawList = Array.isArray(result.data)
                    ? (result.data as unknown[])
                    : Object.keys(data).length === 0
                        ? []
                        : Array.isArray(data.albumList)
                            ? (data.albumList as unknown[])
                            : null;
                if (!rawList) {
                    return empty();
                }
                const items: IRemoteAlbumBrief[] = [];
                const seen = new Set<string>();
                for (const raw of rawList) {
                    const album = mapBodianAlbumBrief(raw);
                    if (!album || seen.has(album.id)) {
                        continue;
                    }
                    seen.add(album.id);
                    items.push(album);
                    if (items.length >= safeLimit) {
                        break;
                    }
                }
                return { available: true, needLogin: false, items };
            } catch (error) {
                deps.logger?.warn("bodian 收藏专辑读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return empty();
            }
        },

        /**
         * 专辑详情 + 曲目（免登录）。
         *
         * 端点：`album_detail { id }`（`albumInfo`） + `album_tracks { id, limit, offset }`
         * （`resultList`）。曲目走 {@link readAllSongs} 翻页，最多
         * {@link BODIAN_SHEET_MAX_TRACKS} 首。
         *
         * @param albumId 波点专辑 id（优先 `albumId`，见 {@link mapBodianAlbumBrief}）
         * @returns 专辑（含曲目）
         */
        async getAlbumDetail(albumId: string): Promise<IRemoteAlbum> {
            const id = String(albumId ?? "").trim();
            const bridge = bridgeOf();
            if (!bridge || !/^\d{1,20}$/.test(id)) {
                throw makeWjError("WJ-2002", "波点专辑详情获取失败", id);
            }
            try {
                const detail = await bridge.request<Record<string, unknown>>("album_detail", { id });
                if (!detail.ok) {
                    throw makeWjError("WJ-2002", "波点专辑详情获取失败", id);
                }
                const info = asRecord(asRecord(detail.data).albumInfo ?? detail.data);
                const read = await readAllSongs(
                    bridge,
                    "album_tracks",
                    "resultList",
                    BODIAN_SHEET_MAX_TRACKS,
                    { id },
                );
                return {
                    platform: "bodian",
                    id,
                    title: String(info.name ?? info.albumName ?? "").trim(),
                    artwork: bodianCover(info.pic ?? info.albumPic),
                    artist: bodianArtistNames(info).join("/") || undefined,
                    ...(String(info.showtime ?? "").trim()
                        ? { publishDate: String(info.showtime).trim() }
                        : {}),
                    description: String(info.description ?? info.info ?? "").trim() || undefined,
                    songs: read.songs,
                    total: Number(info.musicCount ?? read.songs.length) || undefined,
                };
            } catch (error) {
                throw toAdapterError(error, "bodian", "getAlbumDetail");
            }
        },

        /**
         * 歌手的专辑（免登录，可选能力）。
         *
         * 端点：`artist_albums { id, limit, offset }` → `{ resultList, total, bodianPagination }`
         * （与上游 `bodianCatalog.getArtistAlbums` 同一条链路）。不保证带曲目，
         * 点进去由 {@link getAlbumDetail} 再拉。
         *
         * @param artistId 波点歌手 id
         * @param limit 最多多少张（钳到 `[1,100]`）
         * @returns 专辑数组；失败回空数组（不抛）
         */
        async getArtistAlbums(artistId: string, limit = 50): Promise<IRemoteAlbum[]> {
            const id = String(artistId ?? "").trim();
            const bridge = bridgeOf();
            const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 50));
            if (!bridge || !/^\d{1,20}$/.test(id)) {
                return [];
            }
            try {
                const result = await bridge.request<Record<string, unknown>>("artist_albums", {
                    id,
                    limit: safeLimit,
                    offset: 0,
                });
                if (!result.ok) {
                    return [];
                }
                const rows = Array.isArray(asRecord(result.data).resultList)
                    ? (asRecord(result.data).resultList as unknown[])
                    : [];
                const albums: IRemoteAlbum[] = [];
                const seen = new Set<string>();
                for (const row of rows) {
                    const brief = mapBodianAlbumBrief(row);
                    if (!brief || seen.has(brief.id)) {
                        continue;
                    }
                    seen.add(brief.id);
                    albums.push({ ...brief, songs: [] });
                    if (albums.length >= safeLimit) {
                        break;
                    }
                }
                return albums;
            } catch (error) {
                deps.logger?.warn("bodian 歌手专辑读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return [];
            }
        },

        /**
         * **平台自己的私人 FM**（`personal_fm`）。
         *
         * 波点的电台就是 `personal_fm`（`{ musicList }`），没有场景选择参数 ——
         * 与 `getAccountFeed('radio')` 同一条上游，这里只是给 F 的 `personalFm` action
         * 提供「按平台 + 选择参数」的统一入口（选择参数被忽略）。
         *
         * 约定：永不抛异常，失败回空数组。
         *
         * @returns 统一歌曲结构
         */
        async getPersonalFm(): Promise<IRemoteSong[]> {
            const bridge = bridgeOf();
            if (!bridge) {
                return [];
            }
            try {
                const result = await bridge.request<Record<string, unknown>>("personal_fm", {});
                if (!result.ok) {
                    return [];
                }
                const data = asRecord(result.data);
                if (!Array.isArray(data.musicList)) {
                    return [];
                }
                return (data.musicList as unknown[])
                    .map((row) => mapBodianSong(row))
                    .filter((song): song is IRemoteSong => Boolean(song));
            } catch (error) {
                deps.logger?.warn("bodian 私人 FM 读取异常", {
                    kind: error instanceof Error ? error.name : "object",
                });
                return [];
            }
        },

        /**
         * **收藏写入**（波点系统红心歌单）。
         *
         * @param input 平台 + 波点歌曲 id（纯数字）
         * @param liked `true` 收藏 / `false` 取消
         * @returns 结果（**永不抛异常**）
         */
        async setSongLiked(input: ISetSongLikedInput, liked: boolean): Promise<ISetSongLikedResult> {
            if (!input || input.platform !== "bodian") {
                return { ok: false, reason: "unsupported", detail: "platform_mismatch" };
            }
            const id = String(input.id ?? "").trim();
            // 纯数字且不为 0（包内 `mediaId` 拒 `^0+$`）
            if (!/^[1-9]\d{0,19}$/.test(id)) {
                return { ok: false, reason: "failed", detail: "invalid_track_id" };
            }
            const bridge = bridgeOf();
            if (!bridge) {
                deps.logger?.warn("bodian 收藏写入不可用：请求桥未就绪", { liked });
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
                deps.logger?.warn("bodian 收藏写入失败", {
                    liked,
                    upstreamCode: result.error?.upstreamCode ?? "",
                });
                return { ok: false, reason: "failed", detail: "upstream_failed" };
            } catch (error) {
                deps.logger?.warn("bodian 收藏写入异常", {
                    liked,
                    kind: error instanceof Error ? error.name : "object",
                });
                return { ok: false, reason: "failed", detail: "exception" };
            }
        },

        /**
         * 歌手详情（首页热门歌曲）。
         *
         * @param artistId 歌手 id
         * @param limit 歌曲条数
         * @returns 歌手详情
         */
        async getArtistDetail(artistId: string, limit = BODIAN_PAGE_SIZE): Promise<IRemoteArtist> {
            const id = String(artistId ?? "").trim();
            const bridge = bridgeOf();
            if (!bridge || !/^\d{1,20}$/.test(id)) {
                throw makeWjError("WJ-2002", "波点歌手信息获取失败", id);
            }
            try {
                const detail = await bridge.request<Record<string, unknown>>("artist_detail", { id });
                const info = detail.ok ? asRecord(detail.data) : {};
                const read = await readAllSongs(bridge, "artist_songs", "resultList", limit, { id });
                return {
                    platform: "bodian",
                    id,
                    name: String(info.name ?? info.artistName ?? "").trim(),
                    avatar: bodianCover(info.pic ?? info.avatar),
                    description: String(info.description ?? info.info ?? "").trim() || undefined,
                    songs: read.songs,
                    total: read.songs.length,
                    hasMoreSongs: !read.whole,
                };
            } catch (error) {
                throw toAdapterError(error, "bodian", "getArtistDetail");
            }
        },

        /**
         * 歌手歌曲（分页）。
         *
         * @param artistId 歌手 id
         * @param page 页码（1 基）
         * @param limit 每页条数
         * @returns 一页
         */
        async getArtistSongs(
            artistId: string,
            page: number,
            limit = 50,
        ): Promise<{ songs: IRemoteSong[]; hasMore: boolean; total?: number }> {
            const id = String(artistId ?? "").trim();
            const bridge = bridgeOf();
            const safePage = Math.max(1, Math.floor(page) || 1);
            const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 50));
            if (!bridge || !/^\d{1,20}$/.test(id)) {
                return { songs: [], hasMore: false };
            }
            const result = await bridge.request<Record<string, unknown>>("artist_songs", {
                id,
                limit: safeLimit,
                offset: (safePage - 1) * safeLimit,
            });
            if (!result.ok) {
                return { songs: [], hasMore: false };
            }
            const data = asRecord(result.data);
            const rows = Array.isArray(data.resultList) ? data.resultList : [];
            const songs = rows
                .map((row) => mapBodianSong(row))
                .filter((song): song is IRemoteSong => Boolean(song));
            return { songs, hasMore: paginationOf(data).hasMore === true };
        },
    };
}

/** 默认实例 */
export const bodianAdapter = createBodianAdapter();

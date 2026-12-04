/**
 * @file renderer/core/recommend/candidates.ts
 * @description
 * 候选扩展：把「画像」变成「一批可以播的具体歌曲」。
 *
 * ## 策略顺序（凑够 `limit` 就停）
 *
 * 1. **歌手扩展（主力）**：画像前 12 个歌手 → `getArtistDetail(artistId, 20)` 拿热门；
 * 2. **专辑扩展（补量）**：画像前 5 张专辑 → 按名字搜专辑 → `getAlbumDetail` 拿曲目；
 * 3. **兜底**：凑不够就返回已有的，**不塞垃圾**（为了凑数推不认识的东西，
 *    用户会觉得「这推荐的什么玩意」，比少几首更糟）。
 *
 * ## artistId 从哪来（本文件的第一个坑）
 *
 * `echo` 的播放事件里**只有歌手名字，没有 artistId**（`IMusicItem` 本来就没这个字段）。
 * 所以歌手扩展前必须有一次「名字 → id」反查（`IArtistIdResolver`）：
 * - 反查按名字缓存，一次会话内不重复查；
 * - 反查结果是**多平台**的，选哪个平台由画像决定（见下）。
 *
 * ## 跨平台的选择（第二个坑）
 *
 * 用错平台查出来的不是这个歌手，而是他的**翻唱合集**。
 * 所以：优先用「画像里该歌手播放次数最多的平台」，该平台没有这个歌手才降级到
 * 反查结果里的第一个（顺序是 `tx → kw → wy`，与 `core/artist` 一致）。
 */

import { getNormKey } from "@shared/platform-adapter/main/normalize";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import { isSheetPlatform, toSheetPlatform } from "../artist";
import { mapWithConcurrency } from "./concurrency";
import { REC } from "./consts";
import { songKey, songKeyOf } from "./keys";
import { getRecommendDeps } from "./runtime";
import { topSongKeys } from "./profile";
import type { IAlbumWeight, IUserProfile } from "./profile";
import type { IArtistIdHit, IRecommendDeps } from "./ports";

/** 扩展明细（探针要打印「几个歌手 → 多少首候选」） */
export interface ICandidateExpansion {
    /** 去重过滤后的候选歌曲 */
    songs: IMusic.IMusicItem[];
    /** 实际发起过扩展的歌手（顺序即画像顺序） */
    artists: string[];
    /** 歌手扩展的统计 */
    artistSummary: { artists: number; songs: number };
    /** 专辑扩展的统计 */
    albumSummary: { albums: number; songs: number };
}

/** 扩展过程中的内部状态（避免把一堆 Set/Map 传来传去） */
interface IExpandContext {
    deps: IRecommendDeps;
    /** 已占用的歌曲键（跨阶段去重） */
    used: Set<string>;
    /** 需要排除的歌曲键（dislike + 常听 + 调用方 exclude） */
    blocked: Set<string>;
    /** 需要排除的**归一化键**（`歌名|歌手`，跨平台同曲屏蔽） */
    blockedNormKeys: Set<string>;
    /** 结果收集 */
    songs: IMusic.IMusicItem[];
    /** 上限 */
    limit: number;
}

/**
 * 判断一首歌能不能进候选池。
 *
 * 过滤条件（缺一不可）：
 * - 有 `platform` 与 `id`（否则取不到播放地址，进队列就是废条目）；
 * - 不在 `blocked`（dislike / 常听 / 调用方排除）；
 * - 归一化键不在 `blockedNormKeys`（别的平台上的**同一首歌**也被 dislike 过）；
 * - 没被本阶段的其它歌手/专辑收录过（`used`）。
 *
 * @param song 候选歌曲
 * @param context 上下文
 * @returns 可用返回 `true`
 */
function isUsable(song: IMusic.IMusicItem | undefined, context: IExpandContext): boolean {
    if (!song) {
        return false;
    }
    const platform = song.platform ?? "";
    const musicId = String(song.id ?? "");
    if (!platform || !musicId) {
        return false;
    }
    // 插件源 / 未知平台无法走内置适配器播放，不进刷歌池
    if (!isSheetPlatform(platform)) {
        return false;
    }
    const key = songKey(platform, musicId);
    if (context.used.has(key) || context.blocked.has(key)) {
        return false;
    }
    if (context.blockedNormKeys.size > 0) {
        const normKey = getNormKey(song.title ?? "", song.artist ?? "");
        if (context.blockedNormKeys.has(normKey)) {
            return false;
        }
    }
    return true;
}

/**
 * 收录一批歌曲（就地改 `context`）。
 *
 * @param songs 候选
 * @param context 上下文
 * @returns 实际收录条数
 */
function absorb(songs: readonly IMusic.IMusicItem[] | undefined, context: IExpandContext): number {
    let admitted = 0;
    for (const song of songs ?? []) {
        if (context.songs.length >= context.limit) {
            break;
        }
        if (!isUsable(song, context)) {
            continue;
        }
        context.used.add(songKeyOf(song));
        context.songs.push(song);
        admitted += 1;
    }
    return admitted;
}

/**
 * 给歌手挑一个「用来查」的平台 id。
 *
 * @param hits 反查结果（按平台优先级排序）
 * @param preferred 画像里该歌手的主平台
 * @returns 选中的 id；没有可用平台返回 `null`
 */
function pickArtistHit(
    hits: ReadonlyArray<IArtistIdHit>,
    preferred?: string,
): IArtistIdHit | null {
    const usable = hits.filter((hit) => isSheetPlatform(hit.platform) && Boolean(hit.id));
    if (usable.length === 0) {
        return null;
    }
    if (preferred) {
        const match = usable.find((hit) => hit.platform === preferred);
        if (match) {
            return match;
        }
    }
    // 反查结果本身已按 `tx → kw → wy` 排好，直接取第一个
    return usable[0];
}

/**
 * 歌手扩展（主力路径）。
 *
 * @param profile 画像
 * @param context 上下文
 * @returns 实际扩展的歌手名列表
 */
async function expandByArtists(
    profile: IUserProfile,
    context: IExpandContext,
): Promise<string[]> {
    // 只取「有权重」的歌手：权重为 0 的（被 dislike 打到 0 或被压缩成 0）没有扩展价值
    const targets = profile.artists
        .filter((artist) => artist.weight > 0 && artist.playCount > 0)
        .slice(0, REC.ARTIST_EXPAND_LIMIT);

    // 先批量反查 id（受限并发），再批量拉热门
    const resolved = await mapWithConcurrency(targets, REC.NETWORK_CONCURRENCY, async (artist) =>
        context.deps.artistIds.resolve(artist.name),
    );

    const planned: Array<{ name: string; platform: IArtistIdHit["platform"]; id: string }> = [];
    for (let index = 0; index < targets.length; index += 1) {
        const artist = targets[index];
        const hit = pickArtistHit(resolved[index] ?? [], artist.platform);
        if (hit) {
            planned.push({ name: artist.name, platform: hit.platform, id: hit.id });
        }
    }

    const expanded: string[] = [];
    // 分批（每批 3 个并发），每批结束检查是否已凑够
    for (let start = 0; start < planned.length; start += REC.NETWORK_CONCURRENCY) {
        if (context.songs.length >= context.limit) {
            break;
        }
        const batch = planned.slice(start, start + REC.NETWORK_CONCURRENCY);
        await mapWithConcurrency(batch, REC.NETWORK_CONCURRENCY, async (item) => {
            const detail = await context.deps.adapter.getArtistDetail(
                item.platform,
                item.id,
                REC.ARTIST_SONGS_PER_ARTIST,
            );
            absorb(detail?.songs, context);
            expanded.push(item.name);
            return true;
        });
    }
    return expanded;
}

/**
 * 专辑扩展（补量路径）。
 *
 * 需要两步网络：按名字搜专辑拿 albumId → 拿专辑详情。所以只在
 * 「歌手扩展没凑够」时才跑，且最多 5 张。
 *
 * @param profile 画像
 * @param context 上下文
 * @returns 实际扩展的专辑数
 */
async function expandByAlbums(profile: IUserProfile, context: IExpandContext): Promise<number> {
    const searchAlbums = context.deps.adapter.searchAlbums;
    if (!searchAlbums) {
        return 0;
    }
    /** 只留「有名字 + 能窄化成内置平台」的专辑，并截断到上限 */
    const targets: Array<{ album: IAlbumWeight; platform: SheetPlatform }> = [];
    for (const album of profile.topAlbums) {
        const platform = toSheetPlatform(album.platform);
        if (!album.name || !platform) {
            continue;
        }
        targets.push({ album, platform });
        if (targets.length >= REC.ALBUM_EXPAND_LIMIT) {
            break;
        }
    }
    if (targets.length === 0) {
        return 0;
    }

    let expandedAlbums = 0;
    for (let start = 0; start < targets.length; start += REC.NETWORK_CONCURRENCY) {
        if (context.songs.length >= context.limit) {
            break;
        }
        const batch = targets.slice(start, start + REC.NETWORK_CONCURRENCY);
        await mapWithConcurrency(batch, REC.NETWORK_CONCURRENCY, async (item) => {
            const { album, platform } = item;
            const page = await searchAlbums(
                platform,
                album.name,
                1,
                REC.ALBUM_SEARCH_LIMIT,
            );
            // 只认**同名**专辑：搜索结果首条经常是「群星 / 翻唱合集」
            const exact = (page?.items ?? []).find((candidate) => candidate.title === album.name);
            if (!exact?.id) {
                return false;
            }
            const detail = await context.deps.adapter.getAlbumDetail(platform, exact.id);
            absorb(detail?.songs?.slice(0, REC.ALBUM_SONGS_PER_ALBUM), context);
            expandedAlbums += 1;
            return true;
        });
    }
    return expandedAlbums;
}

/**
 * 扩展候选（**带统计**，探针用）。
 *
 * @param profile 画像
 * @param limit 目标条数
 * @param deps 依赖
 * @param extraExclude 调用方额外要排除的键（如当前队列）
 * @returns 扩展结果
 */
export async function expandCandidatesDetailed(
    profile: IUserProfile,
    limit: number,
    deps?: IRecommendDeps,
    extraExclude?: ReadonlySet<string>,
): Promise<ICandidateExpansion> {
    const resolved = deps ?? getRecommendDeps();
    const target = Math.max(1, Math.floor(limit) || 1);

    // 排除：不喜欢 + 常听（刷歌要给新的）+ 调用方排除
    const blocked = new Set<string>();
    for (const key of profile.dislikedSongs) {
        blocked.add(key);
    }
    for (const key of topSongKeys(profile)) {
        blocked.add(key);
    }
    for (const key of extraExclude ?? []) {
        blocked.add(key);
    }

    const context: IExpandContext = {
        deps: resolved,
        used: new Set<string>(),
        blocked,
        blockedNormKeys: new Set<string>(profile.dislikedNormKeys ?? []),
        songs: [],
        limit: target,
    };

    const artists = await expandByArtists(profile, context);
    const artistSongs = context.songs.length;

    // 歌手扩展已经够用就不打专辑接口（省两次请求）
    const albums = context.songs.length >= target ? 0 : await expandByAlbums(profile, context);

    return {
        songs: context.songs,
        artists,
        artistSummary: { artists: artists.length, songs: artistSongs },
        albumSummary: { albums, songs: context.songs.length - artistSongs },
    };
}

/**
 * 扩展候选（对外简版）。
 *
 * @param profile 画像
 * @param limit 目标条数
 * @param deps 依赖（缺省走 `runtime`）
 * @param extraExclude 调用方额外排除的键
 * @returns 候选歌曲（数量可能少于 `limit`，不会为了凑数塞垃圾）
 */
export async function expandCandidates(
    profile: IUserProfile,
    limit: number,
    deps?: IRecommendDeps,
    extraExclude?: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[]> {
    const result = await expandCandidatesDetailed(profile, limit, deps, extraExclude);
    return result.songs;
}

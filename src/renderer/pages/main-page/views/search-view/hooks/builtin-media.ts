/**
 * @file 内置平台的「按类型取一页」适配层
 * @description
 * 内置平台（网易云 / QQ音乐 / 酷我）走主进程的 `platform-adapter`，**没有插件协议**，
 * 也没有 `search(query, page, type)` 这种统一入口：四种媒体类型分别对应四个平台接口
 * （`searchPlatform` / `searchAlbums` / `searchArtists` / `searchSheets`），
 * 返回的也是四种互不相同的「远端摘要」结构。
 *
 * 所以这一层只做两件事：
 * 1. **分派**：按 `type` 调对应的平台接口，拿一页；
 * 2. **映射**：远端摘要 → UI 直接能渲染的 `IAlbum/IArtist/IMusic` item。
 *
 * 为什么不塞进 `useSearch.ts`：那边是「编排」（并发、状态机、防串词），
 * 这里是「协议细节」（哪个字段对应哪个字段、id 语义、条数上限）。
 * 混在一起以后接第四个平台时又要在一个 300 行的函数里改十处。
 *
 * ⚠️ **不抛错**：任何一家失败都收敛成 `{ data: [], isEnd: true }`。
 * 多平台是并行各取一页，一家挂掉不该让另外两家一起空白
 * （`fetchBuiltinPage` 的 catch 与各平台适配器内部的降级是双保险）。
 */

import PlatformAdapter from "@shared/platform-adapter/renderer";
import type {
    IRemoteAlbumBrief,
    IRemoteArtistBrief,
    IRemoteSheetBrief,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/**
 * 一个内置搜索源的能力声明。
 *
 * `types` 是**能力**而不是期望：某家平台没有歌曲搜索（汽水 `search()` 恒返回 null），
 * 就不该给它建 music 结果桶 —— 否则那个桶永远停在 PENDING，整页一直转圈。
 */
export interface IBuiltinSearchSource {
    /** 结果桶的 key，形如 `@builtin/wy`（与插件 hash 不会冲突） */
    hash: string;
    platform: SheetPlatform;
    label: string;
    /** 该平台**实际支持**的搜索类型 */
    types: readonly IMedia.SupportMediaType[];
}

/** 一页结果（`useSearch` 只需要这两个字段） */
export interface IBuiltinPage<
    T extends IMedia.SupportMediaType = IMedia.SupportMediaType,
> {
    data: IMedia.SupportMediaItem[T][];
    /** 是否已到末尾（true = 不能再翻，UI 显示「没有更多」） */
    isEnd: boolean;
}

/** 每页条数：probe 实测三家专辑/歌单的极限分别是 100/60/30，统一 30 最稳 */
export const BUILTIN_PAGE_SIZE = 30;

/** 歌手接口没有分页参数，一次取这么多当「单页全部」 */
export const BUILTIN_ARTIST_LIMIT = 20;

/**
 * 专辑/歌单/歌手搜索是否支持该媒体类型。
 *
 * 旧版的 `isBuiltinSearchableType` 是「只有歌曲能搜」的硬编码判断，
 * 现在能力写在 `IBuiltinSearchSource.types` 里，这里只是读它。
 *
 * @param source 内置源
 * @param type 媒体类型
 * @returns 该源是否支持该类型
 */
export function isBuiltinSearchableType(
    source: IBuiltinSearchSource,
    type: IMedia.SupportMediaType,
): boolean {
    return source.types.includes(type);
}

/**
 * `IRemoteAlbumBrief` → `IAlbum.IAlbumItem`。
 *
 * 注意几个不能想当然的映射：
 * - `date` 用平台的 `publishDate` **原样字符串**（wy 那边是毫秒时间戳转换后的结果，
 *   各家格式不同，不要在这里 `new Date()`，否则遇到 `2003` 这种只有年份的就变成 1970）；
 * - `description` 强制给空串：`IAlbumItem` 要求该字段必填，而专辑搜索没有简介；
 * - `worksNum` = `songCount`（曲目数），列表上的「N 首」就是它。
 *
 * @param brief 平台返回的专辑摘要
 * @returns 可直接渲染的专辑 item
 */
export function toAlbumItem(brief: IRemoteAlbumBrief): IAlbum.IAlbumItem {
    return {
        id: brief.id,
        platform: brief.platform,
        title: brief.title,
        artwork: brief.artwork,
        artist: brief.artist,
        date: brief.publishDate,
        description: "",
        worksNum: brief.songCount,
    };
}

/**
 * `IRemoteSheetBrief` → `IMusic.IMusicSheetItem`。
 *
 * `description` 用**创建者**：歌单列表的副标题位置本来就是给「谁建的」，
 * 平台返回的 `description` 是一大段介绍文，塞进列表会被截成乱码一样的一行。
 *
 * @param brief 平台返回的歌单摘要
 * @returns 可直接渲染的歌单 item
 */
export function toSheetItem(brief: IRemoteSheetBrief): IMusic.IMusicSheetItem {
    return {
        id: brief.id,
        platform: brief.platform,
        title: brief.title,
        artwork: brief.artwork,
        description: brief.creator,
        worksNum: brief.songCount,
        playCount: brief.playCount,
    };
}

/**
 * `IRemoteArtistBrief` → `IArtist.IArtistItem`。
 *
 * `ArtistItem` 只渲染一个副标题（`description`），所以把「别名 · N 首歌曲 · M 张专辑」
 * 拼成一行；三者都没有时就是空串（组件会渲染空 div，不会崩）。
 *
 * ⚠️ 不要把 `songCount` 塞进 `fans`：`fans` 语义是粉丝数，
 * UI/其它调用点会当粉丝数展示，混用等于显示假数据。
 *
 * @param brief 平台返回的歌手摘要
 * @returns 可直接渲染的歌手 item
 */
export function toArtistItem(
    brief: IRemoteArtistBrief,
): IArtist.IArtistItem {
    const alias = brief.alias?.length ? brief.alias.join(" / ") : "";
    const songText = brief.songCount ? `${brief.songCount} 首歌曲` : "";
    const albumText = brief.albumCount ? `${brief.albumCount} 张专辑` : "";

    return {
        id: String(brief.id ?? ""),
        // 平台脏数据里 name 可能是 null，兜一层空串（IArtistItem.name 必填）
        name: brief.name ?? "",
        platform: brief.platform,
        avatar: brief.avatar ?? "",
        description: [alias, songText, albumText]
            .filter(Boolean)
            .join(" · "),
    };
}

/**
 * 按媒体类型取内置源的**一页**结果。
 *
 * @param source 内置源（能力声明）
 * @param type 媒体类型
 * @param keyword 关键词
 * @param page 页码（从 1 开始）
 * @returns 一页数据 + 是否到底；失败/不支持时为空页
 */
export async function fetchBuiltinPage<T extends IMedia.SupportMediaType>(
    source: IBuiltinSearchSource,
    type: T,
    keyword: string,
    page: number,
): Promise<IBuiltinPage<T>> {
    const { platform } = source;

    try {
        switch (type) {
            case "music": {
                /**
                 * 歌曲：`searchPlatform` 单平台取一页。
                 * 老代码是「一次搜全家再按 platform find」，现在改成逐平台各取一页，
                 * 这样单家失败不会连坐另外两家（返回的是数组，取第一个命中项）。
                 */
                const results = await PlatformAdapter.searchPlatform(
                    platform,
                    keyword,
                    page,
                );
                const hit =
                    results?.find((item) => item.platform === platform) ??
                    results?.[0];
                return {
                    data: (hit?.songs ??
                        []) as unknown as IMedia.SupportMediaItem[T][],
                    // 没命中 = 平台不支持这首歌的搜索，当「到底」处理，别让 UI 一直转圈
                    isEnd: !hit || hit.isEnd,
                };
            }

            case "album": {
                const result = await PlatformAdapter.searchAlbums(
                    platform,
                    keyword,
                    page,
                    BUILTIN_PAGE_SIZE,
                );
                return {
                    data: (result?.items ?? []).map(
                        toAlbumItem,
                    ) as unknown as IMedia.SupportMediaItem[T][],
                    isEnd: result?.isEnd ?? true,
                };
            }

            case "artist": {
                /**
                 * 歌手：接口没有 page 参数（平台一次给一批，按相关度排），
                 * 所以恒 `isEnd: true` —— 只有单页，否则无限滚动会一直请求同一批。
                 */
                const list = await PlatformAdapter.searchArtists(
                    platform,
                    keyword,
                    BUILTIN_ARTIST_LIMIT,
                );
                return {
                    data: (list ?? []).map(
                        toArtistItem,
                    ) as unknown as IMedia.SupportMediaItem[T][],
                    isEnd: true,
                };
            }

            case "sheet": {
                const result = await PlatformAdapter.searchSheets(
                    platform,
                    keyword,
                    page,
                    BUILTIN_PAGE_SIZE,
                );
                return {
                    data: (result?.items ?? []).map(
                        toSheetItem,
                    ) as unknown as IMedia.SupportMediaItem[T][],
                    isEnd: result?.isEnd ?? true,
                };
            }

            default: {
                // lyric 等不走搜索的类型：直接给空页，避免调用方拿到 undefined
                return {
                    data: [] as IMedia.SupportMediaItem[T][],
                    isEnd: true,
                };
            }
        }
    } catch (error) {
        /**
         * 统一降级。
         * `searchPlatform` 按设计「失败会抛」，专辑/歌单/歌手由适配器内部降级；
         * 这里再兜一层，保证 `fetchBuiltinPage` 对调用方**永不抛错**。
         *
         * ⚠️ 降级不等于留痕：必须打一行 warn。早期 `performSearchArtists` 写成
         * `catch {}`，结果接口一挂，上层只看到空列表、控制台什么都没有 ——
         * 排查时只能在「接口挂了 / 筛子筛空了 / 字段改名了」之间猜。
         */
        console.warn(
            `[search] 内置源取页失败 platform=${source.platform} type=${type} page=${page} keyword=${keyword}`,
            error,
        );
        return {
            data: [] as IMedia.SupportMediaItem[T][],
            isEnd: true,
        };
    }
}

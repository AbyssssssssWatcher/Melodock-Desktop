/**
 * @file renderer/core/home-feed/md-library.ts
 * @description 首页「MD（本地）」内容分区的**纯数据逻辑**（无 React / 无 IPC / 无 Dexie）。
 *
 * ## 背景（2026-12-01 用户反馈）
 *
 * 首页平台选择器选中 MD 时，原先会让「专辑」一栏把**本地歌曲**当专辑展示：
 * 每首缓存歌只要带 album 标签就被拼成一张「专辑卡」，点开还是本地音乐列表 ——
 * 用户看到的其实是「一堆本地歌曲」，而不是真正的专辑。
 *
 * ## 口径
 *
 * - **专辑 = 同一专辑下至少有 2 首歌的聚合**（`MD_ALBUM_MIN_TRACKS`）。
 *   只出现过 1 首的专辑名（缓存/散落下载的常见形态）不算专辑，直接不展示；
 * - 占位专辑名（空 / 「未知专辑」/ Unknown 之类）一律不展示；
 * - 收藏 / 订阅歌单是否为空、专辑是否为空，统一由 {@link hasMdLibraryContent}
 *   回答 —— 三栏都空时首页只显示一行引导文案（「暂无收藏，请导入或订阅些歌单吧～」）。
 *
 * 这些规则抽成纯函数是为了能直接单测，也避免 UI 层再写一份不一致的分组逻辑。
 */

/** 本地专辑聚合后的展示项 */
export interface ILocalAlbumGroup {
    /** 稳定 key：`<album> - <artist>`（与本地音乐「专辑」视图同口径） */
    key: string;
    /** 专辑名 */
    title: string;
    /** 专辑歌手（可能为空串） */
    artist: string;
    /** 封面：取该专辑第一首有封面的歌 */
    artwork?: string;
    /** 该专辑在本地曲库里的歌曲数（≥ {@link MD_ALBUM_MIN_TRACKS}） */
    songCount: number;
}

/**
 * 判定「专辑」的最少曲目数。
 *
 * 为什么是 2：用户明确「不得把本地歌曲当专辑内容展示」。只有一首歌的分组
 * 本质就是一首本地歌曲（缓存只下了单曲、专辑里其它歌没下载），把它画成专辑卡
 * 正是这次要修的错。真正成专辑的多首曲目仍然正常展示。
 */
export const MD_ALBUM_MIN_TRACKS = 2;

/** 占位 / 无效专辑名（大小写与首尾空白归一后比较） */
const PLACEHOLDER_ALBUM_NAMES = new Set([
    "未知专辑",
    "未知",
    "unknown",
    "unknown album",
    "n/a",
    "untitled",
]);

/**
 * 专辑名是否可用（非空、不是占位词）。
 *
 * @param album 原始专辑名
 * @returns 可用返回 `true`
 */
export function isValidLocalAlbumName(album?: string): boolean {
    const name = (album ?? "").trim();
    if (!name) {
        return false;
    }
    return !PLACEHOLDER_ALBUM_NAMES.has(name.toLowerCase());
}

/**
 * 把本地曲库按「专辑 - 歌手」分组成本地专辑列表。
 *
 * 过滤规则见文件头：占位专辑名跳过、只有 1 首歌的分组不算专辑。
 *
 * @param songs 本地曲库歌曲
 * @param minTracks 最少曲目数（默认 {@link MD_ALBUM_MIN_TRACKS}；测试可显式传入）
 * @returns 本地专辑列表（按标题排序）
 */
export function groupLocalAlbums(
    songs: readonly IMusic.IMusicItem[],
    minTracks: number = MD_ALBUM_MIN_TRACKS,
): ILocalAlbumGroup[] {
    const map = new Map<string, ILocalAlbumGroup>();
    for (const song of songs ?? []) {
        const album = (song.album ?? "").trim();
        if (!isValidLocalAlbumName(album)) {
            continue;
        }
        const artist = (song.artist ?? "").trim();
        const key = `${album} - ${artist}`;
        const existing = map.get(key);
        if (existing) {
            existing.songCount += 1;
            if (!existing.artwork && song.artwork) {
                existing.artwork = song.artwork;
            }
            continue;
        }
        map.set(key, {
            key,
            title: album,
            artist,
            artwork: song.artwork,
            songCount: 1,
        });
    }
    const threshold = Math.max(1, Math.floor(minTracks));
    return [...map.values()]
        .filter((album) => album.songCount >= threshold)
        .sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * MD 本地三栏（收藏歌单 / 订阅歌单 / 专辑）是否全都为空。
 *
 * 三者都空时首页只显示引导文案，而不是给一片空白。
 *
 * @param counts 三栏各自的条目数
 * @returns 全空返回 `true`
 */
export function hasMdLibraryContent(counts: {
    favorites: number;
    subscriptions: number;
    albums: number;
}): boolean {
    return counts.favorites > 0 || counts.subscriptions > 0 || counts.albums > 0;
}
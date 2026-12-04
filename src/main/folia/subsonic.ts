/**
 * @file main/folia/subsonic.ts
 * @description
 * 把 MeloDock 的曲库**伪装成一台 Subsonic 音乐服务器**。
 *
 * ## 为什么是 Subsonic
 *
 * Folia 的资料库页（侧栏「Navi」）只认 Subsonic / Navidrome 协议：书库墙、专辑页、
 * 搜索、歌单全走 `navidromeService`。所以只要按它的响应形状回数据，页面一行不用改，
 * 也不用自研一套封面墙 —— 这正是用户要的「不重复造轮子，只把数据接过去」。
 *
 * ## 分工
 *
 * 主进程不碰曲库（数据在渲染进程的 IndexedDB 里）。渲染进程把歌单 / 歌曲聚合成
 * {@link IMeloLibrarySnapshot} 推过来，这里只做两件事：
 *
 * 1. 按方法名把快照翻译成 Subsonic 响应体（纯函数，见 {@link buildSubsonicBody}）；
 * 2. 把 `getCoverArt` / `stream` 这类二进制请求解析成可直接取回的地址
 *    （见 {@link resolveCoverUrl} / {@link resolveStreamUrl}），由 HTTP 层代取。
 *
 * ## id 约定
 *
 * 歌曲 id 是渲染进程分配的 `s<n>`，专辑 id 是 `al:<歌单 id>`。Folia 会拿 id 当不透明字符串
 * 来回传（内部转数字只影响它自己的队列键），所以不需要编码原始 `platform:id`。
 */

/** 快照里的一首歌 */
export interface IMeloLibrarySong {
    /** Subsonic 歌曲 id（`s<n>`） */
    id: string;
    /** 歌名 */
    title: string;
    /** 歌手 */
    artist: string;
    /** 所属专辑名（在 MeloDock 里就是歌单名） */
    album: string;
    /** 所属专辑 id */
    albumId: string;
    /** 时长（秒） */
    duration: number;
    /** 音轨号（歌单内序号，从 1 起） */
    track: number;
    /** 直接可播地址（有就支持 `stream`；没有时靠宿主播放，不影响书库浏览） */
    url?: string;
}

/** 快照里的一张「专辑」——在 MeloDock 里对应一个歌单 */
export interface IMeloLibraryAlbum {
    /** 专辑 id（`al:<歌单 id>`） */
    id: string;
    /** 专辑名（歌单名） */
    name: string;
    /** 艺人（统一给 MeloDock，让歌手页有一项可进） */
    artist: string;
    /** 封面直链（远程）；`getCoverArt` 由主进程代取 */
    cover?: string;
    /** 专辑内的歌曲 id（按顺序） */
    songIds: string[];
    /** 创建时间（ISO），`newest` / `recent` 排序用 */
    created?: string;
}

/**
 * 快照里的一张「歌单」（不是专辑）。
 *
 * 和 {@link IMeloLibraryAlbum} 分开是因为两者在 Folia 里落在不同页面：
 * - `albums` → 「专辑」分区的封面墙（MeloDock 的本地歌单，**保持 6 张铺满的观感**）；
 * - `playlists` → 「歌单」分区（每日推荐 / 刷歌曲库 / 账号收藏歌单等虚拟歌单）。
 *
 * 把虚拟歌单塞进 `albums` 会把封面墙撑乱，所以单独开一列。
 */
export interface IMeloLibraryPlaylist {
    /** 歌单 id（`pl:daily` / `pl:shuffle` / `pl:<平台>:<id>`） */
    id: string;
    /** 歌单名 */
    name: string;
    /** 封面直链（远程）；`getCoverArt` 由主进程代取 */
    cover?: string;
    /**
     * 已聚合好的歌曲 id（本地数据，如日推 / 刷歌）。
     *
     * 为空表示「要按需去平台拉」（账号收藏歌单，见 `remote`）。
     */
    songIds?: string[];
    /** 创建时间（ISO）；不给就落 {@link EPOCH} */
    created?: string;
}

/** 渲染进程推来的整份曲库快照 */
export interface IMeloLibrarySnapshot {
    /** 服务器显示名 */
    name?: string;
    albums: IMeloLibraryAlbum[];
    songs: IMeloLibrarySong[];
    /** 只出现在「歌单」分区的虚拟歌单（可选，旧快照没有这一列也照常工作） */
    playlists?: IMeloLibraryPlaylist[];
}

/** Subsonic 请求参数（查询串里的键值，已去重为最后一个） */
export type SubsonicParams = Record<string, string>;

/** 空快照：Folia 打开时显示空书架，而不是报错 */
export const EMPTY_LIBRARY_SNAPSHOT: IMeloLibrarySnapshot = { name: "MeloDock", albums: [], songs: [] };

/** 歌手 id（全部专辑都挂在这一个歌手下面） */
const ARTIST_ID = "ar:melodock";
/** 固定时间戳：每次请求都一样，避免 Folia 认为列表一直在变 */
const EPOCH = "2020-01-01T00:00:00.000Z";
/** 单页上限（Folia 的墙一次要 50 张，`random` 要 100 首） */
const MAX_PAGE = 200;

/** 取整数参数 */
const readInt = (params: SubsonicParams, key: string, fallback: number): number => {
    const raw = Number(params[key]);
    return Number.isFinite(raw) ? Math.trunc(raw) : fallback;
};

/**
 * 按快照建索引。
 *
 * @param snapshot 曲库快照
 * @returns 歌曲表与专辑表（专辑已带上总时长）
 */
const indexLibrary = (snapshot: IMeloLibrarySnapshot) => {
    const songById = new Map<string, IMeloLibrarySong>();
    for (const song of snapshot.songs || []) {
        songById.set(song.id, song);
    }
    const albumById = new Map<string, IMeloLibraryAlbum & { duration: number }>();
    for (const album of snapshot.albums || []) {
        const duration = (album.songIds || []).reduce(
            (total, id) => total + (songById.get(id)?.duration ?? 0),
            0,
        );
        albumById.set(album.id, { ...album, duration });
    }
    const playlistById = new Map<string, IMeloLibraryPlaylist & { duration: number }>();
    for (const playlist of snapshot.playlists || []) {
        const duration = (playlist.songIds || []).reduce(
            (total, id) => total + (songById.get(id)?.duration ?? 0),
            0,
        );
        playlistById.set(playlist.id, { ...playlist, duration });
    }
    return { songById, albumById, playlistById };
};

type IndexedAlbum = IMeloLibraryAlbum & { duration: number };
type IndexedPlaylist = IMeloLibraryPlaylist & { duration: number };

/**
 * 一张歌单的 Subsonic 形状（`playlists.playlist[]` 与 `playlist` 共用）。
 *
 * @param playlist 索引后的歌单
 * @returns SubsonicPlaylist
 */
const toPlaylistJson = (playlist: IndexedPlaylist): Record<string, unknown> => ({
    id: playlist.id,
    name: playlist.name,
    comment: "",
    owner: "MeloDock",
    public: false,
    songCount: playlist.songIds?.length ?? 0,
    duration: Math.round(playlist.duration),
    created: playlist.created || EPOCH,
    changed: playlist.created || EPOCH,
    ...(playlist.cover ? { coverArt: playlist.id } : {}),
});

/**
 * 把歌单映射成「专辑」形状，只为了复用 {@link toSongJson} 的封面逻辑。
 *
 * @param playlist 索引后的歌单
 * @returns 伪专辑
 */
const asAlbumShape = (playlist: IndexedPlaylist): IndexedAlbum => ({
    id: playlist.id,
    name: playlist.name,
    artist: "MeloDock",
    cover: playlist.cover,
    songIds: playlist.songIds ?? [],
    duration: playlist.duration,
    created: playlist.created,
});

/**
 * 一张专辑的 Subsonic 形状。
 *
 * @param album 索引后的专辑
 * @returns SubsonicAlbum
 */
const toAlbumJson = (album: IndexedAlbum): Record<string, unknown> => ({
    id: album.id,
    name: album.name,
    artist: album.artist,
    artistId: ARTIST_ID,
    artists: [{ id: ARTIST_ID, name: album.artist }],
    // 有封面才给 coverArt，否则 Folia 会去请求一个必然 404 的 id
    ...(album.cover ? { coverArt: album.id } : {}),
    songCount: album.songIds.length,
    duration: Math.round(album.duration),
    playCount: 0,
    created: album.created || EPOCH,
});

/**
 * 一首歌的 Subsonic 形状。
 *
 * @param song 歌曲
 * @param album 所属专辑（用来补封面）
 * @returns SubsonicSong
 */
const toSongJson = (song: IMeloLibrarySong, album: IndexedAlbum | undefined): Record<string, unknown> => ({
    id: song.id,
    parent: song.albumId,
    isDir: false,
    title: song.title,
    album: song.album,
    artist: song.artist,
    track: song.track,
    ...(album?.cover ? { coverArt: album.id } : {}),
    // size/contentType/suffix 是必填字段：宿主并不提供文件下载，给一组合法占位值。
    size: 0,
    contentType: "audio/mpeg",
    suffix: "mp3",
    duration: Math.max(0, Math.round(song.duration)),
    path: `${song.album}/${song.title}`,
    albumId: song.albumId,
    artistId: ARTIST_ID,
    type: "music",
    isVideo: false,
    created: EPOCH,
});

/**
 * 查找封面直链。
 *
 * @param snapshot 曲库快照
 * @param id `getCoverArt` 的 id（就是专辑 id）
 * @returns 远程封面地址；找不到时为 null
 */
export const resolveCoverUrl = (snapshot: IMeloLibrarySnapshot, id: string): string | null => {
    const album = (snapshot.albums || []).find(item => item.id === id);
    if (album?.cover) {
        return album.cover;
    }
    // 虚拟歌单（日推 / 刷歌 / 账号收藏）在另一列，同样按自己的 id 给封面
    const playlist = (snapshot.playlists || []).find(item => item.id === id);
    if (playlist?.cover) {
        return playlist.cover;
    }
    // 兜底：把歌曲 id 当封面 id 也认（Folia 某些列表会拿 song 的 coverArt）
    const song = (snapshot.songs || []).find(item => item.id === id);
    if (!song) {
        return null;
    }
    const owner =
        (snapshot.albums || []).find(item => item.id === song.albumId) ??
        (snapshot.playlists || []).find(item => item.id === song.albumId);
    return owner?.cover ?? null;
};

/**
 * 查找可直连的音频地址。
 *
 * @param snapshot 曲库快照
 * @param id 歌曲 id
 * @returns 音频地址；没有就直接返回 null（播放本就走宿主，不依赖这个端点）
 */
export const resolveStreamUrl = (snapshot: IMeloLibrarySnapshot, id: string): string | null => {
    const song = (snapshot.songs || []).find(item => item.id === id);
    return song?.url ?? null;
};

/**
 * 把快照翻译成 Subsonic 响应体。
 *
 * 返回值只包含要并进 `subsonic-response` 的字段（`status` / `version` 由 HTTP 层补）。
 *
 * @param snapshot 曲库快照
 * @param method 方法名（`getAlbumList2` 等，已去掉 `.view` 后缀）
 * @param params 查询参数
 * @returns 响应体字段
 */
export const buildSubsonicBody = (
    snapshot: IMeloLibrarySnapshot,
    method: string,
    params: SubsonicParams = {},
): Record<string, unknown> => {
    const { songById, albumById, playlistById } = indexLibrary(snapshot);
    const albums = Array.from(albumById.values());

    switch (method) {
        case "ping":
            return {};

        case "getLicense":
            return { license: { valid: true, email: "melodock@local", licenseExpires: "2099-01-01T00:00:00.000Z" } };

        case "getUser":
            return {
                user: {
                    username: params.u || "melodock",
                    email: "melodock@local",
                    scrobblingEnabled: false,
                    adminRole: false,
                    settingsRole: false,
                    downloadRole: false,
                    uploadRole: false,
                    playlistRole: false,
                    coverArtRole: true,
                    commentRole: false,
                    shareRole: false,
                    videoConversionRole: false,
                    jukeboxRole: false,
                    streamRole: true,
                },
            };

        case "getMusicFolders":
            return { musicFolders: { musicFolder: [{ id: 0, name: snapshot.name || "MeloDock" }] } };

        // 声明「没有任何 OpenSubsonic 扩展」：Folia 会据此关掉依赖扩展的功能（如播放上报），
        // 而不是发了请求再失败。
        case "getOpenSubsonicExtensions":
            return { openSubsonicExtensions: [] };

        case "getAlbumList2": {
            const type = params.type || "alphabeticalByName";
            const size = Math.min(MAX_PAGE, Math.max(1, readInt(params, "size", 50)));
            const offset = Math.max(0, readInt(params, "offset", 0));
            const ordered = orderAlbums(albums, type);
            return { albumList2: { album: ordered.slice(offset, offset + size).map(toAlbumJson) } };
        }

        case "getAlbum": {
            const album = albumById.get(params.id || "");
            if (!album) {
                return {};
            }
            const song = album.songIds
                .map(id => songById.get(id))
                .filter((item): item is IMeloLibrarySong => Boolean(item))
                .map(item => toSongJson(item, album));
            return { album: { ...toAlbumJson(album), song } };
        }

        case "getSong": {
            const song = songById.get(params.id || "");
            if (!song) {
                return {};
            }
            return { song: toSongJson(song, albumById.get(song.albumId)) };
        }

        case "getRandomSongs": {
            const size = Math.min(MAX_PAGE, Math.max(1, readInt(params, "size", 100)));
            const songs = snapshot.songs || [];
            return {
                randomSongs: {
                    song: stableShuffle(songs)
                        .slice(0, size)
                        .map(item => toSongJson(item, albumById.get(item.albumId))),
                },
            };
        }

        // 收藏 / 播放历史都在 MeloDock 里，Folia 这边的「心动」暂不落库：返回空列表而不是错误。
        case "getStarred2":
            return { starred2: { song: [] } };

        case "getArtists":
            return {
                artists: {
                    ignoredArticles: "The El La Los Las Le Les",
                    index: albums.length
                        ? [{ name: "M", artist: [{ id: ARTIST_ID, name: "MeloDock", albumCount: albums.length }] }]
                        : [],
                },
            };

        case "getArtist": {
            if (params.id && params.id !== ARTIST_ID) {
                return {};
            }
            return {
                artist: {
                    id: ARTIST_ID,
                    name: "MeloDock",
                    albumCount: albums.length,
                    album: orderAlbums(albums, "alphabeticalByName").map(toAlbumJson),
                },
            };
        }

        case "search3": {
            const query = (params.query || "").trim().toLowerCase();
            const matchAlbum = (album: IndexedAlbum): boolean =>
                !query || album.name.toLowerCase().includes(query);
            const matchSong = (song: IMeloLibrarySong): boolean =>
                !query
                || song.title.toLowerCase().includes(query)
                || song.artist.toLowerCase().includes(query)
                || song.album.toLowerCase().includes(query);
            const albumCount = Math.max(0, readInt(params, "albumCount", 20));
            const songCount = Math.max(0, readInt(params, "songCount", 20));
            return {
                searchResult3: {
                    artist: albums.length
                        ? [{ id: ARTIST_ID, name: "MeloDock", albumCount: albums.length }]
                        : [],
                    album: albums.filter(matchAlbum).slice(0, albumCount).map(toAlbumJson),
                    song: (snapshot.songs || [])
                        .filter(matchSong)
                        .slice(0, songCount)
                        .map(item => toSongJson(item, albumById.get(item.albumId))),
                },
            };
        }

        case "getPlaylists":
            return {
                playlists: {
                    // 虚拟歌单（每日推荐 / 刷歌 / 账号收藏）放最前：它们是「今天该听什么」，
                    // 比本地歌单更该先看到；MeloDock 的本地歌单继续跟在后面。
                    playlist: [
                        ...Array.from(playlistById.values()).map(toPlaylistJson),
                        ...albums.map(album => toPlaylistJson({ ...album, songIds: album.songIds ?? [] })),
                    ],
                },
            };

        case "getPlaylist": {
            const album = albumById.get(params.id || "");
            if (album) {
                return {
                    playlist: {
                        id: album.id,
                        name: album.name,
                        owner: "MeloDock",
                        public: false,
                        songCount: album.songIds.length,
                        duration: Math.round(album.duration),
                        created: album.created || EPOCH,
                        changed: album.created || EPOCH,
                        entry: album.songIds
                            .map(id => songById.get(id))
                            .filter((item): item is IMeloLibrarySong => Boolean(item))
                            .map(item => toSongJson(item, album)),
                    },
                };
            }

            const playlist = playlistById.get(params.id || "");
            if (!playlist) {
                return {};
            }
            // 虚拟歌单的歌曲已经在快照里（日推 / 刷歌）；账号收藏歌单在 Step 2 由桥懒加载。
            const shape = asAlbumShape(playlist);
            return {
                playlist: {
                    ...toPlaylistJson(playlist),
                    entry: (playlist.songIds ?? [])
                        .map(id => songById.get(id))
                        .filter((item): item is IMeloLibrarySong => Boolean(item))
                        .map(item => toSongJson(item, shape)),
                },
            };
        }

        // 歌词：Folia 会先问一次，拿不到就走自己的在线歌词源。MeloDock 这边返回空列表即可。
        case "getLyricsBySongId":
            return { lyricsList: { structuredLyrics: [] } };
        case "getLyrics":
            return {};

        // 写操作一律当作成功但什么都不做：MeloDock 才是曲库的唯一真相，
        // Folia 侧的增删改不该在宿主里落库（也不该报错弹窗）。
        case "star":
        case "unstar":
        case "scrobble":
        case "createPlaylist":
        case "updatePlaylist":
        case "deletePlaylist":
        case "setRating":
            return {};

        default:
            return {};
    }
};

/**
 * 按 `getAlbumList2` 的 type 排序。
 *
 * @param albums 专辑
 * @param type Subsonic 的排序类型
 * @returns 排好序的新数组
 */
const orderAlbums = (albums: IndexedAlbum[], type: string): IndexedAlbum[] => {
    const copy = albums.slice();
    if (type === "newest" || type === "recent") {
        return copy.reverse();
    }
    if (type === "random") {
        return stableShuffle(copy);
    }
    // alphabeticalByName / alphabeticalByArtist / frequent：都按名字，顺序稳定。
    return copy.sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
};

/**
 * 稳定洗牌（同样的输入永远同样顺序）。
 *
 * 用哈希当排序键：Folia 的「随机」分区刷新一次不会整个墙跳动。
 *
 * @param items 输入
 * @returns 打乱后的新数组
 */
const stableShuffle = <T extends { id: string }>(items: T[]): T[] => {
    const keyed = items.map(item => {
        let hash = 0;
        for (let index = 0; index < item.id.length; index++) {
            hash = (hash * 31 + item.id.charCodeAt(index)) | 0;
        }
        return { item, key: hash };
    });
    keyed.sort((left, right) => left.key - right.key);
    return keyed.map(entry => entry.item);
};

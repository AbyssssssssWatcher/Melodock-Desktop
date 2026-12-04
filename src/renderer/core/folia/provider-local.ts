/**
 * @file renderer/core/folia/provider-local.ts
 * @description
 * MD 本地曲库 → Folia raw / 播放条目的**纯映射**（本地同步第 1 步出列表、第 2 步取址）。
 *
 * 这里只做「排序 / 分页 / 字段映射 / 取址地址判定」，不碰 store、不碰 IndexedDB，
 * 因此可以直接被单测覆盖（见 `__tests__/provider-local.test.ts`）。
 * 真正取数据的那一层在 `provider-source.ts` 的 `case "local"` 与 `findSongForStream`。
 *
 * id 约定：`local::<歌曲在宿主侧的 id>`。宿主侧 id 是 `MD5(绝对路径)`
 * （见 `webworkers/local-file-watcher.ts`），与在线平台的 `<platform>::<id>` 不会撞。
 */

import { localPluginName } from "@/common/constant";
import { buildMediaCacheUrl, isMediaCacheUrl } from "@shared/media-cache/renderer";

/** Folia 侧本地歌曲 id 的前缀 */
export const LOCAL_SONG_ID_PREFIX = "local::";

/**
 * 一页最多给多少首。
 *
 * 本地曲库可能有几千首，一次全发给 webview 会让 IPC 与 Folia 的列表渲染都变慢；
 * 200 与主进程合并窗口 `MERGE_WINDOW_MAX` 同一量级，翻页体验一致。
 */
export const LOCAL_PAGE_LIMIT = 200;

/**
 * 本地曲库条目的最小形状（`localMusicListStore` 的元素）。
 *
 * 刻意只用结构类型、不 import `IMusic.IMusicItem`：纯函数模块要能被
 * `tsx --test` 单独跑，不依赖渲染层的全局类型声明。
 */
export interface ILocalMusicEntry {
    /** `MD5(绝对路径)` */
    id: string;
    title?: string;
    /** MD 用 `" / "` 连接多个歌手 */
    artist?: string;
    album?: string;
    /** 时长（秒） */
    duration?: number;
    /** 封面：可能是 http(s)、也可能是 data:base64 */
    artwork?: string;
    /** 本地绝对路径 */
    "$$localPath"?: string;
    /** true = 播放缓存文件（`.mdc`） */
    "$$cacheFile"?: boolean;
    /**
     * 播放地址。
     *
     * 扫描条目是 `file://`；`.mdc` 条目在 `local-music` 补全时被改写成
     * `melodock-cache://`（见 `enrichCacheMusicItems`）。
     */
    url?: string;
    /** 缓存键 `${platform}:${songId}:${quality}`（仅 `.mdc` 有） */
    "$$cacheKey"?: string;
}

/**
 * 传给 Folia 的本地歌曲 raw。
 *
 * 前 6 个字段与 `IFoliaSongRaw` 同构（Folia 的归一化认这套名字）；
 * `filePath` / `isCache` 是给第 2 步「播放解析」用的额外信息，Folia 侧会忽略。
 */
export interface IFoliaLocalSongRaw {
    id: string;
    name: string;
    artists: string[];
    album?: string;
    coverUrl?: string;
    durationMs?: number;
    filePath?: string;
    isCache: boolean;
    /**
     * 所属文件夹名（Folia 本地页「文件夹」分类按它分组）。
     *
     * 规则见 {@link localStorageFolderName}：缓存文件固定「缓存」，其余取
     * `$$localPath` 的父目录名（`F:\Music\a.mp3` → `Music`）。
     */
    folderName: string;
}

/** 一页本地歌曲 */
export interface IFoliaLocalPage {
    items: IFoliaLocalSongRaw[];
    hasMore: boolean;
    nextOffset: number;
}

/** 本地歌曲 id：`local::<MD5>` */
export function localSongRefId(songId: string): string {
    return `${LOCAL_SONG_ID_PREFIX}${songId}`;
}

/**
 * 拆 MD 的多歌手字符串（`"A / B"`）。
 *
 * 只按 `" / "` 拆（与 MD 写入时的连接符一致），再做去空白 / 去空项：
 * 单个歌手名里带空格是常态，不能用更宽松的分隔符。
 */
export function splitLocalArtists(artist: unknown): string[] {
    return String(artist ?? "")
        .split(" / ")
        .map((name) => name.trim())
        .filter(Boolean);
}

/**
 * 本地封面只发 http(s)。
 *
 * 为什么必须过滤：本地曲库的封面大量是 `data:image/...;base64,...`
 * （ID3 内嵌封面），一首几 MB；几百首一起塞进 provider 应答会让 IPC 与
 * JSON 序列化直接卡住。`file://` / `melodock-cache://` 同理不给 Folia 发
 * （它加载不了，会显示破图）。
 *
 * @param artwork 原始封面地址
 * @returns 可用的 http(s) 地址；不合法时 undefined
 */
export function pickLocalCoverUrl(artwork: unknown): string | undefined {
    const raw = typeof artwork === "string" ? artwork.trim() : "";
    return /^https?:\/\//i.test(raw) ? raw : undefined;
}

/** MD 的时长是秒（可能是小数），Folia raw 要毫秒整数 */
function durationMsOf(duration: unknown): number | undefined {
    const seconds = Number(duration);
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return undefined;
    }
    return Math.round(seconds * 1000);
}

/** 播放缓存文件（`.mdc`）在 Folia 本地页里的「文件夹」名。 */
export const LOCAL_CACHE_FOLDER_NAME = "缓存";

/** 拿不到父目录名时的兜底「文件夹」名。 */
export const LOCAL_FOLDER_NAME_FALLBACK = "本地";

/**
 * 本地条目所属的「文件夹」名（Folia 本地页按它分组）。
 *
 * - 播放缓存（`$$cacheFile === true`）一律「缓存」——缓存目录里还有按平台 / 音质
 *   分的子目录，逐层展示没有意义；
 * - 其余取 `$$localPath` 的**父目录名**：`F:\Music\a.mp3` → `Music`、
 *   `F:\Music\cache\a.mdc` → `cache`；
 * - 没有路径 / 只有文件名 / 路径全是分隔符时回落「本地」。
 *
 * 同时兼容 Windows（`\`）与 POSIX（`/`）分隔符，并忽略末尾多余的斜杠。
 */
export function localStorageFolderName(song: ILocalMusicEntry): string {
    if (song?.["$$cacheFile"] === true) {
        return LOCAL_CACHE_FOLDER_NAME;
    }
    const localPath = String(song?.["$$localPath"] ?? "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/\/+$/, "");
    if (!localPath) {
        return LOCAL_FOLDER_NAME_FALLBACK;
    }
    const segments = localPath.split("/").filter(Boolean);
    // 最后一段是文件名，父目录在它前面；只有一段（如 `a.mp3`）时没有父目录。
    const parent = segments.length >= 2 ? segments[segments.length - 2] : "";
    return parent || LOCAL_FOLDER_NAME_FALLBACK;
}

/** 稳定排序的比较键：标题（NFKC 归一，大小写不敏感）+ id */
function titleKeyOf(song: ILocalMusicEntry): string {
    return String(song?.title ?? "").normalize("NFKC").toLowerCase();
}

/**
 * 本地歌曲的比较器：先标题、再 id。
 *
 * 加 id 作第二关键字是**必需的**：本地曲库里有大量同名文件
 * （同一首歌的多份拷贝 / 不同歌手的同名翻唱），只按标题排的话
 * 每次 `sort` 的相对顺序取决于输入顺序，翻页时会出现重复或漏歌。
 */
export function compareLocalSongs(a: ILocalMusicEntry, b: ILocalMusicEntry): number {
    const titleA = titleKeyOf(a);
    const titleB = titleKeyOf(b);
    if (titleA !== titleB) {
        return titleA < titleB ? -1 : 1;
    }
    const idA = String(a?.id ?? "");
    const idB = String(b?.id ?? "");
    if (idA === idB) {
        return 0;
    }
    return idA < idB ? -1 : 1;
}

/**
 * 按 `(title, id)` 排序并丢掉没有 id 的条目。
 *
 * 没有 id 的条目拼出来的 id 会是裸 `local::`，Folia 侧会当成同一首歌
 * （点击、播放、收藏全互相串），所以宁可不给。
 *
 * @param songs 本地曲库全量
 * @returns 排序后的新数组（不改入参）
 */
export function sortLocalSongs(songs: readonly ILocalMusicEntry[]): ILocalMusicEntry[] {
    return (songs ?? []).filter((song) => Boolean(song?.id)).sort(compareLocalSongs);
}

/**
 * 一条本地歌曲 → Folia raw。
 *
 * @param song 本地曲库条目
 * @returns Folia 能归一化的 raw
 */
export function toLocalSongRaw(song: ILocalMusicEntry): IFoliaLocalSongRaw {
    const raw: IFoliaLocalSongRaw = {
        id: localSongRefId(String(song.id)),
        name: String(song.title ?? "").trim() || "未知歌曲",
        artists: splitLocalArtists(song.artist),
        isCache: song["$$cacheFile"] === true,
        folderName: localStorageFolderName(song),
    };
    if (song.album) {
        raw.album = song.album;
    }
    const coverUrl = pickLocalCoverUrl(song.artwork);
    if (coverUrl) {
        raw.coverUrl = coverUrl;
    }
    const durationMs = durationMsOf(song.duration);
    if (durationMs !== undefined) {
        raw.durationMs = durationMs;
    }
    if (song["$$localPath"]) {
        raw.filePath = song["$$localPath"];
    }
    return raw;
}

/**
 * 取一页本地歌曲。
 *
 * 每次都对全量重新排序（而不是依赖 store 的插入顺序）：曲库是文件监听
 * 增量写入的，顺序不可预测，靠「只排一次」会在新增文件后错位。
 *
 * `limit` 会被夹到 `[1, LOCAL_PAGE_LIMIT]`，防止 Folia 传个巨大值把整库塞过去。
 *
 * @param songs 本地曲库全量
 * @param offset 起始下标（负数按 0 处理）
 * @param limit 每页条数（非法值回落 {@link LOCAL_PAGE_LIMIT}）
 * @returns `{ items, hasMore, nextOffset }`
 */
export function pageLocalSongs(
    songs: readonly ILocalMusicEntry[],
    offset = 0,
    limit = LOCAL_PAGE_LIMIT,
): IFoliaLocalPage {
    const sorted = sortLocalSongs(songs);
    const start = Math.max(0, Math.trunc(Number(offset)) || 0);
    const rawLimit = Math.trunc(Number(limit));
    const size = Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, LOCAL_PAGE_LIMIT)
        : LOCAL_PAGE_LIMIT;
    const items = sorted.slice(start, start + size).map(toLocalSongRaw);
    // 越界时 nextOffset 必须回原 offset：回 `start + 0` 会让 Folia 反复请求同一页
    const nextOffset = items.length > 0 ? start + items.length : start;
    return {
        items,
        hasMore: nextOffset < sorted.length,
        nextOffset,
    };
}

// ---------------------------------------------------------------------------
// 播放解析（本地同步第 2 步）：`local::<MD5>` → 可直接交给 MeloDock 播放器的条目
// ---------------------------------------------------------------------------

/**
 * 本地歌曲的**播放条目**（`IMusic.IMusicItem` 的结构子集）。
 *
 * 单独声明而不是直接用 `IMusic.IMusicItem`：本模块要能被 `tsx --test` 单独跑，
 * 不依赖渲染层的全局命名空间；结构上仍可赋值给 `IMusic.IMusicItem`。
 */
export interface ILocalPlayItem {
    /** 固定 `本地`（`localPluginName`）——播放器据此走本地插件取址 */
    platform: string;
    /** 宿主侧 id（`MD5(绝对路径)`） */
    id: string;
    title: string;
    artist: string;
    album?: string;
    artwork?: string;
    /** 时长（秒） */
    duration?: number;
    /** 可播地址：缓存文件是 `melodock-cache://`，普通文件是 `file://` */
    url: string;
    "$$localPath"?: string;
    "$$cacheFile": boolean;
}

/**
 * 取址依赖。
 *
 * 只有「绝对路径 → `file://`」需要注入：那一步要用 preload 暴露的
 * `pathToFileURL`，而 `@shared/utils/renderer` 在模块顶层读 `window`，
 * 不能进这个纯函数模块（否则单测进程直接崩）。
 */
export interface ILocalPlayUrlDeps {
    /**
     * 绝对路径 → 可播地址。
     *
     * 生产实现是 `fsUtil.addFileScheme`（与扫描器 `parseLocalMusicItem` 同一口径）。
     */
    fileUrl: (filePath: string) => string;
}

/**
 * `local::<MD5>` → 宿主侧 id。
 *
 * @param refId Folia 侧的本地歌曲 id
 * @returns 宿主侧 id；不是本地 id（或是裸 `local::`）时 null
 */
export function localSongHostIdOf(refId: string): string | null {
    if (typeof refId !== "string" || !refId.startsWith(LOCAL_SONG_ID_PREFIX)) {
        return null;
    }
    const id = refId.slice(LOCAL_SONG_ID_PREFIX.length).trim();
    return id || null;
}

/**
 * 本地歌曲的可播地址。
 *
 * - `.mdc`（播放缓存）：**绝不能**用 `file://` —— 文件前 16 字节是私有魔数，
 *   只有 `melodock-cache://` 能读（主进程跳魔数 + 支持 Range）。地址优先取
 *   `local-music` 补全时写好的 `url`，没有就用 `$$cacheKey` 现拼；两者都没有
 *   （索引与文件名都反解不出键的孤儿文件）返回 null，宁可不播也不给坏地址。
 * - 普通文件：以 `$$localPath` 为准现拼（扫描器写进 store 的 `url` 同源，
 *   但以路径为准可以躲过历史数据里被改坏的 url）。
 *
 * @param song 本地曲库条目
 * @param deps 取址依赖
 * @returns 可播地址；无法播放时 null
 */
export function localPlayUrlOf(song: ILocalMusicEntry, deps: ILocalPlayUrlDeps): string | null {
    const url = String(song?.url ?? "").trim();
    if (song?.["$$cacheFile"] === true) {
        if (isMediaCacheUrl(url)) {
            return url;
        }
        const cacheKey = String(song["$$cacheKey"] ?? "").trim();
        return cacheKey ? buildMediaCacheUrl(cacheKey) : null;
    }
    const localPath = String(song?.["$$localPath"] ?? "").trim();
    if (localPath) {
        return deps.fileUrl(localPath);
    }
    return url || null;
}

/**
 * `local::<MD5>` → 可直接交给播放器的条目。
 *
 * ## 为什么必须带 `url`
 *
 * 本地插件的取址只有一句 `addFileScheme(musicItem.url)`
 * （见 `shared/plugin-manager/main/internal-plugins/local-plugin.ts`）。
 * 没有 url 的条目会当场抛错，表现为「点了本地歌没声音」；而半截条目正是
 * `splitRawId("local::x")` 会造出来的形状，所以取址入口必须先在这里拦下。
 *
 * @param songs 本地曲库全量（`localMusicListStore`）
 * @param refId Folia 侧的本地歌曲 id（`local::<MD5>`）
 * @param deps 取址依赖
 * @returns 播放条目；不是本地 id / 曲库里没有 / 取不到地址时 null
 */
export function findLocalPlayItem(
    songs: readonly ILocalMusicEntry[],
    refId: string,
    deps: ILocalPlayUrlDeps,
): ILocalPlayItem | null {
    const hostId = localSongHostIdOf(refId);
    if (!hostId) {
        return null;
    }
    const song = (songs ?? []).find((item) => String(item?.id ?? "") === hostId);
    if (!song) {
        return null;
    }
    const url = localPlayUrlOf(song, deps);
    if (!url) {
        return null;
    }

    const item: ILocalPlayItem = {
        platform: localPluginName,
        id: hostId,
        title: String(song.title ?? "").trim() || "未知歌曲",
        artist: String(song.artist ?? "").trim() || "未知歌手",
        url,
        "$$cacheFile": song["$$cacheFile"] === true,
    };
    const album = String(song.album ?? "").trim();
    if (album) {
        item.album = album;
    }
    const artwork = String(song.artwork ?? "").trim();
    if (artwork) {
        item.artwork = artwork;
    }
    const duration = Number(song.duration);
    if (Number.isFinite(duration) && duration > 0) {
        item.duration = duration;
    }
    const localPath = String(song["$$localPath"] ?? "").trim();
    if (localPath) {
        item["$$localPath"] = localPath;
    }
    return item;
}
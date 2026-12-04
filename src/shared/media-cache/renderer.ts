/**
 * @file media-cache/renderer.ts
 * @description
 * 播放缓存客户端（渲染进程侧）。
 *
 * 全部方法**永不抛错**：缓存是加速手段，任何一步失败都该退回网络播放，
 * 不该让用户看到「缓存坏了所以不能放」。
 */

/** 缓存统计 */
export interface IMediaCacheStats {
    count: number;
    bytes: number;
    dir: string;
}

/** 命中缓存时返回的内容 */
export interface ICachedMedia {
    /** 本地播放地址（自定义协议） */
    url: string;
    /** 落盘时的实测参数，用于离线时仍能显示档位 */
    format?: Record<string, unknown>;
    /** 落盘字节数（R8：缓存命中也能显示大小；旧索引由 size 回落，缺失不填） */
    measuredBytes?: number;
    /** 落盘时的原生档位 */
    native?: string;
    /** 落盘时命中的源 id */
    sourceId?: string;
}

/** 索引条目（`listMediaCacheEntries` 的返回项） */
export interface IMediaCacheEntryInfo {
    /** 缓存键 `${platform}:${songId}:${quality}` */
    key: string;
    /** 文件名（不含目录） */
    file: string;
    /** 音频字节数 */
    size: number;
    /** 原生档位 */
    native?: string;
    /** 落盘时实测的时长（秒） */
    duration?: number;
}

/** 从缓存文件里解析出的音频标签 */
export interface IMediaCacheAudioMeta {
    title?: string;
    artist?: string;
    album?: string;
    duration?: number;
    /** 封面地址（来自落盘时写的旁车元数据） */
    artwork?: string;
}

/**
 * 落盘时随车携带的歌曲元数据。
 *
 * 主进程会把它写成与音频同目录的旁车 JSON（`<file>.meta.json`），
 * 这样即使源文件没有内嵌标签，本地音乐列表也能显示真实歌名/歌手/专辑/封面。
 */
export interface IMediaCacheSaveMeta {
    title?: string;
    artist?: string;
    album?: string;
    artwork?: string;
    duration?: number;
}

/** 自定义协议的前缀（与主进程 `MEDIA_CACHE_SCHEME` 逐字一致） */
export const MEDIA_CACHE_URL_PREFIX = "melodock-cache://local/";

/**
 * 由缓存键拼出可播放地址。
 *
 * 主进程只认 `melodock-cache://local/<encodeURIComponent(key)>` 这一种形态，
 * 两处各拼一次字符串迟早会不一致，所以统一走这里。
 *
 * @param key 缓存键
 * @returns 自定义协议地址
 */
export function buildMediaCacheUrl(key: string): string {
    return `${MEDIA_CACHE_URL_PREFIX}${encodeURIComponent(key)}`;
}

/** 判断一个地址是不是播放缓存地址 */
export function isMediaCacheUrl(url?: string | null): boolean {
    return typeof url === "string" && url.startsWith("melodock-cache:");
}

/** preload 暴露的模块形态 */
interface IMediaCacheBridge {
    lookup: (key: string) => Promise<ICachedMedia | null>;
    save: (
        url: string,
        key: string,
        format?: Record<string, unknown>,
        native?: string,
        sourceId?: string,
        meta?: IMediaCacheSaveMeta,
    ) => Promise<boolean>;
    clear: () => Promise<boolean>;
    stats: () => Promise<IMediaCacheStats>;
    invalidate: (cacheUrl: string, onlyIfCorrupt?: boolean) => Promise<boolean>;
    list: () => Promise<IMediaCacheEntryInfo[]>;
    readMeta: (filePath: string) => Promise<IMediaCacheAudioMeta | null>;
}

/**
 * 取 preload 桥。
 *
 * **必须在函数里取**：`renderer.ts` 会被 `media-source` 引用，而那边的单测
 * 跑在纯 Node 里（没有 window）。模块顶层读 window 会直接把测试进程打挂。
 *
 * @returns 桥；非渲染环境返回 undefined
 */
function getBridge(): IMediaCacheBridge | undefined {
    if (typeof window === "undefined") {
        return undefined;
    }
    return (window as unknown as Record<string, IMediaCacheBridge>)["@shared/media-cache"];
}

/**
 * 桥是否可用。
 *
 * 用于**避免无谓的 await**：单测跑在 Node 里没有桥，
 * 每次都 await 一个恒 null 的 IPC 会让调用链多一个微任务，
 * 依赖「同步进入取址」的用例会挂住。
 *
 * @returns 是否可用
 */
export function isMediaCacheAvailable(): boolean {
    return Boolean(getBridge());
}

/**
 * 生成缓存键（与主进程 `cacheKey` 保持一致）。
 *
 * @param platform 平台
 * @param songId 歌曲 id
 * @param quality 请求档位
 * @returns 键
 */
export function mediaCacheKey(platform: string, songId: string, quality: string): string {
    return `${platform}:${songId}:${quality}`;
}

/**
 * 查缓存。
 *
 * @param key 缓存键
 * @returns 本地播放地址；没有则 null
 */
export async function lookupMediaCache(key: string): Promise<ICachedMedia | null> {
    try {
        return (await getBridge()?.lookup(key)) ?? null;
    } catch {
        return null;
    }
}

/**
 * 后台存缓存（不等待）。
 *
 * @param url 音频地址
 * @param key 缓存键
 * @param format 实测参数
 * @param native 原生档位
 * @param sourceId 命中的源
 * @param meta 歌曲元数据（写旁车，供离线时显示歌名/歌手/专辑/封面）
 */
export function saveMediaCache(
    url: string,
    key: string,
    format?: Record<string, unknown>,
    native?: string,
    sourceId?: string,
    meta?: IMediaCacheSaveMeta,
): void {
    void getBridge()?.save(url, key, format, native, sourceId, meta).catch(() => undefined);
}

/**
 * 清空缓存。
 *
 * @returns 统计（清理后）
 */
export async function clearMediaCache(): Promise<IMediaCacheStats> {
    try {
        await getBridge()?.clear();
        return await getBridge()!.stats();
    } catch {
        return { count: 0, bytes: 0, dir: "" };
    }
}

/**
 * 读缓存统计。
 *
 * @returns 统计
 */
export async function getMediaCacheStats(): Promise<IMediaCacheStats> {
    try {
        return (await getBridge()?.stats()) ?? { count: 0, bytes: 0, dir: "" };
    } catch {
        return { count: 0, bytes: 0, dir: "" };
    }
}

/**
 * 作废一条缓存（播放本地文件失败时调用）。
 *
 * @param cacheUrl `melodock-cache://...` 地址
 */
export function invalidateMediaCache(cacheUrl: string, onlyIfCorrupt = false): void {
    void getBridge()?.invalidate(cacheUrl, onlyIfCorrupt).catch(() => undefined);
}

/**
 * 列出索引里的全部条目（供「本地音乐」按文件名反查缓存键）。
 *
 * @returns 条目数组；桥不可用/出错时为空数组
 */
export async function listMediaCacheEntries(): Promise<IMediaCacheEntryInfo[]> {
    try {
        return (await getBridge()?.list()) ?? [];
    } catch {
        return [];
    }
}

/**
 * 跳过魔数解析缓存文件的音频标签。
 *
 * @param filePath 缓存文件绝对路径
 * @returns 标签；失败时为 null
 */
export async function readMediaCacheAudioMeta(
    filePath: string,
): Promise<IMediaCacheAudioMeta | null> {
    try {
        return (await getBridge()?.readMeta(filePath)) ?? null;
    } catch {
        return null;
    }
}

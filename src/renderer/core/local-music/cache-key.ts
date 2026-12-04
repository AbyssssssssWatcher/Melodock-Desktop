/**
 * @file local-music/cache-key.ts
 * @description
 * 「本地音乐里的播放缓存」相关的**纯函数**：缓存键 ↔ 文件名的互解，以及下载/缓存重复去重。
 *
 * ## 为什么单独一个文件
 * `index.ts` 会 import Dexie / `window["@shared/app-config"]` / IPC 桥 / Comlink，
 * 在纯 Node 里直接 import 会当场崩。这里刻意做到**零运行期依赖**：唯一的外部 import
 * 是 `@shared/media-cache/format` 的纯函数（零 electron / 零 fs），单测可以直接跑。
 * 同样的理由，`home-feed` 的 `mergeFeedResults` 也是从 `index.ts` 拆出来的。
 *
 * ## 缓存键的格式（真源：`shared/media-cache/main/index.ts`）
 * - 键：`${platform}:${songId}:${quality}`
 * - 文件名：`key.replace(/[^\w.-]/g, "_") + ".<容器扩展名>"` —— `:` 被转义成 `_`
 *   - 2026-12-02 起容器扩展名按源实际编码（`.mp3` / `.flac` / `.ogg` / `.m4a` …）；
 *   - 旧版固定 `.mdc`（带 16 字节魔数），仍兼容读取。
 *
 * 因为 `:` → `_` 是有损的（songId 本身可能含 `_`），所以**索引能查到就别解析文件名**，
 * 反解只用于索引里没有的孤儿文件。
 */

import {
    LEGACY_CACHE_EXT,
    isCacheContainerFileName,
    stripCacheFileExtension,
} from "@shared/media-cache/format";

/** 旧版播放缓存文件后缀（兼容历史 `.mdc`；新落盘按容器扩展名） */
export const CACHE_FILE_POSTFIX = LEGACY_CACHE_EXT;

/** 判断一个文件名是否是「通用容器格式」的缓存候选（只按扩展名） */
export { isCacheContainerFileName };

/**
 * 缓存键里的档位后缀，**按长度倒序**匹配。
 *
 * `atmos_plus` 自带下划线，正序匹配会被短后缀截错（`_atmos_plus` 若先比 `_low` 之外的
 * 短项尚可，但一旦列表里出现 `plus` 之类的后缀就会把 `atmos_plus` 截成 `atmos`）。
 */
export const CACHE_KEY_QUALITIES: readonly string[] = [
    "atmos_plus",
    "jymaster",
    "jyeffect",
    "standard",
    "master",
    "super",
    "sky",
    "high",
    "low",
].sort((left, right) => right.length - left.length);

/**
 * 把缓存键拆成 `[platform, songId]`。
 *
 * 缓存键格式固定为 `${platform}:${songId}:${quality}`，
 * 但 **songId 理论上可以含冒号**，所以只能「第一段是 platform、最后一段是 quality、
 * 中间整体是 songId」——绝不能 `split(":")` 后按下标取。
 *
 * 只用于查歌曲库/判重，拆不出来（老格式 / 无键）时返回空数组。
 *
 * @param key 缓存键
 * @returns `[platform, songId]` 或空数组
 */
export function splitCacheKey(key: string): [] | [string, string] {
    if (!key) {
        return [];
    }
    const first = key.indexOf(":");
    const last = key.lastIndexOf(":");
    if (first <= 0 || last <= first + 1) {
        return [];
    }
    return [key.slice(0, first), key.slice(first + 1, last)];
}

/**
 * 从缓存文件名反解缓存键。
 *
 * 文件名是 `key.replace(/[^\w.-]/g, "_") + ".mdc"`，`:` 被转义成 `_`，
 * 所以只对「index.json 里查不到」的孤儿文件兜底，格式为
 * `platform_songId_quality`（songId 自身含 `_` 时取中间全部段）。
 *
 * @param fileName 文件名（含 `.mdc`）
 * @returns 缓存键；解不出时 null
 */
export function parseCacheKeyFromFileName(fileName: string): string | null {
    // 通用容器格式后扩展名不再固定 `.mdc`，先统一剥掉（`.mp3` / `.flac` / 旧 `.mdc` …）
    const stem = stripCacheFileExtension(fileName);
    if (!stem) {
        return null;
    }
    const quality = CACHE_KEY_QUALITIES.find((item) =>
        stem.toLowerCase().endsWith(`_${item}`),
    );
    if (!quality) {
        return null;
    }
    const rest = stem.slice(0, stem.length - quality.length - 1);
    const separator = rest.indexOf("_");
    if (separator <= 0 || separator >= rest.length - 1) {
        return null;
    }
    const platform = rest.slice(0, separator);
    const songId = rest.slice(separator + 1);
    if (!platform || !songId) {
        return null;
    }
    return `${platform}:${songId}:${quality}`;
}

/**
 * 同一首歌既有下载文件又有缓存文件时，丢掉缓存那条。
 *
 * 本地音乐列表里两者都是 `platform = local` 的独立条目（id 分别是文件路径的 MD5），
 * 用户会直观看到两行重复。这里**只在内存里过滤**，不删数据库记录：
 * 缓存文件还在磁盘上，删了记录下次 watcher 扫到又会加回来，只会变成无意义的循环。
 *
 * 判定只认 `platform + songId` **精确相等**，不做任何 title/artist/album 模糊匹配
 * （文件名反解出来的标题本来就不可信，按它匹配只会误杀同名不同曲的歌）。
 * 反向不动：只有缓存、没有下载的歌照常显示。
 *
 * `downloadedPlatformKeys` 由调用方注入（真源是下载列表），因此本函数是纯函数：
 * 同输入必得同输出。
 *
 * @param items 已补全元数据的本地音乐条目
 * @param downloadedPlatformKeys 有落盘文件的歌曲主键集合（`${platform}:${songId}`）
 * @returns 过滤后的条目（顺序保持；非缓存条目与解析不出键的缓存条目原样保留）
 */
export function dropCacheDuplicates<T extends IMusic.IMusicItem>(
    items: T[],
    downloadedPlatformKeys: Set<string>,
): T[] {
    if (!Array.isArray(items) || items.length === 0) {
        return items ?? [];
    }
    if (!downloadedPlatformKeys || downloadedPlatformKeys.size === 0) {
        return items;
    }
    return items.filter((item) => {
        // 非缓存条目（普通本地音乐 / 已下载文件）一律保留
        if (item?.["$$cacheFile"] !== true) {
            return true;
        }
        const cacheKey = item["$$cacheKey"];
        if (typeof cacheKey !== "string" || !cacheKey) {
            // 键都没解析出来（孤儿兜底失败）：留着，宁多不误删
            return true;
        }
        const ids = splitCacheKey(cacheKey);
        if (ids.length !== 2) {
            return true;
        }
        return !downloadedPlatformKeys.has(`${ids[0]}:${ids[1]}`);
    });
}

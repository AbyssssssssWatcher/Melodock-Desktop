/**
 * @file media-cache/main/index.ts
 * @description
 * 播放缓存：把播过的音频落盘，下次同一首直接读本地。
 *
 * ## 容器格式（2026-12-02 起改为通用格式）
 * 早期实现把音频包在 16 字节魔数 `MELODOCKCACHEv1\0` + 原始字节的 `.mdc`
 * 私有容器里，其它播放器一律认不出。现在**按源实际编码原样落盘**
 * （mp3 / flac / ogg / m4a / wav …），扩展名由文件头嗅探决定，
 * 缓存文件可以直接用任意播放器打开。
 *
 * 元数据：现有 `music-metadata` 只能读不能写，所以不往音频里塞 ID3 / Vorbis，
 * 而是在同一目录写旁车 `<file>.meta.json`（歌名 / 歌手 / 专辑 / 封面地址）。
 * 读取时「内嵌标签优先、旁车补缺、封面只认旁车」。
 *
 * ## 旧缓存兼容
 * 读之前探测 16 字节魔数：命中就跳过魔数再解析 / 播放。
 * **不做一次性迁移** —— 旧 `.mdc` 会在 LRU 淘汰或用户「清空缓存」时自然消失。
 *
 * ## 为什么要自定义协议
 * 渲染进程是 `<audio src>`，而页面跑在 `http://localhost:9000`。
 * 直接给 `file:///...` 会被跨域策略拦掉（静音、不报错，最难查的那种）。
 * 所以注册 `melodock-cache://` 协议，按真实 HTTP 语义返回 206 + Range，
 * 播放器与拖动进度条都能正常工作。
 *
 * ## 容量与淘汰
 * 超过上限时删掉「最久没被访问过」的 50%（LRU），
 * 不是删最旧的 —— 常听的老歌应该比只听一次的新歌活得久。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { app, protocol } from "electron";
import { parseFile, parseStream, type ICommonTagsResult, type IFormat } from "music-metadata";
import AppConfig from "@shared/app-config/main";
import {
    LEGACY_CACHE_MAGIC_SIZE,
    cacheFileNameFor,
    cacheMeasuredFieldsOf,
    detectAudioContainer,
    fallbackContainer,
    isLegacyCacheMagic,
    mergeAudioTagMeta,
    resolveEntryLegacyFlag,
    sidecarFileNameFor,
    type IAudioTagMeta,
} from "../format";

/** 自定义协议名（渲染侧 URL 前缀） */
export const MEDIA_CACHE_SCHEME = "melodock-cache";

/**
 * 索引文件名。
 *
 * ⚠️ 索引**必须与 `.mdc` 分开目录**：旧版把它放在缓存目录里
 * （`<cache.dir>/index.json`），而索引只加载一次、切 `cache.dir` 也不重读 ——
 * 用户一改缓存目录，进程里还拿着旧目录的索引，协议按新目录拼绝对路径，
 * 于是「库里有行、新 index.json 里没这个键」→ 404 → `MEDIA_ERR_SRC_NOT_SUPPORTED`。
 * 放到 `userData` 根目录后，索引跟着应用走，不再被「换目录 / 清目录」连带影响。
 */
const INDEX_FILE_NAME = "media-cache-index.json";

/** 旧版索引文件名（曾与 `.mdc` 同住缓存目录，首次运行时读取迁移） */
const LEGACY_INDEX_FILE_NAME = "index.json";

/** 剔除索引时并发 stat 的上限（几千条一次打完会卡住主进程） */
const PRUNE_CONCURRENCY = 32;

/** 索引条目 */
interface ICacheEntry {
    /** 文件名（不含目录） */
    file: string;
    /** 音频数据字节数（不含魔数） */
    size: number;
    /**
     * 落盘时已知的字节数（R8 补录）。
     *
     * 新条目与 `size` 同值；旧索引没有该字段，读取时由 {@link cacheMeasuredFieldsOf}
     * 回落到 `size`，因此**不需要迁移清库**。
     */
    measuredBytes?: number;
    /** 最后访问时间（毫秒），LRU 用 */
    at: number;
    /** 落盘时的容器头实测参数（离线播放时仍能正确显示档位） */
    format?: Record<string, unknown>;
    /** 落盘时的原生档位（`flac` / `master` …），离线时角标要用 */
    native?: string;
    /** 落盘时命中的源 id（`scriptId::sourceKey`），保证菜单档位与播放一致 */
    sourceId?: string;
    /** 旧版 `.mdc`（前面还有 16 字节魔数），读取时要跳过 */
    legacy?: boolean;
    /** 落盘时嗅探到的容器 MIME（新格式；旧条目没有） */
    mime?: string;
    /** 旁车元数据文件名（相对缓存目录；没有旁车时缺省） */
    metaFile?: string;
}

/** 索引结构：缓存键 → 条目 */
type CacheIndex = Record<string, ICacheEntry>;

/** 从缓存文件里解析出的音频标签（拿不到就是 `null` / 空字段） */
export interface ICacheAudioMeta extends IAudioTagMeta {
    /** 歌名 */
    title?: string;
    /** 歌手 */
    artist?: string;
    /** 专辑 */
    album?: string;
    /** 时长（秒） */
    duration?: number;
    /** 封面地址（来自旁车，内嵌封面不解析） */
    artwork?: string;
}

/** 索引条目的对外形态（`listCacheEntries` 的返回项） */
export interface ICacheEntryInfo {
    /** 缓存键 `${platform}:${songId}:${quality}` */
    key: string;
    /** 文件名（不含目录），用于按本地文件名反查 */
    file: string;
    /** 音频字节数（不含魔数） */
    size: number;
    /** 原生档位 */
    native?: string;
    /** 落盘时实测的时长（秒），约七成条目有 */
    duration?: number;
}

/** 运行期配置 */
interface ICacheOptions {
    enabled: boolean;
    maxBytes: number;
    dir: string;
}

let options: ICacheOptions = {
    enabled: true,
    maxBytes: 2 * 1024 * 1024 * 1024,
    dir: "",
};

/** 索引（内存副本，写盘节流） */
let index: CacheIndex = {};

/** 索引是否已加载 */
let loaded = false;

/** 当前内存索引对应的缓存目录（规范化后），用于判断 `cache.dir` 是否变化 */
let loadedDir = "";

/** 正在进行的索引加载（并发调用只读一次盘） */
let loading: Promise<void> | null = null;

/** 加载代次：`cache.dir` 变化时自增，让在途的旧加载结果作废 */
let indexEpoch = 0;

/** 串行化写索引，避免并发写坏 */
let flushing: Promise<void> = Promise.resolve();

/** 正在下载的键（避免同一首重复下载） */
const downloading = new Set<string>();

/**
 * 缓存目录。
 *
 * 默认放 `%LOCALAPPDATA%\MeloDock\media-cache`——
 * Windows 应用数据的通行位置，不污染用户的音乐目录。
 *
 * @returns 绝对路径
 */
export function getCacheDir(): string {
    if (options.dir) {
        return options.dir;
    }
    return path.join(app.getPath("userData"), "media-cache");
}

/**
 * 规范化后的当前缓存目录（只用于比较）。
 *
 * 直接比字符串会把 `D:\Music\cache` 与 `D:/Music/cache` 判成两个目录，
 * 白白触发一次重载与剔除。
 */
function resolvedCacheDir(): string {
    return path.resolve(getCacheDir());
}

/**
 * 从配置读设置（启动时与配置变更时调用）。
 *
 * 目录变化必须让索引作废（`loaded = false` + 清空内存副本）：
 * 索引里只存文件名，换了目录后同一批文件名指向的是另一批文件，
 * 继续用旧索引会让协议按新目录拼路径 → 文件不在 → 404。
 */
export function applyCacheConfig(): void {
    const enabled = AppConfig.getConfig("cache.enableMediaCache");
    const maxSizeMB = Number(AppConfig.getConfig("cache.maxSizeMB")) || 2048;
    const dir = String(AppConfig.getConfig("cache.dir") ?? "").trim();

    const prevDir = loaded ? (loadedDir || resolvedCacheDir()) : "";
    options = {
        enabled: enabled !== false,
        maxBytes: Math.max(256, maxSizeMB) * 1024 * 1024,
        dir,
    };

    if (!prevDir || prevDir === resolvedCacheDir()) {
        return;
    }
    /**
     * 目录变了：立刻丢掉内存索引，下次访问强制重载（重载后按当前目录剔除）。
     *
     * 这里**同步清空**而不是只置 `loaded = false`：重载完成前如果还留着旧条目，
     * 协议会拿旧条目按新目录拼路径，正好命中「索引有、文件不在新目录」的键，
     * 这就是要修的那个 404。
     */
    indexEpoch += 1;
    loaded = false;
    loadedDir = "";
    index = {};
}

/**
 * 索引文件路径。
 *
 * 放 `userData` 根目录：`entry.file` 本来就只是文件名（不含目录），索引天然可搬迁，
 * 不该和 `.mdc` 绑在同一个目录里被「换目录 / 清目录」连带影响。
 */
function indexPath(): string {
    return path.join(app.getPath("userData"), INDEX_FILE_NAME);
}

/**
 * 解析索引文本（坏 JSON / 非对象一律当成空索引）。
 */
function parseIndexText(text: string): CacheIndex {
    try {
        const parsed = JSON.parse(text) as CacheIndex;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // 坏索引不该阻塞播放，下次写入时自然覆盖
    }
    return {};
}

/**
 * 写索引文件（失败只丢缓存登记信息，不影响播放）。
 */
async function writeIndexFile(data: CacheIndex): Promise<void> {
    try {
        const target = indexPath();
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, JSON.stringify(data), "utf-8");
    } catch {
        // 索引写失败不该影响播放，下次重建即可
    }
}

/**
 * 读索引文件；新位置不存在时尝试从旧位置（缓存目录 / index.json）迁移一次。
 *
 * @param dir 当前缓存目录（旧索引所在位置）
 */
async function readIndexFile(dir: string): Promise<CacheIndex> {
    const target = indexPath();
    try {
        return parseIndexText(await fsp.readFile(target, "utf-8"));
    } catch {
        // 新位置还没有：往下尝试旧位置
    }

    const legacy = path.join(dir, LEGACY_INDEX_FILE_NAME);
    // 极端情况：用户把缓存目录直接指到 userData（新旧是同一个文件）
    if (path.resolve(legacy) === path.resolve(target)) {
        return {};
    }
    try {
        const migrated = parseIndexText(await fsp.readFile(legacy, "utf-8"));
        await writeIndexFile(migrated);
        return migrated;
    } catch {
        return {};
    }
}

/**
 * 只保留「文件还在当前缓存目录里」的条目。
 *
 * 不删文件：目录可能只是暂时换走 / 外置盘没挂载，删文件就真丢了。
 * 目录本身 stat 不到时整表保留 —— 宁可留着旧条目（下次启动再剔），
 * 也不能因为一次盘符抖动把索引清空。
 *
 * @param source 原始索引
 * @param dir 当前缓存目录
 * @returns 过滤后的索引与被剔除的条数
 */
async function pruneEntriesOutsideDir(
    source: CacheIndex,
    dir: string,
): Promise<{ index: CacheIndex; dropped: number }> {
    const keys = Object.keys(source);
    if (keys.length === 0) {
        return { index: source, dropped: 0 };
    }
    try {
        await fsp.stat(dir);
    } catch {
        return { index: source, dropped: 0 };
    }

    const alive = new Array<boolean>(keys.length).fill(false);
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (cursor < keys.length) {
            const at = cursor;
            cursor += 1;
            const entry = source[keys[at]];
            const file = typeof entry?.file === "string" ? entry.file : "";
            if (!file) {
                continue;
            }
            try {
                await fsp.access(path.join(dir, file));
                alive[at] = true;
            } catch {
                // 不在当前目录（或已被清掉）：从索引剔除，文件本身不动
            }
        }
    };
    const workers = Math.min(PRUNE_CONCURRENCY, keys.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));

    const kept: CacheIndex = {};
    let dropped = 0;
    // 按原顺序重建，避免并发完成顺序把索引键顺序打乱
    for (let at = 0; at < keys.length; at += 1) {
        if (alive[at]) {
            kept[keys[at]] = source[keys[at]];
        } else {
            dropped += 1;
        }
    }
    return { index: kept, dropped };
}

/**
 * 规整索引条目：补出 `legacy` 标记。
 *
 * 旧版本落盘的一律是 `.mdc`（带魔数），索引里没有 `legacy` 字段；
 * 升级后的新格式是 `.mp3` / `.flac` 等，读取偏移完全不同。
 * 这里按扩展名把身份定死，避免每次请求都开文件读魔数。
 *
 * @param entry 原始条目
 * @returns 规整后的条目（原对象原地修改）
 */
function normalizeEntry(entry: ICacheEntry | undefined): ICacheEntry | undefined {
    if (!entry || typeof entry.file !== "string") {
        return entry;
    }
    if (entry.legacy === undefined) {
        entry.legacy = resolveEntryLegacyFlag(entry.file);
    }
    return entry;
}

/** 取条目对应的读取偏移（旧版魔数 / 新格式 0） */
function audioOffsetOf(entry: ICacheEntry): number {
    return entry.legacy ? LEGACY_CACHE_MAGIC_SIZE : 0;
}

/**
 * 条目对应的旁车文件路径。
 *
 * `metaFile` 是权威值（落盘时一并写入索引）；旧条目没有该字段时按命名规则拼。
 */
function sidecarPathOf(entry: ICacheEntry): string {
    const name = typeof entry.metaFile === "string" && entry.metaFile
        ? entry.metaFile
        : sidecarFileNameFor(entry.file);
    return path.join(getCacheDir(), name);
}

/**
 * 真正读盘的那一段（并发去重与代次校验在 `ensureIndex` / 本函数里做）。
 */
async function loadIndex(): Promise<void> {
    const epoch = indexEpoch;
    const dir = getCacheDir();
    const dirKey = resolvedCacheDir();
    const raw = await readIndexFile(dir);
    // 读盘期间 `cache.dir` 又变了：这次结果作废，下次访问会重新读
    if (epoch !== indexEpoch) {
        return;
    }
    const pruned = await pruneEntriesOutsideDir(raw, dir);
    if (epoch !== indexEpoch) {
        return;
    }
    for (const key of Object.keys(pruned.index)) {
        normalizeEntry(pruned.index[key]);
    }
    index = pruned.index;
    loadedDir = dirKey;
    loaded = true;
    if (pruned.dropped > 0) {
        console.info(
            `[media-cache] 索引剔除 ${pruned.dropped} 条不在当前缓存目录的条目：dir=${dir}（只从索引移除，未删文件）`,
        );
        void flushIndex();
    }
}

/**
 * 加载索引。
 *
 * 用 `while` 而不是「一次 `if (loaded) return`」：重载期间如果配置又变了，
 * `loadIndex` 会按代次提前返回（`loaded` 仍是 false），循环接着再读一次，
 * 不会让调用方拿到一张空索引去拼 404。
 */
async function ensureIndex(): Promise<void> {
    while (!loaded) {
        if (!loading) {
            loading = loadIndex();
        }
        const task = loading;
        try {
            await task;
        } finally {
            // 并发的第二个调用者不会重复清理（此时 loading 已被置空）
            if (loading === task) {
                loading = null;
            }
        }
    }
}

/**
 * 写回索引（串行，避免并发写坏）。
 */
function flushIndex(): Promise<void> {
    const epoch = indexEpoch;
    flushing = flushing.then(async () => {
        // 期间换了缓存目录：这份旧快照已不是当前索引，扔掉
        if (epoch !== indexEpoch) {
            return;
        }
        await writeIndexFile(index);
    });
    return flushing;
}

/**
 * 生成缓存键。
 *
 * @param platform 平台
 * @param songId 歌曲 id
 * @param quality 请求档位
 * @returns 键
 */
export function cacheKey(platform: string, songId: string, quality: string): string {
    return `${platform}:${songId}:${quality}`;
}

/**
 * 查询缓存。
 *
 * @param key 缓存键
 * @returns 可直接播放的 URL；没有则 null
 */
export async function lookupCache(
    key: string,
): Promise<{
    url: string;
    format?: Record<string, unknown>;
    /** 落盘字节数（旧索引由 size 回落；非法/缺失不填） */
    measuredBytes?: number;
    native?: string;
    sourceId?: string;
} | null> {
    await ensureIndex();
    if (!options.enabled || !key) {
        return null;
    }
    const entry = index[key];
    if (!entry) {
        return null;
    }
    const file = path.join(getCacheDir(), entry.file);
    // 完整才返回：半截文件/被截断的文件给出去只会让播放器报错
    if (!(await isIntact(file, entry.size))) {
        delete index[key];
        void flushIndex();
        return null;
    }
    entry.at = Date.now();
    void flushIndex();
    const measured = cacheMeasuredFieldsOf(entry);
    return {
        url: `${MEDIA_CACHE_SCHEME}://local/${encodeURIComponent(key)}`,
        format: measured.format,
        measuredBytes: measured.measuredBytes,
        native: entry.native,
        sourceId: entry.sourceId,
    };
}

/**
 * 把音频下载进缓存（后台、静默失败）。
 *
 * 与旧版的区别：**不再压魔数、不再固定 `.mdc`**。
 * 先把原始字节流式写进临时 `.part`，再按文件头嗅探容器（mp3 / flac / ogg / m4a / wav…），
 * 用真实扩展名 rename 成最终文件，并写一份旁车元数据（歌名 / 歌手 / 专辑 / 封面地址）。
 *
 * @param url 音频地址
 * @param key 缓存键
 * @param format 落盘时实测参数（离线显示档位用）
 * @param native 原生档位
 * @param sourceId 命中的源 id
 * @param meta 歌曲元数据（写旁车；缺省也照常落盘）
 * @param onDone 完成回调（调试用）
 */
export async function saveToCache(
    url: string,
    key: string,
    format?: Record<string, unknown>,
    native?: string,
    sourceId?: string,
    meta?: IAudioTagMeta,
    onDone?: (ok: boolean) => void,
): Promise<void> {
    await ensureIndex();
    if (!options.enabled || !key || index[key] || downloading.has(key)) {
        return;
    }
    downloading.add(key);
    const dir = getCacheDir();
    const base = String(key).replace(/[^\w.-]/g, "_");
    const tmpFile = path.join(dir, `${base}.part`);

    try {
        await fsp.mkdir(dir, { recursive: true });
        // 边下边写原始字节：不占内存、不需要二次拷贝，也不会有残留的临时文件句柄。
        // 之前「先下载到 .part，再整块读进内存加头」的做法，一首 194MB 的无损
        // 会直接把内存顶上去，而且 .part 在 Windows 上常因句柄未释放删不掉。
        const size = await downloadToFile(url, tmpFile);
        if (!size || size < 64 * 1024) {
            // 太小多半是错误页/试听片段，不缓存
            await fsp.unlink(tmpFile).catch(() => undefined);
            onDone?.(false);
            return;
        }
        // 按**真实文件头**决定扩展名；认不出时按 URL 扩展名 / mp3 兜底
        const head = await readHeadBytes(tmpFile, 16);
        // HLS 播放列表（`#EXTM3U`）不是音频容器：落成一个 .mp3 的文本文件只会让
        // 下次播放直接失败，宁可不缓存（本次播放仍然用的是网络地址）。
        if (head && head.subarray(0, 7).toString("latin1") === "#EXTM3U") {
            await fsp.unlink(tmpFile).catch(() => undefined);
            onDone?.(false);
            return;
        }
        const container = (head ? detectAudioContainer(head) : null) ?? fallbackContainer(url);
        const finalFile = cacheFileNameFor(key, container.ext);
        const finalPath = path.join(dir, finalFile);
        await fsp.rename(tmpFile, finalPath);

        // 同一首的旧版 `.mdc` 如果还残留（索引丢过 / 换过目录），顺手清掉：
        // 否则本地音乐会同时看到 .mdc 与新容器两个条目，且旧文件永远吃缓存容量。
        await fsp.unlink(path.join(dir, `${base}.mdc`)).catch(() => undefined);

        // 旁车元数据：写失败只丢展示信息，不影响缓存命中
        let metaFile: string | undefined;
        if (meta && (meta.title || meta.artist || meta.album || meta.artwork || meta.duration)) {
            metaFile = sidecarFileNameFor(finalFile);
            try {
                await fsp.writeFile(
                    path.join(dir, metaFile),
                    JSON.stringify({
                        title: meta.title,
                        artist: meta.artist,
                        album: meta.album,
                        artwork: meta.artwork,
                        duration: meta.duration,
                    }),
                    "utf-8",
                );
            } catch {
                metaFile = undefined;
            }
        }

        index[key] = {
            file: finalFile,
            size,
            // R8：显式记一份「已知字节数」，读取侧优先用它；旧条目没有则回落 size
            measuredBytes: size,
            at: Date.now(),
            format,
            native,
            sourceId,
            legacy: false,
            mime: container.mime,
            metaFile,
        };
        await flushIndex();
        await enforceLimit();
        onDone?.(true);
    } catch {
        await fsp.unlink(tmpFile).catch(() => undefined);
        onDone?.(false);
    } finally {
        downloading.delete(key);
    }
}

/**
 * 下载原始音频字节到目标文件（不加任何头），返回字节数。
 *
 * @param url 音频地址
 * @param target 目标文件（临时名，成功后由调用方 rename）
 * @returns 音频字节数
 */
function downloadToFile(url: string, target: string): Promise<number> {
    return new Promise((resolve, reject) => {
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            reject(new Error("URL 非法"));
            return;
        }
        const client = parsed.protocol === "https:" ? https : http;
        const request = client.get(
            {
                protocol: parsed.protocol,
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
                path: `${parsed.pathname}${parsed.search}`,
                headers: {
                    "User-Agent":
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                        "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    Accept: "*/*",
                },
                timeout: 30_000,
            },
            (response) => {
                if ((response.statusCode ?? 0) >= 400) {
                    response.destroy();
                    reject(new Error(`HTTP ${response.statusCode}`));
                    return;
                }
                const out = fs.createWriteStream(target);
                let bytes = 0;
                response.on("data", (chunk: Buffer) => {
                    bytes += chunk.length;
                });
                response.pipe(out);
                out.on("finish", () => resolve(bytes));
                out.on("error", reject);
                response.on("error", reject);
            },
        );
        request.on("timeout", () => request.destroy(new Error("timeout")));
        request.on("error", reject);
    });
}

/**
 * 读文件前若干字节（文件读不了 / 不足 length 时返回 null）。
 *
 * @param file 文件绝对路径
 * @param length 期望字节数
 * @returns 字节缓冲；失败返回 null
 */
async function readHeadBytes(file: string, length: number): Promise<Buffer | null> {
    try {
        const handle = await fsp.open(file, "r");
        try {
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buffer, 0, length, 0);
            return bytesRead > 0 ? buffer.subarray(0, bytesRead) : null;
        } finally {
            await handle.close();
        }
    } catch {
        return null;
    }
}

/**
 * 超限时删除最久未访问的 50%（LRU）。
 */
export async function enforceLimit(): Promise<void> {
    const entries = Object.entries(index);
    const total = entries.reduce((sum, [, entry]) => sum + entry.size, 0);
    if (total <= options.maxBytes) {
        return;
    }
    const target = options.maxBytes * 0.5;
    // 从最久没访问的开始删，直到降到上限的一半
    const sorted = entries.sort((left, right) => left[1].at - right[1].at);
    let current = total;
    for (const [key, entry] of sorted) {
        if (current <= target) {
            break;
        }
        await fsp.unlink(path.join(getCacheDir(), entry.file)).catch(() => undefined);
        // 旁车跟着音频一起删，否则会把孤儿 JSON 永远留在缓存目录里
        await fsp.unlink(sidecarPathOf(entry)).catch(() => undefined);
        current -= entry.size;
        delete index[key];
    }
    await flushIndex();
}

/**
 * 按缓存 URL 作废一条缓存。
 *
 * 播放本地文件失败（文件损坏、半截下载）时调用，避免下次继续命中坏文件。
 *
 * @param cacheUrl `melodock-cache://...` 地址
 */
export async function invalidateCacheUrl(cacheUrl: string, onlyIfCorrupt = false): Promise<boolean> {
    await ensureIndex();
    try {
        const url = new URL(cacheUrl);
        const key = decodeURIComponent(url.pathname.replace(/^\//, ""));
        const entry = index[key];
        if (!entry) {
            return false;
        }
        const file = path.join(getCacheDir(), entry.file);

        /**
         * 只在**文件真的坏了**时才删。
         *
         * 「播放失败」不等于「文件坏了」：源慢、解码器卡一下、5 秒看门狗超时
         * 都会误判。误删好缓存的后果是——下次切回来又得走网络，
         * 正好撞上第三方源限流，于是越切越失败。
         */
        if (onlyIfCorrupt) {
            const intact = await isIntact(file, entry.size);
            if (intact) {
                return false;
            }
        }

        await fsp.unlink(file).catch(() => undefined);
        await fsp.unlink(sidecarPathOf(entry)).catch(() => undefined);
        delete index[key];
        await flushIndex();
        return true;
    } catch {
        // 解析失败就算了，不影响播放
        return false;
    }
}

/**
 * 校验缓存文件是否完整。
 *
 * 旧版文件前面有 16 字节魔数，索引里记的 `size` 是**音频字节数**（不含魔数）；
 * 新格式原样落盘，索引里的 `size` 就是整个文件大小。这里按文件头自动区分，
 * 兼容用户升级前留下的 `.mdc`。
 *
 * @param file 文件路径
 * @param expectedSize 索引里记的音频字节数
 * @returns 体积对得上（旧版还要验证魔数）
 */
async function isIntact(file: string, expectedSize: number): Promise<boolean> {
    try {
        const stat = await fsp.stat(file);
        const handle = await fsp.open(file, "r");
        try {
            const head = Buffer.alloc(LEGACY_CACHE_MAGIC_SIZE);
            await handle.read(head, 0, LEGACY_CACHE_MAGIC_SIZE, 0);
            const legacy = isLegacyCacheMagic(head);
            const audioBytes = legacy ? stat.size - LEGACY_CACHE_MAGIC_SIZE : stat.size;
            if (audioBytes < 0 || Math.abs(audioBytes - expectedSize) > 1024) {
                return false;
            }
            return true;
        } finally {
            await handle.close();
        }
    } catch {
        return false;
    }
}

/**
 * 清空缓存。
 */
export async function clearCache(): Promise<void> {
    await ensureIndex();
    const dir = getCacheDir();
    for (const entry of Object.values(index)) {
        await fsp.unlink(path.join(dir, entry.file)).catch(() => undefined);
        await fsp.unlink(sidecarPathOf(entry)).catch(() => undefined);
    }
    index = {};
    loaded = true;
    await flushIndex();
}

/**
 * 缓存统计。
 *
 * @returns 条目数与占用字节数
 */
export async function cacheStats(): Promise<{ count: number; bytes: number; dir: string }> {
    await ensureIndex();
    return {
        count: Object.keys(index).length,
        bytes: Object.values(index).reduce((sum, entry) => sum + entry.size, 0),
        dir: getCacheDir(),
    };
}

/**
 * 列出索引里的全部条目。
 *
 * 「本地音乐」要把缓存文件当成歌曲展示，但它只有文件名（`key` 转义后的产物），
 * 必须靠这张表把文件名反查回 `key`。同时把 `native` 与实测时长一起带出去，
 * 免得渲染进程再猜一次档位。
 *
 * @returns 条目数组（`index.json` 不存在 / 解析失败时为空数组）
 */
export async function listCacheEntries(): Promise<ICacheEntryInfo[]> {
    await ensureIndex();
    const result: ICacheEntryInfo[] = [];
    for (const [key, entry] of Object.entries(index)) {
        if (!entry || typeof entry.file !== "string") {
            continue;
        }
        const duration = entry.format?.["duration"];
        result.push({
            key,
            file: entry.file,
            size: typeof entry.size === "number" ? entry.size : 0,
            native: entry.native,
            duration: typeof duration === "number" && duration > 0 ? duration : undefined,
        });
    }
    return result;
}

/**
 * 解析缓存文件里的音频标签（含旁车元数据）。
 *
 * - 旧版 `.mdc` 是「魔数 + 原始音频流」，`parseFile` 认不出，必须跳过 16 字节自己造流；
 * - 新格式是通用容器（`.mp3` / `.flac` …），直接 `parseFile` 即可；
 * - 两种都再读一次旁车 `<file>.meta.json`，补歌名 / 歌手 / 专辑 / 封面。
 *
 * 封面只认旁车：实测源文件内嵌封面极少，白读一遍既费时又没收益。
 *
 * @param filePath 缓存文件绝对路径
 * @returns 标签；文件不存在 / 无法解析 / 没有任何可用字段时返回 null
 */
export async function readCacheAudioMeta(
    filePath: string,
): Promise<ICacheAudioMeta | null> {
    if (!filePath) {
        return null;
    }
    /**
     * ⚠️ 顺序很重要：**先 stat，再建流**。
     *
     * 历史故障（用户实测）：应用启动时弹几十个「A JavaScript error occurred in the
     * main process / ENOENT: no such file or directory」，点一个弹一个。
     *
     * 原因是旧代码先 `createReadStream` 再 `stat`：缓存索引里还留着已被删除的
     * `.mdc`（用户清过缓存目录、或索引过期），`stat` 抛错进 catch，而那个流没人监听
     * `error`，它的 ENOENT 就变成**未捕获异常**冒到主进程 → Electron 弹窗。
     * 一个坏条目弹一个，几十个条目就弹几十个。
     *
     * 现在：stat 失败直接 return（一个流都不建），且建流后立刻挂一个 error 监听
     * 兜住「stat 之后、读完之前文件被删」的竞态。
     */
    let stat: Awaited<ReturnType<typeof fsp.stat>>;
    let legacy = false;
    try {
        stat = await fsp.stat(filePath);
        const handle = await fsp.open(filePath, "r");
        try {
            const head = Buffer.alloc(LEGACY_CACHE_MAGIC_SIZE);
            await handle.read(head, 0, LEGACY_CACHE_MAGIC_SIZE, 0);
            legacy = isLegacyCacheMagic(head);
        } finally {
            await handle.close();
        }
    } catch {
        return null;
    }
    const audioSize = legacy ? stat.size - LEGACY_CACHE_MAGIC_SIZE : stat.size;
    if (audioSize <= 0) {
        return null;
    }

    const embedded = legacy
        ? await readLegacyEmbeddedTags(filePath, audioSize)
        : await readContainerTags(filePath, audioSize);
    const sidecar = await readSidecarMeta(filePath);
    return mergeAudioTagMeta(embedded, sidecar);
}

/**
 * 旧版 `.mdc`：跳过 16 字节魔数，用流 + 嗅探 MIME 解析。
 *
 * @param filePath 文件路径
 * @param audioSize 不含魔数的字节数
 * @returns 内嵌标签；解析失败返回 null
 */
async function readLegacyEmbeddedTags(
    filePath: string,
    audioSize: number,
): Promise<IAudioTagMeta | null> {
    const stream = fs.createReadStream(filePath, { start: LEGACY_CACHE_MAGIC_SIZE });
    // 必须显式监听：没有监听者的 'error' 在 Node 里是未捕获异常
    stream.on("error", () => {
        // 真正的失败由 parseStream 的 reject 走下面 catch，这里只负责不让它冒泡
    });
    try {
        const mimeType = await sniffContentType(filePath, LEGACY_CACHE_MAGIC_SIZE);
        const metadata = await parseStream(stream, { size: audioSize, mimeType });
        return pickTags(metadata?.common, metadata?.format);
    } catch {
        // 截断文件 / 未知容器 / 权限问题：都当成「没标签」，不能影响扫描主流程
        return null;
    } finally {
        // 提前返回时流还在开着的状态，必须显式销毁，否则 Windows 上文件句柄不释放
        stream.destroy();
    }
}

/**
 * 新格式：通用容器直接用 `parseFile`（扩展名 / 文件头都能认）。
 *
 * @param filePath 文件路径
 * @param audioSize 文件字节数
 * @returns 内嵌标签；解析失败返回 null
 */
async function readContainerTags(
    filePath: string,
    audioSize: number,
): Promise<IAudioTagMeta | null> {
    try {
        const metadata = await parseFile(filePath, { duration: true, skipCovers: true });
        // `parseFile` 偶尔对「文件头合法、正文截断」的样本返回空对象而非抛错，
        // 这里不额外校验 audioSize —— 播放完整性由 `isIntact` 负责。
        void audioSize;
        return pickTags(metadata?.common, metadata?.format);
    } catch {
        return null;
    }
}

/**
 * 把 `music-metadata` 的结果收敛成本项目要的字段。
 *
 * @param common 通用标签
 * @param format 格式信息
 * @returns 元数据；无可用字段为 null
 */
function pickTags(
    common: Partial<ICommonTagsResult> | undefined,
    format: Partial<IFormat> | undefined,
): IAudioTagMeta | null {
    const meta: IAudioTagMeta = {
        title: typeof common?.title === "string" && common.title.trim()
            ? common.title.trim()
            : undefined,
        artist: typeof common?.artist === "string" && common.artist.trim()
            ? common.artist.trim()
            : undefined,
        album: typeof common?.album === "string" && common.album.trim()
            ? common.album.trim()
            : undefined,
        duration:
            typeof format?.duration === "number" && format.duration > 0
                ? format.duration
                : undefined,
    };
    return meta.title || meta.artist || meta.album || meta.duration ? meta : null;
}

/**
 * 读旁车元数据（与音频同目录的 `<file>.meta.json`）。
 *
 * @param filePath 音频文件路径
 * @returns 旁车内容；不存在 / 坏 JSON 返回 null
 */
async function readSidecarMeta(filePath: string): Promise<IAudioTagMeta | null> {
    try {
        const text = await fsp.readFile(`${filePath}.meta.json`, "utf-8");
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return null;
        }
        const meta: IAudioTagMeta = {
            title: typeof parsed.title === "string" ? parsed.title : undefined,
            artist: typeof parsed.artist === "string" ? parsed.artist : undefined,
            album: typeof parsed.album === "string" ? parsed.album : undefined,
            artwork: typeof parsed.artwork === "string" ? parsed.artwork : undefined,
            duration: typeof parsed.duration === "number" ? parsed.duration : undefined,
        };
        return meta;
    } catch {
        return null;
    }
}

/**
 * 注册 `melodock-cache://` 协议（**必须在 app ready 之后**）。
 *
 * 按真实 HTTP 语义实现 Range：音频拖动进度条时浏览器会带
 * `Range: bytes=start-`，不处理的话一拖就卡死。
 */
export function registerMediaCacheProtocol(): void {
    protocol.handle(MEDIA_CACHE_SCHEME, async (request) => {
        await ensureIndex();
        const url = new URL(request.url);
        const key = decodeURIComponent(url.pathname.replace(/^\//, ""));
        const entry = index[key];
        if (!entry) {
            /**
             * 命中不到索引必须留下现场：本地曲库里的老行点开就是这条路径，
             * 没有日志的话渲染层只能看到一句 `MEDIA_ERR_SRC_NOT_SUPPORTED`。
             * 打出 key 与「本该拼出的位置」，才能一眼区分「索引丢了」与「文件丢了」。
             */
            console.warn(
                `[media-cache] 协议未命中（索引无此键）key=${key} ` +
                    `dir=${getCacheDir()} stat=index-miss`,
            );
            return new Response("not found", { status: 404 });
        }
        const file = path.join(getCacheDir(), entry.file);
        let stat: fs.Stats;
        try {
            stat = await fsp.stat(file);
        } catch (error) {
            const reason = (error as NodeJS.ErrnoException)?.code ?? String(error);
            console.warn(
                `[media-cache] 协议命中索引但文件不可读 key=${key} path=${file} stat=${reason}`,
            );
            // 文件确实不在了才剔索引（EBUSY / EACCES 只是暂时读不到，留着下次再试）
            if (reason === "ENOENT") {
                delete index[key];
                void flushIndex();
            }
            return new Response("gone", { status: 404 });
        }

        entry.at = Date.now();
        void flushIndex();

        // 旧 `.mdc` 跳过 16 字节魔数；新格式（mp3/flac/…）从 0 开始
        const offset = audioOffsetOf(normalizeEntry(entry) ?? entry);
        const total = Math.max(0, stat.size - offset);
        const range = request.headers.get("range");
        // **必须按真实容器嗅探**：之前一律返回 audio/mpeg，FLAC 数据被标成 MP3，
        // `<audio>` 解码失败 → 触发「播放错误 → 自动下一首」，表现为疯狂跳歌。
        const headers: Record<string, string> = {
            "Content-Type": entry.mime ?? (await sniffContentType(file, offset)),
            "Accept-Ranges": "bytes",
            /**
             * 自定义协议在 `registerSchemesAsPrivileged` 里开了 `corsEnabled`，
             * 于是 Chromium 会按 CORS 规则校验响应：**不给 ACAO 就整个失败**
             * （`fetch()` 报 `TypeError: Failed to fetch`，比不开 corsEnabled
             * 时的「不支持 fetch」更难查）。
             *
             * `Content-Range` / `Content-Length` 不属于 CORS 安全列表响应头，
             * 不 `Expose-Headers` 的话 JS 侧一律读到 `null` —— 调 Range 时只能
             * 靠 body 长度猜，探针也就验不出「206 的区间对不对」。
             *
             * 媒体元素是 no-cors，读不到也不需要这些头，所以不影响播放本身。
             */
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers":
                "Content-Range, Content-Length, Accept-Ranges, Content-Type",
        };

        if (range) {
            const match = /bytes=(\d*)-(\d*)/.exec(range);
            const start = match?.[1] ? Number(match[1]) : 0;
            const end = match?.[2] ? Number(match[2]) : total - 1;
            const safeStart = Math.max(0, Math.min(start, total - 1));
            const safeEnd = Math.max(safeStart, Math.min(end, total - 1));
            headers["Content-Range"] = `bytes ${safeStart}-${safeEnd}/${total}`;
            headers["Content-Length"] = String(safeEnd - safeStart + 1);
            const stream = fs.createReadStream(file, {
                start: safeStart + offset,
                end: safeEnd + offset,
            });
            return new Response(Readable.toWeb(stream) as ReadableStream, {
                status: 206,
                headers,
            });
        }

        headers["Content-Length"] = String(total);
        const stream = fs.createReadStream(file, { start: offset });
        return new Response(Readable.toWeb(stream) as ReadableStream, {
            status: 200,
            headers,
        });
    });
}

/**
 * 从文件内容嗅探 Content-Type。
 *
 * 缓存文件可能是旧 `.mdc`（有 16 字节魔数）或通用容器（`.mp3` / `.flac` …），
 * 扩展名在旧格式上没有信息量，所以统一按真实文件头嗅探，偏移由调用方给。
 *
 * @param file 缓存文件路径
 * @param offset 音频数据起始偏移（旧版 16，新格式 0）
 * @returns MIME
 */
async function sniffContentType(file: string, offset: number): Promise<string> {
    try {
        const handle = await fsp.open(file, "r");
        try {
            const buffer = Buffer.alloc(12);
            await handle.read(buffer, 0, 12, offset);
            const detected = detectAudioContainer(buffer);
            if (detected) {
                return detected.mime;
            }
        } finally {
            await handle.close();
        }
    } catch {
        // 读失败就退回最通用的类型，别让播放彻底挂掉
    }
    return "audio/mpeg";
}

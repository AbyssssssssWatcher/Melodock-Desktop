/**
 * @file media-cache/format.ts
 * @description
 * 播放缓存的**纯格式判定**（零 electron / 零 fs / 零 Buffer 依赖）。
 *
 * ## 为什么单独一个文件
 * 主进程（`main/index.ts`）要用它决定落盘扩展名与读取偏移，
 * 渲染层（`core/local-music/cache-key.ts`）与文件扫描 worker 要用它识别缓存文件名。
 * 主进程那份 import 了 electron，渲染层和纯 Node 单测都碰不了，所以把纯函数拆到这里。
 * 同理这里**不能用 `Buffer`**：渲染层的 webpack 环境没有 Node Buffer，
 * 直接写 `Buffer.from(...)` 会在渲染进程里当场抛错。
 *
 * ## 缓存容器策略（2026-12-02 起）
 * 旧版把音频包在 `MELODOCKCACHEv1\0` + 原始字节的 `.mdc` 私有容器里，
 * 其它播放器一律认不出。现在**按源实际编码原样落盘**（mp3 / flac / ogg / m4a / wav …），
 * 扩展名由文件头嗅探决定，双击即可用任意播放器打开。
 *
 * 旧 `.mdc` 不迁移、仍可读：读之前探测 16 字节魔数，命中就跳过魔数再解析。
 * 这类文件会在 LRU 淘汰 / 用户「清空缓存」时自然消失，不需要一次性重写磁盘。
 */

/** 旧版缓存魔数（16 字节，latin1）；仅用于兼容读取 */
export const LEGACY_CACHE_MAGIC_TEXT = "MELODOCKCACHEv1\u0000";

/** 旧版缓存魔数长度 */
export const LEGACY_CACHE_MAGIC_SIZE = LEGACY_CACHE_MAGIC_TEXT.length;

/** 旧版缓存文件扩展名 */
export const LEGACY_CACHE_EXT = ".mdc";

/** 一个音频容器：扩展名（不含点）+ MIME */
export interface IAudioContainer {
    /** 小写扩展名，不含点，例如 `mp3` / `flac` */
    ext: string;
    /** MIME，例如 `audio/mpeg` */
    mime: string;
}

/** 支持的通用音频容器扩展名（小写，不含点） */
export const CACHE_CONTAINER_EXTENSIONS: readonly string[] = [
    "mp3",
    "flac",
    "ogg",
    "m4a",
    "wav",
    "aiff",
    "ape",
    "opus",
    "aac",
];

/** 扩展名 → MIME（落盘后 protocol 兜底用） */
const EXT_MIME: Record<string, string> = {
    mp3: "audio/mpeg",
    flac: "audio/flac",
    ogg: "audio/ogg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    aiff: "audio/aiff",
    ape: "audio/ape",
    opus: "audio/ogg",
    aac: "audio/aac",
};

/**
 * 索引条目的 `legacy` 标记（旧 `.mdc` = 需要跳过 16 字节魔数）。
 *
 * 旧版本索引里没有这个字段，升级后必须靠扩展名补出来；
 * 显式写了 `legacy` 的一律以显式值为准（新格式落盘时写 `false`）。
 *
 * @param file 索引里的文件名
 * @param legacy 索引里已有的值
 * @returns 是否为旧格式
 */
export function resolveEntryLegacyFlag(file: string, legacy?: boolean): boolean {
    if (legacy !== undefined) {
        return legacy;
    }
    return String(file ?? "").toLowerCase().endsWith(LEGACY_CACHE_EXT);
}

/**
 * 旧版魔数识别：16 字节完整匹配才算。
 *
 * @param head 文件前若干字节
 * @returns 命中返回 true
 */
export function isLegacyCacheMagic(head: Uint8Array): boolean {
    if (!head || head.length < LEGACY_CACHE_MAGIC_SIZE) {
        return false;
    }
    for (let index = 0; index < LEGACY_CACHE_MAGIC_SIZE; index += 1) {
        if (head[index] !== LEGACY_CACHE_MAGIC_TEXT.charCodeAt(index)) {
            return false;
        }
    }
    return true;
}

/**
 * 由文件头嗅探真实的音频容器。
 *
 * 顺序即优先级：先认容器头（fLaC / OggS / ftyp / RIFF-WAVE / FORM），
 * 再认 MP3 的 ID3v2 头或 MPEG 帧同步，最后认 Monkey's Audio（ape）。
 *
 * @param head 文件前 12 字节即可
 * @returns 容器；认不出返回 null
 */
export function detectAudioContainer(head: Uint8Array): IAudioContainer | null {
    if (!head || head.length < 4) {
        return null;
    }
    const ascii = (start: number, end: number): string => {
        let text = "";
        for (let index = start; index < end && index < head.length; index += 1) {
            text += String.fromCharCode(head[index]);
        }
        return text;
    };

    if (ascii(0, 4) === "fLaC") {
        return { ext: "flac", mime: "audio/flac" };
    }
    if (ascii(0, 4) === "OggS") {
        return { ext: "ogg", mime: "audio/ogg" };
    }
    if (ascii(4, 8) === "ftyp") {
        return { ext: "m4a", mime: "audio/mp4" };
    }
    if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") {
        return { ext: "wav", mime: "audio/wav" };
    }
    if (ascii(0, 4) === "FORM" && (ascii(8, 12) === "AIFF" || ascii(8, 12) === "AIFC")) {
        return { ext: "aiff", mime: "audio/aiff" };
    }
    if (ascii(0, 3) === "ID3") {
        return { ext: "mp3", mime: "audio/mpeg" };
    }
    // MPEG-1/2/2.5 帧同步：11 位全 1
    if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) {
        return { ext: "mp3", mime: "audio/mpeg" };
    }
    if (ascii(0, 4) === "MAC ") {
        return { ext: "ape", mime: "audio/ape" };
    }
    return null;
}

/**
 * 从 URL 路径里猜容器（仅当文件头认不出时的兜底）。
 *
 * @param url 音频地址
 * @returns 容器；猜不到返回 null
 */
export function containerFromUrl(url: string): IAudioContainer | null {
    if (typeof url !== "string" || !url) {
        return null;
    }
    let pathname = url;
    try {
        pathname = new URL(url).pathname;
    } catch {
        pathname = url.split(/[?#]/)[0] ?? url;
    }
    const match = /\.([A-Za-z0-9]{1,5})$/.exec(pathname);
    if (!match) {
        return null;
    }
    const ext = match[1].toLowerCase();
    const known = CACHE_CONTAINER_EXTENSIONS.includes(ext);
    if (!known) {
        return null;
    }
    return { ext, mime: EXT_MIME[ext] ?? "audio/mpeg" };
}

/**
 * 落盘容器兜底：先看 URL，再退回 mp3。
 *
 * 绝大多数音源就是 mp3 / flac；真正的容器由 `detectAudioContainer` 决定，
 * 这里只在「文件头认不出、URL 也没扩展名」的极端情况下给一个可用值。
 *
 * @param url 音频地址
 * @returns 容器
 */
export function fallbackContainer(url: string): IAudioContainer {
    return containerFromUrl(url) ?? { ext: "mp3", mime: "audio/mpeg" };
}

/**
 * 缓存文件名：缓存键转义 + 容器扩展名。
 *
 * 与旧版差别只有扩展名（旧版固定 `.mdc`）；键的转义规则保持不变
 * （`key.replace(/[^\w.-]/g, "_")`），否则反解与历史索引会全部失配。
 *
 * @param key 缓存键 `${platform}:${songId}:${quality}`
 * @param ext 容器扩展名（不含点）
 * @returns 文件名（不含目录）
 */
export function cacheFileNameFor(key: string, ext: string): string {
    const safeExt = String(ext ?? "").replace(/^\./, "").toLowerCase() || "mp3";
    return `${String(key ?? "").replace(/[^\w.-]/g, "_")}.${safeExt}`;
}

/**
 * 旁车元数据文件名（与音频文件同目录，追加后缀）。
 *
 * 我们没有引入 ID3 / Vorbis **写入**库（现有 `music-metadata` 只读），
 * 所以歌名 / 歌手 / 专辑 / 封面写进旁车 JSON；音频文件本身保持原始字节，
 * 能被任意播放器打开。读取时「内嵌标签优先、旁车补缺、封面只认旁车」。
 *
 * @param file 音频文件名
 * @returns 旁车文件名
 */
export function sidecarFileNameFor(file: string): string {
    return `${String(file ?? "")}.meta.json`;
}

/**
 * 去掉缓存文件的扩展名（任意音频容器或旧 `.mdc`）。
 *
 * 旧实现只认 `.mdc`，改成通用容器后文件名变成 `xxx.mp3`，
 * 反解缓存键前必须先把扩展名剥掉。
 *
 * @param fileName 文件名（可含目录，只取最后一段）
 * @returns 不含扩展名的文件名
 */
export function stripCacheFileExtension(fileName: string): string {
    const base = String(fileName ?? "").split(/[\\/]/).pop() ?? "";
    const lower = base.toLowerCase();
    if (lower.endsWith(LEGACY_CACHE_EXT)) {
        return base.slice(0, base.length - LEGACY_CACHE_EXT.length);
    }
    const dot = base.lastIndexOf(".");
    if (dot <= 0) {
        return base;
    }
    const ext = base.slice(dot + 1).toLowerCase();
    if (!CACHE_CONTAINER_EXTENSIONS.includes(ext)) {
        return base;
    }
    return base.slice(0, dot);
}

/**
 * 判断文件名是否是「通用容器格式的缓存文件」。
 *
 * 注意：**仅凭扩展名无法区分缓存与普通音乐**（两者都是 .mp3/.flac），
 * 调用方必须再叠「在缓存目录内」与「文件名能被反解成缓存键」两条判据。
 *
 * @param fileName 文件名
 * @returns 扩展名属于通用音频容器返回 true
 */
export function isCacheContainerFileName(fileName: string): boolean {
    const base = String(fileName ?? "");
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot >= base.length - 1) {
        return false;
    }
    return CACHE_CONTAINER_EXTENSIONS.includes(base.slice(dot + 1).toLowerCase());
}

/**
 * 音频元数据（内嵌标签与旁车共用的形状）。
 */
export interface IAudioTagMeta {
    title?: string;
    artist?: string;
    album?: string;
    duration?: number;
    artwork?: string;
}

/** 取一个非空字符串，否则 undefined */
function trimmedOrUndefined(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * 合并「内嵌标签」与「旁车元数据」。
 *
 * 顺序语义：
 * - 歌名 / 歌手 / 专辑 / 时长：内嵌优先，缺失时用旁车补（旁车来自歌曲库，更完整）；
 * - 封面：只认旁车（实测源文件内嵌封面极少，解析成本换不来收益）。
 *
 * @param embedded 内嵌标签
 * @param sidecar 旁车
 * @returns 合并结果（无任何可用字段时为 null）
 */
export function mergeAudioTagMeta(
    embedded: IAudioTagMeta | null | undefined,
    sidecar: IAudioTagMeta | null | undefined,
): IAudioTagMeta | null {
    const merged: IAudioTagMeta = {
        title: trimmedOrUndefined(embedded?.title) ?? trimmedOrUndefined(sidecar?.title),
        artist: trimmedOrUndefined(embedded?.artist) ?? trimmedOrUndefined(sidecar?.artist),
        album: trimmedOrUndefined(embedded?.album) ?? trimmedOrUndefined(sidecar?.album),
        duration:
            typeof embedded?.duration === "number" && embedded.duration > 0
                ? embedded.duration
                : typeof sidecar?.duration === "number" && sidecar.duration > 0
                  ? sidecar.duration
                  : undefined,
        artwork: trimmedOrUndefined(sidecar?.artwork),
    };
    if (merged.title || merged.artist || merged.album || merged.duration || merged.artwork) {
        return merged;
    }
    return null;
}

/**
 * 缓存条目里**可展示的实测字段**（R8 补录：缓存命中也能显示「格式 · 码率 · 采样率 · 大小」）。
 *
 * ## 字段来源
 * - `measuredBytes`：优先读取新索引的 `measuredBytes`；旧索引没有该字段时回落到
 *   `size`（落盘字节数，旧索引一直有）。两者都没有 / 非法 → 不返回，**绝不估算**。
 * - `format`：落盘时由取址结果写入（`codec` / `bitrate` / `sampleRate` / `bitDepth` /
 *   `lossless`）。旧条目可能没有 → 原样返回 `undefined`，由展示层省略。
 *
 * ## 为什么放在纯函数文件
 * 主进程 `main/index.ts` 依赖 electron，纯 Node 单测跑不起来；这里零依赖，
 * 可以同时被写入（save）与读取（lookup）复用，防止两边字段口径分叉。
 */
export interface ICacheMeasuredFields {
    /** 音频文件字节数（新的优先 measuredBytes，旧的回落到 size） */
    measuredBytes?: number;
    /** 落盘时实测的容器参数 */
    format?: Record<string, unknown>;
}

/**
 * 把索引条目里的 size / format 归一成展示字段。
 *
 * @param entry 索引条目（新 / 旧形态均可）
 * @returns 可展示字段；缺失或非法时不填
 */
export function cacheMeasuredFieldsOf(entry?: {
    size?: unknown;
    measuredBytes?: unknown;
    format?: unknown;
} | null): ICacheMeasuredFields {
    const result: ICacheMeasuredFields = {};
    const bytes = entry?.measuredBytes ?? entry?.size;
    if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
        result.measuredBytes = Math.floor(bytes);
    }
    if (entry?.format && typeof entry.format === "object" && !Array.isArray(entry.format)) {
        result.format = entry.format as Record<string, unknown>;
    }
    return result;
}
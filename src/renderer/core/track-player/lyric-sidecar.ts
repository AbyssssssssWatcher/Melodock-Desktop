/**
 * @file renderer/core/track-player/lyric-sidecar.ts
 * @description
 * 本地歌曲「在线匹配到的歌词」落盘（sidecar）与读回的纯逻辑 + 注入式 IO。
 *
 * ## 为什么落盘
 *
 * 本地歌（裸文件 / `.mdc` 播放缓存）自己不带歌词，只能靠在线匹配拿一次；
 * 断网、平台限流、换网络时再播就没词。把命中结果写成 `.lrc` 后，下一次走
 * 「同名 lrc」即可零网络出词 —— 这也是档 2 的验收口径。
 *
 * ## 写到哪里
 *
 * 1. **同目录** `<音频文件名>.lrc` / `<音频文件名>-tr.lrc`：与插件层的读取口径
 *    完全一致（`shared/plugin-manager/main/plugin-methods.ts` 的 `getLyric`），
 *    用户能直接看到、也能自己改；
 * 2. **`.mdc` 播放缓存 / 目录不可写**：`<userData>/lyrics-cache/<key>.lrc`。
 *    `.mdc` 的文件名是 `wy_29764473_super.mdc`（缓存键转义后的产物），在旁边
 *    写同名 lrc 既会被缓存清理带走、也不好认，所以统一放 userData；
 *    `key` 优先取 `$$cacheKey` 反解出的原平台原 id（`wy-29764473`，同一首歌
 *    的不同音质共用一份），退化才用 `platform-id`。
 *
 * ## 失败必须静默
 *
 * 外置盘拔出 / 只读目录 / OneDrive 锁文件都会让写盘失败：本次歌词已经显示了，
 * 写失败只影响「下次离线」。因此本模块**任何情况下都不抛错**，只回传结果供
 * 调用方记一行日志，不弹提示、不阻塞播放。
 *
 * ## 头部注释与解析器兼容
 *
 * 落盘内容带一行 `// MeloDock lyric sidecar | source=... | fetched=...`，
 * 便于用户识别「这是播放器补的，不是我自己放的」。`LyricParser` 只按
 * `[mm:ss]` 时间标签切行，**第一个时间标签之前的文本会被丢弃**，所以带头安全；
 * 但**纯文本歌词**（一个时间标签都没有）会走「按行兜底」，那行注释会被当成
 * 歌词显示 —— 因此 `decorateSidecarText` 只在有至少一个时间标签时才加头。
 *
 * ## 可测试性
 *
 * 本文件不 import 任何 `window` 相关模块：fs 与 userData 目录由调用方注入。
 * 纯 Node（`node:test`）可以直接 import，用内存 fs 桩覆盖读写逻辑。
 */

import { splitCacheKey } from "@/renderer/core/local-music/cache-key";
import { hasLyricContent, stripLyricCredits } from "@/renderer/utils/lyric-clean";

/** userData 下的歌词缓存目录名 */
export const LYRIC_SIDECAR_DIR = "lyrics-cache";

/** 歌曲目录下的**歌词子目录**名（`<musicDir>/lyrics/<title>.lrc`） */
export const LYRIC_DIR_NAME = "lyrics";

/** 同目录歌词文件的候选扩展名（与插件层一致，按优先级） */
export const LYRIC_SIDECAR_EXTENSIONS = [".lrc", ".LRC", ".txt"] as const;

/**
 * 「歌词目录规范」只认 `.lrc`。
 *
 * 与同目录 sidecar 的 `.lrc/.LRC/.txt` 不同，这里是有组织习惯的整理目录：
 * 用户按规范建目录时不会混用 `.txt`。Windows 文件名大小写不敏感，
 * 所以 `.LRC` 不必再单独列一份候选（否则每层多一倍 stat）。
 */
const LYRIC_DIR_EXTENSION = ".lrc";

/** 多歌手分隔符：目录规范里只取第一位（`周杰伦/费玉清` → `周杰伦`） */
const ARTIST_SPLIT_RE = /\s*(?:[/、,;&+＋]|feat\.?|ft\.?)\s*/i;

/** 落盘文件头的前缀（识别「播放器补的词」与用户自己的 lrc） */
const SIDECAR_HEADER_PREFIX = "// MeloDock lyric sidecar";

/** LRC 时间标签（`[mm:ss]` / `[mm:ss.xx]` / `[hh:mm:ss]`） */
const LRC_TIMESTAMP_RE = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/;

/** 文件名里不允许出现的字符（Windows 保留字符 + 控制字符） */
const UNSAFE_KEY_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f]/g;

/**
 * 落盘/读回需要的最小文件系统能力。
 *
 * 真机是 `@shared/utils/renderer` 的 `fsUtil`（preload 直接调 `fs/promises`）；
 * 单测注入内存实现即可。
 */
export interface ILyricSidecarFs {
    isFile: (filePath: string) => Promise<boolean>;
    readFile: (filePath: string, encoding: "utf8") => Promise<string>;
    writeFile: (filePath: string, data: string, encoding: "utf8") => Promise<unknown>;
    /** 递归创建目录（preload 的 `fs.mkdir`）；缺省时缓存目录写不进去会静默失败 */
    mkdir?: (dirPath: string) => Promise<unknown>;
}

/**
 * 从本地歌曲条目里取 sidecar 需要的字段。
 *
 * 只声明用到的几个，避免让本模块依赖 `IMusic.IMusicItem` 的完整形状
 * （渲染层条目还有大量可选内部字段）。
 */
export interface ILyricSidecarItem {
    "$$localPath"?: string | null;
    "$$cacheFile"?: boolean;
    "$$cacheKey"?: string | null;
    "$$originPlatform"?: string | null;
    "$$originId"?: string | null;
    platform?: string | null;
    id?: string | null;
    /** 歌曲标题（「歌词目录规范」用 `<title>.lrc` 找文件） */
    title?: string | null;
    /** 歌手（多歌手只取第一位作为目录名） */
    artist?: string | null;
    /** 专辑名（`<artist>/<album>/<title>.lrc`） */
    album?: string | null;
}

/** 一份 sidecar 歌词（原始 LRC + 可选翻译） */
export interface ILyricSidecarContent {
    rawLrc: string;
    translation?: string;
}

/**
 * 读回结果：在歌词之外多带一个「是不是我们落盘的」标记。
 *
 * 取词优先级是 **sidecar（我们落盘）→ 内嵌标签 → 同名 lrc（用户自己放的）**：
 * 同目录的 `<name>.lrc` 两者共用同一个路径，只能靠文件头（或 userData 目录）
 * 区分。带头的 / 来自 userData 缓存的才算 sidecar，其余按「用户的 lrc」排在
 * 内嵌标签之后。
 */
export interface ILyricSidecarReadResult extends ILyricSidecarContent {
    /** 是否播放器自己落盘的（带文件头，或来自 userData 缓存） */
    isPersisted: boolean;
}

/** 一组 sidecar 文件路径（主歌词 + 翻译） */
export interface ILyricSidecarPaths {
    main: string;
    translation: string;
}

/** 内部读回结果：正文 + 是否我们落盘 */
interface ILyricSidecarText {
    text: string;
    isPersisted: boolean;
}

/** 写入结果（供调用方记日志；失败不抛错） */
export interface ILyricSidecarWriteResult {
    /** 本次真正写成功的文件 */
    written: string[];
    /** 已存在、按「不覆盖」跳过的文件 */
    skipped: string[];
    /** 写入失败的文件（含原因） */
    failed: Array<{ path: string; reason: string }>;
}

/**
 * 这条本地条目是不是**播放缓存**（`.mdc`）。
 *
 * 判据用 `$$cacheFile` 标志 + `.mdc` 后缀双保险：历史数据里字段可能缺失，
 * 而扩展名反正是缓存文件自己带的。
 *
 * @param item 本地歌曲条目
 * @returns 是否缓存文件
 */
export function isLyricSidecarCacheFile(item: ILyricSidecarItem): boolean {
    if (item["$$cacheFile"] === true) {
        return true;
    }
    const localPath = String(item["$$localPath"] ?? "").trim();
    return localPath.toLowerCase().endsWith(".mdc");
}

/**
 * 生成 userData 歌词缓存的键（不含扩展名）。
 *
 * 顺序：
 * 1. `$$cacheKey`（`${platform}:${songId}:${quality}`）反解出的 `platform-id`
 *    —— 精确身份，同一首歌的不同音质共用一份；
 * 2. 下载 sidecar 回填的 `$$originPlatform` / `$$originId`；
 * 3. 退化用条目自己的 `platform-id`（本地条目是 `本地-<路径 md5>`）。
 *
 * @param item 本地歌曲条目
 * @returns 文件名安全的键；一条都取不到时 `undefined`
 */
export function buildLyricSidecarKey(item: ILyricSidecarItem): string | undefined {
    const fromCache = splitCacheKey(String(item["$$cacheKey"] ?? "").trim());
    const origin = fromCache.length === 2 && fromCache[1]
        ? fromCache
        : [String(item["$$originPlatform"] ?? "").trim(), String(item["$$originId"] ?? "").trim()];
    if (origin[0] && origin[1]) {
        return `${sanitizeKeyPart(origin[0])}-${sanitizeKeyPart(origin[1])}`;
    }

    const platform = String(item.platform ?? "").trim();
    const id = String(item.id ?? "").trim();
    if (platform && id) {
        return `${sanitizeKeyPart(platform)}-${sanitizeKeyPart(id)}`;
    }
    return undefined;
}

/**
 * 音频同目录的 **写入** 目标（`<base>.lrc` / `<base>-tr.lrc`）。
 *
 * 只做字符串处理，**不判断文件是否存在**。读回候选（含 `.LRC` / `.txt`）
 * 见 `buildLyricSidecarCandidates`。
 *
 * @param localPath 音频 / 缓存文件绝对路径
 * @returns 主歌词与翻译路径；`localPath` 为空时 `undefined`
 */
export function buildLyricSidecarPathsNearFile(
    localPath?: string | null,
): ILyricSidecarPaths | undefined {
    const filePath = String(localPath ?? "").trim();
    if (!filePath) {
        return undefined;
    }
    const base = filePath.replace(/\.[^./\\]+$/, "");
    return {
        main: `${base}${LYRIC_SIDECAR_EXTENSIONS[0]}`,
        translation: `${base}-tr${LYRIC_SIDECAR_EXTENSIONS[0]}`,
    };
}

/**
 * 同目录 **读回** 的候选路径：`<base>.lrc` / `.LRC` / `.txt` 与 `-tr` 三个扩展名。
 *
 * 与插件层（`plugin-methods.ts`）的 `exts = [".lrc", ".LRC", ".txt"]` 对齐：
 * 用户从别处下的歌词经常是 `.txt`，不能只看 `.lrc`。
 *
 * @param localPath 音频 / 缓存文件绝对路径
 * @returns 主歌词与翻译的候选路径（按优先级）；`localPath` 为空时都是空数组
 */
export function buildLyricSidecarCandidates(
    localPath?: string | null,
): { main: string[]; translation: string[] } {
    const filePath = String(localPath ?? "").trim();
    if (!filePath) {
        return { main: [], translation: [] };
    }
    const base = filePath.replace(/\.[^./\\]+$/, "");
    return {
        main: LYRIC_SIDECAR_EXTENSIONS.map((ext) => `${base}${ext}`),
        translation: LYRIC_SIDECAR_EXTENSIONS.map((ext) => `${base}-tr${ext}`),
    };
}

/**
 * 「歌词目录规范」的输入：音频绝对路径 + 元信息（原始大小写，归一化在函数内完成）。
 *
 * 与 `ILyricSidecarItem` 分开：这里只关心「路径 + 标题/歌手/专辑」三件套，
 * 别的入口（扫描 / 校验 / 批量预检）拿不到完整条目时也能直接算候选。
 */
export interface ILyricDirCandidateInput {
    /** 音频文件绝对路径（用来定位同目录的 `lyrics/`） */
    filePath?: string | null;
    /** 歌曲标题（必填：缺了就没有候选） */
    title?: string | null;
    /** 歌手（多歌手只取第一位作为目录名） */
    artist?: string | null;
    /** 专辑名（`<artist>/<album>/<title>.lrc` 那一层） */
    album?: string | null;
}

/**
 * 「歌词目录规范」的候选路径（音频同目录的 `lyrics/` 子目录），**扁平列表**。
 *
 * 层级固定三层，**先浅后深**（浅层更可能是用户临时放的，优先命中）：
 *
 * 1. `<musicDir>/lyrics/<title>.lrc`
 * 2. `<musicDir>/lyrics/<artist>/<title>.lrc`
 * 3. `<musicDir>/lyrics/<artist>/<album>/<title>.lrc`
 *
 * 每一层的主歌词后面**紧跟**它自己的 `-tr.lrc` 翻译文件（同层配对，浅层主轨
 * 不会配上深层翻译），所以完整顺序是：
 *
 * `[L1 主, L1 翻译, L2 主, L2 翻译, L3 主, L3 翻译]`
 *
 * 本函数只做字符串处理，**不判断文件是否存在**。
 * **只在用户的音乐目录上查找（只读，不写、不建索引）**：命中后由调用方把内容
 * 落到 userData 缓存（见 `LyricSidecarStore.write` 的 `target: "cache"`），
 * 下次直接走 sidecar，零查找。
 *
 * 文件名归一化（Windows）：`< > : " / \ | ? *` 与控制字符 → `_`，
 * 去首尾空格、连续空格压成一个、去结尾的点。**不做大小写变换**：Windows 的
 * 文件系统本来就大小写不敏感，`夜曲.lrc` 与 `夜曲.LRC` 是同一个文件；是否
 * 真的存在由调用方的 `fs` 判断（`isFile` / `stat`），这里给原始大小写的路径即可。
 * 多歌手只取第一位（`周杰伦/费玉清` → `周杰伦`）。
 *
 * @param input 音频路径 + 标题 / 歌手 / 专辑
 * @returns 候选 `.lrc` 路径（按优先级）；没有路径 / 没有标题时 `[]`
 */
export function buildLyricDirCandidates(input: ILyricDirCandidateInput): string[] {
    const filePath = String(input.filePath ?? "").trim();
    // 取最后一个分隔符之前的部分当目录；纯文件名（没有分隔符）定位不到目录
    const musicDir = filePath.replace(/[\\/][^\\/]*$/, "");
    const title = normalizeLyricFileName(input.title);
    if (!musicDir || musicDir === filePath || !title) {
        return [];
    }

    const root = `${musicDir}/${LYRIC_DIR_NAME}`;
    const dirs = [root];
    // 歌手缺失 → 第 2、3 层都跳过；专辑缺失 → 只跳过第 3 层
    const artist = normalizeLyricFileName(firstArtistName(input.artist));
    if (artist) {
        dirs.push(`${root}/${artist}`);
        const album = normalizeLyricFileName(input.album);
        if (album) {
            dirs.push(`${root}/${artist}/${album}`);
        }
    }

    return dirs.flatMap((dir) => [
        `${dir}/${title}${LYRIC_DIR_EXTENSION}`,
        `${dir}/${title}-tr${LYRIC_DIR_EXTENSION}`,
    ]);
}

/**
 * 把扁平候选拆成「主歌词 / 翻译」两组（`LyricSidecarStore.readFromLyricDir` 用）。
 *
 * 为什么不复用扁平列表而是另出一份分组视图：读目录时要按层配对（第 n 层主轨
 * 只去找第 n 层的翻译），分组后 `main[i]` 与 `translation[i]` 天然对齐。
 * 顺序的定义只保留在 `buildLyricDirCandidates` 一处，这里按「主轨 + 紧随其后的
 * 翻译」成对出现的约定，按下标奇偶拆开，避免两条链路各写一份归一化逻辑。
 *
 * `.mdc` 播放缓存直接返回空：它放在 userData 的缓存目录里，旁边不会有用户的
 * `lyrics/` 目录。
 *
 * @param item 本地歌曲条目（需要 `$$localPath` + `title`）
 * @returns 主歌词与翻译的候选路径（按优先级）；没有路径 / 没有标题时都是空数组
 */
export function buildLyricDirCandidateGroups(
    item: ILyricSidecarItem,
): { main: string[]; translation: string[] } {
    if (isLyricSidecarCacheFile(item)) {
        return { main: [], translation: [] };
    }

    const flat = buildLyricDirCandidates({
        filePath: item["$$localPath"],
        title: item.title,
        artist: item.artist,
        album: item.album,
    });
    return {
        main: flat.filter((_, index) => index % 2 === 0),
        translation: flat.filter((_, index) => index % 2 === 1),
    };
}

/**
 * 把标题 / 歌手 / 专辑名归一化成可用的文件名 / 目录名。
 *
 * Windows 上 `<>:"/\|?*` 与控制字符一律换成 `_`；连续空格合并成一个、
 * 去首尾空格、去掉结尾的点（Windows 会静默截断 `foo.`）。**不做大小写变换**：
 * 大小写不敏感是 Windows 文件系统的行为，强行小写反而会破坏中文以外的原名。
 *
 * @param value 原始片段（标题 / 歌手 / 专辑）
 * @returns 归一化后的片段；空串表示这一层不可用
 */
export function normalizeLyricFileName(value?: string | null): string {
    return String(value ?? "")
        .replace(UNSAFE_KEY_CHARS_RE, "_")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/g, "")
        .trim();
}

/**
 * 多歌手只取第一位（`周杰伦/费玉清` → `周杰伦`，`A feat. B` → `A`）。
 *
 * 目录规范里 `<artist>` 只能是一个目录名；按分隔符切不开的艺名（如 `AC/DC`）
 * 会退化，此时用第一层 `<title>.lrc` 或第二层的完整名字都能兜住。
 *
 * @param value 原始歌手串
 * @returns 第一位歌手
 */
function firstArtistName(value?: string | null): string {
    const raw = String(value ?? "").trim();
    if (!raw) {
        return "";
    }
    return (raw.split(ARTIST_SPLIT_RE)[0] ?? raw).trim();
}

/**
 * userData 歌词缓存的路径与目录。
 *
 * @param userDataDir `app.getPath("userData")`
 * @param key `buildLyricSidecarKey` 的结果
 * @returns 目录 + 主歌词 + 翻译路径
 */
export function buildLyricSidecarCachePaths(
    userDataDir: string,
    key: string,
): ILyricSidecarPaths & { dir: string } {
    const root = String(userDataDir ?? "").trim().replace(/[\\/]+$/, "");
    const dir = `${root}/${LYRIC_SIDECAR_DIR}`;
    return {
        dir,
        main: `${dir}/${key}${LYRIC_SIDECAR_EXTENSIONS[0]}`,
        translation: `${dir}/${key}-tr${LYRIC_SIDECAR_EXTENSIONS[0]}`,
    };
}

/**
 * 生成落盘文件头（来源平台 + 抓取时间）。
 *
 * @param sourceLabel 来源标签，形如 `wy:29764473`
 * @param now 抓取时间（单测注入固定值）
 * @returns 单行注释
 */
export function buildLyricSidecarHeader(sourceLabel: string, now: Date = new Date()): string {
    const label = String(sourceLabel ?? "").trim() || "unknown";
    return `${SIDECAR_HEADER_PREFIX} | source=${label} | fetched=${now.toISOString()}`;
}

/**
 * 给歌词正文加文件头。
 *
 * **纯文本歌词不加**：`LyricParser` 对「一个时间标签都没有」的内容会按行兜底，
 * 头注释会被当成第一句歌词显示出来。
 *
 * @param text 原始 LRC
 * @param header 文件头（`buildLyricSidecarHeader`）
 * @returns 带头 / 原样
 */
export function decorateSidecarText(text: string, header: string): string {
    const body = String(text ?? "").replace(/^\uFEFF/, "");
    if (!body.trim() || !LRC_TIMESTAMP_RE.test(body)) {
        return body;
    }
    if (body.startsWith(SIDECAR_HEADER_PREFIX)) {
        return body;
    }
    return `${header}\n${body}`;
}

/**
 * 读回时剥掉文件头与 BOM。
 *
 * @param text 文件内容
 * @returns 纯 LRC；只有文件头时返回空串
 */
export function stripSidecarHeader(text: string): string {
    const body = String(text ?? "").replace(/^\uFEFF/, "");
    if (!body.startsWith(SIDECAR_HEADER_PREFIX)) {
        return body;
    }
    const lineEnd = body.indexOf("\n");
    return lineEnd >= 0 ? body.slice(lineEnd + 1) : "";
}

/**
 * 本地歌词 sidecar 的读写门面。
 *
 * 读：同目录（我们的落盘 / 用户自己放的 lrc）→ `lyrics/` 目录规范 → userData 缓存；
 * 写：同目录优先，`.mdc` 与写失败的文件落 userData 缓存。
 * 所有 IO 异常都被吞掉，调用方只看结果。
 */
export class LyricSidecarStore {
    constructor(
        private readonly io: ILyricSidecarFs,
        private readonly getUserDataDir: () => Promise<string>,
    ) {}

    /**
     * 读一份 sidecar。
     *
     * 同目录优先（用户手放的 lrc 与我们的落盘在同一个路径），
     * 主歌词 / 翻译各自独立回落到 userData 缓存；`isPersisted` 用来区分
     * 「我们落盘的 sidecar」与「用户自己的 lrc」，供调用方排优先级。
     *
     * @param item 本地歌曲条目
     * @returns 歌词 + 是否我们落盘；完全没有时 `undefined`
     */
    public async read(item: ILyricSidecarItem): Promise<ILyricSidecarReadResult | undefined> {
        const nearFile = buildLyricSidecarCandidates(item["$$localPath"]);
        const cached = await this.resolveCachePaths(item);

        const nearMain = await this.readFirst(nearFile.main);
        const cacheMain = nearMain ? undefined : await this.readText(cached?.main, true);
        const nearTranslation = await this.readFirst(nearFile.translation);
        const cacheTranslation = nearTranslation
            ? undefined
            : await this.readText(cached?.translation, true);

        const main = nearMain ?? cacheMain;
        const translation = nearTranslation ?? cacheTranslation;
        if (!main && !translation) {
            return undefined;
        }
        if (main) {
            return {
                rawLrc: main.text,
                // 只有主轨在时翻译才对得上；主轨缺失时把翻译提到主轨（与插件层一致）
                translation: translation?.text,
                isPersisted: main.isPersisted,
            };
        }
        return {
            rawLrc: translation!.text,
            isPersisted: translation!.isPersisted,
        };
    }

    /**
     * 读「歌词目录规范」：`<musicDir>/lyrics/...`（三层，先浅后深）。
     *
     * 与 `read` 分开：目录规范命中后要落 **userData 缓存**（不能动用户的目录），
     * 调用方需要知道这份词来自哪里，所以不并进 `read` 的 sidecar 判定。
     * 翻译只在**命中的同一层**找（`<title>.lrc` 配 `-tr.lrc`），避免浅层主轨
     * 配上深层翻译。
     *
     * @param item 本地歌曲条目
     * @param accept 可选的「内容可用」判据（如只有制作名单的文件应视为没命中）；
     *    返回 false 时**继续试下一层**，不会用一层空词挡住深层的真歌词
     * @returns 主歌词 + 可选翻译；目录里没有时 `undefined`
     */
    public async readFromLyricDir(
        item: ILyricSidecarItem,
        accept?: (content: ILyricSidecarContent) => boolean,
    ): Promise<ILyricSidecarContent | undefined> {
        const candidates = buildLyricDirCandidateGroups(item);
        for (let index = 0; index < candidates.main.length; index += 1) {
            const main = await this.readText(candidates.main[index]);
            if (!main) {
                continue;
            }
            const translation = await this.readText(candidates.translation[index]);
            const content: ILyricSidecarContent = {
                rawLrc: main.text,
                translation: translation?.text,
            };
            if (accept && !accept(content)) {
                continue;
            }
            return content;
        }
        return undefined;
    }

    /**
     * 把在线命中的歌词落盘。
     *
     * **不覆盖已有文件**：用户自己放的 lrc / 之前落过的盘都保持原样。
     * 写失败 / 没有可写位置时静默返回，结果里带上失败原因供日志使用。
     *
     * @param item 本地歌曲条目
     * @param content 命中的歌词（在线匹配 / `lyrics/` 目录）
     * @param options.sourceLabel 来源标签（`wy:29764473`）
     * @param options.now 抓取时间（单测注入）
     * @param options.target `auto`（默认：同目录 → userData）或 `cache`
     *     （**只写 userData**；`lyrics/` 目录命中的落盘用它，绝不改用户的目录）
     * @returns 写入结果
     */
    public async write(
        item: ILyricSidecarItem,
        content: ILyricSidecarContent,
        options: { sourceLabel?: string; now?: Date; target?: "auto" | "cache" } = {},
    ): Promise<ILyricSidecarWriteResult> {
        const result: ILyricSidecarWriteResult = { written: [], skipped: [], failed: [] };

        // 先用**不带文件头**的原文判断「有没有正文」：否则只有制作名单的歌词
        // 会因为多了那行注释而被误判成有词，落一份永远读不出内容的盘。
        const rawLrc = content.rawLrc ?? "";
        const rawTranslation = content.translation ?? "";
        const hasMain = hasLyricContent(stripLyricCredits(rawLrc));
        const hasTranslation = hasLyricContent(stripLyricCredits(rawTranslation));
        if (!hasMain && !hasTranslation) {
            return result;
        }

        const header = buildLyricSidecarHeader(options.sourceLabel ?? "", options.now ?? new Date());
        const mainText = decorateSidecarText(rawLrc, header);
        const translationText = decorateSidecarText(rawTranslation, header);

        // `.mdc` 缓存不写同目录（会被缓存清理带走，也不好认）；
        // `target: "cache"` 时强制只写 userData（`lyrics/` 目录命中的落盘走这里）
        const useNearFile = options.target !== "cache" && !isLyricSidecarCacheFile(item);
        const nearFile = useNearFile
            ? buildLyricSidecarPathsNearFile(item["$$localPath"])
            : undefined;
        const cached = await this.resolveCachePaths(item);

        const targets: Array<{ sameDir?: string; cache?: string; text: string }> = [];
        if (hasMain) {
            targets.push({ sameDir: nearFile?.main, cache: cached?.main, text: mainText });
        }
        if (hasTranslation) {
            targets.push({
                sameDir: nearFile?.translation,
                cache: cached?.translation,
                text: translationText,
            });
        }

        let cacheDirEnsured = false;
        for (const target of targets) {
            if (target.sameDir && (await this.tryWrite(target.sameDir, target.text, result))) {
                continue;
            }
            if (!target.cache) {
                continue;
            }
            if (!cacheDirEnsured) {
                cacheDirEnsured = true;
                await this.ensureDir(cached?.dir);
            }
            await this.tryWrite(target.cache, target.text, result);
        }

        return result;
    }

    /**
     * 按优先级读第一个存在的候选文件（`.lrc` → `.LRC` → `.txt`）。
     *
     * @param filePaths 候选路径（按优先级）
     * @returns 第一个有正文的内容；都没有时 `undefined`
     */
    private async readFirst(filePaths: string[]): Promise<ILyricSidecarText | undefined> {
        for (const filePath of filePaths) {
            const text = await this.readText(filePath);
            if (text) {
                return text;
            }
        }
        return undefined;
    }

    /**
     * 逐文件读取（不存在 / 空文件 / 异常都算没有）。
     *
     * @param filePath 候选路径
     * @param forcePersisted 是否强制标记为「我们落盘的」（userData 缓存恒为 true）
     * @returns 剥掉文件头后的正文 + 来源标记；没有时 `undefined`
     */
    private async readText(
        filePath?: string,
        forcePersisted = false,
    ): Promise<ILyricSidecarText | undefined> {
        if (!filePath) {
            return undefined;
        }
        try {
            if (!(await this.io.isFile(filePath))) {
                return undefined;
            }
            const raw = String(await this.io.readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
            const text = stripSidecarHeader(raw);
            if (!text.trim()) {
                return undefined;
            }
            return {
                text,
                isPersisted: forcePersisted || raw.startsWith(SIDECAR_HEADER_PREFIX),
            };
        } catch {
            return undefined;
        }
    }

    /**
     * 写一个文件：已存在视为「可用」，异常记入失败但**不抛出**。
     *
     * @param filePath 目标路径
     * @param text 内容
     * @param result 汇总结果
     * @returns 是否可用（已存在或写成功）
     */
    private async tryWrite(
        filePath: string,
        text: string,
        result: ILyricSidecarWriteResult,
    ): Promise<boolean> {
        try {
            if (await this.io.isFile(filePath)) {
                result.skipped.push(filePath);
                return true;
            }
            await this.io.writeFile(filePath, text, "utf8");
            result.written.push(filePath);
            return true;
        } catch (error) {
            result.failed.push({
                path: filePath,
                reason: error instanceof Error ? error.message : String(error),
            });
            return false;
        }
    }

    /**
     * 确保缓存目录存在（`mkdir` 不可用 / 创建失败都不抛错，交给后面的写盘兜底）。
     *
     * @param dir 缓存目录
     */
    private async ensureDir(dir?: string): Promise<void> {
        if (!dir || !this.io.mkdir) {
            return;
        }
        try {
            await this.io.mkdir(dir);
        } catch {
            // 目录已存在 / 权限不足都无所谓：随后 writeFile 会给出真实结果
        }
    }

    /**
     * 算出 userData 缓存路径。
     *
     * @param item 本地歌曲条目
     * @returns 路径；没有键 / 取不到 userData 时 `undefined`
     */
    private async resolveCachePaths(
        item: ILyricSidecarItem,
    ): Promise<(ILyricSidecarPaths & { dir: string }) | undefined> {
        const key = buildLyricSidecarKey(item);
        if (!key) {
            return undefined;
        }
        try {
            const userDataDir = await this.getUserDataDir();
            if (!String(userDataDir ?? "").trim()) {
                return undefined;
            }
            return buildLyricSidecarCachePaths(userDataDir, key);
        } catch {
            return undefined;
        }
    }
}

/**
 * 把一段字符串变成安全的文件名片段。
 *
 * 只把 Windows 保留字符（`<>:"/\|?*`）与控制字符换成 `_`，并去掉结尾的
 * 空格 / 点（Windows 会静默截断）。保留中文等 Unicode 字符 —— 平台名
 * （`本地`）与歌曲 id 都不会因此撞车，而文件名更好认。
 *
 * @param value 原始片段
 * @returns 安全片段
 */
function sanitizeKeyPart(value: string): string {
    const cleaned = String(value ?? "")
        .trim()
        .replace(UNSAFE_KEY_CHARS_RE, "_")
        .replace(/[. ]+$/g, "");
    return cleaned || "_";
}
/**
 * @file platform-adapter/main/lyric.ts
 * @description
 * wy / tx 两家的**歌词与封面**获取（T01b spike，只做这两家）。
 *
 * 为什么必须自建：T01 已实测证明落雪脚本（星海 v2.3.11）的 `lyric` / `pic` 恒为 `null`，
 * 所以歌词与封面不能依赖落雪源，只能走平台自有接口。
 *
 * 三家接口的实测形态（详见 docs/spike-lyric-findings.md）：
 *
 * | 项 | wy | tx |
 * | --- | --- | --- |
 * | 歌词接口 | `music.163.com/api/song/lyric` | `c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg` |
 * | 返回包装 | 纯 JSON | **JSONP**（`MusicJsonCallback({...})`）或纯 JSON（带 `format=json`） |
 * | 歌词编码 | 明文 LRC | **默认 base64**（带 `nobase64=1` 才明文） |
 * | 翻译字段 | `tlyric.lyric`（非空时可用） | `trans`（base64，常为 null） |
 * | 逐字歌词 | `yrc` —— **匿名不可得** | `qrc` —— **匿名不可得** |
 * | 无歌词信号 | `lrc.lyric === ""`（`nolyric` 字段不出现） | `lyric` 为**占位文案**「此歌曲为没有填词的纯音乐」 |
 * | 封面 | `song/detail` 的 `al.picUrl`，**返回 http:// 需升级 https** | `y.gtimg.cn/music/photo_new/T002R{size}M000{albummid}.jpg` |
 *
 * 三条必须注意的坑（都已在代码里处理）：
 * 1. wy 的 `picUrl` 是 `http://`，Electron 渲染进程在 https 页面里会混合内容拦截 → 统一升 https。
 * 2. tx 无歌词时**不返回空串**，而是一条带时间戳的占位文案；直接展示会出现「显示一行假歌词」。
 * 3. tx 的 base64 有时是「看起来像 base64 的明文」，不能无脑 decode → 先判别再解码。
 *
 * 出网统一走 `platform-http` 的 `platformRequest`（架构 §4.5 的唯一出网口），
 * 本文件**不直接依赖 axios / fetch**。
 */

import { platformRequest } from "../../platform-http/main/index";
import { stripJsonp } from "../../platform-http/main/jsonp";
import { decryptQrc, parseQrc } from "./qrc";

/** 支持的平台 */
export type LyricPlatform = "wy" | "tx";

/**
 * 一行的逐字时间轴。
 *
 * `timeMs` 用「行起始毫秒」而不是行序号做键：歌词解析器会按时间排序、
 * 也会删掉制作名单行，行序号会错位，时间戳不会。
 */
export interface ILyricCharTimeline {
    /** 行起始毫秒（与 `rawLrc` 中该行的时间戳一致） */
    timeMs: number;
    /** 该行每个字符相对行首的起始毫秒，与行文本逐字符对应 */
    starts: number[];
}

/** 逐字（或逐词）歌词的一行 */
export interface IWordByWordLine {
    /** 该行起始时间（毫秒） */
    t: number;
    /** 该行持续时长（毫秒） */
    d: number;
    /** 歌词文本 */
    text: string;
}

/** 无歌词原因，UI 据此决定展示「纯音乐」还是「暂无歌词」 */
export type LyricAbsentReason =
    /** 接口返回空字符串（wy 的纯音乐典型表现） */
    | "empty"
    /** 命中平台占位文案（tx 的纯音乐典型表现） */
    | "placeholder"
    /** 接口明确表示查不到歌词（retcode 非 0 等） */
    | "not-found"
    /** 请求本身失败 */
    | "request-failed";

/**
 * 统一歌词结果。
 *
 * 字段刻意与 MeloDock 的 `ILyric.ILyricSource`（`src/types/media.d.ts`）对齐：
 * `rawLrc` + `translation` + 兼容字段 `lrc`，可直接赋给 `ILyricSource`。
 */
export interface ILyricResult {
    /** 歌词来源平台 */
    source: LyricPlatform;
    /** 原始 LRC（带 `[mm:ss.xx]` 时间戳）。无歌词时为空串 */
    rawLrc: string;
    /** 兼容字段，与 `rawLrc` 同值（`ILyric.ILyricSource.lrc`） */
    lrc: string;
    /** 翻译歌词（LRC 格式，与原文时间轴对齐）。无翻译时 undefined */
    translation?: string;
    /**
     * 逐字歌词。**当前仅 tx（QQ 音乐）可用** —— QRC 匿名可得，解密解析见 `./qrc`。
     * wy 的 yrc 需 eapi/weapi 加密参数，匿名拿不到，仍是行级。
     */
    wordByWord?: IWordByWordLine[];
    /**
     * 逐字时间轴（仅 QRC 可得）。按「行起始毫秒」索引，供渲染层做真实逐字高亮。
     * 没有时 UI 会退回「按行时长均分」的逐字效果。
     */
    charStarts?: ILyricCharTimeline[];
    /** 是否算「有歌词」：非空 且 非占位文案 */
    hasLyric: boolean;
    /**
     * 是否含有效时间轴。
     * `false` 表示只有致谢/版权文案（如「未经许可,不得翻唱或使用」），
     * UI 建议按无歌词处理，否则会渲染出没有滚动效果的一行字。
     */
    hasTimeline: boolean;
    /** 无歌词原因（`hasLyric === true` 时为 undefined） */
    absentReason?: LyricAbsentReason;
    /** 调试用：接口原始返回的摘要（retcode / subcode / 响应长度） */
    debug?: {
        retcode?: number;
        subcode?: number;
        payloadLength?: number;
    };
}

/**
 * 逐字歌词不可用的统一说明。
 *
 * - wy `yrc`：需要 eapi/weapi 加密参数，匿名 `api/song/lyric` 与 `api/song/lyric/v1`
 *   都只返回 `lrc / tlyric / klyric`，无 `yrc` 字段（四种参数组合实测均无）。
 * - tx `qrc`：**已接通**。`u.y.qq.com/cgi-bin/musicu.fcg` 的 `GetPlayLyricInfo`
 *   匿名可用（`songID` 传 0 即可），`data.lyric` 是 hex 密文，用 `qrc-decoder` 解密后
 *   是带逐字时间轴的 XML，解析见 `./qrc`。
 *
 * 所以逐字现在是「QQ 音乐有，网易云没有」：没有逐字数据时 UI 退回按行时长均分推进。
 */
export const WORD_BY_WORD_UNAVAILABLE_REASON =
    "wy yrc 需 eapi/weapi 加密参数，匿名不可得；tx qrc 已接通（musicu GetPlayLyricInfo + qrc-decoder 解密）";

/** wy 接口根 */
const WY_API = "https://music.163.com";

/** tx 歌词接口 */
const TX_LYRIC_URL = "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg";

/** tx musicu 接口根（QRC 逐字歌词） */
const TX_MUSICU_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg?format=json";

/** tx 封面接口模板（`size` 形如 `300x300`，`albummid` 为专辑 mid） */
const TX_COVER_TEMPLATE = "https://y.gtimg.cn/music/photo_new/T002R{size}M000{albummid}.jpg";

/** tx 封面支持的尺寸（实测四档都可用） */
export const TX_COVER_SIZES = ["150x150", "300x300", "500x500", "800x800"] as const;

/** tx 封面尺寸类型 */
export type TxCoverSize = (typeof TX_COVER_SIZES)[number];

/**
 * 平台占位歌词文案。
 *
 * tx 对纯音乐**不返回空串**，而是返回
 * `[00:00:00]此歌曲为没有填词的纯音乐，请您欣赏`（带时间戳，会被正常解析成一行歌词）。
 * 不识别它，UI 就会把这句话当成歌词显示出来。
 */
const PLACEHOLDER_PATTERNS: RegExp[] = [
    /此歌曲为没有填词的纯音乐/,
    /此歌曲为没有填词/,
    /纯音乐[，,]?\s*请您欣赏/,
    /没有填词的纯音乐/,
    /^\[?\d{0,2}:?\d{0,2}[.:]\d{0,3}\]?\s*纯音乐\s*$/,
];

/** LRC 时间轴正则：`[mm:ss]` 或 `[mm:ss.xx]` 或 `[mm:ss:xx]` */
const LRC_TIMELINE_RE = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/;

/**
 * 判断一段歌词文本是否是平台占位文案。
 *
 * @param text 歌词文本
 * @returns 是否占位
 */
export function isPlaceholderLyric(text: string): boolean {
    const value = String(text ?? "").trim();
    if (!value) {
        return false;
    }
    return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * 判断歌词是否含有效时间轴。
 *
 * @param text 歌词文本
 * @returns 是否含 `[mm:ss.xx]`
 */
export function hasLrcTimeline(text: string): boolean {
    return LRC_TIMELINE_RE.test(String(text ?? ""));
}

/**
 * 尝试把「可能是 base64 的明文」还原成人能读的文本。
 *
 * tx 在**未带 `nobase64=1`** 时返回 base64；但个别场景会直接返回明文。
 * 因此不能无脑 `Buffer.from(s, "base64")`（会把明文破坏成乱码）。
 *
 * @param value 接口里的 `lyric` / `trans` 原值
 * @returns 解码后的文本（识别失败时原样返回）
 */
export function decodeMaybeBase64(value: unknown): string {
    if (typeof value !== "string" || !value) {
        return "";
    }
    const text = value.trim();
    // 明文特征：含 LRC 时间戳、或含中文/换行 —— 直接返回
    if (LRC_TIMELINE_RE.test(text) || /[\u4e00-\u9fa5]/.test(text) || text.includes("\n")) {
        return text;
    }
    // base64 特征：只含 base64 字符集且长度是 4 的倍数
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(text) || text.length % 4 !== 0) {
        return text;
    }
    try {
        const decoded = Buffer.from(text, "base64").toString("utf-8");
        // 解码后必须像文本（含可打印字符，且不是大量替换符）
        if (decoded && !/\uFFFD{2,}/.test(decoded) && /[\u4e00-\u9fa5A-Za-z[]/.test(decoded)) {
            return decoded;
        }
    } catch {
        /* 落到原样返回 */
    }
    return text;
}

/**
 * 组装统一结果（两家共用）。
 *
 * @param source 平台
 * @param rawLrc 原始 LRC
 * @param translation 翻译 LRC
 * @param debug 调试信息
 * @returns 统一歌词结果
 */
function buildLyricResult(
    source: LyricPlatform,
    rawLrc: string,
    translation: string | undefined,
    debug?: ILyricResult["debug"],
    charStarts?: ILyricCharTimeline[],
): ILyricResult {
    const text = String(rawLrc ?? "").trim();
    const translationText = String(translation ?? "").trim();
    const hasTimeline = hasLrcTimeline(text);
    const placeholder = isPlaceholderLyric(text);
    const hasLyric = text.length > 0 && !placeholder;

    let absentReason: LyricAbsentReason | undefined;
    if (text.length === 0) {
        absentReason = "empty";
    } else if (placeholder) {
        absentReason = "placeholder";
    }

    return {
        source,
        rawLrc: text,
        lrc: text,
        translation: translationText ? translationText : undefined,
        wordByWord: undefined,
        charStarts: charStarts?.length ? charStarts : undefined,
        hasLyric,
        hasTimeline,
        absentReason,
        debug,
    };
}

// ---------------------------------------------------------------------------
// 网易云
// ---------------------------------------------------------------------------

/** wy `api/song/lyric` 的响应结构（只声明用到的字段） */
interface IWyLyricResponse {
    /** 200 为正常 */
    code?: number;
    /** 是否纯音乐（实测不出现，按可选处理） */
    nolyric?: boolean;
    /** 是否未收录 */
    uncollected?: boolean;
    lrc?: { version?: number; lyric?: string };
    tlyric?: { version?: number; lyric?: string };
    klyric?: { version?: number; lyric?: string };
    /** 新版逐字字段（实测匿名拿不到） */
    yrc?: { version?: number; lyric?: string };
    /** 是否「需要付费/无版权」等标记 */
    sfy?: boolean;
    qfy?: boolean;
    sgc?: boolean;
}

/**
 * 取网易云歌词。
 *
 * 接口：`GET https://music.163.com/api/song/lyric?id={songId}&lv=1&kv=1&tv=-1`
 *
 * - `lv=1` 原文、`tv=-1` 翻译、`kv=1` 卡拉OK（多数歌为空对象）
 * - 参数里加 `yv=1` 也**不会**返回 `yrc`（已实测 4 种组合），见 `WORD_BY_WORD_UNAVAILABLE_REASON`
 *
 * @param songId 网易云数字歌曲 id（字符串或数字均可）
 * @returns 统一歌词结果；请求失败时返回 `absentReason="request-failed"` 而非抛错
 */
export async function getWyLyric(songId: string | number): Promise<ILyricResult> {
    const id = String(songId ?? "").trim();
    if (!id) {
        return buildLyricResult("wy", "", undefined, {});
    }

    let data: IWyLyricResponse;
    try {
        const response = await platformRequest<IWyLyricResponse>({
            platform: "wy",
            url: `${WY_API}/api/song/lyric`,
            params: { id, lv: 1, kv: 1, tv: -1 },
        });
        data = response.data ?? {};
        const rawLrc = data.lrc?.lyric ?? "";
        const translation = data.tlyric?.lyric ?? "";
        // 接口明确说「纯音乐 / 未收录」时，即使有文案也按空处理
        if (data.nolyric === true || data.uncollected === true) {
            return {
                ...buildLyricResult("wy", "", undefined, { retcode: data.code }),
                absentReason: "not-found",
            };
        }
        return buildLyricResult("wy", rawLrc, translation, { retcode: data.code });
    } catch (error) {
        return {
            ...buildLyricResult("wy", "", undefined, {}),
            absentReason: "request-failed",
            debug: { payloadLength: error instanceof Error ? error.message.length : 0 },
        };
    }
}

/** wy `api/v1/song/detail` 的响应结构（只声明用到的字段） */
interface IWySongDetailResponse {
    code?: number;
    songs?: Array<{
        id?: number;
        name?: string;
        al?: {
            id?: number;
            name?: string;
            /** **注意：实测返回 `http://`，且 content-type 是 `image/jpg`** */
            picUrl?: string;
        };
    }>;
}

/**
 * 把封面地址规范成可安全使用的 https 绝对地址。
 *
 * wy 的 `al.picUrl` 实测返回 `http://p1.music.126.net/...`，
 * Electron 渲染进程若在 https 上下文里加载会被混合内容拦截，因此统一升 https。
 *
 * @param url 原始封面地址
 * @returns https 绝对地址；无法解析时返回 null
 */
export function normalizeCoverUrl(url: string | null | undefined): string | null {
    const value = String(url ?? "").trim();
    if (!value) {
        return null;
    }
    if (value.startsWith("//")) {
        return `https:${value}`;
    }
    if (value.startsWith("http://")) {
        return `https://${value.slice("http://".length)}`;
    }
    if (value.startsWith("https://")) {
        return value;
    }
    return null;
}

/**
 * 取网易云封面地址（不单独请求图片接口，从 `song/detail` 里读 `al.picUrl`）。
 *
 * @param songId 网易云数字歌曲 id
 * @returns https 封面地址；取不到时 null
 */
export async function getWyCoverUrl(songId: string | number): Promise<string | null> {
    const id = String(songId ?? "").trim();
    if (!id) {
        return null;
    }
    try {
        const response = await platformRequest<IWySongDetailResponse>({
            platform: "wy",
            url: `${WY_API}/api/v1/song/detail`,
            // 接口要求 ids 是 JSON 数组字面量，故手动拼（platformRequest 的 params 会 encode 整个字符串，结果一致）
            params: { ids: `[${id}]` },
        });
        return normalizeCoverUrl(response.data?.songs?.[0]?.al?.picUrl);
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// QQ 音乐
// ---------------------------------------------------------------------------

/** tx 歌词接口的响应结构（只声明用到的字段） */
interface ITxLyricResponse {
    /** 0 为正常 */
    retcode?: number;
    /** 0 为正常 */
    code?: number;
    /** 0 为正常；1101 表示查不到 */
    subcode?: number;
    /** 歌词：默认 base64，`nobase64=1` 时为明文 */
    lyric?: string;
    /** 翻译：默认 base64，多为 null */
    trans?: string;
    /** 罗马音：默认 base64，多为 null */
    roma?: string;
}

/** tx 歌词请求参数 */
export interface ITxLyricOptions {
    /**
     * 是否走 JSONP 形态（不带 `format=json`）。
     * 默认 `true` —— 这是浏览器的真实行为，也是 `stripJsonp` 需要覆盖的形态。
     * 设为 `false` 时走 `format=json&nobase64=1`（纯 JSON + 明文），用于对比验证。
     */
    useJsonp?: boolean;
    /**
     * 是否尝试取 QRC 逐字歌词，默认 `true`。
     *
     * QRC 与普通 LRC 是两个接口，并行请求：QRC 提供逐字时间轴，
     * LRC 负责翻译（QRC 的 XML 里只有原文）。
     */
    wordByWord?: boolean;
}

/** musicu `GetPlayLyricInfo` 的响应（只声明用到的字段） */
interface ITxMusicuQrcResponse {
    /** 外层 0 为正常 */
    code?: number;
    req?: {
        /** 0 为正常 */
        code?: number;
        data?: {
            /** 1 表示返回的是 QRC */
            qrc?: number;
            /** 0 表示 `lyric` 是 hex 密文 */
            crypt?: number;
            /** QRC hex 密文 */
            lyric?: string;
            /** 翻译（base64 或明文 LRC，常为空） */
            trans?: string;
        };
    };
}

/**
 * 取 QQ 音乐 QRC 逐字歌词。
 *
 * - 接口匿名可用，`songID` 传 0 也能返回（已实测）；
 * - `data.lyric` 是 hex 密文，交给 `./qrc` 解密 + 解析；
 * - 翻译仍在另一个 LRC 接口里，这里只透传 `trans`（通常为空）。
 *
 * @param mid QQ 音乐 `songmid`
 * @returns 逐字歌词与时间轴；不可用时 null（调用方退回普通 LRC）
 */
async function getTxQrc(
    mid: string,
): Promise<{ rawLrc: string; translation?: string; charStarts: ILyricCharTimeline[] } | null> {
    try {
        const response = await platformRequest<ITxMusicuQrcResponse>({
            platform: "tx",
            url: TX_MUSICU_URL,
            method: "POST",
            body: {
                req: {
                    module: "music.musichallSong.PlayLyricInfo",
                    method: "GetPlayLyricInfo",
                    param: { songMID: mid, songID: 0, format: "json", qrc: 1 },
                },
            },
        });
        const data = response.data?.req?.data;
        if (!data || data.qrc !== 1 || !data.lyric) {
            return null;
        }
        // crypt 非 0 时不是已知的 hex 密文格式，直接放弃（不能拿乱码当歌词）
        if (data.crypt !== undefined && data.crypt !== 0) {
            return null;
        }
        const parsed = parseQrc(decryptQrc(data.lyric));
        if (parsed.lines.length === 0) {
            return null;
        }
        return {
            rawLrc: parsed.lrc,
            translation: decodeMaybeBase64(data.trans) || undefined,
            charStarts: parsed.lines.map((line) => ({
                timeMs: line.timeMs,
                starts: line.starts,
            })),
        };
    } catch {
        return null;
    }
}

/**
 * 请求 tx 的普通 LRC 接口（jsonp / json 两种形态）。
 *
 * @param mid QQ 音乐 `songmid`
 * @param useJsonp 是否走 JSONP 形态
 * @returns 响应体；两种形态都失败时 null
 */
async function requestTxLrc(mid: string, useJsonp: boolean): Promise<ITxLyricResponse | null> {
    const params: Record<string, string | number> = { songmid: mid, g_tk: 5381 };
    if (!useJsonp) {
        params.format = "json";
        params.nobase64 = 1;
    }

    try {
        const response = await platformRequest<ITxLyricResponse>({
            platform: "tx",
            url: TX_LYRIC_URL,
            params,
            // JSONP 形态必须显式声明，纯 JSON 形态也一并交给 stripJsonp（它两种都能吃）
            parse: useJsonp ? "jsonp" : "json",
        });
        return response.data ?? {};
    } catch {
        // parse 失败时再兜底一次：拿原始文本自己 stripJsonp（应对 callback 名变化）
        try {
            const raw = await platformRequest<string>({
                platform: "tx",
                url: TX_LYRIC_URL,
                params,
                parse: "text",
            });
            return stripJsonp<ITxLyricResponse>(raw.data);
        } catch {
            return null;
        }
    }
}

/**
 * 取 QQ 音乐歌词。
 *
 * 两个接口并行：
 * 1. `musicu.fcg` 的 `GetPlayLyricInfo` —— QRC 逐字歌词（主歌词 + 逐字时间轴）；
 * 2. `fcg_query_lyric_new.fcg` —— 普通 LRC，负责翻译（QRC 的 XML 里没有翻译）。
 *
 * QRC 取不到（无逐字版权 / 纯音乐）时退回 LRC 接口的结果，行为与接入前一致。
 *
 * @param songmid QQ 音乐 `songmid`（**不是**数字 `songid`）
 * @param options 请求选项
 * @returns 统一歌词结果；请求失败时返回 `absentReason="request-failed"` 而非抛错
 */
export async function getTxLyric(songmid: string, options: ITxLyricOptions = {}): Promise<ILyricResult> {
    const mid = String(songmid ?? "").trim();
    if (!mid) {
        return buildLyricResult("tx", "", undefined, {});
    }
    const useJsonp = options.useJsonp !== false;

    const [qrc, lrcData] = await Promise.all([
        options.wordByWord === false ? Promise.resolve(null) : getTxQrc(mid),
        requestTxLrc(mid, useJsonp),
    ]);

    if (!lrcData) {
        if (qrc) {
            return buildLyricResult("tx", qrc.rawLrc, qrc.translation, {}, qrc.charStarts);
        }
        return {
            ...buildLyricResult("tx", "", undefined, {}),
            absentReason: "request-failed",
        };
    }

    const debug = {
        retcode: lrcData.retcode,
        subcode: lrcData.subcode ?? lrcData.code,
        payloadLength: typeof lrcData.lyric === "string" ? lrcData.lyric.length : 0,
    };

    const isOk =
        (lrcData.retcode ?? 0) === 0 && (lrcData.code ?? 0) === 0 && (lrcData.subcode ?? 0) === 0;

    if (qrc) {
        // 主歌词用 QRC（逐字），翻译优先用 LRC 接口的（QRC 的 trans 基本为空）
        return buildLyricResult(
            "tx",
            qrc.rawLrc,
            qrc.translation ?? decodeMaybeBase64(lrcData.trans),
            debug,
            qrc.charStarts,
        );
    }

    if (!isOk) {
        return {
            ...buildLyricResult("tx", "", undefined, debug),
            absentReason: "not-found",
        };
    }

    const rawLrc = decodeMaybeBase64(lrcData.lyric);
    const translation = decodeMaybeBase64(lrcData.trans);
    return buildLyricResult("tx", rawLrc, translation, debug);
}

/**
 * 组装 QQ 音乐封面地址。
 *
 * 实测四档尺寸（150/300/500/800）都返回 `image/jpeg`，
 * 建议列表页用 `300x300`、播放页用 `800x800`（141 KB，可接受）。
 *
 * @param albummid 专辑 mid（`IRemoteSong.albumId`）
 * @param size 尺寸，默认 `300x300`
 * @returns https 封面地址；`albummid` 为空时返回 null
 */
export function buildTxCoverUrl(albummid: string | null | undefined, size: TxCoverSize = "300x300"): string | null {
    const mid = String(albummid ?? "").trim();
    if (!mid) {
        return null;
    }
    return TX_COVER_TEMPLATE.replace("{size}", size).replace("{albummid}", mid);
}

// ---------------------------------------------------------------------------
// 封面可达性校验
// ---------------------------------------------------------------------------

/** 图片探测结果 */
export interface IImageProbeResult {
    /** 是否可用（HTTP 200 且 content-type 为图片） */
    ok: boolean;
    /** HTTP 状态码 */
    status: number;
    /** content-type（实测 wy 返回非标准的 `image/jpg`） */
    contentType: string;
    /** content-length（字节） */
    contentLength: number;
    /** 失败原因 */
    reason?: string;
}

/**
 * 用 HEAD 请求校验一个图片地址是否可访问。
 *
 * @param url 图片地址
 * @param platform 平台（决定注入哪套 Referer/UA）
 * @param timeoutMs 超时，默认 8000ms
 * @returns 探测结果
 */
export async function probeImage(
    url: string,
    platform: LyricPlatform,
    timeoutMs = 8000,
): Promise<IImageProbeResult> {
    const empty: IImageProbeResult = {
        ok: false,
        status: 0,
        contentType: "",
        contentLength: 0,
        reason: "未请求",
    };
    if (!url) {
        return { ...empty, reason: "url 为空" };
    }
    if (!url.startsWith("https://")) {
        return { ...empty, reason: "非 https（Electron 会拦截混合内容）" };
    }
    try {
        const response = await fetch(url, {
            method: "HEAD",
            headers: {
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                Referer: platform === "wy" ? "https://music.163.com/" : "https://y.qq.com/",
                Accept: "image/*,*/*",
            },
            signal: AbortSignal.timeout(timeoutMs),
        });
        const contentType = response.headers.get("content-type") ?? "";
        const contentLength = Number(response.headers.get("content-length") ?? 0);
        const isImage = /^image\//i.test(contentType);
        return {
            ok: response.status === 200 && isImage,
            status: response.status,
            contentType,
            contentLength,
            reason: response.status !== 200 ? `HTTP ${response.status}` : isImage ? undefined : `非图片：${contentType}`,
        };
    } catch (error) {
        return { ...empty, reason: error instanceof Error ? error.message : String(error) };
    }
}

// ---------------------------------------------------------------------------
// 统一入口
// ---------------------------------------------------------------------------

/**
 * 按平台取歌词（T07 的 `getLyric` 可直接用这个）。
 *
 * @param platform `wy` | `tx`
 * @param songId wy 用数字 songId，tx 用 songmid
 * @returns 统一歌词结果
 */
export async function getLyric(platform: LyricPlatform, songId: string): Promise<ILyricResult> {
    if (platform === "wy") {
        return getWyLyric(songId);
    }
    if (platform === "tx") {
        return getTxLyric(songId);
    }
    return buildLyricResult(platform, "", undefined, {});
}

/**
 * 按平台取封面地址。
 *
 * @param platform `wy` | `tx`
 * @param args wy 传 songId；tx 传 albummid
 * @param size tx 尺寸（wy 忽略此参数）
 * @returns https 封面地址；取不到时 null
 */
export async function getCoverUrl(
    platform: LyricPlatform,
    args: string,
    size: TxCoverSize = "300x300",
): Promise<string | null> {
    if (platform === "wy") {
        return getWyCoverUrl(args);
    }
    if (platform === "tx") {
        return buildTxCoverUrl(args, size);
    }
    return null;
}

/**
 * 把统一结果转成 MeloDock 的 `ILyric.ILyricSource`（`src/types/media.d.ts`）。
 *
 * 只保留有值的字段，避免给现有歌词解析器塞 `undefined` 键。
 *
 * @param result 统一歌词结果
 * @returns 可直接赋给 `ILyricSource` 的对象，无歌词时返回 null
 */
export function toILyricSource(
    result: ILyricResult,
): { lrc?: string; rawLrc?: string; translation?: string; charStarts?: ILyricCharTimeline[] } | null {
    if (!result.hasLyric) {
        return null;
    }
    const payload: {
        lrc?: string;
        rawLrc?: string;
        translation?: string;
        charStarts?: ILyricCharTimeline[];
    } = {
        rawLrc: result.rawLrc,
        lrc: result.rawLrc,
    };
    if (result.translation) {
        payload.translation = result.translation;
    }
    if (result.charStarts?.length) {
        payload.charStarts = result.charStarts;
    }
    return payload;
}

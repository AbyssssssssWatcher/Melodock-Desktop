/**
 * 落雪脚本冒烟自检（可复用断言库）。
 *
 * 由 T01 spike 的一次性脚本重构而来，目的：**换源上线前跑一遍，10 秒内回答
 * 「这份脚本还能不能取到地址」**。T07 可直接调用单个 `checkXxx()`，也可调
 * `runLxSmoke()` 跑全量。
 *
 * 设计约束：
 * 1. **不抛异常**。所有失败都收敛成 `ILxSmokeCheckResult`，调用方（CLI / IPC / 设置页）
 *    只处理数据，不处理异常。
 * 2. **可裁剪**。`includeNetwork: false` 时只跑离线检查（沙箱隔离 / 并发 / 管道），
 *    适合放进单测或 CI（不依赖第三方后端可用性）。
 * 3. **每个 check 独立**。除「真实脚本类」检查共用一个 `LxScriptRuntime` 外，
 *    其余检查各自建运行时并 `dispose()`，互不污染。
 *
 * 检查清单（编号与 docs/TASKS.md T01 验收标准对应，9 / 10 / b 后缀为补充项）：
 *
 * | id | 检查 | 依赖网络 |
 * | --- | --- | --- |
 * | #7  | `while(true){}` 被 vm timeout 打断 | 否 |
 * | #8a | 10 次并发不串数据（合成脚本，可 100% 断言） | 否 |
 * | #4b | 运行时能完整带回 lyric（合成脚本） | 否 |
 * | #5b | 运行时能完整带回 pic（合成脚本） | 否 |
 * | #1  | inited ≤10s 且声明音源 | 是 |
 * | #2  | wy 真实歌曲 musicUrl | 是 |
 * | #3  | tx 真实歌曲 musicUrl | 是 |
 * | #4  | 真实脚本 lyric | 是 |
 * | #5  | 真实脚本 pic | 是 |
 * | #6  | 错误 musicInfo → 结构化错误 | 是 |
 * | #9  | musicInfo 字段名不能按 lx 规范假设 | 是 |
 * | #8b | 真实脚本 10 次并发不崩不泄漏 | 是 |
 * | #10 | 多曲取址成功率抽样（观测，`informational=true`） | 是 |
 */

import { LxScriptRuntime, LxStructuredError, LxErrorCode, classifyCallFailure, type LxCallFailureKind } from "./spike-runner";
import type { ILxSourceInfo } from "./lx-api";
import type { LxLogger } from "./sandbox";

/** 便于调用方只 import 本模块 */
export type { ILxSourceInfo };

/**
 * 单条检查结果。
 *
 * `informational: true` 的条目（如 #10 成功率抽样）不计入通过率 ——
 * 它反映的是第三方后端可用性，不是我们代码的正确性。
 */
export interface ILxSmokeCheckResult {
    /** 检查编号，如 "#2" */
    id: string;
    /** 检查标题 */
    title: string;
    /** 是否通过 */
    pass: boolean;
    /** 是否为观测项（不计入通过率） */
    informational?: boolean;
    /** 人类可读的现象描述（多行） */
    detail: string;
    /** 结构化附加信息（如命中的音质档位），供编排逻辑消费而不必解析 detail */
    meta?: Record<string, unknown>;
    /** 耗时（ms） */
    costMs?: number;
}

/** 冒烟自检参数 */
export interface ILxSmokeOptions {
    /** 脚本源码 */
    scriptCode: string;
    /** 脚本 id（日志前缀 / 沙箱名），默认 "smoke" */
    scriptId?: string;
    /** 脚本文件名（错误栈展示），默认 `${scriptId}.js` */
    filename?: string;
    /** 日志器，默认不输出（静默） */
    logger?: LxLogger;
    /** wy 验收歌曲（musicInfo 形态） */
    wySong?: Record<string, unknown>;
    /** tx 验收歌曲 */
    txSong?: Record<string, unknown>;
    /** 取址时的音质降档顺序，默认 [320k, 128k, flac] */
    qualityLadder?: string[];
    /** 同步段超时，默认 3000ms */
    syncTimeoutMs?: number;
    /** inited 超时，默认 10000ms */
    initedTimeoutMs?: number;
    /** 单次请求超时，默认 15000ms */
    requestTimeoutMs?: number;
    /**
     * 是否包含依赖真实网络的检查，默认 true。
     * false 时只跑 #7 / #8a / #4b / #5b（可在无网环境验证运行时本身）。
     */
    includeNetwork?: boolean;
    /** 是否包含 #10 多曲成功率抽样，默认 true（约 10s，21 次请求） */
    includeSample?: boolean;
    /** wy 抽样 id 列表 */
    wySampleIds?: string[];
    /** tx 抽样 songmid 列表 */
    txSampleMids?: string[];
    /** 每条检查完成时的回调（CLI 即时打印 / IPC 推进度用） */
    onResult?: (result: ILxSmokeCheckResult) => void;
}

/** 冒烟自检报告 */
export interface ILxSmokeReport {
    /** 全部结果（含观测项） */
    results: ILxSmokeCheckResult[];
    /** 计入通过率的条目 */
    graded: ILxSmokeCheckResult[];
    /** 通过数 */
    passCount: number;
    /** 失败数 */
    failCount: number;
    /** 观测项 */
    informational: ILxSmokeCheckResult[];
    /** 真实脚本是否初始化成功 */
    scriptInited: boolean;
    /** 脚本声明的音源列表（初始化失败时为空对象） */
    sources: Record<string, ILxSourceInfo>;
    /** 总耗时 */
    elapsedMs: number;
}

/** 一次降档尝试 */
interface IQualityAttempt {
    quality: string;
    ok: boolean;
    error?: string;
    /** 失败归因（见 `classifyCallFailure`） */
    kind?: LxCallFailureKind;
    costMs: number;
}

/** 默认 wy 验收歌曲 */
const DEFAULT_WY_SONG: Record<string, unknown> = {
    songmid: "2615049429",
    name: "さよーならまたいつか！",
    singer: "明透",
    albumName: "さよーならまたいつか！",
    interval: "03:31",
};

/** 默认 tx 验收歌曲 */
const DEFAULT_TX_SONG: Record<string, unknown> = {
    songmid: "000MCGCE2vTNt8",
    name: "当世界年纪小",
    singer: "任素汐",
    albumName: "当世界年纪小",
    interval: "04:12",
};

/** 默认抽样 wy id */
const DEFAULT_WY_SAMPLE_IDS = ["3368796065", "1903149553", "2004368978"];

/** 默认抽样 tx songmid */
const DEFAULT_TX_SAMPLE_MIDS = ["000MCGCE2vTNt8", "000rvzuy0pcw4a", "003Kuqzk1mix9K", "003OUlho2HcRHC"];

/** 默认音质降档顺序 */
const DEFAULT_QUALITY_LADDER = ["320k", "128k", "flac"];

/** 死循环假脚本 */
const INFINITE_LOOP_SCRIPT = `
const { send, EVENT_NAMES } = globalThis.lx;
send(EVENT_NAMES.inited, { status: true, sources: {} });
while (true) {}
`;

/** 回显假脚本：把 musicInfo.songmid 原样返回，随机延迟制造乱序 */
const ECHO_SCRIPT = `
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, ({ action, source, info }) => {
    const delay = 5 + Math.floor(Math.random() * 25);
    return new Promise((resolve) => {
        setTimeout(() => resolve(source + "|" + (info.musicInfo && info.musicInfo.songmid) + "|" + info.type), delay);
    });
});
(async () => {
    send(EVENT_NAMES.inited, {
        status: true,
        sources: { wy: { name: "echo", type: "music", actions: ["musicUrl"], qualitys: ["320k"] } },
    });
})();
`;

/** 歌词/封面合成假脚本 */
const LYRIC_PIC_SCRIPT = `
const { EVENT_NAMES, on, send } = globalThis.lx;
const LRC = "[00:00.00]さよーならまたいつか！\\n[00:03.50]作词: test\\n[00:07.20]作曲: test";
on(EVENT_NAMES.request, ({ action }) => {
    if (action === "lyric") return { lyric: LRC, tlyric: "" };
    if (action === "pic") return "https://p1.music.126.net/spike-cover/example.jpg?param=300y300";
    if (action === "musicUrl") return "https://example.com/audio.mp3";
    throw new Error("不支持的操作: " + action);
});
(async () => {
    send(EVENT_NAMES.inited, {
        status: true,
        sources: {
            wy: { name: "synthetic", type: "music", actions: ["musicUrl", "lyric", "pic"], qualitys: ["320k"] },
        },
    });
})();
`;

/** 静默 logger：冒烟自检默认不污染宿主日志 */
export const silentLogger: LxLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
};

/**
 * 截断字符串。
 *
 * @param value 原值
 * @param limit 上限
 * @returns 文本
 */
function clip(value: unknown, limit: number): string {
    const text = typeof value === "string" ? value : String(value);
    return text.length <= limit ? text : `${text.slice(0, limit)}…(共 ${text.length} 字符)`;
}

/**
 * 把错误格式化成一行摘要（不打印完整栈，避免报告过长）。
 *
 * @param error 错误
 * @returns 摘要
 */
export function summarizeError(error: unknown): string {
    if (error instanceof LxStructuredError) {
        const payload = error.toJSON();
        return `[${payload.code}][${payload.stage}] ${payload.message}`;
    }
    if (error instanceof Error) {
        return `${error.name}: ${error.message}`;
    }
    return String(error);
}

/**
 * 按音质降档顺序取播放地址，返回第一个非空结果。
 *
 * @param runtime 运行时
 * @param source 源 key
 * @param musicInfo 音乐信息
 * @param ladder 降档顺序
 * @returns 地址 + 命中音质 + 尝试记录
 */
export async function callMusicUrlWithFallback(
    runtime: LxScriptRuntime,
    source: string,
    musicInfo: Record<string, unknown>,
    ladder: string[] = DEFAULT_QUALITY_LADDER,
): Promise<{ url: string; quality: string; attempts: IQualityAttempt[] }> {
    const attempts: IQualityAttempt[] = [];
    for (const quality of ladder) {
        const startedAt = Date.now();
        try {
            const call = await runtime.call<string>({
                action: "musicUrl",
                source,
                quality,
                musicInfo: { ...musicInfo },
            });
            const url = typeof call.value === "string" ? call.value : "";
            attempts.push({ quality, ok: url.length > 0, costMs: Date.now() - startedAt });
            if (url) {
                return { url, quality, attempts };
            }
        } catch (error) {
            const classified = classifyCallFailure(error);
            attempts.push({
                quality,
                ok: false,
                error: `${classified.code} ${classified.message}`,
                kind: classified.kind,
                costMs: Date.now() - startedAt,
            });
        }
    }
    return { url: "", quality: "", attempts };
}

/**
 * 把降档尝试记录渲染成一行。
 *
 * @param attempts 尝试记录
 * @returns 文本
 */
export function renderAttempts(attempts: IQualityAttempt[]): string {
    return attempts
        .map(
            (item) =>
                `${item.quality}:${item.ok ? "ok" : "fail"}` +
                `${item.error ? `(${item.kind ? `[${item.kind}] ` : ""}${item.error})` : ""} ${item.costMs}ms`,
        )
        .join(" | ");
}

// ---------------------------------------------------------------------------
// 离线检查（不依赖网络）
// ---------------------------------------------------------------------------

/**
 * #7：`while(true){}` 必须在 `syncTimeoutMs` 内被 vm timeout 打断。
 *
 * @param syncTimeoutMs vm 同步超时
 * @returns 检查结果
 */
export async function checkSyncTimeout(syncTimeoutMs = 3000): Promise<ILxSmokeCheckResult> {
    const runtime = new LxScriptRuntime({
        scriptId: "smoke-loop",
        code: INFINITE_LOOP_SCRIPT,
        filename: "smoke-loop.js",
        syncTimeoutMs,
        logger: silentLogger,
    });
    const startedAt = Date.now();
    try {
        await runtime.init();
        return {
            id: "#7",
            title: "while(true) 被 vm timeout 打断",
            pass: false,
            detail: "预期抛错，实际 init 成功 —— vm timeout 未生效",
            costMs: Date.now() - startedAt,
        };
    } catch (error) {
        const costMs = Date.now() - startedAt;
        const code = error instanceof LxStructuredError ? error.code : "";
        return {
            id: "#7",
            title: "while(true) 被 vm timeout 打断",
            pass: code === LxErrorCode.SYNC_TIMEOUT && costMs < syncTimeoutMs + 1000,
            detail: `code=${code} 打断耗时=${costMs}ms（阈值 ${syncTimeoutMs}ms），进程存活未被卡死`,
            costMs,
        };
    } finally {
        runtime.dispose();
    }
}

/**
 * #8a：10 次并发调用不串数据（合成脚本，结果可 100% 断言）。
 *
 * @returns 检查结果
 */
export async function checkConcurrencyIsolation(): Promise<ILxSmokeCheckResult> {
    const runtime = new LxScriptRuntime({
        scriptId: "smoke-echo",
        code: ECHO_SCRIPT,
        filename: "smoke-echo.js",
        logger: silentLogger,
    });
    try {
        await runtime.init();
        const startedAt = Date.now();
        const outcomes = await Promise.all(
            Array.from({ length: 10 }, (_, index) => {
                const songmid = `id-${index}`;
                const quality = index % 2 === 0 ? "320k" : "flac";
                return runtime
                    .call<string>({ action: "musicUrl", source: "wy", quality, musicInfo: { songmid } })
                    .then((result) => ({ expected: `wy|${songmid}|${quality}`, actual: result.value }));
            }),
        );
        const mismatched = outcomes.filter((item) => item.actual !== item.expected);
        const pass = mismatched.length === 0;
        return {
            id: "#8a",
            title: "10 次并发调用不串数据（合成脚本）",
            pass,
            detail: pass
                ? `10/10 返回值与入参一一对应（示例：${outcomes[0].actual}）`
                : `错配 ${mismatched.length} 条，首条：期望 ${mismatched[0].expected} 实际 ${mismatched[0].actual}`,
            costMs: Date.now() - startedAt,
        };
    } catch (error) {
        return {
            id: "#8a",
            title: "10 次并发调用不串数据（合成脚本）",
            pass: false,
            detail: summarizeError(error),
        };
    } finally {
        runtime.dispose();
    }
}

/**
 * #4b / #5b：运行时能否完整带回 lyric / pic（合成脚本）。
 *
 * @returns 两条检查结果
 */
export async function checkLyricPicPipeline(): Promise<ILxSmokeCheckResult[]> {
    const runtime = new LxScriptRuntime({
        scriptId: "smoke-lyric",
        code: LYRIC_PIC_SCRIPT,
        filename: "smoke-lyric.js",
        logger: silentLogger,
    });
    const outputs: ILxSmokeCheckResult[] = [];
    try {
        await runtime.init();

        const lyricCall = await runtime.call<{ lyric?: string } | null>({
            action: "lyric",
            source: "wy",
            quality: "320k",
            musicInfo: { songmid: "any" },
        });
        const lyric = lyricCall.value?.lyric ?? "";
        outputs.push({
            id: "#4b",
            title: "运行时能完整带回 lyric（合成脚本）",
            pass: lyric.length > 0 && lyric.includes("[00:"),
            detail: `lyric 长度=${lyric.length}，前 100 字符: ${clip(lyric, 100)}`,
            costMs: lyricCall.elapsedMs,
        });

        const picCall = await runtime.call<string | null>({
            action: "pic",
            source: "wy",
            quality: "320k",
            musicInfo: { songmid: "any" },
        });
        const pic = typeof picCall.value === "string" ? picCall.value : "";
        outputs.push({
            id: "#5b",
            title: "运行时能完整带回 pic（合成脚本）",
            pass: pic.startsWith("https://"),
            detail: `pic=${pic.slice(0, 80)}`,
            costMs: picCall.elapsedMs,
        });
        return outputs;
    } catch (error) {
        return [
            {
                id: "#4b/#5b",
                title: "运行时能完整带回 lyric / pic（合成脚本）",
                pass: false,
                detail: summarizeError(error),
            },
        ];
    } finally {
        runtime.dispose();
    }
}

// ---------------------------------------------------------------------------
// 真实脚本检查
// ---------------------------------------------------------------------------

/**
 * #2 / #3：对真实歌曲取 musicUrl（带音质降档）。
 *
 * @param runtime 已初始化的运行时
 * @param source 源 key
 * @param song 歌曲 musicInfo
 * @param label 报告标题里的平台名
 * @param ladder 降档顺序
 * @returns 检查结果
 */
export async function checkRealMusicUrl(
    runtime: LxScriptRuntime,
    source: string,
    song: Record<string, unknown>,
    label: string,
    ladder: string[] = DEFAULT_QUALITY_LADDER,
): Promise<ILxSmokeCheckResult> {
    const startedAt = Date.now();
    const result = await callMusicUrlWithFallback(runtime, source, song, ladder);
    return {
        id: source === "wy" ? "#2" : "#3",
        title: `${label} 真实歌曲拿到非空 musicUrl`,
        pass: result.url.length > 0,
        detail:
            `songmid=${String(song.songmid ?? "")} 命中音质=${result.quality || "无"}\n` +
            `降档尝试: ${renderAttempts(result.attempts)}\n` +
            (result.url ? `url 前 80 字符: ${result.url.slice(0, 80)}` : "未取到地址"),
        meta: { quality: result.quality, urlLength: result.url.length },
        costMs: Date.now() - startedAt,
    };
}

/**
 * #4 / #5：真实脚本的 lyric / pic。
 *
 * 注意：这两项在「脚本自身不提供歌词/封面」时会 FAIL —— 这是脚本能力问题，
 * 不是运行时问题（运行时的能力由 #4b / #5b 单独证明）。
 *
 * @param runtime 已初始化的运行时
 * @param source 源 key
 * @param song 歌曲 musicInfo（需与 #2 / #3 同一首，脚本内部有按 id 的缓存）
 * @param quality 音质（脚本侧 `info.type`）
 * @returns 两条检查结果
 */
export async function checkRealLyricAndPic(
    runtime: LxScriptRuntime,
    source: string,
    song: Record<string, unknown>,
    quality: string,
): Promise<ILxSmokeCheckResult[]> {
    const outputs: ILxSmokeCheckResult[] = [];

    try {
        const call = await runtime.call<{ lyric?: string } | null>({
            action: "lyric",
            source,
            quality,
            musicInfo: { ...song },
        });
        const lyric = call.value?.lyric ?? "";
        outputs.push({
            id: "#4",
            title: "真实脚本 lyric（明文 LRC）",
            pass: lyric.length > 0,
            detail: lyric
                ? `lyric 长度=${lyric.length}，前 100 字符: ${clip(lyric, 100)}`
                : "脚本返回 null —— 该脚本不提供歌词（运行时管道由 #4b 证明可用）",
            costMs: call.elapsedMs,
        });
    } catch (error) {
        outputs.push({
            id: "#4",
            title: "真实脚本 lyric（明文 LRC）",
            pass: false,
            detail: summarizeError(error),
        });
    }

    try {
        const call = await runtime.call<string | null>({
            action: "pic",
            source,
            quality,
            musicInfo: { ...song },
        });
        const pic = typeof call.value === "string" ? call.value : "";
        outputs.push({
            id: "#5",
            title: "真实脚本 pic URL",
            pass: pic.length > 0,
            detail: pic ? `pic=${pic.slice(0, 80)}` : "脚本返回 null —— 该脚本不提供封面（运行时管道由 #5b 证明可用）",
            costMs: call.elapsedMs,
        });
    } catch (error) {
        outputs.push({
            id: "#5",
            title: "真实脚本 pic URL",
            pass: false,
            detail: summarizeError(error),
        });
    }

    return outputs;
}

/**
 * #6：传入错误的 musicInfo → 结构化错误，进程不崩。
 *
 * @param runtime 已初始化的运行时
 * @param source 源 key
 * @returns 检查结果
 */
export async function checkStructuredError(runtime: LxScriptRuntime, source = "wy"): Promise<ILxSmokeCheckResult> {
    try {
        await runtime.call<string>({ action: "musicUrl", source, quality: "320k", musicInfo: {} });
        return {
            id: "#6",
            title: "错误 musicInfo 抛结构化错误且进程不崩",
            pass: false,
            detail: "预期抛错，实际成功返回",
        };
    } catch (error) {
        const structured = error instanceof LxStructuredError ? error : null;
        return {
            id: "#6",
            title: "错误 musicInfo 抛结构化错误且进程不崩",
            pass: Boolean(structured && structured.stage === "call" && structured.message.length > 0),
            detail: `${summarizeError(error)}\n宿主进程存活（已捕获，未 crash）`,
        };
    }
}

/**
 * #9：`musicInfo` 字段名不能按 lx 官方规范假设。
 *
 * 断言两件事：
 * 1. 只给 `{ musicId }`（lx 官方 wy 字段）→ 失败；
 * 2. 只给 `{ songmid }` → 成功。
 *
 * 两者同时成立，说明**必须喂字段超集**，否则换任何脚本都可能「缺少 songId」。
 *
 * @param runtime 已初始化的运行时
 * @param probeId wy 探测用歌曲 id
 * @param ladder 降档顺序
 * @returns 检查结果
 */
export async function checkMusicInfoFieldMapping(
    runtime: LxScriptRuntime,
    probeId = "3368796065",
    ladder: string[] = DEFAULT_QUALITY_LADDER,
): Promise<ILxSmokeCheckResult> {
    const startedAt = Date.now();

    let musicIdOnlyFailed = false;
    let musicIdOnlyMessage = "";
    let musicIdOnlyKind: LxCallFailureKind = "unknown";
    try {
        const call = await runtime.call<string>({
            action: "musicUrl",
            source: "wy",
            quality: "320k",
            musicInfo: { musicId: probeId },
        });
        musicIdOnlyFailed = !call.value;
        musicIdOnlyMessage = call.value ? "返回了地址（意外）" : "返回空";
    } catch (error) {
        musicIdOnlyFailed = true;
        const classified = classifyCallFailure(error);
        musicIdOnlyKind = classified.kind;
        musicIdOnlyMessage = `${classified.code} ${classified.message}`;
    }

    const bySongmid = await callMusicUrlWithFallback(runtime, "wy", { songmid: probeId }, ladder);

    return {
        id: "#9",
        title: "musicInfo 字段名不能按 lx 规范假设（musicId 不被识别）",
        // 除了「失败 + 成功」组合，还要求失败被归因为 input（mapper 字段缺失）而非 source（源不可用）：
        // 前者是代码 bug，换源只会一直失败；后者才该换源。
        pass: musicIdOnlyFailed && bySongmid.url.length > 0 && musicIdOnlyKind !== "source",
        detail:
            `只给 { musicId } → ${musicIdOnlyFailed ? "失败" : "成功"}（归因 ${musicIdOnlyKind}）：${musicIdOnlyMessage}\n` +
            `只给 { songmid } → ${bySongmid.url.length > 0 ? `成功（${bySongmid.quality}）` : "失败"}\n` +
            "结论：T07 的 MusicInfoMapper 必须喂**字段超集**（musicId + songmid + id + hash + name + singer + albumName + interval）；" +
            "且失败必须归因为 input（mapper bug）而非 source（换源无用）",
        meta: { musicIdOnlyKind, bySongmidQuality: bySongmid.quality },
        costMs: Date.now() - startedAt,
    };
}

/**
 * #8b：真实脚本 10 次并发，不崩、不泄漏 timer。
 *
 * @param runtime 已初始化的运行时
 * @param wySong wy 歌曲
 * @param txSong tx 歌曲
 * @returns 检查结果
 */
export async function checkRealConcurrency(
    runtime: LxScriptRuntime,
    wySong: Record<string, unknown> = DEFAULT_WY_SONG,
    txSong: Record<string, unknown> = DEFAULT_TX_SONG,
): Promise<ILxSmokeCheckResult> {
    const pendingBefore = runtime.getPendingTimerCount();
    const startedAt = Date.now();
    const settled = await Promise.all(
        Array.from({ length: 10 }, (_, index) => {
            const isWy = index % 2 === 0;
            return runtime
                .call<string>({
                    action: "musicUrl",
                    source: isWy ? "wy" : "tx",
                    quality: "128k",
                    musicInfo: { ...(isWy ? wySong : txSong) },
                })
                .then((result) => ({ ok: true, value: typeof result.value === "string" ? result.value : "" }))
                .catch((error: unknown) => ({ ok: false, value: summarizeError(error) }));
        }),
    );
    const okCount = settled.filter((item) => item.ok && item.value.length > 0).length;
    const pendingAfter = runtime.getPendingTimerCount();

    return {
        id: "#8b",
        title: "真实脚本 10 次并发不崩、不泄漏 timer",
        // 断言的是**运行时稳定性**：10 个调用全部 settle（无挂起 / 无未捕获异常）+ timer 不增长。
        // 「取到几个地址」取决于第三方后端可用性（tx 侧实测 1/4 命中），只作观测，不作门槛。
        pass: settled.length === 10 && pendingAfter <= pendingBefore,
        detail:
            `10 次调用全部 settle（成功取到非空 url ${okCount}/10，取决于第三方后端可用性）\n` +
            `脚本侧 timer 数 before=${pendingBefore} after=${pendingAfter}\n` +
            `客户端事件累计=${runtime.getClientEventCount()}`,
        meta: { okCount, settledCount: settled.length, pendingBefore, pendingAfter },
        costMs: Date.now() - startedAt,
    };
}

/**
 * #10：多曲取址成功率抽样（**观测项，不计入通过率**）。
 *
 * 第三方后端可用性不受我们控制，因此只输出数据。T07 可据此在设置页展示
 * 「某源近期成功率」。
 *
 * @param runtime 已初始化的运行时
 * @param wyIds wy 抽样 id
 * @param txMids tx 抽样 songmid
 * @param ladder 降档顺序
 * @returns 检查结果（informational = true）
 */
export async function reportResolutionSample(
    runtime: LxScriptRuntime,
    wyIds: string[] = DEFAULT_WY_SAMPLE_IDS,
    txMids: string[] = DEFAULT_TX_SAMPLE_MIDS,
    ladder: string[] = DEFAULT_QUALITY_LADDER,
): Promise<ILxSmokeCheckResult> {
    const startedAt = Date.now();
    const lines: string[] = [];
    let wyOk = 0;
    let txOk = 0;

    for (const id of wyIds) {
        const result = await callMusicUrlWithFallback(runtime, "wy", { songmid: id, name: "x", singer: "y" }, ladder);
        if (result.url) {
            wyOk += 1;
        }
        lines.push(`wy ${id} -> ${result.url ? `OK(${result.quality})` : `FAIL(${renderAttempts(result.attempts)})`}`);
    }
    for (const mid of txMids) {
        const result = await callMusicUrlWithFallback(
            runtime,
            "tx",
            { songmid: mid, name: "x", singer: "y", interval: "04:00", albumName: "" },
            ladder,
        );
        if (result.url) {
            txOk += 1;
        }
        lines.push(`tx ${mid} -> ${result.url ? `OK(${result.quality})` : `FAIL(${renderAttempts(result.attempts)})`}`);
    }

    return {
        id: "#10",
        title: "多曲取址成功率抽样（观测，不计入通过率）",
        pass: wyOk === wyIds.length,
        informational: true,
        detail: `${lines.join("\n")}\nwy ${wyOk}/${wyIds.length}，tx ${txOk}/${txMids.length}`,
        costMs: Date.now() - startedAt,
    };
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

/**
 * 跑完整冒烟自检。
 *
 * 顺序刻意安排为「先离线后联网」：沙箱有安全问题时要先暴露，不要被网络噪声掩盖。
 *
 * @param options 参数
 * @returns 报告
 */
export async function runLxSmoke(options: ILxSmokeOptions): Promise<ILxSmokeReport> {
    const logger = options.logger ?? silentLogger;
    const scriptId = options.scriptId ?? "smoke";
    const ladder = options.qualityLadder ?? DEFAULT_QUALITY_LADDER;
    const includeNetwork = options.includeNetwork !== false;
    const includeSample = options.includeSample !== false;
    const wySong = options.wySong ?? DEFAULT_WY_SONG;
    const txSong = options.txSong ?? DEFAULT_TX_SONG;

    const results: ILxSmokeCheckResult[] = [];
    const push = (item: ILxSmokeCheckResult): void => {
        results.push(item);
        options.onResult?.(item);
    };

    const startedAt = Date.now();

    // ---- 离线部分 ----
    push(await checkSyncTimeout(options.syncTimeoutMs ?? 3000));
    push(await checkConcurrencyIsolation());
    for (const item of await checkLyricPicPipeline()) {
        push(item);
    }

    // ---- 联网部分 ----
    let scriptInited = false;
    let sources: Record<string, ILxSourceInfo> = {};
    let sampleResult: ILxSmokeCheckResult | null = null;

    if (includeNetwork) {
        const runtime = new LxScriptRuntime({
            scriptId,
            code: options.scriptCode,
            filename: options.filename ?? `${scriptId}.js`,
            syncTimeoutMs: options.syncTimeoutMs ?? 3000,
            initedTimeoutMs: options.initedTimeoutMs ?? 10000,
            requestTimeoutMs: options.requestTimeoutMs ?? 15000,
            logger,
        });

        try {
            const initResult = await runtime.init();
            scriptInited = true;
            sources = initResult.sources;
            const keys = Object.keys(initResult.sources);
            push({
                id: "#1",
                title: "10s 内收到 inited 并声明音源",
                pass: initResult.elapsedMs <= (options.initedTimeoutMs ?? 10000) && keys.length > 0,
                detail:
                    `sources 数量=${keys.length}，声明源集合=[${keys.join(",")}]\n` +
                    `inited 到达耗时=${initResult.elapsedMs}ms` +
                    (initResult.updateAlert ? `\nupdateAlert=${JSON.stringify(initResult.updateAlert)}` : ""),
                costMs: initResult.elapsedMs,
            });

            const wyResult = await checkRealMusicUrl(runtime, "wy", wySong, "wy", ladder);
            push(wyResult);

            // lyric/pic 用命中的音质档位；脚本内部按 id 缓存，必须先跑过 musicUrl
            const wyQuality = typeof wyResult.meta?.quality === "string" && wyResult.meta.quality
                ? String(wyResult.meta.quality)
                : "320k";
            for (const item of await checkRealLyricAndPic(runtime, "wy", wySong, wyQuality)) {
                push(item);
            }

            push(await checkRealMusicUrl(runtime, "tx", txSong, "tx", ladder));
            push(await checkStructuredError(runtime, "wy"));
            push(await checkMusicInfoFieldMapping(runtime, String(wySong.songmid ?? "3368796065"), ladder));

            if (includeSample) {
                sampleResult = await reportResolutionSample(
                    runtime,
                    options.wySampleIds ?? DEFAULT_WY_SAMPLE_IDS,
                    options.txSampleMids ?? DEFAULT_TX_SAMPLE_MIDS,
                    ladder,
                );
            }

            push(await checkRealConcurrency(runtime, wySong, txSong));
        } catch (error) {
            push({
                id: "#1",
                title: "10s 内收到 inited 并声明音源",
                pass: false,
                detail: summarizeError(error),
            });
        } finally {
            runtime.dispose();
        }

        if (sampleResult) {
            push(sampleResult);
        }
    }

    const informational = results.filter((item) => item.informational);
    const graded = results.filter((item) => !item.informational);
    const passCount = graded.filter((item) => item.pass).length;

    return {
        results,
        graded,
        passCount,
        failCount: graded.length - passCount,
        informational,
        scriptInited,
        sources,
        elapsedMs: Date.now() - startedAt,
    };
}

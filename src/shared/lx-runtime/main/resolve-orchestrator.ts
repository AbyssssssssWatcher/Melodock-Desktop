/**
 * @file lx-runtime/main/resolve-orchestrator.ts
 * @description
 * 取址编排（ARCHITECTURE §3.12 / §3.13）：一次调用跑完
 * **平台优先级 → 档位降档 → 源遍历 → 后缀拦截 → 流探测 → 双缓存 → 熔断**。
 *
 * ## 循环顺序（本文件最关键的 5 行，写反就白做）
 * ```
 * for platform of getPlatformPriority(item)     // 自身平台最前，wy→tx 兜底
 *   for native of qualityLadder                 // ① 先降档
 *     for source of resolveByPlatform(platform) // ② 再换源
 * ```
 * 依据：T01 实测 `tx/320k` 后端失败而同一首歌 `tx/128k` 立刻成功 →
 * 同一平台内降档的命中率远高于换源，所以档位必须在源的外层。
 *
 * ## 三条硬约束
 * 1. **"URL 非空"不是成功判据**（D-27）：必须 `GET + Range` 流探测。
 * 2. **后缀拦截必须先于探测**（D-23）：`.mgg` 的 CDN 链接是**有效**的，探测会返回 206 → 假成功 → 用户听静默。
 * 3. **跨平台必须重新搜 id**（§3.12.2）：不许把 wy 的数字 id 当 tx 的 songmid。
 *
 * ## 为什么依赖全部注入
 * 这些失败模式无法用真网络稳定复现（要 mock 403/206/404/timeout）。
 * 依赖注入让「循环顺序」「后缀先拦」「熔断口径」「缓存命中」四条可以**离线断言**。
 */
import { getPlatformPriority, needsCrossMatch } from "./platform-priority";
import { buildFastSourceLadder, buildQualityLadder, buildSourceLadder, type QualityWhenMissing } from "./quality-map";
import { buildResolveCacheKey, getResolveCache, type ResolveCache } from "./resolve-cache";
import { getSourceBreaker, type SourceBreaker } from "./source-breaker";
import { isBlockedExt } from "../../media-probe/main/suffix-guard";
import type { IProbeResult } from "../../media-probe/main";
import {
    buildMatchNegativeKey,
    getMatchNegativeCache,
    type MatchNegativeCache,
} from "./match-negative-cache";
import { recordResolveAttribution, type ResolveAttributionVerdict } from "./resolve-attribution";
import { inferNativeQualityFromMeasured } from "./measured-quality";
import {
    isCountedVerdict,
    type IResolveAttempt,
    type IResolveFailure,
    type IResolveSuccess,
    type LxResolveResult,
    type ResolveVerdict,
} from "./script-types";

/** 错误码：加密容器后缀被拦截 */
export const WJ_ERROR_BLOCKED_EXT = "WJ-1010";
/** 错误码：跨平台匹配失败 */
export const WJ_ERROR_NO_CROSS_MATCH = "WJ-1011";
/** 错误码：跨平台搜索被限流（本次没搜成，**不写负缓存**） */
export const WJ_ERROR_SEARCH_RATE_LIMITED = "WJ-1018";
/** 错误码：流探测超时 */
export const WJ_ERROR_PROBE_TIMEOUT = "WJ-1012";
/** 错误码：全部平台×档位×源均失败 */
export const WJ_ERROR_ALL_FAILED = "WJ-1013";
/** 错误码：调用参数非法（platform/id 缺失）——**属调用方 bug，不重试不换源** */
export const WJ_ERROR_INPUT_MISSING = "WJ-1014";
/** 错误码：本次取址被高优先级请求抢占（预加载让位，**不是失败**） */
export const WJ_ERROR_PREEMPTED = "WJ-1015";
/** 错误码：单个音源超过时间预算仍未返回播放地址（已换下一个源） */
export const WJ_ERROR_SOURCE_TIMEOUT = "WJ-1016";
/** 错误码：整首取址的总预算耗尽（R2 调度器） */
export const WJ_ERROR_BUDGET_EXHAUSTED = "WJ-1017";

/**
 * 整首取址的默认总预算（毫秒）。
 *
 * 到点立即结束并归因，避免「平台 × 源 × 档位 × 单源 10s」叠加成分钟级。
 * 刷歌等快速模式由**调用方**传更小的 `budgetMs`（6s），这里不猜场景。
 */
export const DEFAULT_TOTAL_BUDGET_MS = 12_000;

/**
 * 自身平台阶段的预算（毫秒，多源共享）。
 *
 * 同平台最准（音质 / 元数据 / 歌词），但也不能无限试：5s 内拿不到就进通用池，
 * 让跨平台兜底有机会。总预算更小时以总预算为准。
 */
export const SAME_PLATFORM_BUDGET_MS = 5_000;

/** 单次跨平台匹配的超时（毫秒），超时按未命中处理（R3-fix：3s → 6s，仍受总预算约束） */
export const MATCH_TIMEOUT_MS = 6_000;

/**
 * 轮换探测单次尝试的预算上限（毫秒，T4）。
 *
 * 探测只是公平性采样，不该为了它拖慢首播：即使探测平台是跨平台（走整首总预算），
 * 这一次尝试也最多等这么久；同时**不会超过** `samePlatformBudgetMs`（5s）。
 */
export const DEFAULT_PROBE_ATTEMPT_BUDGET_MS = 3_000;

/**
 * 剩余预算不足以「留 2s」时，仍给匹配一次**最小尝试**（毫秒）。
 *
 * 为什么需要：命中 `min(6s, 剩余-2s)` 时，前面的平台可能刚好把剩余吃成 ≈2s，
 * 于是下一个平台（如 kg）算出来是 0 被直接 `break` —— 就是「kg 从未被尝试」。
 * 这里给一个极小的下限，保证每个后续平台至少被匹配一次；真正耗时由
 * `withMatchTimeout` 与实际请求决定，不会凭空拖满。
 */
export const MIN_MATCH_BUDGET_MS = 500;

/**
 * 单源时间预算（毫秒）。
 *
 * 一个源（含它的**所有档位**）总共等这么久；超时就记一条 timeout 并换下一个源。
 *
 * ## 为什么必须有
 *
 * 取址是「平台 → 源 → 档位」串行 await 的：脚本自身的 `lx.request` 超时是 15s
 * （还带退避重试），一个卡死的源就能把整首歌拖到几十秒，用户看到的就是
 * 「一直转圈 / 所有源都无法播放」。按顺序匹配只有在「每个源都有上限」时
 * 才真的会往下走。
 *
 * 10s 是取舍：正常取址（脚本请求 + 3s 流探测）通常在 3~6s 内返回；
 * 超过 10s 基本可以判定这个源当前不可用。
 */
export const SOURCE_RESOLVE_TIMEOUT_MS = 10_000;


/**
 * 被抢占信号。
 *
 * 预加载在途请求遇到用户主动取址时会被 `AbortController.abort()`；
 * 这**不是失败**（不计熔断、不写 `playFailures`、不弹 Toast，只记 debug），
 * 所以用独立错误类型与 `WJ-1015` 区分，调用方据此走 `preempted` 分支。
 */
export class LxPreemptedError extends Error {
    public readonly code = WJ_ERROR_PREEMPTED;

    public constructor(message = "取址被更高优先级请求抢占") {
        super(message);
        this.name = "LxPreemptedError";
    }
}

/**
 * 单源取址超时（**不是平台限流、也不是脚本报错**）。
 *
 * 只表示「这个源在预算内没给地址」，编排层据此换下一个源；
 * 与 `LxPreemptedError` 的区别是：这是失败，会计入熔断。
 */
export class SourceTimeoutError extends Error {
    public readonly code = WJ_ERROR_SOURCE_TIMEOUT;

    public constructor(timeoutMs: number) {
        super(`音源 ${timeoutMs}ms 内未返回播放地址，已换下一个`);
        this.name = "SourceTimeoutError";
    }
}

/**
 * 给一次异步调用加超时。
 *
 * ⚠️ 超时**不会真正取消**底层脚本请求（脚本实例没有暴露 abort 给取址调用），
 * 这里只是不再等它：结果被丢弃，编排层继续试下一个源。
 * 脚本自身的请求会在它自己的 15s 超时后结束，不会无限堆积。
 *
 * @param task 被等待的任务
 * @param timeoutMs 超时（非有限正数 = 不限）
 * @returns 任务结果
 * @throws {SourceTimeoutError} 超时
 */
function withSourceTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return task;
    }
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new SourceTimeoutError(timeoutMs));
        }, timeoutMs);
        task.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

/**
 * 给跨平台匹配加超时（R2）。
 *
 * 匹配走适配器 HTTP（默认 15s），一首歌在「目标平台」阶段卡 15s 会把整首预算吃光。
 * 超时按**未命中**处理（返回 null），由调用方记 `noCrossMatch` 并写负缓存。
 * 匹配实现本身可能无法取消（`cross-match.ts` 当前不改），这里只保证**不再等它**。
 *
 * @param task 匹配 Promise
 * @param timeoutMs 超时（非有限正数 = 不限）
 * @returns 匹配结果；超时为 null
 */
async function withMatchTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T | null> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return task;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        return await Promise.race([
            task,
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), timeoutMs);
                const handle = timer as unknown as { unref?: () => void };
                handle?.unref?.();
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

/** 参与取址的源（编排层视角的最小信息） */
export interface IOrchestratorSource {
    /** 源唯一 id（熔断 key） */
    sourceId: string;
    /** 源 key（= 平台 key） */
    sourceKey: string;
    /** 所属脚本 id */
    scriptId: string;
    /** 脚本展示名 */
    scriptName: string;
    /** 是否启用 */
    enabled: boolean;
    /** 排序（小在前） */
    order: number;
    /** 声明的原生档位 */
    qualities: string[];
    /** 是否支持 musicUrl */
    supportsMusicUrl: boolean;
}

/** 取址请求 */
export interface IResolveRequest {
    /** 音乐条目 */
    item: {
        platform?: string;
        id?: string;
        title?: string;
        artist?: string;
        album?: string;
        duration?: number;
    };
    /** 用户选择的 MF 四档 */
    quality: IMusic.IQualityKey;
    /** 锚点不可用策略（`playMusic.whenQualityMissing`） */
    whenQualityMissing?: QualityWhenMissing;
    /** 是否允许跨平台兜底（`playMusic.crossPlatformResolve`） */
    crossPlatformResolve?: boolean;
    /** 探测超时（`playMusic.probeTimeoutMs`），默认 3000 */
    probeTimeoutMs?: number;
    /**
     * 单源时间预算（毫秒），默认 `SOURCE_RESOLVE_TIMEOUT_MS`（10s）。
     *
     * 一个源（含它的所有档位）最多等这么久，超过就记 timeout 换下一个源。
     * 传 0 / 负数 = 不限（仅调试 / 单测用，正常播放不要关）。
     */
    sourceTimeoutMs?: number;
    /** 跳过解析缓存（单条重试 / 预加载不复用旧地址） */
    skipCache?: boolean;
    /**
     * 只请求这一个原生档位（不做降档）。
     *
     * 用户点「Hi-Res / 母带」时用：四档抽象会把它归到 `high/super`，
     * 再按锚点推导成 `flac`，于是点了 Hi-Res 实际请求的是无损 —— 听感没变化，
     * 用户看到的就是「点了没反应」。这里直接钉死档位。
     */
    exactNative?: string;
    /**
     * 是否允许「跨源补档」。
     *
     * 默认 false：一首歌绑定一个源，该源没有的档位就是没有（UI 置灰）。
     * 打开后，用户手点某一档而当前源给不出时，会继续问下一个源 ——
     * 音质可能更高，但会重新引入限流与结果不稳定，所以默认关。
     */
    crossSourceQuality?: boolean;
    /**
     * 只问这一个源（`scriptId::sourceKey`）。
     *
     * 音质探测用：一首歌已经绑定到某个源了，探测就只该问这个源
     * 「你能不能给这一档」，而不是拿别的源的结果来充数。
     */
    preferredSourceId?: string;
    /**
     * 探测模式：**不计熔断**、不写失败记录。
     *
     * 音质可用性探测会故意去试「大概率拿不到」的档位，
     * 正常模式会因为连续失败把好源打进熔断，等于自己把源弄坏了。
     */
    probeMode?: boolean;
    /**
     * T4：轮换探测目标源（`scriptId::sourceKey`）。
     *
     * 由 `LxRuntime` 用探测游标算好后传入；编排层**不自己维护游标**，只负责
     * 「若目标平台在本次候选里，把它提升为第一个尝试的源」。
     *
     * 注入条件（任一不满足即忽略）：非 `probeMode`、非 `exactNative`、
     * 非 `preferredSourceId`、`crossPlatformResolve !== false`。
     */
    probeSourceId?: string;
    /**
     * T4：轮换探测目标所属平台。
     *
     * 不在本次 `platforms` 里（平台被路由关闭 / 非池 / 不允许跨平台）时，
     * 本轮**放弃探测**（尊重「关闭的平台零请求」）。
     */
    probeSourcePlatform?: string;
    /**
     * T4：探测尝试的单次预算上限（毫秒）。
     *
     * 实际生效值 = `min(该值, samePlatformBudgetMs)`，默认
     * {@link DEFAULT_PROBE_ATTEMPT_BUDGET_MS}（3s）。只影响探测那一次尝试，
     * 不影响正常源与其它平台。
     */
    probeAttemptBudgetMs?: number;
    /**
     * 本次取址的用途（R1-2）。
     *
     * `"preload"`：后台预加载。**失败不计熔断**（预加载失败不等于播放会失败，
     * 真正播放时会重新取址；后台预热把源打进熔断是自伤），但成功仍写解析缓存。
     */
    purpose?: "preload";
    /**
     * host 串行队列优先级（R2 显式声明）。
     *
     * 预加载传 `"low"`（可被首播/手动切档的 `"high"` 抢占）；不传时按
     * `purpose === "preload"` / `probeMode` 推导为 low，其余为 high。
     */
    priority?: "high" | "low";
    /**
     * 整首取址总预算（毫秒）。
     *
     * 调用方按场景传：普通播放 12s、刷歌 6s；不传则 {@link DEFAULT_TOTAL_BUDGET_MS}。
     * 到点立即结束并归因，不再让「平台 × 源 × 档位 × 单源 10s」叠加。
     */
    budgetMs?: number;
    /**
     * 自身平台阶段预算（毫秒，多源共享）。默认 {@link SAME_PLATFORM_BUDGET_MS}（5s）。
     * 主要给单测压低时间；产品侧保持 5s。
     */
    samePlatformBudgetMs?: number;
    /**
     * 单次跨平台匹配超时（毫秒），默认 {@link MATCH_TIMEOUT_MS}（6s）；超时按未命中。
     * 实际生效值还会被 `min(本值, 整首剩余预算)` 封顶（见 `remainingForMatch`）。
     * 同样主要给单测压低时间。
     */
    matchTimeoutMs?: number;
    /** 取消信号（预加载让位用，见 `LxPreemptedError`） */
    signal?: AbortSignal;
}

/** 一次取址过程中的实时进度（跨 IPC 只含纯数据） */
export interface IResolveProgressEvent {
    /** 歌曲键 `平台:id`，渲染侧用它过滤出「当前这首歌」的进度 */
    songKey: string;
    /** 歌名（日志展示用） */
    title?: string;
    artist?: string;
    /** 阶段 */
    phase: "start" | "ok" | "fail" | "finish";
    /** 源 id（`${scriptId}::${sourceKey}`）；finish 时为空 */
    sourceId?: string;
    /** 脚本展示名 */
    scriptName?: string;
    /** 平台 key */
    platform?: string;
    /** 本次尝试的档位 */
    quality?: string;
    /** 失败原因 */
    message?: string;
    /** 仅 finish：整首歌是否取到 */
    ok?: boolean;
    /** 仅 finish：总尝试次数 */
    attemptCount?: number;
    /**
     * 本次取址的用途（`preload` / 普通播放 等）。
     *
     * 诊断日志靠它把「后台预加载」和「用户播放」分开统计。
     */
    purpose?: string;
    /** 本次取址的总预算（毫秒） */
    budgetMs?: number;
    /**
     * 这是一次**音质探测**（`probeMode`），不是真正的播放取址。
     *
     * 探测会故意去试「该平台根本没有的档位」（例如汽水平台没有音源），
     * 必然失败。渲染侧必须把这类失败和「播放失败」分开，否则「源」红点
     * 和失败提示会被探测刷满，用户看到的就是「好几首歌光速报所有源都失败」。
     */
    probe?: boolean;
}

/** 编排依赖 */
export interface IResolveOrchestratorDeps {
    /** 取某平台下**已启用且按 order 排序**的源 */
    getSources: (platform: string) => IOrchestratorSource[];
    /**
     * 真正去调脚本取地址。
     *
     * @returns 非空 URL；返回空串或抛错都视为失败
     */
    callMusicUrl: (
        source: IOrchestratorSource,
        params: {
            platform: string;
            musicInfo: Readonly<Record<string, unknown>>;
            quality: string;
            signal?: AbortSignal;
            /**
             * 队列优先级（R1-3）：预加载 / 探测为 low，用户播放为 high。
             * 透传到脚本实例 → `lx.request` 的 host 串行队列。
             */
            priority?: "high" | "low";
        },
    ) => Promise<string>;
    /** 构造 musicInfo（**必须返回冻结对象**，见 `music-info.ts`） */
    toMusicInfo: (
        item: IResolveRequest["item"],
        platform: string,
        songId: string,
    ) => Readonly<Record<string, unknown>>;
    /** 跨平台匹配（T11/T12 未就绪时可不传 → 只试自身平台） */
    matchMusicItem?: (
        item: IResolveRequest["item"],
        target: string,
    ) => Promise<{ matched: { platform: string; id: string } | null; code?: string; message: string }>;
    /**
     * 流探测（默认 `probeMediaUrl`）。
     *
     * `skipCache` 必须**透传**：单条重试时若命中 5 分钟内的旧探测结果，
     * 用户点了「重试」却连一次网络请求都没发出去 —— 表现就是「点了没反应」。
     */
    probe?: (
        url: string,
        opts?: {
            timeoutMs?: number;
            signal?: AbortSignal;
            skipCache?: boolean;
            /** 顺带收集多少字节用于解析容器头（0 = 不解析） */
            collectBytes?: number;
        },
    ) => Promise<IProbeResult>;
    /** 熔断器 */
    breaker?: SourceBreaker;
    /** 解析缓存 */
    resolveCache?: ResolveCache;
    /** 跨平台匹配未命中负缓存（默认全局单例） */
    matchNegativeCache?: MatchNegativeCache;
    /**
     * P3：平台路由（由宿主 `LxRuntime` 注入，读取 `private.sourceRouting`）。
     *
     * - `order`：已排序的平台顺序（`rankPlatforms` 结果；缺省 = 基线）；
     * - `enabled`：启用的平台白名单（关闭的平台**零请求**）。
     *
     * 编排层本身**不读配置**（纯编排），只消费这两个值。
     */
    getPlatformRoute?: () => { order: string[]; enabled: string[] } | null;
    /** 当前时间（单测） */
    now?: () => number;
    /** 告警 */
    onWarn?: (message: string, extra?: unknown) => void;
    /** 每次**失败**尝试后回调（进度 / 诊断日志 / 单测断言序列） */
    onAttempt?: (attempt: IResolveAttempt) => void;
    /**
     * 取址进度（**实时**，用于「源」弹窗逐行显示状态）。
     *
     * `recordAttempt` 只在失败时触发，拿不到「正在试哪个源」，
     * 所以另外开一条：开始前发 `start`，成功发 `ok`，失败复用 `fail`。
     */
    onProgress?: (event: IResolveProgressEvent) => void;
    /**
     * P2：一次**真实源请求**（`resolveSourceOnce` 的出口）的统计样本。
     *
     * - 只在**真正发起请求**后调用（熔断跳过 / 平台无源 / 未匹配都不会触发）；
     * - 音质探测（`request.probeMode`）由编排层**过滤掉，不记录**；
     * - 后台预加载（`purpose === "preload"`）**计入**（拍板④）；
     * - 回调抛错必须被忽略（统计故障不得影响播放）。
     */
    onSourceStat?: (sample: { sourceId: string; platform: string; ok: boolean; ms: number }) => void;
}

/** 合法的 verdict → 错误码映射（让人一眼对上 §3.15.4 的文案表） */
function codeOf(verdict: ResolveVerdict, fallback: string): string {
    switch (verdict) {
        case "blockedExt":
            return WJ_ERROR_BLOCKED_EXT;
        case "probeTimeout":
            return WJ_ERROR_PROBE_TIMEOUT;
        case "noCrossMatch":
            return WJ_ERROR_NO_CROSS_MATCH;
        default:
            return fallback;
    }
}

/**
 * 从后端业务码里取熔断分桶键。
 *
 * team-lead 要求 `4601`（曲库/权限）与 `4602`（后端临时故障）**分开计数**，
 * 否则会把两种病当一种治。
 *
 * @param message 错误摘要
 * @returns 分桶键
 */
function pickBreakerBucket(message: string): string {
    const match = /(?:code["\s:]*|状态码\s*)(\d{3,5})/.exec(message) ?? /(4601|4602|403|404|410)/.exec(message);
    return match ? String(match[1]) : "*";
}

/**
 * 把「失败 attempts」归一到**结果级**归因（R2 内存日志用）。
 *
 * @param attempts 本次取址的全部失败尝试
 * @param budgetExhausted 是否因总预算耗尽而结束
 * @returns 结果级归因
 */
function pickOutcomeVerdict(
    attempts: IResolveAttempt[],
    budgetExhausted: boolean,
): ResolveAttributionVerdict {
    if (budgetExhausted) {
        return "budget";
    }
    const meaningful = attempts.filter((attempt) => attempt.sourceId !== "-");
    if (meaningful.length === 0) {
        if (attempts.some((attempt) => attempt.verdict === "noCrossMatch")) {
            return "noMatch";
        }
        if (attempts.some((attempt) => attempt.verdict === "breakerOpen")) {
            return "breaker";
        }
        return "noSource";
    }
    if (meaningful.every((attempt) => attempt.verdict === "breakerOpen")) {
        return "breaker";
    }
    if (meaningful.every((attempt) => attempt.verdict === "noCrossMatch")) {
        return "noMatch";
    }
    return "probeFailed";
}

/**
 * 执行一次完整取址。
 *
 * - **成功** → `{ ok: true, url, nativeQuality, sourceId, actualPlatform, ... }`（**不带 attempts**）
 * - **失败** → `{ ok: false, attempts }`，`attempts` **必非空**
 * - **参数非法** → **抛** `LxStructuredError(WJ-1014)`（这是调用方 bug，不是"没取到"）
 * - **被抢占** → **抛** `LxPreemptedError`（预加载让位，不是失败）
 *
 * @param request 请求
 * @param deps 依赖
 * @returns 取址结果
 */
/**
 * 探测时顺带收集的头部字节数。
 *
 * 64KB 能把 FLAC 的 STREAMINFO、MP3 的首帧、OGG 的 identification header
 * 全部覆盖（都在前 1KB 内），对 `moov` 在前面的 MP4 也够用。
 * 超出真实文件大小时 CDN 会返回整段，不影响正确性。
 */
const HEADER_PROBE_BYTES = 64 * 1024;

/**
 * T4：解析本次请求的探测目标（不满足注入条件时返回 null）。
 *
 * 注入条件（计划 §3.4-F）：
 * - 非 `probeMode`：音质探测本身只问固定源，不该再插探测；
 * - 非 `exactNative`：用户手点某一档时必须只试该档；
 * - 非 `preferredSourceId`：已经指定源（音质探测 / 绑定源）时不换源；
 * - `crossPlatformResolve !== false`：用户关闭跨平台兜底后不注入探测。
 *
 * @param request 取址请求
 * @returns 探测目标；无需 / 不合法时 null
 */
function resolveProbeTarget(request: IResolveRequest): { sourceId: string; platform: string } | null {
    if (request.probeMode === true) {
        return null;
    }
    if (request.exactNative) {
        return null;
    }
    if (request.preferredSourceId) {
        return null;
    }
    if (request.crossPlatformResolve === false) {
        return null;
    }
    const sourceId = String(request.probeSourceId ?? "").trim();
    const platform = String(request.probeSourcePlatform ?? "").trim();
    if (!sourceId || !platform) {
        return null;
    }
    return { sourceId, platform };
}

export async function resolveMusicUrl(
    request: IResolveRequest,
    deps: IResolveOrchestratorDeps,
): Promise<LxResolveResult> {
    const breaker = deps.breaker ?? getSourceBreaker();
    const resolveCache = deps.resolveCache ?? getResolveCache();
    const matchNegativeCache = deps.matchNegativeCache ?? getMatchNegativeCache();
    const probe = deps.probe ?? (await import("../../media-probe/main/index")).probeMediaUrl;
    const whenMissing: QualityWhenMissing =
        request.whenQualityMissing === "higher" || request.whenQualityMissing === "skip"
            ? request.whenQualityMissing
            : "lower";

    const attempts: IResolveAttempt[] = [];
    /** 歌曲键：渲染侧靠它把进度过滤到「当前这首歌」 */
    const progressKey = `${request.item.platform ?? ""}:${request.item.id ?? ""}`;
    /** 实时进度：start / ok / fail（finish 由 LxRuntime 在拿到最终结果后发） */
    const emitProgress = (
        event: Omit<IResolveProgressEvent, "songKey" | "title" | "artist">,
    ): void => {
        deps.onProgress?.({
            songKey: progressKey,
            title: request.item.title,
            artist: request.item.artist,
            // 探测事件必须带标记：渲染侧据此把「探测失败」和「播放失败」分开
            probe: request.probeMode === true,
            // 用途 / 总预算：诊断日志用来区分「预加载」与「用户播放」、标注预算
            purpose: request.purpose,
            budgetMs: totalBudgetMs,
            ...event,
        });
    };
    /**
     * 本次取址里**已经为哪个源记过熔断失败**。
     *
     * 一个源通常有多个档位（master / flac / 320k / 128k…），它们是**同一个源**：
     * 源不可用时每个档位都会失败。以前每档都 `recordFailure`，于是「一首歌」
     * 就能把一个源从 0 打到熔断（阈值 3），接下来 60 秒所有歌都跳过它 ——
     * 用户看到的就是「几首歌之后，所有源都秒失败」。
     *
     * 现在**同一首歌内同一个源最多计 1 次**：连续 3 首取不到才会熔断，语义正确。
     */
    const breakerCountedSources = new Set<string>();

    const recordAttempt = (attempt: IResolveAttempt): void => {
        attempts.push(attempt);
        deps.onAttempt?.(attempt);
        emitProgress({
            phase: "fail",
            sourceId: attempt.sourceId,
            scriptName: attempt.scriptName,
            platform: attempt.platform,
            quality: attempt.quality,
            message: attempt.message,
        });
        // 只有"计入熔断"的 verdict 才计数（口径唯一真源在 script-types.COUNTED_VERDICTS）
        // 两类请求例外：
        // - 探测模式（probeMode）：会故意去试拿不到的档位，计入熔断等于自己把好源打死；
        // - 后台预加载（purpose="preload"）：预加载失败 ≠ 播放会失败，真正播放会重新取址；
        //   预加载连续失败把源打进熔断，用户点歌时反而一首也放不出（R1-2）。
        if (
            attempt.sourceId !== "-" &&
            isCountedVerdict(attempt.verdict) &&
            !request.probeMode &&
            request.purpose !== "preload"
        ) {
            // 同一个源在**同一首歌**里只计 1 次：多档位失败是「这个源挂了」，不是「挂了多次」
            if (!breakerCountedSources.has(attempt.sourceId)) {
                breakerCountedSources.add(attempt.sourceId);
                breaker.recordFailure(attempt.sourceId, pickBreakerBucket(`${attempt.code ?? ""} ${attempt.message ?? ""}`));
            }
        }
    };

    /**
     * 记录一次「预算耗尽」。
     *
     * `sourceId: "-"` 是**哨兵**：它不是某个源坏了，不参与熔断计数
     * （`recordAttempt` 里对 `"-"` 直接跳过计数）。
     *
     * @param platform 当前阶段平台
     * @param message 文案（区分总预算 / 同平台预算）
     */
    const recordBudgetAttempt = (platform: string, message: string): void => {
        recordAttempt({
            scriptName: "-",
            sourceId: "-",
            sourceKey: platform,
            platform,
            quality: request.quality,
            verdict: "timeout",
            code: WJ_ERROR_BUDGET_EXHAUSTED,
            message,
            elapsedMs: Date.now() - budgetStartedAt,
        });
    };

    const assertNotPreempted = (): void => {
        if (request.signal?.aborted) {
            throw new LxPreemptedError();
        }
    };

    const sourcePlatform = String(request.item?.platform ?? "").trim();
    const sourceId = String(request.item?.id ?? "").trim();
    /**
     * host 串行队列的优先级（R1-3）。
     *
     * 预加载 / 档位探测都是「后台任务」，以 low 入队：用户主动播放（high）
     * 到来时队列会 abort 在途 low，让播放不用等预加载那 15s 超时。
     */
    const requestPriority: "high" | "low" =
        request.priority ??
        (request.purpose === "preload" || request.probeMode ? "low" : "high");
    /**
     * 预算（R2）。
     *
     * 总预算 = 调用方传的场景预算（普通 12s / 刷歌 6s），不传走默认；
     * 自身平台阶段单独再限 5s（多源共享），超时/失败立即进通用池。
     * 所有 await 的超时都按「剩余预算」收敛，所以到点后最多再过一个计时器 tick。
     */
    const configuredBudgetMs = Number(request.budgetMs);
    const totalBudgetMs =
        Number.isFinite(configuredBudgetMs) && configuredBudgetMs > 0
            ? configuredBudgetMs
            : DEFAULT_TOTAL_BUDGET_MS;
    const configuredSamePlatformBudgetMs = Number(request.samePlatformBudgetMs);
    const samePlatformBudgetMs =
        Number.isFinite(configuredSamePlatformBudgetMs) && configuredSamePlatformBudgetMs > 0
            ? configuredSamePlatformBudgetMs
            : SAME_PLATFORM_BUDGET_MS;
    const configuredMatchTimeoutMs = Number(request.matchTimeoutMs);
    const matchTimeoutMs =
        Number.isFinite(configuredMatchTimeoutMs) && configuredMatchTimeoutMs > 0
            ? configuredMatchTimeoutMs
            : MATCH_TIMEOUT_MS;
    const budgetStartedAt = Date.now();
    const totalDeadline = budgetStartedAt + totalBudgetMs;
    /** T4：探测尝试预算封顶 = min(调用方值 / 默认 3s, 同平台预算) */
    const configuredProbeBudgetMs = Number(request.probeAttemptBudgetMs);
    const probeAttemptBudgetMs = Math.min(
        samePlatformBudgetMs,
        Number.isFinite(configuredProbeBudgetMs) && configuredProbeBudgetMs > 0
            ? configuredProbeBudgetMs
            : DEFAULT_PROBE_ATTEMPT_BUDGET_MS,
    );
    /** 是否因总预算耗尽而结束（用于结果归因） */
    let budgetExhausted = false;

    // 出入参非法：调用方 bug，**抛错**（不返回 attempts，避免"空数组失败"这种自相矛盾的结果）
    if (!sourcePlatform || !sourceId) {
        throw new Error(
            `[${WJ_ERROR_INPUT_MISSING}] musicItem 缺少 platform 或 id（platform="${sourcePlatform}", id="${sourceId}"）：这是调用方/mapper 的 bug，不重试不换源`,
        );
    }

    // ---- ① 解析缓存（命中后仍跑后缀拦截） ----
    const cacheKey = buildResolveCacheKey(
        sourcePlatform,
        sourceId,
        request.quality,
        request.exactNative,
    );
    if (!request.skipCache) {
        const cached = resolveCache.get(cacheKey);
        if (cached) {
            const guard = isBlockedExt(cached.url);
            if (!guard.blocked) {
                recordResolveAttribution({
                    platform: cached.actualPlatform ?? sourcePlatform,
                    sourceId: cached.sourceId ?? "-",
                    quality: cached.nativeQuality ?? request.quality,
                    elapsedMs: Date.now() - budgetStartedAt,
                    budgetMs: totalBudgetMs,
                    verdict: "ok",
                    songKey: progressKey,
                    probe: request.probeMode === true,
                });
                return { ...cached, ok: true, fromCache: true };
            }
            // 缓存里是坏后缀（防御性）→ 失效后重跑
            resolveCache.invalidate(cacheKey);
        }
    }

    /** 单源解析结果（内部判别联合，**不看 `url` 是否为空**） */
    type SourceResolveOutcome =
        | { ok: true; resolved: IResolveSuccess }
        | { ok: false };

    /**
     * 对单个源做一次「取址 → 后缀拦截 → 流探测」。
     *
     * - 失败：在这里统一 `recordAttempt`（含熔断计数），返回 `{ ok: false }`；
     * - 成功：只返回 `resolved`，**不写缓存、不清熔断**（由 `finalizeResolve` 统一做，
     *   保证并发与串行两条路径的缓存/熔断口径完全一致）。
     * - 只有两类错误向上抛：`LxPreemptedError`（被抢占，不是失败）、
     *   `WJ-1014`（musicInfo 字段缺失，mapper bug，重试换源无意义）。
     *
     * 并发与串行共用这一份实现 —— 九态归因、后缀先拦、探测判据只有一处，
     * 不会出现「并发阶段一种判法、串行阶段另一种判法」。
     */
    async function resolveSourceOnce(
        source: IOrchestratorSource,
        platform: string,
        workingItem: IResolveRequest["item"],
        workingId: string,
        nativeQuality: string,
        timeoutMs: number,
    ): Promise<SourceResolveOutcome> {
        const startedAt = Date.now();
        // 并发与串行都会走这里，所以「正在连接哪个源」只在这一处发，不会漏
        emitProgress({
            phase: "start",
            sourceId: source.sourceId,
            scriptName: source.scriptName,
            platform,
            quality: nativeQuality,
        });
        let url = "";
        try {
            const musicInfo = deps.toMusicInfo(workingItem, platform, workingId);
            // 单源超时：脚本自己的请求可能卡到 15s（还带退避重试），这里不再等它
            url = await withSourceTimeout(
                deps.callMusicUrl(source, {
                    platform,
                    musicInfo,
                    quality: nativeQuality,
                    signal: request.signal,
                    priority: requestPriority,
                }),
                timeoutMs,
            );
        } catch (error) {
            if (error instanceof LxPreemptedError || request.signal?.aborted) {
                throw new LxPreemptedError();
            }
            const message = error instanceof Error ? error.message : String(error);
            // mapper 字段缺失：立刻停手，换源永远不会成功（WJ-1014）
            if (/缺少\s*songI[dm]|参数不完整|WJ-1014/.test(message)) {
                throw new Error(`[${WJ_ERROR_INPUT_MISSING}] ${message}（musicInfo 字段缺失，属 mapper bug）`);
            }
            const isTimeout = error instanceof SourceTimeoutError || /timeout|超时/i.test(message);
            recordAttempt({
                scriptName: source.scriptName,
                sourceId: source.sourceId,
                sourceKey: source.sourceKey,
                platform,
                quality: nativeQuality,
                // 音源超预算未返回 / 脚本报错，统一归 error/timeout 两档（不细分）
                verdict: isTimeout ? "timeout" : "error",
                code:
                    error instanceof SourceTimeoutError
                        ? WJ_ERROR_SOURCE_TIMEOUT
                        : (/WJ-10\d\d/.exec(message)?.[0] ?? "WJ-1007"),
                message,
                elapsedMs: Date.now() - startedAt,
            });
            return { ok: false };
        }

        if (!url) {
            recordAttempt({
                scriptName: source.scriptName,
                sourceId: source.sourceId,
                sourceKey: source.sourceKey,
                platform,
                quality: nativeQuality,
                verdict: "noUrl",
                code: "WJ-1004",
                message: "音源调用成功但没有给出播放地址",
                elapsedMs: Date.now() - startedAt,
            });
            return { ok: false };
        }

        // ---- ② 后缀拦截（必须先于探测，验收 15）----
        const guard = isBlockedExt(url);
        if (guard.blocked) {
            recordAttempt({
                scriptName: source.scriptName,
                sourceId: source.sourceId,
                sourceKey: source.sourceKey,
                platform,
                quality: nativeQuality,
                verdict: "blockedExt",
                code: WJ_ERROR_BLOCKED_EXT,
                message: `只提供加密容器 ${guard.ext}（本产品不做解密，D-23）`,
                elapsedMs: Date.now() - startedAt,
            });
            // blockedExt 计入熔断（该源只会给加密文件 = 这源在这个平台不好使）
            return { ok: false };
        }

        // ---- ③ 流探测 ----
        // 顺带收 64KB 头部用来解析真实编码参数：平台标称的「母带/无损」只是商品名，
        // 只有容器头里写的采样率/位深才是真的。与探测共用同一次请求，不多一次往返。
        const probeResult = await probe(url, {
            timeoutMs: request.probeTimeoutMs ?? 3000,
            signal: request.signal,
            // 重试路径必须真发一次请求（否则 5min 内的旧结果直接复用）
            skipCache: request.skipCache,
            collectBytes: HEADER_PROBE_BYTES,
        });
        /**
         * 探测期间被取消（R1-3）：不再把这个结果当成成功。
         *
         * 真实探测会响应 signal 直接抛错；但注入的探测 / 网络层可能「刚好在 abort 前返回」，
         * 这里再复核一次，保证「被抢占的请求不把结果写回」不依赖底层实现。
         */
        if (request.signal?.aborted) {
            throw new LxPreemptedError();
        }
        if (!probeResult.ok) {
            const isTimeout = probeResult.verdict === "timeout";
            recordAttempt({
                scriptName: source.scriptName,
                sourceId: source.sourceId,
                sourceKey: source.sourceKey,
                platform,
                quality: nativeQuality,
                verdict: isTimeout ? "probeTimeout" : "probeFailed",
                code: codeOf(isTimeout ? "probeTimeout" : "probeFailed", "WJ-1007"),
                message: `地址探测失败：${probeResult.verdict}${probeResult.detail ? `（${probeResult.detail}）` : ""}`,
                elapsedMs: Date.now() - startedAt,
            });
            return { ok: false };
        }

        /**
         * ---- ③.5 时长校验：挡住「换了一首歌」----
         *
         * 第三方聚合接口按歌名匹配，请求「母带」时可能返回**另一个版本**
         * （实测：陈奕迅《慢慢喜欢你》被换成莫文蔚那版，用户以为软件乱放歌）。
         *
         * 容器头里的时长是文件自己写的，跟歌曲元信息的时长对不上就基本可以判定
         * 不是同一首。容差放 30s：播放列表里的时长经常是取整/估算的，卡太紧会误杀。
         */
        const format = probeResult.format;
        const expectedDuration = Number(request.item.duration ?? 0);
        /**
         * MP3 的帧头里没有总时长，只能拿「体积 ÷ 码率」估算。
         *
         * 这个估算对 VBR 会偏短，所以**只用来识别「试听片段」**：
         * 估算不到 75 秒、而歌曲本身超过 150 秒，才判定为试听。
         * 正常的 VBR 歌即使估偏也有 2 分钟以上，不会被误杀。
         */
        const estimatedDuration =
            !format?.duration && format?.bitrate && probeResult.totalLength
                ? (probeResult.totalLength * 8) / (format.bitrate * 1000)
                : 0;
        const previewSuspected =
            estimatedDuration > 0 &&
            estimatedDuration < 75 &&
            expectedDuration > 150;
        const fileDuration = format?.duration ?? 0;

        if (previewSuspected) {
            recordAttempt({
                scriptName: source.scriptName,
                sourceId: source.sourceId,
                sourceKey: source.sourceKey,
                platform,
                quality: nativeQuality,
                verdict: "probeFailed",
                code: codeOf("probeFailed", "WJ-1007"),
                message: `文件只有约 ${Math.round(
                    estimatedDuration,
                )}s（歌曲 ${Math.round(expectedDuration)}s），疑似试听片段`,
                elapsedMs: Date.now() - startedAt,
            });
            return { ok: false };
        }

        if (fileDuration > 0 && expectedDuration > 0) {
            const delta = Math.abs(fileDuration - expectedDuration);
            if (delta > 30) {
                recordAttempt({
                    scriptName: source.scriptName,
                    sourceId: source.sourceId,
                    sourceKey: source.sourceKey,
                    platform,
                    quality: nativeQuality,
                    verdict: "probeFailed",
                    code: codeOf("probeFailed", "WJ-1007"),
                    message: `文件时长 ${Math.round(fileDuration)}s 与歌曲 ${Math.round(
                        expectedDuration,
                    )}s 相差 ${Math.round(delta)}s，疑似匹配到了别的版本`,
                    elapsedMs: Date.now() - startedAt,
                });
                return { ok: false };
            }
        }

        // ---- ④ 成功：只构造结果，不写缓存 / 不清熔断（交给 finalizeResolve）----
        /**
         * `nativeQuality` 必须来自**实测**（R8 后续修复）。
         *
         * 请求的 `nativeQuality`（循环档位）只能证明「哪一档的请求成功了」，
         * 不能证明服务端真给了这一档：默认请求 super→master 时，脚本给个 3MB mp3
         * 也会成功，于是所有歌都标 master。这里用容器头实测反推；推不出就**不填**，
         * 绝不回落请求档位（宁可显示“未知”，也不冒充母带/无损）。
         */
        const measuredNativeQuality = inferNativeQualityFromMeasured(
            format,
            probeResult.totalLength,
        );
        const resolved: IResolveSuccess = {
            ok: true,
            url,
            nativeQuality: measuredNativeQuality,
            sourceId: source.sourceId,
            sourceKey: source.sourceKey,
            scriptId: source.scriptId,
            scriptName: source.scriptName,
            // 实际出地址的平台（跨平台兜底时 ≠ item.platform）
            actualPlatform: platform,
            // 实际出地址的曲子在**该平台**上的 id（同平台时就是 item.id）
            actualId: workingId,
            verifiedAt: probeResult.verifiedAt,
            // 实测参数（读不出时为 undefined，UI 显示「未验证」而不是瞎猜）
            measured: probeResult.format,
            measuredBytes: probeResult.totalLength,
            fromCache: false,
        };
        return { ok: true, resolved };
    }

    /**
     * 成功后的统一收尾：清该源熔断 + 写解析缓存。
     *
     * @param resolved 成功结果
     * @returns 原样返回（便于 `return finalizeResolve(...)`）
     */
    function finalizeResolve(resolved: IResolveSuccess): IResolveSuccess {
        emitProgress({
            phase: "ok",
            sourceId: resolved.sourceId,
            scriptName: resolved.scriptName,
            platform: resolved.actualPlatform,
            quality: resolved.nativeQuality ?? request.quality,
        });
        breaker.recordSuccess(resolved.sourceId);
        /**
         * 写缓存的三条排除（R1-5 / R1-3）：
         * - `skipCache`：单条重试要求真发请求；
         * - `probeMode`：档位探测会跑 5 个地址，写进 200 条 LRU 会把正常播放缓存挤掉；
         * - `signal.aborted`：被抢占 / 切歌后迟到的结果不该写回（下次会拿到别人的旧地址）。
         * 预加载（`purpose="preload"`）**仍写** —— 预加载的目的就是给播放命中缓存。
         */
        if (!request.skipCache && !request.probeMode && !request.signal?.aborted) {
            resolveCache.set(cacheKey, resolved);
        }
        recordResolveAttribution({
            platform: resolved.actualPlatform,
            sourceId: resolved.sourceId,
            quality: resolved.nativeQuality ?? "unknown",
            elapsedMs: Date.now() - budgetStartedAt,
            budgetMs: totalBudgetMs,
            verdict: "ok",
            songKey: progressKey,
            probe: request.probeMode === true,
        });
        return resolved;
    }


    const route = deps.getPlatformRoute?.() ?? null;
    const platforms = getPlatformPriority(request.item, {
        crossPlatformResolve: request.crossPlatformResolve,
        enabledPlatforms: route?.enabled,
        platformOrder: route?.order,
        onWarn: deps.onWarn,
    });
    /**
     * T4：轮换探测注入（计划 §3.4-F）。
     *
     * 只调整**本次请求的局部顺序**（`platforms` 是本函数内新数组）：
     * - 探测平台在候选里 → 移到首位（若已有全局排序，这里也不改全局顺序）；
     * - 探测平台不在候选里（路由关闭 / 非池 / 关闭跨平台）→ 放弃探测，零请求。
     *
     * 探测源在其平台内排到首位在下面的平台循环里做（需要先拿到 `getSources`）。
     */
    let probeTarget = resolveProbeTarget(request);
    if (probeTarget) {
        const probePlatformIndex = platforms.indexOf(probeTarget.platform);
        if (probePlatformIndex < 0) {
            probeTarget = null;
        } else if (probePlatformIndex > 0) {
            platforms.splice(probePlatformIndex, 1);
            platforms.unshift(probeTarget.platform);
        }
    }
    /** 自身平台阶段截止时间（多源共享 5s；总预算更小时以总预算为准） */
    const ownPlatformStageEndsAt = budgetStartedAt + samePlatformBudgetMs;

    for (const platform of platforms) {
        assertNotPreempted();

        // ---- ⓪ 总预算守卫（R2）：到点立即结束，不再试下一个平台 ----
        if (Date.now() >= totalDeadline) {
            budgetExhausted = true;
            recordBudgetAttempt(
                platform,
                `整首取址总预算 ${totalBudgetMs}ms 已耗尽，停止继续尝试（剩余平台不再请求）`,
            );
            break;
        }

        const isOwnPlatform = !needsCrossMatch(sourcePlatform, platform);

        // ---- ① 先查源（再决定要不要跨平台搜索）----
        // R2 修正 R4：以前先 `matchMusicItem` 再 `getSources`，目标平台一个源都没有也会白发一次
        // 跨平台搜索（付费 / 慢 / 可能限流）。现在先看「启用 + 支持 musicUrl」，无源直接跳过。
        const sources = deps.getSources(platform).filter((source) => source.enabled && source.supportsMusicUrl);
        /**
         * T4：探测源在本平台内排到第一位（仅本次请求的局部顺序）。
         *
         * 只调 `sources`（`filter` 产生的新数组），不动 `deps.getSources` 的全局排序；
         * 源不在本平台 / 已被禁用 → 顺序不变，自然不会产生额外请求。
         */
        if (probeTarget && probeTarget.platform === platform) {
            const probeSourceIndex = sources.findIndex((source) => source.sourceId === probeTarget.sourceId);
            if (probeSourceIndex > 0) {
                const [probeSource] = sources.splice(probeSourceIndex, 1);
                sources.unshift(probeSource);
            }
        }
        if (sources.length === 0) {
            // 没有源可试 ≠ 源坏了 → `noSource`，不计熔断
            recordAttempt({
                scriptName: "-",
                sourceId: "-",
                sourceKey: platform,
                platform,
                quality: request.quality,
                verdict: "noSource",
                code: "WJ-1005",
                message: `平台 ${platform} 下没有启用中且支持 musicUrl 的音源`,
            });
            continue;
        }

        // ---- 熔断检查**上移到源级**（T07 验收 21）----
        // 每 (平台, 源) 只判一次、只记 1 条；R2 把它提前到跨平台搜索之前：
        // 目标平台源全部熔断时也不该再付一次搜索。
        const alive: IOrchestratorSource[] = [];
        for (const source of sources) {
            if (breaker.isAvailable(source.sourceId)) {
                alive.push(source);
                continue;
            }
            recordAttempt({
                scriptName: source.scriptName,
                sourceId: source.sourceId,
                sourceKey: source.sourceKey,
                platform,
                // 这里还没进档位循环，没有"本次试的档位"，用请求档位占位（T10 明细表显示为"未尝试"）
                quality: request.quality,
                verdict: "breakerOpen",
                code: "WJ-1007",
                message: `源熔断中（剩 ${breaker.remainingMs(source.sourceId)}ms），本次未请求`,
            });
        }
        if (alive.length === 0) {
            // 有源但**全部熔断**：上面已逐源记了 breakerOpen（用户该等 60s 或换源）。
            // 与 `noSource`（一个源都没启用 → 用户该去启用音源）语义不同，**不许退化**。
            continue;
        }

        // ---- ② 跨平台匹配（仅目标平台 ≠ 自身平台）----
        let workingItem = request.item;
        let workingId = sourceId;
        if (!isOwnPlatform) {
            if (!deps.matchMusicItem) {
                recordAttempt({
                    scriptName: "-",
                    sourceId: "-",
                    sourceKey: platform,
                    platform,
                    quality: request.quality,
                    verdict: "noCrossMatch",
                    code: WJ_ERROR_NO_CROSS_MATCH,
                    message: "跨平台搜索未接入，跳过该平台兜底",
                });
                continue;
            }
            const negativeKey = buildMatchNegativeKey(sourcePlatform, sourceId, platform);
            /**
             * 预加载 vs 用户主动播放（F1）：
             * - **预加载**命中负缓存 → 继续跳过（后台预热不值得再付费搜一次）；
             * - **用户主动播放**命中负缓存 → **强制重试一次**：绕过并清掉旧结论。
             *   预加载曾把「时长差 1s 的候选」写成不匹配，用户点播时 6 个平台
             *   0ms 全跳过，连按上一首都被弹回 —— 这是必须修的用户可见故障。
             */
            const isPreloadRequest = request.purpose === "preload";
            if (matchNegativeCache.has(negativeKey)) {
                if (isPreloadRequest) {
                    recordAttempt({
                        scriptName: "-",
                        sourceId: "-",
                        sourceKey: platform,
                        platform,
                        quality: request.quality,
                        verdict: "noCrossMatch",
                        code: WJ_ERROR_NO_CROSS_MATCH,
                        message: `负缓存命中（1 分钟内已确认「${platform}」搜不到），预加载本次不再搜索`,
                    });
                    continue;
                }
                matchNegativeCache.forget(negativeKey);
            }
            // 预算分配（F1）：匹配最多占 min(6s, 剩余-2s)，给本平台至少留 2s 取址预算；
            // 若剩余已不足以留 2s（前面平台吃掉了），仍给一次最小尝试，避免后面的平台从未被尝试。
            // T4-fix：探测平台再收一层封顶 min(matchTimeoutMs, probeAttemptBudgetMs)（默认 3s），
            // 不让「为了采样」在跨平台匹配上把总预算耗掉；非探测平台维持原预算。
            const isProbePlatform = probeTarget !== null && probeTarget.platform === platform;
            const matchBudgetCapMs = isProbePlatform
                ? Math.min(matchTimeoutMs, probeAttemptBudgetMs)
                : matchTimeoutMs;
            const remainingTotalForMatch = totalDeadline - Date.now();
            const reservedMatchBudget = Math.min(matchBudgetCapMs, remainingTotalForMatch - 2_000);
            const remainingForMatch =
                reservedMatchBudget > 0
                    ? reservedMatchBudget
                    : Math.min(remainingTotalForMatch, MIN_MATCH_BUDGET_MS);
            if (remainingForMatch <= 0) {
                budgetExhausted = true;
                recordBudgetAttempt(platform, `整首取址总预算 ${totalBudgetMs}ms 已耗尽，未开始跨平台匹配`);
                break;
            }
            /** 匹配超时 / 抛错都按**未命中**处理（R2） */
            let match: {
                matched: { platform: string; id: string } | null;
                code?: string;
                message: string;
            } | null = null;
            try {
                match = await withMatchTimeout(
                    deps.matchMusicItem(request.item, platform),
                    remainingForMatch,
                );
            } catch {
                match = null;
            }
            if (!match) {
                /**
                 * **超时 / 抛错**：不能当作「搜过且没有」写负缓存（R3-fix）。
                 *
                 * 超时是**一次搜索抖动**（平台慢 / 网络差），把这首歌按「搜不到」记 1 分钟
                 * 会让用户重试也拿不到结果 —— 与 `cross-match` 的「null 不缓存」原则一致。
                 * 只有「搜索正常返回、但明确不匹配」才写负缓存（见下一个分支）。
                 */
                recordAttempt({
                    scriptName: "-",
                    sourceId: "-",
                    sourceKey: platform,
                    platform,
                    quality: request.quality,
                    verdict: "noCrossMatch",
                    code: WJ_ERROR_NO_CROSS_MATCH,
                    message: `跨平台匹配超过 ${remainingForMatch}ms，按未命中处理（不写负缓存）`,
                });
                continue;
            }
            if (!match.matched) {
                /**
                 * 只有「搜索正常返回、但明确不匹配」才写负缓存：
                 * - **预加载**失败不写（预加载不得污染用户播放，F1）；
                 * - **限流**不写（本次没搜成，不是确认没有，F1）；
                 * - **超时/抛错**走上面的 `!match` 分支，同样不写。
                 */
                const rateLimited = match.code === WJ_ERROR_SEARCH_RATE_LIMITED;
                if (!isPreloadRequest && !rateLimited) {
                    matchNegativeCache.remember(negativeKey);
                }
                recordAttempt({
                    scriptName: "-",
                    sourceId: "-",
                    sourceKey: platform,
                    platform,
                    quality: request.quality,
                    verdict: "noCrossMatch",
                    code: match.code ?? WJ_ERROR_NO_CROSS_MATCH,
                    message: rateLimited ? `${match.message}（限流，不写负缓存）` : match.message,
                });
                continue;
            }
            workingId = match.matched.id;
            workingItem = { ...request.item, platform, id: workingId };
        }

        /**
         * ★★ 顺序：**源在外、档位在内**（源优先，对齐无界 / 流媒体的通行做法）★★
         *
         * 为什么改成这样（此前是「档位在外、源在内」）：
         * - 旧顺序为了拿母带会把所有源问一遍，再降档重来，一首歌 5~10 次请求，
         *   极易触发限流；且结果受熔断/超时影响，**同一首歌每次结果都可能不同**。
         * - 新顺序把一首歌**绑定到一个源**：先问第一个源能给的最高档位，
         *   拿不到就在**同一个源内**降档；这个源所有档位都不行，才换下一个源。
         *   行为可预测，也让「切档」变成单源内的一次请求。
         *
         * `exactNative` 存在时（用户手点某一档）只试这一档；若该源不支持，
         * 只有开了 `crossSourceQuality` 才继续问下一个源，否则直接失败（UI 置灰）。
         */
        /**
         * 指定档位 + 未开跨源补档：**只问第一个可用源**。
         *
         * 这样才能保证「一首歌绑定一个源」：源1 没有母带就是没有（UI 置灰），
         * 而不是偷偷去源2 拿一版过来 —— 后者正是「切回母带变成另一首歌」的来源。
         */
        const pinned = request.preferredSourceId
            ? alive.filter((item) => item.sourceId === request.preferredSourceId)
            : [];
        const baseSources = pinned.length > 0 ? pinned : alive;
        const candidateSources =
            request.exactNative && !request.crossSourceQuality
                ? baseSources.slice(0, 1)
                : baseSources;

        /** 自身平台阶段截止（5s）；通用池直接用整首总预算 */
        const stageDeadline = isOwnPlatform ? Math.min(ownPlatformStageEndsAt, totalDeadline) : totalDeadline;
        const configuredSourceBudgetMs = request.sourceTimeoutMs ?? SOURCE_RESOLVE_TIMEOUT_MS;
        /** `sourceTimeoutMs <= 0` 表示「单源不限」，但仍受同平台/整首预算约束 */
        const perSourceBudgetMs =
            Number.isFinite(configuredSourceBudgetMs) && configuredSourceBudgetMs > 0
                ? configuredSourceBudgetMs
                : Number.POSITIVE_INFINITY;
        /** 同平台阶段预算耗尽：记一次后立即进通用池 */
        let stageExhausted = false;

        for (const source of candidateSources) {
            // R4：首次/自动取址只试最高档 + 下一档（最多 2 次）；手动切档 / 探测保留原阶梯
            const ladder = buildFastSourceLadder(buildSourceLadder(source.qualities, request), request);
            if (ladder.length === 0) {
                continue;
            }
            const remainingStage = stageDeadline - Date.now();
            const remainingTotal = totalDeadline - Date.now();
            /**
             * 少于 5ms 视为已耗尽：`withSourceTimeout` 的计时器精度和事件循环开销本身
             * 就在毫秒级，留着个位数 ms 去发请求只会「刚发就超时」，还会吞掉本应留下的预算归因记录。
             */
            if (remainingTotal <= 0 || remainingStage <= 5) {
                if (remainingTotal <= 0) {
                    budgetExhausted = true;
                    recordBudgetAttempt(
                        platform,
                        `整首取址总预算 ${totalBudgetMs}ms 已耗尽（平台 ${platform} / 源 ${source.sourceId} 未开始）`,
                    );
                } else {
                    recordAttempt({
                        scriptName: "-",
                        sourceId: "-",
                        sourceKey: platform,
                        platform,
                        quality: request.quality,
                        verdict: "timeout",
                        code: WJ_ERROR_BUDGET_EXHAUSTED,
                        message: `自身平台 ${samePlatformBudgetMs}ms 预算已耗尽，进入通用池`,
                        elapsedMs: Date.now() - budgetStartedAt,
                    });
                }
                stageExhausted = true;
                break;
            }
            /**
             * T4：探测尝试再加一层封顶 `min(samePlatformBudgetMs, probeAttemptBudgetMs)`，
             * 避免「为了采样」在跨平台探测上把整首总预算耗掉；非探测源不受影响。
             */
            const isProbeSource =
                probeTarget !== null &&
                platform === probeTarget.platform &&
                source.sourceId === probeTarget.sourceId;
            const remainingForSource = Math.min(
                perSourceBudgetMs,
                remainingStage,
                remainingTotal,
                isProbeSource ? probeAttemptBudgetMs : Number.POSITIVE_INFINITY,
            );
            /**
             * 源级预算（R1 / R2）：同一个源的所有档位共享。
             *
             * R2 再收一层：`min(单源预算, 同平台剩余, 整首剩余)` ——
             * 单源 10s 不能把同平台 5s 或整首 12s 顶穿。
             */
            const sourceDeadline = Date.now() + remainingForSource;
            for (const nativeQuality of ladder) {
                assertNotPreempted();
                const remaining = sourceDeadline - Date.now();
                /**
                 * 与阶段预算同一口径：少于 5ms 视为已用光。
                 *
                 * 计时器精度 + 事件循环开销是毫秒级：上一档在 30ms 预算上超时后，
                 * `remaining` 可能还剩 1~2ms，若仍放行下一档，就会「刚发就被 abort」，
                 * 既白打一次请求，也让 R2 的「同源共享预算」在边界上抖动。
                 */
                if (remaining <= 5) {
                    // 预算在两次档位之间就用完了（例如上一档把时间耗光）：记一条再换源
                    recordAttempt({
                        scriptName: source.scriptName,
                        sourceId: source.sourceId,
                        sourceKey: source.sourceKey,
                        platform,
                        quality: nativeQuality,
                        verdict: "timeout",
                        code: WJ_ERROR_SOURCE_TIMEOUT,
                        message: `音源预算 ${Math.round(remainingForSource)}ms 已用完，跳过剩余档位换下一个源`,
                        elapsedMs: remainingForSource,
                    });
                    break;
                }
                const sourceStatStartedAt = Date.now();
                const outcome = await resolveSourceOnce(
                    source,
                    platform,
                    workingItem,
                    workingId,
                    nativeQuality,
                    remaining,
                );
                // P2：记录一次真实源请求样本（成功 / 失败 / 超时都在这里，出口唯一）。
                // 音质探测不记；预加载计入；回调异常绝不影响播放。
                if (!request.probeMode && deps.onSourceStat) {
                    try {
                        deps.onSourceStat({
                            sourceId: source.sourceId,
                            platform,
                            ok: outcome.ok,
                            ms: Math.max(0, Date.now() - sourceStatStartedAt),
                        });
                    } catch {
                        /* 统计故障不得影响播放 */
                    }
                }
                if (!outcome.ok) {
                    continue;
                }
                return finalizeResolve(outcome.resolved);
            }
        }
        if (budgetExhausted) {
            break;
        }
        // 同平台预算耗尽 / 失败：继续外层循环，进入通用池（下一个平台）
        if (stageExhausted) {
            continue;
        }
    }

    // attempts 必非空：走到这里说明至少经历过一次 recordAttempt（platforms 至少 1 个）
    if (!budgetExhausted && Date.now() >= totalDeadline) {
        budgetExhausted = true;
    }
    if (attempts.length === 0) {
        budgetExhausted = true;
        recordBudgetAttempt(sourcePlatform, `整首取址总预算 ${totalBudgetMs}ms 内未产生任何尝试`);
    }
    /**
     * 结果级归因（R2）：把「最后一条有信息量的 attempt」作为平台 / 源 / 档位。
     * `sourceId === "-"` 的是 noSource / noMatch / 预算哨兵，没有源信息，跳过。
     */
    const lastMeaningfulAttempt =
        [...attempts].reverse().find((attempt) => attempt.sourceId !== "-") ??
        attempts[attempts.length - 1];
    recordResolveAttribution({
        platform: lastMeaningfulAttempt?.platform ?? sourcePlatform,
        sourceId: lastMeaningfulAttempt?.sourceId ?? "-",
        quality: lastMeaningfulAttempt?.quality ?? request.quality,
        elapsedMs: Date.now() - budgetStartedAt,
        budgetMs: totalBudgetMs,
        verdict: pickOutcomeVerdict(attempts, budgetExhausted),
        songKey: progressKey,
        probe: request.probeMode === true,
    });
    const failure: IResolveFailure = {
        ok: false,
        attempts,
        code: budgetExhausted ? WJ_ERROR_BUDGET_EXHAUSTED : WJ_ERROR_ALL_FAILED,
        message: budgetExhausted
            ? `整首取址总预算 ${totalBudgetMs}ms 已耗尽（${attempts.length} 次尝试）`
            : `全部平台×档位×源均失败（${attempts.length} 次尝试）`,
    };
    return failure;
}

/**
 * spike 用的落雪脚本运行时（临时实现，T07 会按 LxRuntime / LxScriptInstance 重构）。
 *
 * 它把「create lx → create sandbox → run script → 等 inited → 调 action」这条链
 * 串起来，并把所有失败统一收敛成**结构化错误**，保证任何脚本问题都不会让进程崩。
 *
 * 对外只有两个必需能力：
 * - `init()`  ：返回 `inited` payload（含 sources）
 * - `call()`  ：发起一次 `request` action（musicUrl / lyric / pic）
 */
import { LxApiFactory, type ILx, type ILxInitedPayload, type ILxSourceInfo } from "./lx-api";
import { LxSandbox, createConsoleLogger, isVmTimeoutError, type LxLogger } from "./sandbox";
import type { ILxRequestOptions } from "./request-bridge";

/** 落雪侧错误码（docs/ARCHITECTURE.md §3.9） */
export const LxErrorCode = {
    /** 脚本加载 / 语法 / 同步执行失败 */
    PARSE: "WJ-1001",
    /** inited 超时 */
    INITED_TIMEOUT: "WJ-1002",
    /** inited status=false 或无 sources */
    INITED_FAILED: "WJ-1003",
    /** musicUrl 返回空 */
    EMPTY_MEDIA_URL: "WJ-1004",
    /** action 未注册 */
    ACTION_UNREGISTERED: "WJ-1005",
    /** 音质档位不可用 */
    QUALITY_UNAVAILABLE: "WJ-1006",
    /** lx.request 失败 */
    REQUEST_FAILED: "WJ-1007",
    /** URL 白名单拦截 */
    WHITELIST: "WJ-1008",
    /** 同步执行超时（vm timeout 打断，spike 新增） */
    SYNC_TIMEOUT: "WJ-1009",
    /** 加密容器后缀拦截（.mgg/.mflac/.qmc*，T07 验收 15；**注意**：与 input 类曾编号冲突，见下） */
    BLOCKED_EXT: "WJ-1010",
    /** 跨平台匹配失败 */
    NO_CROSS_MATCH: "WJ-1011",
    /** 流探测超时 */
    PROBE_TIMEOUT: "WJ-1012",
    /** 全部平台×档位×源均失败 */
    ALL_FAILED: "WJ-1013",
    /**
   * musicInfo 字段缺失（mapper bug，**不要换源**）。
   * 编号说明：team-lead 曾把「错误归因」定为 `WJ-1010`，但 ARCHITECTURE §3.13.1 /
   * TASKS 验收 15 又把 `WJ-1010` 定为「后缀拦截」。以**可验收的 TASKS 为准**，
   * 归因里的 input 类改用 `WJ-1014`。已在交接说明里标注该冲突待架构统一。
   */
    INPUT_MISSING: "WJ-1014",
} as const;

/** 错误阶段 */
export type LxErrorStage = "load" | "init" | "call" | "dispose";

/**
 * 取址失败的**归因类型**。
 *
 * 为什么需要它：脚本抛出来的错全是 `Error("...")`，我们的 `toStructuredError`
 * 会把它们统一压成 `WJ-1007`。但它们的处置方式完全不同 ——
 * `input` 是**我们代码的 bug**（不该换源，该修 mapper），`source` 才是「这个源不行，换源」。
 * 混为一类会导致「歌词/播放反复换源但永远失败」。
 */
export type LxCallFailureKind =
    /** musicInfo 字段缺失 / 参数不完整 —— mapper 问题，不要换源 */
    | "input"
    /** 源侧拿不到地址（后端返回错误、平台无版权）—— 应该换源/降档 */
    | "source"
    /** 音质档位不可用 —— 降档即可 */
    | "quality"
    /** 网络 / 白名单 / 超时 —— 可退避重试 */
    | "network"
    /** 无法归因 */
    | "unknown";

/** 取址失败归因结果 */
export interface ILxCallFailure {
    /** 归因类型 */
    kind: LxCallFailureKind;
    /** 建议展示的错误码 */
    code: string;
    /** 原始信息 */
    message: string;
    /** 给开发者的一句话处置建议 */
    hint: string;
}

/** 归因规则：从脚本原文里挑关键字（不同脚本措辞不同，故用宽松正则） */
const CALL_FAILURE_RULES: Array<{
    pattern: RegExp;
    kind: LxCallFailureKind;
    code: string;
    hint: string;
}> = [
    {
        pattern: /缺少\s*songId|缺少\s*songmid|缺少\s*hash|参数不完整|缺少.{0,4}(id|mid)/i,
        kind: "input",
        code: LxErrorCode.INPUT_MISSING,
        hint: "musicInfo 字段缺失：检查 MusicInfoMapper 是否喂了字段超集（musicId+songmid+id+hash+name+singer+albumName+interval），不要换源",
    },
    {
        pattern: /不支持该品质|品质不可用|不支持的音质|不支持该音质/,
        kind: "quality",
        code: LxErrorCode.QUALITY_UNAVAILABLE,
        hint: "该档位不可用：降到下一档重试",
    },
    {
        pattern:
            /暂时无法获取|无可用链接|后端接口状态|获取播放链接失败|获取音乐信息失败|取链失败|无法解析到有效歌曲|仅对认证用户开放|code["\s:]*403/,
        kind: "source",
        code: LxErrorCode.REQUEST_FAILED,
        hint: "源侧拿不到地址：换源或降档；如果是「仅对认证用户开放」说明脚本自签 token 没生效",
    },
    {
        pattern: /HTTP\s*(4\d\d|5\d\d)|timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|Maximum number of redirects/,
        kind: "network",
        code: LxErrorCode.REQUEST_FAILED,
        hint: "网络层失败：可退避重试；注意 HTTP_PROXY 环境变量会让 axios 走代理（见 N11）",
    },
    {
        pattern: /白名单|WJ-1008/,
        kind: "network",
        code: LxErrorCode.WHITELIST,
        hint: "URL 被白名单拦截（脚本请求了本地/私网地址）",
    },
];

/**
 * 给一次 `call` 失败归因。
 *
 * @param error `LxScriptRuntime.call()` 抛出的错误
 * @returns 归因结果
 */
export function classifyCallFailure(error: unknown): ILxCallFailure {
    const message =
        error instanceof LxStructuredError
            ? error.message
            : error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error);

    const detailText =
        error instanceof LxStructuredError && error.detail ? `${message} ${error.detail}` : message;

    for (const rule of CALL_FAILURE_RULES) {
        if (rule.pattern.test(detailText)) {
            return { kind: rule.kind, code: rule.code, message, hint: rule.hint };
        }
    }
    return {
        kind: "unknown",
        code: error instanceof LxStructuredError ? error.code : LxErrorCode.REQUEST_FAILED,
        message,
        hint: "未匹配到已知失败形态：记录原始 message，人工确认",
    };
}

/** 结构化错误 */
export interface ILxStructuredErrorPayload {
    /** 失败阶段 */
    stage: LxErrorStage;
    /** 错误码，见 LxErrorCode */
    code: string;
    /** 简短描述 */
    message: string;
    /** 补充信息（URL、action、源等） */
    detail?: string;
    /** 原始栈（可能为空） */
    stack?: string;
}

/** 带 stage / code 的错误，可直接 `toJSON()` 落日志 */
export class LxStructuredError extends Error {
    public readonly stage: LxErrorStage;
    public readonly code: string;
    public readonly detail?: string;

    public constructor(stage: LxErrorStage, code: string, message: string, detail?: string) {
        super(message);
        this.name = "LxStructuredError";
        this.stage = stage;
        this.code = code;
        this.detail = detail;
    }

    /** 转成可序列化结构（JSON.stringify 友好） */
    public toJSON(): ILxStructuredErrorPayload {
        return {
            stage: this.stage,
            code: this.code,
            message: this.message,
            detail: this.detail,
            stack: this.stack,
        };
    }
}

/**
 * 把任意错误收敛成 `LxStructuredError`。
 *
 * @param stage 失败阶段
 * @param error 原始错误
 * @param fallbackCode 无错误码时使用的码
 * @returns 结构化错误
 */
export function toStructuredError(
    stage: LxErrorStage,
    error: unknown,
    fallbackCode: string = LxErrorCode.PARSE,
): LxStructuredError {
    if (error instanceof LxStructuredError) {
        return error;
    }
    if (isVmTimeoutError(error)) {
        const timeoutError = new LxStructuredError(
            stage,
            LxErrorCode.SYNC_TIMEOUT,
            "脚本同步执行超时，已被 vm timeout 打断",
            (error as Error)?.message,
        );
        timeoutError.stack = (error as Error)?.stack;
        return timeoutError;
    }
    if (error instanceof Error) {
        const structured = new LxStructuredError(
            stage,
            (error as { code?: string }).code || fallbackCode,
            `${error.name}: ${error.message}`,
            undefined,
        );
        structured.stack = error.stack;
        return structured;
    }
    const fallback = new LxStructuredError(stage, fallbackCode, String(error));
    return fallback;
}

/** `LxScriptRuntime` 构造参数 */
export interface ILxScriptRuntimeOptions {
    /** 脚本 id（建议用文件名 slug） */
    scriptId: string;
    /** 脚本源码 */
    code: string;
    /** 脚本文件名（错误栈用） */
    filename?: string;
    /** 日志器 */
    logger?: LxLogger;
    /** 同步段超时，默认 3000ms */
    syncTimeoutMs?: number;
    /** inited 等待超时，默认 10000ms */
    initedTimeoutMs?: number;
    /** 默认请求超时，默认 15000ms */
    requestTimeoutMs?: number;
    /** 是否开启 URL 白名单，默认 true */
    validateUrl?: boolean;
    /**
     * 代理策略。默认 `false` = 直连（**刻意忽略 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量**）。
     * 原因见 `IRequestBridgeOptions.proxy` —— 本机开代理时 axios 会走代理而 fetch 不走，
     * 导致同一 URL 出现 400 / 重定向循环等只在部分机器复现的问题。
     */
    proxy?: false | { protocol?: string; host: string; port: number };
    /** 覆盖 lx.env */
    env?: Record<string, string>;
}

/** init 结果 */
export interface ILxInitResult {
    /** inited payload 原样 */
    payload: ILxInitedPayload;
    /** 归一化后的音源列表 */
    sources: Record<string, ILxSourceInfo>;
    /** 从 runScript 到收到 inited 的耗时（ms） */
    elapsedMs: number;
    /** 收到的 updateAlert（若有） */
    updateAlert?: { log: string; updateUrl?: string };
}

/** call 参数 */
export interface ILxCallParams {
    /** action，如 musicUrl / lyric / pic */
    action: string;
    /** 源 key，如 wy / tx / kg / kw / mg */
    source: string;
    /** 音质档位，映射到脚本侧 `info.type` */
    quality?: string;
    /** 音乐信息，直接映射到 `info.musicInfo` */
    musicInfo: Record<string, unknown>;
    /** 额外 info 字段（透传） */
    extraInfo?: Record<string, unknown>;
}

/** call 结果 */
export interface ILxCallResult<T = unknown> {
    /** 是否成功（脚本没抛错） */
    ok: boolean;
    /** 返回值（脚本 handler 的 resolve 值） */
    value: T | null;
    /** 耗时（ms） */
    elapsedMs: number;
}

/**
 * 单脚本运行时。
 *
 * ```ts
 * const rt = new LxScriptRuntime({ scriptId, code });
 * const { sources } = await rt.init();
 * const url = await rt.call({ action: "musicUrl", source: "wy", musicInfo: {...}, quality: "320k" });
 * rt.dispose();
 * ```
 */
export class LxScriptRuntime {
    /** 脚本 id */
    public readonly scriptId: string;

    private readonly options: ILxScriptRuntimeOptions;
    private readonly logger: LxLogger;
    private sandbox: LxSandbox | null = null;
    private lxApi: ILx | null = null;
    private initialized = false;
    private updateAlert: { log: string; updateUrl?: string } | undefined;
    private clientEventCount = 0;

    public constructor(options: ILxScriptRuntimeOptions) {
        this.options = options;
        this.scriptId = options.scriptId;
        this.logger = options.logger || createConsoleLogger(options.scriptId);
    }

    /**
   * 执行脚本并等待 `inited`。
   *
   * @returns inited payload 与耗时
   * @throws LxStructuredError stage=load（脚本抛错 / 同步超时）或 stage=init（inited 超时 / status=false）
   */
    public async init(): Promise<ILxInitResult> {
        if (this.sandbox || this.lxApi) {
            throw new LxStructuredError("init", LxErrorCode.INITED_FAILED, "该运行时已初始化，不能重复 init");
        }

        const lx = LxApiFactory.create({
            scriptId: this.options.scriptId,
            logger: this.logger,
            defaultTimeoutMs: this.options.requestTimeoutMs,
            validateUrl: this.options.validateUrl,
            proxy: this.options.proxy,
            env: this.options.env,
        });
        const sandbox = LxSandbox.createContext({
            scriptId: this.options.scriptId,
            globals: { lx },
            logger: this.logger,
            syncTimeoutMs: this.options.syncTimeoutMs,
        });

        this.lxApi = lx;
        this.sandbox = sandbox;

        const initedPromise = new Promise<ILxInitedPayload>((resolve, reject) => {
            LxApiFactory.onClientEvent(lx, (eventName, payload) => {
                this.clientEventCount += 1;
                if (eventName === "inited") {
                    if (payload && typeof payload === "object") {
                        resolve(payload as ILxInitedPayload);
                    } else {
                        reject(
                            new LxStructuredError("init", LxErrorCode.INITED_FAILED, "inited payload 不是对象", String(payload)),
                        );
                    }
                    return;
                }
                if (eventName === "updateAlert") {
                    const alert = payload as { log?: string; updateUrl?: string } | undefined;
                    this.updateAlert = {
                        log: String(alert?.log ?? ""),
                        updateUrl: alert?.updateUrl,
                    };
                    this.logger.info("收到 updateAlert", this.updateAlert);
                    return;
                }
                this.logger.warn("收到未知客户端事件", { eventName });
            });
        });

        const startedAt = Date.now();

        try {
            sandbox.runScript(this.options.code, this.options.filename || `${this.options.scriptId}.js`);
        } catch (error) {
            this.dispose();
            throw toStructuredError("load", error, LxErrorCode.PARSE);
        }

        const initedTimeoutMs = this.options.initedTimeoutMs ?? 10000;
        const payload = await this.waitForInited(initedPromise, initedTimeoutMs);
        const elapsedMs = Date.now() - startedAt;

        if (!payload || payload.status === false) {
            this.dispose();
            throw new LxStructuredError(
                "init",
                LxErrorCode.INITED_FAILED,
                "脚本返回 status=false，初始化失败",
                JSON.stringify(payload ?? {}),
            );
        }

        const sources = payload.sources || {};
        if (Object.keys(sources).length === 0) {
            this.dispose();
            throw new LxStructuredError("init", LxErrorCode.INITED_FAILED, "inited 未声明任何音源");
        }

        this.initialized = true;
        return { payload, sources, elapsedMs, updateAlert: this.updateAlert };
    }

    /**
   * 发起一次 `request` action。
   *
   * 语义对齐落雪客户端：脚本可以注册多个 `request` 处理器，
   * 客户端并行调用，取**第一个成功**的结果；全部失败才抛错。
   *
   * @param params 调用参数
   * @returns 调用结果
   * @throws LxStructuredError stage=call
   */
    public async call<T = unknown>(params: ILxCallParams): Promise<ILxCallResult<T>> {
        if (!this.initialized || !this.lxApi) {
            throw new LxStructuredError("call", LxErrorCode.ACTION_UNREGISTERED, "运行时尚未 init");
        }
        const registry = LxApiFactory.getHandlerRegistry(this.lxApi);
        const handlers = registry?.handlers.get("request") || [];
        if (handlers.length === 0) {
            throw new LxStructuredError(
                "call",
                LxErrorCode.ACTION_UNREGISTERED,
                "脚本未注册 request 处理器",
                params.action,
            );
        }

        const payload: Record<string, unknown> = {
            action: params.action,
            source: params.source,
            info: {
                type: params.quality ?? "",
                musicInfo: params.musicInfo,
                ...(params.extraInfo || {}),
            },
        };

        const startedAt = Date.now();
        const settled = await Promise.allSettled(handlers.map((handler) => Promise.resolve(handler(payload))));

        let firstError: unknown = null;
        for (const item of settled) {
            if (item.status === "fulfilled") {
                return { ok: true, value: (item.value ?? null) as T, elapsedMs: Date.now() - startedAt };
            }
            if (firstError === null) {
                firstError = item.reason;
            }
        }

        throw toStructuredError("call", firstError, LxErrorCode.REQUEST_FAILED);
    }

    /** 当前沙箱里存活的 timer 数（内存泄漏检查用） */
    public getPendingTimerCount(): number {
        return this.sandbox?.getPendingTimerCount() ?? 0;
    }

    /** 累计收到的客户端事件数（inited / updateAlert） */
    public getClientEventCount(): number {
        return this.clientEventCount;
    }

    /** 释放沙箱与 timer，幂等 */
    public dispose(): void {
        this.initialized = false;
        this.sandbox?.dispose();
        this.sandbox = null;
        this.lxApi = null;
    }

    // ------------------------------------------------------------------
    // 内部实现
    // ------------------------------------------------------------------

    /**
   * `Promise.race([inited, timeout])`，超时后清理沙箱并抛结构化错误。
   *
   * @param initedPromise inited promise
   * @param timeoutMs 超时毫秒
   * @returns inited payload
   */
    private async waitForInited(
        initedPromise: Promise<ILxInitedPayload>,
        timeoutMs: number,
    ): Promise<ILxInitedPayload> {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = new Promise<ILxInitedPayload>((_, reject) => {
            timer = setTimeout(() => {
                reject(
                    new LxStructuredError(
                        "init",
                        LxErrorCode.INITED_TIMEOUT,
                        `等待 inited 超时（${timeoutMs}ms）`,
                        this.scriptId,
                    ),
                );
            }, timeoutMs);
            // 不阻塞进程退出
            if (typeof timer === "object" && timer && typeof (timer as { unref?: () => void }).unref === "function") {
                (timer as { unref: () => void }).unref();
            }
        });

        try {
            return await Promise.race([initedPromise, timeoutPromise]);
        } catch (error) {
            this.dispose();
            throw toStructuredError("init", error, LxErrorCode.INITED_TIMEOUT);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }
}

/** 供外部构造请求选项的类型透出 */
export type { ILxRequestOptions, ILxSourceInfo, ILxInitedPayload };

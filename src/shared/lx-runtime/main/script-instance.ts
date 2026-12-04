/**
 * @file lx-runtime/main/script-instance.ts
 * @description
 * 一个脚本 = 一个沙箱 = 一个 `LxScriptInstance`（ARCHITECTURE §3.2 / §3.5 / §3.6）。
 *
 * 与 spike 版 `spike-runner.ts` 的区别（正式实现）：
 * 1. **init 幂等**：重复调用返回同一结果，不重建沙箱；
 * 2. **init 失败重试 1 次**（§3.5），每次重试前 `dispose()` 旧沙箱，避免 timer 泄漏；
 * 3. **三个 action 分开**（`callMusicUrl` / `callLyric` / `callPic`），各自处理「源没声明该 action」→ `WJ-1005`；
 * 4. **多源**：从 `inited.sources` 解析出 `ILxRuntimeSource[]`，`sourceId = ${scriptId}::${sourceKey}`；
 *    另记归一后的 `platform = canonicalPlatformKey(sourceKey)`（`qs → qishui`），供按平台匹配；
 * 5. **生命周期**：`dispose()` 之后任何调用直接抛 `WJ-1003`，不静默；
 * 6. **`musicInfo` 只收冻结对象**（见 `music-info.ts` 的注释）—— 本模块不再二次加工字段。
 */
import { LxApiFactory, type ILx, type ILxInitedPayload } from "./lx-api";
import { LxSandbox, isVmTimeoutError, type LxLogger } from "./sandbox";
import type { ILxRuntimeScriptInfo, ILxRuntimeSource, LxScriptState } from "./script-types";
import { classifyCallFailure, LxStructuredError, LxErrorCode, type ILxCallFailure } from "./spike-runner";
import { runWithHostRequestContext, type IHostRequestContext } from "./host-context";
import { canonicalPlatformKey } from "@/common/platform-alias";

/** 构造参数 */
export interface ILxScriptInstanceOptions {
    /** 脚本 id（安装时生成的稳定 id） */
    scriptId: string;
    /** 展示名 */
    name: string;
    /** 脚本源码 */
    code: string;
    /** 文件名（错误栈用） */
    filename?: string;
    /** 作者（写进 info，UI 展示） */
    author?: string;
    /** 脚本自报版本 */
    version?: string;
    /** 日志器 */
    logger?: LxLogger;
    /** 同步段超时，默认 3000 */
    syncTimeoutMs?: number;
    /** inited 超时，默认 10000 */
    initedTimeoutMs?: number;
    /** 单次请求超时，默认 15000 */
    requestTimeoutMs?: number;
    /** 代理策略；`false` = 直连（默认），**绝不读环境变量** */
    proxy?: false | { protocol?: string; host: string; port: number };
    /** 是否开启 URL 白名单，默认 true */
    validateUrl?: boolean;
    /** 覆盖 lx.env（默认给超集，见 lx-api.ts） */
    env?: Record<string, string>;
}

/** 一次 action 调用的结果 */
export interface ILxActionCallResult<T = unknown> {
    /** 是否有值 */
    ok: boolean;
    /** 脚本返回值 */
    value: T | null;
    /** 耗时 */
    elapsedMs: number;
}

/** `inited` 的解析结果 */
export interface ILxScriptInitedResult {
    /** 声明的源（运行时形态，含 sourceId/order） */
    sources: ILxRuntimeSource[];
    /** `inited` 到达耗时 */
    elapsedMs: number;
    /** updateAlert（脚本自更新提示） */
    updateAlert?: { log: string; updateUrl?: string };
}

/**
 * 单脚本实例。
 *
 * 生命周期：`new` → `init()`（可重试）→ `callMusicUrl/callLyric/callPic` → `dispose()`。
 */
export class LxScriptInstance {
    /** 脚本 id */
    public readonly scriptId: string;

    /** 展示名 */
    public readonly name: string;

    public readonly author?: string;

    public readonly version?: string;

    private readonly options: ILxScriptInstanceOptions;

    private readonly logger: LxLogger;

    private sandbox: LxSandbox | null = null;

    private lx: ILx | null = null;

    private inited: ILxScriptInitedResult | null = null;

    private state: LxScriptState = "ok";

    private errorMessage: string | undefined;

    private updateAlert: { log: string; updateUrl?: string } | undefined;

    /** 脚本访问过的未实现 `lx.utils.*` 属性（去重、保序） */
    private readonly unknownApiAccess: string[] = [];

    public constructor(options: ILxScriptInstanceOptions) {
        this.options = options;
        this.scriptId = options.scriptId;
        this.name = options.name;
        this.author = options.author;
        this.version = options.version;
        this.logger = options.logger ?? {
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
            debug: () => undefined,
        };
    }

    /**
     * 初始化（幂等）。
     *
     * 失败策略（§3.5）：
     * 1. 第一次失败 → `dispose()` → 重试 1 次；
     * 2. 仍失败 → 抛 `LxStructuredError`，并把 `state` 置 `"error"`（**不影响其它脚本**）。
     *
     * @returns inited 解析结果
     * @throws LxStructuredError（stage=load/init）
     */
    public async init(): Promise<ILxScriptInitedResult> {
        if (this.inited) {
            return this.inited;
        }
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                const result = await this.initOnce(attempt + 1);
                this.inited = result;
                this.state = "ok";
                this.errorMessage = undefined;
                return result;
            } catch (error) {
                lastError = error;
                this.dispose();
                this.logger.warn(`脚本初始化失败（第 ${attempt + 1} 次）`, {
                    scriptId: this.scriptId,
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
        this.state = "error";
        this.errorMessage = lastError instanceof Error ? lastError.message : String(lastError);
        throw lastError instanceof Error
            ? lastError
            : new LxStructuredError("init", LxErrorCode.INITED_FAILED, String(lastError));
    }

    /**
     * 取播放地址。
     *
     * @param sourceKey 源 key
     * @param musicInfo **已冻结**的 musicInfo（来自 `toMusicInfo`）
     * @param quality 原生档位
     * @param hostContext 取址上下文（取消信号 / 队列优先级，R1-3）
     * @returns 地址（空字符串视为失败）
     * @throws LxStructuredError
     */
    public async callMusicUrl(
        sourceKey: string,
        musicInfo: Readonly<Record<string, unknown>>,
        quality: string,
        hostContext?: IHostRequestContext,
    ): Promise<ILxActionCallResult<string>> {
        const result = await this.callAction<string>("musicUrl", sourceKey, musicInfo, quality, hostContext);
        const url = typeof result.value === "string" ? result.value : "";
        if (!url) {
            throw new LxStructuredError("call", LxErrorCode.EMPTY_MEDIA_URL, "脚本返回空地址", `${sourceKey}/${quality}`);
        }
        return { ...result, value: url, ok: true };
    }

    /**
     * 取歌词。
     *
     * @param sourceKey 源 key
     * @param musicInfo 已冻结的 musicInfo
     * @param quality 原生档位
     * @returns 脚本文本；脚本不支持或无歌词时 `value: null`
     */
    public async callLyric(
        sourceKey: string,
        musicInfo: Readonly<Record<string, unknown>>,
        quality: string,
    ): Promise<ILxActionCallResult<{ lyric?: string; rawLrc?: string; tlyric?: string; translation?: string } | null>> {
        return this.callAction("lyric", sourceKey, musicInfo, quality);
    }

    /**
     * 取封面。
     *
     * @param sourceKey 源 key
     * @param musicInfo 已冻结的 musicInfo
     * @param quality 原生档位
     * @returns 封面 URL；脚本不支持或未返回时 `value: null`
     */
    public async callPic(
        sourceKey: string,
        musicInfo: Readonly<Record<string, unknown>>,
        quality: string,
    ): Promise<ILxActionCallResult<string | null>> {
        return this.callAction<string | null>("pic", sourceKey, musicInfo, quality);
    }

    /**
     * 是否声明了某个 action。
     *
     * @param sourceKey 源 key
     * @param action action
     * @returns 是否支持
     */
    public supportsAction(sourceKey: string, action: string): boolean {
        const source = this.inited?.sources.find((item) => item.sourceKey === sourceKey);
        if (!source) {
            return false;
        }
        return source.actions.includes(action);
    }

    /**
     * 取该脚本声明的源。
     *
     * @returns 源列表（未 init 时为空数组）
     */
    public getSources(): ILxRuntimeSource[] {
        return this.inited?.sources ?? [];
    }

    /**
     * 当前状态。
     *
     * @returns 状态
     */
    public getState(): LxScriptState {
        return this.state;
    }

    /**
     * 供 IPC 返回的可序列化快照。
     *
     * @returns 脚本信息
     */
    public getInfo(): ILxRuntimeScriptInfo {
        return {
            scriptId: this.scriptId,
            name: this.name,
            author: this.author,
            version: this.version,
            state: this.state,
            errorMessage: this.errorMessage,
            sources: this.getSources(),
            initElapsedMs: this.inited?.elapsedMs,
            updateAlert: this.updateAlert,
            unknownApiAccess: this.unknownApiAccess.length > 0 ? [...this.unknownApiAccess] : undefined,
        };
    }

    /** 存活 timer 数（泄漏检查） */
    public getPendingTimerCount(): number {
        return this.sandbox?.getPendingTimerCount() ?? 0;
    }

    /**
     * 给一次失败归因（转发 `classifyCallFailure`，方便调用方拿到 input/source 分类）。
     *
     * @param error 错误
     * @returns 归因
     */
    public classify(error: unknown): ILxCallFailure {
        return classifyCallFailure(error);
    }

    /**
     * 释放沙箱与 timer（幂等）。
     */
    public dispose(): void {
        this.sandbox?.dispose();
        this.sandbox = null;
        this.lx = null;
        this.inited = null;
    }

    // ------------------------------------------------------------------
    // 内部实现
    // ------------------------------------------------------------------

    /**
     * 执行一次初始化（不处理重试）。
     *
     * @param attempt 第几次（日志用）
     * @returns inited 结果
     */
    private async initOnce(attempt: number): Promise<ILxScriptInitedResult> {
        const lx = LxApiFactory.create({
            scriptId: this.scriptId,
            logger: this.logger,
            defaultTimeoutMs: this.options.requestTimeoutMs,
            validateUrl: this.options.validateUrl,
            proxy: this.options.proxy,
            env: this.options.env,
            onUnknownUtilsAccess: (propertyPath) => {
                if (!this.unknownApiAccess.includes(propertyPath)) {
                    this.unknownApiAccess.push(propertyPath);
                }
            },
        });
        const sandbox = LxSandbox.createContext({
            scriptId: this.scriptId,
            globals: { lx },
            logger: this.logger,
            syncTimeoutMs: this.options.syncTimeoutMs,
        });
        this.lx = lx;
        this.sandbox = sandbox;

        // 必须先挂监听再执行脚本：`inited` 一定在微任务里到达（脚本末尾是 async IIFE）
        const initedPromise = new Promise<ILxInitedPayload>((resolve, reject) => {
            LxApiFactory.onClientEvent(lx, (eventName, payload) => {
                if (eventName === "inited") {
                    if (payload && typeof payload === "object") {
                        resolve(payload as ILxInitedPayload);
                    } else {
                        reject(
                            new LxStructuredError("init", LxErrorCode.INITED_FAILED, "inited payload 不是对象"),
                        );
                    }
                    return;
                }
                if (eventName === "updateAlert") {
                    const alert = payload as { log?: string; updateUrl?: string } | undefined;
                    this.updateAlert = { log: String(alert?.log ?? ""), updateUrl: alert?.updateUrl };
                    this.logger.info("收到 updateAlert", this.updateAlert);
                    return;
                }
                this.logger.warn("收到未知客户端事件", { eventName });
            });
        });

        const startedAt = Date.now();
        try {
            sandbox.runScript(this.options.code, this.options.filename ?? `${this.scriptId}.js`);
        } catch (error) {
            throw this.toStructured("load", error, isVmTimeoutError(error) ? LxErrorCode.SYNC_TIMEOUT : LxErrorCode.PARSE);
        }

        const timeoutMs = this.options.initedTimeoutMs ?? 10000;
        const payload = await this.waitInited(initedPromise, timeoutMs, attempt);
        const elapsedMs = Date.now() - startedAt;

        if (!payload || payload.status === false) {
            throw new LxStructuredError(
                "init",
                LxErrorCode.INITED_FAILED,
                "脚本返回 status=false，初始化失败",
                JSON.stringify(payload ?? {}),
            );
        }

        const sources = this.normalizeSources(payload.sources);
        if (sources.length === 0) {
            throw new LxStructuredError("init", LxErrorCode.INITED_FAILED, "inited 未声明任何音源");
        }
        return { sources, elapsedMs, updateAlert: this.updateAlert };
    }

    /**
     * 把 `inited.sources` 归一化成运行时源列表。
     *
     * `sourceKey` 保持脚本声明原值（脚本内部 `callMusicUrl` 按它路由），
     * 另写一份归一后的 `platform` 供「按平台取源」使用（见 `common/platform-alias.ts`）。
     *
     * @param raw 原始 sources
     * @returns 源列表（`order` 从 0 递增，`enabled` 默认 true）
     */
    private normalizeSources(raw: Record<string, { name?: string; type?: string; actions?: string[]; qualitys?: string[] }> | undefined): ILxRuntimeSource[] {
        if (!raw || typeof raw !== "object") {
            return [];
        }
        return Object.entries(raw)
            .filter(([sourceKey]) => typeof sourceKey === "string" && sourceKey.length > 0)
            .map(([sourceKey, info], index) => ({
                sourceId: `${this.scriptId}::${sourceKey}`,
                scriptId: this.scriptId,
                // 脚本声明原值：脚本内部按自己的 key 路由，改了就取不到地址
                sourceKey,
                // 归一值：qs → qishui 等，仅供平台匹配
                platform: canonicalPlatformKey(sourceKey),
                displayName: String(info?.name ?? sourceKey),
                type: String(info?.type ?? "music"),
                actions: Array.isArray(info?.actions) ? info.actions.map(String) : [],
                qualities: Array.isArray(info?.qualitys) ? info.qualitys.map(String) : [],
                enabled: true,
                order: index,
            }));
    }

    /**
     * 调一个 action。
     *
     * @param action action 名
     * @param sourceKey 源 key
     * @param musicInfo 冻结的 musicInfo
     * @param quality 档位
     * @param hostContext 取址上下文（取消信号 / 队列优先级）
     * @returns 结果
     */
    private async callAction<T>(
        action: string,
        sourceKey: string,
        musicInfo: Readonly<Record<string, unknown>>,
        quality: string,
        hostContext?: IHostRequestContext,
    ): Promise<ILxActionCallResult<T>> {
        if (!this.inited || !this.lx) {
            throw new LxStructuredError("call", LxErrorCode.INITED_FAILED, "脚本未初始化或已释放");
        }
        if (!this.supportsAction(sourceKey, action)) {
            // 源没声明该 action：返回 null + WJ-1005（验收 7）
            this.logger.warn("源未声明该 action", { scriptId: this.scriptId, sourceKey, action });
            throw new LxStructuredError(
                "call",
                LxErrorCode.ACTION_UNREGISTERED,
                `源 ${sourceKey} 未声明 action ${action}`,
                this.scriptId,
            );
        }
        const registry = LxApiFactory.getHandlerRegistry(this.lx);
        const handlers = registry?.handlers.get("request") ?? [];
        if (handlers.length === 0) {
            throw new LxStructuredError("call", LxErrorCode.ACTION_UNREGISTERED, "脚本未注册 request 处理器");
        }

        const payload = {
            action,
            source: sourceKey,
            info: {
                type: quality,
                musicInfo,
            },
        };

        const startedAt = Date.now();
        /**
         * 把 host 上下文带进脚本的异步调用链（R1-3）。
         *
         * handler 内部会通过 `lx.request` 发 HTTP；`RequestBridge` 从这里读到
         * signal / priority，才能实现「low 被 high 抢占后立即释放 host 锁」。
         * 用 AsyncLocalStorage 而不是实例字段：同一脚本实例可能并发处理两条取址。
         */
        const invoke = (handler: (payload: unknown) => unknown): Promise<unknown> =>
            runWithHostRequestContext(hostContext ?? {}, () => Promise.resolve(handler(payload)));
        const settled = await Promise.allSettled(handlers.map(invoke));
        for (const item of settled) {
            if (item.status === "fulfilled") {
                return {
                    ok: item.value !== null && item.value !== undefined,
                    value: (item.value ?? null) as T | null,
                    elapsedMs: Date.now() - startedAt,
                };
            }
        }
        const firstReason = settled.find((item) => item.status === "rejected") as PromiseRejectedResult | undefined;
        throw this.toStructured("call", firstReason?.reason, LxErrorCode.REQUEST_FAILED);
    }

    /**
     * 等 inited，带超时。
     *
     * @param promise inited promise
     * @param timeoutMs 超时
     * @param attempt 第几次
     * @returns payload
     */
    private async waitInited(
        promise: Promise<ILxInitedPayload>,
        timeoutMs: number,
        attempt: number,
    ): Promise<ILxInitedPayload> {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(
                    new LxStructuredError(
                        "init",
                        LxErrorCode.INITED_TIMEOUT,
                        `等待 inited 超时（${timeoutMs}ms，第 ${attempt} 次尝试）`,
                        this.scriptId,
                    ),
                );
            }, timeoutMs);
            const handle = timer as unknown as { unref?: () => void };
            if (typeof handle?.unref === "function") {
                handle.unref();
            }
        });
        try {
            return await Promise.race([promise, timeoutPromise]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }

    /**
     * 把任意错误收敛成结构化错误（保留归因）。
     *
     * @param stage 阶段
     * @param error 原始错误
     * @param fallbackCode 兜底码
     * @returns 结构化错误
     */
    private toStructured(stage: "load" | "init" | "call", error: unknown, fallbackCode: string): LxStructuredError {
        if (error instanceof LxStructuredError) {
            return error;
        }
        if (isVmTimeoutError(error)) {
            return new LxStructuredError(stage, LxErrorCode.SYNC_TIMEOUT, "脚本同步执行超时，已被 vm timeout 打断");
        }
        const failure = classifyCallFailure(error);
        const code = failure.kind === "input" ? failure.code : fallbackCode;
        const structured = new LxStructuredError(stage, code, failure.message, failure.hint);
        if (error instanceof Error && error.stack) {
            structured.stack = error.stack;
        }
        return structured;
    }
}

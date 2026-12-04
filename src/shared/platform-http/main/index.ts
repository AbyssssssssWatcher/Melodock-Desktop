/**
 * @file platform-http/main/index.ts
 * @description
 * **唯一出网口**（ARCHITECTURE §4.5，T05 正式版）。P0-B（平台解析）与 P0-D（账号/推荐）都只走这里。
 *
 * 与 spike 版（T02）的差异：
 * 1. 传输层换成 axios（**代理要生效**只能用它；但仍显式 `proxy: false` 忽略环境变量）；
 * 2. 返回 `verdict`（内部调用 `classifyResponse`），调用方不再裸判 code；
 * 3. tx 的 `comm` 自动补全（只补缺失键，不整段覆盖）；
 * 4. 重试退避（仅 5xx / 网络错误 / 超时；4xx 与 429 不重试）；
 * 5. 请求去重（同一 URL 在途时合并）。
 *
 * ⚠️ 架构 CS 规则：本文件所在模块是**唯二**允许 `import axios` 的地方
 * （另一处是 `lx-runtime/main/request-bridge.ts`）。其它模块一律用 `platformRequest`。
 */

import { stripJsonp } from "./jsonp";
import { resolveHeaders } from "./headers";
import { classifyResponse, type RequestVerdict } from "./verdict";
import {
    axiosTransport,
    textOf,
    type HttpTransport,
    type ITransportResponse,
    type ProxyConfig,
} from "./transport";
import { acquireRateLimit } from "./rate-limit";

export { stripJsonp, JsonpParseError, looksLikeJsonp, tryStripJsonp } from "./jsonp";
export {
    DEFAULT_RATE_LIMIT,
    RateLimitError,
    TokenBucket,
    acquireRateLimit,
    getRateLimitBucket,
    rateLimitCooldownRemaining,
    resetRateLimiters,
} from "./rate-limit";
export type { IAcquireResult, ITokenBucketConfig } from "./rate-limit";
export { PLATFORM_HEADERS, DESKTOP_USER_AGENT, resolveHeaders } from "./headers";
export {
    VERDICT_ACTION,
    classifyResponse,
    isHeaderOrParamError,
    shouldBackoff,
    shouldMarkExpired,
} from "./verdict";
export type { IVerdictPayload, RequestAction, RequestVerdict } from "./verdict";
export type { HttpTransport, ITransportRequest, ITransportResponse, ProxyConfig } from "./transport";
export { decodeBody, getCharsetFromContentType } from "./charset";

/** 平台标识（`OnlinePlatform` 的开放版本：也允许传入脚本源 key） */
export type PlatformId = string;

/** 请求选项 */
export interface IPlatformRequestOptions {
    /** 平台标识，决定注入哪套固定头与 verdict 判据 */
    platform: PlatformId;
    /** 完整 URL（query 可用 `params` 拼） */
    url: string;
    method?: "GET" | "POST";
    /** 额外/覆盖请求头 */
    headers?: Record<string, string>;
    /** query 参数（自动 encode；undefined/null 跳过） */
    params?: Record<string, string | number | boolean | undefined | null>;
    /** 请求体（对象会被序列化；`musicu.fcg` 会自动补 `comm`） */
    body?: unknown;
    /** 响应解析方式，默认 json（失败自动回退 JSONP） */
    parse?: "json" | "jsonp" | "text" | "buffer";
    /** 超时（毫秒），默认取全局配置（15000） */
    timeoutMs?: number;
    /**
     * 是否尝试携带登录态。
     * 需要先 `configurePlatformHttp({ cookieProvider })`；无凭证时自动匿名。
     */
    withAuth?: boolean;
    /**
     * 鉴权失败时是否匿名重试一次（默认 true）。
     * 触发条件：`verdict === "authFailed"` 且本次确实带了 Cookie。
     */
    autoDowngrade?: boolean;
    /** 请求合并键（默认 `method + url + body` 的 hash） */
    dedupeKey?: string;
    /** 关闭合并（默认 false） */
    skipDedupe?: boolean;
    /** 重试次数（默认取全局配置；仅对 5xx/网络/超时生效） */
    retries?: number;
    /**
     * 重定向上限。
     *
     * - 不传：自动跟随（最多 5 跳），中间跳的 `Set-Cookie` 丢失；
     * - `0`：不跟随，调用方自己循环 —— QQ 音乐扫码登录换凭证必须用这个模式。
     */
    maxRedirects?: number;
    /**
     * 限流键（F1）：显式声明后，本次请求先从该 key 的共享令牌桶取令牌；
     * 超限抛 {@link RateLimitError}（不写负缓存、只跳过本轮）。
     *
     * 只有「同一端点会被多个高频入口共用」时才传（如 wy 搜索：跨平台匹配 +
     * 歌词搜索 + 搜索页）。无关请求不传 = 完全不受影响。
     */
    rateLimitKey?: string;
}

/** 统一响应包 */
export interface IPlatformResponse<T> {
    data: T;
    /** HTTP 状态码 */
    status: number;
    /** 最终请求的 URL（便于贴 curl / 日志） */
    url: string;
    /**
     * 跟随重定向后的真实地址。
     *
     * 与 `url` 的区别：`url` 是**发起**的地址，短链展开后这里才是带 `id=` 的完整链接。
     * 没有重定向时两者相同。
     */
    resolvedUrl?: string;
    /** 原始响应文本（`parse: "buffer"` 时为空串） */
    rawText: string;
    /**
     * 响应头（键名全小写，值为 `Array.join(", ")` 后的串）。
     *
     * 需要 `Location`（手动跟重定向）或排查 CDN 行为时用它；
     * 需要 cookie 请用 `setCookie`，**不要**从这里的 `set-cookie` 切分。
     */
    headers: Record<string, string>;
    /**
     * 原始 `Set-Cookie` 列表（每条独立，未做 join）。
     *
     * 扫码登录换凭证的唯一来源：wy 的 `MUSIC_U`、tx 的 `qrsig` / `qqmusic_key`
     * 都只在 `Set-Cookie` 里，判断「登录成功」必须落到这里而不是响应体。
     */
    setCookie: string[];
    /** 本次是否带登录态 */
    authed: boolean;
    /** 是否发生了鉴权降级（带 Cookie 失败 → 匿名重试成功） */
    degraded: boolean;
    /** 五态判定（唯一真源在 `./verdict`） */
    verdict: RequestVerdict;
    /** 耗时（毫秒，含重试） */
    elapsedMs: number;
    /** 重试次数（0 = 一次成功） */
    retryCount: number;
}

/** HTTP 层错误（adapters 捕获后包装成 `IWjError`） */
export class PlatformHttpError extends Error {
    public readonly platform: PlatformId;
    public readonly url: string;
    public readonly status: number;
    public readonly kind: "network" | "http" | "parse" | "timeout";
    public readonly snippet: string;

    constructor(args: {
        message: string;
        platform: PlatformId;
        url: string;
        status: number;
        kind: "network" | "http" | "parse" | "timeout";
        snippet?: string;
    }) {
        super(args.message);
        this.name = "PlatformHttpError";
        this.platform = args.platform;
        this.url = args.url;
        this.status = args.status;
        this.kind = args.kind;
        this.snippet = args.snippet ?? "";
    }
}

/** 全局配置（启动时由 `main/index.ts` 注入） */
export interface IPlatformHttpConfig {
    /** 代理策略：`false` = 直连（**默认，绝不读环境变量**） */
    proxy?: ProxyConfig;
    /** 传输实现（单测注入假传输） */
    transport?: HttpTransport;
    /** 默认超时 */
    timeoutMs?: number;
    /** 默认重试次数 */
    retries?: number;
    /** 重试退避基数（毫秒，指数退避：base, base*3） */
    retryBackoffMs?: number;
    /** Cookie 提供者（T23 的 SecretStore 适配）；返回 null 表示无凭证 → 匿名 */
    cookieProvider?: (platform: PlatformId) => Promise<string | null>;
}

/** 默认配置 */
const DEFAULT_CONFIG: IPlatformHttpConfig = {
    proxy: false,
    transport: axiosTransport,
    timeoutMs: 15000,
    retries: 2,
    retryBackoffMs: 300,
};

let config: IPlatformHttpConfig = { ...DEFAULT_CONFIG };

/**
 * 注入全局配置（启动时调用一次；单测里也可用来注入假传输）。
 *
 * @param patch 部分配置
 */
export function configurePlatformHttp(patch: IPlatformHttpConfig): void {
    config = { ...config, ...patch };
}

/** 读取当前配置（只读快照，供诊断/测试） */
export function getPlatformHttpConfig(): Readonly<IPlatformHttpConfig> {
    return { ...config };
}

/** 重置为默认配置（单测用） */
export function resetPlatformHttpConfig(): void {
    config = { ...DEFAULT_CONFIG };
}

/** 把 params 拼到 url 上（undefined/null 跳过） */
export function buildUrl(baseUrl: string, params?: IPlatformRequestOptions["params"]): string {
    if (!params) {
        return baseUrl;
    }
    const pairs: string[] = [];
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) {
            continue;
        }
        pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    if (!pairs.length) {
        return baseUrl;
    }
    return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${pairs.join("&")}`;
}

/** 简单稳定 hash（去重键用，不需要密码学强度） */
function hashOf(text: string): string {
    let hash = 5381;
    for (let index = 0; index < text.length; index++) {
        hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
    }
    return (hash >>> 0).toString(36);
}

/**
 * tx `musicu.fcg` 的 `comm` 补全。
 *
 * ⚠️ 三个键必须齐全（`ct: 24, cv: 0, format: "json"`）：**少 `format: "json"` 会返回 protobuf 二进制**，
 * `JSON.parse` 直接崩（T01 与 T03 都撞到过）。
 * 规则：**只补缺失键，不整段覆盖** —— 调用方显式给了 `ct`/`cv` 就尊重它。
 *
 * @param platform 平台
 * @param url 请求 URL
 * @param body 请求体（对象或已序列化 JSON 字符串）
 * @returns 补全后的请求体（不需要补全时原样返回）
 */
export function ensureTxComm(platform: PlatformId, url: string, body: unknown): unknown {
    if (platform !== "tx" || !/musicu\.fcg/i.test(url) || body === undefined || body === null) {
        return body;
    }
    const REQUIRED: Record<string, unknown> = { ct: 24, cv: 0, format: "json" };

    const patchComm = (payload: Record<string, unknown>): boolean => {
        const existing = payload.comm;
        if (existing && typeof existing === "object" && !Array.isArray(existing)) {
            const comm = existing as Record<string, unknown>;
            let changed = false;
            for (const [key, value] of Object.entries(REQUIRED)) {
                if (comm[key] === undefined || comm[key] === null || comm[key] === "") {
                    comm[key] = value;
                    changed = true;
                }
            }
            return changed;
        }
        payload.comm = { ...REQUIRED };
        return true;
    };

    if (typeof body === "string") {
        try {
            const parsed = JSON.parse(body);
            if (!parsed || typeof parsed !== "object") {
                return body;
            }
            return patchComm(parsed as Record<string, unknown>) ? JSON.stringify(parsed) : body;
        } catch {
            // 非 JSON 字符串（如表单）：不猜，原样返回
            return body;
        }
    }
    if (typeof body === "object" && !Array.isArray(body)) {
        patchComm(body as Record<string, unknown>);
    }
    return body;
}

/** 在途请求表（去重） */
const inFlight = new Map<string, Promise<IPlatformResponse<unknown>>>();

/** 清空在途表（单测用） */
export function clearInFlightRequests(): void {
    inFlight.clear();
}

/** 退避等待 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 是否值得重试（5xx 重试；429 交由调用方按 rateLimited 退避，不在此叠加） */
function shouldRetryStatus(status: number): boolean {
    return status >= 500;
}

/** 序列化请求体 */
function serializeBody(body: unknown): string | undefined {
    if (body === undefined || body === null) {
        return undefined;
    }
    if (typeof body === "string") {
        return body;
    }
    return JSON.stringify(body);
}

/** `parse: "json"` 的宽容实现：先纯 JSON，失败回退 JSONP */
function parseJsonOrJsonp<T>(text: string): T {
    try {
        return JSON.parse(text) as T;
    } catch {
        return stripJsonp<T>(text);
    }
}

/** 单次执行（不含重试/去重） */
async function executeOnce<T>(args: {
    options: IPlatformRequestOptions;
    finalUrl: string;
    headers: Record<string, string>;
    body: string | undefined;
}): Promise<{
        response: ITransportResponse;
        data: T;
        rawText: string;
        headers: Record<string, string>;
        setCookie: string[];
    }> {
    const { options, finalUrl, headers, body } = args;
    const transport = config.transport ?? axiosTransport;
    const response = await transport({
        url: finalUrl,
        method: options.method ?? "GET",
        headers,
        body,
        timeoutMs: options.timeoutMs ?? config.timeoutMs ?? 15000,
        proxy: config.proxy ?? false,
        maxRedirects: options.maxRedirects,
    });
    // 响应头与 cookie 一律透传（404/5xx 也要给：排查时最想看的就是它们的头）
    const responseHeaders = response.headers ?? {};
    const responseSetCookie = response.setCookie ?? [];

    // ⚠️ 4xx/5xx **先判状态再解析**：错误响应体通常是 HTML/纯文本，
    // 若先按 JSON 解析会抛「解析失败」，把真正的 HTTP 错误码盖掉（且 5xx 就再也不会重试）。
    const { text } = textOf(response);
    if (response.status >= 400) {
        return {
            response,
            data: undefined as unknown as T,
            rawText: text,
            headers: responseHeaders,
            setCookie: responseSetCookie,
        };
    }

    const parse = options.parse ?? "json";
    if (parse === "buffer") {
        return {
            response,
            data: response.buffer as unknown as T,
            rawText: "",
            headers: responseHeaders,
            setCookie: responseSetCookie,
        };
    }
    if (parse === "text") {
        return {
            response,
            data: text as unknown as T,
            rawText: text,
            headers: responseHeaders,
            setCookie: responseSetCookie,
        };
    }
    try {
        const parsed = parse === "jsonp" ? stripJsonp<T>(text) : parseJsonOrJsonp<T>(text);
        return {
            response,
            data: parsed,
            rawText: text,
            headers: responseHeaders,
            setCookie: responseSetCookie,
        };
    } catch (error) {
        throw new PlatformHttpError({
            message: `响应解析失败（parse=${parse}）：${error instanceof Error ? error.message : String(error)}`,
            platform: options.platform,
            url: finalUrl,
            status: response.status,
            kind: "parse",
            snippet: text.slice(0, 300),
        });
    }
}

/** 判断是否超时类错误（axios 用 code `ECONNABORTED` / `ETIMEDOUT`） */
function isTimeoutLike(error: unknown): boolean {
    const code = (error as { code?: string } | null)?.code;
    return code === "ECONNABORTED" || code === "ETIMEDOUT" || code === "ERR_CANCELED";
}

/**
 * **唯一出网口**。
 *
 * @example
 * const res = await platformRequest<IWySheetResponse>({
 *   platform: "wy",
 *   url: "https://music.163.com/api/v6/playlist/detail",
 *   params: { id: "65330810", n: 1000, s: 8 },
 * });
 * if (res.verdict !== "ok") { ... }
 */
export async function platformRequest<T = unknown>(
    options: IPlatformRequestOptions,
): Promise<IPlatformResponse<T>> {
    const {
        platform,
        url,
        method = "GET",
        headers,
        params,
        parse = "json",
        withAuth = true,
        autoDowngrade = true,
        skipDedupe = false,
    } = options;

    const finalUrl = buildUrl(url, params);
    const dedupeKey =
        options.dedupeKey ?? `${method} ${finalUrl} ${hashOf(JSON.stringify(options.body ?? null))}`;

    if (!skipDedupe) {
        const existing = inFlight.get(dedupeKey);
        if (existing) {
            return (await existing) as IPlatformResponse<T>;
        }
    }

    /**
     * F1：共享令牌桶限流。
     *
     * 放在**去重之后**：同一 URL 在途合并时不该重复消耗令牌；
     * 放在**发请求之前**：超限直接拒绝，不排队（避免把播放拖住）。
     */
    if (options.rateLimitKey) {
        acquireRateLimit(options.rateLimitKey);
    }

    const task = runWithRetry<T>({
        options: { ...options, platform, url: finalUrl, method, headers, parse, withAuth, autoDowngrade },
        finalUrl,
    });

    if (!skipDedupe) {
        inFlight.set(dedupeKey, task as Promise<IPlatformResponse<unknown>>);
        // 无论成功失败都要清理，否则同一 URL 会永久命中在途缓存
        void task.then(
            () => inFlight.delete(dedupeKey),
            () => inFlight.delete(dedupeKey),
        );
    }

    return task;
}

/** 带「鉴权降级 + 重试退避」的执行体 */
async function runWithRetry<T>(args: {
    options: IPlatformRequestOptions;
    finalUrl: string;
}): Promise<IPlatformResponse<T>> {
    const { options, finalUrl } = args;
    const startedAt = Date.now();
    const maxRetries = Math.max(0, options.retries ?? config.retries ?? 2);
    const backoffBase = config.retryBackoffMs ?? 300;

    // —— 凭证只取一次（同一请求的两次尝试复用，避免二次读盘） ——
    let cookie: string | null = null;
    if (options.withAuth !== false && config.cookieProvider) {
        try {
            cookie = await config.cookieProvider(options.platform);
        } catch {
            // 凭证读取失败按匿名处理（PRD：未登录是正常态，不要抛）
            cookie = null;
        }
    }

    const attempt = async (useCookie: boolean): Promise<IPlatformResponse<T>> => {
        const headers = resolveHeaders(options.platform, finalUrl, options.headers);
        if (useCookie && cookie) {
            headers["Cookie"] = cookie;
        }
        const body = serializeBody(
            ensureTxComm(options.platform, finalUrl, options.body),
        ) as string | undefined;

        let retryCount = 0;
        for (let index = 0; index <= maxRetries; index++) {
            try {
                const { response, data, rawText, headers: responseHeaders, setCookie } =
                    await executeOnce<T>({
                        options,
                        finalUrl,
                        headers,
                        body,
                    });

                // 5xx：还有额度就退避重试
                if (shouldRetryStatus(response.status) && index < maxRetries) {
                    retryCount++;
                    await sleep(backoffBase * (index === 0 ? 1 : 3));
                    continue;
                }

                if (response.status >= 400) {
                    throw new PlatformHttpError({
                        message: `HTTP ${response.status}：${finalUrl}`,
                        platform: options.platform,
                        url: finalUrl,
                        status: response.status,
                        kind: "http",
                        snippet: rawText.slice(0, 300),
                    });
                }

                const bodyObject =
                    data && typeof data === "object" ? (data as Record<string, unknown>) : {};
                const verdict = classifyResponse(options.platform, {
                    ...bodyObject,
                    // ⚠️ 顺序不能反：kg 的业务码字段也叫 `status`（1=成功 / 0=参数错），
                    //    若先写 `status: response.status` 会被响应体覆盖 →
                    //    ① `payload.status === 429` 永远不成立（限流判不出）；
                    //    ② kg 每条成功响应都会判成 `unknown`。
                    status: response.status,
                    // 业务码单独承载（目前只有 kg 用 `status` 当业务码）
                    bizStatus:
                        typeof bodyObject.status === "number" ? bodyObject.status : undefined,
                } as never);

                return {
                    data,
                    status: response.status,
                    url: finalUrl,
                    resolvedUrl: response.finalUrl,
                    rawText,
                    headers: responseHeaders,
                    setCookie,
                    authed: useCookie && Boolean(cookie),
                    degraded: false,
                    verdict,
                    elapsedMs: Date.now() - startedAt,
                    retryCount,
                };
            } catch (error) {
                // 解析错误不重试（重试也还是解析不了）
                const retryable =
                    error instanceof PlatformHttpError
                        ? error.kind === "network" || error.kind === "timeout"
                        : true;
                if (retryable && index < maxRetries) {
                    retryCount++;
                    await sleep(backoffBase * (index === 0 ? 1 : 3));
                    continue;
                }
                if (error instanceof PlatformHttpError) {
                    throw error;
                }
                throw new PlatformHttpError({
                    message: `网络请求失败：${error instanceof Error ? error.message : String(error)}`,
                    platform: options.platform,
                    url: finalUrl,
                    status: 0,
                    kind: isTimeoutLike(error) ? "timeout" : "network",
                });
            }
        }

        // 循环内必 return / throw，这里只为类型完整
        throw new PlatformHttpError({
            message: "请求失败（未知原因）",
            platform: options.platform,
            url: finalUrl,
            status: 0,
            kind: "network",
        });
    };

    const first = await attempt(true);

    // 鉴权失败 + 本次确实带了 Cookie + 允许降级 → 匿名重试一次
    if (first.verdict === "authFailed" && first.authed && options.autoDowngrade !== false) {
        const second = await attempt(false);
        if (second.verdict === "ok") {
            return { ...second, degraded: true };
        }
        return first;
    }
    return first;
}

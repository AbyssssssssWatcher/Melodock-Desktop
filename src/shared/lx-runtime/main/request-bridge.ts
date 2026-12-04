/**
 * `lx.request` → axios 回调桥（T01 spike 最小实现）。
 *
 * 落雪自定义源的 `lx.request(url, options, callback)` 是**回调式**且**异步**的：
 * ```js
 * lx.request(url, { method: "GET" }, (err, resp) => {
 *   // resp = { statusCode, statusMessage, headers, body, bytes, raw }
 * });
 * ```
 *
 * 三条硬约束（见 docs/ARCHITECTURE.md §3.4）：
 * 1. **必须异步回调**。脚本内部普遍用 `new Promise(...)` 包一层，
 *    同步回调会让 Promise 在构造完成前就 resolve，在某些脚本里会死锁。
 * 2. **只回调一次**。脚本不会防御重复回调，重复回调会导致 `settle` 报错或数据错乱。
 * 3. **body 按 charset 解码**。kg / mg 的部分接口返回 GBK，必须用 iconv-lite 解，
 *    直接 `toString()` 会得到乱码，脚本再 `JSON.parse` 就会抛错。
 *
 * 本文件是架构里**唯一允许直接依赖 axios** 的两处之一（另一处是 platform-http）。
 */
import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import iconv from "iconv-lite";
import { isIP } from "node:net";
import { withHostLockAndRetry, getHostOf } from "./host-queue";
import { getHostRequestContext } from "./host-context";

/** 请求参数（落雪脚本里 `options` 的形态） */
export interface ILxRequestOptions {
    /** HTTP 方法，默认 GET */
    method?: string;
    /** 请求头 */
    headers?: Record<string, string>;
    /** 请求体（原样透传） */
    body?: unknown;
    /** `application/x-www-form-urlencoded` 表单 */
    form?: Record<string, unknown>;
    /** `multipart/form-data` 表单（值可为字符串或 Buffer） */
    formData?: Record<string, unknown>;
    /** 超时毫秒，默认取 bridge 的 defaultTimeoutMs */
    timeout?: number;
    /** true → `body` 为 Buffer */
    binary?: boolean;
    /** true → 状态码 >= 400 也回调成功（不抛 err） */
    allowErr?: boolean;
    /** 强制指定响应体编码，如 "gbk" */
    charset?: string;
    /** 最大重定向次数，默认 5 */
    follow_max?: number;
}

/** 响应对象（脚本里 `resp` 的形态） */
export interface ILxResponse {
    /** HTTP 状态码 */
    statusCode: number;
    /** HTTP 状态描述 */
    statusMessage: string;
    /** 响应头（键统一小写） */
    headers: Record<string, string>;
    /** 响应体：默认已解码的字符串；`binary: true` 时为 Buffer */
    body: string | Buffer;
    /** 响应体字节数 */
    bytes: number;
    /** 原始字节，脚本可自行处理 */
    raw: Buffer;
}

/** 回调签名 */
export type LxRequestCallback = (error: Error | null, response?: ILxResponse) => void;

/** `lx.request` 函数签名 */
export type LxRequestFn = (url: string, options: ILxRequestOptions, callback: LxRequestCallback) => void;

/** 桥接参数 */
export interface IRequestBridgeOptions {
    /** 日志器 */
    logger?: {
        info(message: string, extra?: unknown): void;
        warn(message: string, extra?: unknown): void;
        error(message: string, error?: unknown): void;
    };
    /** 默认超时，默认 15000ms */
    defaultTimeoutMs?: number;
    /** 是否开启 URL 白名单校验，默认 true（对应错误码 WJ-1008） */
    validateUrl?: boolean;
    /** 额外的 User-Agent 兜底（脚本没设时使用） */
    defaultUserAgent?: string;
    /**
   * 代理配置。
   *
   * **默认 `false`（直连），刻意忽略 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量。**
   * 原因（T01 spike 实测踩到）：axios 会默认读取这两个环境变量，
   * 而 Node 内置 `fetch` 不会。本机一旦开了 Clash 之类的代理（实测
   * `HTTP_PROXY=http://127.0.0.1:28611`），同一 URL 会出现
   * 「fetch 200、axios 400 / 重定向循环」的诡异差异 —— 且**只在部分机器上复现**，
   * 极难排查。
   *
   * T07 请把这里接到应用自己的代理设置（设置页 `Network` → `https-proxy-agent`），
   * 不要依赖环境变量，否则行为会随用户机器漂移。
   */
    proxy?: false | { protocol?: string; host: string; port: number };
}

/** 错误码：URL 被白名单拦截 */
export const WJ_ERROR_WHITELIST = "WJ-1008";
/** 错误码：lx.request 失败 */
export const WJ_ERROR_REQUEST_FAILED = "WJ-1007";

/** 带错误码的桥接错误 */
export class LxRequestError extends Error {
    public readonly code: string;
    public readonly detail?: string;

    public constructor(code: string, message: string, detail?: string) {
        super(message);
        this.name = "LxRequestError";
        this.code = code;
        this.detail = detail;
    }
}

/** 常见的私有网段 / 本地地址前缀 */
const PRIVATE_HOST_PATTERNS: RegExp[] = [
    /^localhost$/i,
    /^127\./,
    /^0\.0\.0\.0$/,
    /^10\./,
    /^192\.168\./,
    /^172\.(1[6-9]|2\d|3[01])\./,
    /^169\.254\./,
    /^\[?::1\]?$/,
];

/**
 * 校验 URL 是否允许脚本访问。
 *
 * 拦截：非 http/https、file:、localhost、127/8、0.0.0.0、10/8、192.168/16、
 * 172.16/12、169.254/16（云元数据）、::1。
 *
 * @param rawUrl 待校验 URL
 * @returns 是否放行
 */
export function validateUrl(rawUrl: string): boolean {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) {
        return false;
    }
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) === 0 && host.includes(".") === false && host !== "localhost") {
    // 单段主机名（内网机器名），一律拒绝
        return false;
    }
    for (const pattern of PRIVATE_HOST_PATTERNS) {
        if (pattern.test(host)) {
            return false;
        }
    }
    return true;
}

/**
 * 从 content-type 里提取 charset。
 *
 * @param contentType content-type 头
 * @returns 规范化后的编码名，未声明时返回空串
 */
function charsetFromContentType(contentType: string | undefined): string {
    if (!contentType) {
        return "";
    }
    const match = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType);
    return match ? match[1].toLowerCase() : "";
}

/**
 * 把响应字节解码成字符串。
 *
 * 策略：
 * 1. 显式 charset（`options.charset` 或 content-type 声明）→ iconv-lite 解码；
 * 2. 无声明 → 先按 UTF-8 严格解码，失败再退回 GBK（豆瓣/部分 kg 接口）；
 * 3. 全部失败 → `utf-8` 宽松解码（替换字符），保证不抛错。
 *
 * @param buffer 响应字节
 * @param contentTypeOrCharset content-type 或直接给 charset
 * @returns 解码后的字符串
 */
export function decodeBody(buffer: Buffer, contentTypeOrCharset?: string): string {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return "";
    }
    let charset = "";
    if (contentTypeOrCharset) {
        const byHeader = charsetFromContentType(contentTypeOrCharset);
        charset = byHeader || contentTypeOrCharset.toLowerCase();
        // 只接受纯编码名，避免把整串 content-type 当编码名
        if (!/^[a-z0-9_-]+$/.test(charset)) {
            charset = "";
        }
    }
    if (charset && iconv.encodingExists(charset)) {
        return iconv.decode(buffer, charset);
    }
    // 无 charset 声明：先严格试 UTF-8
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
    /* 不是合法 UTF-8，继续尝试 GBK */
    }
    if (iconv.encodingExists("gbk")) {
        try {
            return iconv.decode(buffer, "gbk");
        } catch {
            /* 继续兜底 */
        }
    }
    return buffer.toString("utf-8");
}

/** 把 axios 的 headers 归一化成小写 key 的普通对象 */
function normalizeHeaders(headers: unknown): Record<string, string> {
    const result: Record<string, string> = {};
    if (!headers || typeof headers !== "object") {
        return result;
    }
    const source = headers as Record<string, unknown> & { toJSON?: () => Record<string, unknown> };
    const plain: Record<string, unknown> =
    typeof source.toJSON === "function" ? source.toJSON() : (source as Record<string, unknown>);
    for (const [key, value] of Object.entries(plain)) {
        if (value === undefined || value === null) {
            continue;
        }
        result[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    return result;
}

/** 把 formData 的普通对象转成 multipart 表单 */
function buildFormDataPayload(formData: Record<string, unknown>): FormData {
    const form = new FormData();
    for (const [key, value] of Object.entries(formData)) {
        if (value === undefined || value === null) {
            continue;
        }
        if (Buffer.isBuffer(value)) {
            form.append(key, new Blob([new Uint8Array(value)]), `${key}.bin`);
        } else if (Array.isArray(value)) {
            for (const item of value) {
                form.append(key, String(item));
            }
        } else {
            form.append(key, String(value));
        }
    }
    return form;
}

/** 把普通对象转成 urlencoded 字符串 */
function buildUrlEncoded(form: Record<string, unknown>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(form)) {
        if (value === undefined || value === null) {
            continue;
        }
        params.append(key, String(value));
    }
    return params.toString();
}

/**
 * `RequestBridge`（对齐 class-diagram.mermaid 的同名类）。
 *
 * 用法：
 * ```ts
 * const request = RequestBridge.create({ logger });
 * request("https://example.com/a.json", { method: "GET" }, (err, resp) => { ... });
 * ```
 */
export class RequestBridge {
    /**
   * 创建一个 `lx.request` 实现。
   *
   * @param options 桥接参数
   * @returns `lx.request` 函数
   */
    public static create(options: IRequestBridgeOptions = {}): LxRequestFn {
        const logger = options.logger;
        const defaultTimeoutMs = options.defaultTimeoutMs ?? 15000;
        const validate = options.validateUrl !== false;
        const defaultUserAgent = options.defaultUserAgent || "lx-music/2.0.0";
        // 默认直连：忽略 HTTP_PROXY / HTTPS_PROXY 环境变量（见 IRequestBridgeOptions.proxy 的说明）
        const proxyConfig = options.proxy === undefined ? false : options.proxy;

        return function request(
            url: string,
            requestOptions: ILxRequestOptions = {},
            callback: LxRequestCallback,
        ): void {
            let called = false;
            const safeOptions: ILxRequestOptions = requestOptions || {};

            /**
             * 取址上下文（R1-3）：**在发起请求这一刻**读取，之后即使同一脚本实例
             * 又进了另一条取址（预加载 A / 播放 B），也不会把两者的优先级串台。
             */
            const requestContext = getHostRequestContext();

            /** 保证：异步 + 只回调一次 */
            const done = (error: Error | null, response?: ILxResponse): void => {
                if (called) {
                    logger?.warn("lx.request 重复回调已忽略", { url });
                    return;
                }
                called = true;
                // 用 setImmediate 强制异步，避免脚本侧 Promise 构造未完成就被 settle
                setImmediate(() => {
                    try {
                        if (error) {
                            callback(error);
                        } else {
                            callback(null, response);
                        }
                    } catch (callbackError) {
                        logger?.error("lx.request 回调内部抛错", callbackError);
                    }
                });
            };

            if (typeof callback !== "function") {
                logger?.error("lx.request 缺少 callback", { url });
                return;
            }

            if (validate && !validateUrl(url)) {
                done(
                    new LxRequestError(WJ_ERROR_WHITELIST, `URL 被白名单拦截: ${String(url).slice(0, 120)}`, url),
                );
                return;
            }

            const method = (safeOptions.method || "GET").toUpperCase();
            const headers: Record<string, string> = { ...(safeOptions.headers || {}) };
            if (!Object.keys(headers).some((key) => key.toLowerCase() === "user-agent")) {
                headers["User-Agent"] = defaultUserAgent;
            }

            const config: AxiosRequestConfig = {
                url,
                method,
                headers,
                // 统一走 arraybuffer，由我们自己按 charset 解码，避免 axios 用 UTF-8 兜底导致 GBK 乱码
                responseType: "arraybuffer",
                timeout: typeof safeOptions.timeout === "number" && safeOptions.timeout > 0 ? safeOptions.timeout : defaultTimeoutMs,
                maxRedirects: typeof safeOptions.follow_max === "number" ? safeOptions.follow_max : 5,
                // 自己判断状态码，才能实现 allowErr 语义
                validateStatus: () => true,
                // 默认跟随 axios 的 gzip/deflate/br 解压
                decompress: true,
                // 显式指定代理策略，避免 axios 默认读 HTTP_PROXY 环境变量导致行为漂移
                proxy: proxyConfig,
            };

            if (safeOptions.form) {
                config.data = buildUrlEncoded(safeOptions.form);
                if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
                    headers["Content-Type"] = "application/x-www-form-urlencoded";
                }
            } else if (safeOptions.formData) {
                config.data = buildFormDataPayload(safeOptions.formData);
                // 让 axios / undici 自己带 boundary
                delete headers["Content-Type"];
                delete headers["content-type"];
            } else if (safeOptions.body !== undefined) {
                config.data = safeOptions.body;
            }

            // 同 host 串行 + 退避重试（§4.7b / T07 验收 3b）：
            // 上游前置 Cloudflare，并发/突发会 403/400，必须排队。
            //
            // R1-3：把取址上下文里的 signal / priority 真正传进队列 ——
            // 预加载以 low 入队，用户播放（high）到来时队列会 abort 在途 low，
            // axios 拿到同一个 queueSignal 立刻断开，锁随 finally 释放；
            // 已 abort 的外部 signal 在 enqueue 阶段就直接拒绝，不再排队。
            const host = getHostOf(url);
            void withHostLockAndRetry(
                host,
                async (queueSignal) => {
                    const response = await axios.request({
                        ...config,
                        // 队列信号 = 外部取消 + 抢占的统一出口
                        signal: queueSignal ?? requestContext?.signal,
                    });
                    return { status: response.status, response };
                },
                {
                    maxRetries: 2,
                    baseDelayMs: 1000,
                    retryOnStatus: [400, 403, 429],
                    priority: requestContext?.priority ?? "high",
                    signal: requestContext?.signal,
                },
            )
                .then(({ result: serialResult }) => {
                    const response = serialResult.response as AxiosResponse<ArrayBuffer | Buffer | string>;
                    const raw = Buffer.isBuffer(response.data)
                        ? response.data
                        : typeof response.data === "string"
                            ? Buffer.from(response.data, "utf-8")
                            : Buffer.from(response.data ?? new ArrayBuffer(0));

                    const normalizedHeaders = normalizeHeaders(response.headers);
                    const statusCode = response.status;

                    let body: string | Buffer;
                    if (safeOptions.binary) {
                        body = raw;
                    } else {
                        const charset =
              safeOptions.charset || normalizedHeaders["content-type"] || "";
                        body = decodeBody(raw, charset);
                    }

                    const result: ILxResponse = {
                        statusCode,
                        statusMessage: response.statusText || "",
                        headers: normalizedHeaders,
                        body,
                        bytes: raw.length,
                        raw,
                    };

                    if (statusCode >= 400 && !safeOptions.allowErr) {
                        const error = new LxRequestError(
                            WJ_ERROR_REQUEST_FAILED,
                            `请求失败: HTTP ${statusCode}`,
                            `${method} ${String(url).slice(0, 200)}`,
                        );
                        logger?.warn("lx.request 状态码 >= 400", { url, statusCode });
                        done(error);
                        return;
                    }

                    done(null, result);
                })
                .catch((error: unknown) => {
                    const message = error instanceof Error ? error.message : String(error);
                    const code = (error as { code?: string } | undefined)?.code;
                    logger?.warn("lx.request 网络异常（含退避重试后仍失败）", { url, message, code });
                    done(
                        new LxRequestError(
                            WJ_ERROR_REQUEST_FAILED,
                            `请求失败: ${message}`,
                            `${method} ${String(url).slice(0, 200)}${code ? ` (${code})` : ""}`,
                        ),
                    );
                });
        };
    }
}

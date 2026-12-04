/**
 * @file main/qq-api/client.ts
 * @description
 * QQ 音乐 API 子进程的 **HTTP 客户端**（P0-2b）：超时、重试与错误归一。
 *
 * ## 为什么需要这一层
 *
 * 子进程回包有三套「看起来都像失败」的形状（见 `docs/qqapi-routes.md`）：
 *
 * 1. `401 {code:401, message:"Login required"}` —— 未登录；
 * 2. `401 {code:401, kind:"auth-missing", errorKey:"auth.required", ...}` —— 新路由的未登录；
 * 3. `200 {response:{code:非0}}` —— **老路由失败也回 200**。
 *
 * 第 3 种由 `data.ts` 里的 normalize 判断（`response.code !== 0`），前两种在这里统一成
 * {@link NeedLoginError}。**401 不是参数错误**，上层绝不能把它当 4xx 输入错误处理。
 *
 * ## 重试策略（都只重试 1 次）
 *
 * | 情况 | 动作 |
 * | --- | --- |
 * | HTTP 429（二维码退避 / 限流） | 等 1s 重试一次；仍 429 抛 {@link QqApiError} |
 * | 连接失败 / 超时（子进程卡死、端口没起） | `manager.ensureRunning()` 重启一次再重试 |
 *
 * 子进程会**整卡死**（实测：长 QR 轮询后连 `/recommend/toplists` 都 25s 超时），
 * 所以「网络类失败 → 重启再试一次」不是优化，是必需项。
 */

import qqApiManager from "./manager";
import { syncTxSession } from "./session-bridge";

/** 单次请求超时（毫秒） */
export const QQ_REQUEST_TIMEOUT_MS = 10_000;

/** 429 重试前的等待（毫秒） */
export const QQ_RETRY_DELAY_MS = 1_000;

/** 需要登录（QQ 音乐会话缺失或失效）。上层应引导登录，而不是报错重试。 */
export class NeedLoginError extends Error {
    constructor(message = "QQ 音乐需要登录") {
        super(message);
        this.name = "NeedLoginError";
    }
}

/** 上游 / 传输层错误（含状态码与原始回包，方便排查） */
export class QqApiError extends Error {
    /** HTTP 状态码；0 表示根本没连上（连接失败 / 超时） */
    readonly status: number;

    /** 原始回包（解析后的 JSON；解析失败时是截断的文本） */
    readonly body: unknown;

    constructor(message: string, status = 0, body?: unknown) {
        super(message);
        this.name = "QqApiError";
        this.status = status;
        this.body = body;
    }
}

/** 单次调用可覆盖的选项 */
export interface IQqRequestOptions {
    /** 超时（默认 {@link QQ_REQUEST_TIMEOUT_MS}） */
    timeoutMs?: number;
    /** 429 是否重试（默认 true） */
    retryOnRateLimit?: boolean;
    /**
     * 是否在连接失败时重启子进程再试（默认 true）。
     *
     * 只有「探测 / 健康检查」这类不该触发重启的场景才传 false。
     */
    restartOnNetworkError?: boolean;
}

/** 查询参数（数字 / 字符串；undefined 与空串会被丢掉） */
export type QqQuery = Record<string, string | number | boolean | undefined | null>;

/** 等待若干毫秒 */
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 取 base URL；没有子进程就按需拉起一次。
 *
 * @returns `http://127.0.0.1:<port>`
 */
async function ensureBaseUrl(): Promise<string> {
    const existing = qqApiManager.getBaseUrl();
    if (existing) {
        return existing;
    }
    const info = await qqApiManager.ensureRunning();
    if (!info) {
        throw new QqApiError("QQ API 子进程不可用（启动失败）", 0);
    }
    return info.baseUrl;
}

/**
 * 拼完整 URL。
 *
 * @param baseUrl 子进程地址
 * @param pathname 以 `/` 开头的路径
 * @param query 查询串
 * @returns URL 对象
 */
function buildUrl(baseUrl: string, pathname: string, query?: QqQuery): URL {
    const url = new URL(pathname.startsWith("/") ? pathname : `/${pathname}`, baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
        if (value === undefined || value === null || value === "") {
            continue;
        }
        url.searchParams.set(key, String(value));
    }
    return url;
}

/**
 * 判断是否「传输层失败」（连不上 / 超时 / 被 abort）。
 *
 * `fetch` 把这些都包成 `TypeError: fetch failed`（cause 里有 `ECONNREFUSED`）或
 * `AbortError`，所以要连 message / name / cause.code 一起看。
 *
 * @param error 捕获到的异常
 * @returns 是否值得重启子进程重试
 */
function isNetworkFailure(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    if (error.name === "AbortError" || /aborted/i.test(error.message)) {
        return true;
    }
    const cause = (error as { cause?: { code?: string } }).cause;
    if (cause?.code && /^(ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND)$/.test(cause.code)) {
        return true;
    }
    return /fetch failed|socket hang up|network/i.test(error.message);
}

/**
 * 发一次请求（不含重试逻辑）。
 *
 * @param method 方法
 * @param url 完整地址
 * @param payload POST body（GET 时忽略）
 * @param timeoutMs 超时
 * @returns 解析后的 JSON
 */
async function fetchOnce(
    method: "GET" | "POST",
    url: URL,
    payload: unknown,
    timeoutMs: number,
    sessionToken: string,
): Promise<{ status: number; body: unknown; rawText: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    /**
     * 会话 token 走 `x-qq-session` 头。
     *
     * 上游三种带法（header / `?cookie=` / Cookie）等价，header 最安全：
     * 查询串会进访问日志，Cookie 又要按域拼，主进程里没有 cookie jar。
     */
    const headers: Record<string, string> = {
        ...(sessionToken ? { "x-qq-session": sessionToken } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
    };
    try {
        const response = await fetch(url, {
            method,
            signal: controller.signal,
            headers,
            ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
        });
        const rawText = await response.text();
        let body: unknown = rawText;
        try {
            body = rawText ? JSON.parse(rawText) : null;
        } catch {
            // 非 JSON（例如子进程挂了返回纯文本）：保留原文，交给上层判断
        }
        return { status: response.status, body, rawText };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 统一的请求入口（含重试与错误归一）。
 *
 * @param method 方法
 * @param pathname 路径
 * @param payload GET 用查询串、POST 用 body
 * @param options 选项
 * @returns 解析后的 JSON（**原始结构**，字段归一交给 `data.ts`）
 */
async function request<T>(
    method: "GET" | "POST",
    pathname: string,
    payload: QqQuery | unknown,
    options: IQqRequestOptions = {},
): Promise<T> {
    const timeoutMs = options.timeoutMs ?? QQ_REQUEST_TIMEOUT_MS;
    const retryOnRateLimit = options.retryOnRateLimit !== false;
    const restartOnNetworkError = options.restartOnNetworkError !== false;

    let rateLimitRetried = false;
    let restartRetried = false;
    /** 401 时尝试过一次「把 MD 登录态同步给子进程」 */
    let sessionSynced = false;

    // 最多 4 轮：原请求 + 429 重试 + 重启重试 + 登录态同步重试
    for (let attempt = 0; attempt < 4; attempt++) {
        const baseUrl = await ensureBaseUrl();
        const url = method === "GET"
            ? buildUrl(baseUrl, pathname, payload as QqQuery)
            : buildUrl(baseUrl, pathname);

        try {
            const { status, body } = await fetchOnce(method, url, payload, timeoutMs, qqApiManager.getSessionToken());

            // 401 / {code:401}：未登录。两种形状都要认。
            const code = typeof body === "object" && body !== null ? Number((body as { code?: unknown }).code) : NaN;
            if (status === 401 || code === 401) {
                /**
                 * 先别急着报「需要登录」：很可能是 MD 刚登录、子进程还没拿到会话。
                 * 这里强制同步一次（读 MD 凭证 → 注入 → 拿 token），同步成功就重试；
                 * 同步失败再抛 {@link NeedLoginError}，让数据层回「空页 + needLogin」。
                 */
                if (!sessionSynced) {
                    sessionSynced = true;
                    const ok = await syncTxSession({ force: true });
                    if (ok && qqApiManager.hasSession()) {
                        continue;
                    }
                }
                throw new NeedLoginError(
                    typeof body === "object" && body !== null && typeof (body as { message?: unknown }).message === "string"
                        ? String((body as { message: string }).message)
                        : "QQ 音乐需要登录",
                );
            }

            if (status === 429) {
                if (retryOnRateLimit && !rateLimitRetried) {
                    rateLimitRetried = true;
                    await delay(QQ_RETRY_DELAY_MS);
                    continue;
                }
                throw new QqApiError(`QQ API 限流（429）：${pathname}`, status, body);
            }

            if (status >= 400) {
                throw new QqApiError(
                    `QQ API 请求失败（${status}）：${pathname}`,
                    status,
                    body,
                );
            }

            return body as T;
        } catch (error) {
            // 已经归一过的错误直接抛出，不要被下面的「网络失败」逻辑吞掉。
            if (error instanceof NeedLoginError || error instanceof QqApiError) {
                throw error;
            }
            if (restartOnNetworkError && !restartRetried && isNetworkFailure(error)) {
                restartRetried = true;
                const info = await qqApiManager.ensureRunning();
                if (info) {
                    continue;
                }
            }
            throw new QqApiError(
                `QQ API 请求异常：${pathname}（${error instanceof Error ? error.message : String(error)}）`,
                0,
                undefined,
            );
        }
    }

    throw new QqApiError(`QQ API 请求失败（重试已用尽）：${pathname}`, 0);
}

/**
 * GET。
 *
 * @param pathname 路径（`/recommend/toplists`）
 * @param query 查询串
 * @param options 选项
 * @returns 原始 JSON
 */
export function qqGet<T = unknown>(pathname: string, query?: QqQuery, options?: IQqRequestOptions): Promise<T> {
    return request<T>("GET", pathname, query ?? {}, options);
}

/**
 * POST（JSON body）。
 *
 * @param pathname 路径（`/song/batch`）
 * @param body body
 * @param options 选项
 * @returns 原始 JSON
 */
export function qqPost<T = unknown>(pathname: string, body?: unknown, options?: IQqRequestOptions): Promise<T> {
    return request<T>("POST", pathname, body ?? {}, options);
}

/**
 * 当前 base URL（未启动时为空串）。
 *
 * @returns base URL
 */
export function getBaseUrl(): string {
    return qqApiManager.getBaseUrl();
}
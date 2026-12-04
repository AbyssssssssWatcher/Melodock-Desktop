/**
 * @file src/main/remote-api/http-fetch.ts
 * @description
 * 注入给第三方包的**出网实现**（汽水要 `fetch`，波点要 `requestFactory`）。
 *
 * ## 为什么不用全局 `fetch`
 *
 * 1. **代理**：`platform-http` 的代理策略是「只认设置页里配的代理，绝不读环境变量」
 *    （`proxy: false` 是默认值）。Node 内置 `fetch`（undici）**不吃** `agent`，
 *    一旦接上就是「主进程直连、解析链路走代理」的两套网络行为；
 * 2. **cookie 隔离**：这两个包自己管理账号头（ticket-guard / token），绝不能
 *    让出网层再叠一层 Cookie。用 `node:https` 裸发就天然没有 cookie jar，
 *    等价于 `credentials: 'omit'`；
 * 3. **可控的错误文本**：包会把 fetch 的异常原样包进自己的错误里，而 `fetch`
 *    的默认异常是 `TypeError: fetch failed` + `cause`（里面可能有完整 URL，
 *    汽水的 ticket-guard URL 带凭证片段）。这里抛的错**永远是固定文案**，
 *    不带 URL、不带 query。
 *
 * ## 代理口径
 *
 * 直接复用 `getPlatformHttpConfig().proxy`：设置页配了就走代理，没配就直连
 * （**不读** `HTTP_PROXY` 环境变量，与 `platform-http` 保持一致）。
 * 只对 `https:` 目标生效（`https-proxy-agent`）；`http:` 目标直连 ——
 * 三家平台的接口全是 https，这一条只是防御。
 *
 * ## 重定向
 *
 * **不跟随**。三家的接口调用都是直连端点；出现 3xx 说明地址变了，
 * 跟过去反而可能把 `Authorization` 类头带到别的域。调用方按 `ok === false` 处理。
 */

import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";

import { HttpsProxyAgent } from "https-proxy-agent";

import { getPlatformHttpConfig } from "@shared/platform-http/main";

/** 代理配置（与 `platform-http` 的 `ProxyConfig` 同形；这里单独声明避免耦合内部类型） */
export type BridgeProxyConfig =
    | false
    | {
          protocol?: string;
          host: string;
          port: number;
          auth?: { username: string; password: string };
      };

/** 响应体上限（8 MiB，与波点包自己的上限一致） */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** 默认超时（调用方通常自己带 `AbortSignal.timeout`） */
const DEFAULT_TIMEOUT_MS = 30_000;

/** fetch 的 init（只声明三家实际用到的字段） */
export interface IBridgeFetchInit {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    /** 只支持 `"error"` / `"manual"` 语义（都不跟随）；`"follow"` 同样按不跟随处理 */
    redirect?: "follow" | "error" | "manual";
    signal?: AbortSignal;
}

/** fetch 响应（只实现三家实际用的成员） */
export interface IBridgeFetchResponse {
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    /** 最终请求的地址（**不跟随重定向**，所以恒等于入参） */
    readonly url: string;
    readonly headers: { get(name: string): string | null };
    text(): Promise<string>;
    json(): Promise<unknown>;
    arrayBuffer(): Promise<ArrayBuffer>;
}

/** fetch 形态的出网函数 */
export type BridgeFetch = (
    url: string,
    init?: IBridgeFetchInit,
) => Promise<IBridgeFetchResponse>;

/**
 * 波点包的 `requestFactory` 契约（**只声明它真的会调的方法**）。
 *
 * 包会：`requestFactory({url, method}, onResponse)` → `request.on('error')`
 * → `request.setHeader(...)` → `request.end(body)`。
 */
export interface IBridgeRawRequest extends EventEmitter {
    setHeader(name: string, value: string): void;
    end(body?: string): void;
    destroy?(): void;
    abort?(): void;
}

/** 波点包的响应契约 */
export interface IBridgeRawResponse extends EventEmitter {
    statusCode: number;
    headers: Record<string, string | string[] | undefined>;
}

/** 波点包的 requestFactory 形态 */
export type BridgeRequestFactory = (
    init: { url: string; method: string },
    onResponse: (response: IBridgeRawResponse) => void,
) => IBridgeRawRequest;

/** 构造参数 */
export interface IBridgeHttpOptions {
    /**
     * 解析代理（默认读 `platform-http` 的全局配置）。
     *
     * 抽成函数是为了单测能塞 `false`（直连）而不去动全局配置。
     */
    resolveProxy?: () => BridgeProxyConfig;
    /** 默认超时（ms） */
    timeoutMs?: number;
    /** 响应体上限（字节） */
    maxBodyBytes?: number;
}

/** 一次裸请求的结果 */
interface IRawResult {
    status: number;
    statusText: string;
    headers: Record<string, string | string[] | undefined>;
    buffer: Buffer;
}

/** 代理 agent 缓存（同一个代理串复用同一个 agent，避免每次请求都新建连接池） */
const agentCache = new Map<string, HttpsProxyAgent<string>>();

/**
 * 把代理配置拼成 agent URL。
 *
 * @param proxy 代理配置
 * @returns URL 串；无需代理时返回 null
 */
function proxyUrlOf(proxy: BridgeProxyConfig): string | null {
    if (!proxy || typeof proxy !== "object" || !proxy.host || !proxy.port) {
        return null;
    }
    const protocol = proxy.protocol ?? "http:";
    const normalized = protocol.endsWith(":") ? protocol : `${protocol}:`;
    const auth = proxy.auth
        ? `${encodeURIComponent(proxy.auth.username)}:${encodeURIComponent(proxy.auth.password)}@`
        : "";
    return `${normalized}//${auth}${proxy.host}:${proxy.port}`;
}

/**
 * 按目标协议与代理配置取 agent。
 *
 * @param target 目标 URL
 * @param proxy 代理配置
 * @returns agent；直连时 undefined
 */
function agentFor(target: URL, proxy: BridgeProxyConfig): HttpsProxyAgent<string> | undefined {
    // 只有 https 目标走 CONNECT 隧道；http 目标直连（三家接口全是 https）
    if (target.protocol !== "https:") {
        return undefined;
    }
    const proxyUrl = proxyUrlOf(proxy);
    if (!proxyUrl) {
        return undefined;
    }
    const cached = agentCache.get(proxyUrl);
    if (cached) {
        return cached;
    }
    const created = new HttpsProxyAgent<string>(proxyUrl);
    agentCache.set(proxyUrl, created);
    return created;
}

/**
 * 发一次裸 HTTP 请求（**不跟随重定向**，错误文案固定）。
 *
 * @param target 目标地址
 * @param init 请求参数
 * @param proxy 代理配置
 * @param timeoutMs 超时
 * @param maxBodyBytes 响应体上限
 * @returns 原始响应
 */
function sendOnce(
    target: URL,
    init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
    proxy: BridgeProxyConfig,
    timeoutMs: number,
    maxBodyBytes: number,
): Promise<IRawResult> {
    return new Promise<IRawResult>((resolve, reject) => {
        const transport = target.protocol === "http:" ? http : https;
        const agent = agentFor(target, proxy);

        let settled = false;
        let timer: NodeJS.Timeout | null = null;
        let onAbort: (() => void) | null = null;

        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            if (onAbort && init.signal) {
                init.signal.removeEventListener("abort", onAbort);
                onAbort = null;
            }
        };

        const finish = (error: Error | null, result?: IRawResult) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            if (error) {
                reject(error);
                return;
            }
            resolve(result as IRawResult);
        };

        // ⚠️ 错误文案一律固定：绝不把 target.href 拼进来（可能带凭证查询参数）
        const request = transport.request(
            target,
            {
                method: init.method,
                headers: init.headers,
                ...(agent ? { agent } : {}),
            },
            (response) => {
                const chunks: Buffer[] = [];
                let size = 0;
                response.on("data", (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > maxBodyBytes) {
                        request.destroy();
                        finish(new Error("remote-api response exceeded the size limit"));
                        return;
                    }
                    chunks.push(Buffer.from(chunk));
                });
                response.on("error", () => {
                    finish(new Error("remote-api response was interrupted"));
                });
                response.on("end", () => {
                    finish(null, {
                        status: response.statusCode ?? 0,
                        statusText: response.statusMessage ?? "",
                        headers: response.headers,
                        buffer: Buffer.concat(chunks),
                    });
                });
            },
        );

        request.on("error", () => {
            finish(new Error("remote-api request failed"));
        });

        if (init.signal) {
            if (init.signal.aborted) {
                request.destroy();
                finish(new Error("remote-api request aborted"));
                return;
            }
            onAbort = () => {
                request.destroy();
                finish(new Error("remote-api request aborted"));
            };
            init.signal.addEventListener("abort", onAbort, { once: true });
        }

        if (timeoutMs > 0) {
            timer = setTimeout(() => {
                request.destroy();
                finish(new Error("remote-api request timed out"));
            }, timeoutMs);
            // 不要让这个定时器把进程钉住
            timer.unref?.();
        }

        if (init.body !== undefined) {
            request.write(init.body);
        }
        request.end();
    });
}

/**
 * 把裸响应包成 fetch 形态。
 *
 * @param raw 裸响应
 * @param url 请求地址
 * @returns fetch 响应
 */
function toFetchResponse(raw: IRawResult, url: string): IBridgeFetchResponse {
    const lookup = new Map<string, string>();
    for (const [key, value] of Object.entries(raw.headers)) {
        if (value === undefined) {
            continue;
        }
        lookup.set(key.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
    }

    return {
        ok: raw.status >= 200 && raw.status < 300,
        status: raw.status,
        statusText: raw.statusText,
        url,
        headers: {
            get(name: string): string | null {
                return lookup.get(String(name).toLowerCase()) ?? null;
            },
        },
        text: async () => raw.buffer.toString("utf8"),
        json: async () => JSON.parse(raw.buffer.toString("utf8")) as unknown,
        arrayBuffer: async () => Uint8Array.from(raw.buffer).buffer as ArrayBuffer,
    };
}

/**
 * 创建一个注入给汽水的 `fetch`。
 *
 * 语义上等价于 `credentials: 'omit'`：裸 `node:https` 没有 cookie jar，
 * 平台的 `Set-Cookie` 也不会被记住（账号完全由包自己的请求头携带）。
 *
 * @param options 构造参数
 * @returns fetch 形态的出网函数
 */
export function createBridgeFetch(options: IBridgeHttpOptions = {}): BridgeFetch {
    const resolveProxy = options.resolveProxy ?? (() => getPlatformHttpConfig().proxy ?? false);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;

    return async (url, init = {}) => {
        let target: URL;
        try {
            target = new URL(url);
        } catch {
            // 非法地址：固定文案（不回显入参）
            throw new Error("remote-api rejected an invalid request address");
        }

        const raw = await sendOnce(
            target,
            {
                method: (init.method ?? "GET").toUpperCase(),
                headers: { ...(init.headers ?? {}) },
                body: init.body,
                signal: init.signal,
            },
            resolveProxy(),
            timeoutMs,
            maxBodyBytes,
        );

        return toFetchResponse(raw, url);
    };
}

/**
 * 创建一个注入给波点的 `requestFactory`。
 *
 * ## Content-Length 为什么要自己补
 *
 * 波点的 `requestJson` **只在没有 `requestFactory` 时**才 `setHeader('Content-Length')`
 * （源码注释：Electron 的 `net.request` 自己算）。我们用 `node:https`，
 * 不补的话 Node 会改用 `Transfer-Encoding: chunked`，波点的网关不接受。
 * 所以这里包一层 `end()`：第一个非空 body 进来时补上 `Content-Length`。
 *
 * @param options 构造参数
 * @returns requestFactory
 */
export function createBridgeRequestFactory(
    options: IBridgeHttpOptions = {},
): BridgeRequestFactory {
    const resolveProxy = options.resolveProxy ?? (() => getPlatformHttpConfig().proxy ?? false);

    return (init, onResponse) => {
        const target = new URL(init.url);
        const transport = target.protocol === "http:" ? http : https;
        const agent = agentFor(target, resolveProxy());

        const request = transport.request(
            target,
            {
                method: init.method || "GET",
                ...(agent ? { agent } : {}),
            },
            (response) => {
                onResponse(response as unknown as IBridgeRawResponse);
            },
        );

        const originalEnd = request.end.bind(request);
        // 包只在这里补一次 Content-Length（见上面的说明）
        request.end = ((body?: string | (() => void), encoding?: unknown, callback?: () => void) => {
            if (typeof body === "string" && !request.hasHeader("content-length")) {
                request.setHeader("content-length", String(Buffer.byteLength(body)));
            }
            // 透传给原生 end（三种重载都覆盖）
            return (originalEnd as (...args: unknown[]) => http.ClientRequest)(
                ...((typeof body === "string"
                    ? [body, encoding, callback]
                    : body === undefined
                      ? []
                      : [body]) as unknown[]),
            );
        }) as typeof request.end;

        return request as unknown as IBridgeRawRequest;
    };
}

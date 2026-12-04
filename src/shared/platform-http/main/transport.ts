/**
 * @file platform-http/main/transport.ts
 * @description
 * 传输层（唯一直接用 axios 的地方之一，ARCHITECTURE §1595）。
 *
 * 为什么用 axios 而不是 `fetch`：
 * - 设置页的代理配置（`network.proxy.*`）要生效，而 Node 内置 `fetch` **不支持** agent；
 * - axios 提供 `proxy` 选项，且可以用 `proxy: false` **显式关掉环境变量代理**。
 *
 * ⚠️ **必须永远显式传 `proxy`**：本机常见 `HTTP_PROXY` 指向 Clash，
 * axios 默认读它、`fetch` 不读 —— 同一 URL 会出现「fetch 200 / axios 400」的诡异现象
 * （T01 在 `request-bridge.ts` 踩过，见报告 N11）。
 *
 * 传输层被抽成 `HttpTransport` 函数，是为了让「重试 / 去重 / comm 补全 / verdict」
 * 这些编排逻辑可以在单测里用假传输验证，不必打真实网络。
 */

import axios, { type AxiosRequestConfig } from "axios";
import { decodeBody } from "./charset";

/** 代理配置（`false` = 直连，**绝不**回落到环境变量） */
export type ProxyConfig =
    | false
    | {
        protocol?: string;
        host: string;
        port: number;
        auth?: { username: string; password: string };
    };

/** 一次传输请求 */
export interface ITransportRequest {
    url: string;
    method: "GET" | "POST";
    headers: Record<string, string>;
    /** 已序列化好的请求体（GET 时为 undefined） */
    body?: string;
    timeoutMs: number;
    /** 代理策略（必传，不允许 undefined） */
    proxy: ProxyConfig;
    /**
     * 重定向上限。
     *
     * - 不传：沿用 axios 默认（5 跳，自动跟随，**中间跳的 Set-Cookie 拿不到**）；
     * - `0`：完全不跟随，交给调用方自己循环（QQ 音乐扫码登录必须这样，
     *   否则沿途 `qqmusic_key` 会被 axios 吞掉）。
     */
    maxRedirects?: number;
}

/** 一次传输响应（**总是返回**，不因 4xx/5xx 抛错） */
export interface ITransportResponse {
    status: number;
    statusText?: string;
    headers: Record<string, string>;
    buffer: Buffer;
    /**
     * 原始 `Set-Cookie` 列表（**保持每条独立**）。
     *
     * 为什么不复用 `headers["set-cookie"]`：Node 适配器给的是数组，
     * 上面那段合并逻辑会 join 成 `"a=1; Path=/, b=2; Path=/"`，
     * 而 cookie 属性里本身就可能有逗号（`Expires=Wed, 21 Oct 2026 ...`），
     * join 之后再也切不回来。扫码登录要靠它拿 `MUSIC_U` / `qqmusic_key`，
     * 拆错一个字节就等于登录失败，所以这里单独保留数组。
     */
    setCookie?: string[];
    /**
     * 跟随重定向之后的最终地址（没有重定向时等于请求地址）。
     *
     * 短链展开就靠它：`c6.y.qq.com/base/fcgi-bin/u?__=xxx` 会 302 到
     * 带 `id=` 的完整链接，调用方拿到这个字段才能继续解析。
     */
    finalUrl?: string;
}

/** 传输实现 */
export type HttpTransport = (request: ITransportRequest) => Promise<ITransportResponse>;

/**
 * 默认传输实现（axios）。
 *
 * 要点：
 * - `responseType: "arraybuffer"`：自己按 charset 解码，避免 axios 用 UTF-8 兜底把 GBK 解坏；
 * - `validateStatus: () => true`：4xx/5xx 不抛错，交给上层按 status 决定是否重试；
 * - `proxy`：显式传入（`false` 时 axios 会忽略 `HTTP_PROXY`/`HTTPS_PROXY`）。
 *
 * @param request 传输请求
 */
export const axiosTransport: HttpTransport = async (request) => {
    const config: AxiosRequestConfig = {
        url: request.url,
        method: request.method,
        headers: request.headers,
        data: request.body,
        responseType: "arraybuffer",
        timeout: request.timeoutMs,
        // 默认 5 跳自动跟随；扫码登录传 0 自己跟（要逐跳收 Set-Cookie）
        maxRedirects: request.maxRedirects ?? 5,
        decompress: true,
        validateStatus: () => true,
        // 显式代理策略：false = 直连（忽略环境变量）
        proxy: request.proxy,
    };
    const response = await axios.request(config);
    const rawHeaders = response.headers ?? {};
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    // set-cookie 单独收一份原始数组（见 ITransportResponse.setCookie 的说明）
    const rawSetCookie = (rawHeaders as Record<string, unknown>)["set-cookie"];
    const setCookie: string[] = Array.isArray(rawSetCookie)
        ? rawSetCookie.map((item) => String(item))
        : rawSetCookie
            ? [String(rawSetCookie)]
            : [];
    // Node 适配器把真正请求到的地址放在 request.res.responseUrl 上
    const redirectUrl = (response.request as { res?: { responseUrl?: string } } | undefined)?.res
        ?.responseUrl;
    return {
        status: Number(response.status) || 0,
        statusText: response.statusText,
        headers,
        setCookie,
        buffer: Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data ?? ""),
        finalUrl: redirectUrl || request.url,
    };
};

/**
 * 把传输响应解成文本（含 charset 探测）。
 *
 * @param response 传输响应
 */
export function textOf(response: ITransportResponse): { text: string; charset: string } {
    return decodeBody(response.buffer, response.headers["content-type"]);
}

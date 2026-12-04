/**
 * @file media-probe/main/index.ts
 * @description
 * 流探测（ARCHITECTURE §3.13.2）：判断一个播放地址**真的能拉流**，而不只是"URL 非空"。
 *
 * ## 为什么不能用 HEAD
 * 实测反例（HelloWorld 音源 tx 分支）：`HEAD` 返回 `200` + `content-type: audio/mpeg`，
 * 但 `GET + Range: bytes=0-1023` 返回 **404**。只信 HEAD 就会判"成功"，
 * 播放器随后拿到一个拉不出数据的地址 —— 表现为「按了播放没反应 / 有画面没声音」，
 * 属最难排查的一类 bug（D-27）。**本文件里不出现 `method: "HEAD"`，这是验收断言。**
 *
 * ## 判据（§3.13.2）
 * | 项 | 要求 |
 * | --- | --- |
 * | 方法 | **GET + `Range: bytes=0-1`**，读到首字节立刻 `destroy()` |
 * | 状态码 | `206` 通过；`200` 仅在实读到 >0 字节时通过；4xx/5xx 失败 |
 * | 长度 | `content-length > 0`（缺失时以实读字节数为准） |
 * | 类型 | `audio/*` 或 `application/octet-stream`；`text/html` 等一律失败 |
 * | 超时 | 3s（`playMusic.probeTimeoutMs`）→ `WJ-1012` |
 *
 * ## 为什么直接依赖 node:http 而不复用 axios
 * 1. CS 规则限定「只有 `platform-http` 与 `lx-runtime/request-bridge` 可以依赖 axios」，
 *    `media-probe` 是独立模块，不能开第三条 axios 路径。
 * 2. 更关键：**axios 会读 `HTTP_PROXY` 环境变量**（§4.7a 的坑），CDN 直连不该悄悄走代理。
 *    `node:http` 天然不读环境变量，行为可预期。
 */
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { getProbeCache } from "./cache";
import { parseAudioHeader, withBitrate, type IAudioFormat } from "./audio-format";

export { ProbeCache, clearProbeCache } from "./cache";
export { getProbeCache };
export { isBlockedExt, isUnplayableUrl, getUrlExtension, BLOCKED_EXTENSIONS } from "./suffix-guard";
export type { ISuffixGuardResult, BlockedExtReason } from "./suffix-guard";
export { parseAudioHeader, withBitrate } from "./audio-format";
export type { IAudioFormat } from "./audio-format";

/** 探测结论 */
export type ProbeVerdict =
    /** 通过 */
    | "ok"
    /** 4xx/5xx 或非 206/200 */
    | "badStatus"
    /** 状态码对但没有任何字节 */
    | "emptyBody"
    /** 超时（WJ-1012） */
    | "timeout"
    /** 网络层失败 */
    | "network"
    /** content-type 不是音视频（典型：text/html 错误页） */
    | "badContentType";

/** 探测选项 */
export interface IProbeOptions {
    /** 超时毫秒，默认 3000（`playMusic.probeTimeoutMs`） */
    timeoutMs?: number;
    /** 取消信号（预加载取消用，§3.14） */
    signal?: AbortSignal;
    /** 跳过缓存（单条重试 / 单测） */
    skipCache?: boolean;
    /**
     * 额外收集多少字节用于解析容器头（0 = 不解析）。
     *
     * 传 65536 即可覆盖 FLAC / MP3 / OGG / 大部分 MP4；
     * 与探测共用**同一次请求**，不额外发请求。
     */
    collectBytes?: number;
    /** 注入的传输层（单测 mock；正式路径不要传） */
    transport?: IProbeTransport;
}

/** 探测结果 */
export interface IProbeResult {
    /** 是否可播 */
    ok: boolean;
    /** 实测 HTTP 状态码 */
    status?: number;
    /** 响应 content-type（小写，已去掉 charset） */
    contentType?: string;
    /** content-length（字节）；缺失为 undefined。206 时这是**分片长度**，不是文件总长 */
    contentLength?: number;
    /** 文件总字节数（从 `content-range` 的 `/N` 里取，或 200 时的 content-length） */
    totalLength?: number;
    /** 实读字节数 */
    readBytes?: number;
    /** 探测通过时间（写进解析缓存，UI 可显示"已验证"） */
    verifiedAt?: number;
    /**
     * 从容器头读出的**真实**编码参数。
     *
     * 这是「档位标签」唯一的可信来源：平台标称的母带/无损只是商品名，
     * 只有容器头里写的采样率/位深是真的。读不出来时为 undefined。
     */
    format?: IAudioFormat;
    /** 是否来自探测缓存 */
    fromCache: boolean;
    /** 结论 */
    verdict: ProbeVerdict;
    /** 失败补充说明（日志 / attempts 展示用） */
    detail?: string;
}

/** 一次物理探测的原始结果 */
export interface IRawProbeResponse {
    status: number;
    contentType: string;
    contentLength?: number;
    totalLength?: number;
    readBytes: number;
    timedOut: boolean;
    error?: string;
    /** 收集到的头部字节（`collectBytes > 0` 时才有） */
    headBytes?: Buffer;
}

/**
 * 物理探测抽象层。
 *
 * 抽出这一层是为了让单测能构造「206 / 200 / 404 / timeout / text-html」五种响应，
 * 不必起本地服务器 —— T07 验收 14 的 6 个用例全靠它。
 */
export interface IProbeTransport {
    /**
     * 发起一次 GET + Range 探测。
     *
     * @param url 地址
     * @param timeoutMs 超时
     * @param signal 取消信号
     * @param collectBytes 需要收集的头部字节数（0 = 读到首字节即断）
     * @returns 原始响应
     */
    fetchRange(
        url: string,
        timeoutMs: number,
        signal?: AbortSignal,
        collectBytes?: number,
    ): Promise<IRawProbeResponse>;
}

/** 允许的 content-type 前缀 */
const ALLOWED_CONTENT_TYPE_PREFIXES = ["audio/", "application/octet-stream"];

/**
 * 判断 content-type 是否可播。
 *
 * @param contentType 响应头
 * @returns 是否可接受（缺失时放行，由长度/字节兜底）
 */
export function isPlayableContentType(contentType: string): boolean {
    const value = String(contentType ?? "")
        .toLowerCase()
        .split(";")[0]
        .trim();
    if (!value) {
        return true;
    }
    return ALLOWED_CONTENT_TYPE_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/**
 * 默认物理探测：`node:http(s)` GET + `Range: bytes=0-1`，读到首字节即断。
 */
export const nodeProbeTransport: IProbeTransport = {
    fetchRange(url, timeoutMs, signal, collectBytes = 0) {
        const goal = Math.max(0, collectBytes);
        return new Promise<IRawProbeResponse>((resolve) => {
            let settled = false;
            const finish = (payload: IRawProbeResponse): void => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(payload);
            };

            let parsed: URL;
            try {
                parsed = new URL(url);
            } catch {
                finish({ status: 0, contentType: "", readBytes: 0, timedOut: false, error: "URL 非法" });
                return;
            }
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                finish({ status: 0, contentType: "", readBytes: 0, timedOut: false, error: "仅支持 http/https" });
                return;
            }

            const client = parsed.protocol === "https:" ? https : http;
            const chunks: Buffer[] = [];
            const request = client.request(
                {
                    protocol: parsed.protocol,
                    hostname: parsed.hostname,
                    port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
                    path: `${parsed.pathname}${parsed.search}`,
                    method: "GET",
                    headers: {
                        // 只需前 2 字节即可证明链路真能出数据；要解析容器头时多取一些，
                        // 但反正还是同一次请求，不额外增加往返
                        Range: `bytes=0-${goal > 0 ? goal - 1 : 1}`,
                        "User-Agent":
                            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                            "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                        Accept: "*/*",
                        // 不压缩：压缩后无法判断真实字节，也没法解析容器头
                        "Accept-Encoding": "identity",
                    },
                    timeout: timeoutMs,
                },
                (response) => {
                    const contentType = String(response.headers["content-type"] ?? "");
                    const lengthHeader = response.headers["content-length"];
                    const contentLength = lengthHeader === undefined ? undefined : Number(lengthHeader);
                    // 206 时 content-length 只是分片长度，文件总长在 content-range 的 `/N` 里
                    const rangeHeader = String(response.headers["content-range"] ?? "");
                    const totalMatch = /\/(\d+)\s*$/.exec(rangeHeader);
                    const totalLength = totalMatch ? Number(totalMatch[1]) : undefined;
                    let readBytes = 0;

                    const done = (timedOut: boolean, error?: string): void => {
                        response.destroy();
                        request.destroy();
                        finish({
                            status: response.statusCode ?? 0,
                            contentType,
                            contentLength,
                            totalLength,
                            readBytes,
                            timedOut,
                            error,
                            headBytes: goal > 0 && chunks.length ? Buffer.concat(chunks) : undefined,
                        });
                    };

                    response.on("data", (chunk: Buffer) => {
                        readBytes += chunk?.length ?? 0;
                        if (goal > 0) {
                            // 收集模式：攒够头部字节就停，绝不下整首
                            if (chunk?.length) {
                                chunks.push(chunk);
                            }
                            if (readBytes >= goal) {
                                done(false);
                            }
                            return;
                        }
                        if (readBytes > 0) {
                            // 读到首字节即判定可播，立刻断开；绝不整段下载
                            done(false);
                        }
                    });
                    response.on("end", () => done(false));
                    response.on("error", (error: Error) => done(false, error.message));
                },
            );

            request.on("timeout", () => {
                request.destroy();
                finish({ status: 0, contentType: "", readBytes: 0, timedOut: true, error: "timeout" });
            });
            request.on("error", (error: Error) => {
                finish({ status: 0, contentType: "", readBytes: 0, timedOut: false, error: error.message });
            });

            if (signal) {
                const abort = (): void => {
                    request.destroy();
                    finish({ status: 0, contentType: "", readBytes: 0, timedOut: false, error: "aborted" });
                };
                if (signal.aborted) {
                    abort();
                    return;
                }
                signal.addEventListener("abort", abort, { once: true });
            }
            request.end();
        });
    },
};

/**
 * 探测一个播放地址是否真的能拉流。
 *
 * **永不抛错**：所有失败都收敛成 `IProbeResult`。
 *
 * @param url 播放地址（调用方应已做过后缀拦截）
 * @param opts 选项
 * @returns 探测结果
 */
export async function probeMediaUrl(url: string, opts: IProbeOptions = {}): Promise<IProbeResult> {
    const target = String(url ?? "").trim();
    const timeoutMs = opts.timeoutMs ?? 3000;

    if (!target) {
        return { ok: false, verdict: "network", fromCache: false, detail: "url 为空" };
    }

    const cache = getProbeCache();
    const collectBytes = Math.max(0, opts.collectBytes ?? 0);

    if (!opts.skipCache) {
        const cached = cache.get(target);
        // 只信「够深」的缓存：之前可能有人只探了 2 字节（不解析容器头），
        // 那种结果没有 format，直接复用会让本次拿不到真实档位。
        if (cached && (collectBytes === 0 || cached.format)) {
            return cached;
        }
    }

    const transport = opts.transport ?? nodeProbeTransport;
    const raw = await transport.fetchRange(target, timeoutMs, opts.signal, collectBytes);

    if (raw.timedOut) {
        return {
            ok: false,
            status: raw.status || undefined,
            contentType: raw.contentType,
            contentLength: raw.contentLength,
            readBytes: raw.readBytes,
            verdict: "timeout",
            fromCache: false,
            detail: `探测超时（${timeoutMs}ms），错误码 WJ-1012`,
        };
    }

    if (raw.error && !raw.status) {
        return {
            ok: false,
            contentType: raw.contentType,
            contentLength: raw.contentLength,
            readBytes: 0,
            verdict: "network",
            fromCache: false,
            detail: raw.error,
        };
    }

    const status = raw.status;
    const contentType = String(raw.contentType ?? "")
        .toLowerCase()
        .split(";")[0]
        .trim();

    if (status >= 400 || status === 0) {
        return {
            ok: false,
            status,
            contentType,
            contentLength: raw.contentLength,
            readBytes: raw.readBytes,
            verdict: "badStatus",
            fromCache: false,
            detail: `HTTP ${status}`,
        };
    }

    if (!isPlayableContentType(contentType)) {
        return {
            ok: false,
            status,
            contentType,
            contentLength: raw.contentLength,
            readBytes: raw.readBytes,
            verdict: "badContentType",
            fromCache: false,
            detail: `content-type 不可播：${contentType}`,
        };
    }

    const lengthOk = typeof raw.contentLength === "number" ? raw.contentLength > 0 : true;
    const bytesOk = raw.readBytes > 0;

    if (status === 206) {
        if (!lengthOk && !bytesOk) {
            return {
                ok: false,
                status,
                contentType,
                contentLength: raw.contentLength,
                readBytes: 0,
                verdict: "emptyBody",
                fromCache: false,
                detail: "206 但长度与实读字节都为 0",
            };
        }
    } else if (status === 200) {
        // CDN 忽略 Range 时只能看实读字节
        if (!bytesOk) {
            return {
                ok: false,
                status,
                contentType,
                contentLength: raw.contentLength,
                readBytes: 0,
                verdict: "emptyBody",
                fromCache: false,
                detail: "200 但未读到任何字节",
            };
        }
    } else {
        return {
            ok: false,
            status,
            contentType,
            contentLength: raw.contentLength,
            readBytes: raw.readBytes,
            verdict: "badStatus",
            fromCache: false,
            detail: `非预期状态码：${status}`,
        };
    }

    const totalLength = raw.totalLength ?? raw.contentLength;
    // 顺手解析容器头：同一次请求里拿到的字节，不额外增加网络往返
    const parsed = raw.headBytes ? parseAudioHeader(raw.headBytes) : null;
    const result: IProbeResult = {
        ok: true,
        status,
        contentType,
        contentLength: raw.contentLength,
        totalLength,
        readBytes: raw.readBytes,
        verifiedAt: Date.now(),
        format: parsed ? withBitrate(parsed, totalLength) : undefined,
        verdict: "ok",
        fromCache: false,
    };
    // 成功结果一律入缓存（`transport` 注入不应改变缓存语义，单测用 `skipCache` 或 `clearProbeCache()` 隔离）
    cache.set(target, result);
    return result;
}

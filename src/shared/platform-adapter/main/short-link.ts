/**
 * @file platform-adapter/main/short-link.ts
 * @description
 * 短链展开（T11 验收 2 + T36 扩 kg）：把 `163cn.tv/xxx`、`c6.y.qq.com/base/fcgi-bin/u?__=xxx`、
 * `t1.kugou.com/xxx` 这类手机分享出来的短链，跟到最终的歌单/单曲页地址。
 *
 * ## 跳转来源（T36 补齐）
 * 短链服务不一定只给 302，H5 页常用前端手段跳转，所以每一跳按以下顺序找「下一个地址」：
 * 1. HTTP `3xx` 的 `Location` 头（最常见）
 * 2. `<link rel="canonical" href="...">`
 * 3. `<meta property="og:url" content="...">`
 * 4. `<meta http-equiv="refresh" content="0;url=...">`
 * 5. JS：`location.href = "..."` / `location.replace("...")`
 *
 * ## 三条实现纪律（不变）
 * 1. **只读必要信息**：3xx 只读 `Location`；只有非 3xx 才读 body（且截断到前 512KB）；
 * 2. **最多 3 跳，每跳 5s，整体 10s** —— 短链服务偶尔会互相指（A→B→A），必须有硬上限；
 * 3. **不新增运行时依赖** —— Node 18+/Electron 主进程自带 `fetch`。
 *
 * ## 一个硬红线（T36）
 * 酷狗分享页 `activity.kugou.com/share/*` 是**空壳 H5**（spike §1.7：13KB、无曲目，
 * 真 id 只在 App 端），必须抛 `WJ-2004`（平台不支持这么拿）而**不是** `WJ-2001`（链接无效）——
 * 后者会让用户以为是自己复制错了。
 *
 * 其余失败一律抛 `WJ-2005`（短链展开失败）。
 */

import { makeWjError } from "@shared/utils/error";
import { extractUrls, parseUrl } from "./url-parser";

/** 最多跟几跳 */
export const SHORT_LINK_MAX_HOPS = 3;
/** 每跳超时 */
export const SHORT_LINK_HOP_TIMEOUT_MS = 5000;
/** 整体超时 */
export const SHORT_LINK_TOTAL_TIMEOUT_MS = 10000;

/** 面向用户的短链失败文案（`WJ-2005`） */
export const SHORT_LINK_ERROR_MESSAGE =
    "短链展开失败，请打开链接后复制完整地址（长按分享链接 → 在浏览器中打开 → 复制地址栏）";

/** 酷狗空壳分享页的文案（`WJ-2004`，**不是** `WJ-2001`） */
export const KG_SHARE_SHELL_MESSAGE = "已识别为酷狗歌单分享链接，请在酷狗 App 内打开后复制完整歌单链接";

/** 读 body 时最多看多少字节（H5 页常见 10KB~2MB，正则只需要头部） */
const HTML_SCAN_LIMIT = 512 * 1024;

/** fetch 的最小结构（便于单测注入桩，不引入 undici 类型） */
export interface IShortLinkFetchResponse {
    status: number;
    headers: { get(name: string): string | null };
    /**
     * 读响应体（非 3xx 时用于找 canonical / og:url / meta refresh / JS 跳转）。
     *
     * 可选：单测桩可以不给（旧用例就是这么写的），此时视为「页面无跳转信息」。
     */
    text?(): Promise<string>;
}

/** fetch 的最小签名 */
export type ShortLinkFetch = (
    input: string,
    init?: {
        method?: string;
        redirect?: "follow" | "manual" | "error";
        signal?: AbortSignal;
        headers?: Record<string, string>;
    },
) => Promise<IShortLinkFetchResponse>;

/** 展开选项（单测注入） */
export interface IExpandShortLinkOptions {
    /** 注入的 fetch（默认用全局 `fetch`） */
    fetchImpl?: ShortLinkFetch;
    /** 最多跳数（默认 3） */
    maxHops?: number;
    /** 每跳超时（默认 5000） */
    hopTimeoutMs?: number;
    /** 整体超时（默认 10000） */
    totalTimeoutMs?: number;
}

/**
 * 已知短链 host。
 *
 * 注意：酷狗 `t*.kugou.com` **刻意不在这里** —— 它 302 到的 `activity.kugou.com/share/*` 是空壳页，
 * 展开到底也拿不到 id，属于「平台不支持这么拿」（`WJ-2004`），由 `isKgShareShell` 在入口拦截；
 * 而 `t*.kugou.com` 本身交给 kg 适配器判 `WJ-2005`（短链不可用），两条错误码语义不同，别混。
 */
const SHORT_LINK_HOSTS: Array<{
    test: (host: string, path: string) => boolean;
    platform: "wy" | "tx";
}> = [
    { test: (host) => host === "163cn.tv" || host.endsWith(".163cn.tv"), platform: "wy" },
    {
        // QQ 音乐短链：https://c6.y.qq.com/base/fcgi-bin/u?__=xxxx
        test: (host, path) => host === "c6.y.qq.com" && /\/base\/fcgi-bin\/u/.test(path),
        platform: "tx",
    },
];

/**
 * 判断是否短链。
 *
 * @param url 链接
 * @returns 是否短链
 */
export function isShortLink(url: string): boolean {
    try {
        const parsed = new URL(String(url ?? "").trim());
        const host = parsed.hostname.toLowerCase();
        return SHORT_LINK_HOSTS.some((item) => item.test(host, parsed.pathname));
    } catch {
        return false;
    }
}

/**
 * 短链属于哪个平台（UI 可在展开后做二次校验）。
 *
 * @param url 链接
 * @returns 平台 key；不是已知短链返回 null
 */
export function getShortLinkPlatform(url: string): "wy" | "tx" | null {
    try {
        const parsed = new URL(String(url ?? "").trim());
        const host = parsed.hostname.toLowerCase();
        return SHORT_LINK_HOSTS.find((item) => item.test(host, parsed.pathname))?.platform ?? null;
    } catch {
        return null;
    }
}

/**
 * 是否酷狗「空壳分享页」（`activity.kugou.com/share/*`）。
 *
 * spike §1.7 实测：13KB、无曲目数据、6 个 JS 里都不含 `global_specialid`，
 * 纯 HTTP 拿不到歌单 id（真 id 只在 App 端）。
 *
 * @param url 链接
 * @returns 是否空壳
 */
export function isKgShareShell(url: string): boolean {
    try {
        const parsed = new URL(String(url ?? "").trim());
        const host = parsed.hostname.toLowerCase();
        return host === "activity.kugou.com" && /^\/share(\/|$)/i.test(parsed.pathname);
    } catch {
        return false;
    }
}

/**
 * 撞上空壳页就抛 `WJ-2004`（平台不支持这么拿），**不报 `WJ-2001`**。
 *
 * @param url 链接
 * @throws {IWjError} `WJ-2004`
 */
function assertNotKgShareShell(url: string): void {
    if (isKgShareShell(url)) {
        throw makeWjError("WJ-2004", KG_SHARE_SHELL_MESSAGE, url);
    }
}

/** 默认 fetch（Node 18+/Electron 主进程自带） */
function defaultFetch(): ShortLinkFetch {
    const globalFetch = (globalThis as { fetch?: unknown }).fetch;
    if (typeof globalFetch !== "function") {
        throw makeWjError(
            "WJ-2005",
            SHORT_LINK_ERROR_MESSAGE,
            "当前运行环境没有 fetch，无法展开短链",
        );
    }
    return globalFetch as ShortLinkFetch;
}

/** 抛 `WJ-2005` */
function fail(detail: string): never {
    throw makeWjError("WJ-2005", SHORT_LINK_ERROR_MESSAGE, detail);
}

/** 判断异常是否已经是 `IWjError`（`WJ-xxxx`），是则原样上抛，别包装成 WJ-2005 */
function isWjError(error: unknown): boolean {
    const code = (error as { code?: unknown })?.code;
    return typeof code === "string" && /^WJ-\d{4}$/.test(code);
}

/**
 * 给 Promise 加硬超时（不依赖 fetch 是否老实响应 `AbortSignal`）。
 *
 * @param promise 目标
 * @param ms 毫秒
 * @param onTimeout 超时回调（必须抛错）
 * @returns 原 Promise 的结果
 */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => never): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            try {
                onTimeout();
            } catch (error) {
                reject(error);
            }
        }, Math.max(1, ms));
        promise.then(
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
 * 从 H5 页面里找「下一个地址」。
 *
 * 依次尝试 canonical / og:url / meta refresh / JS 跳转，返回**第一个**能解析成
 * http(s) 绝对地址的候选。
 *
 * @param html 页面文本
 * @param baseUrl 当前地址（用于解析相对路径）
 * @returns 下一个绝对地址；页面里没有跳转信息返回 null
 */
export function extractNextFromHtml(html: string, baseUrl: string): string | null {
    if (!html) {
        return null;
    }
    const head = html.slice(0, HTML_SCAN_LIMIT);
    const candidates: string[] = [];
    const clean = (value: string): string => value.replace(/&amp;/gi, "&").trim();

    const canonicalTag = /<link[^>]+rel=["']?canonical["']?[^>]*>/i.exec(head);
    if (canonicalTag) {
        const href = /href=["']([^"']+)["']/i.exec(canonicalTag[0]);
        if (href) {
            candidates.push(clean(href[1]));
        }
    }

    const ogTag = /<meta[^>]+property=["']og:url["'][^>]*>/i.exec(head);
    if (ogTag) {
        const content = /content=["']([^"']+)["']/i.exec(ogTag[0]);
        if (content) {
            candidates.push(clean(content[1]));
        }
    }

    const refreshTag = /<meta[^>]+http-equiv=["']?refresh["']?[^>]*>/i.exec(head);
    if (refreshTag) {
        const content = /content=["']([^"']+)["']/i.exec(refreshTag[0]);
        if (content) {
            const urlPart = /url\s*=\s*([^;]+)/i.exec(content[1]);
            if (urlPart) {
                candidates.push(clean(urlPart[1].replace(/^["']|["']$/g, "")));
            }
        }
    }

    const jsJump = /(?:window\.)?location\.(?:href\s*=\s*|replace\(\s*)["']([^"']+)["']/i.exec(head);
    if (jsJump) {
        candidates.push(clean(jsJump[1]));
    }

    for (const candidate of candidates) {
        if (!candidate) {
            continue;
        }
        try {
            const absolute = new URL(candidate, baseUrl).toString();
            if (/^https?:/i.test(absolute)) {
                return absolute;
            }
        } catch {
            // 候选不是合法地址：跳过，继续看下一个来源
        }
    }
    return null;
}

/**
 * 判断一个地址是否已经是「可直接解析的歌单/单曲页」。
 *
 * 用来决定「拿到这个 next 之后还要不要再跟一跳」：
 * 已经是真实页面就立刻返回（不多拉一次，避免把几 MB 的 H5 页读下来）。
 *
 * @param url 地址
 * @returns 是否终点
 */
function isTerminalUrl(url: string): boolean {
    const parsed = parseUrl(url);
    return (parsed.kind === "sheet" || parsed.kind === "song") && Boolean(parsed.sheetId);
}

/**
 * 展开短链。
 *
 * 非短链**原样返回**（不抛错、不发请求）—— 调用方可以无脑对任何链接调用它。
 * 但酷狗空壳分享页例外：它不是短链，也要在入口就明确拒绝（`WJ-2004`）。
 *
 * @param url 可能是短链的地址
 * @param options 展开选项（单测注入 fetch / 调小超时）
 * @returns 最终地址
 * @throws {IWjError} `WJ-2005` 短链展开失败（跳数超限 / 超时 / 无 Location / 网络错误）
 * @throws {IWjError} `WJ-2004` 落到酷狗空壳分享页
 */
export async function expandShortLink(
    url: string,
    options: IExpandShortLinkOptions = {},
): Promise<string> {
    const original = String(url ?? "").trim();
    // 空壳页即便不是短链也要拒（用户直接粘分享页时会走到这里）
    assertNotKgShareShell(original);
    if (!isShortLink(original)) {
        return original;
    }

    const doFetch = options.fetchImpl ?? defaultFetch();
    const maxHops = Math.max(1, options.maxHops ?? SHORT_LINK_MAX_HOPS);
    const hopTimeoutMs = Math.max(1, options.hopTimeoutMs ?? SHORT_LINK_HOP_TIMEOUT_MS);
    const totalTimeoutMs = Math.max(1, options.totalTimeoutMs ?? SHORT_LINK_TOTAL_TIMEOUT_MS);
    const startedAt = Date.now();
    let current = original;
    const trace: string[] = [original];

    for (let hop = 0; hop < maxHops; hop++) {
        const remaining = totalTimeoutMs - (Date.now() - startedAt);
        if (remaining <= 0) {
            fail(`整体超时（${totalTimeoutMs}ms）| 跳数=${hop} | ${trace.join(" → ")}`);
        }
        const hopBudget = Math.min(hopTimeoutMs, remaining);

        let response: IShortLinkFetchResponse;
        try {
            response = await withTimeout(
                doFetch(current, {
                    method: "GET",
                    // 关键：不跟随跳转，只读 Location / body —— 避免被自动跳到最终页却拿不到链路
                    redirect: "manual",
                    headers: {
                        "User-Agent":
                            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    },
                    signal: AbortSignal.timeout(hopBudget),
                }),
                hopBudget,
                () => fail(`第 ${hop + 1} 跳超时（${hopTimeoutMs}ms）| ${trace.join(" → ")}`),
            );
        } catch (error) {
            if (isWjError(error)) {
                throw error;
            }
            const name = (error as { name?: string })?.name ?? "";
            if (name === "TimeoutError" || name === "AbortError" || name === "AbortSignalTimeoutError") {
                fail(`第 ${hop + 1} 跳超时（${hopTimeoutMs}ms）| ${trace.join(" → ")}`);
            }
            fail(
                `第 ${hop + 1} 跳网络错误：${error instanceof Error ? error.message : String(error)} | ${trace.join(" → ")}`,
            );
        }

        let next: string | null = null;
        if (response.status >= 300 && response.status < 400) {
            // 3xx：读 Location 继续
            const location = response.headers.get("location");
            if (!location) {
                fail(`HTTP ${response.status} 但没有 Location 头 | ${trace.join(" → ")}`);
            }
            try {
                // Location 可能是相对路径，按当前地址解析
                next = new URL(location as string, current).toString();
            } catch {
                fail(`Location 无法解析：${location} | ${trace.join(" → ")}`);
            }
        } else if (typeof response.text === "function") {
            // 非 3xx：H5 页可能用 canonical / og:url / meta refresh / JS 跳转
            let body = "";
            try {
                body = await withTimeout(response.text(), hopBudget, () =>
                    fail(`第 ${hop + 1} 跳读响应体超时（${hopTimeoutMs}ms）| ${trace.join(" → ")}`),
                );
            } catch (error) {
                if (isWjError(error)) {
                    throw error;
                }
                // 读 body 失败不等于链接坏了：当作「没有更多跳转信息」
                body = "";
            }
            next = extractNextFromHtml(body, current);
        }

        // 没有更多跳转信息 → 当前地址就是最终可交付的地址（上层据 needsResolve 决定怎么提示）
        if (!next || next === current) {
            return current;
        }

        // 落到酷狗空壳页 → 立刻明确拒绝（WJ-2004），别继续拉
        assertNotKgShareShell(next);

        trace.push(next);
        if (isTerminalUrl(next)) {
            return next;
        }
        current = next;
    }

    // 走满 maxHops 还是需要继续跟 → 判定为跳数超限
    fail(`跳数超过上限 ${maxHops} 跳 | ${trace.join(" → ")}`);
}

/**
 * 把「可能含短链的分享文本」解析成「含完整链接的文本」。
 *
 * 短链在分享文本里经常是唯一那条链接（也可能夹在中文里），所以这里只替换命中的那一段，
 * 其余文字原样保留（后续 `parseSheetLink` 仍从文本里提取 URL，不受影响）。
 *
 * 酷狗空壳分享页会在这一步直接抛 `WJ-2004`（不是短链也必须拦）。
 *
 * @param text 分享文本或链接
 * @param options 展开选项
 * @returns 替换短链后的文本
 * @throws {IWjError} `WJ-2005` / `WJ-2004`
 */
export async function resolveUrlLike(
    text: string,
    options: IExpandShortLinkOptions = {},
): Promise<string> {
    const content = String(text ?? "");
    const urls = extractUrls(content);

    // 空壳页：无论是不是短链，都先拦（否则会落到 kg 适配器给出错误的「链接无效」）
    for (const url of urls) {
        assertNotKgShareShell(url);
    }

    const shortLink = urls.find((item) => isShortLink(item));
    if (!shortLink) {
        return content;
    }
    const expanded = await expandShortLink(shortLink, options);
    return content.replace(shortLink, expanded);
}

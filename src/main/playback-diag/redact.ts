/**
 * @file main/playback-diag/redact.ts
 * @description
 * 播放诊断日志的**脱敏**纯工具（无 electron / 无 IO，可直接单测）。
 *
 * ## 硬规则（用户验收口径）
 * - **URL 只存 host+path，或退化为 hash**：绝不落查询串、userinfo、fragment；
 * - cookie / token / secret / authorization / csrf / session 这类字段值一律 `[redacted]`；
 * - 任意普通字符串里若夹带 `http(s)://…`，也先脱敏再落盘；
 * - 单值长度上限 {@link MAX_STRING}，数组上限 {@link MAX_ARRAY}，避免日志被撑爆。
 */

/** 敏感字段名（命中即整值打码） */
const SENSITIVE_KEY =
    /(cookie|token|secret|authorization|passwd|password|csrf|session|referer|set-cookie|credential|signature|sign)/i;

/** 明确是 URL / 资源地址的字段名（命中即按 URL 规则脱敏） */
const URL_KEY =
    /(url|src|href|cover|artwork|image|avatar|stream|playurl|location|redirect|proxy|link)/i;

/** 普通字符串长度上限 */
const MAX_STRING = 512;

/** 数组最多保留元素数 */
const MAX_ARRAY = 50;

/** 递归深度上限 */
const MAX_DEPTH = 4;

/**
 * 计算一段文本的短哈希（FNV-1a 32bit，十六进制）。
 *
 * 用于隐藏自定义协议 / blob / data URL 的完整内容，同时保留「同一个地址
 * 前后是不是同一个」的可比性。
 *
 * @param input 原始文本
 * @returns 8 位十六进制短哈希
 */
export function shortHash(input: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
        hash ^= input.charCodeAt(i);
        hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
}

/**
 * 把字符串里的 http(s) URL 替换成脱敏结果。
 *
 * @param text 原始文本
 * @returns 脱敏后的文本
 */
function scrubInlineUrls(text: string): string {
    return text.replace(/https?:\/\/[^\s"'<>]+/gi, (matched) => redactUrl(matched));
}

/**
 * 截断普通字符串（先脱敏内联 URL）。
 *
 * @param value 原始字符串
 * @returns 可安全落盘的字符串
 */
export function shortenText(value: string): string {
    return scrubInlineUrls(value).slice(0, MAX_STRING);
}

/**
 * 脱敏一个 URL / 资源地址。
 *
 * - `http(s)`：只保留 `scheme//host/path`（丢弃 query / hash / userinfo）；
 * - `melodock-cache` / `file` / `blob` / `data` 等自定义协议：`scheme[hash]`；
 * - 无法解析：按 scheme 兜底成 `scheme[redacted]`，非 URL 文本做截断。
 *
 * @param raw 原始值
 * @returns 脱敏后的地址字符串
 */
export function redactUrl(raw: unknown): string {
    if (typeof raw !== "string" || raw.length === 0) {
        return typeof raw === "string" ? raw : "";
    }

    let parsed: URL | null = null;
    try {
        parsed = new URL(raw);
    } catch {
        parsed = null;
    }

    if (!parsed) {
        const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
        if (schemeMatch) {
            return `${schemeMatch[1].toLowerCase()}[redacted]`;
        }
        return shortenText(raw);
    }

    const scheme = parsed.protocol.toLowerCase();
    if (scheme === "http:" || scheme === "https:") {
        // host 已去掉 userinfo；pathname 不含 query / hash
        return `${scheme}//${parsed.host}${parsed.pathname}`;
    }
    // 自定义协议 / file / blob / data：不回显路径与参数，只给 scheme + 短哈希
    return `${scheme}[${shortHash(raw)}]`;
}

/**
 * 递归脱敏任意值。
 *
 * @param key   当前字段名（用于判定 URL / 敏感字段）
 * @param value 当前值
 * @param depth 当前递归深度
 * @returns 脱敏后的值
 */
export function redactValue(key: string, value: unknown, depth = 0): unknown {
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === "string") {
        if (URL_KEY.test(key)) {
            return redactUrl(value);
        }
        return shortenText(value);
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return value;
    }
    if (depth >= MAX_DEPTH) {
        return Array.isArray(value) ? "[array]" : "[object]";
    }
    if (Array.isArray(value)) {
        return value.slice(0, MAX_ARRAY).map((item) => redactValue(key, item, depth + 1));
    }
    if (typeof value === "object") {
        const source = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const childKey of Object.keys(source)) {
            // `key` 本身可能是 URL 类字段（例如 data.audio），数组/对象元素沿用父 key
            if (SENSITIVE_KEY.test(childKey)) {
                out[childKey] = "[redacted]";
            } else {
                out[childKey] = redactValue(childKey, source[childKey], depth + 1);
            }
        }
        return out;
    }
    return String(value);
}

/**
 * 脱敏一条事件的 `data` 负载。
 *
 * @param data 原始负载
 * @returns 可安全落盘的负载
 */
export function redactData(data: unknown): Record<string, unknown> {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        return {};
    }
    return redactValue("data", data, 0) as Record<string, unknown>;
}

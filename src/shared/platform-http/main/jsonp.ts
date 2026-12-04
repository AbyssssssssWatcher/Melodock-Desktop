/**
 * @file JSONP 剥离（spike 版）
 * @description
 * T02 spike 的最小实现，T05 会在此基础上补 charset / 重试 / 合并。
 *
 * 关键实现约束（踩坑记录见 docs/spike-platform-findings.md）：
 * QQ 音乐返回的 JSONP 里，歌名/歌手名/专辑名**可能含圆括号**，例如
 * `jsonCallback({"name":"曹操 (Live)"})`。如果用贪婪正则
 * `/^[\w$.]+\((.*)\)$/` 去匹配，捕获组会被内部括号干扰；
 * 若用非贪婪 `\((.*?)\)` 又会提前截断。
 * 因此这里统一采用「找第一个 `(` + 找最后一个 `)` 做 slice」的方式。
 */

/** JSONP 剥离失败时抛出的错误，带上原始文本片段便于排查 */
export class JsonpParseError extends Error {
    /** 原始响应片段（截断，供日志与错误详情展示） */
    public readonly snippet: string;

    constructor(message: string, snippet: string) {
        super(message);
        this.name = "JsonpParseError";
        this.snippet = snippet;
    }
}

/** 取前 N 个字符用于错误详情与日志 */
function head(text: string, size = 160): string {
    return text.slice(0, size).replace(/\s+/g, " ");
}

/**
 * 从 JSONP（或纯 JSON）响应文本中提取 JSON 对象。
 *
 * 支持的输入形态：
 * 1. 纯 JSON：`{"a":1}` → 原样解析
 * 2. 标准 JSONP：`jsonCallback({"a":1})`
 * 3. 带尾分号：`jsonCallback({"a":1});`
 * 4. 含括号的字符串值：`jsonCallback({"name":"曹操 (Live)"})`
 * 5. 多层嵌套括号：`jsonCallback({"name":"(A(B)C)"})`
 * 6. jQuery 风格回调名：`jQuery123456_789({"a":1})`
 *
 * @param text 响应文本
 * @returns 解析后的 JSON 值
 * @throws {JsonpParseError} 无法剥离或 JSON 非法
 */
export function stripJsonp<T = unknown>(text: string): T {
    if (typeof text !== "string") {
        throw new JsonpParseError("响应不是字符串", String(text));
    }
    // 去掉 UTF-8 BOM 与首尾空白（部分接口会带 BOM）
    const trimmed = text.replace(/^\uFEFF/, "").trim();
    if (!trimmed) {
        throw new JsonpParseError("响应为空", "");
    }

    // 纯 JSON：直接交给 JSON.parse，避免误伤形如 "{"k":"v"}" 的字符串值
    const firstChar = trimmed[0];
    if (firstChar === "{" || firstChar === "[") {
        return parseJson<T>(trimmed, text);
    }

    const openIndex = trimmed.indexOf("(");
    const closeIndex = trimmed.lastIndexOf(")");
    if (openIndex < 0 || closeIndex < 0 || closeIndex < openIndex) {
        // 没有包裹结构，可能是裸标量（罕见），仍尝试一次 JSON.parse
        return parseJson<T>(trimmed, text);
    }

    const inner = trimmed.slice(openIndex + 1, closeIndex).trim();
    if (!inner) {
        throw new JsonpParseError("JSONP 包裹内为空", head(text));
    }
    return parseJson<T>(inner, text);
}

/**
 * 宽容版本：剥离失败时返回 `null`，不抛错。
 * 用于「响应可能是 JSON、也可能是 HTML 错误页」的探测场景。
 */
export function tryStripJsonp<T = unknown>(text: string): T | null {
    try {
        return stripJsonp<T>(text);
    } catch {
        return null;
    }
}

/** 判断一段文本是否被 JSONP 包裹（用于决定是否走 stripJsonp） */
export function looksLikeJsonp(text: string): boolean {
    const trimmed = String(text ?? "").replace(/^\uFEFF/, "").trim();
    if (!trimmed) return false;
    const firstChar = trimmed[0];
    if (firstChar === "{" || firstChar === "[") return false;
    const openIndex = trimmed.indexOf("(");
    return openIndex > 0 && trimmed.lastIndexOf(")") > openIndex;
}

function parseJson<T>(payload: string, original: string): T {
    try {
        return JSON.parse(payload) as T;
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new JsonpParseError(`JSON 解析失败：${reason}`, head(original));
    }
}

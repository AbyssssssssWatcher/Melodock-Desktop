/**
 * @file platform-http/main/charset.ts
 * @description
 * 响应字节 → 文本：charset 探测 + 解码（ARCHITECTURE §4.5）。
 *
 * 为什么这层必须存在：两家平台的 `Content-Type` 都不正经
 * （`text/plain;charset=UTF-8` / `application/javascript;charset=utf-8` / `application/x-javascript;charset=utf-8`），
 * 且历史上部分接口（KG/MG）会返回 GBK。**不能**用 `Content-Type` 是否为 JSON 来决定要不要解析。
 */

import iconv from "iconv-lite";

/** 探测结果 */
export interface IDecodeResult {
    text: string;
    /** 实际使用的编码（日志/排查用） */
    charset: string;
}

/**
 * 从 `Content-Type` 里取 charset。
 *
 * @param contentType 响应头
 * @returns 小写编码名；没有则 null
 */
export function getCharsetFromContentType(contentType?: string): string | null {
    if (!contentType) {
        return null;
    }
    const match = contentType.match(/charset\s*=\s*"?([\w-]+)"?/i);
    return match ? match[1].toLowerCase() : null;
}

/**
 * 从 HTML/XML 头部的 `<meta charset>` 里取 charset（少数接口返回 HTML 错误页）。
 *
 * @param head 前 2KB 文本（用 latin1 解码即可，只为看 ASCII 声明）
 */
function getCharsetFromSniff(head: string): string | null {
    const match = head.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i);
    return match ? match[1].toLowerCase() : null;
}

/** 归一化编码名（iconv-lite 认的名字） */
function normalizeCharset(charset: string): string {
    const lower = charset.toLowerCase();
    if (lower === "utf8") {
        return "utf-8";
    }
    if (lower === "gb2312" || lower === "gbk") {
        return "gb18030";
    }
    return lower;
}

/**
 * 解码响应体。
 *
 * 策略（顺序即优先级）：
 * 1. `Content-Type` 里显式声明的 charset；
 * 2. 文本头部 `<meta charset>`（HTML 错误页）；
 * 3. 默认 `utf-8`；若出现替换字符（U+FFFD）则回退 `gb18030`
 *    （**只在没有声明时**尝试，避免把正常 UTF-8 的偶发替换字符误判成 GBK）。
 *
 * @param buffer 原始字节
 * @param contentType 响应 Content-Type
 */
export function decodeBody(buffer: Buffer, contentType?: string): IDecodeResult {
    if (!buffer || buffer.length === 0) {
        return { text: "", charset: "utf-8" };
    }
    const declared = getCharsetFromContentType(contentType);
    if (declared) {
        const charset = normalizeCharset(declared);
        if (iconv.encodingExists(charset)) {
            return { text: iconv.decode(buffer, charset), charset };
        }
    }

    const sniffed = getCharsetFromSniff(buffer.subarray(0, 2048).toString("latin1"));
    if (sniffed) {
        const charset = normalizeCharset(sniffed);
        if (iconv.encodingExists(charset)) {
            return { text: iconv.decode(buffer, charset), charset };
        }
    }

    const utf8 = buffer.toString("utf8");
    // 出现 U+FFFD 说明字节不是合法 UTF-8；此时按 GB18030 再试一次
    if (utf8.includes("\uFFFD")) {
        return { text: iconv.decode(buffer, "gb18030"), charset: "gb18030" };
    }
    return { text: utf8, charset: "utf-8" };
}

/**
 * @file src/shared/platform-auth/main/cookie-jar.ts
 * @description
 * 极简 cookie jar：把 `Set-Cookie` 响应头收敛成一个可回填到 `Cookie` 请求头的串。
 *
 * ## 为什么不用 `tough-cookie`
 *
 * 扫码登录只关心「**名字 → 值**」这一层映射：
 * - wy 拿到 `MUSIC_U` / `__csrf` 就够（后续所有请求都是一个 `Cookie:` 头）；
 * - tx 要跨 6~12 跳把沿途的 `qrsig` / `p_skey` / `qqmusic_key` 收齐。
 *
 * 平台并不校验我们的 domain/path 匹配逻辑（我们永远只连它自己的域），
 * 引一个 200KB 的 RFC6265 完整实现进来，换来的只是一堆永远走不到的分支。
 * 所以这里**刻意**只做 name → value 的合并，把 domain/path 当作日志信息保留。
 *
 * ## 为什么必须保留「每条 Set-Cookie 独立」
 *
 * `Expires=Wed, 21 Oct 2026 07:28:00 GMT` 里自带逗号。一旦上游把多条
 * `Set-Cookie` 用 `", "` 拼成一个串，就再也切不回来了 —— 于是 `MUSIC_U` 可能
 * 被切成 `21 Oct 2026 07:28:00 GMT` 之后的一段垃圾。这是本项目里
 * 「登录成功但不生效」最常见的成因，所以 `platformRequest` 专门加了
 * `setCookie: string[]` 字段（见 `platform-http/main/transport.ts`）。
 */

/** 一条 `Set-Cookie` 的解析结果 */
export interface IParsedSetCookie {
    /** cookie 名 */
    name: string;
    /** cookie 值（已去掉首尾空白） */
    value: string;
    /** 平台给的 domain（仅日志/诊断用，不参与匹配） */
    domain?: string;
    /** 平台给的 path（同上） */
    path?: string;
    /** 是否要求立即删除（`Max-Age<=0` 或过期时间已过） */
    expired: boolean;
}

/**
 * 解析单条 `Set-Cookie`。
 *
 * @param header 原始头值，形如 `MUSIC_U=abc; Max-Age=1296000; Path=/; Domain=.music.163.com`
 * @returns 解析结果；格式非法（没有 `=`）返回 null
 */
export function parseSetCookie(header: string): IParsedSetCookie | null {
    if (typeof header !== "string") {
        return null;
    }
    const segments = header.split(";");
    const first = (segments[0] ?? "").trim();
    const eqIndex = first.indexOf("=");
    if (eqIndex <= 0) {
        return null;
    }
    const name = first.slice(0, eqIndex).trim();
    const value = first.slice(eqIndex + 1).trim();
    if (!name) {
        return null;
    }

    let domain: string | undefined;
    let cookiePath: string | undefined;
    let expired = false;
    for (let index = 1; index < segments.length; index += 1) {
        const segment = segments[index].trim();
        const attrEq = segment.indexOf("=");
        const attrName = (attrEq === -1 ? segment : segment.slice(0, attrEq)).trim().toLowerCase();
        const attrValue = attrEq === -1 ? "" : segment.slice(attrEq + 1).trim();
        if (attrName === "domain") {
            domain = attrValue;
        } else if (attrName === "path") {
            cookiePath = attrValue;
        } else if (attrName === "max-age") {
            const maxAge = Number(attrValue);
            if (Number.isFinite(maxAge) && maxAge <= 0) {
                expired = true;
            }
        } else if (attrName === "expires") {
            const timestamp = Date.parse(attrValue);
            // 解析不出时间就当作「未过期」：宁可多带一个 cookie，也不要误删登录态
            if (Number.isFinite(timestamp) && timestamp <= Date.now()) {
                expired = true;
            }
        }
    }

    return { name, value, domain, path: cookiePath, expired };
}

/**
 * 把一组 `Set-Cookie` 合并进 jar（就地修改）。
 *
 * @param jar 目标 jar（name → value）
 * @param setCookieHeaders 原始 `Set-Cookie` 列表
 * @returns 本次实际写入/删除的 cookie 名（供日志用，**不含值**）
 */
export function applySetCookies(
    jar: Map<string, string>,
    setCookieHeaders: readonly string[] | undefined,
): string[] {
    const touched: string[] = [];
    for (const header of setCookieHeaders ?? []) {
        const parsed = parseSetCookie(header);
        if (!parsed) {
            continue;
        }
        if (parsed.expired || parsed.value === "") {
            // 值为空 = 平台要求清除（`qqmusic_key=; Expires=...`）
            jar.delete(parsed.name);
        } else {
            jar.set(parsed.name, parsed.value);
        }
        touched.push(parsed.name);
    }
    return touched;
}

/**
 * 把 cookie 串解析成 jar（用于「已有 cookie 再续跑」的场景）。
 *
 * @param cookieString `a=1; b=2`
 * @returns 新 jar
 */
export function parseCookieString(cookieString: string): Map<string, string> {
    const jar = new Map<string, string>();
    for (const segment of (cookieString ?? "").split(";")) {
        const text = segment.trim();
        if (!text) {
            continue;
        }
        const eqIndex = text.indexOf("=");
        if (eqIndex <= 0) {
            continue;
        }
        const name = text.slice(0, eqIndex).trim();
        const value = text.slice(eqIndex + 1).trim();
        if (name) {
            jar.set(name, value);
        }
    }
    return jar;
}

/**
 * jar → `Cookie` 请求头。
 *
 * @param jar jar
 * @returns `a=1; b=2`（空 jar 返回空串）
 */
export function serializeCookieJar(jar: Map<string, string>): string {
    const pairs: string[] = [];
    for (const [name, value] of jar) {
        if (!name || value === "") {
            continue;
        }
        pairs.push(`${name}=${value}`);
    }
    return pairs.join("; ");
}

/**
 * 从 cookie 串里读单个字段。
 *
 * @param cookieString cookie 串
 * @param name 字段名
 * @returns 值（不存在返回空串）
 */
export function readCookieValue(cookieString: string, name: string): string {
    if (!cookieString || !name) {
        return "";
    }
    for (const segment of cookieString.split(";")) {
        const text = segment.trim();
        const eqIndex = text.indexOf("=");
        if (eqIndex <= 0) {
            continue;
        }
        if (text.slice(0, eqIndex).trim() === name) {
            return text.slice(eqIndex + 1).trim();
        }
    }
    return "";
}

/**
 * 取 cookie 串里的键名列表（**只取名，不取值**）。
 *
 * 日志与验收脚本专用：可以直接打印到终端/日志文件而不泄漏凭证。
 *
 * @param cookieString cookie 串
 * @returns 键名数组
 */
export function cookieNames(cookieString: string): string[] {
    const names: string[] = [];
    for (const segment of (cookieString ?? "").split(";")) {
        const text = segment.trim();
        if (!text) {
            continue;
        }
        const eqIndex = text.indexOf("=");
        const name = (eqIndex === -1 ? text : text.slice(0, eqIndex)).trim();
        if (name) {
            names.push(name);
        }
    }
    return names;
}

/**
 * 把 `Set-Cookie` 列表压成键名列表（日志专用）。
 *
 * @param setCookieHeaders 原始 `Set-Cookie` 列表
 * @returns 键名数组（已去重保序）
 */
export function setCookieNames(setCookieHeaders: readonly string[] | undefined): string[] {
    const names: string[] = [];
    for (const header of setCookieHeaders ?? []) {
        const parsed = parseSetCookie(header);
        if (parsed && !names.includes(parsed.name)) {
            names.push(parsed.name);
        }
    }
    return names;
}

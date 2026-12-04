/**
 * @file platform-http/main/headers.ts
 * @description
 * 按 host / 平台的**固定请求头表**（ARCHITECTURE §4.5）。
 *
 * 实测结论（T02 + T03 交叉验证，见 `docs/spike-platform-findings.md` §5.5）：
 * - `music.163.com`：**不校验** Referer（不带也 200），但建议带上；
 * - `c.y.qq.com`（歌单/搜索）：**强校验** Referer，缺失返回 `code:0, subcode:1, "invalid referer"` + 空数据；
 * - `u.y.qq.com`（`musicu.fcg`：登录/推荐）：**不校验** Referer。
 *
 * → 统一注入（防御未来变更），但排查空数据时要**按 host 归因**，别一律怀疑 Referer。
 */

/** 桌面 Chrome UA（两家接口都接受；空 UA 可能被 CDN 拒绝） */
export const DESKTOP_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** 平台 → 固定头 */
export const PLATFORM_HEADERS: Record<string, Record<string, string>> = {
    wy: {
        "User-Agent": DESKTOP_USER_AGENT,
        Referer: "https://music.163.com/",
        Origin: "https://music.163.com",
        Accept: "*/*",
    },
    tx: {
        "User-Agent": DESKTOP_USER_AGENT,
        Referer: "https://y.qq.com/",
        Origin: "https://y.qq.com",
        Accept: "*/*",
    },
    /**
     * 酷狗：spike 实测**不校验 Referer**（不带也 200），这里带上只是防御未来变更。
     *
     * ⚠️ 注意 kg 的接口域必须是 `http://mobilecdn.kugou.com`：该 host 的 https 证书是
     * 腾讯云 CDN 泛域名，altname 不含它，会直接 `ERR_TLS_CERT_ALTNAME_INVALID`。
     */
    kg: {
        "User-Agent": DESKTOP_USER_AGENT,
        Referer: "https://www.kugou.com/",
        Accept: "*/*",
    },
};

/** 按 host 覆盖的头（比平台表更精确，命中时优先） */
const HOST_HEADERS: Array<{ test: (host: string) => boolean; headers: Record<string, string> }> = [
    {
        // QQ 音乐：`u.y.qq.com` 走移动端 UA 更稳（登录/推荐接口），Referer 不校验
        test: (host) => host === "u.y.qq.com",
        headers: {
            "User-Agent":
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
                "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
            Referer: "https://y.qq.com/",
        },
    },
];

/**
 * 组装最终请求头：平台固定头 ← host 覆盖 ← 调用方额外头。
 *
 * @param platform 平台标识
 * @param url 最终 URL（用于取 host）
 * @param extra 调用方额外头（优先级最高，但不应覆盖 Referer/UA，除非有实测理由）
 */
export function resolveHeaders(
    platform: string,
    url: string,
    extra?: Record<string, string>,
): Record<string, string> {
    const base = { ...(PLATFORM_HEADERS[platform] ?? {}) };
    try {
        const host = new URL(url).hostname.toLowerCase();
        for (const rule of HOST_HEADERS) {
            if (rule.test(host)) {
                Object.assign(base, rule.headers);
                break;
            }
        }
    } catch {
        // URL 非法时只用平台表（真正的报错在请求阶段）
    }
    return { ...base, ...(extra ?? {}) };
}

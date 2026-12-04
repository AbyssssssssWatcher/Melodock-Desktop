/**
 * @file PlatformAuth/login-copy.ts
 * @description 扫码登录弹窗的**纯文案逻辑**（无 React / 无 SCSS，可在 node 单测里直接 import）。
 *
 * 抽出来的唯一原因：不同平台的二维码要用**不同的 App** 去扫。
 * 汽水的扫码本质是「抖音账号授权」——二维码由抖音下发、必须在抖音 App 里扫；
 * 写成「用汽水 App 扫码」会让用户拿着一个不存在的 App 去找（真实需求反馈）。
 *
 * 这里只做「平台 → 扫码 App 名」的映射，不改任何平台名：
 * 标题里的「登录到 汽水」等仍用 {@link getPlatformName} 的结果。
 */

/**
 * 「扫哪个 App 的码」覆盖表。
 *
 * **只登记与平台名不一致的**：没登记的（wy / tx / kg / bodian …）直接用平台自己的名字，
 * 避免为每家都抄一遍同义映射（抄错一处就是一条假文案）。
 */
export const QR_SCAN_APP_NAMES: Readonly<Record<string, string>> = {
    /** 汽水登录 = 抖音授权，二维码要在抖音 App 里扫 */
    qishui: "抖音",
};

/**
 * 解析某个平台二维码应该「用哪个 App 扫」。
 *
 * @param platform 平台 key（`qishui` / `wy` / `tx` / `kg` / `bodian` …）
 * @param fallbackName 平台自己的展示名（没命中覆盖表时用它，普通平台即「用<平台名> App 扫码」）
 * @returns 扫码 App 的展示名
 */
export function resolveQrScanAppName(
    platform: string | null | undefined,
    fallbackName: string,
): string {
    if (typeof platform !== "string" || platform.trim() === "") {
        return fallbackName;
    }
    return QR_SCAN_APP_NAMES[platform.trim().toLowerCase()] ?? fallbackName;
}
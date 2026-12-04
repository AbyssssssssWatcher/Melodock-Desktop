/**
 * @file media-probe/main/suffix-guard.ts
 * @description
 * 加密/私有容器后缀拦截（ARCHITECTURE §3.7 / §3.13.1 第 ② 步，D-23）。
 *
 * **为什么必须拦在探测之前**：`.mgg` 这类 QQ MusicEx 加密文件的 CDN 链接是**有效**的，
 * `GET + Range` 会正常返回 `206`，流探测会判"通过"，然后用户听到的是一片静默。
 * 必须靠后缀在**零网络**的情况下先拒掉。
 *
 * **为什么不尝试解密**（D-23）：实测下载完整 7.0MB `.mgg`，尾部无 `QQMusic EncV2,Key:`、
 * 无 `ekey`、无 `QTag`，整段纯密文 —— 密钥写入账号+设备，不写入文件；
 * `unlock-music` 明确不支持该版本。投入产出比极差，直接判不可播换源。
 */

/** 已知的加密 / 不可播容器后缀（**必须小写、带点**） */
export const BLOCKED_EXTENSIONS: readonly string[] = [
    // QQ 音乐 MusicEx（D-23，不做解密）
    ".mgg",
    ".mflac",
    ".mflac0",
    ".mgg0",
    ".mgg1",
    ".mggl",
    // QQ 音乐旧版 QMC 系列
    ".qmc0",
    ".qmc2",
    ".qmc3",
    ".qmc4",
    ".qmc6",
    ".qmc8",
    ".qmcflac",
    ".qmcogg",
    ".qmcra",
    ".qmcvog",
    ".tkm",
    // 其它私有/加密容器
    ".kgm",
    ".kgma",
    ".vpr",
    ".kwm",
    ".tm0",
    ".tm2",
    ".tm3",
    ".tm6",
];

/** 拦截判定的原因（写进 attempts，UI 展开可见） */
export type BlockedExtReason = "encryptedContainer";

/** 后缀拦截结果 */
export interface ISuffixGuardResult {
    /** 是否被拦截（true = 不可播，直接换源） */
    blocked: boolean;
    /** 命中的后缀（小写，带点）；未命中为 null */
    ext: string | null;
    /** 拦截原因 */
    reason?: BlockedExtReason;
}

/**
 * 从 URL 里取小写后缀（忽略 query 与 hash）。
 *
 * @param url 地址
 * @returns 形如 ".mgg"；取不到返回 ""
 */
export function getUrlExtension(url: string): string {
    const raw = String(url ?? "").trim();
    if (!raw) {
        return "";
    }
    // 去掉 query / hash，避免 `?x=.mp3` 干扰
    const withoutQuery = raw.split("#")[0].split("?")[0];
    const lastSlash = withoutQuery.lastIndexOf("/");
    const filename = lastSlash >= 0 ? withoutQuery.slice(lastSlash + 1) : withoutQuery;
    const lastDot = filename.lastIndexOf(".");
    if (lastDot <= 0) {
        return "";
    }
    return filename.slice(lastDot).toLowerCase();
}

/**
 * 判断一个 URL 是否指向加密/不可播容器。
 *
 * @param url 待判定地址
 * @returns 判定结果（`blocked: true` 时调用方应直接换源，不做流探测）
 *
 * @example
 * isBlockedExt("https://x/y.mgg?auth=1")   // { blocked: true, ext: ".mgg", reason: "encryptedContainer" }
 * isBlockedExt("https://x/y.mp3")          // { blocked: false, ext: ".mp3" }
 */
export function isBlockedExt(url: string): ISuffixGuardResult {
    const ext = getUrlExtension(url);
    if (!ext) {
        return { blocked: false, ext: null };
    }
    if (BLOCKED_EXTENSIONS.includes(ext)) {
        return { blocked: true, ext, reason: "encryptedContainer" };
    }
    return { blocked: false, ext };
}

/**
 * 便捷判断。
 *
 * @param url 待判定地址
 * @returns 是否不可播
 */
export function isUnplayableUrl(url: string): boolean {
    return isBlockedExt(url).blocked;
}

/**
 * @file tools/probe-login.ts
 * @description
 * 扫码登录的**真实网络**验收脚本（T24）。单测只能证明状态机与判据写得对，
 * 证明不了「出码接口还活着、字段名没变、轮询码语义没变」—— 这个脚本直接打真接口。
 *
 * ## 用法
 *
 * ```bash
 * npx tsx tools/probe-login.ts wy     # 网易云：写 .shots/login-wy.txt（二维码文本内容）
 * npx tsx tools/probe-login.ts tx     # QQ 音乐：写 .shots/login-tx.png（二维码图片）
 * ```
 *
 * ## 它做什么
 *
 * 1. 出码，把二维码落到 `.shots/`（并打印**绝对路径**，方便直接打开）；
 * 2. 按 provider 建议的节奏轮询，**每次打印平台原始返回码**（801/802/803、66/67/65）；
 * 3. 成功 → 打用户信息 + cookie 的**键名列表**（**永不打印值**）；
 *    过期 / 超时 / 连续异常 → 打原因并以非 0 退出。
 *
 * ## 为什么不用 Electron / safeStorage
 *
 * 这个脚本只验证「协议通不通」，不需要落盘凭证。所以凭证只放在内存变量里，
 * 直接喂给 `getUserInfo()`。这样 `npx tsx` 能独立跑，不用起应用、不碰 DPAPI。
 *
 * ## 为什么只有 120s
 *
 * tx 的二维码真实上限约 120s（`65` 在 t+121s 出现）；wy 是 180s。
 * 这里统一按 120s 截断：验收脚本的目的只是「确认能出码 + 能收到 801/66」，
 * 扫码本身是人工动作，不需要等比等满整个有效期。
 */

import fs from "node:fs";
import path from "node:path";

import { cookieNames, readCookieValue } from "../src/shared/platform-auth/main/cookie-jar";
import { TxProvider } from "../src/shared/platform-auth/main/providers/tx";
import { WyProvider } from "../src/shared/platform-auth/main/providers/wy";
import type {
    IPlatformProvider,
    IProviderCredential,
} from "../src/shared/platform-auth/main/types";

/** 轮询总时长上限（ms） */
const PROBE_TIMEOUT_MS = 120_000;

/** 连续异常上限（超过就认为平台挂了，不再重试） */
const MAX_ERROR_STREAK = 5;

/** 二维码与调试产物的落盘目录 */
const SHOTS_DIR = path.resolve(process.cwd(), ".shots");

/**
 * 等待。
 * @param ms 毫秒
 * @returns Promise
 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * 建 provider（**不注入 request** → 走真实 `platformRequest`）。
 * @param platform 平台
 * @returns provider
 */
function createProvider(platform: string): IPlatformProvider {
    const logger = {
        info: (...args: unknown[]) => console.log("  [info]", ...args),
        warn: (...args: unknown[]) => console.log("  [warn]", ...args),
        error: (...args: unknown[]) => console.log("  [error]", ...args),
    };
    if (platform === "wy") {
        return new WyProvider({ logger });
    }
    if (platform === "tx") {
        return new TxProvider({ logger });
    }
    throw new Error(`未知平台：${platform}（只支持 wy / tx）`);
}

/**
 * 把二维码写到 `.shots/`。
 *
 * - wy：`qrContent` 是一段 URL，写 `.txt`（用任意二维码工具扫，或粘到浏览器地址栏）；
 * - tx：`qrImageUrl` 是 data URL（**微信给的是 JPEG，不是 PNG**），按 mime 决定扩展名，
 *   否则打开时会因「后缀与内容不符」被某些看图工具拒绝。
 *
 * @param platform 平台
 * @param qrContent 二维码文本
 * @param qrImageUrl 二维码图片（data URL）
 * @returns 写出的文件绝对路径
 */
/**
 * 生成落盘文件名里的时间戳后缀（`yyMMdd-HHmmss`，本地时区）。
 *
 * ## 为什么必须带时间戳（这不是美观问题）
 *
 * 二维码 TTL 有 900s（tx），但同一个人会反复跑脚本。用固定文件名（`login-tx.png`）时：
 * **新一次出码会把上一次的图覆盖掉，而终端里还留着上一次打印的路径** ——
 * 于是「我扫的到底是哪张码」永远对不上，最后被误判成「平台报错」。
 * 2026-11-09 就这么误判过一次（手机报「抱歉，出错了」，真实原因只是扫到了过期图）。
 *
 * @param now 时间点（默认当前时间，便于测试）
 * @returns `yyMMdd-HHmmss`
 */
function timestampSuffix(now: Date = new Date()): string {
    const pad = (value: number): string => String(value).padStart(2, "0");
    return (
        `${pad(now.getFullYear() % 100)}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    );
}

/**
 * 把二维码写到 `.shots/`（文件名带时间戳，见 `timestampSuffix` 的说明）。
 *
 * - wy：`qrContent` 是一段 URL，写 `.txt`（用任意二维码工具扫，或粘到浏览器地址栏）；
 * - tx：`qrImageUrl` 是 data URL（QQ 音乐给 PNG / 微信给 JPEG），按 mime 决定扩展名，
 *   否则打开时会因「后缀与内容不符」被某些看图工具拒绝。
 *
 * @param platform 平台
 * @param qrContent 二维码文本
 * @param qrImageUrl 二维码图片（data URL）
 * @param stamp 时间戳后缀（默认当前时间）
 * @returns 写出的文件绝对路径
 */
function writeQrArtifact(
    platform: string,
    qrContent: string,
    qrImageUrl?: string,
    stamp: string = timestampSuffix(),
): string {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    if (qrImageUrl && qrImageUrl.startsWith("data:image/")) {
        const mime = qrImageUrl.slice(5, qrImageUrl.indexOf(";")) || "image/png";
        const ext = mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : "png";
        const base64 = qrImageUrl.slice(qrImageUrl.indexOf(",") + 1);
        const target = path.join(SHOTS_DIR, `login-${platform}-${stamp}.${ext}`);
        fs.writeFileSync(target, Buffer.from(base64, "base64"));
        return target;
    }
    const target = path.join(SHOTS_DIR, `login-${platform}-${stamp}.txt`);
    fs.writeFileSync(target, `${qrContent}\n`, "utf8");
    return target;
}

/**
 * 打印凭证摘要（**只打键名**）。
 * @param raw 明文凭证
 */
function logCredentialSummary(raw: IProviderCredential): void {
    const cookie = raw.payload?.cookie ?? "";
    console.log("  凭证 payload 的键：", Object.keys(raw.payload ?? {}).join(", ") || "（空）");
    console.log("  cookie 的键名列表：", cookieNames(cookie).join(", ") || "（空）");
    // 需要显式点名几个关键 cookie 是否存在 —— 只判存在性，不打印值
    for (const name of ["MUSIC_U", "__csrf", "qqmusic_key", "qm_keyst", "uin", "p_uin"]) {
        if (cookieNames(cookie).includes(name)) {
            console.log(`  ✅ 含 ${name}（长度 ${readCookieValue(cookie, name).length}）`);
        }
    }
    if (raw.payload?.uin) {
        console.log("  uin（脱敏）：", `${raw.payload.uin.slice(0, 2)}***${raw.payload.uin.slice(-2)}`);
    }
}

/**
 * 主流程。
 * @param platform 平台
 * @returns 退出码（0 = 登录成功）
 */
async function main(platform: string): Promise<number> {
    const provider = createProvider(platform);
    console.log(`\n=== ${platform}（${provider.displayName}）扫码登录实录 ===`);

    // —— 1. 出码 ——
    const startedAt = Date.now();
    const qr = await provider.createQrCode();
    const artifact = writeQrArtifact(platform, qr.qrContent, qr.qrImageUrl);
    console.log(`✅ 出码成功（有效期 ${Math.round(provider.qrTtlMs / 1000)}s，间隔 ${qr.pollIntervalMs}ms）`);
    console.log(`   二维码已写入：${artifact}`);
    // 明确打出「哪一刻失效」：扫到过期图是这个脚本最常见的误判源，
    // 文件名带时间戳只能解决「哪张图」，截止时刻才能判断「是不是过期了」。
    console.log(`   ⏰ 该码失效时间：${new Date(qr.expiresAt).toLocaleString("zh-CN", { hour12: false })}`);
    if (qr.qrContent) {
        console.log(`   qrContent 前 80 字：${qr.qrContent.slice(0, 80)}`);
    }
    console.log(`   ⏳ 请用手机扫码（脚本最多等 ${Math.round(PROBE_TIMEOUT_MS / 1000)}s）\n`);

    // —— 2. 轮询 ——
    let errorStreak = 0;
    let pollCount = 0;
    let credential: IProviderCredential | null = null;
    let finalStatus = "timeout";

    while (Date.now() - startedAt < PROBE_TIMEOUT_MS) {
        await sleep(qr.pollIntervalMs);
        pollCount += 1;
        try {
            const result = await provider.pollQrCode(qr.pollKey);
            errorStreak = 0;
            const elapsed = Math.round((Date.now() - startedAt) / 1000);
            console.log(`  #${pollCount} t+${elapsed}s → ${result.status}`);

            if (result.status === "success") {
                credential = result.raw;
                finalStatus = "success";
                break;
            }
            if (result.status === "expired") {
                finalStatus = "expired";
                console.log("  ⚠️ 二维码已过期");
                break;
            }
            if (result.status === "error") {
                finalStatus = "error";
                console.log(`  ❌ 平台返回错误：${result.code} ${result.message}`);
                break;
            }
        } catch (err) {
            errorStreak += 1;
            const message = err instanceof Error ? err.message : String(err);
            console.log(`  #${pollCount} 异常（${errorStreak}/${MAX_ERROR_STREAK}）：${message}`);
            if (errorStreak >= MAX_ERROR_STREAK) {
                finalStatus = "error";
                console.log("  ❌ 连续异常过多，放弃");
                break;
            }
        }
    }

    if (!credential) {
        console.log(`\n结果：未登录（${finalStatus}，共轮询 ${pollCount} 次）`);
        return finalStatus === "expired" ? 2 : 1;
    }

    // —— 3. 换用户信息 ——
    console.log(`\n✅ 登录成功（共轮询 ${pollCount} 次）`);
    logCredentialSummary(credential);

    console.log("\n--- getUserInfo ---");
    try {
        const user = await provider.getUserInfo(credential);
        console.log("  昵称：", user.nickname || "（空）");
        console.log("  头像：", user.avatarUrl ? `${user.avatarUrl.slice(0, 60)}…` : "（未取到）");
        console.log("  userId：", user.userId ?? "（未取到）");
    } catch (err) {
        console.log("  ❌ 拉用户信息失败：", err instanceof Error ? err.message : String(err));
    }

    console.log("\n--- checkLogin ---");
    try {
        const verdict = await provider.checkLogin(credential);
        console.log("  判定：", verdict);
    } catch (err) {
        console.log("  ❌ 校验失败：", err instanceof Error ? err.message : String(err));
    }

    return 0;
}

const platformArg = (process.argv[2] ?? "").trim().toLowerCase();
if (platformArg !== "wy" && platformArg !== "tx") {
    console.log("用法：npx tsx tools/probe-login.ts <wy|tx>");
    process.exit(64);
}

main(platformArg)
    .then((code) => {
        process.exit(code);
    })
    .catch((err) => {
        console.error("❌ 脚本异常：", err);
        process.exit(1);
    });

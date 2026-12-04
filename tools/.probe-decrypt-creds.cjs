/**
 * @file tools/.probe-decrypt-creds.cjs
 * @description
 * 一次性真机探针：用 Electron `safeStorage` 解密本机已登录平台凭证
 * （`%APPDATA%\MeloDock\secrets\*.bin`），把**明文 cookie** 落到 `.tmp-probe/creds.json`
 * 供 `probe-kg-wy-bugs.mts` 在进程内注入使用。
 *
 * 为什么会存在：平台适配器的 `readKgCredential()` / wy weapi 都需要真实 cookie，
 * 而单测注入的是假实现。真网络验证必须用本机凭证，解密只能在 Electron 主进程做
 * （safeStorage 在 Electron 之外不可用）。
 *
 * **用完必须删除 `.tmp-probe/`**（内含明文 cookie）。
 *
 * 用法：`node_modules\electron\dist\electron.exe tools\.probe-decrypt-creds.cjs`
 */
const fs = require("node:fs");
const path = require("node:path");
const { app, safeStorage } = require("electron");

const OUT_DIR = path.join(__dirname, "..", ".tmp-probe");
const OUT_FILE = path.join(OUT_DIR, "creds.json");
const SECRETS_DIR = path.join(process.env.APPDATA || "", "MeloDock", "secrets");

// 必须在 ready 之前改 userData：Electron 的 OSCrypt 密钥（Windows 下落 `Local State`）
// 是按 userData 目录初始化的，默认目录（探针自己的 userData）拿不到应用的密钥，
// 解密会直接抛 "Error while decrypting the ciphertext"。
app.setPath("userData", path.join(process.env.APPDATA || "", "MeloDock"));

app.whenReady().then(() => {
    const result = { backend: "unknown", creds: {} };
    try {
        result.backend = safeStorage.isEncryptionAvailable() ? "available" : "unavailable";
        if (!safeStorage.isEncryptionAvailable()) {
            throw new Error("safeStorage 不可用（非 Electron 会话？）");
        }
        fs.mkdirSync(OUT_DIR, { recursive: true });
        for (const file of fs.readdirSync(SECRETS_DIR)) {
            if (!file.endsWith(".bin")) {
                continue;
            }
            const platform = file.split("@")[0];
            const buffer = fs.readFileSync(path.join(SECRETS_DIR, file));
            try {
                const plain = safeStorage.decryptString(buffer);
                // 落盘的是原样 JSON（`{ payload: { cookie }, savedAt }` 之类），
                // 具体信封形状由消费方解析，这里只做解密，不改结构。
                result.creds[platform] = plain;
            } catch (error) {
                result.creds[platform] = { error: String(error?.message || error) };
            }
        }
        fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 2), "utf8");
        // 只打印「解开了哪些平台 / 各字段长度」，不打印明文
        const summary = {};
        for (const [platform, value] of Object.entries(result.creds)) {
            summary[platform] =
                typeof value === "string"
                    ? { plainLength: value.length, preview: value.slice(0, 24) }
                    : value;
        }
        console.log("[decrypt]", JSON.stringify({ backend: result.backend, summary }));
    } catch (error) {
        console.error("[decrypt] FAILED", error);
        process.exitCode = 1;
    } finally {
        app.quit();
    }
});
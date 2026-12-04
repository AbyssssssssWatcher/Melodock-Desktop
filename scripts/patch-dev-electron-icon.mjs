/**
 * @file scripts/patch-dev-electron-icon.mjs
 * @description
 * 给**开发模式**用的 `node_modules/electron/dist/electron.exe` 换上 MeloDock 品牌图标。
 *
 * ## 为什么需要它
 *
 * 开发态跑的是 Electron 自带的 `electron.exe`（不是打包出来的 `MeloDock.exe`）。
 * Windows 的任务栏 / Alt+Tab / 窗口标题栏对「没有对应快捷方式」的进程，取的是
 * **进程 exe 的资源图标** —— 也就是 Electron 那颗默认的原子图标。于是即使
 * `app.setAppUserModelId()` 设了、`BrowserWindow.icon` 也换成了新 ICO，任务栏
 * 仍可能显示旧图标（用户复验反馈：「托盘正常，但任务栏还是老图标」）。
 *
 * 打包版不受影响：`forge.config.ts` 的 `packagerConfig.icon` 在 `package` 阶段
 * 已经由 electron-packager 用 rcedit 把 `MeloDock.exe` 的图标换成了 `res/logo.ico`。
 * 这个脚本只补「开发模式」这一种形态。
 *
 * ## 幂等 / 安全
 *
 * - 用 stamp（`electron.exe` 尺寸 + mtime + ico 的 sha256）判断是否需要重打：
 *   命中就零 IO 跳过；`npm install` 重装 electron 后指纹变化会自动重打。
 * - 首次打补丁前备份一份原始 exe（`.melodock-orig`），便于随时还原。
 * - rcedit 失败（最常见是 electron.exe 正在运行、文件被占用）**只警告、退出码 0**：
 *   本脚本挂在 `prestart`，绝不能因为图标补丁失败就阻断 `npm start`。
 * - 只改图标资源组，不改版本信息、不碰入口代码；数字签名会失效，但本地运行
 *   不需要校验签名（这是 electron-packager 打包时的标准操作）。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, copyFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ICON = path.join(ROOT, "res", "logo.ico");
const DIST = path.join(ROOT, "node_modules", "electron", "dist");
const EXE = path.join(DIST, "electron.exe");
const RCEDIT = path.join(ROOT, "node_modules", "rcedit", "bin", "rcedit-x64.exe");
const BACKUP = path.join(DIST, "electron.exe.melodock-orig");
const STAMP = path.join(DIST, ".melodock-dev-icon.json");

function sha256(file) {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 用尺寸 + mtime 快速判断 exe 是否被换过，避免每次启动都算 163MB 的 hash */
function fingerprint(file) {
    const stat = statSync(file);
    return `${stat.size}:${Math.round(stat.mtimeMs)}`;
}

function main() {
    if (process.platform !== "win32") {
        console.log("[dev-icon] 非 Windows，跳过");
        return;
    }
    if (!existsSync(EXE) || !existsSync(ICON) || !existsSync(RCEDIT)) {
        console.log("[dev-icon] electron.exe / logo.ico / rcedit 缺失，跳过");
        return;
    }

    const iconHash = sha256(ICON);
    const currentFingerprint = fingerprint(EXE);

    let stamp = null;
    try {
        stamp = JSON.parse(readFileSync(STAMP, "utf8"));
    } catch {
        // 首次运行 / stamp 损坏：按未打补丁处理
    }

    if (
        stamp &&
        stamp.iconHash === iconHash &&
        stamp.exeFingerprint === currentFingerprint
    ) {
        console.log("[dev-icon] 图标已是最新，跳过");
        return;
    }

    // 首次打补丁前留一份可还原的原始 exe
    try {
        if (!existsSync(BACKUP)) {
            copyFileSync(EXE, BACKUP);
            console.log("[dev-icon] 已备份原始 exe → electron.exe.melodock-orig");
        }
    } catch (error) {
        console.warn("[dev-icon] 备份失败（不阻断）：", error?.message ?? error);
    }

    try {
        execFileSync(RCEDIT, [EXE, "--set-icon", ICON], {
            stdio: "pipe",
            windowsHide: true,
        });
    } catch (error) {
        // 典型原因：开发模式正在运行，electron.exe 被占用。重启后由 prestart 再补。
        const detail = error?.stderr?.toString?.() || error?.message || String(error);
        console.warn("[dev-icon] 图标补丁失败（不影响启动）：", detail.trim());
        console.warn("[dev-icon] 若应用正在运行，请完全退出后重新执行「启动开发模式.bat」");
        return;
    }

    try {
        writeFileSync(
            STAMP,
            JSON.stringify(
                {
                    iconHash,
                    exeFingerprint: fingerprint(EXE),
                    patchedAt: new Date().toISOString(),
                },
                null,
                2,
            ),
            "utf8",
        );
    } catch (error) {
        console.warn("[dev-icon] stamp 写入失败（不阻断）：", error?.message ?? error);
    }
    console.log("[dev-icon] 开发模式 electron.exe 图标已更新为 MeloDock 品牌图标");
}

/**
 * 总兜底：本脚本是 `prestart` 钩子，**任何**意外都不能把 `npm start` 带崩。
 * 图标补丁只是锦上添花，启动本身远比它重要。
 */
try {
    main();
} catch (error) {
    console.warn("[dev-icon] 跳过（不影响启动）：", error?.message ?? error);
}


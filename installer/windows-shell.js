/**
 * @file installer/windows-shell.js
 * @description
 * Windows 任务栏 / 图标缓存集成。
 *
 * ## 为什么需要这个文件
 *
 * 安装版任务栏图标「卸载重装也不行」的真因不在 exe（PE 里 9 档新 ICO 已验证），
 * 而在 Shell 侧三个互相放大的问题：
 *
 * 1. **固定到任务栏的 .lnk 是用户态资产**：安装器只建桌面/开始菜单快捷方式，
 *    既不更新也不删除 `%APPDATA%\...\User Pinned\TaskBar\*.lnk`。旧固定项自带
 *    旧 `IconLocation` 与 property store，运行窗口 AppID 相同时会被并入该按钮，
 *    显示的是**固定项的图标**而不是新 exe 的图标 → 换 exe 完全无效。
 * 2. **图标缓存以「路径 + 文件大小」为键**：MeloDock.exe 换 .rsrc 后大小恒定
 *    （163351552 B），explorer 内存 SystemImageList 与 iconcache_custom_stream.db
 *    判定「无需重读」，文件换了但显示还是旧图。
 * 3. **AppUserModelID 从未注册显式图标**：`app.setAppUserModelId(id)` 只设了裸
 *    ID，`HKCU\Software\Classes\AppUserModelId\<id>` 下的 DisplayName / IconUri
 *    完全没写，跳转列表与任务栏兜底显示没有正确来源。
 *
 * 所以安装收尾必须按顺序做：注册 AppID 显式图标 → 补齐所有快捷方式的 AppID
 * → 刷新固定项图标/索引 → 最后广播 Shell 变更并重建图标缓存（通知放最后才能
 * 把前面的改动一起刷进去）。全部失败都只记日志，不阻断安装。
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { shell } = require("electron");

const APP_NAME = "MeloDock";
const EXE_NAME = "MeloDock.exe";
const SHORTCUT_NAME = `${APP_NAME}.lnk`;
const APP_USER_MODEL_ID = "com.melodock.desktop";
const APP_USER_MODEL_ID_KEY = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_USER_MODEL_ID}`;

/**
 * 写一个注册表值（失败向上抛，由调用方收敛成 warning）。
 *
 * @param {string} key 注册表键
 * @param {string} name 值名
 * @param {string} type 类型（REG_SZ / REG_DWORD）
 * @param {string} data 数据
 * @returns {void}
 */
function regAdd(key, name, type, data) {
    execFileSync("reg", ["add", key, "/v", name, "/t", type, "/d", data, "/f"], {
        windowsHide: true,
        stdio: "ignore",
    });
}

/**
 * 注册 AppUserModelID 级别的显式显示名与图标。
 *
 * 注意值名是 `IconUri`（不是 IconPath），数据形如 `D:\...\MeloDock.exe,0`。
 *
 * @param {string} exePath 主程序 exe
 * @param {(message: string) => void} log 日志函数
 * @returns {boolean} 是否成功
 */
function registerAppUserModelIcon(exePath, log) {
    try {
        regAdd(APP_USER_MODEL_ID_KEY, "DisplayName", "REG_SZ", APP_NAME);
        regAdd(APP_USER_MODEL_ID_KEY, "IconUri", "REG_SZ", `${exePath},0`);
        log(`AppUserModelID 显示名/图标已注册：${APP_USER_MODEL_ID_KEY}`);
        return true;
    } catch (error) {
        log(`AppUserModelID 图标注册失败（不阻断）：${error.message}`);
        return false;
    }
}

/**
 * 桌面 / 开始菜单快捷方式可能由 PowerShell 后备分支创建（WScript.Shell 写不了
 * `System.AppUserModel.ID`），这里统一用 IShellLink 的 "update" 把 AppID 补回去，
 * 避免任务栏分组与固定项分裂成两条。
 *
 * @param {string} installDir 安装目录
 * @param {(message: string) => void} log 日志函数
 * @returns {number} 成功补齐的数量
 */
function ensureShortcutAppIds(installDir, log) {
    const exePath = path.join(installDir, EXE_NAME);
    const appData = process.env.APPDATA || "";
    const desktop = process.env.USERPROFILE
        ? path.join(process.env.USERPROFILE, "Desktop")
        : "";
    const targets = [
        desktop ? path.join(desktop, SHORTCUT_NAME) : "",
        appData
            ? path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", APP_NAME, SHORTCUT_NAME)
            : "",
    ].filter(Boolean);

    let fixed = 0;
    for (const lnk of targets) {
        if (!fs.existsSync(lnk)) {
            continue;
        }
        try {
            const current = shell.readShortcutLink(lnk);
            if ((current.target || "").toLowerCase() !== exePath.toLowerCase()) {
                continue;
            }
            if (current.appUserModelId === APP_USER_MODEL_ID && current.iconIndex === 0) {
                continue;
            }
            const ok = shell.writeShortcutLink(lnk, "update", {
                ...current,
                icon: exePath,
                iconIndex: 0,
                appUserModelId: APP_USER_MODEL_ID,
                description: "MeloDock 本地音乐播放器",
            });
            if (ok) {
                fixed += 1;
            }
        } catch (error) {
            log(`补齐快捷方式 AppID 失败（不阻断）：${lnk}：${error.message}`);
        }
    }
    return fixed;
}

/**
 * 刷新「固定到任务栏」的旧快捷方式。
 *
 * 只处理 target 精确指向本次 exe 的 .lnk，用 "update" 保留用户自定义参数、
 * 仅覆盖图标/索引/AppID/描述 —— 不改 Taskband 二进制、不删用户固定项，
 * 用户的任务栏顺序保持不变。
 *
 * @param {string} exePath 主程序 exe
 * @param {(message: string) => void} log 日志函数
 * @returns {number} 刷新的固定项数量
 */
function refreshPinnedTaskbarShortcut(exePath, log) {
    const appData = process.env.APPDATA || "";
    if (!appData) {
        return 0;
    }
    const pinnedDir = path.join(
        appData,
        "Microsoft",
        "Internet Explorer",
        "Quick Launch",
        "User Pinned",
        "TaskBar",
    );
    if (!fs.existsSync(pinnedDir)) {
        return 0;
    }

    let refreshed = 0;
    for (const name of fs.readdirSync(pinnedDir)) {
        if (!name.toLowerCase().endsWith(".lnk")) {
            continue;
        }
        const lnk = path.join(pinnedDir, name);
        let current;
        try {
            current = shell.readShortcutLink(lnk);
        } catch {
            continue;
        }
        if ((current.target || "").toLowerCase() !== exePath.toLowerCase()) {
            continue;
        }
        try {
            const ok = shell.writeShortcutLink(lnk, "update", {
                ...current,
                icon: exePath,
                iconIndex: 0,
                appUserModelId: APP_USER_MODEL_ID,
                description: "MeloDock 本地音乐播放器",
            });
            if (ok) {
                refreshed += 1;
                log(`已刷新任务栏固定项：${lnk}`);
            }
        } catch (error) {
            log(`刷新任务栏固定项失败（不阻断）：${lnk}：${error.message}`);
        }
    }
    return refreshed;
}

/**
 * 通知 Shell 重建图标缓存。
 *
 * - `SHChangeNotify(SHCNE_ASSOCCHANGED)`：广播文件关联变更，让 explorer 丢弃
 *   并重建 SystemImageList；用 `-EncodedCommand` 传 PowerShell，避开 here-string
 *   与引号转义。
 * - `ie4uinit.exe -show`：Win10/11 重建 `iconcache_*.db`，不重启 explorer。
 *
 * 两者都失败也不影响安装结果（用户可手动取消固定/重新固定）。
 *
 * @param {(message: string) => void} log 日志函数
 * @returns {void}
 */
function refreshShellIcons(log) {
    const psScript = [
        "Add-Type -TypeDefinition @'",
        "using System;",
        "using System.Runtime.InteropServices;",
        "public static class ShellNotify {",
        '  [DllImport("shell32.dll")] public static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);',
        "}",
        "'@",
        "[ShellNotify]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)",
    ].join("\n");
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    try {
        execFileSync(
            "powershell",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
            { windowsHide: true, stdio: "ignore", timeout: 15000 },
        );
    } catch (error) {
        log(`SHChangeNotify 失败（不阻断）：${error.message}`);
    }
    try {
        execFileSync("ie4uinit.exe", ["-show"], {
            windowsHide: true,
            stdio: "ignore",
            timeout: 15000,
        });
    } catch (error) {
        log(`ie4uinit -show 失败（不阻断）：${error.message}`);
    }
}

/**
 * 安装收尾统一入口：把任务栏图标链路一次性修好。
 *
 * @param {string} installDir 安装目录
 * @param {(message: string) => void} log 日志函数
 * @returns {{appIdIcon: boolean, shortcutsFixed: number, pinnedRefreshed: number}} 结果
 */
function applyTaskbarIconFix(installDir, log) {
    const exePath = path.join(installDir, EXE_NAME);
    const appIdIcon = registerAppUserModelIcon(exePath, log);
    const shortcutsFixed = ensureShortcutAppIds(installDir, log);
    const pinnedRefreshed = refreshPinnedTaskbarShortcut(exePath, log);
    // 通知必须在最后：前面的注册表/快捷方式改动要一起被刷进图标缓存
    refreshShellIcons(log);
    return { appIdIcon, shortcutsFixed, pinnedRefreshed };
}

module.exports = {
    applyTaskbarIconFix,
    APP_USER_MODEL_ID,
    APP_USER_MODEL_ID_KEY,
};

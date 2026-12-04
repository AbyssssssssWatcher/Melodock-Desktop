/**
 * @file installer/uninstall.js
 * @description
 * 图形卸载器的**全部业务**：数据路径解析、卸载信息、卸载执行、卸载器运行时落地。
 *
 * 为什么独立成文件：安装器（`main.js`）与卸载器共用同一份应用代码（精简运行时里
 * 落地为解包后的 `resources/app/`），`--uninstall` 时不能走安装逻辑（精简运行时里
 * 没有 payload.zip），把两套流程分开最清楚。
 *
 * ## 用户数据分两部分（与卸载页上的两个勾选项一一对应）
 *
 * ① 账号 / 收藏歌单 / 软件设置：
 *    `%APPDATA%\MeloDock`（整包，含 config.json、accounts.json、secrets/、
 *    qq-api/、IndexedDB/、皮肤包、音源脚本、插件、日志、Chromium 缓存）
 *    + `%APPDATA%\musicfree-plugin-storage`（注意在 MeloDock 目录**外**）
 *    + `%LOCALAPPDATA%\MeloDock`（Squirrel 1.0.0 残留）
 *
 * ② 歌曲缓存（**不含下载歌曲**）：
 *    `config.json` 的 `cache.dir`（本机 F:\Music\cache）里的 `.mdc`；未配置时是
 *    `%APPDATA%\MeloDock\media-cache`。索引 `media-cache-index.json` 单独在
 *    userData 根目录，也要删。
 *
 * **绝不删除**：`download.path` 指向的下载歌曲、`theme.bgImage` 指向的用户图片、
 * `localMusic.watchDir`、用户音乐目录里的 `.lrc` / `lyrics/`。
 *
 * ## 程序文件怎么删
 *
 * 卸载器自己就躺在 `<installDir>\uninstaller\` 里，运行中的进程删不掉自身目录。
 * 沿用老 `uninstall.cmd` 的做法：在 `%TEMP%` 写一个延时 cleanup 脚本，等本进程
 * 退出后 `rd /s /q` 整个安装目录，再自删脚本。
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { extractZip } = require("./zip-extract");

const APP_NAME = "MeloDock";
const EXE_NAME = "MeloDock.exe";
const SHORTCUT_NAME = `${APP_NAME}.lnk`;
const RUNTIME_DIR_NAME = "uninstaller";
const RUNTIME_ZIP_NAME = "uninstaller-runtime.zip";
const RUNTIME_EXE_NAME = "MeloDock-Setup.exe";
const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}`;
const APP_USER_MODEL_ID_KEY = `HKCU\\Software\\Classes\\AppUserModelId\\com.melodock.desktop`;
const PROTOCOL_KEY = `HKCU\\Software\\Classes\\musicfree`;
const CLEANUP_SCRIPT_NAME = "melodock-uninstall-cleanup.cmd";

/**
 * 解析所有用户数据路径。
 *
 * `cache.dir` / `download.path` 必须读运行时 config.json —— 它们可能指向任意用户
 * 目录，写死默认路径会漏删缓存、更可能误删下载歌曲。
 *
 * @returns {{
 *   userData: string, pluginStorage: string, legacyLocal: string,
 *   cacheDir: string, cacheConfigured: boolean, cacheIndex: string,
 *   downloadDir: string
 * }} 路径集合
 */
function resolveDataPaths() {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const userData = path.join(appData, APP_NAME);

    let cacheDir = path.join(userData, "media-cache");
    let cacheConfigured = false;
    let downloadDir = "";
    try {
        const config = JSON.parse(fs.readFileSync(path.join(userData, "config.json"), "utf8"));
        if (typeof config["cache.dir"] === "string" && config["cache.dir"].trim()) {
            cacheDir = config["cache.dir"].trim();
            cacheConfigured = true;
        }
        if (typeof config["download.path"] === "string") {
            downloadDir = config["download.path"].trim();
        }
    } catch {
        // config.json 不存在（已清理过）时用默认路径，不影响卸载
    }

    return {
        userData,
        pluginStorage: path.join(appData, "musicfree-plugin-storage"),
        legacyLocal: path.join(localAppData, APP_NAME),
        cacheDir,
        cacheConfigured,
        cacheIndex: path.join(userData, "media-cache-index.json"),
        downloadDir,
    };
}

/**
 * 递归统计目录体积（只用于卸载页展示，失败按 0 处理）。
 *
 * @param {string} target 目录路径
 * @returns {number} 字节数
 */
function dirSize(target) {
    let total = 0;
    const walk = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                try {
                    total += fs.statSync(full).size;
                } catch {
                    // 单个文件被占用不影响统计
                }
            }
        }
    };
    if (fs.existsSync(target)) {
        walk(target);
    }
    return total;
}

/**
 * 判断 child 是否严格位于 parent 之内。
 *
 * @param {string} parent 父目录
 * @param {string} child 子路径
 * @returns {boolean} 是否为子路径
 */
function isInside(parent, child) {
    return child.toLowerCase().startsWith(parent.toLowerCase() + path.sep);
}

/**
 * 判断「整目录删除缓存」会不会把下载歌曲一起卷进去。
 *
 * 正常配置是 `download.path = F:\Music`、`cache.dir = F:\Music\cache`
 * （缓存是下载目录的**子**目录），此时删缓存目录是安全的。
 * 危险的是用户把 `cache.dir` 配成下载目录本身或它的上级 —— 那样 `rd /s /q`
 * 会连下载的歌一起删掉，违背「歌曲缓存不包含下载歌曲」的承诺。
 *
 * @param {string} cacheDir 缓存目录
 * @param {string} downloadDir 下载目录（可为空）
 * @returns {boolean} true 表示必须改用逐文件清理
 */
function cacheWouldSwallowDownloads(cacheDir, downloadDir) {
    if (!downloadDir) {
        return false;
    }
    const normalize = (value) => path.resolve(value).toLowerCase().replace(/[\\/]+$/, "");
    const cache = normalize(cacheDir);
    const download = normalize(downloadDir);
    return download === cache || isInside(cache, download);
}

/**
 * 删除歌曲缓存，且**绝不误删下载歌曲**。
 *
 * 缓存与下载目录不重合时整目录删（最干净）；一旦重合，退化为逐文件扫描，
 * 只删 `.mdc` 播放缓存文件，其它文件（下载的 mp3/flac、封面、歌词）一律保留。
 * 索引 `media-cache-index.json` 在 userData 根目录，由调用方单独删。
 *
 * @param {string} cacheDir 缓存目录
 * @param {string} downloadDir 下载目录
 * @param {string[]} warnings 警告收集器
 * @param {(message: string) => void} log 日志函数
 * @returns {void}
 */
function removeMediaCache(cacheDir, downloadDir, warnings, log) {
    if (!cacheDir || !fs.existsSync(cacheDir)) {
        return;
    }
    if (!cacheWouldSwallowDownloads(cacheDir, downloadDir)) {
        removePath(cacheDir, warnings, log);
        return;
    }

    let removed = 0;
    const walk = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && /\.mdc$/i.test(entry.name)) {
                try {
                    fs.rmSync(full, { force: true });
                    removed += 1;
                } catch (error) {
                    warnings.push(`无法删除缓存文件 ${full}：${error.message}`);
                }
            }
        }
    };
    walk(cacheDir);
    log(`缓存与下载目录重合，已按文件清理 ${removed} 个 .mdc（下载歌曲保留）：${cacheDir}`);
}

/**
 * 定位安装目录。
 *
 * 卸载器 exe 恒为 `<installDir>\uninstaller\MeloDock-Setup.exe`；手工从别处
 * 启动 `--uninstall` 时回落到注册表的 `InstallLocation`。
 *
 * @returns {string} 安装目录
 */
function resolveInstallDir() {
    const exec = process.execPath;
    if (path.basename(path.dirname(exec)).toLowerCase() === RUNTIME_DIR_NAME.toLowerCase()) {
        return path.dirname(path.dirname(exec));
    }
    try {
        const out = execFileSync("reg", ["query", UNINSTALL_KEY, "/v", "InstallLocation"], {
            encoding: "utf8",
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
        });
        const match = out.match(/InstallLocation\s+REG_SZ\s+(.+?)\s*$/m);
        if (match && match[1]) {
            return match[1].trim();
        }
    } catch {
        // 注册表项可能已被手动删除
    }
    return path.dirname(path.dirname(exec));
}

/**
 * 取 Electron 的 resources 目录；普通 Node 下（离线自检）回落到本地 resources/。
 *
 * @returns {string} resources 路径
 */
function getResourcesPath() {
    return process.resourcesPath || path.join(__dirname, "resources");
}

/**
 * 读版本号（精简运行时里保留了 build-info.json）。
 *
 * @returns {string} 版本号
 */
function readVersion() {
    try {
        const info = JSON.parse(
            fs.readFileSync(path.join(getResourcesPath(), "build-info.json"), "utf8"),
        );
        if (typeof info.version === "string") {
            return info.version;
        }
    } catch {
        // 忽略
    }
    return "";
}

/**
 * 卸载页首屏信息。
 *
 * @returns {object} 供 `installer:get-info` 在 --uninstall 模式下返回
 */
function getUninstallInfo() {
    const paths = resolveDataPaths();
    const logoPath = path.join(getResourcesPath(), "logo.png");
    return {
        mode: "uninstall",
        appName: APP_NAME,
        version: readVersion(),
        logoUrl: fs.existsSync(logoPath) ? pathToFileURL(logoPath).href : "",
        installDir: resolveInstallDir(),
        userDataDir: paths.userData,
        cacheDir: paths.cacheDir,
        cacheConfigured: paths.cacheConfigured,
        downloadDir: paths.downloadDir,
        accountBytes:
            dirSize(paths.userData) + dirSize(paths.pluginStorage) + dirSize(paths.legacyLocal),
        cacheBytes: dirSize(paths.cacheDir),
        accountExists:
            fs.existsSync(paths.userData) ||
            fs.existsSync(paths.pluginStorage) ||
            fs.existsSync(paths.legacyLocal),
        cacheExists: fs.existsSync(paths.cacheDir),
        cacheOverlapsDownload: cacheWouldSwallowDownloads(paths.cacheDir, paths.downloadDir),
    };
}

/**
 * 安装时把「精简卸载器运行时」落地到 `<installDir>\uninstaller\`。
 *
 * 运行时来自安装器 `resources/uninstaller-runtime.zip`（构建脚本生成，不含
 * payload.zip），里面是同一个 Electron 安装器，只是没有 150MB 的主应用包。
 * 应用代码以解包后的 `resources/app/` 落地（旧包可能是 `resources/app.asar`），
 * 落地后校验入口文件，失败只回退到命令行卸载、不阻断安装。
 *
 * @param {string} installDir 安装目录
 * @param {(message: string) => void} log 日志函数
 * @returns {Promise<{ok: boolean, exePath?: string, reason?: string}>} 结果
 */
async function installUninstallerRuntime(installDir, log) {
    const zipPath = path.join(getResourcesPath(), RUNTIME_ZIP_NAME);
    if (!fs.existsSync(zipPath)) {
        return { ok: false, reason: `找不到 ${RUNTIME_ZIP_NAME}` };
    }
    const target = path.join(installDir, RUNTIME_DIR_NAME);
    try {
        fs.rmSync(target, { recursive: true, force: true });
        fs.mkdirSync(target, { recursive: true });
        await extractZip(zipPath, target, {
            shouldAbort: () => false,
            onEntry: () => {},
        });
        const exePath = path.join(target, RUNTIME_EXE_NAME);
        if (!fs.existsSync(exePath)) {
            return { ok: false, reason: "卸载器运行时不完整，缺少入口文件" };
        }
        // 新版运行时是解包后的 resources/app/（绕开 asar）；旧包仍可能是 resources/app.asar
        const entryMain = path.join(target, "resources", "app", "main.js");
        const legacyAsar = path.join(target, "resources", "app.asar");
        if (!fs.existsSync(entryMain) && !fs.existsSync(legacyAsar)) {
            return { ok: false, reason: "卸载器运行时不完整，缺少入口文件" };
        }
        log(`图形卸载器已落地：${exePath}`);
        return { ok: true, exePath };
    } catch (error) {
        log(`图形卸载器运行时解压失败：${error.message}`);
        return { ok: false, reason: "运行时解压失败，已保留命令行卸载" };
    }
}

/**
 * 删除一个路径（文件/目录），失败只记录、不抛出。
 *
 * @param {string} target 路径
 * @param {string[]} warnings 警告收集器
 * @param {(message: string) => void} log 日志函数
 * @returns {void}
 */
function removePath(target, warnings, log) {
    if (!target || !fs.existsSync(target)) {
        return;
    }
    try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        log(`已删除：${target}`);
    } catch (error) {
        warnings.push(`无法删除 ${target}：${error.message}`);
        log(`删除失败：${target}：${error.message}`);
    }
}

/**
 * 删除桌面 / 开始菜单 / 任务栏固定项里指向本 exe 的快捷方式。
 *
 * 固定项只删 target 精确匹配的（不碰用户其它固定项）。
 *
 * @param {string} installDir 安装目录
 * @param {string[]} warnings 警告收集器
 * @param {(message: string) => void} log 日志函数
 * @returns {void}
 */
function removeShortcuts(installDir, warnings, log) {
    const { shell } = require("electron");
    const exePath = path.join(installDir, EXE_NAME);
    const appData = process.env.APPDATA || "";
    const desktop = process.env.USERPROFILE
        ? path.join(process.env.USERPROFILE, "Desktop", SHORTCUT_NAME)
        : "";
    const startMenuDir = appData
        ? path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", APP_NAME)
        : "";

    for (const lnk of [
        desktop,
        startMenuDir ? path.join(startMenuDir, SHORTCUT_NAME) : "",
        appData
            ? path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", SHORTCUT_NAME)
            : "",
    ].filter(Boolean)) {
        removePath(lnk, warnings, log);
    }
    if (startMenuDir && fs.existsSync(startMenuDir)) {
        try {
            fs.rmdirSync(startMenuDir);
        } catch {
            // 目录里有别的文件就留着
        }
    }

    const pinnedDir = appData
        ? path.join(appData, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar")
        : "";
    if (pinnedDir && fs.existsSync(pinnedDir)) {
        for (const name of fs.readdirSync(pinnedDir)) {
            if (!name.toLowerCase().endsWith(".lnk")) {
                continue;
            }
            const lnk = path.join(pinnedDir, name);
            try {
                const current = shell.readShortcutLink(lnk);
                if ((current.target || "").toLowerCase() === exePath.toLowerCase()) {
                    removePath(lnk, warnings, log);
                }
            } catch {
                // 读不了的 .lnk 不动
            }
        }
    }
}

/**
 * 删除注册表项（失败只记录）。
 *
 * @param {string[]} warnings 警告收集器
 * @param {(message: string) => void} log 日志函数
 * @returns {void}
 */
function removeRegistryKeys(warnings, log) {
    for (const key of [UNINSTALL_KEY, APP_USER_MODEL_ID_KEY, PROTOCOL_KEY]) {
        try {
            execFileSync("reg", ["delete", key, "/f"], {
                windowsHide: true,
                stdio: "ignore",
            });
            log(`注册表已删除：${key}`);
        } catch (error) {
            // 键不存在也会返回非零，属正常情况，不进 warnings
            log(`注册表项跳过（不存在或无权限）：${key}`);
        }
    }
}

/**
 * 结束正在运行的 MeloDock.exe，等它把文件句柄放掉。
 *
 * @param {(message: string) => void} log 日志函数
 * @returns {void}
 */
function closeRunningApp(log) {
    try {
        const result = spawnSync("taskkill", ["/F", "/IM", EXE_NAME], {
            windowsHide: true,
            stdio: "ignore",
        });
        log(`结束进程 ${EXE_NAME}：${result.status === 0 ? "已结束" : "未运行"}`);
    } catch (error) {
        log(`结束进程失败（不阻断）：${error.message}`);
    }
    // 同步等待一小段，让文件句柄释放（卸载器不依赖 UI 响应性）
    const until = Date.now() + 900;
    while (Date.now() < until) {
        // busy wait：这里必须阻塞，后面的删除不能抢在进程退出前
    }
}

/**
 * 写一个延时 cleanup 脚本，等本进程退出后删掉整个安装目录（含卸载器自身）。
 *
 * @param {string} installDir 安装目录
 * @param {string[]} warnings 警告收集器
 * @param {(message: string) => void} log 日志函数
 * @returns {void}
 */
function scheduleInstallDirRemoval(installDir, warnings, log) {
    const cleanupPath = path.join(os.tmpdir(), CLEANUP_SCRIPT_NAME);
    const lines = [
        "@echo off",
        "ping -n 6 127.0.0.1 >nul",
        `rd /s /q "${installDir}"`,
        'del /f /q "%~f0"',
        "",
    ];
    try {
        fs.writeFileSync(cleanupPath, lines.join("\r\n"), { encoding: "ascii" });
        const child = spawn(
            process.env.ComSpec || "cmd.exe",
            ["/d", "/s", "/c", `start "" /min "${cleanupPath}"`],
            { detached: true, stdio: "ignore", windowsHide: true },
        );
        child.unref();
        log(`已安排延时清理安装目录：${installDir}`);
    } catch (error) {
        warnings.push(`程序文件清理脚本启动失败：${error.message}（可手动删除 ${installDir}）`);
        log(`延时清理失败：${error.message}`);
    }
}

/**
 * 执行卸载。
 *
 * @param {{keepAccountData?: boolean, keepMediaCache?: boolean}} options 卸载页勾选项
 * @param {(progress: {percent: number, label: string, file: string}) => void} onProgress 进度回调
 * @param {(message: string) => void} log 日志函数
 * @returns {Promise<{ok: boolean, installDir: string, removed: string[], kept: string[], warnings: string[]}>} 结果
 */
async function runUninstall(options, onProgress, log) {
    const keepAccount = Boolean(options && options.keepAccountData);
    const keepCache = Boolean(options && options.keepMediaCache);
    const paths = resolveDataPaths();
    const installDir = resolveInstallDir();
    const warnings = [];
    const removed = [];
    const kept = [];

    const progress = (percent, label) => onProgress({ percent, label, file: "" });

    progress(8, "正在结束 MeloDock 进程…");
    closeRunningApp(log);

    progress(24, "正在删除快捷方式…");
    removeShortcuts(installDir, warnings, log);
    removed.push("桌面 / 开始菜单 / 任务栏固定快捷方式");

    progress(40, "正在清理注册表…");
    removeRegistryKeys(warnings, log);
    removed.push("卸载项 / AppUserModelID / musicfree 协议注册");

    progress(55, keepAccount ? "正在保留账号与设置…" : "正在删除账号、收藏与设置…");
    if (!keepAccount) {
        // 缓存目录位于 userData 内、且用户要保留缓存时，逐项删以便留下 media-cache
        const cacheInsideUserData =
            keepCache && !paths.cacheConfigured && isInside(paths.userData, paths.cacheDir);
        if (cacheInsideUserData && fs.existsSync(paths.userData)) {
            for (const name of fs.readdirSync(paths.userData)) {
                if (name.toLowerCase() === "media-cache") {
                    continue;
                }
                removePath(path.join(paths.userData, name), warnings, log);
            }
            log("已保留 userData 内的 media-cache（用户选择保留歌曲缓存）");
        } else {
            removePath(paths.userData, warnings, log);
        }
        removePath(paths.pluginStorage, warnings, log);
        removePath(paths.legacyLocal, warnings, log);
        removed.push("账号登录态 / 收藏歌单 / 播放记录 / 软件与皮肤设置 / 音源脚本 / 插件");
    } else {
        kept.push(`账号、收藏歌单与软件设置（${paths.userData}）`);
    }

    progress(75, keepCache ? "正在保留歌曲缓存…" : "正在删除歌曲缓存…");
    if (!keepCache) {
        removeMediaCache(paths.cacheDir, paths.downloadDir, warnings, log);
        removePath(paths.cacheIndex, warnings, log);
        removed.push(`歌曲缓存（${paths.cacheDir}）`);
    } else {
        kept.push(`歌曲缓存（${paths.cacheDir}）`);
    }
    kept.push(`下载的歌曲${paths.downloadDir ? `（${paths.downloadDir}）` : ""}始终保留`);

    progress(90, "正在清理程序文件…");
    scheduleInstallDirRemoval(installDir, warnings, log);
    removed.push(`安装目录（${installDir}，退出后自动删除）`);

    progress(100, "卸载完成");
    log(
        `卸载完成：keepAccount=${keepAccount} keepCache=${keepCache}，警告 ${warnings.length} 条`,
    );
    return { ok: true, installDir, removed, kept, warnings };
}

module.exports = {
    getUninstallInfo,
    installUninstallerRuntime,
    runUninstall,
    resolveInstallDir,
    RUNTIME_DIR_NAME,
    RUNTIME_EXE_NAME,
};

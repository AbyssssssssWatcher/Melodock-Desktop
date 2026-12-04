/**
 * @file installer/main.js
 * @description
 * MeloDock 图形安装器的主进程。
 *
 * ## 这个程序是什么
 *
 * 一个**独立的最小 Electron 应用**（不带 React / webpack / 打包器），取代
 * `@electron-forge/maker-squirrel` 那个没有界面、不能选路径、按钮是系统原生的
 * bootstrapper。它自身被打包成 `MeloDock-Setup.exe`，安装时做四件事：
 *
 * 1. 把 `payload.zip`（`electron-forge package` 的产物压缩包）解到用户选的目录；
 * 2. 建桌面 + 开始菜单快捷方式；
 * 3. 写 HKCU 卸载注册表项（「应用和功能」里能看到、能卸）；
 * 4. 在安装目录写一个 `uninstall.cmd` 负责卸载（不自带卸载器，省 160MB）。
 *
 * ## 用户数据为什么不会丢
 *
 * 安装目录默认 `C:\Program Files\MeloDock`（`%ProgramFiles%` 下，跟着系统盘走），
 * 用户数据在 `%APPDATA%\MeloDock`（`app.getPath("userData")`）—— 两个完全不同的
 * 目录。覆盖安装只覆盖前者，本文件（含 `uninstall.cmd`）**任何路径下都不会**碰后者。
 *
 * ## 为什么要管理员权限
 *
 * `C:\Program Files` 对普通用户只读，所以安装器 exe 的清单是
 * `requireAdministrator`（见 `scripts/build-installer.mjs` 的 `win32metadata`）：
 * 双击时先弹 UAC，拿到管理员令牌再干活。注意**只有安装器提权**，主应用
 * `MeloDock.exe` 仍然是 `asInvoker` —— 用户日常运行时不该再弹 UAC。
 *
 * 提权之后仍然可能写不进去（组策略把 `Program Files` 的 ACL 改过、安装在只读盘、
 * 目标被占用等），所以 `runInstall()` 在解压前会做一次**写权限预检**：
 * 目标不存在就先 `mkdir -p`，已存在就写一个临时探针文件再删掉。
 * 失败时给的是人话，不是裸的 `EPERM`。
 *
 * ## 卸载也要能删 `Program Files`
 *
 * 安装时生成的 `uninstall.cmd` 开头会自检管理员身份，不是管理员就用
 * `powershell Start-Process -Verb RunAs` 把自己重新拉起来，否则删不掉
 * `Program Files` 里的文件。
 *
 * ## 无人值守安装
 *
 * `MeloDock-Setup.exe --silent --dir=D:\Program Files` 不建窗口，直接装到
 * `D:\Program Files\MeloDock`（`--dir` 同样走补子目录规则），结果以一行 JSON
 * 打到 stdout，退出码 0/1。用于自动化测试与批量部署。
 */

"use strict";

const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { extractZip, inspectZip } = require("./zip-extract");
const { ensureAppDir } = require("./path-rules");
const uninstaller = require("./uninstall");
const windowsShell = require("./windows-shell");

/** 进度推送频道（与 preload.js 保持一致） */
const PROGRESS_CHANNEL = "installer:progress";

/** 产品标识：快捷方式名、注册表键名、开始菜单文件夹名统一用它 */
const APP_NAME = "MeloDock";

/** 安装目录里的主程序文件名 */
const EXE_NAME = "MeloDock.exe";

/** 安装目录里的卸载脚本名 */
const UNINSTALL_NAME = "uninstall.cmd";

/** 桌面快捷方式 / 开始菜单快捷方式的目标文件名 */
const SHORTCUT_NAME = `${APP_NAME}.lnk`;

/** HKCU 下的「应用和功能」注册表项 */
const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}`;

/** 任务栏分组用的 AppUserModelID（与主应用 win32metadata 里的 appBundleId 对齐） */
const APP_USER_MODEL_ID = "com.melodock.desktop";

/** 窗口尺寸：需求指定的固定尺寸，不可缩放 */
const WINDOW_WIDTH = 880;
const WINDOW_HEIGHT = 560;

/** 命令行 `--silent`：不建窗口，装完直接退出（无人值守 / 自动化测试用） */
const SILENT = process.argv.includes("--silent");

/**
 * 命令行 `--uninstall`：以**图形卸载器**模式启动。
 *
 * 复用同一份应用代码（精简运行时里落地为解包后的 `resources/app/`）与同一份
 * index.html（卸载页与安装页共用一套 CSS），运行时是构建脚本落地的精简副本
 * （不含 150MB payload.zip）。注册表 `UninstallString` 指向它并带上这个参数。
 */
const UNINSTALL_MODE = process.argv.includes("--uninstall");

/** 进度权重：解压占大头，其余阶段留给收尾，保证进度条只会前进 */
const PROGRESS_RANGE = {
    prepare: [0, 4],
    extract: [4, 86],
    shortcut: [86, 92],
    uninstaller: [92, 97],
    done: [97, 100],
};

/** @type {BrowserWindow | null} */
let mainWindow = null;

/** 本次安装的运行时状态 */
const state = {
    /** 是否正在安装（防重复点击） */
    installing: false,
    /** 解压是否被要求中止 */
    aborted: false,
    /** zip 清单缓存（`inspectZip` 结果） */
    payloadInfo: null,
    /** 安装完成后的目录，供 finish() 使用 */
    installedDir: null,
    /** 是否正在卸载（防重复点击） */
    uninstalling: false,
};

/** 安装日志：写 `%TEMP%\melodock-setup.log`，用户反馈问题时可直接发这个文件 */
const LOG_PATH = path.join(os.tmpdir(), "melodock-setup.log");

/**
 * 记一行日志（同时写文件与标准输出，方便从终端启动时直接看）。
 *
 * @param {string} message 日志内容
 * @returns {void}
 */
function log(message) {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    try {
        fs.appendFileSync(LOG_PATH, line, "utf8");
    } catch {
        // 日志写不进去不能影响安装
    }
    try {
        process.stdout.write(line);
    } catch {
        // 没有控制台时忽略
    }
}

/* -------------------------------------------------------------------------- */
/*                                   路径                                     */
/* -------------------------------------------------------------------------- */

/**
 * 解析安装器自身的版本号。
 *
 * 打包后从 `resources/build-info.json` 读（构建脚本写进去的、跟随主应用版本）；
 * 直接用 `electron installer` 跑源码时退回读仓库根的 `package.json`。
 *
 * @returns {string} 形如 `1.0.0`
 */
function resolveVersion() {
    const packagedInfo = readPackagedBuildInfo();
    if (packagedInfo && typeof packagedInfo.version === "string") {
        return packagedInfo.version;
    }
    try {
        const rootPkgPath = path.resolve(__dirname, "..", "package.json");
        const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8"));
        if (typeof rootPkg.version === "string") {
            return rootPkg.version;
        }
    } catch {
        // 落在安装器目录以外的地方运行（理论不会发生），继续往下兜底
    }
    return "0.0.0";
}

/**
 * 读取构建脚本生成的 `resources/build-info.json`（仅打包后存在）。
 *
 * @returns {{version?: string, payloadBytes?: number} | null} 构建信息
 */
function readPackagedBuildInfo() {
    try {
        const infoPath = path.join(process.resourcesPath, "build-info.json");
        if (!fs.existsSync(infoPath)) {
            return null;
        }
        return JSON.parse(fs.readFileSync(infoPath, "utf8"));
    } catch {
        return null;
    }
}

/**
 * 定位 `payload.zip`。
 *
 * 打包后放在 `resources/` 下（构建脚本用 `extraResource` 拷进去），
 * 源码方式运行时就在 `installer/` 目录里。
 *
 * @returns {string} 压缩包绝对路径
 */
function resolvePayloadPath() {
    const candidates = [
        path.join(process.resourcesPath, "payload.zip"),
        path.join(__dirname, "payload.zip"),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) {
        throw new Error(
            "找不到 payload.zip。请先执行 `npm run installer` 生成安装包（构建脚本会打包并压缩主应用）。",
        );
    }
    return found;
}

/**
 * 定位 logo（界面左上角 + 窗口图标）。
 *
 * @returns {string | null} 存在的 logo 路径
 */
function resolveLogoPath() {
    const candidates = [
        path.join(process.resourcesPath, "logo.png"),
        path.resolve(__dirname, "..", "res", "logo.png"),
    ];
    return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * 解析命令行 `--dir=<path>`，用于无人值守安装 / 自动化测试时预填安装目录。
 *
 * 返回值只做「相对路径转绝对路径」，分隔符统一和补子目录交给
 * `path-rules.js` 的 `ensureAppDir()`。
 *
 * @returns {string | null} 目录，未指定则为 null
 */
function parseCliInstallDir() {
    const prefix = "--dir=";
    const matched = process.argv.find((arg) => arg.startsWith(prefix));
    if (!matched) {
        return null;
    }
    const value = matched.slice(prefix.length).trim().replace(/^"(.*)"$/, "$1");
    if (!value) {
        return null;
    }
    return path.resolve(value);
}

/**
 * `%ProgramFiles%` 的绝对路径（64 位进程下就是 `C:\Program Files`）。
 *
 * **不硬编码 `C:\`**：系统盘不是 C 的机器（装到 D 盘的迷你主机、改过盘符的
 * 虚拟机）必须跟着 `%ProgramFiles%` 走。
 *
 * 取值顺序：
 * 1. `process.env.ProgramFiles` —— 64 位进程拿到的就是 64 位程序目录；
 * 2. `process.env.ProgramW6432` —— 万一跑在 32 位宿主里，这个仍然指向 64 位目录；
 * 3. `<SystemDrive>\Program Files` —— 环境变量被清掉时的兜底，盘符取系统盘。
 *
 * @returns {string} 形如 `C:\Program Files`
 */
function programFilesRoot() {
    const fromEnv = [
        process.env.ProgramFiles,
        process.env.ProgramW6432,
        process.env["ProgramFiles(x86)"],
    ].find((candidate) => typeof candidate === "string" && candidate.trim() !== "");
    if (fromEnv) {
        return fromEnv;
    }
    const systemDrive = (process.env.SystemDrive || process.env.HOMEDRIVE || "C:").replace(/\\+$/, "");
    return `${systemDrive}\\Program Files`;
}

/**
 * 读「上一次装在哪儿」—— 升级安装的默认目录来源。
 *
 * ## 为什么必须有这一步
 *
 * 默认目录是 `%ProgramFiles%\MeloDock`（跟系统盘走）。但用户装 1.0 时可能
 * 用「浏览…」或 `--dir=` 选到别的盘（本机 1.0 就装在
 * `D:\Program Files\MeloDock`）。如果 1.1 安装包不认旧目录，双击 → 一路
 * 下一步 → 会装到 `C:\Program Files\MeloDock`：**两套文件、桌面两个快捷方式**，
 * 注册表卸载项却只有一条，用户根本不知道该删哪个。
 *
 * 判据同时看两样：
 * 1. `HKCU\…\Uninstall\MeloDock` 的 `InstallLocation`；
 * 2. 那个目录里**确实存在** `MeloDock.exe`。
 *
 * 只看注册表不够：用户可能手动删了目录（或换机迁移只 import 了注册表），
 * 残留的脏键会把默认值带到一个空路径上。
 *
 * @returns {{ dir: string, version: string } | null} 已安装目录与版本；没装过返回 null
 */
function readInstalledInstall() {
    /** @type {string} */
    let raw = "";
    try {
        raw = execFileSync("reg", ["query", UNINSTALL_KEY, "/v", "InstallLocation"], {
            windowsHide: true,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        });
    } catch {
        // 键不存在 = 没装过（或换用户了），不是错误
        return null;
    }
    // 输出形如：    InstallLocation    REG_SZ    D:\Program Files\MeloDock
    const match = raw.match(/InstallLocation\s+REG_SZ\s+(.+?)\s*$/m);
    if (!match) {
        return null;
    }
    const dir = match[1].trim().replace(/^"|"$/g, "");
    if (!dir || !fs.existsSync(path.join(dir, EXE_NAME))) {
        return null;
    }

    // 版本号读不到不影响「装在哪儿」，只是界面少一句提示
    let version = "";
    try {
        const versionRaw = execFileSync("reg", ["query", UNINSTALL_KEY, "/v", "DisplayVersion"], {
            windowsHide: true,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        });
        version = (versionRaw.match(/DisplayVersion\s+REG_SZ\s+(.+?)\s*$/m) || [])[1]?.trim() || "";
    } catch {
        version = "";
    }
    return { dir, version };
}

/**
 * 默认安装目录。
 *
 * 优先级：
 * 1. 命令行 `--dir=`（无人值守安装明确指定）；
 * 2. **已安装目录**（升级：沿用 1.0 的位置，覆盖装进去）；
 * 3. `%ProgramFiles%\MeloDock`（全新安装）。
 *
 * 界面里照样能改，改完仍走补子目录规则（`--dir=D:\tmp\pf-test` →
 * `D:\tmp\pf-test\MeloDock`，和手选一个目录的行为一致）。
 *
 * @returns {string} 默认安装目录（一定以 `MeloDock` 结尾）
 */
function defaultInstallDir() {
    const fromCli = parseCliInstallDir();
    if (fromCli) {
        const ensured = ensureAppDir(fromCli);
        return ensured.path || path.join(programFilesRoot(), APP_NAME);
    }
    const installed = readInstalledInstall();
    if (installed) {
        // 写入时就是 ensureAppDir 的结果，已经是 `…\MeloDock`，不要再补一层
        return installed.dir;
    }
    // ensureAppDir 只在输入为空时返回 null，而 programFilesRoot() 一定非空
    const ensured = ensureAppDir(programFilesRoot());
    return ensured.path || path.join(programFilesRoot(), APP_NAME);
}

/**
 * 目标目录所在磁盘的剩余可用字节数。
 *
 * 目录还不存在时用最近的已存在祖先来取（用户选了一个要新建的目录，
 * 「这个盘还剩多少」仍然应该显示出来）。
 *
 * @param {string} dir 目录
 * @returns {number | null} 剩余字节；取不到返回 null
 */
function freeBytes(dir) {
    if (typeof fs.statfsSync !== "function") {
        return null;
    }
    try {
        const stats = fs.statfsSync(nearestExistingAncestor(dir));
        return Number(stats.bavail) * Number(stats.bsize);
    } catch {
        return null;
    }
}

/* -------------------------------------------------------------------------- */
/*                                 目录检查                                   */
/* -------------------------------------------------------------------------- */

/**
 * 检查目标目录现状。
 *
 * `writable` 来自真实的落盘探针（见 `probeWritable()`），不是 `fs.accessSync`
 * 的权限位判断 —— 后者在 Windows 上对 ACL、只读盘、被组策略改过的
 * `Program Files` 都不准。
 *
 * @param {string} dir 目标目录
 * @returns {{
 *   path: string,
 *   exists: boolean,
 *   empty: boolean,
 *   hasApp: boolean,
 *   foreignCount: number,
 *   writable: boolean,
 *   freeBytes: number | null,
 *   requiresElevation: boolean,
 *   error: string | null,
 *   errorCode: string | null
 * }} 目录状态
 */
function inspectTargetDir(dir) {
    const result = {
        path: dir,
        exists: false,
        empty: true,
        hasApp: false,
        foreignCount: 0,
        writable: false,
        freeBytes: freeBytes(dir),
        requiresElevation: false,
        error: null,
        errorCode: null,
    };

    try {
        const stat = fs.statSync(dir);
        if (!stat.isDirectory()) {
            result.error = "该路径已存在且不是文件夹";
            result.errorCode = "ENOTDIR";
            return result;
        }
        result.exists = true;
        const names = fs.readdirSync(dir);
        result.empty = names.length === 0;
        result.hasApp = names.some((name) => name.toLowerCase() === EXE_NAME.toLowerCase());
        result.foreignCount = names.filter(
            (name) =>
                name.toLowerCase() !== EXE_NAME.toLowerCase() &&
                name.toLowerCase() !== UNINSTALL_NAME,
        ).length;
    } catch (error) {
        if (error.code !== "ENOENT") {
            // 读不了目录（权限不足 / 不是目录 / 设备错误）：直接把原因带上去
            const probe = probeWritable(dir);
            result.writable = probe.writable;
            result.requiresElevation = probe.requiresElevation;
            result.error = describeWriteFailure(dir, probe);
            result.errorCode = probe.errorCode;
            return result;
        }
        // 目录还不存在：走下面的探针（它会先尝试建目录）
    }

    const probe = probeWritable(dir);
    result.writable = probe.writable;
    result.requiresElevation = probe.requiresElevation;
    if (!probe.writable) {
        result.error = describeWriteFailure(dir, probe);
        result.errorCode = probe.errorCode;
    }
    return result;
}

/**
 * 真实落盘探针：确认这个目录**现在**能不能写。
 *
 * 只 `fs.accessSync(W_OK)` 是不够的：Windows 上它只看 ACL 的粗粒度结果，
 * 遇到只读盘、被组策略锁死的 `Program Files`、被杀软拦住的目录，结论会错。
 * 所以这里实际写一个临时探针文件再删掉。
 *
 * 目录还不存在时，探它**最近的已存在祖先** —— 等价于回答「这条路径待会儿能不能
 * 建出来」，但不会像 `mkdir` 那样在用户还没点「安装」时就留下一个空目录
 * （界面首屏、每次换目录都会调到这里）。真正的 `mkdir -p` 由 `runInstall()`
 * 在解压前做，那时才需要真的把目录建出来。
 *
 * 探针文件用 `.` 开头 + 随机后缀：即使进程被杀，也不会被误当成程序文件。
 *
 * @param {string} dir 目标目录
 * @returns {{writable: boolean, requiresElevation: boolean, errorCode: string | null, errorMessage: string | null}} 探针结果
 */
function probeWritable(dir) {
    const outcome = {
        writable: false,
        requiresElevation: false,
        errorCode: null,
        errorMessage: null,
    };

    try {
        const stat = fs.statSync(dir);
        if (!stat.isDirectory()) {
            outcome.errorCode = "ENOTDIR";
            outcome.errorMessage = `${dir} 已存在但不是文件夹`;
            return outcome;
        }
    } catch (error) {
        if (error.code !== "ENOENT") {
            // 连 stat 都失败（权限不足 / 设备错误）：这就是答案
            outcome.errorCode = error.code || "UNKNOWN";
            outcome.errorMessage = error.message;
            outcome.requiresElevation = isPermissionError(error.code);
            return outcome;
        }
    }

    const probeDir = nearestExistingAncestor(dir);
    const probePath = path.join(
        probeDir,
        `.melodock-write-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`,
    );
    try {
        fs.writeFileSync(probePath, "probe", { encoding: "utf8", flag: "w" });
    } catch (error) {
        outcome.errorCode = error.code || "UNKNOWN";
        outcome.errorMessage = error.message;
        outcome.requiresElevation = isPermissionError(error.code);
        return outcome;
    }
    try {
        fs.unlinkSync(probePath);
    } catch {
        // 删不掉不影响「能写」这个结论
    }

    outcome.writable = true;
    return outcome;
}

/**
 * 判断错误码是不是「权限不够」这一类。
 *
 * `EPERM` / `EACCES` 是权限，`EROFS` 是只读盘，`EBUSY` / `ENOTEMPTY` 是占用
 * —— 占用的情况换目录就能好，不属于提权问题，所以不并进来。
 *
 * @param {string | undefined} code Node 错误码
 * @returns {boolean} 是否权限类错误
 */
function isPermissionError(code) {
    return code === "EPERM" || code === "EACCES" || code === "EROFS";
}

/**
 * 把写权限探针的失败结果翻译成给用户看的人话。
 *
 * **不要**把 `EPERM` / `EACCES` 直接甩给用户：那几个词对他们没有任何意义，
 * 只会让人以为装不上了。这里按「提权了还是写不进去」和「其他原因」分开说，
 * 并且明确给出两条能走通的路。
 *
 * @param {string} dir 目标目录
 * @param {{writable: boolean, requiresElevation: boolean, errorCode: string | null, errorMessage: string | null}} probe 探针结果
 * @returns {string} 面向用户的错误文案
 */
function describeWriteFailure(dir, probe) {
    if (probe.requiresElevation) {
        return (
            `${dir} 需要管理员权限才能写入，安装器已请求提权但仍失败。` +
            "可以换一个目录，或以管理员身份运行安装器。"
        );
    }
    if (probe.errorCode === "ENOTDIR") {
        return `${dir} 不是一个有效的文件夹，请换一个安装位置。`;
    }
    if (probe.errorCode === "ENOENT") {
        return `${dir} 的上级目录不存在或不可访问，请换一个安装位置。`;
    }
    return `${dir} 无法写入（${probe.errorMessage || probe.errorCode || "未知原因"}）。请换一个安装位置。`;
}

/**
 * 向上找到第一个已存在的祖先目录。
 *
 * @param {string} dir 起始路径
 * @returns {string} 已存在的目录
 */
function nearestExistingAncestor(dir) {
    let current = path.resolve(dir);
    while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) {
            return current;
        }
        current = parent;
    }
    return current;
}

/* -------------------------------------------------------------------------- */
/*                                  进度推送                                  */
/* -------------------------------------------------------------------------- */

/**
 * 把一个阶段内的相对进度换算成总进度百分比。
 *
 * @param {keyof typeof PROGRESS_RANGE} phase 阶段名
 * @param {number} ratio 阶段内进度 0~1
 * @returns {number} 0~100 的总进度
 */
function phasePercent(phase, ratio) {
    const [start, end] = PROGRESS_RANGE[phase];
    const clamped = Math.min(1, Math.max(0, ratio));
    return start + (end - start) * clamped;
}

/**
 * 向渲染层推送进度。
 *
 * 窗口已销毁时静默忽略 —— 安装收尾阶段用户可能已经点了关闭。
 *
 * @param {{phase: string, percent: number, label: string, file?: string}} progress 进度
 * @returns {void}
 */
function sendProgress(progress) {
    if (!mainWindow || mainWindow.isDestroyed()) {
        return;
    }
    mainWindow.webContents.send(PROGRESS_CHANNEL, progress);
}

/** 同步睡眠（安装流程是同步跑完的，用不了 await） */
function sleepSync(milliseconds) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/* -------------------------------------------------------------------------- */
/*                                安装各步骤                                  */
/* -------------------------------------------------------------------------- */

/* 进程收尾相关的时间口径（毫秒） */

/**
 * 进程存活轮询间隔。
 *
 * 120ms：一次 `tasklist` 子进程约 30~60ms，间隔再小就是把 CPU 花在轮询上；
 * 再大则"等到退出"的粒度变粗（最多多等一轮）。
 */
const PROCESS_POLL_INTERVAL_MS = 120;

/**
 * 优雅关闭（`taskkill` 不带 `/F`）的等待上限。
 *
 * 3 秒：正常退出（Chromium 关 LevelDB、写设置、销毁窗口）在这个量级内完成；
 * 超过 3 秒基本就是"被托盘常驻 / 弹了确认框 / 卡住了"，再等没有意义。
 */
const GRACEFUL_EXIT_TIMEOUT_MS = 3000;

/**
 * 强制结束之后的等待上限。
 *
 * `/F` 是立即终止，但**进程消失**与**句柄释放**不是同一时刻：Windows 回收
 * 进程对象、Chromium 的 LevelDB LOCK 文件解锁都要一点时间。上限 10 秒是
 * 兜底（正常几十~几百毫秒就没了），超时说明有进程真的杀不掉。
 */
const FORCED_EXIT_TIMEOUT_MS = 10000;

/**
 * 进程消失后额外等待的时间。
 *
 * ## 这个 800ms 是本 bug 的核心修复点
 *
 * 1.1.5 真机：安装器 `taskkill /F` 强杀旧版本后**立刻**拉起新版本，新进程的
 * `indexedDB.open("melodock-shuffle-pool")` 报
 * `Internal error opening backing store for indexedDB.open.` —— 旧进程的
 * LevelDB 句柄 / 落盘还没释放完。用户从托盘正常退出再启动则完全正常。
 *
 * 所以：等到进程真的消失之后**再等 800ms**，把「进程没了」到「能安全开库」
 * 之间那段窗口留出来，然后才 spawn。
 */
const EXIT_SETTLE_MS = 800;

/**
 * 「安装完成 → 启动应用」前，如果又检测到进程在跑，最多等它退出多久。
 *
 * 场景：解压要十几秒，用户中途手点桌面快捷方式把旧版又打开了。
 * 上限 5 秒是体验折中：再长用户会觉得"点完成没反应"。
 */
const LAUNCH_EXIT_TIMEOUT_MS = 5000;

/**
 * MeloDock 现在是否有进程在跑。
 *
 * `tasklist` 的输出编码跟随系统区域设置（中文系统是 GBK），但我们要匹配的
 * 进程名是纯 ASCII，用 `includes` 判断不受编码影响。
 *
 * @returns {boolean} 是否存在 `MeloDock.exe`
 */
function isAppRunning() {
    const listing = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${EXE_NAME}`, "/NH"], {
        windowsHide: true,
        encoding: "utf8",
    });
    const stdout = (listing.stdout || "").toLowerCase();
    return stdout.includes(EXE_NAME.toLowerCase());
}

/**
 * 轮询等待 MeloDock 全部退出。
 *
 * @param {number} timeoutMs 上限
 * @returns {number} 实际等待毫秒数；超时返回 -1
 */
function waitForAppExit(timeoutMs) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        if (!isAppRunning()) {
            return Date.now() - startedAt;
        }
        sleepSync(PROCESS_POLL_INTERVAL_MS);
    }
    return -1;
}

/**
 * 若 MeloDock 正在运行，先让它退出，否则覆盖 `MeloDock.exe` 会 EBUSY。
 *
 * ## 流程（顺序不能换）
 *
 * 1. 先 `taskkill`（**不带 `/F`**）= 向窗口发 WM_CLOSE，等同用户点关闭；
 * 2. 轮询最多 3 秒等它自己退；
 * 3. 还在就 `taskkill /F` 兜底（与旧行为一致）；
 * 4. 再轮询最多 10 秒等**进程真的消失**（不是"发出信号"就算完）；
 * 5. 消失后再等 800ms 让文件句柄 / LevelDB 锁释放，然后返回。
 *
 * 第 4、5 步是本期新增：跳过它们就会出现「强杀后立刻启动」的瞬时句柄竞争，
 * 新进程的 IndexedDB 打不开（见 `EXIT_SETTLE_MS` 注释）。
 *
 * 全程写日志：走了优雅还是强杀、实际等了多久、有没有超时。
 *
 * @returns {boolean} 是否曾检测到进程（= 做过关闭动作）
 */
function closeRunningApp() {
    if (!isAppRunning()) {
        log("未检测到正在运行的 MeloDock，跳过关闭步骤");
        return false;
    }

    sendProgress({
        phase: "prepare",
        percent: phasePercent("prepare", 0.5),
        label: "正在关闭正在运行的 MeloDock…",
    });

    // ① 优雅关闭：先礼后兵的第一步，给应用机会正常关库
    log("检测到 MeloDock 正在运行：先尝试优雅关闭（taskkill 不带 /F）");
    const graceful = spawnSync("taskkill", ["/IM", EXE_NAME], { windowsHide: true });
    log(
        `优雅关闭已发出（退出码 ${graceful.status === null ? "null" : graceful.status}），最多等待 ${GRACEFUL_EXIT_TIMEOUT_MS}ms`,
    );

    let waited = waitForAppExit(GRACEFUL_EXIT_TIMEOUT_MS);
    let forced = false;

    if (waited < 0) {
        // ② 强制结束兜底（托盘常驻 / 有未响应窗口时，WM_CLOSE 不会让它退出）
        log(
            `优雅关闭 ${GRACEFUL_EXIT_TIMEOUT_MS}ms 内没有退出（可能常驻托盘或窗口未响应），改用强制结束`,
        );
        sendProgress({
            phase: "prepare",
            percent: phasePercent("prepare", 0.6),
            label: "正在强制关闭 MeloDock…",
        });
        const forcedResult = spawnSync("taskkill", ["/F", "/IM", EXE_NAME], {
            windowsHide: true,
        });
        log(
            `强制结束已发出（退出码 ${forcedResult.status === null ? "null" : forcedResult.status}），最多等待 ${FORCED_EXIT_TIMEOUT_MS}ms`,
        );
        forced = true;
        waited = waitForAppExit(FORCED_EXIT_TIMEOUT_MS);

        if (waited < 0) {
            // 失败不能静默：继续装会 EBUSY，装完再启动还会撞 IndexedDB 锁
            const message = `无法结束正在运行的 MeloDock（强制结束后 ${FORCED_EXIT_TIMEOUT_MS}ms 仍未退出）。请从托盘右键退出应用后重新运行安装程序。`;
            log(`关闭失败：${message}`);
            throw new Error(message);
        }
    }

    log(
        `MeloDock 已退出（${forced ? "强制结束" : "优雅关闭"}，等待 ${waited}ms）；再等 ${EXIT_SETTLE_MS}ms 让文件句柄与数据库锁释放`,
    );
    sleepSync(EXIT_SETTLE_MS);
    return true;
}

/**
 * 启动装好的新版本。
 *
 * 两道保险，都是为了不再出现「上一个进程还没退完就开库」：
 *
 * 1. 解压要十几秒，用户可能中途手点快捷方式把旧版又打开了 —— 此时先等它退出
 *    （最多 {@link LAUNCH_EXIT_TIMEOUT_MS}），退出后再补一次 800ms settle；
 * 2. 如果它还赖着不走，就**放弃自动启动**并记日志：应用有单实例锁，
 *    此时 spawn 出来的新进程会立刻自行退出，硬启动只会制造"闪一下没了"的观感。
 *
 * @param {string} installDir 安装目录
 * @returns {void}
 */
function launchInstalledApp(installDir) {
    const exePath = path.join(installDir, EXE_NAME);

    if (isAppRunning()) {
        log("启动前又检测到 MeloDock 在运行（可能是安装期间用户手动打开的旧版）");
        const waited = waitForAppExit(LAUNCH_EXIT_TIMEOUT_MS);
        if (waited < 0) {
            log(
                `旧版本在 ${LAUNCH_EXIT_TIMEOUT_MS}ms 内没有退出，跳过自动启动（单实例锁会让新进程立刻退出，请手动退出旧版后重开）`,
            );
            return;
        }
        log(`旧版本已在 ${waited}ms 内退出，再等 ${EXIT_SETTLE_MS}ms 后启动新版本`);
        sleepSync(EXIT_SETTLE_MS);
    }

    try {
        const child = spawn(exePath, [], {
            cwd: installDir,
            detached: true,
            stdio: "ignore",
        });
        child.unref();
        log(`已启动新版本：${exePath}`);
    } catch (error) {
        // 拉起失败不该阻塞关闭安装器，但不能静默
        log(`启动新版本失败：${error && error.message ? error.message : String(error)}`);
    }
}

/**
 * 创建桌面 + 开始菜单快捷方式。
 *
 * 优先用 Electron 的 `shell.writeShortcutLink`（内部走 IShellLink，无子进程）；
 * 它在少数环境下会返回 `false`，此时退回 PowerShell + WScript.Shell。
 *
 * @param {string} installDir 安装目录
 * @returns {Array<{path: string, ok: boolean}>} 每个快捷方式的创建结果
 */
function createShortcuts(installDir) {
    const exePath = path.join(installDir, EXE_NAME);
    const startMenuDir = path.join(
        app.getPath("appData"),
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        APP_NAME,
    );

    const targets = [
        path.join(app.getPath("desktop"), SHORTCUT_NAME),
        path.join(startMenuDir, SHORTCUT_NAME),
    ];

    return targets.map((shortcutPath) => {
        let ok = false;
        fs.mkdirSync(path.dirname(shortcutPath), { recursive: true });
        const details = {
            target: exePath,
            cwd: installDir,
            description: "MeloDock 本地音乐播放器",
            icon: exePath,
            iconIndex: 0,
            appUserModelId: APP_USER_MODEL_ID,
        };
        try {
            // 先 create：文件不存在时最稳
            ok = shell.writeShortcutLink(shortcutPath, "create", details);
        } catch (error) {
            log(`创建快捷方式失败（create）：${shortcutPath}：${error.message}`);
        }
        if (!ok) {
            try {
                // 覆盖升级时文件已存在，用 replace 覆盖（create 在部分系统上会拒绝）
                ok = shell.writeShortcutLink(shortcutPath, "replace", details);
            } catch (error) {
                log(`创建快捷方式失败（replace）：${shortcutPath}：${error.message}`);
            }
        }
        if (!ok) {
            log(`writeShortcutLink 返回失败，改用 PowerShell：${shortcutPath}`);
            ok = createShortcutByPowerShell(shortcutPath, exePath, installDir);
        }
        log(`快捷方式${ok ? "已创建" : "创建失败"}：${shortcutPath}`);
        return { path: shortcutPath, ok };
    });
}

/**
 * 用 PowerShell + WScript.Shell 建快捷方式（`shell.writeShortcutLink` 的后备方案）。
 *
 * @param {string} shortcutPath 快捷方式路径
 * @param {string} exePath 目标 exe
 * @param {string} workingDir 起始位置
 * @returns {boolean} 是否成功
 */
function createShortcutByPowerShell(shortcutPath, exePath, workingDir) {
    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    const script = [
        `$shell = New-Object -ComObject WScript.Shell;`,
        `$link = $shell.CreateShortcut(${quote(shortcutPath)});`,
        `$link.TargetPath = ${quote(exePath)};`,
        `$link.WorkingDirectory = ${quote(workingDir)};`,
        `$link.IconLocation = ${quote(`${exePath},0`)};`,
        `$link.Description = 'MeloDock 本地音乐播放器';`,
        `$link.Save();`,
    ].join(" ");
    try {
        execFileSync(
            "powershell",
            [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                script,
            ],
            { windowsHide: true, stdio: "ignore" },
        );
        return fs.existsSync(shortcutPath);
    } catch (error) {
        log(`PowerShell 创建快捷方式失败：${error.message}`);
        return false;
    }
}

/**
 * 生成卸载脚本的内容（**纯 ASCII**）。
 *
 * 为什么不写中文：.cmd 的编码跟系统 ANSI 代码页绑定，UTF-8 写进去在 GBK 控制台
 * 里是乱码，加了 `chcp 65001` 又可能在旧系统上让后续行解析错位。卸载脚本里
 * 只有几句提示，用英文最稳。
 *
 * 脚本行为：
 * 0. **自提权**：`Program Files` 是管理员才能删的，所以先探测身份，不是管理员
 *    就用 `powershell Start-Process -Verb RunAs` 把自己重新拉起来（见下面关于
 *    「窗口会重开一次」的说明）；
 * 1. 结束 MeloDock.exe；
 * 2. 删桌面 / 开始菜单快捷方式；
 * 3. 删 HKCU 卸载注册表项；
 * 4. 删安装目录内除自身以外的全部内容；
 * 5. 生成一个临时收尾脚本删掉安装目录自身（含本文件），因为运行中的 .cmd
 *    删不掉自己；
 * 6. **绝不触碰** `%APPDATA%\MeloDock`（用户数据）。
 *
 * ## 关于「卸载时窗口会闪两次」
 *
 * 非管理员双击 `uninstall.cmd` 时，脚本会先打印一行提示、再拉起一个 UAC 提权
 * 的副本，自己立刻退出 —— 所以用户会看到「一个黑窗闪一下（可能带一行字）→
 * UAC 弹窗 → 新的黑窗跑真正的卸载」。这是**正常现象**，脚本里也写了提示，
 * 免得用户以为卸载出错重试。
 *
 * ## 为什么身份探测用 `net session` + `fltmc` 两条
 *
 * `net session` 直接返回 `ERROR_ACCESS_DENIED` 表示不是管理员，是最经典的做法；
 * 但它依赖 Server 服务，服务被停掉时**管理员也会失败**（返回 2114），于是会
 * 白白多弹一次 UAC。所以补一条 `fltmc`（只用驱动枚举，不依赖任何服务）。
 * 两条里任意一条通过就算管理员。
 *
 * @returns {string} 批处理内容（CRLF 换行）
 */
function buildUninstallScript() {
    const lines = [
        "@echo off",
        "setlocal EnableExtensions",
        `title ${APP_NAME} Uninstaller`,
        "",
        "rem INSTALL_DIR = folder containing this script; strip the trailing backslash",
        "rem (a quoted path ending in \\ would escape the quote)",
        'set "INSTALL_DIR=%~dp0"',
        'if "%INSTALL_DIR:~-1%"=="\\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"',
        "",
        "rem ------------------------------------------------------------------",
        "rem Self-elevate: the app lives in Program Files, which is admin-only.",
        "rem net session fails when the Server service is off, so also try fltmc.",
        "rem ------------------------------------------------------------------",
        'set "IS_ADMIN="',
        "net session >nul 2>nul",
        "if not errorlevel 1 set \"IS_ADMIN=1\"",
        "if not defined IS_ADMIN (",
        "    fltmc >nul 2>nul",
        "    if not errorlevel 1 set \"IS_ADMIN=1\"",
        ")",
        "if not defined IS_ADMIN (",
        "    echo Administrator rights are required to remove this app.",
        "    echo Windows is about to ask for permission. The uninstaller window",
        "    echo will close and open again - that is expected, not an error.",
        "    powershell -NoProfile -ExecutionPolicy Bypass -Command \"Start-Process -FilePath '%~f0' -Verb RunAs\"",
        "    exit /b 0",
        ")",
        "",
        `echo Stopping ${APP_NAME}...`,
        `taskkill /F /IM ${EXE_NAME} >nul 2>nul`,
        "ping -n 2 127.0.0.1 >nul",
        "",
        "echo Removing shortcuts...",
        `if exist "%USERPROFILE%\\Desktop\\${SHORTCUT_NAME}" del /f /q "%USERPROFILE%\\Desktop\\${SHORTCUT_NAME}" >nul 2>nul`,
        `if exist "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\${APP_NAME}\\${SHORTCUT_NAME}" del /f /q "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\${APP_NAME}\\${SHORTCUT_NAME}" >nul 2>nul`,
        `if exist "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\${SHORTCUT_NAME}" del /f /q "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\${SHORTCUT_NAME}" >nul 2>nul`,
        `if exist "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\${APP_NAME}" rmdir /s /q "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\${APP_NAME}" >nul 2>nul`,
        "",
        "echo Removing registry entries...",
        `reg delete "${UNINSTALL_KEY}" /f >nul 2>nul`,
        "",
        "echo Removing program files...",
        'cd /d "%TEMP%"',
        'for /d %%D in ("%INSTALL_DIR%\\*") do rd /s /q "%%~fD"',
        `for %%F in ("%INSTALL_DIR%\\*") do if /i not "%%~nxF"=="${UNINSTALL_NAME}" del /f /q "%%~fF"`,
        "",
        "rem user data (favorites, playlists, playback history) lives in",
        `rem %APPDATA%\\${APP_NAME} and is intentionally kept. Delete it by hand if needed.`,
        "",
        "rem the running .cmd cannot delete itself, so a helper does the final cleanup",
        'set "CLEANUP=%TEMP%\\melodock-cleanup.cmd"',
        '> "%CLEANUP%" echo @echo off',
        '>>"%CLEANUP%" echo ping -n 3 127.0.0.1 ^>nul',
        '>>"%CLEANUP%" echo rd /s /q "%INSTALL_DIR%"',
        '>>"%CLEANUP%" echo del /f /q "%%~f0"',
        'start "" /min "%CLEANUP%"',
        "",
        "echo Done.",
        "endlocal",
        "exit /b 0",
        "",
    ];
    return lines.join("\r\n");
}

/**
 * 落地卸载入口：命令行兜底脚本 + **图形卸载器运行时**。
 *
 * 图形卸载器来自 `resources/uninstaller-runtime.zip`（构建脚本生成，是同一个
 * 安装器的精简副本，不含 150MB payload.zip）。落地成功后注册表 `UninstallString`
 * 指向它并带 `--uninstall`；失败时仍保留 `uninstall.cmd` 兜底，不让用户卸不掉。
 *
 * @param {string} installDir 安装目录
 * @param {string[]} warnings 警告收集器
 * @returns {Promise<string>} 图形卸载器 exe 路径（失败返回空串）
 */
async function writeUninstaller(installDir, warnings) {
    // 1) 命令行兜底（旧的纯批处理卸载仍可用，但不再是默认入口）
    try {
        const target = path.join(installDir, UNINSTALL_NAME);
        fs.writeFileSync(target, buildUninstallScript(), { encoding: "ascii" });
    } catch (error) {
        warnings.push(`命令行卸载兜底写入失败：${error.message}`);
        log(`命令行卸载兜底写入失败（不阻断）：${error.message}`);
    }

    // 2) 图形卸载器运行时
    const runtime = await uninstaller.installUninstallerRuntime(installDir, log);
    if (!runtime.ok) {
        // 完成页只给结论，底层错误（含英文原文）只写日志，不暴露给用户
        warnings.push("图形卸载界面未能启用，已保留命令行卸载方式（不影响使用）。");
        log(`图形卸载器落地失败：${runtime.reason}`);
        return "";
    }
    sendProgress({
        phase: "uninstaller",
        percent: phasePercent("uninstaller", 0.7),
        label: "正在写入卸载信息…",
    });
    return runtime.exePath;
}

/**
 * 写 HKCU 卸载注册表项，让 MeloDock 出现在「设置 → 应用和功能」里。
 *
 * `UninstallString` 指向落地的图形卸载器（带 `--uninstall`）；若图形卸载器
 * 缺失则回落到 `uninstall.cmd`。`DisplayIcon` 显式带 `,0`，指向新 exe 的
 * 唯一一组图标资源。
 *
 * @param {string} installDir 安装目录
 * @param {string} version 版本号
 * @param {number} estimatedKilobytes 占用空间（KB）
 * @param {string} [uninstallerExe] 图形卸载器 exe 路径（空串表示回落命令行）
 * @returns {void}
 */
function registerUninstall(installDir, version, estimatedKilobytes, uninstallerExe) {
    const exePath = path.join(installDir, EXE_NAME);
    const fallback = path.join(installDir, UNINSTALL_NAME);
    const uninstallCommand = uninstallerExe
        ? `"${uninstallerExe}" --uninstall`
        : `"${fallback}"`;

    /** @type {Array<[string, string, string]>} 值名 / 类型 / 数据 */
    const values = [
        ["DisplayName", "REG_SZ", APP_NAME],
        ["DisplayVersion", "REG_SZ", version],
        ["Publisher", "REG_SZ", APP_NAME],
        ["DisplayIcon", "REG_SZ", `${exePath},0`],
        ["InstallLocation", "REG_SZ", installDir],
        ["EstimatedSize", "REG_DWORD", String(Math.max(1, Math.round(estimatedKilobytes)))],
        ["NoModify", "REG_DWORD", "1"],
        ["NoRepair", "REG_DWORD", "1"],
        ["UninstallString", "REG_SZ", uninstallCommand],
    ];

    for (const [name, type, data] of values) {
        execFileSync(
            "reg",
            ["add", UNINSTALL_KEY, "/v", name, "/t", type, "/d", data, "/f"],
            { windowsHide: true, stdio: "ignore" },
        );
    }
    log(`UninstallString → ${uninstallCommand}`);
}

/**
 * 完整安装流程。
 *
 * 串行实现（没有需要并发的 I/O），但解压是 `await` 的 —— 见
 * `zip-extract.js` 里 `nextTick()` 的说明：每解一个文件让出一次事件循环，
 * 窗口才不会在 250MB 的解压期间被 Windows 判定为「未响应」。
 *
 * @param {string} installDir 目标目录
 * @returns {Promise<{dir: string, exePath: string, version: string, estimatedKilobytes: number, shortcuts: Array<object>, warnings: string[]}>} 安装结果
 */
async function runInstall(installDir) {
    const version = resolveVersion();
    const payloadPath = resolvePayloadPath();

    sendProgress({ phase: "prepare", percent: phasePercent("prepare", 0.1), label: "正在准备…" });

    log(`开始安装：${installDir}（版本 ${version}，包体 ${payloadPath}）`);

    closeRunningApp();

    // 写权限预检，顺序刻意如此：
    //   1. 目标已存在但不是文件夹 → 直接说清楚；
    //   2. 不存在就先 `mkdir -p`（建不出来就是没权限，给提权人话）；
    //   3. 目录在了，再写一个临时探针文件确认真的能落盘。
    // 全部放在解压之前 —— 250MB 解压到一半才发现没权限，比一开始就拦下来糟糕得多。
    const targetState = inspectTargetDir(installDir);
    if (targetState.errorCode === "ENOTDIR") {
        throw new Error(targetState.error);
    }

    try {
        fs.mkdirSync(installDir, { recursive: true });
    } catch (error) {
        throw new Error(
            describeWriteFailure(installDir, {
                writable: false,
                requiresElevation: isPermissionError(error.code),
                errorCode: error.code || "UNKNOWN",
                errorMessage: error.message,
            }),
        );
    }

    const probe = probeWritable(installDir);
    if (!probe.writable) {
        throw new Error(describeWriteFailure(installDir, probe));
    }

    sendProgress({
        phase: "prepare",
        percent: phasePercent("prepare", 0.9),
        label: "正在读取安装包…",
    });

    const payloadInfo = inspectZip(payloadPath);
    const totalBytes = Math.max(1, payloadInfo.uncompressedBytes);

    let lastEmit = 0;
    const extracted = await extractZip(payloadPath, installDir, {
        shouldAbort: () => state.aborted,
        onEntry: (entry) => {
            const now = Date.now();
            // 1000+ 个小文件时逐条 IPC 会拖慢解压，节流到 ~60ms 一次
            const isLast = entry.files === entry.totalFiles;
            if (!isLast && now - lastEmit < 60) {
                return;
            }
            lastEmit = now;
            const ratio = entry.bytes / totalBytes;
            sendProgress({
                phase: "extract",
                percent: phasePercent("extract", ratio),
                label: `正在解压 ${entry.files} / ${entry.totalFiles}`,
                file: entry.name,
            });
        },
    });

    sendProgress({
        phase: "shortcut",
        percent: phasePercent("shortcut", 0.2),
        label: "正在创建快捷方式…",
    });
    log(`解压完成：${extracted.files} 个文件，${(extracted.bytes / 1048576).toFixed(1)} MB`);
    const shortcuts = createShortcuts(installDir);

    /**
     * 收尾步骤（快捷方式 / 卸载脚本 / 注册表）失败**不算安装失败**：
     * 程序本体已经落地，用户能直接用；被受限策略拦住的机器（组策略、
     * 杀软、注册表保护）不该因此得到"安装失败"的结论。失败项收集成警告，
     * 在完成页提示用户手动处理。
     *
     * @type {string[]}
     */
    const warnings = [];

    const failedShortcuts = shortcuts.filter((shortcut) => !shortcut.ok);
    if (failedShortcuts.length > 0) {
        warnings.push(
            `有 ${failedShortcuts.length} 个快捷方式没能创建（${failedShortcuts
                .map((shortcut) => shortcut.path)
                .join("、")}），可以手动从安装目录发送快捷方式。`,
        );
    }

    sendProgress({
        phase: "uninstaller",
        percent: phasePercent("uninstaller", 0.2),
        label: "正在写入卸载信息…",
    });
    let uninstallerExe = "";
    try {
        uninstallerExe = await writeUninstaller(installDir, warnings);
    } catch (error) {
        warnings.push(`卸载器写入失败：${error.message}`);
        log(`卸载器写入失败：${error.message}`);
    }

    const estimatedKilobytes = Math.round(extracted.bytes / 1024);
    try {
        registerUninstall(installDir, version, estimatedKilobytes, uninstallerExe);
        log(`注册表卸载项已写入：${UNINSTALL_KEY}`);
    } catch (error) {
        log(`注册表写入失败：${error.message}`);
        warnings.push(
            `卸载信息写入注册表失败：${error.message}（Windows「应用和功能」里可能看不到 MeloDock）。`,
        );
    }

    /**
     * 任务栏图标修复：exe 里的新 ICO 只是第一步，真正决定「卸载重装也换不掉」
     * 的是固定项 .lnk + 图标缓存 + 缺失的 AppUserModelID 显式图标。
     * 详见 windows-shell.js。失败只记警告，不把「装好了」判成失败。
     */
    try {
        const fix = windowsShell.applyTaskbarIconFix(installDir, log);
        log(
            `任务栏图标修复：AppID=${fix.appIdIcon} 快捷方式补齐=${fix.shortcutsFixed} 固定项刷新=${fix.pinnedRefreshed}`,
        );
    } catch (error) {
        warnings.push(`任务栏图标刷新失败：${error.message}（可取消固定后重新固定）`);
        log(`任务栏图标刷新失败：${error.message}`);
    }

    sendProgress({ phase: "done", percent: 100, label: "安装完成" });

    state.installedDir = installDir;

    return {
        dir: installDir,
        exePath: path.join(installDir, EXE_NAME),
        version,
        estimatedKilobytes,
        shortcuts,
        warnings,
    };
}

/* -------------------------------------------------------------------------- */
/*                                   窗口                                     */
/* -------------------------------------------------------------------------- */

/**
 * 创建安装器窗口。
 *
 * `frame: false` + `transparent: true` 让 CSS 的 `border-radius` 真正把窗口切成
 * 圆角（不透明窗口的圆角外会露出窗口背景色）；`-webkit-app-region: drag` 在
 * 渲染层给标题栏，按钮区域用 `no-drag` 挖出来。
 *
 * @returns {void}
 */
function createWindow() {
    const logoPath = resolveLogoPath();

    mainWindow = new BrowserWindow({
        width: WINDOW_WIDTH,
        height: WINDOW_HEIGHT,
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        hasShadow: true,
        roundedCorners: true,
        show: false,
        title: UNINSTALL_MODE ? `${APP_NAME} 卸载程序` : `${APP_NAME} 安装程序`,
        icon: logoPath || undefined,
        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            devTools: !app.isPackaged,
        },
    });

    mainWindow.setMenu(null);
    mainWindow.once("ready-to-show", () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
            return;
        }
        mainWindow.show();
        mainWindow.focus();
    });
    mainWindow.on("closed", () => {
        mainWindow = null;
    });

    mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

/* -------------------------------------------------------------------------- */
/*                                  IPC 处理                                  */
/* -------------------------------------------------------------------------- */

/**
 * 注册全部 IPC 处理函数。
 *
 * @returns {void}
 */
function registerIpcHandlers() {
    ipcMain.handle("installer:get-info", () => {
        // 卸载模式：精简运行时里没有 payload.zip，不能走安装信息分支
        if (UNINSTALL_MODE) {
            return uninstaller.getUninstallInfo();
        }
        const payloadPath = resolvePayloadPath();
        if (!state.payloadInfo) {
            state.payloadInfo = inspectZip(payloadPath);
        }
        const logoPath = resolveLogoPath();
        const installDir = defaultInstallDir();
        /** 上一版信息：非空表示这次是覆盖升级，界面上要说明「会升级」而不是「新装」 */
        const previous = readInstalledInstall();
        return {
            mode: "install",
            appName: APP_NAME,
            version: resolveVersion(),
            defaultDir: installDir,
            requiredBytes: state.payloadInfo.uncompressedBytes,
            payloadBytes: state.payloadInfo.uncompressedBytes,
            fileCount: state.payloadInfo.fileCount,
            logoUrl: logoPath ? pathToFileURL(logoPath).href : "",
            existing: inspectTargetDir(installDir),
            previousVersion: previous?.version || "",
            isUpgrade: Boolean(previous),
        };
    });

    ipcMain.handle("installer:choose-directory", async (_event, current) => {
        const result = await dialog.showOpenDialog(mainWindow, {
            title: "选择 MeloDock 的安装位置",
            defaultPath: typeof current === "string" && current ? current : defaultInstallDir(),
            buttonLabel: "选择此文件夹",
            properties: ["openDirectory", "createDirectory"],
        });
        if (result.canceled || result.filePaths.length === 0) {
            return { ok: false, canceled: true };
        }
        // 用户选的是**父目录**，这里按 path-rules 的规则补一层 MeloDock。
        // 回填给界面的是补全后的最终路径，`pickedPath` 只用来解释「我加了什么」。
        const pickedPath = result.filePaths[0];
        const ensured = ensureAppDir(pickedPath);
        if (!ensured.path) {
            return { ok: false, canceled: false, message: "这个路径无法用作安装位置，请重新选择。" };
        }
        log(`用户选择目录：${pickedPath} → 最终安装目录：${ensured.path}（补子目录：${ensured.appended}）`);
        return {
            ok: true,
            path: ensured.path,
            pickedPath,
            appended: ensured.appended,
        };
    });

    ipcMain.handle("installer:inspect-directory", (_event, dir) => {
        if (typeof dir !== "string" || dir.trim() === "") {
            return {
                path: "",
                exists: false,
                empty: true,
                hasApp: false,
                foreignCount: 0,
                writable: false,
                freeBytes: null,
                requiresElevation: false,
                error: "安装路径为空",
                errorCode: null,
            };
        }
        return inspectTargetDir(dir);
    });

    ipcMain.handle("installer:start", async (_event, dir) => {
        if (state.installing) {
            return { ok: false, message: "安装已在进行中" };
        }
        if (typeof dir !== "string" || !path.isAbsolute(dir)) {
            return { ok: false, message: "请先选择一个有效的安装位置" };
        }
        // 兜底：即使渲染层传进来的路径没带 MeloDock 这一层（旧界面、外部调用），
        // 也按同一套规则补上，避免文件散落在用户选的目录里
        const ensured = ensureAppDir(dir);
        if (!ensured.path) {
            return { ok: false, message: "请先选择一个有效的安装位置" };
        }
        if (ensured.appended) {
            log(`安装前补子目录：${dir} → ${ensured.path}`);
        }
        state.installing = true;
        state.aborted = false;
        try {
            const result = await runInstall(ensured.path);
            return { ok: true, ...result };
        } catch (error) {
            sendProgress({
                phase: "error",
                percent: 0,
                label: "安装失败",
                file: "",
            });
            return { ok: false, message: error && error.message ? error.message : String(error) };
        } finally {
            state.installing = false;
        }
    });

    ipcMain.handle("installer:run-uninstall", async (_event, options) => {
        if (!UNINSTALL_MODE) {
            return { ok: false, message: "当前不是卸载模式" };
        }
        if (state.uninstalling) {
            return { ok: false, message: "卸载已在进行中" };
        }
        state.uninstalling = true;
        try {
            return await uninstaller.runUninstall(options, sendProgress, log);
        } catch (error) {
            sendProgress({ phase: "error", percent: 0, label: "卸载失败", file: "" });
            return { ok: false, message: error && error.message ? error.message : String(error) };
        } finally {
            state.uninstalling = false;
        }
    });

    ipcMain.handle("installer:finish", (_event, options) => {
        // 卸载模式绝不拉起应用（程序文件马上就要被删掉）
        const launch = !UNINSTALL_MODE && Boolean(options && options.launch);
        const installDir = state.installedDir;
        if (launch && installDir) {
            /**
             * 统一走 `launchInstalledApp`：它会确认没有旧进程在跑、
             * 并在进程消失后补一次 800ms settle 才 spawn。
             *
             * 直接 `spawn` 是 1.1.5 那个 IndexedDB 事故的触发点 ——
             * 上一个进程的 LevelDB 句柄还没释放，新进程开库就报
             * `Internal error opening backing store`。
             */
            launchInstalledApp(installDir);
        }
        setTimeout(() => app.quit(), 120);
        return { ok: true };
    });

    ipcMain.on("installer:close", () => {
        if (state.installing || state.uninstalling) {
            return; // 安装/卸载中不允许直接关窗，避免留下半截文件
        }
        app.quit();
    });
}

/* -------------------------------------------------------------------------- */
/*                                无人值守安装                                 */
/* -------------------------------------------------------------------------- */

/**
 * 无人值守安装：不建窗口，直接把结果以**一行 JSON** 打到 stdout。
 *
 * 用途是自动化验证与批量部署：`MeloDock-Setup.exe --silent --dir=D:\tmp\pf-test`
 * 会装到 `D:\tmp\pf-test\MeloDock`（`--dir` 同样走补子目录规则），成功退出码 0，
 * 失败退出码 1 并把原因放在 JSON 的 `message` 里。
 *
 * @returns {Promise<number>} 进程退出码
 */
async function runSilentInstall() {
    const installDir = defaultInstallDir();
    log(`无人值守安装：${installDir}`);
    try {
        const result = await runInstall(installDir);
        process.stdout.write(
            `${JSON.stringify({
                ok: true,
                dir: result.dir,
                exePath: result.exePath,
                version: result.version,
                estimatedKilobytes: result.estimatedKilobytes,
                shortcuts: result.shortcuts,
                warnings: result.warnings,
            })}\n`,
        );
        return 0;
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        log(`无人值守安装失败：${message}`);
        process.stdout.write(`${JSON.stringify({ ok: false, dir: installDir, message })}\n`);
        return 1;
    }
}

/* -------------------------------------------------------------------------- */
/*                                   启动                                     */
/* -------------------------------------------------------------------------- */

// 安装器开两个会互相覆盖文件，直接单实例
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
    app.quit();
} else {
    app.setAppUserModelId(APP_USER_MODEL_ID);
    app.on("second-instance", () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) {
                mainWindow.restore();
            }
            mainWindow.focus();
        }
    });

    app.whenReady().then(async () => {
        if (SILENT) {
            const exitCode = await runSilentInstall();
            app.exit(exitCode);
            return;
        }
        registerIpcHandlers();
        createWindow();
    });

    app.on("window-all-closed", () => {
        app.quit();
    });
}

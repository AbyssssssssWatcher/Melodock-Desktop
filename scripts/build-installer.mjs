/**
 * @file scripts/build-installer.mjs
 * @description
 * 构建 MeloDock 的**图形安装程序**（`npm run installer`）。
 *
 * ## 这条流水线在做什么
 *
 * ```
 * electron-forge package           → out/MeloDock-win32-x64/（主应用目录）
 *   ↓ 压成 installer/payload.zip
 * electron-packager(installer/)    → out/installer/MeloDock-Setup-win32-x64/（安装器目录形态）
 *   ↓ 7zSD.sfx（LZMA SDK 的"安装器"型 SFX 模块）自解压
 * out/make/MeloDock-<version>-Setup.exe（单文件安装器）
 * ```
 *
 * ## 提权：安装器要管理员，主应用不要
 *
 * 默认安装目录是 `C:\Program Files\MeloDock`，那个目录对普通用户只读，
 * 所以安装器 exe 的清单必须是 `requireAdministrator`。electron-packager 17 的
 * `win32metadata` 只认 **kebab-case** 的 `requested-execution-level`
 * （见 `node_modules/electron-packager/src/win32.js` 里 `manifestProperties`
 * 数组），传 camelCase 的 `requestedExecutionLevel` 会被静默忽略 —— 不会报错，
 * 只是清单没改。这一点踩过，别改回去。
 *
 * 主应用 `MeloDock.exe` 由 `forge.config.ts` 单独打包，清单保持 `asInvoker`：
 * 用户每天双击运行时不该再弹 UAC。
 *
 * ## 为什么安装器是「另一个 Electron 应用」
 *
 * Squirrel 的 bootstrapper 是固定的：没界面、不能选路径。要做到「有界面 + 能选
 * 目录 + 界面跟播放器同一套风格」，最省事、也最可控的做法就是把安装器写成一个
 * 极简 Electron 应用（手写 HTML/CSS/JS，不引打包器），再用 `electron-packager`
 * 把它打成 exe。安装器本身要读 `payload.zip`，所以把 zip 作为 `extraResource`
 * 放进 `resources/`，运行时用 `process.resourcesPath` 定位 —— 不打进 asar：
 * asar 是给「大量小文件」设计的，塞一个 100MB 的 zip 进去只会让启动和
 * `ignore` 规则更绕，而且 SFX 自解压本来就要整目录打包，放 `resources/` 一样能带上。
 *
 * ## 用法
 *
 * ```bash
 * npm run installer                     # 完整构建：每次都重新 electron-forge package + 重新压 payload
 * npm run installer -- --skip-package   # 复用 out/MeloDock-win32-x64（只为改安装器界面时用）
 * npm run installer -- --skip-payload    # 复用 installer/payload.zip（主应用没变时用）
 * npm run installer -- --no-sfx          # 只出目录形态，不做单文件
 * ```
 *
 * ⚠️ 交付安装包时**不要**带 `--skip-package` / `--skip-payload`：payload 一旦不是
 * 最新源码打出来的，用户装上的就是旧代码 —— 这一条踩过坑，见 `ensurePackagedApp()`。
 *
 * ## 环境注意（Windows）
 *
 * - 必须清掉 `ELECTRON_RUN_AS_NODE` / `NODE_OPTIONS`，否则电子的子进程会被当成
 *   纯 Node 跑，`electron-forge` 会报 `bad option`。
 * - 7z 的 `/` 开头参数在 Git Bash 里会被改写成路径，所以所有外部命令都通过
 *   `spawnSync(..., { shell: false })` 直接调 exe，不经过 shell。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 仓库根目录 */
const ROOT = path.resolve(__dirname, "..");
/** 安装器源码目录（被 electron-packager 打包的对象） */
const INSTALLER_DIR = path.join(ROOT, "installer");
/** 主应用的打包产物（electron-forge package 的输出） */
const PACKAGED_APP_DIR = path.join(ROOT, "out", "MeloDock-win32-x64");
/**
 * 安装器目录形态的输出位置。
 *
 * 允许用环境变量 `MELODOCK_INSTALLER_OUT` 覆盖：Windows 上旧目录的 `app.asar`
 * 偶尔会被杀毒扫描 / 上次构建残留句柄独占（典型报错 `EBUSY: unlink app.asar`），
 * 这时换一个输出目录就能继续出包，不必等锁释放。默认值保持原样。
 */
const INSTALLER_OUT_DIR = process.env.MELODOCK_INSTALLER_OUT
    ? path.resolve(process.env.MELODOCK_INSTALLER_OUT)
    : path.join(ROOT, "out", "installer");
/** 最终产物目录（与 Squirrel 原本的 out/make 保持一致，方便脚本接力） */
const MAKE_DIR = path.join(ROOT, "out", "make");
/** 主应用包体压缩包（不入库，见 .gitignore） */
const PAYLOAD_ZIP = path.join(INSTALLER_DIR, "payload.zip");
/** 构建信息（版本号等，打包时作为 extraResource 塞给安装器） */
const BUILD_INFO_PATH = path.join(INSTALLER_DIR, "build-info.json");
/** SFX 相关临时文件目录（刻意不用 `.sfx-cache` 这种点开头目录：本仓库/工具链
 *  会清理 out/ 下的隐藏目录，缓存被删掉会导致下载步骤白跑） */
const SFX_CACHE_DIR = path.join(ROOT, "out", "sfx-cache");

/** 单文件安装器用的品牌化 SFX 副本（先给 SFX 模块换图标再拼接，避免 rcedit 破坏 overlay） */
const BRANDED_SFX = path.join(SFX_CACHE_DIR, "7zSD-branded.sfx");

/**
 * 图形卸载器运行时的装配目录**不复用固定路径**：固定目录重跑时要先删掉上一版
 * 遗留的 70+ 个文件，会撞上 safe-delete 的「单轮累计删除 >50 文件需确认」阈值，
 * 函数直接抛错 → `uninstaller-runtime.zip` 静默没生成 → 图形卸载页回退成命令行
 * （1.1.4 首包就踩到）。改为每次用 `fs.mkdtempSync` 在系统临时目录建唯一目录，
 * 既不需要批量删除，也保证绝不会把上一版的 `resources/app.asar` 混进新 zip。
 */

/** rcedit：给 PE 写 ICO 资源 */
const RCEDIT = path.join(ROOT, "node_modules", "rcedit", "bin", "rcedit-x64.exe");

/** 命令行开关 */
const argv = process.argv.slice(2);
const SKIP_PACKAGE = argv.includes("--skip-package");
const SKIP_PAYLOAD = argv.includes("--skip-payload");
const NO_SFX = argv.includes("--no-sfx");

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
/** 主应用版本号：安装器版本、产物名、注册表 DisplayVersion 全部跟随它 */
const VERSION = rootPkg.version;

/**
 * 构造子进程环境变量：剔除会让 Electron 退化成 Node 的变量。
 *
 * @returns {NodeJS.ProcessEnv} 干净的环境变量
 */
function childEnv() {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    return env;
}

/**
 * 执行一个外部命令，失败时抛出带输出的错误（而不是静默 exitCode）。
 *
 * @param {string} command 可执行文件
 * @param {string[]} args 参数
 * @param {{cwd?: string}} [options] 选项
 * @returns {void}
 */
function run(command, args, options = {}) {
    const result = spawnSync(command, args, {
        cwd: options.cwd || ROOT,
        env: childEnv(),
        stdio: options.stdio || "inherit",
        windowsHide: true,
        encoding: "utf8",
    });
    if (result.error) {
        throw new Error(`执行失败：${command}\n${result.error.message}`);
    }
    if (result.status !== 0) {
        throw new Error(`命令返回非零状态 ${result.status}：${command} ${args.join(" ")}`);
    }
}

/** 打印一行构建日志 */
function log(message) {
    console.log(`[installer] ${message}`);
}

/**
 * 递归求「最近修改时间」，用于判断主应用是否需要重新打包。
 *
 * @param {string} target 文件或目录
 * @param {number} [current] 当前最大值
 * @returns {number} 毫秒时间戳
 */
function latestMtime(target, current = 0) {
    let stat;
    try {
        stat = fs.statSync(target);
    } catch {
        return current;
    }
    if (!stat.isDirectory()) {
        return Math.max(current, stat.mtimeMs);
    }
    const ignore = new Set(["node_modules", ".git", "out", ".webpack"]);
    let newest = current;
    for (const name of fs.readdirSync(target)) {
        if (ignore.has(name) || name.startsWith(".webpack-old")) {
            continue;
        }
        newest = latestMtime(path.join(target, name), newest);
    }
    return newest;
}

/**
 * 主应用打包产物是否过期（产物不存在，或源码比产物新）。
 *
 * @returns {boolean} 是否需要重新 `electron-forge package`
 */
function isPackagedAppStale() {
    const exePath = path.join(PACKAGED_APP_DIR, "MeloDock.exe");
    if (!fs.existsSync(exePath)) {
        return true;
    }
    const packagedAt = fs.statSync(exePath).mtimeMs;
    const sourcesNewest = [
        path.join(ROOT, "src"),
        path.join(ROOT, "config"),
        path.join(ROOT, "res"),
        path.join(ROOT, "forge.config.ts"),
        path.join(ROOT, "package.json"),
    ].reduce((newest, target) => latestMtime(target, newest), 0);
    return sourcesNewest > packagedAt;
}

/**
 * 解析 `electron-forge` CLI 的入口脚本（直接用 node 跑，绕开 .cmd shim）。
 *
 * @returns {string} CLI 入口 js 路径
 */
function resolveForgeCli() {
    const pkgPath = path.join(ROOT, "node_modules", "@electron-forge", "cli", "package.json");
    const cliPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const binField = cliPkg.bin;
    const relative = typeof binField === "string" ? binField : binField["electron-forge"];
    if (!relative) {
        throw new Error("无法定位 @electron-forge/cli 的入口脚本");
    }
    return path.join(path.dirname(pkgPath), relative);
}

/**
 * 找到可用的 7z.exe（用来压缩 payload，也用来解压 SFX 模块包）。
 *
 * @returns {string | null} 7z 路径
 */
function find7z() {
    const candidates = [
        path.join(ROOT, "node_modules", "electron-winstaller", "vendor", "7z-x64.exe"),
        path.join(ROOT, "node_modules", "electron-winstaller", "vendor", "7z.exe"),
        "C:\\Program Files\\7-Zip\\7z.exe",
        "C:\\Program Files (x86)\\7-Zip\\7z.exe",
    ];
    return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/* -------------------------------------------------------------------------- */
/*                            1. 打包主应用                                    */
/* -------------------------------------------------------------------------- */

/**
 * 重新打包主应用，产物落在 `out/MeloDock-win32-x64`。
 *
 * **默认每次都重打**，只有显式 `--skip-package` 才复用旧产物。
 *
 * 为什么不再用"产物比源码新就跳过"的 mtime 判断：踩过一次 —— `out/` 里的产物是
 * 19:00 打的，主应用随后合了两个修复（`88b6c26` 等），而某些文件（git checkout、
 * 编辑器保存、CI 解包）会保留旧 mtime，判断就会误以为"产物还新"，于是**把带 bug
 * 的版本打进安装包**。安装包是最容易被用户当真的一份产物，宁可每次多花几分钟，
 * 也不能靠时间戳赌正确性。
 *
 * @returns {void}
 */
function ensurePackagedApp() {
    if (SKIP_PACKAGE) {
        log("跳过主应用打包（--skip-package）：复用 out/MeloDock-win32-x64");
        if (!fs.existsSync(path.join(PACKAGED_APP_DIR, "MeloDock.exe"))) {
            throw new Error(`--skip-package 但找不到 ${PACKAGED_APP_DIR}/MeloDock.exe`);
        }
        if (isPackagedAppStale()) {
            log("⚠️ 警告：out/MeloDock-win32-x64 比源码旧，本次打出来的安装包可能是旧代码");
        }
        return;
    }
    log("重新打包主应用（electron-forge package，约 3~6 分钟）…");
    run(process.execPath, [resolveForgeCli(), "package"], { cwd: ROOT });
    log("主应用打包完成");
}

/* -------------------------------------------------------------------------- */
/*                            2. 压缩 payload                                  */
/* -------------------------------------------------------------------------- */

/**
 * 把主应用打包产物压成 `installer/payload.zip`。
 *
 * 优先 7z（快、稳定、支持 >4GB），没有 7z 时退回 PowerShell `Compress-Archive`
 * （慢，250MB 大约 1~3 分钟，但零依赖）。
 *
 * @returns {void}
 */
function buildPayloadZip() {
    if (!fs.existsSync(PACKAGED_APP_DIR)) {
        throw new Error(`找不到主应用产物目录：${PACKAGED_APP_DIR}`);
    }
    if (SKIP_PAYLOAD && fs.existsSync(PAYLOAD_ZIP)) {
        log(`复用已有 payload.zip（--skip-payload，${(fs.statSync(PAYLOAD_ZIP).size / 1048576).toFixed(1)} MB）`);
        return;
    }
    if (fs.existsSync(PAYLOAD_ZIP)) {
        fs.rmSync(PAYLOAD_ZIP, { force: true });
    }

    const sevenZip = find7z();
    if (sevenZip) {
        log(`压缩 payload（7z）：${path.relative(ROOT, PAYLOAD_ZIP)}`);
        run(sevenZip, ["a", "-tzip", "-mx=3", "-bd", "-bso0", "-bsp0", PAYLOAD_ZIP, "*"], {
            cwd: PACKAGED_APP_DIR,
        });
    } else {
        log("未找到 7z.exe，改用 PowerShell Compress-Archive（会比较慢）");
        run("powershell", [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            `Compress-Archive -Path '${path.join(PACKAGED_APP_DIR, "*")}' -DestinationPath '${PAYLOAD_ZIP}' -Force`,
        ]);
    }

    const size = fs.statSync(PAYLOAD_ZIP).size;
    if (size < 1024 * 1024) {
        throw new Error(`payload.zip 只有 ${size} 字节，压缩过程可能失败了`);
    }
    log(`payload.zip 生成完成：${(size / 1048576).toFixed(1)} MB`);
}

/* -------------------------------------------------------------------------- */
/*                            3. 打包安装器                                    */
/* -------------------------------------------------------------------------- */

/**
 * 用 electron-packager 把 `installer/` 打成 win32-x64 应用目录。
 *
 * @returns {string} 安装器 exe 路径
 */
async function packageInstaller() {
    const packager = require("electron-packager");
    const electronVersion = JSON.parse(
        fs.readFileSync(path.join(ROOT, "node_modules", "electron", "package.json"), "utf8"),
    ).version;

    // 版本号写进 extraResource：安装器运行时从 resources/build-info.json 读
    fs.writeFileSync(
        BUILD_INFO_PATH,
        `${JSON.stringify(
            {
                version: VERSION,
                payloadBytes: fs.statSync(PAYLOAD_ZIP).size,
                generatedAt: new Date().toISOString(),
            },
            null,
            4,
        )}\n`,
        "utf8",
    );

    log("打包安装器（electron-packager）…");
    const appPaths = await packager({
        dir: INSTALLER_DIR,
        out: INSTALLER_OUT_DIR,
        platform: "win32",
        arch: "x64",
        name: "MeloDock-Setup",
        executableName: "MeloDock-Setup",
        appVersion: VERSION,
        buildVersion: VERSION,
        electronVersion,
        icon: path.join(ROOT, "res", "logo.ico"),
        asar: true,
        overwrite: true,
        prune: true,
        // payload.zip 体积大且是「数据」不是「代码」，放进 resources/ 而不是 asar
        extraResource: [
            PAYLOAD_ZIP,
            BUILD_INFO_PATH,
            path.join(ROOT, "res", "logo.png"),
        ],
        // extraResource 里的文件已单独拷贝，避免在 asar 里再存一份（会翻倍）
        ignore: [/^\/payload\.zip$/, /^\/build-info\.json$/, /^\/\.gitignore$/],
        win32metadata: {
            CompanyName: "MeloDock",
            ProductName: "MeloDock Setup",
            FileDescription: "MeloDock 安装程序",
            InternalName: "MeloDock-Setup",
            OriginalFilename: "MeloDock-Setup.exe",
            // 默认装到 %ProgramFiles%\MeloDock，必须提权。
            // ⚠️ 键名是 kebab-case：electron-packager 17 只认这个写法，
            // camelCase 的 requestedExecutionLevel 会被静默忽略（不报错、不生效）。
            "requested-execution-level": "requireAdministrator",
        },
        appCopyright: "GPL",
    });

    const appPath = appPaths[0];
    const exePath = path.join(appPath, "MeloDock-Setup.exe");
    if (!fs.existsSync(exePath)) {
        throw new Error(`安装器打包失败，找不到 ${exePath}`);
    }
    log(`安装器目录形态：${path.relative(ROOT, exePath)}`);
    return exePath;
}

/* -------------------------------------------------------------------------- */
/*                            4. 单文件 SFX                                    */
/* -------------------------------------------------------------------------- */

/**
 * 单文件安装器用的 SFX 模块文件名。
 *
 * ## 为什么必须是 `7zSD.sfx`，不能是 `7z.sfx`
 *
 * 7-Zip 发行版里有两个同名易混的模块，行为完全不同：
 *
 * | 模块        | 来源                     | 行为 |
 * | ----------- | ------------------------ | ---- |
 * | `7z.sfx`    | 7-Zip 安装目录           | **纯 GUI 解压器**：双击弹「解压到」对话框，让用户点 Extract，**不读 config.txt**，也不会运行任何程序 |
 * | `7zSD.sfx`  | LZMA SDK `bin/7zSD.sfx`  | **安装器型 SFX**：读 `;!@Install@!` 配置块，静默解压到临时目录再运行 `RunProgram` |
 *
 * 之前单文件安装器用的就是 `7z.sfx` + 一段 `RunProgram`/`GUIMode` 配置 ——
 * 配置被整体忽略（`7z.sfx` 的二进制里连 `RunProgram`/`GUIMode` 这些字符串都没有），
 * 所以双击只会先弹一个 7-Zip 的解压窗，用户还得自己点。换 `7zSD.sfx` 才是对的。
 *
 * ## 关于 `GUIMode`
 *
 * `7zSD.sfx` 认识的配置键只有这几个（二进制里能直接找到）：
 * `Title` / `BeginPrompt` / `Progress` / `Directory` / `ExecuteFile` /
 * `ExecuteParameters` / `RunProgram`。**没有 `GUIMode`** —— 写了也会被忽略。
 * 真正决定"弹不弹解压进度窗"的是 `Progress="no"`。
 */
const SFX_MODULE_NAME = "7zSD.sfx";

/**
 * LZMA SDK 的下载候选（按新旧排序，取第一个能下到的）。
 *
 * SFX 模块只随 **LZMA SDK**（`lzma<ver>.7z` 里的 `bin/7zSD.sfx`）分发：
 * - 7-Zip 的 `7z<ver>-extra.7z` 里**没有** `.sfx`（只有 7za.exe / 7za.dll）；
 * - 7-Zip 安装程序里只有 GUI 版 `7z.sfx`（正是我们要避开的那个）。
 */
const LZMA_SDK_CANDIDATES = ["lzma2501.7z", "lzma2408.7z", "lzma1900.7z"];

/**
 * 校验一个文件是不是「能读 `;!@Install@!` 配置的安装器型 SFX 模块」。
 *
 * 判据不是文件名而是**内容**：MZ 头 + 体积下限 + 二进制里能找到 `RunProgram`
 * 和 `Progress` 这两个配置键。`7z.sfx`（GUI 解压器）里没有这两个字符串，
 * 所以这个检查恰好能拦住"We 又拿错模块了"这个最容易犯的错。
 *
 * @param {string} file 候选路径
 * @returns {boolean} 是否可用
 */
function isInstallerSfxFile(file) {
    try {
        const buffer = fs.readFileSync(file);
        if (buffer.length < 64 * 1024) {
            return false;
        }
        if (buffer.subarray(0, 2).toString("latin1") !== "MZ") {
            return false;
        }
        return (
            buffer.includes(Buffer.from("RunProgram", "latin1")) &&
            buffer.includes(Buffer.from("Progress", "latin1"))
        );
    } catch {
        return false;
    }
}

/**
 * 下载一个文件到本地，带重试（build 机器的网络经常半路断）。
 *
 * @param {string} url 下载地址
 * @param {string} destPath 落盘路径
 * @param {number} minBytes 小于这个体积就当作失败
 * @returns {Promise<void>}
 */
async function downloadFile(url, destPath, minBytes) {
    const attempts = 3;
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            const response = await fetch(url, {
                redirect: "follow",
                headers: { "user-agent": "Mozilla/5.0" },
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const buffer = Buffer.from(await response.arrayBuffer());
            if (buffer.length < minBytes) {
                throw new Error(`只下到 ${buffer.length} 字节（预期 ≥ ${minBytes}）`);
            }
            fs.mkdirSync(path.dirname(destPath), { recursive: true });
            fs.writeFileSync(destPath, buffer);
            return;
        } catch (error) {
            lastError = error;
            log(`下载失败（第 ${attempt}/${attempts} 次）：${url}：${error.message}`);
        }
    }
    throw new Error(`下载失败：${url}：${lastError ? lastError.message : "未知原因"}`);
}

/**
 * 拿到可用的 `7zSD.sfx`，找不到返回 null。
 *
 * 取值顺序：
 * 1. `out/sfx-cache/7zSD.sfx`（之前取过，缓存命中直接复用）；
 * 2. 下载 LZMA SDK 再解出 `bin/7zSD.sfx`（一次性，之后走缓存）。
 *
 * 拿到后一定过一遍 `isInstallerSfxFile()` —— 缓存里可能躺着上一版脚本错误
 * 放进去的 `7z.sfx`，内容校验能把它拦下来。
 *
 * @returns {Promise<string | null>} 7zSD.sfx 路径
 */
async function ensureSfxModule() {
    const cached = path.join(SFX_CACHE_DIR, SFX_MODULE_NAME);
    if (isInstallerSfxFile(cached)) {
        return cached;
    }

    const sevenZip = find7z();
    if (!sevenZip) {
        log("没有可用的 7z.exe，无法解开 LZMA SDK 取出 SFX 模块");
        return null;
    }

    fs.mkdirSync(SFX_CACHE_DIR, { recursive: true });
    for (const name of LZMA_SDK_CANDIDATES) {
        const url = `https://www.7-zip.org/a/${name}`;
        const sdkPath = path.join(SFX_CACHE_DIR, name);
        log(`获取安装器 SFX 模块（7zSD.sfx）：${url}`);
        try {
            let needDownload = true;
            try {
                needDownload = fs.statSync(sdkPath).size < 512 * 1024;
            } catch {
                needDownload = true;
            }
            if (needDownload) {
                await downloadFile(url, sdkPath, 512 * 1024);
            }
            // `e` = 解到输出目录根，不要把 SDK 的 bin/ 目录结构带出来
            run(sevenZip, [
                "e",
                "-y",
                "-bd",
                "-bso0",
                "-bsp0",
                `-o${SFX_CACHE_DIR}`,
                sdkPath,
                `bin/${SFX_MODULE_NAME}`,
            ]);
            if (isInstallerSfxFile(cached)) {
                log(`SFX 模块就绪：${path.relative(ROOT, cached)}`);
                return cached;
            }
            log(`解开 ${name} 后没找到可用的 ${SFX_MODULE_NAME}`);
        } catch (error) {
            log(`获取 SFX 模块失败（${name}）：${error.message}`);
        }
    }
    return null;
}

/**
 * 生成 SFX 的 `config.txt`。
 *
 * 关键一行是 `Progress="no"`：不显示 7-Zip 的解压进度窗，解压完直接把控制权
 * 交给 `RunProgram`，也就是我们自己的图形安装器。
 *
 * 注意**没有** `GUIMode`：`7zSD.sfx` 根本不认这个键（见 `SFX_MODULE_NAME` 的说明）。
 *
 * @returns {string} 配置文本（CRLF，UTF-8）
 */
function buildSfxConfig() {
    return (
        [
            ";!@Install@!UTF-8!",
            'Title="MeloDock 安装程序"',
            // no = 不弹解压进度窗；解压到临时目录后直接跑 RunProgram
            'Progress="no"',
            'RunProgram="MeloDock-Setup.exe"',
            ";!@InstallEnd@!",
            "",
        ].join("\r\n")
    );
}

/**
 * 生成带品牌图标的 `7zSD.sfx` 副本。
 *
 * 单文件安装包是 `7zSD.sfx + config.txt + payload.7z` 的二进制拼接，PE 图标
 * 取自 SFX 模块（默认只有 7-Zip 的通用 2 帧图标）。**不能**在拼接完成后对
 * 成品跑 rcedit —— 那样会重写 PE 并丢掉作为 overlay 附在后面的 7z 压缩体，
 * 安装包直接失效。正确做法是先把 SFX 模块复制一份、给它换图标，再拿它拼接。
 *
 * @param {string} sfxModule 原始 7zSD.sfx 路径
 * @returns {string | null} 品牌化副本路径；失败返回 null 由调用方回退原模块
 */
function buildBrandedSfx(sfxModule) {
    const icon = path.join(ROOT, "res", "logo.ico");
    if (!fs.existsSync(RCEDIT) || !fs.existsSync(icon)) {
        return null;
    }
    try {
        fs.mkdirSync(SFX_CACHE_DIR, { recursive: true });
        fs.copyFileSync(sfxModule, BRANDED_SFX);
        run(RCEDIT, [BRANDED_SFX, "--set-icon", icon], { stdio: "pipe" });
        if (!isInstallerSfxFile(BRANDED_SFX)) {
            log("品牌化 SFX 内容校验失败，回退原始模块");
            return null;
        }
        log("单文件安装包图标已替换为 MeloDock 品牌 logo");
        return BRANDED_SFX;
    } catch (error) {
        log(`品牌化 SFX 失败（回退原始模块）：${error.message}`);
        return null;
    }
}

/**
 * 生成「图形卸载器运行时」并塞进安装器的 `resources/`。
 *
 * 安装器是 SFX 单文件，跑完临时解压目录就没了，安装目录里本来没有任何
 * 安装器 exe 可供 `UninstallString` 指向。这里从目录形态的安装器复制一份
 * **精简运行时**：exe + dll + `resources/app/` + build-info.json + logo.png，
 * 唯独排除 150MB 的 payload.zip。压成 `uninstaller-runtime.zip` 放进
 * `resources/`，安装时由 `installer/uninstall.js` 解到
 * `<installDir>\uninstaller\`，注册表卸载项指向它并带 `--uninstall`。
 *
 * ## 为什么落地 `resources/app/` 而不是 `resources/app.asar`
 *
 * 1.1.3 直接复制 `app.asar`：同一个 asar 在 SFX 临时目录能正常启动，落到
 * `Program Files` 后 Electron 却报 `Invalid package …\resources\app.asar`。
 * 离线验证过 zip 里的 asar 字节完整、`@electron/asar` 也能 `listPackage`，
 * 所以不是解压损坏，而是「让落地副本走 asar 加载」这条路径本身不稳。
 * Electron 在 `resources/app.asar` 不存在时会直接加载 `resources/app/main.js`，
 * 因此这里用 `@electron/asar.extractAll()` 把 asar 解包成普通目录，彻底绕开
 * asar 解析；落地的 exe 只按普通文件读代码，不再触发 `Invalid package`。
 *
 * @param {string} installerExe 目录形态安装器的 exe 路径
 * @returns {boolean} 是否生成成功
 */
function buildUninstallerRuntime(installerExe) {
    const sevenZip = find7z();
    if (!sevenZip) {
        log("⚠️ 没有可用的 7z.exe，跳过图形卸载器（将回退命令行卸载）");
        return false;
    }
    const appDir = path.dirname(installerExe);
    const resourcesDir = path.join(appDir, "resources");
    const zipPath = path.join(resourcesDir, "uninstaller-runtime.zip");

    // 每次构建都用全新的唯一装配目录：不删旧目录、不复用旧内容。
    // 放在系统临时目录里，压完 zip 后留在原地供排查（由系统清理，不主动批量删除）。
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "melodock-urt-"));

    try {
        fs.mkdirSync(path.join(runtimeDir, "resources"), { recursive: true });

        // 1) 顶层 Electron 运行时（exe / dll / pak / locales…），resources 单独处理
        for (const name of fs.readdirSync(appDir)) {
            if (name === "resources") {
                continue;
            }
            const src = path.join(appDir, name);
            const dst = path.join(runtimeDir, name);
            if (fs.statSync(src).isDirectory()) {
                fs.cpSync(src, dst, { recursive: true });
            } else {
                fs.copyFileSync(src, dst);
            }
        }

        // 2) resources：build-info.json / logo.png 直接复制；app.asar 解包成 app/
        //    不复制 app.asar —— 落地副本走 asar 加载会报 Invalid package（见函数注释）
        for (const name of ["build-info.json", "logo.png"]) {
            const src = path.join(resourcesDir, name);
            if (fs.existsSync(src)) {
                fs.copyFileSync(src, path.join(runtimeDir, "resources", name));
            }
        }
        const asar = require("@electron/asar");
        const asarPath = path.join(resourcesDir, "app.asar");
        const runtimeAppDir = path.join(runtimeDir, "resources", "app");
        asar.extractAll(asarPath, runtimeAppDir);
        // 入口文件缺失时直接抛错，让 try/catch 走「生成失败」分支，不产出坏 zip
        for (const required of ["main.js", "package.json"]) {
            if (!fs.existsSync(path.join(runtimeAppDir, required))) {
                throw new Error(`解包后的卸载器运行时缺少 app/${required}`);
            }
        }

        if (fs.existsSync(zipPath)) {
            fs.rmSync(zipPath, { force: true });
        }
        run(sevenZip, ["a", "-tzip", "-mx=3", "-bd", "-bso0", "-bsp0", zipPath, "*"], {
            cwd: runtimeDir,
        });
        const size = fs.statSync(zipPath).size;
        if (size < 1024 * 1024) {
            throw new Error(`卸载器运行时 zip 只有 ${size} 字节`);
        }
        log(`图形卸载器运行时：${path.relative(ROOT, zipPath)}（${(size / 1048576).toFixed(1)} MB）`);
        return true;
    } catch (error) {
        log(`⚠️ 图形卸载器运行时生成失败（将回退命令行卸载）：${error.message}`);
        return false;
    }
}

/**
 * 把安装器目录打成**单文件**自解压 exe。
 *
 * 首选 7-Zip 的安装器型 SFX：`copy /b 7zSD.sfx + config.txt + payload.7z target.exe`，
 * 解压后运行 `MeloDock-Setup.exe`（内层安装器自己是 requireAdministrator，
 * 所以 UAC 会在**解压完成、界面出现前**弹一次）。
 *
 * 失败时退回 Windows 自带的 IExpress（SED 脚本 + `iexpress /N /Q`）。
 *
 * @param {string} installerExe 目录形态里的 exe
 * @returns {Promise<{ok: boolean, path?: string, method?: string, reason?: string}>} 结果
 */
async function buildSingleFileInstaller(installerExe) {
    const targetPath = path.join(MAKE_DIR, `MeloDock-${VERSION}-Setup.exe`);
    fs.mkdirSync(MAKE_DIR, { recursive: true });
    if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { force: true });
    }

    const sevenZip = find7z();
    const sfxModule = sevenZip ? await ensureSfxModule() : null;
    // 先给 SFX 模块换品牌图标再拼接（不能对成品跑 rcedit，会丢 overlay）
    const sfxToUse = sfxModule ? buildBrandedSfx(sfxModule) || sfxModule : null;

    if (sfxModule) {
        try {
            log("生成单文件安装器（7-Zip 安装器型 SFX）…");
            const appDir = path.dirname(installerExe);
            const payload7z = path.join(SFX_CACHE_DIR, `MeloDock-Setup-${VERSION}.7z`);
            const configPath = path.join(SFX_CACHE_DIR, "sfx-config.txt");
            fs.mkdirSync(SFX_CACHE_DIR, { recursive: true });

            if (fs.existsSync(payload7z)) {
                fs.rmSync(payload7z, { force: true });
            }
            run(sevenZip, ["a", "-t7z", "-mx=3", "-bd", "-bso0", "-bsp0", payload7z, "*"], {
                cwd: appDir,
            });

            fs.writeFileSync(configPath, buildSfxConfig(), "utf8");

            // 二进制拼接：sfx 模块 + 配置 + 压缩体
            const outFd = fs.openSync(targetPath, "w");
            try {
                for (const part of [sfxToUse, configPath, payload7z]) {
                    const fd = fs.openSync(part, "r");
                    try {
                        const chunk = Buffer.allocUnsafe(1024 * 1024);
                        let position = 0;
                        for (;;) {
                            const read = fs.readSync(fd, chunk, 0, chunk.length, position);
                            if (read <= 0) {
                                break;
                            }
                            fs.writeSync(outFd, chunk, 0, read);
                            position += read;
                        }
                    } finally {
                        fs.closeSync(fd);
                    }
                }
            } finally {
                fs.closeSync(outFd);
            }

            const size = fs.statSync(targetPath).size;
            if (size < 1024 * 1024) {
                throw new Error("SFX 产物异常（体积过小）");
            }
            return { ok: true, path: targetPath, method: "7zSD-sfx" };
        } catch (error) {
            log(`7-Zip 安装器型 SFX 失败：${error.message}`);
        }
    } else {
        log("没有可用的 7zSD.sfx 模块，跳过 7-Zip SFX");
    }

    try {
        log("改用 IExpress 生成单文件安装器（较慢）…");
        return await buildWithIExpress(installerExe, targetPath);
    } catch (error) {
        return { ok: false, reason: error.message };
    }
}

/**
 * 用 Windows 自带的 IExpress 打包单文件自解压 exe。
 *
 * @param {string} installerExe 目录形态里的 exe
 * @param {string} targetPath 目标 exe
 * @returns {Promise<{ok: boolean, path: string, method: string}>} 结果
 */
async function buildWithIExpress(installerExe, targetPath) {
    const appDir = path.dirname(installerExe);
    const sedPath = path.join(SFX_CACHE_DIR, "melodock.sed");
    fs.mkdirSync(SFX_CACHE_DIR, { recursive: true });

    /** 递归收集待打包文件（相对 appDir 的路径，Windows 分隔符） */
    const collect = (dir, prefix = "") => {
        const files = [];
        for (const name of fs.readdirSync(dir)) {
            const absolute = path.join(dir, name);
            const relative = prefix ? `${prefix}\\${name}` : name;
            if (fs.statSync(absolute).isDirectory()) {
                files.push(...collect(absolute, relative));
            } else {
                files.push(relative);
            }
        }
        return files;
    };

    const files = collect(appDir);
    // IExpress 的 SED 里文件用 %FILE0%…%FILEn% 引用，上限 900 个
    if (files.length > 899) {
        throw new Error(`IExpress 单文件最多 900 个文件，当前 ${files.length} 个`);
    }

    const sed = [
        "[Version]",
        "Class=IEXPRESS",
        "SEDVersion=3",
        "[Options]",
        "PackagePurpose=InstallApp",
        "ShowInstallProgramWindow=1",
        "HideExtractAnimation=1",
        "UseLongFileName=1",
        "InsideCompressed=0",
        "CAB_FixedSize=0",
        "CAB_ResvCodeSigning=0",
        "RebootMode=N",
        "InstallPrompt=",
        "DisplayLicense=",
        "FinishMessage=",
        `TargetName=${targetPath}`,
        "FriendlyName=MeloDock Setup",
        "AppLaunched=MeloDock-Setup.exe",
        "PostInstallCmd=<None>",
        "AdminQueries=N",
        "[SourceFiles]",
        `SourceFiles0=${appDir}\\`,
        "[SourceFiles0]",
        ...files.map((file, index) => `%FILE${index}%=${file}`),
        "[Strings]",
        "",
    ].join("\r\n");
    fs.writeFileSync(sedPath, sed, "ascii");

    run("iexpress.exe", ["/N", "/Q", sedPath], { cwd: SFX_CACHE_DIR });

    if (!fs.existsSync(targetPath)) {
        throw new Error("IExpress 未生成目标文件");
    }
    return { ok: true, path: targetPath, method: "iexpress" };
}

/* -------------------------------------------------------------------------- */
/*                                  主流程                                     */
/* -------------------------------------------------------------------------- */

async function main() {
    log(`构建 MeloDock 安装器 v${VERSION}`);
    fs.mkdirSync(MAKE_DIR, { recursive: true });

    ensurePackagedApp();
    buildPayloadZip();
    const installerExe = await packageInstaller();
    // 生成图形卸载器运行时（放进安装器 resources/，SFX 打包时一并带上）
    buildUninstallerRuntime(installerExe);

    if (NO_SFX) {
        log(`已跳过单文件打包（--no-sfx）。目录形态：${path.relative(ROOT, installerExe)}`);
        return;
    }

    const single = await buildSingleFileInstaller(installerExe);
    if (single.ok) {
        const size = fs.statSync(single.path).size;
        log(`单文件安装器（${single.method}）：${path.relative(ROOT, single.path)}（${(size / 1048576).toFixed(1)} MB）`);
    } else {
        log("单文件打包失败，交付目录形态：");
        log(`  ${path.relative(ROOT, installerExe)}`);
        log(`  原因：${single.reason}`);
    }
    log("完成。");
}

main().catch((error) => {
    console.error(`[installer] 构建失败：${error && error.stack ? error.stack : error}`);
    process.exitCode = 1;
});

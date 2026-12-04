/**
 * @file scripts/ensure-squirrel-vendor.mjs
 * @description
 * 为 Squirrel.Windows 补齐 `7z.exe` / `7z.dll`（打包前自动执行，见 package.json 的 `premake`）。
 *
 * ## 为什么需要这一步
 *
 * `electron-winstaller@5.3.1` 的 `vendor/` 里只有**按架构命名**的 7-Zip：
 * `7z-x64.exe` / `7z-arm64.exe` / 对应的 `.dll`，**没有** `7z.exe`。
 * 而它捆绑的 `Squirrel.exe`（2.0.1，.NET Framework AnyCPU）在解包 nupkg 和
 * 压缩 release 包时会固定去找同目录下的 `7z.exe` / `7z.dll`：
 *
 * ```
 * Utility: Failed to extract file ...\MeloDock-1.0.0-full.nupkg to ...\SquirrelTemp\tempa
 * 系统找不到指定的文件。
 *   at Squirrel.Utility.<CreateZipFromDirectory>
 * ```
 *
 * 结果就是 `electron-forge make` 在 maker 阶段直接以 exit code 4294967295 失败，
 * 而且日志是一堆 .NET 堆栈，看不出真正缺的是哪一个文件。
 *
 * ## 为什么是"复制"而不是改依赖
 *
 * 换 `electron-winstaller` 版本不一定能解决（同一份 vendor 结构一直没变），
 * 换 NSIS / electron-builder 等于把整条打包链路重做一遍。
 * 这里按架构把 x64 的二进制复制成 Squirrel 期待的名字，是成本最低且可重复的做法：
 * 脚本幂等，CI 上每次 `npm run make` 都会自动补。
 *
 * ## 只在 x64 上补
 *
 * 本项目的安装包只出 win32-x64（`electron-forge make` 默认打当前架构）。
 * 真要出 arm64 包时，把下面的 SOURCE_SUFFIX 换成 `-arm64` 即可。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** electron-winstaller 的 vendor 目录（7-Zip 与 Squirrel.exe 都在这儿） */
const VENDOR_DIR = path.resolve(
    __dirname,
    "../node_modules/electron-winstaller/vendor",
);

/** 架构后缀：本项目只出 x64 安装包 */
const SOURCE_SUFFIX = "-x64";

/** 需要补齐的「目标名 -> 源文件名」 */
const ALIASES = [
    ["7z.exe", `7z${SOURCE_SUFFIX}.exe`],
    ["7z.dll", `7z${SOURCE_SUFFIX}.dll`],
];

function main() {
    if (process.platform !== "win32") {
        // 只有 Windows 安装器需要 Squirrel，macOS 打包走 ZIP/DMG
        return;
    }
    if (!fs.existsSync(VENDOR_DIR)) {
        console.warn(`[squirrel-vendor] 未找到 vendor 目录，跳过：${VENDOR_DIR}`);
        return;
    }

    for (const [target, source] of ALIASES) {
        const targetPath = path.join(VENDOR_DIR, target);
        const sourcePath = path.join(VENDOR_DIR, source);

        if (fs.existsSync(targetPath)) {
            continue;
        }
        if (!fs.existsSync(sourcePath)) {
            // 上游结构变了：宁可显式报错，也不要等到 maker 阶段炸出一堆 .NET 堆栈
            throw new Error(
                `[squirrel-vendor] 缺少 ${source}，无法为 Squirrel 补 ${target}。` +
                    "electron-winstaller 的 vendor 结构可能已变化，请检查 node_modules/electron-winstaller/vendor。",
            );
        }
        fs.copyFileSync(sourcePath, targetPath);
        console.log(`[squirrel-vendor] ${source} -> ${target}`);
    }
}

main();

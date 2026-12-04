/**
 * @file installer/path-rules.js
 * @description
 * 安装目录相关的**纯函数**（无 Electron、无 fs、无 child_process 依赖）。
 *
 * 单独抽一个文件的目的：这些规则要能被 `node` 直接 require 跑单测，
 * 也要同时被主进程（`main.js`）复用。渲染层是纯静态 HTML，拿不到这些函数，
 * 所以「补子目录」这件事在主进程里做，渲染层只负责显示返回值。
 *
 * ## 为什么选完目录还要补一层 `MeloDock`
 *
 * 用户在「浏览…」里选的是**父目录**（例如 `D:\Program Files`），心理预期是
 * 「装到这儿」。如果直接解压进 `D:\Program Files`，几百个 dll/exe 会散落在
 * 这个目录里，卸载时只能靠白名单一个个删，很容易误删别人的文件。
 * 统一补一层 `MeloDock` 之后：安装目录 = `D:\Program Files\MeloDock`，
 * 卸载时整目录删掉即可，用户选的目录里只会多出一个文件夹。
 */

"use strict";

/** 应用目录名，同时也是安装目录的最后一段、快捷方式名、注册表键名 */
const APP_DIR_NAME = "MeloDock";

/**
 * 把任意混用的分隔符统一成 Windows 反斜杠。
 *
 * @param {string} dir 路径
 * @returns {string} 只用 `\` 的路径
 */
function toWindowsSeparators(dir) {
    return String(dir).replace(/\//g, "\\");
}

/**
 * 去掉末尾的分隔符，但**盘符根**（`D:\`）保持不变。
 *
 * `D:\` 去掉末尾反斜杠会变成 `D:` —— 那是「D 盘的当前目录」而不是根目录，
 * 拼出来的 `D:MeloDock` 会被 Windows 解释成当前目录下的相对路径。
 *
 * @param {string} dir 已经统一过分隔符的路径
 * @returns {string} 规范化后的路径
 */
function stripTrailingSeparators(dir) {
    let result = dir;
    // 长度 > 3 才裁：`D:\` 正好 3 个字符，必须留着
    while (result.length > 3 && result.endsWith("\\")) {
        result = result.slice(0, -1);
    }
    return result;
}

/**
 * 判断是不是盘符根（`D:\` 或裸的 `D:`）。
 *
 * @param {string} dir 路径
 * @returns {boolean} 是否盘符根
 */
function isDriveRoot(dir) {
    return /^[a-zA-Z]:(\\+)?$/.test(String(dir));
}

/**
 * 判断是不是 UNC 路径（`\\server\share`）。
 *
 * @param {string} dir 路径
 * @returns {boolean} 是否 UNC
 */
function isUncPath(dir) {
    return String(dir).startsWith("\\\\");
}

/**
 * 规范化安装路径：统一反斜杠、折叠重复分隔符、去掉末尾分隔符、补全盘符根。
 *
 * 这里刻意**不**做 `path.resolve()`：resolve 会把 `\\server\share` 当成
 * 当前盘上的相对路径（在 Windows 上 Node 的 `path.win32.resolve` 虽然认 UNC，
 * 但在 Linux 上跑单测就完全不认了）。安装路径的规则自己掌握，跨平台可测。
 *
 * @param {string} dir 用户输入 / 命令行给的路径
 * @returns {string | null} 规范化后的路径；输入为空时返回 null
 */
function normalizeDir(dir) {
    const raw = toWindowsSeparators(String(dir == null ? "" : dir).trim());
    if (!raw) {
        return null;
    }

    // 折叠多余的重复分隔符（`D:\\a\\\\b` → `D:\a\b`），但 UNC 的前导 `\\` 要留下
    const unc = raw.startsWith("\\\\");
    let result = raw.replace(/\\{2,}/g, "\\");
    if (unc) {
        result = `\\${result}`;
    }

    result = stripTrailingSeparators(result);

    // `D:` → `D:\`（用户手打或某些对话框会给出不带反斜杠的盘符）
    if (/^[a-zA-Z]:$/.test(result)) {
        result = `${result}\\`;
    }

    return result;
}

/**
 * 取路径的最后一段文件名（盘符根返回空串）。
 *
 * @param {string} dir 路径
 * @returns {string} 最后一段
 */
function lastSegment(dir) {
    // UNC 与普通路径的取法一致：都按最后一个反斜杠切
    const trimmed = stripTrailingSeparators(String(dir));
    if (isDriveRoot(trimmed)) {
        return "";
    }
    const index = trimmed.lastIndexOf("\\");
    return index === -1 ? trimmed : trimmed.slice(index + 1);
}

/**
 * 把用户选的目录补成**安装目录**：最后一段大小写不敏感地等于 `MeloDock`
 * 就原样保留，否则追加一层 `\MeloDock`。
 *
 * 边界（与 `scripts/verify-path-rules` 的单测一一对应）：
 * - `D:\`                        → `D:\MeloDock`（盘符根要补，且不能变成 `D:MeloDock`）
 * - `D:\Program Files\`          → `D:\Program Files\MeloDock`（末尾反斜杠先去掉）
 * - `D:\games\melodock`          → `D:\games\melodock`（小写也算，不重复套娃）
 * - `\\server\share`             → `\\server\share\MeloDock`（UNC 保持前导 `\\`）
 * - `C:\Program Files`           → `C:\Program Files\MeloDock`（默认路径的来源）
 *
 * @param {string} dir 用户选择的目录
 * @returns {{path: string | null, appended: boolean, normalized: string | null}}
 *   `path` 最终安装目录；`appended` 是否追加了 `MeloDock` 这一层；
 *   `normalized` 规范化后的原始选择（调试/日志用）
 */
function ensureAppDir(dir) {
    const normalized = normalizeDir(dir);
    if (!normalized) {
        return { path: null, appended: false, normalized: null };
    }

    const tail = lastSegment(normalized).trim();
    if (tail.toLowerCase() === APP_DIR_NAME.toLowerCase()) {
        return { path: normalized, appended: false, normalized };
    }

    const base = isDriveRoot(normalized) ? normalized : `${normalized}\\`;
    return { path: `${base}${APP_DIR_NAME}`, appended: true, normalized };
}

module.exports = {
    APP_DIR_NAME,
    ensureAppDir,
    isDriveRoot,
    isUncPath,
    lastSegment,
    normalizeDir,
    toWindowsSeparators,
};

/**
 * 只在主进程中使用 获取资源文件的绝对路径
 * @param resourceName 资源文件名
 * @return 资源文件的绝对路径
 */

import { app } from "electron";
import path from "path";
import { existsSync } from "node:fs";

/**
 * 从某个起点向上逐级找「含 `res/lang` 的目录」。
 *
 * ⚠️ 为什么必须向上走：Electron Forge 开发态把主进程 bundle 放进
 * `node_modules/electron/dist/resources/app/.webpack`，`__dirname` 被 webpack
 * 替换后是 `resources` 这一层 —— 直接猜 `__dirname/../../res` 会落到
 * `resources/res`（不存在），表现为：
 * - i18n 读不到语言包 → 菜单全变成 `side_bar.top_list` 这类 key；
 * - `.service/request-forwarder.js` 找不到 → 主进程退出、forge 反复重启。
 *
 * @param startDir 起点目录
 * @param maxDepth 最多向上几层（默认 8，足够覆盖 forge 的临时目录）
 * @returns `res` 目录绝对路径；找不到返回 `null`
 */
function walkUpForRes(startDir: string, maxDepth = 8): string | null {
    let dir = path.resolve(startDir);
    for (let depth = 0; depth <= maxDepth; depth++) {
        try {
            const candidate = path.resolve(dir, "res");
            if (existsSync(path.resolve(candidate, "lang"))) {
                return candidate;
            }
        } catch {
            // 忽略探测失败，继续向上
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            break;
        }
        dir = parent;
    }
    return null;
}

/**
 * 找到 `res` 资源根目录。
 *
 * 生产包直接用 `process.resourcesPath/res`；开发态从几个可能的起点
 * （appPath / cwd / `__dirname` / resourcesPath）分别向上找 `res/lang`。
 *
 * @returns 资源根目录绝对路径
 */
export function getResRoot(): string {
    /**
     * 生产包：`res` 是打包时拷进 `resources` 的，直接用它。
     *
     * 但**不能只看 `app.isPackaged`**：electron-forge 开发态会把主进程 bundle 放到
     * `node_modules/electron/dist/resources/app`，此时 `app.isPackaged` 也会被判成 true，
     * 于是走到 `resources/res` 这个不存在的目录 —— 表现为 i18n 全是 key、
     * `.service/request-forwarder.js` 找不到导致主进程反复重启。
     * 所以这里以「目录真的存在」为准，存在才用，不存在继续走开发态的向上探测。
     */
    const packaged = path.resolve(process.resourcesPath, "res");
    if (existsSync(path.resolve(packaged, "lang"))) {
        return packaged;
    }

    const starts = [
        app.getAppPath(),
        process.cwd(),
        __dirname,
        process.resourcesPath,
        // `electron.exe` 在 `node_modules/electron/dist`，向上找一定能回到项目根
        path.dirname(process.execPath),
    ].filter((item): item is string => Boolean(item));

    for (const start of starts) {
        const found = walkUpForRes(start);
        if (found) {
            return found;
        }
    }
    return path.resolve(app.getAppPath(), "res");
}

const resPath = getResRoot();

export default (resourceName: string) => {
    return path.resolve(resPath, resourceName);
};

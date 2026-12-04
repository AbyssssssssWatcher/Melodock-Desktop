import { app, ipcMain } from "electron";
import path from "path";
import fs from "fs/promises";
import i18n from "i18next";
import logger from "@shared/logger/main";
import { getResRoot } from "@/common/get-resource-path";

const ns = "translation";

/**
 * 资源根目录。
 *
 * 探测逻辑与 `.service/request-forwarder.js` 等主进程资源**共用**
 * `@/common/get-resource-path` 的 `getResRoot()`：开发态逐级向上找
 * `res/lang`，避免 webpack 改写 `__dirname` 后全部落到 `resources/res`。
 */
const resPath = getResRoot();
// 开发态排查「菜单突然变英文」只需要看这一行（会出现在 `npm start` 终端里）
console.log(`[i18n] resPath = ${resPath}`);

export const getResPath = (resourceName: string) => {
    return path.resolve(resPath, resourceName);
};

let allLangs: string[] = [];

async function readLangContent(
    langCode: string,
    enableRedirect = true,
): Promise<object | null> {
    const langPath = path.resolve(getResPath(`./lang/${langCode}.json`));
    try {
        const content = await fs.readFile(langPath, "utf8");
        const jsonObj = JSON.parse(content);
        if (jsonObj["$alias"] && enableRedirect) {
            return readLangContent(jsonObj["$alias"], false);
        }
        return jsonObj;
    } catch {
        return null;
    }
}

interface ISetupI18nOptions {
    getDefaultLang?: () => string | null;
    onLanguageChanged?: (lang: string) => void;
}

export async function setupI18n(options?: ISetupI18nOptions) {
    const { getDefaultLang, onLanguageChanged } = options || {};

    try {
        await i18n.init({
            resources: {},
        });

        allLangs = await listLangCodes();

        let defaultLang = getDefaultLang?.();
        if (defaultLang && !allLangs.includes(defaultLang)) {
            defaultLang = undefined;
        }

        if (!defaultLang) {
            const appLocale = app.getLocale();
            if (allLangs.includes(appLocale)) {
                defaultLang = appLocale;
            } else if (appLocale.includes("zh") && allLangs.includes("zh-CN")) {
                defaultLang = "zh-CN";
            } else if (allLangs.includes("en-US")) {
                defaultLang = "en-US";
            } else {
                defaultLang = allLangs[0];
            }
        }

        const langContent = await readLangContent(defaultLang);
        if (defaultLang && langContent) {
            i18n.addResourceBundle(defaultLang, ns, langContent);
            i18n.changeLanguage(defaultLang);
        }
    } catch (e) {
        logger.logError("I18N Setup Error", e as Error);
    } finally {
        /**
         * handler 必须在 `finally` 里注册。
         *
         * 之前它写在 `try` 内部：只要语言目录读失败，handler 就跟着消失，
         * 渲染层会直接弹 `No handler registered for 'shared/i18n/setup'`。
         * 即使词条全空，这个 handler 也必须能返回 `null`（渲染层会回退中文）。
         */
        registerIpcHandlers(onLanguageChanged);
    }
}

/**
 * 列出 `res/lang` 下的语言代码。
 *
 * 目录缺失/不可读时返回空数组 —— 调用方会退化成「没有词条」，
 * 但绝不能因此让 i18n 初始化整体失败。
 *
 * @returns 语言代码（如 `zh-CN`）
 */
async function listLangCodes(): Promise<string[]> {
    try {
        const dirContents = await fs.readdir(getResPath("./lang"), {
            withFileTypes: true,
        });
        return dirContents
            .filter((it) => it.isFile() && it.name.endsWith(".json"))
            .map((it) => it.name.slice(0, -5));
    } catch (e) {
        console.warn("[i18n] 语言目录不可读，按空词条启动", e);
        return [];
    }
}

/**
 * 注册 i18n 的 IPC handler（幂等）。
 *
 * @param onLanguageChanged 语言切换回调
 */
function registerIpcHandlers(onLanguageChanged?: (lang: string) => void): void {
    ipcMain.removeHandler("shared/i18n/setup");
    ipcMain.handle("shared/i18n/setup", async () => {
        /**
         * 没有语言资源也要给出一个确定的语言：渲染层拿 `undefined` 会在
         * `isCN()` 里直接 `undefined.includes(...)` 崩掉（实测 MusicBar 白屏）。
         *
         * ⚠️ 还要处理「i18next 默认语言是 `dev`」这种情况：`i18n.language`
         * 非空但读不到 `dev.json`，直接返回空词条会让界面全部显示 key
         * （实测：侧边栏变成 `side_bar.top_list`）。所以读不到就回退中文。
         */
        let currentLang = i18n.language || "zh-CN";
        let langContent = await readLangContent(currentLang);

        if (!langContent) {
            const fallback = allLangs.includes("zh-CN") ? "zh-CN" : allLangs[0];
            if (fallback) {
                currentLang = fallback;
                langContent = await readLangContent(fallback);
            }
        }

        return {
            lang: currentLang,
            content: langContent ?? {},
            allLangs,
        };
    });

    ipcMain.removeHandler("shared/i18n/changeLang");
    ipcMain.handle("shared/i18n/changeLang", async (_, lang: string) => {
        if (i18n.hasResourceBundle(lang, ns)) {
            await i18n.changeLanguage(lang);
            onLanguageChanged?.(lang);
            return {
                lang,
                content: i18n.getResourceBundle(lang, ns),
            };
        }

        const langContent = await readLangContent(lang);
        if (langContent) {
            i18n.addResourceBundle(lang, ns, langContent);
            await i18n.changeLanguage(lang);
            onLanguageChanged?.(lang);
            return {
                lang,
                content: langContent,
            };
        }

        return null;
    });
}

export const t = i18n.t.bind(i18n);

export default {
    setup: setupI18n,
    t: i18n.t,
};

import i18n from "i18next";
import Store from "@/common/store";
import { initReactI18next } from "react-i18next";
import { IMod } from "./type";
import zhCNResource from "../../../res/lang/zh-CN.json";

i18n.use(initReactI18next);

const ns = "translation";

const langListStore = new Store<string[]>([]);

const mod = window["@shared/i18n" as any] as unknown as IMod;

export async function setupI18n() {
    const { allLangs = [], content, lang } = (await mod.setupLang()) || {};
    // 主进程拿不到词条时会返回空对象，这里必须给 `lng` 一个确定值：
    // 否则 `i18n.language === undefined`，`isCN()` 会在首屏直接抛 TypeError。
    const safeLang = lang || "zh-CN";

    /**
     * 词条兜底：主进程的资源路径在 Electron Forge 下会被 webpack 改写
     * （`__dirname` 落到 `node_modules/electron/dist/resources`），读不到
     * `res/lang` 时界面会**把所有 key 原样显示**（`side_bar.top_list`）。
     *
     * 渲染层本身是 webpack 打包的，直接把 `zh-CN.json` 内联进 bundle 最稳：
     * 主进程读到就用主进程的（支持运行时切语言），读不到就用内置中文。
     */
    const fallbackContent = zhCNResource as Record<string, unknown>;
    const resolvedContent =
        content && Object.keys(content).length > 0 ? content : fallbackContent;

    langListStore.setValue(allLangs);
    await i18n.init({
        resources: {
            [safeLang]: {
                [ns]: resolvedContent,
            },
        },
        lng: safeLang,
        fallbackLng: safeLang,
    });
}

export async function changeLang(lang: string): Promise<boolean> {
    const langData = await mod.changeLang(lang);
    if (!langData) {
        return false;
    }
    if (i18n.hasResourceBundle(lang, ns)) {
        await i18n.changeLanguage(lang);
    } else {
        i18n.addResourceBundle(lang, ns, langData.content);
        await i18n.changeLanguage(lang);
    }
    return true;
}

export const useLangList = langListStore.useValue;

export const getLangList = langListStore.getValue;

/**
 * 当前语言是否是简体中文。
 *
 * ⚠️ 必须容错：i18n 初始化失败 / 尚未完成时 `i18n.language` 是 `undefined`，
 * 直接 `.includes()` 会让整个 `MusicBar` 在首屏崩掉（实测报
 * `Cannot read properties of undefined (reading 'includes')`）。
 *
 * @returns 是否简体中文
 */
export const isCN = () => String(i18n.language ?? "").includes("zh-CN");

export { i18n };


export default {
    setupI18n,
    changeLang,
    useLangList,
    getLangList,
    i18n,
};


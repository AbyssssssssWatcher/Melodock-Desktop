import Store from "@/common/store";
import AppConfig from "@shared/app-config/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import { useMemo } from "react";

interface IPluginDelegateLike {
    platform?: string;
    hash?: string;
}

interface IMod {
    onPluginUpdated: (callback: (plugins: IPlugin.IPluginDelegate[]) => void) => void,

    callPluginMethod<
        T extends keyof IPlugin.IPluginInstanceMethods,
    >(
        pluginDelegate: IPluginDelegateLike,
        method: T,
        ...args: Parameters<IPlugin.IPluginInstanceMethods[T]>
    ): ReturnType<IPlugin.IPluginInstanceMethods[T]>,

    reloadPlugins: () => Promise<void>;
    uninstallPlugin: (hash: string) => Promise<void>;
    updateAllPlugins: () => Promise<void>;
    installPluginFromRemote: (url: string) => Promise<void>,
    installPluginFromLocal: (rawCode: string) => Promise<void>,
}

const mod = window["@shared/plugin-manager" as any] as unknown as IMod;


const delegatePluginsStore = new Store<IPlugin.IPluginDelegate[]>([]);

mod.onPluginUpdated((plugins) => {
    delegatePluginsStore.setValue(plugins);
});

/**
 * 内置搜索源的「伪 delegate」。
 *
 * 落雪音源脚本只提供 musicUrl，没有 search；搜索走主进程的 platform-adapter。
 * 但搜索页的 tab 是按「插件 delegate 列表」渲染的，所以这里造两个只用于展示的占位 delegate，
 * 让「网易云 / QQ音乐」出现在 tab 里。
 *
 * ⚠️ 它们的 hash 以 `@builtin/` 开头，**绝不能**传给 `callPluginMethod`
 * （主进程没有对应插件实例，会报「插件不存在」）。调用方必须先按前缀分流。
 */
const BUILTIN_SEARCH_DELEGATES = [
    {
        platform: "wy",
        hash: "@builtin/wy",
        path: "",
        name: "网易云",
        supportedMethod: ["search"],
        supportedSearchType: ["music"],
        defaultSearchType: "music",
    },
    {
        platform: "tx",
        hash: "@builtin/tx",
        path: "",
        name: "QQ音乐",
        supportedMethod: ["search"],
        supportedSearchType: ["music"],
        defaultSearchType: "music",
    },
] as unknown as IPlugin.IPluginDelegate[];

/** hash 是否属于内置源（调用方用它决定走 platform-adapter 还是 callPluginMethod） */
export function isBuiltinSourceHash(hash?: string): boolean {
    return typeof hash === "string" && hash.startsWith("@builtin/");
}

function getSupportedPlugin(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
) {
    return delegatePluginsStore
        .getValue()
        .filter((_) => _.supportedMethod.includes(featureMethod));
}

function getSortedSupportedPlugin(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
) {
    const meta = AppConfig.getConfig("private.pluginMeta") ?? {};
    const pluginList = delegatePluginsStore
        .getValue()
        .filter((_) => _.supportedMethod.includes(featureMethod))
        .sort((a, b) => {
            return (meta[a.platform]?.order ?? Infinity) -
            (meta[b?.platform]?.order ?? Infinity) <
            0
                ? -1
                : 1;
        });
    // 搜索页要把内置平台（网易云 / QQ）排在插件前面：用户装的是音源脚本，
    // 插件列表通常是空的，不拼进来搜索页就是「无插件」空态。
    if (featureMethod === "search") {
        return [...BUILTIN_SEARCH_DELEGATES, ...pluginList];
    }
    return pluginList;
}

function getSearchablePlugins(
    supportedSearchType?: IMedia.SupportMediaType,
) {
    return getSupportedPlugin("search").filter((_) =>
        supportedSearchType && _.supportedSearchType
            ? _.supportedSearchType.includes(supportedSearchType)
            : true,
    );
}


function getSortedSearchablePlugins(
    supportedSearchType?: IMedia.SupportMediaType,
) {
    return getSortedSupportedPlugin("search").filter((_) =>
        supportedSearchType && _.supportedSearchType
            ? _.supportedSearchType.includes(supportedSearchType)
            : true,
    );
}

function getPluginByHash(hash: string) {
    return delegatePluginsStore.getValue().find((item) => item.hash === hash);
}

function getPluginByPlatform(platform: string) {
    return delegatePluginsStore.getValue().find((item) => item.platform === platform);
}

function isSupportFeatureMethod(platform: string, featureMethod: keyof IPlugin.IPluginInstanceMethods) {
    if (!platform) {
        return false;
    }
    return delegatePluginsStore.getValue().find((item) => item.platform === platform)?.supportedMethod?.includes?.(featureMethod) ?? false;
}


function getPluginPrimaryKey(pluginItem: IPluginDelegateLike) {
    return (
        delegatePluginsStore
            .getValue()
            .find((it) => it.platform === pluginItem.platform)?.primaryKey ?? []
    );
}


async function setup() {
    await mod.reloadPlugins();
}

const PluginManager = {
    setup,
    getSortedSupportedPlugin,
    getSupportedPlugin,
    getSearchablePlugins,
    getSortedSearchablePlugins,
    getPluginByHash,
    getPluginByPlatform,
    isSupportFeatureMethod,
    getPluginPrimaryKey,
    callPluginDelegateMethod: mod.callPluginMethod,
    updateAllPlugins: mod.updateAllPlugins,
    uninstallPlugin: mod.uninstallPlugin,
    installPluginFromRemote: mod.installPluginFromRemote,
    installPluginFromLocal: mod.installPluginFromLocal,
};

export default PluginManager;

export function useSupportedPlugin(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
) {
    return delegatePluginsStore
        .useValue()
        .filter((_) => _.supportedMethod.includes(featureMethod));
}

export function useSortedSupportedPlugin(
    featureMethod: keyof IPlugin.IPluginInstanceMethods,
) {
    const meta = AppConfig.getConfig("private.pluginMeta") ?? {};
    const pluginList = delegatePluginsStore
        .useValue()
        .filter((_) => _.supportedMethod.includes(featureMethod))
        .sort((a, b) => {
            return (meta[a.platform]?.order ?? Infinity) -
            (meta[b?.platform]?.order ?? Infinity) <
            0
                ? -1
                : 1;
        });
    // 搜索页必须把内置平台（网易云 / QQ）拼进来：
    // 用户装的是落雪音源脚本（不提供 search），MF 插件列表通常是空的，
    // 不拼就会一直是「你还没有安装支持搜索功能的插件」空态。
    if (featureMethod === "search") {
        return [...BUILTIN_SEARCH_DELEGATES, ...pluginList];
    }
    return pluginList;
}

export function useSortedPlugins() {
    const plugins = delegatePluginsStore.useValue();
    const meta = useAppConfig("private.pluginMeta") ?? {};

    return useMemo(() => {
        return [...plugins].sort((a, b) => {
            return (meta[a.platform]?.order ?? Infinity) -
            (meta[b?.platform]?.order ?? Infinity) <
            0
                ? -1
                : 1;
        });
    }, [plugins, meta]);
}

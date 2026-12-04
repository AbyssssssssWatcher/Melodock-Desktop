/**
 * @file platform-adapter/builtin.ts
 * @description
 * 内置平台（网易云 / QQ 音乐）在**搜索 UI** 里的「伪插件代理」定义。
 *
 * ## 为什么需要这个东西
 * 用户装的是**落雪音源脚本**（只有 `musicUrl` / `lyric` / `pic`），
 * 它们不提供 `search`；而 MeloDock 的搜索页是按「插件 tab」渲染的
 * （`useSortedSupportedPlugin("search")` + `getSortedSearchablePlugins(type)`）。
 * 如果不在插件列表里塞两个伪代理，搜索页会直接显示 `NoPlugin`（用户看到的就是「搜什么都没结果」）。
 *
 * 所以这里造两个**只有 UI 字段**的代理，用 hash 前缀 `@builtin/` 与真实插件区分：
 * - 真实插件的 hash 是文件的 md5 十六进制串，**不可能**以 `@` 开头 → 不会冲突；
 * - `useSearch` 按 hash 前缀分流：内置 hash 走 `platform-adapter` 的 IPC，真实 hash 走插件系统。
 *
 * ## 本文件零依赖（不 import 任何模块）
 * 它同时被 `plugin-manager/renderer`（渲染进程）与 `platform-adapter/renderer` 引用，
 * 一旦 import 了 `platform-adapter/main`（axios / node 内置模块），渲染进程 bundle 会直接炸。
 *
 * ## `platform` 字段的两层含义（别混）
 * | 字段 | 值 | 用途 |
 * | --- | --- | --- |
 * | `IPluginDelegate.platform` | `"网易云"` | **tab 上的显示名**，仅 UI |
 * | `IMusicItem.platform` | `"wy"` | **歌曲的平台 key**，取址编排 / 熔断 / 缓存全按它走 |
 *
 * 歌曲对象的 `platform` 必须写平台 key（`wy` / `tx`），否则 `MediaSourceService` 找不到对应音源。
 */

/** 内置平台 key（与 `platform-adapter/main/types.SheetPlatform` 一致） */
export type BuiltinSearchPlatform = "wy" | "tx";

/** hash 前缀（真实插件 hash 是 md5，不会以 `@` 开头） */
export const BUILTIN_SEARCH_HASH_PREFIX = "@builtin/";

/** 内置平台定义（顺序 = tab 顺序：网易云在前） */
export const BUILTIN_SEARCH_PLATFORMS = [
    { platform: "wy", displayName: "网易云", hash: `${BUILTIN_SEARCH_HASH_PREFIX}wy` },
    { platform: "tx", displayName: "QQ音乐", hash: `${BUILTIN_SEARCH_HASH_PREFIX}tx` },
] as const;

/**
 * 判断 hash 是否是内置平台。
 *
 * @param hash 插件 hash（可能为空）
 * @returns 是否内置
 */
export function isBuiltinSearchHash(hash?: string | null): boolean {
    return typeof hash === "string" && hash.startsWith(BUILTIN_SEARCH_HASH_PREFIX);
}

/**
 * 把内置 hash 还原成平台 key。
 *
 * @param hash 插件 hash
 * @returns `wy` / `tx`；不是内置 hash 或未知平台返回 null
 */
export function resolveBuiltinSearchPlatform(hash?: string | null): BuiltinSearchPlatform | null {
    if (!isBuiltinSearchHash(hash)) {
        return null;
    }
    const matched = BUILTIN_SEARCH_PLATFORMS.find((item) => item.hash === hash);
    return matched ? matched.platform : null;
}

/**
 * 取内置平台的显示名。
 *
 * @param platform 平台 key
 * @returns 显示名；未知平台原样返回
 */
export function getBuiltinPlatformDisplayName(platform: string): string {
    const matched = BUILTIN_SEARCH_PLATFORMS.find((item) => item.platform === platform);
    return matched ? matched.displayName : platform;
}

/**
 * 造「伪插件代理」。
 *
 * 只填 UI 真正会读的字段（`platform` 显示名 / `hash` / `supportedMethod` / `path`）；
 * 其余字段（`version` / `srcUrl` / `primaryKey` …）对内置源没有意义，
 * 但 `IPluginDelegate` 是 `Required<IPluginInstance>` 派生出来的全必填类型，
 * 所以这里必须显式断言 —— **不要**为了消除断言去伪造一堆假字段（那会让 UI 显示出假版本号）。
 *
 * `supportedSearchType: ["music"]` 是**安全阀**：`getSearchablePlugins()` 也被
 * 「搜索歌词」弹窗用来过滤 `supportedSearchType.includes("lyric")`，
 * 内置源一旦混进去就会多出两个点不动的 tab。
 *
 * @returns 伪代理数组（每次调用返回新对象，避免调用方改动污染）
 */
export function getBuiltinSearchDelegates(): IPlugin.IPluginDelegate[] {
    return BUILTIN_SEARCH_PLATFORMS.map(
        (item) =>
            ({
                platform: item.displayName,
                hash: item.hash,
                supportedMethod: ["search"],
                supportedSearchType: ["music"],
                path: "",
            }) as unknown as IPlugin.IPluginDelegate,
    );
}

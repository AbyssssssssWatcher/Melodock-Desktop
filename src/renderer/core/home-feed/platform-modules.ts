/**
 * @file renderer/core/home-feed/platform-modules.ts
 * @description
 * 首页「平台选择器 + 内容分区」的**纯逻辑层**（无 React / 无 IPC / 无 Dexie，可在 node 单测里直接 import）。
 *
 * ## 背景（阶段 1：骨架）
 *
 * 首页在原「回响」卡片的位置改成一个**平台选择器容器**：
 * - 选择器里可选 **MD（本地）** + 5 个在线平台（wy / tx / kg / qishui / bodian）；
 * - 选中不同项时，卡片下方的「内容分区」会换成对应的一套模块。
 *
 * 本文件只回答三个问题，UI 拿到答案后再决定怎么画：
 * 1. **该显示哪几个图标**（未登录任何平台时一个图标都不显示，见 {@link selectorIconPlatforms}）；
 * 2. **当前选中项**在登录态变化后是否还合法（见 {@link resolveHomeSelectedPlatform}）；
 * 3. 某个平台**内容区该铺哪几个模块、顺序如何**（见 {@link modulesForPlatform}）。
 *
 * ## 模块隐藏矩阵（在线平台）
 *
 * | 平台 | 电台 | 推荐 | 收藏歌单 | 收藏专辑 |
 * | --- | --- | --- | --- | --- |
 * | wy 网易云 | ✅ | ✅ | ✅ | ✅ |
 * | tx QQ音乐 | ✅ | ✅ | ✅ | ✅ |
 * | kg 酷狗 | ✅ | ✅ | ✅ | ✅ |
 * | qishui 汽水 | ✅ | ❌（场景已并入刷歌菜单） | ✅ | ❌（无专辑端点） |
 * | bodian 波点 | ✅ | ✅ | ✅ | ✅ |
 *
 * 汽水的「推荐」分类已取消（2026-12-01）：它的 `feed_modes` 场景目录不再在首页铺一栏，
 * 而是作为「为你推荐」卡片的落地内容 —— 卡片直接进刷歌模式，3 个平台模式 + 全量场景
 * 都在刷歌页的「模式 / 场景」菜单里（`core/shuffle-fm/platform-modes.ts`）。
 * 汽水没有专辑端点（车机 SDK 无专辑接口），因此也不显示「收藏专辑」。
 * 其余平台按真实能力显示，不拿别家数据顶替。
 *
 * MD（本地）模式固定三栏，从上到下：**我的收藏 / 我的订阅 / 专辑**。
 *
 * ⚠️ 这里是**能力矩阵**（平台有没有这个模块），与「本次数据是否为空」是两件事：
 * 能力有、但这次没取到数据时，由 UI 另外按 `status === "hidden"` 隐藏，不在本文件判定。
 */

/** 5 个可登录的在线平台（顺序固定：wy → tx → kg → qishui → bodian，与账号聚合器一致） */
export const HOME_ONLINE_PLATFORMS = ["wy", "tx", "kg", "qishui", "bodian"] as const;

/** 在线平台 key */
export type HomeOnlinePlatform = (typeof HOME_ONLINE_PLATFORMS)[number];

/** 本地/内置 MeloDock 选择项的 key（不是真实平台，仅表示「MD 本地数据」） */
export const HOME_MD_PLATFORM = "md" as const;

/** 平台选择器里可能出现的全部选项 */
export type HomeSelectedPlatform = typeof HOME_MD_PLATFORM | HomeOnlinePlatform;

/**
 * 内容模块 key。
 *
 * - MD 模式：`mdFavorites` / `mdSubscriptions` / `mdAlbums`
 * - 在线模式：`radio` / `recommended` / `playlists` / `albumCollections`
 *
 * 两组 key 刻意分开：MD 的「专辑」是本地曲库分组，在线平台的「收藏专辑」是账号专辑，
 * 数据源与行为都不同，混用同一个 key 会让 UI 分支变得含糊。
 */
export type HomeModuleKey =
    | "mdFavorites"
    | "mdSubscriptions"
    | "mdAlbums"
    | "radio"
    | "recommended"
    | "playlists"
    | "albumCollections";

/** 每个模块的展示标题（内容分区标题行用它） */
export const HOME_MODULE_TITLE: Record<HomeModuleKey, string> = {
    mdFavorites: "我的收藏",
    mdSubscriptions: "我的订阅",
    mdAlbums: "专辑",
    radio: "电台",
    recommended: "推荐",
    playlists: "收藏歌单",
    albumCollections: "收藏专辑",
};

/** MD 本地模式固定三栏（从上到下） */
export const HOME_MD_MODULES: readonly HomeModuleKey[] = [
    "mdFavorites",
    "mdSubscriptions",
    "mdAlbums",
];

/**
 * 在线平台 → 支持的模块（顺序即渲染顺序）。
 *
 * 顺序固定为「电台 → 推荐 → 收藏歌单 → 收藏专辑」，与产品需求一致。
 */
const ONLINE_MODULE_CAPABILITY: Record<HomeOnlinePlatform, readonly HomeModuleKey[]> = {
    wy: ["radio", "recommended", "playlists", "albumCollections"],
    tx: ["radio", "recommended", "playlists", "albumCollections"],
    kg: ["radio", "recommended", "playlists", "albumCollections"],
    // 汽水：电台（「为你推荐」卡直进刷歌）+ 收藏歌单（我喜欢 / 我的歌单）。
    // **没有推荐**：`feed_modes` 的场景已并入刷歌页的模式 / 场景菜单（2026-12-01）；
    // **没有收藏专辑**（车机 SDK 无专辑端点，上游 capabilities.albums:false）。
    qishui: ["radio", "playlists"],
    // 波点：推荐（recommendations + home_module）+ 收藏歌单 + 电台（personal_fm）+ 收藏专辑
    // （user_albums 需要登录，其余只读）。
    bodian: ["radio", "recommended", "playlists", "albumCollections"],
};

/**
 * 在线模块 → 账号卡片控制器里的状态字段。
 *
 * 这个映射把「业务模块」翻译成 `useAccountCards()` 的 `state` 键，
 * UI 层据此取数据；放在纯逻辑层便于单测锁死（改错一个映射就等于整栏消失）。
 */
export const ONLINE_MODULE_STATE_KEY = {
    radio: "personalFm",
    recommended: "guessYouLike",
    playlists: "userPlaylists",
    albumCollections: "userAlbums",
} as const;

/** 在线模块 key（供类型收窄） */
export type HomeOnlineModuleKey = keyof typeof ONLINE_MODULE_STATE_KEY;

/**
 * 判断是否在线平台 key。
 *
 * @param value 任意值
 * @returns 是否为 5 个在线平台之一
 */
export function isHomeOnlinePlatform(value: unknown): value is HomeOnlinePlatform {
    return (
        typeof value === "string" &&
        (HOME_ONLINE_PLATFORMS as readonly string[]).includes(value)
    );
}

/**
 * 判断是否为合法的选择器选项（MD 或在线平台）。
 *
 * @param value 任意值
 * @returns 是否为合法选项
 */
export function isHomeSelectedPlatform(value: unknown): value is HomeSelectedPlatform {
    return value === HOME_MD_PLATFORM || isHomeOnlinePlatform(value);
}

/**
 * 归一一个「选择器选项」：任何非法值都退化为 MD。
 *
 * localStorage 里可能是旧版本写下的脏值（`"all"` / `"qq"` / `""`），
 * 直接信任它会让内容区找不到对应模块而整块空白，所以统一退化成 MD（本地永远有内容可用）。
 *
 * @param value 原始值
 * @returns 合法的选择器选项
 */
export function normalizeHomeSelectedPlatform(value: unknown): HomeSelectedPlatform {
    if (typeof value !== "string") {
        return HOME_MD_PLATFORM;
    }
    const key = value.trim().toLowerCase();
    return isHomeSelectedPlatform(key) ? key : HOME_MD_PLATFORM;
}

/**
 * 把「上次的选择」落到当前真的可用的选项上。
 *
 * 登录态会变：用户上次选中了 QQ，后来退出登录，这时再保留 `tx` 会让选择器
 * 指向一个没有图标的平台。规则：**选中的在线平台仍在已登录列表里就保留，否则回落到 MD**。
 *
 * @param preferred 上次选择
 * @param loggedIn 当前已登录的在线平台
 * @returns 可用的选择器选项
 */
export function resolveHomeSelectedPlatform(
    preferred: HomeSelectedPlatform,
    loggedIn: readonly HomeOnlinePlatform[],
): HomeSelectedPlatform {
    if (preferred === HOME_MD_PLATFORM) {
        return HOME_MD_PLATFORM;
    }
    return loggedIn.includes(preferred) ? preferred : HOME_MD_PLATFORM;
}

/**
 * 选择器里要渲染的图标平台（顺序：MD 在前，其后是已登录平台）。
 *
 * - **未登录任何平台 → 空数组**（需求：此时一个图标都不显示，只显示「登录在线平台」按钮）；
 * - 登录后 → `["md", ...已登录平台]`（MD 始终可选，代表本地内容）。
 *
 * @param loggedIn 已登录的在线平台
 * @returns 要渲染的图标平台列表
 */
export function selectorIconPlatforms(
    loggedIn: readonly HomeOnlinePlatform[],
): HomeSelectedPlatform[] {
    const seen = new Set<string>();
    const result: HomeSelectedPlatform[] = [HOME_MD_PLATFORM];
    for (const platform of loggedIn) {
        if (!isHomeOnlinePlatform(platform) || seen.has(platform)) {
            continue;
        }
        seen.add(platform);
        result.push(platform);
    }
    // 未登录任何平台时不显示任何图标（连 MD 也不显示）
    return result.length <= 1 ? [] : result;
}

/**
 * 是否应该显示「登录在线平台」按钮。
 *
 * @param loggedIn 已登录的在线平台
 * @returns 一家都没登录时为 true
 */
export function shouldShowPlatformLogin(loggedIn: readonly HomeOnlinePlatform[]): boolean {
    return loggedIn.length === 0;
}

/**
 * 某个选择项内容区要渲染的模块（顺序即从上到下的渲染顺序）。
 *
 * @param platform 选择项（MD 或在线平台）
 * @returns 模块 key 列表；未知平台返回空数组
 */
export function modulesForPlatform(platform: HomeSelectedPlatform): HomeModuleKey[] {
    if (platform === HOME_MD_PLATFORM) {
        return [...HOME_MD_MODULES];
    }
    if (!isHomeOnlinePlatform(platform)) {
        return [];
    }
    return [...ONLINE_MODULE_CAPABILITY[platform]];
}

/**
 * @file pages/main-page/views/search-view/store/search-platform.ts
 * @description
 * 搜索来源平台（**单选**）。
 *
 * ## 语义
 *
 * 这里选的是「**在哪个平台搜**」，不是「用哪个账号的数据」——所以集合是
 * 四家平台直连源（`tx` / `wy` / `kw` / `kg`），**不按登录态画灰**、也**不读账号**：
 * 平台搜索接口在未登录时同样可用，酷我（`kw`）甚至没有账号入口。
 *
 * ## 为什么是单选（2026-11-19 用户要求）
 *
 * 旧实现是「多选集合，四家全选 = 全部」，UI 上要额外挂一个「全选平台」按钮和
 * 0 选中的提示。用户要求与首页平台筛选器保持一致：**每次只显示当前那一家**。
 * 于是：
 * - 没有「全部」这一项（首页 `components/PlatformFilter` 同样没有）；
 * - `toggleSearchPlatformSelection` / `selectAllPlatforms` / `clearPlatformSelection`
 *   一并删除，UI 只保留 {@link selectSearchPlatform}；
 * - 默认值 = **第一个已登录平台**（见 {@link pickDefaultSearchPlatform}），
 *   登录态由调用方（`search-view/index.tsx`）问主进程后传进来，本模块保持纯函数。
 *
 * ## 为什么值仍是数组
 *
 * `useSearch` 的过滤与单测都按「集合」使用（`normalizeSearchPlatformSelection` +
 * `isPlatformSelected`）。保持 `SheetPlatform[]`（只会是 0 或 1 项）可以让过滤逻辑
 * 完全不动，也方便**旧的多选值**（热更新前后残留在 store / 未来若做持久化的存档）
 * 被 {@link normalizeSearchPlatformSelection} 静默收敛成一家。
 */

import Store from "@/common/store";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";

export interface ISearchPlatformOption {
    /** 平台 key（`SheetPlatform` 的合法值） */
    platform: SheetPlatform;
    /** 展示名 */
    label: string;
}

/**
 * 可选的搜索平台，**顺序即 UI 顺序**（也是「默认选中哪个」的优先级）。
 *
 * 故意写死、不从 `listAdapters()` 动态取：
 * 1. 适配器列表是「主进程当前能干什么」的能力清单，会随交付进度增减
 *    （某家适配器临时下线，整行就从选择器里消失了），而用户选的是
 *    「我想在哪搜」，需要一个稳定的全集；
 * 2. 这个顺序是产品明确指定的。
 *
 * ⚠️ **汽水（qishui）不在可选集合里**：汽水音乐没有免签名的搜索接口
 * （`qishui.ts` 的 `search()` 恒返回 `null`，实测 luna 的 `/luna/search/*`
 * 只是通配占位路由），留在选择器里就是个点了没反应的死选项。
 * 它的 key 仍保留在 `SheetPlatform` 类型里 —— 汽水还能解析歌单链接，只是不能搜。
 */
export const SEARCH_PLATFORM_OPTIONS: readonly ISearchPlatformOption[] = [
    { platform: "tx", label: "QQ音乐" },
    { platform: "wy", label: "网易云" },
    { platform: "kw", label: "酷我" },
    { platform: "kg", label: "酷狗" },
];

/** 全部可选平台 key（顺序同 `SEARCH_PLATFORM_OPTIONS`） */
export const ALL_SEARCH_PLATFORMS: readonly SheetPlatform[] =
    SEARCH_PLATFORM_OPTIONS.map((option) => option.platform);

/**
 * 兜底平台：**一家都没登录**（或登录态还没问回来）时选中清单里的第一项。
 *
 * 搜索本身不依赖登录，所以这里不需要「未登录就不搜」的分支。
 */
export const DEFAULT_SEARCH_PLATFORM: SheetPlatform = ALL_SEARCH_PLATFORMS[0];

/**
 * 选中的平台集合。
 *
 * **单选语义**：长度只会是 `0`（还没落值）或 `1`。
 * 空数组的语义是「还没确定 / 一个都没选」——此时不该发任何**内置平台**搜索请求，
 * 但也不该被当成「默认全选」（这是最容易被 `||` 误写成默认值的地方）。
 */
export type SearchPlatformSelection = SheetPlatform[];

/**
 * 规范化选中集合：只保留清单里**第一个**命中的平台。
 *
 * 旧版本是多选，localStorage / 内存里可能残留 `["tx","wy","kg"]` 这种值 ——
 * 直接 `slice(0, 1)` 会保留「谁先勾的」，而按清单顺序取第一个才符合
 * 「UI 顺序 = 优先级」的口径，也和默认值规则一致。
 *
 * @param selection 任意来源的选中集合
 * @returns 0 或 1 项且合法的平台 key 数组
 */
export function normalizeSearchPlatformSelection(
    selection?: readonly string[] | null,
): SearchPlatformSelection {
    if (!selection?.length) {
        return [];
    }
    const picked = new Set<string>(selection);
    const first = SEARCH_PLATFORM_OPTIONS.find((option) => picked.has(option.platform));
    return first ? [first.platform] : [];
}

/**
 * 判断某个平台是否被选中。
 *
 * 调用点（UI、搜索过滤）都用它，而不是自己在数组里 `includes` ——
 * 这样将来加「特定平台强制关闭」的规则时只改这里。
 *
 * @param selection 当前选中集合
 * @param platform 平台 key
 * @returns 是否选中
 */
export function isPlatformSelected(
    selection: readonly string[] | undefined | null,
    platform: string,
): boolean {
    return (selection ?? []).includes(platform);
}

/**
 * 默认选中哪个平台（纯函数）。
 *
 * 规则：`loggedIn` 里**按清单顺序**第一个命中的平台；一个都没登录时回落到
 * {@link DEFAULT_SEARCH_PLATFORM}。非法 key（`qishui` / 本地音源等）被忽略。
 *
 * @param loggedIn 已登录平台 key（顺序不做要求）
 * @returns 默认选中的平台
 */
export function pickDefaultSearchPlatform(
    loggedIn?: readonly string[] | null,
): SheetPlatform {
    return normalizeSearchPlatformSelection(loggedIn)[0] ?? DEFAULT_SEARCH_PLATFORM;
}

/**
 * 把「点某个平台」收敛成新的选中集合。
 *
 * 非法 key 返回空数组（不污染 store），合法 key 返回只含它自己的数组。
 *
 * @param platform 被点的平台
 * @returns 新的选中集合
 */
export function selectSearchPlatformSelection(
    platform: SheetPlatform,
): SearchPlatformSelection {
    return normalizeSearchPlatformSelection([platform]);
}

/** 搜索平台 store：值 = 选中的平台集合（0 / 1 项） */
const searchPlatformStore = new Store<SearchPlatformSelection>([]);

export default searchPlatformStore;

/**
 * 选中某个平台（带 store 副作用版，UI 直接调这个）。
 *
 * 重复点同一个平台是**空操作**：不触发 `setValue`，也就不会引发一次多余的搜索。
 *
 * @param platform 被点的平台
 */
export function selectSearchPlatform(platform: SheetPlatform) {
    const next = selectSearchPlatformSelection(platform);
    if (!next.length) {
        return;
    }
    const current = searchPlatformStore.getValue();
    if (current.length === 1 && current[0] === next[0]) {
        return;
    }
    searchPlatformStore.setValue(next);
}
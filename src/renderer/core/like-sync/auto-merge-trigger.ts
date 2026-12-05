/**
 * @file renderer/core/like-sync/auto-merge-trigger.ts
 * @description
 * 「进入『我喜欢』页自动拉取」的**薄触发层**：把页面条件（是不是「我喜欢」页、
 * 列表是否已加载完成）与 {@link maybeAutoMergeLiked} 的通用节流/保护组合在一起，
 * 形成一个**可单测**的入口。
 *
 * ## 为什么单独抽一层
 *
 * - `MusicSheetlikeView` 是 React 组件，直接在 effect 里 `void maybeAutoMergeLiked(...)`，
 *   「非我喜欢页不触发 / 页面没加载完不触发」这些判定就只存在于 JSX 闭包里，单测很难覆盖；
 * - 抽成纯函数后，可以用假时钟 + 注入的 `merge` 直接断言：
 *   ① 非「我喜欢」页不触发；② 页面未就绪不触发；③ 进入页触发一次；
 *   ④ 1 分钟内重复进页只触发一次。
 *
 * ## 与「手动同步」的关系
 *
 * 本模块最终调用 {@link maybeAutoMergeLiked}，而它内部走的是与手动「同步」
 * **同一个** `runLikedMerge`（共享 `inFlightMerge` 去重），因此自动与手动互斥、
 * 不会并发重复拉；「只加不删 / 去重 / 置顶」也全部复用 `runLikedMerge` 的语义。
 */

import {
    maybeAutoMergeLiked,
    type IAutoLikedMergeHooks,
    type ILikedMergeRunResult,
} from "./merge-liked";

/**
 * 「进入我喜欢页自动拉取」的入参。
 *
 * 除页面条件外，其余字段与 {@link IAutoLikedMergeHooks} 完全一致（`now` / `cooldownMs` /
 * `resolveTargets` / `readLocalSongs` / `merge`），便于单测注入假时钟与假合并。
 */
export type IAutoMergeTriggerOptions = IAutoLikedMergeHooks & {
    /** 当前歌单是否是「我喜欢」（`musicSheet.id === defaultSheet.id`） */
    isFavoriteSheet: boolean;
    /** 页面列表是否已加载完成（避免用空列表去规划导致重复提交） */
    pageReady: boolean;
};

/**
 * 进入「我喜欢」页时的自动拉取总闸。
 *
 * - **不是「我喜欢」页** → 直接返回 `null`（**一个请求都不发**）；
 * - **页面还没加载完成** → 返回 `null`（防止用空列表当本地基线）；
 * - 否则交给 {@link maybeAutoMergeLiked}：1 分钟节流、仅已登录且勾选平台、
 *   失败/限流静默、与手动「同步」共享 in-flight 去重，全部在其内部保证。
 *
 * @param options 页面条件 + 可选的依赖注入（测试用）
 * @returns 合并结果；被页面条件拦下 / 被节流 / 无目标 / 失败时返回 `null`
 */
export function maybeTriggerAutoMergeOnFavoriteEnter(
    options: IAutoMergeTriggerOptions,
): Promise<ILikedMergeRunResult | null> {
    if (!options.isFavoriteSheet || !options.pageReady) {
        return Promise.resolve(null);
    }
    // `options` 含多余字段（isFavoriteSheet/pageReady），但结构上兼容 IAutoLikedMergeHooks，
    // 直接透传即可（这里传入的是变量而非字面量，不触发 TS 的多余属性检查）。
    return maybeAutoMergeLiked(options);
}

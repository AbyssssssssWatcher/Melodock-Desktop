/**
 * @file renderer/core/recommend/runtime.ts
 * @description
 * 依赖注册表：把「生产装配」与「纯逻辑」解耦的**唯一**中间层。
 *
 * ## 为什么不用模块级单例直接 import Dexie
 *
 * `profile.ts` / `dislike.ts` / `candidates.ts` 都要读库或读网络，
 * 但单测和探针必须在 Node 里跑（本项目**没有** `fake-indexeddb`，
 * T43/T08 都踩过这个坑）。如果这些模块直接 `import music-sheet-db`，
 * 单测一引入就会在 Node 里 new Dexie。
 *
 * 于是：
 * - `singleton.ts`（唯一 import Dexie / PlatformAdapter 的文件）在**被入口 import 时**
 *   调用 `setRecommendDeps()` 注册生产依赖；
 * - 其余模块通过 `getRecommendDeps()` 取，测试/探针用 `setRecommendDeps()` 换成假的。
 *
 * ## 未注册时怎么办
 *
 * 直接抛一个**可操作**的错误，而不是返回空画像（静默返回空 = 用户看到刷歌页没歌，
 * 日志里什么都没有，这种 bug 最难查）。
 */

import type { IRecommendDeps } from "./ports";

/** 当前生效的依赖（`null` = 还没装配） */
let currentDeps: IRecommendDeps | null = null;

/**
 * 注册生产依赖（`singleton.ts` 在模块初始化时调用；测试/探针也用它换成假的）。
 *
 * @param deps 依赖
 */
export function setRecommendDeps(deps: IRecommendDeps): void {
    currentDeps = deps;
}

/**
 * 取当前依赖。
 *
 * @returns 依赖
 * @throws 未装配时抛错（提示应当 import `recommend/index`）
 */
export function getRecommendDeps(): IRecommendDeps {
    if (!currentDeps) {
        throw new Error(
            "[recommend] 依赖未装配：请先 import \"@/renderer/core/recommend\"（它会注册生产依赖），" +
                "或在测试里调用 setRecommendDeps()。",
        );
    }
    return currentDeps;
}

/**
 * 是否已装配（探针用它决定要不要自己注册）。
 *
 * @returns 已装配返回 `true`
 */
export function hasRecommendDeps(): boolean {
    return currentDeps !== null;
}

/**
 * 清空装配（**仅单测用**）。
 */
export function resetRecommendDeps(): void {
    currentDeps = null;
}

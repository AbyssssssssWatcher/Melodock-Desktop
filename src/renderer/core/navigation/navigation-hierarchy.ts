/**
 * @file renderer/core/navigation/navigation-hierarchy.ts
 * @description
 * 层级导航的**运行时容器**：层级栈 store、滚动位置记忆、一级页状态记忆，
 * 以及供返回按钮调用的 `navigateBack`。
 *
 * 纯规则全部在 `./page-levels`（可在 Node 里直测）；这里只做三件事：
 * 1. 把当前路由推进成层级栈（`reduceNavigationHierarchy` 的唯一落点）；
 * 2. 记住每个页面最后一次滚动位置（**不放进 Store**，滚动时写 Store 会引发
 *    顶栏 / 导航按钮每帧重渲染）；
 * 3. 一级页内部的 tab / 筛选等状态记忆（`usePageStateMemory`）。
 *
 * @module
 */

import { useCallback, useRef, useState } from "react";
import Store from "@/common/store";
import {
    normalizeRoutePath,
    performBackNavigation,
    reduceNavigationHierarchy,
    type IBackTarget,
    type INavigationHierarchy,
} from "./page-levels";

/** 当前层级栈（响应式；返回按钮的可点状态据此计算） */
export const navigationHierarchyStore = new Store<INavigationHierarchy>({
    root: null,
    stack: [],
});

/* ------------------------------------------------------------------ 滚动记忆 */

/**
 * 路由键 → 最后一次 scrollTop。
 *
 * 用模块级 `Map` 而不是 Store：滚动是高频事件，写响应式 Store 会让订阅者每帧重渲染。
 * 只需要「返回时取一次」，因此普通 Map 足够。
 */
const scrollMemory = new Map<string, number>();

/** 记录某页的滚动位置（NaN / 负数按 0 处理） */
export function recordPageScroll(routePath: string, scrollTop: number): void {
    if (!routePath) {
        return;
    }
    const value = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
    scrollMemory.set(routePath, value);
}

/** 读取某页记录的滚动位置（没有记录 = 0） */
export function readPageScroll(routePath: string): number {
    return scrollMemory.get(routePath) ?? 0;
}

/** 清空滚动记忆（单测用） */
export function resetPageScrollMemory(): void {
    scrollMemory.clear();
}

/* ------------------------------------------------------------------ 状态记忆 */

/**
 * 一级页内部状态（tab / 筛选 / 搜索词…）的会话级记忆。
 *
 * 页面卸载后 React state 会丢，用这个 Map 在重新挂载时还原。
 * **只存在内存**，重启应用即清空 —— 不做额外持久化，避免和已有的
 * `localStorage` 配置（如首页平台筛选）互相打架。
 */
const pageStateMemory = new Map<string, unknown>();

/** 读一级页状态快照 */
export function readPageMemory<T>(key: string): T | undefined {
    return pageStateMemory.get(key) as T | undefined;
}

/** 写一级页状态快照 */
export function writePageMemory<T>(key: string, value: T): void {
    pageStateMemory.set(key, value);
}

/** 清空状态记忆（单测用） */
export function resetPageStateMemory(): void {
    pageStateMemory.clear();
}

/**
 * `useState` 的记忆版：初始值优先取记忆，更新时同步写回记忆。
 *
 * ⚠️ 不要在「一级页之间切换」时清空它：用户明确要求切回一级页时
 * tab / 筛选**保持**（层级栈才需要重置，页面状态不需要）。
 *
 * @param key 记忆键（建议 `"<页面>:<状态名>"`）
 * @param initialValue 首次进入时的默认值
 */
export function usePageStateMemory<T>(
    key: string,
    initialValue: T,
): [T, (next: T | ((prev: T) => T)) => void] {
    const initialRef = useRef(initialValue);
    const [value, setValue] = useState<T>(() => {
        const stored = readPageMemory<T>(key);
        return stored === undefined ? initialRef.current : stored;
    });

    const update = useCallback(
        (next: T | ((prev: T) => T)) => {
            setValue((prev) => {
                const resolved =
                    typeof next === "function" ? (next as (p: T) => T)(prev) : next;
                writePageMemory(key, resolved);
                return resolved;
            });
        },
        [key],
    );

    return [value, update];
}

/* ------------------------------------------------------------------ 返回导航 */

/** 待恢复的滚动位置（导航后才由 watcher 消费） */
interface IPendingScrollRestore {
    path: string;
    scrollTop: number;
}

let pendingScrollRestore: IPendingScrollRestore | null = null;

/**
 * 查看待恢复的滚动位置（**不清空**）。
 *
 * 不能「取一次就清空」：页面刚挂载时内容往往还是骨架屏，`scrollHeight` 不够，
 * 设进去的 `scrollTop` 会被浏览器夹到 0；必须等列表真正铺开后再设一次。
 * 清空时机由 {@link clearPendingScrollRestore} 控制（到位 / 超时）。
 */
export function peekPendingScrollRestore(path: string): number | null {
    if (!pendingScrollRestore || pendingScrollRestore.path !== path) {
        return null;
    }
    return pendingScrollRestore.scrollTop;
}

/** 清空待恢复的滚动位置（恢复完成 / 放弃时调用） */
export function clearPendingScrollRestore(): void {
    pendingScrollRestore = null;
}

/**
 * 作废「目标不是当前页」的过期恢复任务。
 *
 * 场景：用户在返回途中又点了别的页面 —— 原来那条「恢复到 home 的 640px」
 * 不应该在以后不经意地生效。watcher 每次路由变化调用一次即可。
 *
 * @param path 当前路由键
 */
export function discardStaleScrollRestore(path: string): void {
    if (pendingScrollRestore && pendingScrollRestore.path !== path) {
        pendingScrollRestore = null;
    }
}

/** 是否有等待恢复的滚动位置（watcher 用来决定是否启动重试） */
export function hasPendingScrollRestore(path: string): boolean {
    return pendingScrollRestore?.path === path;
}

/**
 * 把层级栈「回退」到某个目标页（层级返回专用）。
 *
 * 场景：歌手页 → 专辑页 这种二级页里再进二级页，返回目标是栈里的**上一项**。
 * 若只依赖路由变化的 {@link syncNavigationHierarchy}，它会把「回到 artist」
 * 当成一次新的前进，把 artist 又压一遍栈（stack 变成 sheet→artist→album→artist）。
 * 所以在执行返回**之前**先把栈裁剪到目标位置；随后 watcher 看到栈顶 === 目标路径，
 * 就不会重复压栈。
 *
 * @param targetPath 返回目标路由键
 */
export function commitBackNavigation(targetPath: string): void {
    navigationHierarchyStore.setValue((prev) => {
        if (prev.stack.length === 0) {
            return prev;
        }
        if (prev.root?.path === targetPath) {
            return { root: prev.root, stack: [] };
        }
        const index = prev.stack.findIndex((entry) => entry.path === targetPath);
        if (index < 0) {
            return prev;
        }
        return { root: prev.root, stack: prev.stack.slice(0, index + 1) };
    });
}

/**
 * 层级返回（顶栏返回 / 右键返回 / 歌手页「返回上一页」共用）。
 *
 * @param currentPath 当前路由键
 * @param navigate react-router 的 navigate
 * @returns 规划出的返回目标
 */
export function navigateBack(
    currentPath: string,
    navigate: (to: string, options?: { replace?: boolean }) => void,
): IBackTarget {
    return performBackNavigation({
        currentPath,
        hierarchy: navigationHierarchyStore.getValue(),
        navigate,
        onBeforeNavigate: (target) => {
            if (!target.path) {
                return;
            }
            // 先把层级栈回退到目标（二级页之间返回时不能重复压栈）
            commitBackNavigation(target.path);

            const scrollTop = readPageScroll(target.path);
            // 目标是首页且从来没滚过：保持顶部，不需要「恢复」动作
            if (scrollTop <= 0) {
                pendingScrollRestore = null;
                return;
            }
            pendingScrollRestore = { path: target.path, scrollTop };
        },
    });
}

/**
 * 把当前路由推进成层级栈（`NavigationHierarchy` 组件每次 location 变化时调用）。
 *
 * @param pathname 当前路由路径
 * @param search 当前查询串
 */
export function syncNavigationHierarchy(pathname: string, search: string): void {
    const nextPath = normalizeRoutePath(pathname, search);
    navigationHierarchyStore.setValue((prev) => reduceNavigationHierarchy(prev, nextPath));
}

/** 彻底重置层级 / 记忆（单测用；生产代码不要调用） */
export function resetNavigationHierarchy(): void {
    navigationHierarchyStore.setValue({ root: null, stack: [] });
    resetPageScrollMemory();
    resetPageStateMemory();
    pendingScrollRestore = null;
}
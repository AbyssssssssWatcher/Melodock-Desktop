/**
 * @file renderer/pages/main-page/components/NavigationHierarchy/index.tsx
 * @description
 * 层级导航的**运行时同步器**（不渲染任何 UI）：
 *
 * 1. 每次路由变化时把当前路由推进层级栈（`syncNavigationHierarchy`）；
 * 2. 捕获页面滚动容器（`.body-container` 的直接子元素 / 其中的 `.page-container`）
 *    的 `scrollTop`，按路由记进滚动记忆；
 * 3. 从二级页返回到父级页后，在页面真正铺开时把滚动位置恢复回去
 *    （重新挂载的页面往往先渲染骨架屏，必须重试到内容高度足够为止）。
 *
 * 挂载点：`MainPage` 常规布局的最外层。Folia / 刷歌模式整窗接管时不会挂载 ——
 * 它们不是路由，URL 不变，层级栈也不会变。
 */

import { useEffect, useMemo, useRef } from "react";
import { useLocation } from "react-router-dom";
import { normalizeRoutePath } from "@renderer/core/navigation/page-levels";
import {
    clearPendingScrollRestore,
    discardStaleScrollRestore,
    hasPendingScrollRestore,
    peekPendingScrollRestore,
    recordPageScroll,
    syncNavigationHierarchy,
} from "@renderer/core/navigation/navigation-hierarchy";

/** 滚动恢复的最长重试时长（内容慢时不再纠缠，避免和用户操作抢滚动条） */
const SCROLL_RESTORE_TIMEOUT_MS = 3000;

/** 找到当前页面的主滚动容器。 */
function getPageScrollElement(): HTMLElement | null {
    const pageRoot = document.querySelector<HTMLElement>(".main-layout .body-container > *");
    if (!pageRoot) {
        return null;
    }
    // 首页（.home-view-container）等页面自己就是滚动容器
    if (pageRoot.scrollHeight > pageRoot.clientHeight + 1) {
        return pageRoot;
    }
    if (pageRoot.classList.contains("page-container")) {
        return pageRoot;
    }
    // 其余页面（音乐列表详情等）由内部的 .page-container 滚动
    return pageRoot.querySelector<HTMLElement>(".page-container") ?? pageRoot;
}

/** 这一下滚动是否来自「页面主滚动容器」（排除卡片横滑 / 面板内部滚动） */
function isPageScrollElement(element: Element): boolean {
    const pageRoot = document.querySelector<HTMLElement>(".main-layout .body-container > *");
    if (!pageRoot) {
        return false;
    }
    if (element === pageRoot) {
        return true;
    }
    return pageRoot.contains(element) && element.classList.contains("page-container");
}

export default function NavigationHierarchySync(): null {
    const { pathname, search } = useLocation();
    const routePath = useMemo(() => normalizeRoutePath(pathname, search), [pathname, search]);

    /** 滚动回调里读最新路由（effect 只挂一次，不能依赖闭包里的旧值） */
    const routePathRef = useRef(routePath);
    routePathRef.current = routePath;

    // 路由变化 → 推进层级栈
    useEffect(() => {
        syncNavigationHierarchy(pathname, search);
    }, [pathname, search]);

    // 捕获阶段监听滚动（scroll 不冒泡，但 capture 能收到所有后代元素的事件）
    useEffect(() => {
        const handleScroll = (event: Event) => {
            const target = event.target;
            if (!(target instanceof HTMLElement) || !isPageScrollElement(target)) {
                return;
            }
            recordPageScroll(routePathRef.current, target.scrollTop);
        };
        document.addEventListener("scroll", handleScroll, true);
        return () => {
            document.removeEventListener("scroll", handleScroll, true);
        };
    }, []);

    /**
     * 从二级页返回、恢复到父级页的滚动位置。
     *
     * 为什么要重试：父级页重新挂载后，列表 / 首屏数据是异步回来的，
     * 第一帧 `scrollHeight` 可能还只有一屏；此时设 `scrollTop` 会被夹到 0。
     */
    useEffect(() => {
        /**
         * 先作废「目标不是当前页」的过期任务。
         *
         * ⚠️ 清理逻辑**不能放在 effect 的 cleanup 里**：从二级页返回时，
         * `navigateBack` 先写待恢复任务、再触发路由变化；React 在路由变化时
         * 会先执行旧 effect 的 cleanup —— 在那里清空任务，恢复就永远不会发生。
         */
        discardStaleScrollRestore(routePath);

        if (!hasPendingScrollRestore(routePath)) {
            return;
        }

        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let attempts = 0;
        /** 上一次由我们设置的 scrollTop（用来识别「用户自己滚了」） */
        let lastApplied: number | null = null;
        const startedAt = Date.now();

        const apply = () => {
            if (cancelled) {
                return;
            }
            const targetTop = peekPendingScrollRestore(routePath);
            if (targetTop === null) {
                return;
            }

            const element = getPageScrollElement();
            if (element) {
                /**
                 * 用户在我们恢复之前自己滚了：立刻放弃。
                 *
                 * 否则「慢网下返回首页、顺手往下滚」会被重试循环拽回旧位置，
                 * 比不恢复更让人困惑。
                 */
                if (lastApplied !== null && Math.abs(element.scrollTop - lastApplied) > 8) {
                    clearPendingScrollRestore();
                    return;
                }

                const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight);
                const desired = Math.min(targetTop, maxScroll);
                element.scrollTop = desired;
                lastApplied = element.scrollTop;

                // 内容高度足够且已经到位 → 完成；否则继续等页面铺开
                if (maxScroll >= targetTop - 2 && Math.abs(element.scrollTop - desired) <= 2) {
                    clearPendingScrollRestore();
                    return;
                }
            }

            if (Date.now() - startedAt > SCROLL_RESTORE_TIMEOUT_MS) {
                clearPendingScrollRestore();
                return;
            }
            attempts += 1;
            timer = setTimeout(apply, attempts <= 6 ? 60 : 160);
        };

        const raf = window.requestAnimationFrame(apply);
        return () => {
            cancelled = true;
            window.cancelAnimationFrame(raf);
            if (timer) {
                clearTimeout(timer);
            }
        };
    }, [routePath]);

    return null;
}
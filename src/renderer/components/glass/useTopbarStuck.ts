/**
 * @file renderer/components/glass/useTopbarStuck.ts
 * @description 顶栏玻璃「滚动浮起」状态的采集 hook（逻辑见 ./topbarStuck.ts）。
 *
 * ## 为什么监听 `document` 的捕获阶段
 * MD 有 20+ 条路由，每条视图的滚动容器类名都不一样（`.page-container` /
 * `.home-view-container` / `.setting-view--container` …），在 Header 里
 * `querySelector(".page-container")` 只能覆盖首页，换条路由就失效。
 *
 * `scroll` 事件**不冒泡**，但会在捕获阶段经过祖先 —— 所以在 document 上挂
 * `{ capture: true }` 能收到整页任何容器的滚动，不用逐路由绑定、也不用把 ref
 * 从 `main-page` 传进来。下面再按「事件源必须是 `.body-container` 的直接子元素」
 * 过滤一次：横向滚动的歌单条、播放队列、歌词列表都不该让顶栏浮起。
 *
 * ## 为什么换路由要手动清零
 * 新视图挂载时 `scrollTop` 天然是 0，但这时**不会触发 scroll 事件**，
 * 状态会停在上一页的「浮起」态。所以订阅 `location.pathname`，一换就落回。
 */

import { useEffect } from "react";
import { useLocation } from "react-router-dom";

import Store from "@/common/store";
import { nextTopbarStuck } from "./topbarStuck";

/** 视图根节点的类名：`pages/main-page/index.tsx` 的 `.body-container` */
const BODY_CONTAINER_CLASS = "body-container";

/** 顶栏当前是否「浮起」（滚动后带投影与下沿暗部） */
export const topbarStuckStore = new Store<boolean>(false);

/**
 * 订阅滚动并返回顶栏是否浮起。
 *
 * 只在 Header 里调用一次（别的组件订阅 `topbarStuckStore` 即可）。
 *
 * @returns 顶栏是否处于浮起态
 */
export function useTopbarStuck(): boolean {
    const location = useLocation();

    // 换视图：新页面从顶部开始，顶栏必须立刻落回
    useEffect(() => {
        topbarStuckStore.setValue(false);
    }, [location.pathname]);

    useEffect(() => {
        /** 本帧的节流句柄：滚动事件一秒能来上百次，合并到一帧算一次 */
        let frame = 0;

        const onScroll = (event: Event) => {
            const target = event.target;
            if (!(target instanceof HTMLElement)) {
                return;
            }
            // 只认「视图根节点」自己的滚动，忽略列表内部的横向 / 局部滚动
            if (!target.parentElement?.classList.contains(BODY_CONTAINER_CLASS)) {
                return;
            }
            if (frame) {
                return;
            }
            /** 事件发生时的位置：rAF 里再读可能已经又滚了一段，滞回判定要用真实值 */
            const y = target.scrollTop;
            frame = window.requestAnimationFrame(() => {
                frame = 0;
                topbarStuckStore.setValue((prev) => nextTopbarStuck(prev, y));
            });
        };

        document.addEventListener("scroll", onScroll, {
            capture: true,
            passive: true,
        });
        return () => {
            document.removeEventListener("scroll", onScroll, true);
            if (frame) {
                window.cancelAnimationFrame(frame);
            }
        };
    }, []);

    return topbarStuckStore.useValue();
}
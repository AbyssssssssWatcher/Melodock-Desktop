/**
 * @file components/FoliaTransitionOverlay
 * @description
 * 「整个 UI 高模糊 → 等新页面就绪 → 渐变清晰」过渡的**常驻订阅层**。
 * 组件 `return null`，视觉层全部由 CSS（`html::after` + body/webview filter）
 * 承担，状态机在 `core/fullscreen-blur-transition`。
 *
 * ## 历史命名
 * 最初只服务 MD ↔ Folia 切换，故名 FoliaTransitionOverlay；现在统一调度
 * **两类**整壳硬切：MD ↔ F 与 常规主页 ↔ 刷歌。属性名 `data-folia-blur`
 * 与样式表一起沿用（CSS 对任何普通 DOM 都有效），避免改动已真机验收的样式。
 *
 * ## 为什么挂在 App
 * `App` 不随 MainPage 的整壳切换卸载（document/index.tsx → App → Outlet），
 * 所以这里挂的 `onValueChange` 订阅能一直生效。
 *
 * ## 为什么用 onValueChange 而不是 useEffect
 * `Store.setValue()` 先同步跑 `onValueChange` 回调，再通知 React 订阅者；
 * MainPage 一检测到 store 变化就整壳硬切（同步 render）。只有挂在这个同步
 * 回调里，才能在浏览器绘制「硬切后第一帧」之前把 `data-folia-blur` 写到
 * `<html>`。`useEffect` 在 paint 之后才跑，必然露一帧。
 *
 * ## 两个订阅互不干扰
 * 从刷歌页点 F 时 `shuffleActiveStore` 保持 true 不变，退出 F 回刷歌也不变；
 * 快速连点由调度器的 token 仲裁。
 *
 * ## 为什么不用 backdrop-filter 遮罩（上一版失败的原因）
 * 1. 对 `<webview>` 客层无效（独立合成，采不到背面像素）；
 * 2. `app.scss` 的 `.app-container > * { position: relative; z-index: 1 }`
 *    会压制 fixed 遮罩的层级；
 * 3. 26px 不够「非常高」。
 * 现在的做法是把 filter 作用在 UI 自身（`body` + 三个真实 webview 元素）。
 */

import { useLayoutEffect } from "react";
import { foliaActiveStore, foliaStageReadyStore } from "@renderer/core/folia/mode";
import {
    shuffleActiveStore,
    shuffleStageReadyStore,
} from "@renderer/pages/main-page/views/shuffle-view/store";
import {
    cancelBlurTransition,
    releaseBlurTransition,
    startBlurTransition,
} from "@renderer/core/fullscreen-blur-transition";
import "./index.scss";

/**
 * 进刷歌时主进程窗口变形动画 380ms（`main/window-animate.ts` 的
 * `WINDOW_ANIM_DURATION`）。即便首批歌曲已经就绪，也至少保持这么久高模糊，
 * 否则会在「窗口还在变形」时就开始变清晰。
 */
const SHUFFLE_MIN_HOLD_MS = 420;

export default function FoliaTransitionOverlay(): null {
    useLayoutEffect(() => {
        const offFolia = foliaActiveStore.onValueChange((next, prev) => {
            if (next === prev) {
                return;
            }
            startBlurTransition(
                next
                    ? { readyStore: foliaStageReadyStore, maxHoldMs: 8000 }
                    : { exitHoldMs: 220 },
            );
        });

        const offShuffle = shuffleActiveStore.onValueChange((next, prev) => {
            if (next === prev) {
                return;
            }
            if (next) {
                // 进刷歌：等 ShuffleView 首屏就绪（预生成队列 / 已有会话 / 现拉
                // 一批三条分支统一置位），并至少盖住窗口变形动画
                startBlurTransition({
                    readyStore: shuffleStageReadyStore,
                    minHoldMs: SHUFFLE_MIN_HOLD_MS,
                    maxHoldMs: 8000,
                });
            } else {
                // 出刷歌：过渡在 stopShuffleMode() 开头就已起雾（要盖住 380ms
                // 窗口还原动画），硬切到这里只负责放行
                releaseBlurTransition();
            }
        });

        return () => {
            offFolia();
            offShuffle();
            cancelBlurTransition();
        };
    }, []);

    // 视觉层全部由 CSS 承担，无需渲染 DOM
    return null;
}

/**
 * @file components/PlatformFilter/useSwitchRipple.ts
 * @description 平台切换动画的**状态机**（「加载中圆环」的节奏只在这里定）。
 *
 * ## 只有一段动画
 *
 * | 阶段 | 视觉 | 时长 |
 * | --- | --- | --- |
 * | 加载中 | 图标中心一个**细线圆环**，向外扩散，直径到视口 20% 时消失 | 自身 1s；每 1s 新起一圈（CSS `animation: 1s linear infinite` 天然做到，不用 JS 追加元素） |
 *
 * 加载一结束就**什么都不画**（2026-11-19 用户要求：去掉完成瞬间铺满全屏的实心圆扩散，
 * 它盖住整个界面又和「切换完成」这件事没有关系）。
 *
 * ## 为什么这里只做「时序」，不碰 DOM 结构
 *
 * 圆环的元素由 `./SwitchRippleLayer.tsx` 通过 portal 画到 `document.body`
 * （图标条可能在滚动容器里，`position: fixed` 挂在原处会被祖先的 `transform` / `overflow` 干扰）。
 *
 * ## 加载结束怎么判（四种页面的现实差异）
 *
 * - 调用方传 `isLoading(platform)`：每帧读一次，**由它说了算**（真 loading 态优先）；
 * - 调用方没传：按 {@link FALLBACK_LOADING_MS} 估一个加载时长（本轮约束是只改
 *   `components/PlatformFilter/**`，四页的 loading 态都在各自页面里，经 props 传进来才有意义）。
 *
 * 两种情况都受 {@link MIN_LOADING_MS} 下限与 {@link MAX_LOADING_MS} 上限约束：
 * 秒回的数据不会让动画一闪而过，卡死的请求也不会把圆环永远转下去。
 *
 * ## 无障碍
 *
 * `prefers-reduced-motion: reduce` 时**一个动画都不播**（`begin()` 直接 return）：
 * 圆环与实心圆都是纯装饰信息，系统级的「减少动态效果」应该被尊重。
 * SCSS 里还有一条同名的媒体查询兜底（防止有人绕过 hook 直接渲染覆盖层）。
 */

import { useCallback, useEffect, useRef, useState } from "react";

/** 视口坐标（`getBoundingClientRect()` 的坐标系，px） */
export interface IRippleAnchor {
    /** 水平坐标 */
    x: number;
    /** 垂直坐标 */
    y: number;
}

/** 一段涟漪动画（加载中圆环） */
export interface IRippleRing {
    /** 平台 key（只用于 `data-platform`，方便探针与调试） */
    platform: string;
    /** 平台品牌色 —— 由点击方从 `nativeLogos.background` 取，本模块不写任何色值 */
    color: string;
    /** 动画起点 = 点击那一刻图标的几何中心 */
    anchor: IRippleAnchor;
}

/** hook 返回值 */
export interface ISwitchRipple {
    /** 正在加载中的圆环（`null` = 没有在切换 / 加载已结束） */
    ring: IRippleRing | null;
    /**
     * 点击某个平台图标时调用（**在 `onSelect` 之前调用**，这样第一圈从点击瞬间开始）。
     *
     * @param platform 平台 key
     * @param color 平台品牌色（= 该平台图标的 `background`）
     * @param anchor 图标中心（视口坐标）
     */
    begin: (platform: string, color: string, anchor: IRippleAnchor) => void;
}

/**
 * 最低加载展示时长（ms）。
 *
 * 数据秒回时也要让用户看见「有反应了」：至少让圆环完整起一次手，
 * 否则点完一瞬间什么都没出现，看着像没点中。
 */
export const MIN_LOADING_MS = 300;

/**
 * 没有 loading 信号时的**兜底加载时长**（ms）。
 *
 * 首页四区 / 排行榜 / 歌单漫游 / 搜索的真实加载耗时在 300ms ~ 1.5s 之间，
 * 取 900ms 是「大多数情况覆盖得住、又不会让人误以为卡住」的中位数估计。
 * 调用方一旦把真实 `isLoading` 传进来，这个常量就不再参与判断。
 */
export const FALLBACK_LOADING_MS = 900;

/** 最长等待（ms）：调用方的 `isLoading` 永远是 true 时也不能把圆环无限转下去 */
export const MAX_LOADING_MS = 6000;

/**
 * 系统是否要求「减少动态效果」。
 *
 * 与 `useDockMagnify` 同口径：调用时读一次（不监听变化 —— 改系统设置后需要重挂载才生效）。
 *
 * @returns `true` = 应该降级为无动画
 */
function prefersReducedMotion(): boolean {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
}

/**
 * 判断「这一帧该不该结束加载态」（纯函数，单测直接锁口径）。
 *
 * 三条规则按优先级：
 * 1. 到达 {@link MAX_LOADING_MS} → 无条件收尾（探针永远为 true 时不能无限转圈）；
 * 2. 未满 {@link MIN_LOADING_MS} → 一律再等等（秒回的数据也让圆环有个起手）；
 * 3. 否则听 `stillLoading`：`false` 就收尾。
 *
 * @param elapsedMs 从点击到现在经过的毫秒数
 * @param stillLoading 调用方的加载探针结果（没有探针时由调用方按兜底时长自己算）
 * @returns `true` = 结束加载态（收起圆环）
 */
export function shouldFinishLoading(
    elapsedMs: number,
    stillLoading: boolean,
): boolean {
    if (elapsedMs >= MAX_LOADING_MS) {
        return true;
    }
    return elapsedMs >= MIN_LOADING_MS && !stillLoading;
}

/**
 * 平台切换动画状态机。
 *
 * @param isLoading 可选的加载探针：返回 `true` 表示该平台还在加载中。
 *                  四页现有 loading 态都在页面组件里（本组件只收 props），
 *                  不传时走 {@link FALLBACK_LOADING_MS} 兜底。
 * @returns 当前圆环状态与 `begin()`
 */
export function useSwitchRipple(
    isLoading?: (platform: string) => boolean,
): ISwitchRipple {
    /** 加载中的圆环 */
    const [ring, setRing] = useState<IRippleRing | null>(null);

    /**
     * 加载探针的最新引用。
     *
     * rAF 循环是一次性闭包，直接读 props 会读到点击那一刻的旧函数；
     * 用 ref 每次渲染覆盖，循环里读到的永远是调用方**当前**的判断逻辑。
     */
    const probeRef = useRef(isLoading);
    useEffect(() => {
        probeRef.current = isLoading;
    }, [isLoading]);

    /** 正在跑的 rAF 句柄（一次切换只有一个） */
    const rafRef = useRef<number | null>(null);
    /** 组件是否还挂载（卸载后不再 setState，避免 React 警告） */
    const mountedRef = useRef(true);

    /** 停掉 rAF 循环 */
    const cancelRaf = useCallback(() => {
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
    }, []);

    /* 卸载时把 rAF 收掉：动画只是装饰，不该留下「卸载后才回调」的悬空 setState */
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            cancelRaf();
        };
    }, [cancelRaf]);

    const begin = useCallback(
        (platform: string, color: string, anchor: IRippleAnchor) => {
            /* ① 系统要求减少动态效果 → 不播（连一次 setState 都不做） */
            if (prefersReducedMotion()) {
                return;
            }

            /* ② 上一次还没收尾（连点两个平台）：后点的那次接管，前一次直接作废 */
            cancelRaf();
            setRing({ platform, color, anchor });

            const startedAt = performance.now();

            /** 加载结束 → 只把圆环收起（完成瞬间不再画任何覆盖层） */
            const finish = () => {
                cancelRaf();
                if (!mountedRef.current) {
                    return;
                }
                setRing(null);
            };

            /**
             * 每帧问一次「加载完了吗」。
             *
             * 用 rAF 而不是 `setTimeout(300)` 的原因：真 loading 态随时可能结束，
             * 帧循环能在结束的**当帧**收尾（`setTimeout` 会有最多一帧的滞后）。
             */
            const tick = () => {
                rafRef.current = null;
                const elapsed = performance.now() - startedAt;

                const probe = probeRef.current;
                const stillLoading = probe
                    ? probe(platform)
                    : elapsed < FALLBACK_LOADING_MS;

                /* 口径见 `shouldFinishLoading`：上限与下限都在那一个纯函数里 */
                if (shouldFinishLoading(elapsed, stillLoading)) {
                    finish();
                    return;
                }

                rafRef.current = requestAnimationFrame(tick);
            };

            rafRef.current = requestAnimationFrame(tick);
        },
        [cancelRaf],
    );

    return { ring, begin };
}
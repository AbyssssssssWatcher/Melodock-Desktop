/**
 * @file components/PlatformFilter/useDockMagnify.ts
 * @description macOS Dock 式放大：指针靠近时把图标的**布局宽高**撑大，邻居真的被挤开。
 *
 * 逻辑移植自 LiziAir `public/hall/dock.js`（ReactBits Dock 的原生精简版，172 行里核心 20 行），
 * 常量按 MD 的 46px 基准等比换算（BASE 32 → 46）。
 *
 * 关键取舍（照抄 LiziAir，别改成 `transform: scale()`）：
 * - 放大写的是 `width / height`（布局尺寸），相邻图标会真的让位 —— 这才是 Dock 的手感；
 *   纯 `scale` 只会盖住邻居，没有挤压；
 * - 按距离用 `cos²` 曲线衰减，峰值 1.5×，超出影响半径就完全不放大；
 * - 弹簧（刚度 1500 / 阻尼 120）负责「跟手」，指针离开后自己收敛回静止尺寸；
 * - 每帧直接写 DOM style（`requestAnimationFrame`），**不做 setState** —— 每帧重渲染
 *   一排图标会把整页 layout 抖烂。
 *
 * 什么时候不放大：
 * - `prefers-reduced-motion: reduce`（读一次，运行时改系统设置需要重挂载才生效）；
 * - 指针离该图标超过 {@link DISTANCE}。
 *
 * 键盘 Tab 聚焦也会放大：把「假指针」放到该图标的静止中心，走同一套弹簧（LiziAir 同款）。
 */

import { useEffect, type RefObject } from "react";

import { resolveLogoBasePercent, resolveLogoWidthPercent } from "./logo-scale";

/** 静态尺寸下每个图标的边长（= `index.scss` 里 `.platform-filter--item` 的 46px） */
const BASE = 46;

/** 峰值边长：放大 1.5×（LiziAir 32 → 48） */
const PEAK = 69;

/** 图标间距（与 CSS `gap` 一致）；只用来推算静止中心 */
const GAP = 9;

/** 影响半径：离指针超过 170px 就不再放大（≈ 3.7 × BASE，与 LiziAir 同比例） */
const DISTANCE = 170;

/** 弹簧刚度 k = STIFFNESS / MASS = 150 / 0.1 */
const K = 1500;

/** 阻尼 c = DAMPING / MASS = 12 / 0.1 */
const C = 120;

/** 每放大 1px 向上浮 0.42px（峰值生长 23px → 上浮 ≈ 9.7px） */
const LIFT_RATIO = 0.42;

/** 图标按钮选择器（每帧重新查：登录态变化后节点可能被换掉） */
const ITEM_SELECTOR = ".platform-filter--item";

/** 图标本体选择器：放大时从各自的 `--logo-base`（普通 68% / MD 全铺 100%）往上长，但不贴圆角 */
const LOGO_SELECTOR = ".platform-filter--logo";

/** 单帧最大步长（1/30 秒）：切回后台标签页再回来时不要一步弹到底 */
const MAX_STEP_SECONDS = 1 / 30;

/** 单帧最小步长：防止高刷屏下 dt 为 0 导致弹簧不收敛 */
const MIN_STEP_SECONDS = 0.001;

/** 首帧没有 previous timestamp 时的假定步长 */
const DEFAULT_STEP_SECONDS = 1 / 60;

/** 每个图标独立的弹簧状态（放 WeakMap，节点换了自动丢） */
interface ISpringState {
    /** 当前边长（px） */
    size: number;
    /** 当前速度（px/s） */
    velocity: number;
}

/** 收敛阈值：速度与残差都小于它就直接吸附到目标，避免无限跑 rAF */
const SETTLE_EPSILON = 0.02;

/**
 * 把一个浮动容器变成 Dock。
 *
 * @param rowRef 图标行的 ref（**挂在外层容器上**，不要挂到每个按钮上 —— 每帧要用它的
 *               静止几何中心当指针基准）
 */
export function useDockMagnify(rowRef: RefObject<HTMLElement | null>): void {
    useEffect(() => {
        const row = rowRef.current;
        if (!row) {
            return;
        }

        /** 读一次即可：系统设置运行中变化时组件会重挂载 */
        const reduceMotion =
            window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

        /** 每个按钮的弹簧状态 */
        const springs = new WeakMap<HTMLElement, ISpringState>();
        /**
         * 每个图标本体的「基准百分比」缓存（`--logo-base`，缺省 68）。
         *
         * 只读一次 `getComputedStyle`：每帧对所有图标读一次会强制同步布局（Dock 会卡）。
         * 节点换了 WeakMap 自动丢，不会读到上一个实例的值。
         */
        const logoBaseCache = new WeakMap<Element, number>();
        /** 指针的横坐标（px，视口坐标）；`null` = 不在行内 */
        let pointer: number | null = null;
        /** 当前挂起的 rAF id（0 = 没在跑） */
        let raf = 0;
        /** 上一帧的时间戳（0 = 上一帧是静止态，下一帧按默认步长） */
        let last = 0;

        /** 当前行里的图标节点 */
        const items = (): HTMLElement[] =>
            Array.from(row.querySelectorAll<HTMLElement>(ITEM_SELECTOR));

        /** 清掉内联样式，恢复 CSS 里的静止尺寸 */
        const resetNode = (node: HTMLElement): void => {
            node.style.width = "";
            node.style.height = "";
            node.style.transform = "";
            node.style.zIndex = "";
            const logo = node.querySelector<SVGElement>(LOGO_SELECTOR);
            if (logo) {
                logo.style.width = "";
                logo.style.height = "";
            }
        };

        /**
         * 读某个图标本体的基准百分比（CSS 变量 `--logo-base`，缺省 68）。
         *
         * MeloDock 的完整 App 图标在 CSS 里声明 `--logo-base: 100`，因此这里读到 100，
         * {@link resolveLogoWidthPercent} 会恒返回 100 —— 指针扫过时不会被压到 68%。
         * 结果按元素缓存，避免每帧读 computed style。
         *
         * @param logo 图标本体节点（svg / img）
         * @returns 基准百分比
         */
        const logoBasePercentOf = (logo: Element): number => {
            const cached = logoBaseCache.get(logo);
            if (cached !== undefined) {
                return cached;
            }
            const raw = Number.parseFloat(
                window.getComputedStyle(logo).getPropertyValue("--logo-base"),
            );
            const base = resolveLogoBasePercent(Number.isFinite(raw) ? raw : undefined);
            logoBaseCache.set(logo, base);
            return base;
        };

        /**
         * 单帧推进。
         *
         * 放大基准取**静止几何中心**：右边缘会随放大往外长，而左边缘（`flex-start`）不动，
         * 若直接用实时 `rect` 的中心，指针基准会一边放大一边漂（自激）。
         *
         * @param now `requestAnimationFrame` 给的时间戳
         */
        const tick = (now: number): void => {
            raf = 0;
            const list = items();
            if (!list.length) {
                last = 0;
                return;
            }

            const dt = last
                ? Math.min(MAX_STEP_SECONDS, Math.max(MIN_STEP_SECONDS, (now - last) / 1000))
                : DEFAULT_STEP_SECONDS;
            last = now;

            const rect = row.getBoundingClientRect();
            const step = BASE + GAP;
            const total = (list.length - 1) * step;
            const center = rect.left + total / 2 + BASE / 2;
            const focus = pointer == null ? null : pointer - center;

            /** 定步长子步进：4K / 高刷屏一帧 dt 太小或太大都不至于把弹簧跑飞 */
            const substeps = Math.max(1, Math.ceil(dt * 240));
            const h = dt / substeps;
            let moving = false;

            list.forEach((node, index) => {
                let spring = springs.get(node);
                if (!spring) {
                    spring = { size: BASE, velocity: 0 };
                    springs.set(node, spring);
                }

                /* 该图标的静止中心（以行为中心的坐标系），指针离它越近目标越大 */
                const rest = -total / 2 + index * step;
                const reach = focus == null ? 1 : Math.abs(focus - rest) / DISTANCE;
                const target =
                    reduceMotion || reach >= 1
                        ? BASE
                        : BASE + (PEAK - BASE) * Math.cos((reach * Math.PI) / 2) ** 2;

                for (let sub = 0; sub < substeps; sub += 1) {
                    spring.velocity =
                        (spring.velocity + h * K * (target - spring.size)) /
                        (1 + h * C + h * h * K);
                    spring.size += spring.velocity * h;
                }

                if (
                    Math.abs(spring.velocity) < SETTLE_EPSILON &&
                    Math.abs(target - spring.size) < SETTLE_EPSILON
                ) {
                    spring.size = target;
                    spring.velocity = 0;
                } else {
                    moving = true;
                }

                const size = Math.max(1, spring.size);
                const grow = size - BASE;
                node.style.width = `${size.toFixed(2)}px`;
                node.style.height = `${size.toFixed(2)}px`;
                node.style.transform = `translateY(${(-grow * LIFT_RATIO).toFixed(2)}px)`;
                node.style.zIndex = grow > 1 ? "2" : "";

                /* 图标跟着长一点，但留边：贴到圆角上就不像 app icon 了。
                 * 基准百分比由各图标自己的 `--logo-base` 决定（普通平台 68%、MD 全铺 100%），
                 * 从基准往上长 —— 这样 MD 的完整 App 图标在 hover 时**永远不会被压小**。 */
                const logo = node.querySelector<SVGElement>(LOGO_SELECTOR);
                if (logo) {
                    const ratio = resolveLogoWidthPercent(logoBasePercentOf(logo), grow);
                    logo.style.width = `${ratio.toFixed(1)}%`;
                    logo.style.height = `${ratio.toFixed(1)}%`;
                }
            });

            /* 指针还在行内就继续算（哪怕已经收敛）；指针走了则只跑到收敛为止 */
            if (moving || pointer != null) {
                raf = requestAnimationFrame(tick);
            } else {
                last = 0;
            }
        };

        /** 唤醒循环（已在跑就不重置时间戳，免得每帧都当成首帧） */
        const wake = (): void => {
            if (raf) {
                return;
            }
            last = 0;
            raf = requestAnimationFrame(tick);
        };

        const onPointerMove = (event: PointerEvent): void => {
            pointer = event.clientX;
            wake();
        };

        const onPointerLeave = (): void => {
            pointer = null;
            wake();
        };

        /**
         * 键盘聚焦：把假指针放到该图标的静止中心。
         *
         * 静止中心 = `行左边缘 + BASE/2 + i × (BASE + GAP)`，与 {@link tick} 里的
         * `center` / `rest` 同一套坐标系。
         */
        const onFocusIn = (): void => {
            const list = items();
            const index = list.indexOf(document.activeElement as HTMLElement);
            if (index < 0) {
                return;
            }
            pointer = row.getBoundingClientRect().left + BASE / 2 + index * (BASE + GAP);
            wake();
        };

        const onFocusOut = (): void => {
            pointer = null;
            wake();
        };

        row.addEventListener("pointermove", onPointerMove, { passive: true });
        row.addEventListener("pointerleave", onPointerLeave);
        row.addEventListener("focusin", onFocusIn);
        row.addEventListener("focusout", onFocusOut);

        return () => {
            row.removeEventListener("pointermove", onPointerMove);
            row.removeEventListener("pointerleave", onPointerLeave);
            row.removeEventListener("focusin", onFocusIn);
            row.removeEventListener("focusout", onFocusOut);
            cancelAnimationFrame(raf);
            raf = 0;
            /* 卸载 / HMR 时把内联宽高清掉，否则重新挂载会从上次的尺寸起跳 */
            items().forEach(resetNode);
        };
    }, [rowRef]);
}
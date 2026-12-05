/**
 * @file components/DragReceiver/auto-scroll.ts
 * @description 原生 HTML5 拖拽期间的**边缘自动滚动**（一处实现，全列表生效）。
 *
 * ## 为什么需要它
 *
 * 项目所有列表排序都用原生 HTML5 DnD（`draggable` + `dataTransfer`，入口统一是
 * {@link ../index.tsx startDrag}）。在 Chromium/Electron 的原生拖拽模态期间，页面
 * **通常收不到 wheel 事件、也不会自动滚动**；而各列表的 `dragover` 只做 `preventDefault`
 * 换序，没有任何「靠近边缘就滚容器」的逻辑 → 歌单一长，拖到远处就拖不动。
 *
 * ## 解法定位
 *
 * - **边缘自动滚动为主**（可靠）：指针进入容器上/下 `band` 带内，按距离比例滚动画布，
 *   指针不动也持续滚；
 * - **wheel 为 best-effort 加分**：若浏览器确实派发了 wheel，则手动折算成 `scrollTop`；
 * - **集中到 `startDrag` 一处挂载**：从拖拽源 DOM 向上找最近的「可纵向滚动祖先」，
 *   所有走 `startDrag` 的列表（歌单虚拟列表 / 平台路由左右列 / 弹窗内列表 / 插件表）
 *   零改动即可获得该能力，不侵入任何列表的 `onDragOver`。
 *
 * ## 会话唯一性 / 防幽灵滚动
 *
 * 同一时刻只允许一个自动滚动会话；`dragend` / `drop` / `Esc` 都会销毁 rAF 与监听。
 * 另外 {@link beginDragAutoScroll} 返回的清理函数是**幂等**的，`startDrag` 会在源元素
 * 的 `dragend` 上再调一次（双保险）。若上一场因异常没收到 `dragend`，再次开始时会先
 * 收掉旧会话，杜绝「幽灵滚动」。
 */

/** 边缘感应带宽度（px）：指针距容器上/下边缘 <= band 时开始自动滚 */
export const EDGE_BAND = 72;

/** 最贴近边缘时每帧（约 16.7ms）的最大滚动距离（px），线性渐变到 0 */
export const MAX_SPEED_PER_FRAME = 18;

/** 把数值夹到 [min, max] */
function clamp(value: number, min: number, max: number): number {
    if (value < min) {
        return min;
    }
    if (value > max) {
        return max;
    }
    return value;
}

/**
 * 计算某一帧应滚动的像素量（**纯函数**，便于单测）。
 *
 * 线性规则：离上/下边缘越近越快；指针越过边缘（落在容器外）视作最大速度；
 * 距边缘 >= band 时返回 0。
 *
 * @param pointerY  指针的视口 Y（`clientY`）
 * @param rectTop   滚动容器可见区上边（`getBoundingClientRect().top`）
 * @param rectBottom 滚动容器可见区下边（`getBoundingClientRect().bottom`）
 * @param band      边缘感应带（默认 {@link EDGE_BAND}）
 * @param maxSpeed  单帧最大滚动量（默认 {@link MAX_SPEED_PER_FRAME}）
 * @returns `>0` 向下滚，`<0` 向上滚，`0` 不滚
 */
export function calcAutoScrollDelta(
    pointerY: number,
    rectTop: number,
    rectBottom: number,
    band: number = EDGE_BAND,
    maxSpeed: number = MAX_SPEED_PER_FRAME,
): number {
    if (!Number.isFinite(pointerY) || band <= 0 || maxSpeed <= 0) {
        return 0;
    }
    const distToTop = pointerY - rectTop;
    const distToBottom = rectBottom - pointerY;

    // 靠近上边缘（可能已越过容器顶部，distToTop<0）→ 向上滚
    if (distToTop < band) {
        const ratio = clamp((band - distToTop) / band, 0, 1);
        return -Math.round(maxSpeed * ratio);
    }
    // 靠近下边缘（可能已越过容器底部，distToBottom<0）→ 向下滚
    if (distToBottom < band) {
        const ratio = clamp((band - distToBottom) / band, 0, 1);
        return Math.round(maxSpeed * ratio);
    }
    return 0;
}

/**
 * 从 `origin` 向上找**最近的、可纵向滚动的祖先**。
 *
 * 判定：`getComputedStyle(el).overflowY ∈ {auto, scroll}` 且 `scrollHeight > clientHeight`。
 * - 歌单页会跳过 `.music-list-container`（`overflow-y:hidden`），命中 `#page-container`；
 * - 平台路由会命中左列 / 右列自身（各自的 `overflow-y:auto`）。
 *
 * 说明：从 `origin` 自身开始检查（多数调用方传入的是拖拽手柄 / 行 / 卡片，不会命中，
 * 但若某处 `currentTarget` 恰好就是滚动容器也能覆盖）。
 *
 * @param origin 拖拽源元素（可为 null）
 * @returns 命中的滚动容器；找不到返回 `null`
 */
export function findScrollableAncestor(origin: HTMLElement | null): HTMLElement | null {
    if (!origin) {
        return null;
    }
    if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
        return null;
    }
    let el: HTMLElement | null = origin;
    while (el) {
        const overflowY = window.getComputedStyle(el).overflowY;
        if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight) {
            return el;
        }
        el = el.parentElement;
    }
    return null;
}

/** 当前存活的自动滚动会话清理函数（保证「只一个会话」） */
let activeCleanup: (() => void) | null = null;

/**
 * 开启一次「拖拽边缘自动滚动」会话。
 *
 * @param origin  拖拽源元素（`startDrag` 里传 `e.currentTarget`）
 * @param options 可覆盖 `band` / `maxSpeed`（主要供测试/特殊容器调参）
 * @returns 幂等的清理函数（`dragend`/`drop`/`Esc` 时由内部自动调用；调用方也可主动调用）
 */
export function beginDragAutoScroll(
    origin: HTMLElement | null,
    options: { band?: number; maxSpeed?: number } = {},
): () => void {
    const band = options.band ?? EDGE_BAND;
    const maxSpeed = options.maxSpeed ?? MAX_SPEED_PER_FRAME;

    // 防御：上一场若未收到 dragend（异常 / 切页），先收掉，避免两套 rAF 同时滚。
    activeCleanup?.();
    activeCleanup = null;

    const container = findScrollableAncestor(origin);
    if (!container) {
        // 没有可滚容器（如短列表）→ 无需任何监听。
        return () => {};
    }

    /** 最近一次 dragover 的视口 Y；未收到前不滚（避免误用 0 当坐标） */
    let pointerY = Number.NaN;
    let rafId: number | null = null;
    let disposed = false;

    const applyScroll = (delta: number) => {
        if (delta === 0) {
            return;
        }
        const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const next = clamp(container.scrollTop + delta, 0, maxScrollTop);
        if (next !== container.scrollTop) {
            container.scrollTop = next;
        }
    };

    /** rAF 循环：不依赖 mousemove/dragover，指针不动也按最后一次位置持续滚 */
    const tick = () => {
        if (disposed) {
            return;
        }
        // 容器已从 DOM 移除（切换页面 / 列表重建）：立即收掉，避免幽灵滚动。
        if (!container.isConnected) {
            cleanup();
            return;
        }
        if (Number.isFinite(pointerY)) {
            const rect = container.getBoundingClientRect();
            applyScroll(calcAutoScrollDelta(pointerY, rect.top, rect.bottom, band, maxSpeed));
        }
        rafId = window.requestAnimationFrame(tick);
    };

    /** 记录指针位置（dragover 在目标间反复触发，持续更新） */
    const updatePointer = (event: DragEvent) => {
        if (typeof event.clientY === "number" && Number.isFinite(event.clientY)) {
            pointerY = event.clientY;
        }
    };

    /** wheel best-effort：原生拖拽期间 Chromium 通常不派发；若派发则手动折算 */
    const onWheel = (event: WheelEvent) => {
        if (!event.deltaY) {
            return;
        }
        applyScroll(event.deltaY);
        event.preventDefault();
    };

    /** Esc 取消拖拽 */
    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
            cleanup();
        }
    };

    const cleanup = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        if (rafId !== null) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
        }
        window.removeEventListener("dragover", updatePointer, true);
        window.removeEventListener("wheel", onWheel, true);
        window.removeEventListener("dragend", cleanup, true);
        window.removeEventListener("drop", cleanup, true);
        window.removeEventListener("keydown", onKeyDown, true);
        if (activeCleanup === cleanup) {
            activeCleanup = null;
        }
    };

    window.addEventListener("dragover", updatePointer, true);
    // capture + passive:false：先于其它监听拿到 wheel 并允许 preventDefault
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    window.addEventListener("dragend", cleanup, true);
    window.addEventListener("drop", cleanup, true);
    window.addEventListener("keydown", onKeyDown, true);

    rafId = window.requestAnimationFrame(tick);
    activeCleanup = cleanup;

    return cleanup;
}

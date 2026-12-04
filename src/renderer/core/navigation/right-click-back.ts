/**
 * MD 主窗口「右键返回上一页」的判定与 DOM 适配。
 *
 * 设计要点：
 * 1. 判定逻辑（{@link decideRightClickBack}）是**纯函数**，只吃一组布尔事实，
 *    方便单测覆盖每一条排除规则；DOM 相关部分（可编辑区域 / 滚动条 / 自定义菜单）
 *    由 {@link shouldHandleContextMenu} 负责采集。
 * 2. 监听挂在 `window` 的**冒泡阶段**（不传 capture），这样页面里 `onContextMenu`
 *    的业务 handler 先跑完：它们要么写了标记（`showContextMenu` 系列），要么自己
 *    调了 `preventDefault()`，两种情况都会被排除。
 * 3. 只挂 MD 主窗口的渲染层（`MainPage` 的常规布局里）。Folia 是**模式**，
 *    它整窗独占时不挂这个组件；即使以后挂错，Folia 的 `<webview>` 里的右键也
 *    不会冒泡到宿主 window —— 天然隔离。
 */

import { isMenuRequestJustShown } from "./context-menu-request";

/** 命中这些容器的右键一律不当作「返回」。 */
const EXCLUDED_CLOSEST_SELECTOR = [
    // 业务约定：以后需要自己接管右键的容器加这个属性即可，不用再改这里
    "[data-context-menu]",
    "[data-context-menu-root]",
    // 显式退出（例如某个区域就是不想被右键返回影响）
    "[data-no-right-click-back]",
    // 自有右键菜单本体：在菜单上右键不应该触发返回
    ".context-menu--single-column-container",
    '[role="menu"]',
    // 弹窗 / 面板：它们盖在页面之上，右键空白处返回上一页会让人意外
    '[class*="modal--"]',
    '[class*="components--panel-base"]',
].join(",");

export type RightClickSkipReason =
    /** 命中全部条件，执行返回 */
    | "handled"
    /** 页面自己的 handler 已经 `preventDefault()` */
    | "already-prevented"
    /** 不是右键（键盘 Shift+F10 / 长按等） */
    | "not-right-button"
    /** 输入框 / textarea / select / contenteditable 内 */
    | "editable"
    /** 落在已有自定义右键菜单的元素里 */
    | "custom-menu"
    /** 落在滚动条上 */
    | "scrollbar"
    /** 这一下刚被业务菜单接管（`showContextMenu` 系列） */
    | "menu-request"
    /** 没有上一页（路由栈 idx 为 0） */
    | "no-history";

export interface IRightClickFacts {
    defaultPrevented: boolean;
    /** `MouseEvent.button`，右键 = 2 */
    button: number;
    inEditable: boolean;
    onScrollbar: boolean;
    inCustomMenuTarget: boolean;
    menuJustShown: boolean;
    canGoBack: boolean;
}

export interface IRightClickDecision {
    handle: boolean;
    reason: RightClickSkipReason;
}

/**
 * 纯函数判定：这一下右键该不该被当作「返回上一页」。
 *
 * 排除顺序即优先级，先命中先返回（便于日志 / 单测定位）。
 */
export function decideRightClickBack(facts: IRightClickFacts): IRightClickDecision {
    if (facts.defaultPrevented) {
        return { handle: false, reason: "already-prevented" };
    }
    if (facts.button !== 2) {
        return { handle: false, reason: "not-right-button" };
    }
    if (facts.inEditable) {
        return { handle: false, reason: "editable" };
    }
    if (facts.inCustomMenuTarget) {
        return { handle: false, reason: "custom-menu" };
    }
    if (facts.onScrollbar) {
        return { handle: false, reason: "scrollbar" };
    }
    if (facts.menuJustShown) {
        return { handle: false, reason: "menu-request" };
    }
    if (!facts.canGoBack) {
        return { handle: false, reason: "no-history" };
    }
    return { handle: true, reason: "handled" };
}

/**
 * 目标元素是否落在「不接管右键」的容器里（自定义菜单 / 弹窗 / 面板）。
 *
 * 只走 `closest`：命中最近的一个祖先即可，不需要逐级判断。
 */
export function isInsideExcludedTarget(target: Element | null): boolean {
    if (!target || typeof target.closest !== "function") {
        return false;
    }
    return Boolean(target.closest(EXCLUDED_CLOSEST_SELECTOR));
}

/**
 * 目标元素是否在可编辑区域（含任意祖先）内。
 *
 * 用 `isContentEditable` 而不是读 `contenteditable` 属性：
 * 嵌套 `contenteditable="false"` 时浏览器会算准，属性判断会误伤。
 */
export function isInsideEditable(target: Element | null): boolean {
    let node: Element | null = target;
    while (node) {
        const tagName = node.tagName;
        if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
            return true;
        }
        if ((node as HTMLElement).isContentEditable) {
            return true;
        }
        node = node.parentElement;
    }
    return false;
}

/**
 * 判断某一点是否落在某个元素的**滚动条带**里。
 *
 * Chromium 的 `clientWidth / clientHeight` 已排除滚动条，所以
 * 「内容盒右边界（/ 下边界）之外、元素矩形之内」就是滚动条带。
 * 逐级向上检查，覆盖「窗口根滚动条」和「内容区自带的滚动容器」两种。
 */
export function isScrollbarHit(
    target: Element | null,
    clientX: number,
    clientY: number,
): boolean {
    let node: Element | null = target;
    while (node) {
        if (isPointOnScrollbarBand(node, clientX, clientY)) {
            return true;
        }
        node = node.parentElement;
    }
    return false;
}

function isPointOnScrollbarBand(node: Element, clientX: number, clientY: number): boolean {
    const el = node as HTMLElement;
    if (typeof el.getBoundingClientRect !== "function") {
        return false;
    }
    const rect = el.getBoundingClientRect();
    if (
        clientX < rect.left ||
        clientX >= rect.right ||
        clientY < rect.top ||
        clientY >= rect.bottom
    ) {
        return false;
    }

    const view = el.ownerDocument?.defaultView ?? null;
    const style = view?.getComputedStyle ? view.getComputedStyle(el) : null;
    const borderLeft = style ? Number.parseFloat(style.borderLeftWidth) || 0 : 0;
    const borderTop = style ? Number.parseFloat(style.borderTopWidth) || 0 : 0;

    const contentRight = rect.left + borderLeft + el.clientWidth;
    const contentBottom = rect.top + borderTop + el.clientHeight;

    const verticalScrollable = el.scrollHeight > el.clientHeight + 1;
    const horizontalScrollable = el.scrollWidth > el.clientWidth + 1;

    if (verticalScrollable && clientX > contentRight) {
        return true;
    }
    if (horizontalScrollable && clientY > contentBottom) {
        return true;
    }
    return false;
}

/**
 * 采集一次 `contextmenu` 事件的全部事实并给出判定。
 *
 * @param event 原生 `contextmenu` 事件（必须挂在冒泡阶段才能拿到业务 handler 的结果）
 * @param canGoBack 当前路由是否还有上一页
 * @param now 当前时刻（单测可注入）
 */
export function shouldHandleContextMenu(
    event: MouseEvent,
    canGoBack: boolean,
    now: number = Date.now(),
): boolean {
    const rawTarget = event.target as Element | Document | null;
    const target =
        rawTarget && typeof (rawTarget as Element).closest === "function"
            ? (rawTarget as Element)
            : (rawTarget as Document | null)?.documentElement ?? null;

    return decideRightClickBack({
        defaultPrevented: event.defaultPrevented,
        button: event.button,
        inEditable: isInsideEditable(target),
        onScrollbar: isScrollbarHit(target, event.clientX, event.clientY),
        inCustomMenuTarget: isInsideExcludedTarget(target),
        menuJustShown: isMenuRequestJustShown(event.clientX, event.clientY, now),
        canGoBack,
    }).handle;
}
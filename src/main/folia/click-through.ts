/**
 * @file main/folia/click-through.ts
 * @description
 * 鼠标穿透（桌面壁纸模式）的**纯判定逻辑**。
 *
 * ## 为什么判定放在主进程
 *
 * `setIgnoreMouseEvents(true)` 之后窗口不再接收鼠标，必须留一条「把窗口收回来」的路。
 * 旧实现（`mode-view.tsx`）是在渲染层监听 `mousemove`，发现光标进入顶部热区就临时把
 * 穿透关掉。它有两个硬伤：
 *
 * 1. **点完按钮就自己关掉**：开启穿透的那颗按钮本身就在顶部 56px 热区里。开启后的
 *    第一次 `mousemove` 必然判定「光标在热区」→ 立刻发一次 `clickThrough(false)`。
 *    用户看到的就是「点穿透没有任何效果」（窗口仍吃鼠标，顶栏也没隐藏）。
 * 2. **`{ forward: true }` 的 mousemove 转发不可靠**：最大化 / 无边框透明窗 / 指针停在
 *    `<webview>` 客层上时都可能收不到，一旦收不到就再也回不来（窗口彻底点不动）。
 *
 * 所以采样改成主进程的 `screen.getCursorScreenPoint()`（默认 80ms 一次），和
 * `win.getBounds()` 做几何比较 —— 与网页事件、客层焦点都无关。本文件只放**纯函数**
 * （刻意不 import electron），轮询与 IPC 在 `now-playing.ts` 里。
 */

/** 顶部热区高度（px，DIP）：光标进入窗口顶部这一条就把穿透临时关掉 */
export const CLICK_THROUGH_HOTSPOT_HEIGHT = 56;

/** 主进程采样光标位置的间隔（ms）：80ms ≈ 12.5Hz，跟手且几乎不耗 CPU */
export const CLICK_THROUGH_POLL_INTERVAL_MS = 80;

/** 连续停在热区里多久才真正收回窗口（ms）：防止光标只是擦过顶边就把顶栏拽出来 */
export const CLICK_THROUGH_DWELL_MS = 200;

/** 屏幕坐标里的一个点（`screen.getCursorScreenPoint()` 的返回值形状） */
export interface IClickThroughPoint {
    x: number;
    y: number;
}

/** 窗口包围盒（`BrowserWindow.getBounds()` 的返回值形状，DIP 屏幕坐标） */
export interface IClickThroughBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * 判断光标是否落在「顶部热区」里。
 *
 * 取**整个窗口宽度**而不是只取右侧按钮那一截：左上角那块是 Folia 自己的悬浮返回
 * 按钮（120×120 热区），穿透状态下同样需要能点回来。
 *
 * 只比较顶部一条，宽度/高度非法（窗口还没布局好、已最小化到 0）时一律视为不在热区 ——
 * 那种情况下让窗口保持穿透才是安全的（反正在穿透态下本来也点不到东西）。
 *
 * @param point 光标屏幕坐标
 * @param bounds 窗口包围盒
 * @returns 是否在顶部热区内
 */
export function isPointInHotspot(point: IClickThroughPoint, bounds: IClickThroughBounds): boolean {
    if (!(bounds.width > 0) || !(bounds.height > 0)) {
        return false;
    }
    const insideX = point.x >= bounds.x && point.x < bounds.x + bounds.width;
    const insideTop = point.y >= bounds.y && point.y < bounds.y + CLICK_THROUGH_HOTSPOT_HEIGHT;
    return insideX && insideTop;
}

/** 一次穿透会话的采样状态 */
export interface IClickThroughProbeState {
    /**
     * 本次穿透期间光标是否**离开过**热区。
     *
     * 没离开过就不认热区：刚点亮穿透时指针正压在按钮上（按钮就在热区里），
     * 这时候如果认热区就会「开一下马上又关掉」—— 这正是原来那条「点了没反应」。
     */
    armed: boolean;
    /** 光标连续停留在热区里的起点（`null` = 当前不在热区） */
    hoverSince: number | null;
    /** 是否已把窗口交还给网页（`true` = 现在能点） */
    released: boolean;
}

/** 采样结论 */
export interface IClickThroughProbeOutcome {
    /** 下一个采样状态（下一次采样时原样传回来） */
    state: IClickThroughProbeState;
    /** 这一刻是否应该让鼠标穿过窗口 */
    ignoreMouse: boolean;
}

/** 穿透刚打开时的初始状态 */
export const INITIAL_CLICK_THROUGH_PROBE_STATE: IClickThroughProbeState = {
    armed: false,
    hoverSince: null,
    released: false,
};

/**
 * 推进一次采样，得到「窗口是否继续穿透」。
 *
 * 规则（从上到下短路）：
 * 1. 光标不在热区 → 立刻回到穿透态，并**武装**热区（以后进热区就有效了）；
 * 2. 光标在热区但本次会话还没武装过（就是刚点开按钮那一下）→ 保持穿透，不认这次；
 * 3. 光标在热区、已武装 → 连续停留满 {@link CLICK_THROUGH_DWELL_MS} 才收回窗口
 *    （收回 = `ignoreMouse: false`），不足则继续穿透。
 *
 * @param previous 上一次的采样状态
 * @param inHotspot 这一次光标是否在顶部热区
 * @param now 当前时间戳（ms，`Date.now()` 口径；单测可注入）
 * @returns 下一个状态与此刻是否穿透
 */
export function nextClickThroughProbe(
    previous: IClickThroughProbeState,
    inHotspot: boolean,
    now: number,
): IClickThroughProbeOutcome {
    if (!inHotspot) {
        return {
            state: { armed: true, hoverSince: null, released: false },
            ignoreMouse: true,
        };
    }

    if (!previous.armed) {
        return {
            state: { armed: false, hoverSince: null, released: false },
            ignoreMouse: true,
        };
    }

    const hoverSince = previous.hoverSince ?? now;
    const released = now - hoverSince >= CLICK_THROUGH_DWELL_MS;
    return {
        state: { armed: true, hoverSince, released },
        ignoreMouse: !released,
    };
}
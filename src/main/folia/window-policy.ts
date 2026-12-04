/**
 * @file main/folia/window-policy.ts
 * @description
 * Folia 独立窗口的**纯逻辑**：默认尺寸计算、「刷歌还原后再取尺寸」的编排、
 * 以及「单例 / focus」决策。
 *
 * ## 硬口径：照抄，不换算、不夹取
 *
 * 用户原话是「默认直接将 Folia 的页面大小和主页的 UI 大小一致」，
 * 即 `new BrowserWindow({ width, height })` 必须拿到主窗口 `getSize()` 的
 * **原值**。任何 `Math.min(workArea)` / `Math.max(minSize)` 都会在高 DPI、
 * 副屏、窗口跨屏、主窗口比屏幕大这些真实场景下改掉尺寸 ——
 * 1080p@150% 的工作区只有 1280×688，主窗口 1050×700 会被夹成 1050×688。
 *
 * 所以本模块对**合法输入（正有限数）只做整数化，然后原样返回**；
 * 只有 0 / 负数 / NaN / ±Infinity 这类异常值才回落默认 1050×700。
 * 屏幕工作区、显示器信息一概不参与尺寸计算（接口里连字段都不留）。
 *
 * ⚠️ **有意的取舍**：主窗口比屏幕大（或已被拖出屏幕）时，Folia 窗口同样会
 * 超出屏幕 —— 这正是主窗口当下的行为，也是「一致」的字面要求，属于刻意保留，
 * 不是 bug，不要「顺手优化」成夹回工作区。
 *
 * ## Known Issue：高 DPI 下 1–2px 取整差（Electron 固有，非本模块 bug）
 *
 * QA 用独立 Electron 探针实测：125% DPI 下主窗口名义请求 1050×700
 * → `getSize()` = 1051×701；再把 1051×701 作为新窗口的创建参数
 * → `getSize()` = 1052×703（Δ +1 / +2），事后 `setSize()` 也校准不回来。
 * 这是 Chromium/Electron 在 DPI 缩放下的窗口尺寸取整：**同一个名义请求**
 * 才会得到相同结果，而「名义请求」在用户 resize 后只存在于 300ms debounce
 * 的 `private.mainWindowSize` 配置里、最大化时又是个旧值 —— 改用它反而会
 * 破坏「打开瞬间一致」这个更硬的要求，还会引入配置竞态。
 * 真实 App 主窗 1720×928（1.25 倍为整数）实测两窗完全相等。
 *
 * 结论：**不做校准**。1–2px 视觉可忽略，且纯 JS 层补偿不了 Electron 的取整
 * （`setSize()` 都拉不回来）。若将来要处理，应在 Electron 层用同一份名义尺寸
 * 建窗，而不是在本模块补差值 —— 那样只会引入抖动。
 *
 * ## 为什么这一层不 import electron
 *
 * 尺寸口径（照抄 / 非法值兜底）、刷歌还原顺序、重复点 F 是否覆盖尺寸，
 * 都跟具体 BrowserWindow 无关。抽成纯函数后可以在 `node --test` 里离线验证，
 * `window.ts` 只负责把 Electron 的 `getSize()` / `isMaximized()` /
 * `exitShuffleMode()` 包成回调传进来 —— 判定口径与实例读取彻底解耦。
 */

/** Folia 独立窗口 IPC 通道（preload 里逐字复制，不跨进程 import） */
export const FOLIA_WINDOW_IPC_CHANNELS = {
    open: "@main/folia/open-window",
    close: "@main/folia/close-window",
    toggleFullscreen: "@main/folia/toggle-fullscreen",
} as const;

/**
 * 兜底尺寸：与主窗口 `createMainWindow()` 的默认值一致。
 *
 * 只在主窗口不存在 / 已销毁 / `getSize()` 返回异常值时用，
 * 保证「点 F 至少能开出一个正常比例的窗」。合法输入永远不会被它替换。
 */
export const FOLIA_WINDOW_DEFAULT_SIZE = { width: 1050, height: 700 } as const;

/**
 * 独立窗口**用户可拖动**的最小尺寸（只传给 BrowserWindow 的 minWidth/minHeight）。
 *
 * ⚠️ 它**不参与默认尺寸计算**：合法输入一律原样返回，不受这个下限约束
 * （连 100×100 这种小于下限的合法值也照抄）。
 * 主窗口自身 `minWidth: 1050 / minHeight: 700`，所以正常路径下它永远不生效；
 * 保留它只是让用户手动缩小 Folia 窗口时工具条仍排得开。
 */
export const FOLIA_WINDOW_MIN_SIZE = { width: 640, height: 480 } as const;

/** 计算后的 Folia 窗口尺寸 */
export interface IFoliaWindowSize {
    width: number;
    height: number;
    /** 主窗口是否最大化：是则新窗口创建后也 `maximize()` */
    maximized: boolean;
}

/**
 * 尺寸计算的输入（只来自主窗口当前状态）。
 *
 * 刻意**没有** workArea / display / minSize 字段：一旦留了，就一定会有人
 * 忍不住拿它去夹尺寸，而「一致」的要求不允许任何夹取。
 */
export interface IFoliaWindowSizeInput {
    width: number;
    height: number;
    maximized: boolean;
}

/**
 * 是否为可用的正数尺寸。
 *
 * `getSize()` 理论上只返回正整数，但最大化切屏、DPI 变更、窗口销毁竞态下
 * 可能读到 0 / NaN；Electron 的 `new BrowserWindow` 拿到这些值会直接抛或建出怪窗。
 *
 * @param value 待判定的尺寸
 * @returns 可用返回 `true`
 */
function isPositiveFinite(value: number): boolean {
    return Number.isFinite(value) && value > 0;
}

/**
 * 由主窗口当前尺寸算出 Folia 独立窗口的默认尺寸。
 *
 * 核心口径：**照抄主窗口 `getSize()`** —— 合法值只整数化、原样返回，
 * 不换算 DPI、不夹取工作区、不套最小尺寸；非法值才回落默认 1050×700。
 * 最大化时 `getSize()` 已经是最大化后的尺寸，这里再保留 `maximized`
 * 让新窗口也走 `maximize()`，双保险。
 *
 * @param input 主窗口尺寸与最大化状态
 * @returns 整数尺寸；合法输入严格等于输入宽高
 */
export function computeFoliaWindowSize(input: IFoliaWindowSizeInput): IFoliaWindowSize {
    const width = isPositiveFinite(input.width)
        ? Math.round(input.width)
        : FOLIA_WINDOW_DEFAULT_SIZE.width;
    const height = isPositiveFinite(input.height)
        ? Math.round(input.height)
        : FOLIA_WINDOW_DEFAULT_SIZE.height;

    return {
        width,
        height,
        maximized: Boolean(input.maximized),
    };
}

/** 主窗口尺寸来源（由 `window.ts` 用真实 Electron 实例填好） */
export interface IFoliaWindowSizeSource {
    /** 读取主窗口当前尺寸；**必须**在刷歌还原完成后才被调用 */
    readSize: () => { width: number; height: number; maximized: boolean };
    /** 当前是否处于刷歌竖屏模式 */
    isShuffleMode: () => boolean;
    /** 退出刷歌模式；`await` 完成后窗口尺寸才恢复成横屏原值 */
    exitShuffleMode: () => Promise<unknown>;
}

/**
 * 解析 Folia 窗口默认尺寸（含刷歌还原编排）。
 *
 * ⚠️ 顺序是硬要求：刷歌模式下主窗口是 640×960 竖屏，若先 `readSize()` 再还原，
 * Folia 窗口就会被建成竖条。`exitShuffleMode()` 的 Promise 要等窗口变形动画跑完
 * 才 resolve，所以这里必须 `await` 之后再读尺寸。
 *
 * ## 谁真正保证顺序（不要过度断言）
 *
 * **渲染层**的刷歌 F 入口先 `await stopShuffleMode()` 再请求开窗，这才是顺序的
 * 真正保证（已真机验证）。这里再判一次 `isShuffleMode()` 只覆盖「还原**尚未开始**」
 * 的情形：`shuffle-window.ts` 的 `exitShuffleMode()` 在动画开始前就把 snapshot
 * 清空，动画途中 `isShuffleMode()` 已是 false —— 那时本函数不会 await 任何东西，
 * 若恰在动画途中开窗会读到中间帧尺寸。
 *
 * 当前不存在这种时机（托盘 / 快捷键都没有 F 入口，只有刷歌页那一个入口），
 * 所以不改 `exitShuffleMode()` 的核心语义去补这个洞：那会牵动 resize 持久化、
 * 比例锁等既有行为，风险远大于收益。将来若要加这类入口，调用方必须自己
 * 等还原 Promise 结束再来调 open IPC。
 *
 * @param source 尺寸来源回调
 * @returns 计算后的默认尺寸
 */
export async function resolveFoliaWindowSizeFrom(
    source: IFoliaWindowSizeSource,
): Promise<IFoliaWindowSize> {
    if (source.isShuffleMode()) {
        await source.exitShuffleMode();
    }
    const { width, height, maximized } = source.readSize();
    return computeFoliaWindowSize({ width, height, maximized });
}

/** 打开 Folia 窗口时对已有窗口应做的动作 */
export type FoliaWindowAction = "create" | "restore" | "focus" | "show";

/** 已有 Folia 窗口的可观测状态（从 BrowserWindow 上摘下来的快照） */
export interface IFoliaWindowState {
    destroyed: boolean;
    minimized: boolean;
    visible: boolean;
}

/**
 * 单例决策：重复点 F 只 focus 已有窗口，不开第二个。
 *
 * @param existing 已有窗口状态；`null` 表示从未打开过
 * @returns 应执行的动作
 */
export function resolveFoliaWindowAction(
    existing: IFoliaWindowState | null,
): FoliaWindowAction {
    if (!existing || existing.destroyed) {
        return "create";
    }
    if (existing.minimized) {
        return "restore";
    }
    if (existing.visible) {
        return "focus";
    }
    return "show";
}

/**
 * 是否应该把「主窗口当前尺寸」应用到 Folia 窗口。
 *
 * 只有新建时才应用：用户手动调过 Folia 窗口大小之后，再点 F 走的是
 * restore / focus / show，**绝不能**把窗口改回主窗口尺寸。
 *
 * @param action 单例决策结果
 * @returns 是否应用默认尺寸
 */
export function shouldApplyDefaultSize(action: FoliaWindowAction): boolean {
    return action === "create";
}

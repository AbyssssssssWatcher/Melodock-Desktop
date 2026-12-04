/**
 * @file main/window-fullscreen.ts
 * @description 主窗口「真全屏 ↔ 窗口」的**状态机**（不 import electron，可离线单测）。
 *
 * ## 为什么不能靠 `win.isFullScreen()` 决定下一次点击做什么
 *
 * 「全屏按钮点第二次没反应」的根因就在这里：
 *
 * 1. Windows 上 `setFullScreen(true/false)` 是**异步**的，状态切换要等窗口过渡完成；
 * 2. 透明窗口（`transparent: true`）更糟 —— 真机实测（Electron 25.3 / Windows 11 125%）
 *    进入全屏后 `getBounds()` 已经是整屏，但 `isFullScreen()` **仍返回 `false`**。
 *
 * 旧实现 `win.setFullScreen(!win.isFullScreen())` 在窗口正处全屏、而 `isFullScreen()`
 * 报 `false` 时，第二次点击算出来还是「进入全屏」→ 又一次 `setFullScreen(true)`，
 * 界面上就是「点了没反应、回不到小窗」。
 *
 * ## 现在的口径
 *
 * 用本模块自己维护的「进入前快照」当唯一真相：
 *
 * - 还没有快照 = 当前不在（本次会话的）全屏 → 记下 `getBounds()` + `isMaximized()`，进全屏；
 * - 已有快照 = 用户点的这一下就是要退出 → 退出全屏，并**把窗口还原成进入前的几何**。
 *
 * 还原只靠 `setFullScreen(false)` 是不够的：Windows 会把它还原成「进入全屏前的状态」，
 * 如果进入前是最大化，退出来还是最大化 —— 视觉上就是「还占着整屏」。所以退出后还要
 * `unmaximize()` + `setBounds(进入前 bounds)`；进入前本来就是最大化的，则维持最大化
 * （那才是「进入前」的真实样子）。
 *
 * 还原时机必须等窗口真的离开全屏（`leave-full-screen`）：全屏状态下 `setBounds()` 会被
 * Windows 忽略。事件没来（极端情况下窗口过渡被打断）用一次超时兜底，避免状态卡死。
 */

/** 窗口矩形（与 Electron `Rectangle` 同构，单位 DIP） */
export interface IWindowBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * 本模块需要窗口具备的最小能力集。
 *
 * 只声明用得到的成员：`BrowserWindow` 天然满足它；单测里可以传一个假对象，
 * 不需要拉起 electron。
 */
export interface IFullscreenWindow {
    isDestroyed(): boolean;
    isMaximized(): boolean;
    isFullScreen(): boolean;
    getBounds(): IWindowBounds;
    setFullScreen(value: boolean): void;
    setBounds(bounds: IWindowBounds): void;
    maximize(): void;
    unmaximize(): void;
    once(event: "leave-full-screen", listener: () => void): unknown;
    /**
     * 可选：窗口尺寸是否可调整（Electron `BrowserWindow#isResizable / setResizable`）。
     *
     * 声明成可选是因为单测的假窗口可以不给；给了才会进入「进入前快照 → 退出后恢复」
     * 这条链（见 {@link IFullscreenSnapshot.resizable}）。
     */
    isResizable?(): boolean;
    setResizable?(value: boolean): void;
    /** 可选：窗口是否允许进入全屏（Electron `BrowserWindow#isFullScreenable`） */
    isFullScreenable?(): boolean;
    setFullScreenable?(value: boolean): void;
}

/** 进入全屏前的快照 */
export interface IFullscreenSnapshot {
    /** 进入前的窗口 bounds（最大化时是最大化后的矩形，与 `getBounds()` 口径一致） */
    bounds: IWindowBounds;
    /** 进入前是否最大化 */
    maximized: boolean;
    /**
     * 进入前的 `resizable` / `fullscreenable`。
     *
     * `undefined` = 窗口没提供对应 getter（或单测假窗口没实现），不参与恢复。
     * 只要记录下来了，退出时就会把这些能力位恢复成进入前的值 —— 否则若全屏期间
     * 被别的逻辑（壁纸模式、弹窗、外部插件）改掉，下一次点击就再也进不去 / 出不来。
     */
    resizable?: boolean;
    fullscreenable?: boolean;
}

export interface IFullscreenTogglerOptions {
    /**
     * 退出全屏后等待 `leave-full-screen` 的上限（毫秒）。
     *
     * 超时后按窗口态强制还原：宁可多调一次 `setBounds`，也不能让「快照没清掉 →
     * 下一次点击被当成退出」把按钮卡死。
     */
    restoreTimeoutMs?: number;
    /** 注入定时器（单测用；默认 `globalThis.setTimeout`） */
    schedule?: (callback: () => void, delayMs: number) => unknown;
}

/** 默认兜底等待：全屏过渡在慢机器上约 200~400ms，500ms 足够且不会让用户感到卡顿 */
const DEFAULT_RESTORE_TIMEOUT_MS = 500;

export interface IFullscreenToggler {
    /**
     * 切换主窗口全屏状态。
     *
     * @param win 目标窗口（可能为 `null`）
     * @returns 切换后的逻辑全屏状态；窗口不存在 / 已销毁时为 `null`
     */
    toggle(win: IFullscreenWindow | null): boolean | null;
    /**
     * **幂等**地把窗口设成指定全屏态（渲染层说「我要全屏 / 我不要全屏」时用它）。
     *
     * 与 {@link IFullscreenToggler.toggle} 的区别：`toggle` 是「点一下」语义
     * （不看参数、只看当前状态），`set` 是「设成我不要的那样」语义 —— 重复调用
     * 不改变结果。播放页的 `setMainWindowFullScreen(true/false)` 必须走这条：
     * 它每次挂载 / 卸载都会调一次，用 toggle 语义会来回翻转。
     *
     * @param win 目标窗口（可能为 `null`）
     * @param enabled 目标全屏态
     * @returns 设置后的逻辑全屏状态；窗口不存在 / 已销毁时为 `null`
     */
    set(win: IFullscreenWindow | null, enabled: boolean): boolean | null;
    /** 丢弃内部快照（窗口被重建、或调用方明确知道状态已不同步时） */
    reset(): void;
    /** 当前是否有「本次会话进入的全屏」（主要给单测 / 日志用） */
    isActive(): boolean;
}

/**
 * 创建一个全屏切换器。
 *
 * 用工厂而不是模块级单例：主进程里只建一个（{@link toggleFullscreenMainWindow} 用的那份），
 * 单测可以各建各的，互不串状态。
 */
export function createFullscreenToggler(options: IFullscreenTogglerOptions = {}): IFullscreenToggler {
    const restoreTimeoutMs = Math.max(0, options.restoreTimeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS);
    const schedule = options.schedule ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));

    /** 本次会话进入全屏前的快照；`null` = 当前不在（本会话的）全屏 */
    let snapshot: IFullscreenSnapshot | null = null;

    /**
     * 记录「进入全屏前」的窗口状态：几何 + 是否最大化 + 能力位。
     *
     * 只调一次 `getBounds()`：进入全屏后 `getBounds()` 会变成整屏矩形，
     * 快照必须是调用 `setFullScreen(true)` **之前**的那一份。
     */
    const captureSnapshot = (win: IFullscreenWindow): IFullscreenSnapshot => ({
        bounds: win.getBounds(),
        maximized: win.isMaximized(),
        resizable: win.isResizable?.(),
        fullscreenable: win.isFullScreenable?.(),
    });

    /**
     * 把窗口还原成快照里的几何与能力位。
     *
     * 只在已经离开全屏后调用：全屏状态下的 `setBounds()` 会被系统忽略。
     * `restored` 防重入 —— 事件与超时兜底可能同时到。
     */
    const restoreBounds = (win: IFullscreenWindow, restore: IFullscreenSnapshot, restored: { done: boolean }) => {
        if (restored.done || win.isDestroyed()) {
            return;
        }
        // 还在全屏（事件来得比状态早 / 过渡中）：交给 leave-full-screen 或兜底再来一次
        if (win.isFullScreen()) {
            return;
        }
        restored.done = true;

        /**
         * `fullscreenable` 先恢复：它决定「下一次点击还要不要能进全屏」。
         * 全屏期间被别的逻辑关掉的话，不恢复就是永久空操作；这里只调一次，
         * 避免每次都无谓地写窗口属性。
         */
        if (
            restore.fullscreenable !== undefined &&
            win.isFullScreenable &&
            win.setFullScreenable &&
            win.isFullScreenable() !== restore.fullscreenable
        ) {
            win.setFullScreenable(restore.fullscreenable);
        }

        if (restore.maximized) {
            /**
             * 进入前就是最大化：退出后维持最大化即可。
             * 这里**不**调 `setBounds` —— 最大化窗口的 `setBounds` 会被忽略，调了只是噪音。
             */
            if (!win.isMaximized()) {
                win.maximize();
            }
        } else {
            if (win.isMaximized()) {
                /**
                 * Windows 会把全屏退出还原成「上一次的窗口状态」：进入前若非最大化，
                 * 正常不会走到这里；但若系统把它还原成最大化（用户中途拖过窗口 / 多屏切换），
                 * 必须先取消最大化，`setBounds` 才会生效。
                 */
                win.unmaximize();
            }
            win.setBounds(restore.bounds);
        }

        /**
         * `resizable` 放在几何还原**之后**：先写 bounds 再锁尺寸，
         * 避免「进入前本来就不可调整」时 `setBounds` 被尺寸限制干扰。
         */
        if (
            restore.resizable !== undefined &&
            win.isResizable &&
            win.setResizable &&
            win.isResizable() !== restore.resizable
        ) {
            win.setResizable(restore.resizable);
        }
    };

    const exitFullscreen = (win: IFullscreenWindow, restore: IFullscreenSnapshot): void => {
        /** 事件与兜底共享同一个「已还原」标记 */
        const restored = { done: false };
        /**
         * @param force `leave-full-screen` 到达时用 `true`：那一刻窗口**确定**已经离开
         *   全屏，即使之前抢跑写过一次几何，也要按快照再对一次。
         *
         *   为什么需要它：透明窗口上 `isFullScreen()` 会撒谎（一直是 `false`），
         *   于是 `setFullScreen(false)` 之后的第一次 `apply()` 会以为「已经不在全屏」
         *   并把 `restored.done` 置真 —— 那次 `setBounds` 其实还在全屏过渡里，会被系统
         *   忽略，而真正有效的 leave 事件又因为 `done` 被跳过。结果是「窗口退出全屏后
         *   停在错误几何」（缺陷 B 的真机形态）。事件驱动这一次强制重放，代价只是
         *   一次同值的 `setBounds`。
         */
        const apply = (force = false): void => {
            if (force) {
                restored.done = false;
            }
            restoreBounds(win, restore, restored);
        };
        /**
         * 监听**先**挂上再调 `setFullScreen(false)`：Windows 上退出通常是异步的，
         * 但个别平台 / 版本会在调用栈内同步派发 `leave-full-screen` —— 后注册就会漏事件，
         * 只能等 500ms 兜底，用户会先看到「窗口已经退出、几何却还停在全屏大小」。
         * `isFullScreen()` 在透明窗口上不可信，所以不能只靠它决定要不要等事件。
         */
        win.once("leave-full-screen", () => apply(true));
        win.setFullScreen(false);
        // 已经不在全屏（或 `isFullScreen()` 报 false）：立刻尝试一次
        apply();
        // 兜底：事件没来 / 窗口在过渡中被销毁前的最后机会
        schedule(() => apply(), restoreTimeoutMs);
    };

    /**
     * 进入全屏：先把「进入前几何 + 能力位」记成快照，再真正切换。
     *
     * 快照必须在 `setFullScreen(true)` **之前**取（进入后 `getBounds()` 就是整屏了）。
     * 同时挂一个 `leave-full-screen` 监听：外部退出（Esc / 系统手势）时清掉快照，
     * 否则下一次调用会被误判成「要求退出」。
     *
     * @param win 目标窗口
     */
    const enterFullscreen = (win: IFullscreenWindow): void => {
        const entered: IFullscreenSnapshot = captureSnapshot(win);
        snapshot = entered;
        win.once("leave-full-screen", () => {
            if (snapshot === entered) {
                snapshot = null;
            }
        });
        win.setFullScreen(true);
    };

    return {
        toggle(win) {
            if (!win || win.isDestroyed()) {
                return null;
            }

            if (snapshot) {
                const restore = snapshot;
                snapshot = null;
                exitFullscreen(win, restore);
                return false;
            }

            /**
             * 外部（F11 / 系统 / 其它进程）已经进了全屏、而本模块没有快照：
             * 没记到「进入前」的几何，只能按当前普通 bounds 兜底记录，
             * 保证下一次点击能退出来，而不是再进一次。
             */
            if (win.isFullScreen()) {
                exitFullscreen(win, captureSnapshot(win));
                return false;
            }

            enterFullscreen(win);
            return true;
        },
        set(win, enabled) {
            if (!win || win.isDestroyed()) {
                return null;
            }

            if (enabled) {
                /** 已经有快照 = 本次会话已经在全屏（或正在进），重复调用不能重置快照 */
                if (snapshot) {
                    return true;
                }
                /**
                 * 外部已经在全屏（F11 / 壁纸模式）：不要再 `setFullScreen(true)` 叠一层，
                 * 但也不能丢下不管 —— 后续 `set(false)` 仍要走兜底还原。
                 */
                if (win.isFullScreen()) {
                    return true;
                }
                enterFullscreen(win);
                return true;
            }

            if (snapshot) {
                const restore = snapshot;
                snapshot = null;
                exitFullscreen(win, restore);
                return false;
            }
            /**
             * 没有快照但窗口确实在全屏（外部进入的）：用当前几何兜底还原。
             * 注意这里**必须**至少调一次 `setFullScreen(false)` —— 否则渲染层
             * 说的「退出全屏」会被静默吞掉，页面收起了、窗口还占着整屏。
             */
            if (win.isFullScreen()) {
                exitFullscreen(win, captureSnapshot(win));
                return false;
            }
            /** 本来就不是全屏：幂等空操作（播放页每次挂载都会调一次） */
            return false;
        },
        reset() {
            snapshot = null;
        },
        isActive() {
            return snapshot !== null;
        },
    };
}

/** 主进程唯一的切换器（`toggleFullscreenMainWindow` 用它） */
const mainWindowFullscreenToggler = createFullscreenToggler();

/**
 * 主窗口全屏切换（供 IPC 使用）。
 *
 * @param win 主窗口（可能为 `null`）
 * @returns 切换后的逻辑全屏状态；窗口不存在时为 `null`
 */
export function toggleMainWindowFullscreen(win: IFullscreenWindow | null): boolean | null {
    return mainWindowFullscreenToggler.toggle(win);
}

/**
 * **幂等**地设置主窗口全屏态（播放页 / 顶栏按钮用它）。
 *
 * ## 为什么不能让渲染层直接 `setFullScreen()`
 *
 * 播放页的全屏入口原来是 `@shared/utils/set-main-window-fullscreen` →
 * `BrowserWindow.setFullScreen(enabled)`。真机上这条路的**退出**是坏的：
 * 无边框 + 透明的主窗口在全屏退出时，Windows 把窗口还原成「客户区几何」，
 * 于是窗口变成 1069×649（= 1120×700 的客户区）并落到屏幕原点 (0,0) ——
 * 用户看到的就是「退出播放页后窗口回弹到最小尺寸并跑到左上角」，
 * 而且这个脏几何还会被 `writeMainWindowBounds` 落盘，重启后继续复现。
 *
 * 走本模块时退出会按**进入前的快照**精确 `setBounds` 回来，几何完全一致。
 *
 * @param win 主窗口（可能为 `null`）
 * @param enabled 目标全屏态
 * @returns 设置后的逻辑全屏状态；窗口不存在时为 `null`
 */
export function applyMainWindowFullscreen(
    win: IFullscreenWindow | null,
    enabled: boolean,
): boolean | null {
    return mainWindowFullscreenToggler.set(win, Boolean(enabled));
}

/** 丢弃主窗口全屏快照（窗口重建时调用，避免拿到过期几何） */
export function resetMainWindowFullscreen(): void {
    mainWindowFullscreenToggler.reset();
}

/**
 * 主窗口**当前是否处于本次会话进入的全屏**（读状态机，不读 `isFullScreen()`）。
 *
 * ## 为什么不能问窗口
 *
 * 本模块顶部已经写明：透明窗口（主窗口就是 `transparent: true`）进入全屏后
 * `getBounds()` 已是整屏，但 `isFullScreen()` **仍返回 `false`**。
 *
 * 窗口几何持久化（`window-manager` 的 `writeMainWindowBounds`）就吃过这个亏：
 * 用 `isFullScreen()` 当守卫，全屏中触发一次 resize 就会把「整屏 / 工作区大小」
 * 当成普通窗口尺寸落盘 —— 下次启动看起来是最大化，但 `maximized` 记的是 false，
 * 用户取消最大化也回不到原尺寸。守卫必须读**状态机**这份唯一真相。
 *
 * @returns 本次会话进入的全屏中为 true
 */
export function isMainWindowFullscreenActive(): boolean {
    return mainWindowFullscreenToggler.isActive();
}
/**
 * @file main/shuffle-window.ts
 * @description
 * 刷歌模式的**窗口变形**：进入时把主窗口变成 2:3 竖屏并锁定比例，退出时精确还原。
 *
 * ## 为什么不是「渲染层里放一个竖屏面板」
 *
 * 用户要的是**窗口本身**变成竖屏卡片（能贴到屏幕边上去、能和别的应用并排），
 * 而不是在一个 1050×700 的横窗里画一个居中的竖条 —— 后者周围全是黑边，
 * 本质还是横窗。所以走 `BrowserWindow.setSize / setAspectRatio`。
 *
 * ## 比例锁定的原理
 *
 * `setAspectRatio` 只约束**用户拖拽**（原生窗口的 sizing 流程），
 * 程序自己调 `setSize` 不受它影响 —— 这正是我们要的：
 * 「进入时程序设定 2:3」+「之后用户怎么拖都还是 2:3」。
 *
 * ## 三个必须处理的坑
 *
 * 1. **minWidth / minHeight**：主窗口创建时带 `minWidth: 1050, minHeight: 700`，
 *    比 640×960 还宽。不先放开，`setSize(640, 960)` 会被系统顶回 1050 宽，
 *    宽高比当场失守（窗口变成 1050×960，一个方的窗口）。所以进入时先
 *    `setMinimumSize` 成竖屏允许的小值，退出时**还原原始最小值**。
 * 2. **最大化状态**：最大化窗口上 `setSize` 无效，必须先 `unmaximize`；
 *    退出时如果原本是最大化，要重新 `maximize` 回去。
 * 3. **幂等**：重复点「刷歌」不能把「已保存的原始 bounds」覆盖成竖屏尺寸，
 *    否则退出时还原成竖屏，用户再也回不到桌面布局。
 * 4. **动画**：尺寸变化是逐帧插值的（见 `window-animate.ts`），所以
 *    `setAspectRatio` 必须在动画期间解锁、动画结束后再锁 —— 否则每帧的中间
 *    尺寸都会被系统按 2:3 改写；`setMinimumSize` 同理（进入时先放开，
 *    退出时等动画结束再还原）。
 */

import { BrowserWindow, ipcMain, screen } from "electron";
import logger from "@shared/logger/main";
import { computeShuffleWindowSize } from "./shuffle-size";
import {
    easeOutCubic,
    interpolateBounds,
    WINDOW_ANIM_DURATION,
    WINDOW_ANIM_ENABLED,
    WINDOW_ANIM_FRAME,
} from "./window-animate";

/** 刷歌模式的 IPC 通道（preload 里逐字复制，不要依赖跨进程 import） */
export const SHUFFLE_IPC_CHANNELS = {
    enter: "@main/window/enter-shuffle",
    exit: "@main/window/exit-shuffle",
} as const;

/**
 * 竖屏模式下的窗口最小尺寸。
 *
 * 420 × 630 也是 2:3（420 / 630 = 0.6667），用户在 `setAspectRatio` 约束下把窗口
 * 拖到最小，比例依旧成立。
 *
 * 为什么从 360×540 抬到这里：页面现在跑在**固定逻辑画布 640 × 960** 上
 * （见 `shuffle-view/index.scss` 的 `u()`），窗口 420 宽就是画布的 0.656 倍，
 * 17px 歌词缩到 11.2px —— 这已经是可读下限，再小就真的没法读了。
 */
const SHUFFLE_MIN_SIZE: ICommon.ISize = {
    width: 420,
    height: 630,
};

/** 进入刷歌模式前的窗口快照 */
interface IShuffleSnapshot {
    /** 进入前的完整 bounds（位置 + 尺寸），退出时逐字段还原 */
    bounds: Electron.Rectangle;
    /** 进入前的最小尺寸（`[width, height]`），退出时还原 */
    minimumSize: [number, number];
    /** 进入前是否处于最大化 */
    wasMaximized: boolean;
}

/** 当前快照；`null` 表示不在刷歌模式（同时充当幂等标记） */
let snapshot: IShuffleSnapshot | null = null;

/**
 * 是否正在跑 bounds 动画。
 *
 * 动画期间不接受第二次 enter / exit：两段动画会抢同一个窗口，
 * 后一段的起点是前一段的中间帧，落点算出来一定是错的；
 * 强行排队则会让用户连点两下后等 800ms。
 */
let animating = false;

/**
 * 把窗口 bounds 平滑动画到目标值。
 *
 * 动画期间 `setResizable(false)`：用户一手拖边框、程序一手 `setBounds`，
 * 窗口会抖成一团。结束后（含出错 / 窗口被销毁）必须还原，
 * 否则窗口会永久锁成不可缩放。
 *
 * @param win 目标窗口
 * @param to 终点 bounds（整数）
 */
function animateWindowBounds(
    win: BrowserWindow,
    to: Electron.Rectangle,
): Promise<void> {
    return new Promise((resolve) => {
        if (win.isDestroyed()) {
            resolve();
            return;
        }
        if (!WINDOW_ANIM_ENABLED) {
            win.setBounds(to);
            resolve();
            return;
        }

        const from = win.getBounds();
        const start = Date.now();
        const wasResizable = win.isResizable();
        animating = true;
        try {
            win.setResizable(false);
        } catch {
            // 极少数平台 / 状态下会被拒绝，不影响动画本身
        }

        const finish = () => {
            animating = false;
            if (!win.isDestroyed()) {
                try {
                    win.setResizable(wasResizable);
                } catch {
                    // 同上；窗口已经要没了，还原失败也不影响
                }
            }
            resolve();
        };

        const tick = () => {
            if (win.isDestroyed()) {
                finish();
                return;
            }
            const progress = (Date.now() - start) / WINDOW_ANIM_DURATION;
            /**
             * 最后一帧直接贴目标值：`easeOutCubic` 已经到 1，插值结果就是 to，
             * 但中途的浮点 / 取整不会让端点恰好等于 to，补这一下保证零误差。
             */
            const finished = progress >= 1;
            try {
                win.setBounds(
                    finished ? to : interpolateBounds(from, to, easeOutCubic(progress)),
                );
            } catch (error) {
                // 窗口正在销毁时 setBounds 会抛；不能让它变成未捕获异常，
                // 也不能把 resizable 永久留在 false
                logger.logError("shuffle-window", error as Error);
                finish();
                return;
            }
            if (finished) {
                finish();
            } else {
                setTimeout(tick, WINDOW_ANIM_FRAME);
            }
        };
        tick();
    });
}

/**
 * 当前是否处于刷歌（竖屏）模式。
 *
 * 主窗口的 `resize` 监听用它来**跳过尺寸持久化**：
 * 否则每次进入刷歌都会把 640×960 写进 `private.mainWindowSize`，
 * 用户在刷歌模式下直接退出 App，下次启动就是一个放不大的竖窗。
 *
 * @returns 是否在刷歌模式
 */
export function isShuffleMode(): boolean {
    return snapshot !== null;
}

/**
 * 拖窗期间临时解锁 2:3 比例。
 *
 * Electron 25 在 Windows 上对锁了 `setAspectRatio` 的窗口反复 `setBounds`
 * （JS 拖窗每 16ms 一次）会做比例校正，宽度被逐帧叠加 —— 实测 748 宽的竖窗
 * 几秒内涨到 4575 宽。拖拽开始时解锁、结束时按当前宽高重新锁上，
 * 期间只改位置不改尺寸，所以不会让窗口变形。
 *
 * @param win 主窗口
 * @returns 是否本来处于刷歌模式（`false` = 没解锁过，结束时不用恢复）
 */
export function suspendShuffleAspectRatio(win: BrowserWindow): boolean {
    if (!snapshot || win.isDestroyed()) {
        return false;
    }
    win.setAspectRatio(0);
    return true;
}

/**
 * 恢复拖窗开始时解锁的 2:3 比例。
 *
 * @param win 主窗口
 * @param suspended `suspendShuffleAspectRatio` 的返回值
 */
export function restoreShuffleAspectRatio(
    win: BrowserWindow,
    suspended: boolean,
): void {
    if (!suspended || !snapshot || win.isDestroyed()) {
        return;
    }
    const { width, height } = win.getBounds();
    if (height > 0) {
        win.setAspectRatio(width / height);
    }
}

/**
 * 进入刷歌模式：窗口变形为 2:3 竖屏并锁定比例。
 *
 * 幂等：已处于刷歌模式时直接返回 `true`，不会覆盖已保存的原始 bounds。
 *
 * @param win 主窗口
 * @returns 是否处于（进入了或本来就在）刷歌模式
 */
export async function enterShuffleMode(win: BrowserWindow): Promise<boolean> {
    if (!win || win.isDestroyed()) {
        return false;
    }
    // 动画进行中：不排队、不抢窗口，直接告诉调用方「当前是什么状态」
    if (animating) {
        return snapshot !== null;
    }
    if (snapshot) {
        return true;
    }

    const bounds = win.getBounds();
    const [minWidth, minHeight] = win.getMinimumSize();
    const wasMaximized = win.isMaximized();

    // 先存快照再动窗口：后面任何一步抛错都不会丢掉「怎么回去」的信息
    snapshot = {
        bounds,
        minimumSize: [minWidth, minHeight],
        wasMaximized,
    };

    if (wasMaximized) {
        win.unmaximize();
    }

    const display = screen.getDisplayMatching(bounds);
    const { width, height } = computeShuffleWindowSize(display.workAreaSize.height);
    /**
     * 目标位置自己算，不用 `win.center()`：居中会让窗口**瞬移**到屏幕中心，
     * 之后再从那里开始缩小 —— 看起来像「先跳一下再变形」。
     * 这段算术和 `center()` 等价，但结果可以当动画终点。
     */
    const { workArea } = display;
    const target: Electron.Rectangle = {
        x: Math.round(workArea.x + (workArea.width - width) / 2),
        y: Math.round(workArea.y + (workArea.height - height) / 2),
        width,
        height,
    };

    // ⚠️ 顺序不能换
    // 1) 不放开最小尺寸，动画途中的每一帧都会被钳回 1050 宽
    win.setMinimumSize(SHUFFLE_MIN_SIZE.width, SHUFFLE_MIN_SIZE.height);
    // 2) 动画期间必须解锁比例：否则每帧的中间尺寸都会被系统按 2:3 改写，
    //    最后走出来的是一条斜线而不是从原窗口到竖屏的直接插值
    win.setAspectRatio(0);
    // 3) 逐帧变形（内部会 setResizable(false)，结束后还原）
    await animateWindowBounds(win, target);
    // 4) 落点锁比例：之后用户拖边框就只能等比缩放
    if (!win.isDestroyed()) {
        win.setAspectRatio(width / height);
    }

    logger.logInfo(
        "[shuffle-window] 进入刷歌模式",
        `${width}x${height}，工作区高度 ${display.workAreaSize.height}，原 bounds ${JSON.stringify(bounds)}`,
    );
    return true;
}

/**
 * 退出刷歌模式：动画恢复进入前的尺寸、位置与最小尺寸，并解锁比例。
 *
 * 幂等：不在刷歌模式时直接返回 `true`。
 *
 * @param win 主窗口
 * @returns 是否已恢复正常模式
 */
export async function exitShuffleMode(win: BrowserWindow): Promise<boolean> {
    if (!win || win.isDestroyed()) {
        // 窗口没了，快照也没有意义了
        snapshot = null;
        return false;
    }
    if (animating) {
        // 退出动画进行中时 snapshot 已经清空 —— 这就是「正在恢复」，算成功
        return snapshot === null;
    }
    const saved = snapshot;
    if (!saved) {
        return true;
    }
    // 先清状态：后面的调用即使抛错，也不会让「刷歌模式」永久粘住
    snapshot = null;

    // 1) 解锁比例：帧间的中间尺寸不能被 2:3 改写
    win.setAspectRatio(0);
    // 2) 逐帧还原完整 bounds（含 x / y）
    await animateWindowBounds(win, saved.bounds);
    if (win.isDestroyed()) {
        return false;
    }
    /**
     * 3) 最小尺寸在动画**之后**还原。
     *
     * 原最小值（通常是 1050×700）比竖屏窗口大得多；动画前就设回去的话，
     * 每一帧都会被钳到 1050 宽，窗口会「一帧跳回原尺寸」，动画等于不存在。
     * 反过来，竖屏期间的最小值（420×630）比目标小，动画途中不会碍事。
     */
    win.setMinimumSize(saved.minimumSize[0], saved.minimumSize[1]);
    // 4) 原本最大化的，重新最大化
    if (saved.wasMaximized) {
        win.maximize();
    }

    logger.logInfo(
        "[shuffle-window] 退出刷歌模式",
        `恢复 bounds ${JSON.stringify(saved.bounds)}，最大化 ${saved.wasMaximized}`,
    );
    return true;
}

/**
 * 注册刷歌窗口的 IPC。
 *
 * 通道走 `invoke / handle`（而不是 `send`）：渲染进程要能知道「到底有没有变形成功」，
 * 失败时页面可以退回普通布局，而不是留一个 2:3 的空窗。
 *
 * @param getMainWindow 取主窗口（注入而不是直接 import window-manager，避免循环依赖）
 */
export function setupShuffleWindowIpc(getMainWindow: () => BrowserWindow | null): void {
    ipcMain.handle(SHUFFLE_IPC_CHANNELS.enter, async () => {
        const win = getMainWindow();
        if (!win) {
            logger.logError("shuffle-window", new Error("主窗口不存在，无法进入刷歌模式"));
            return false;
        }
        try {
            return await enterShuffleMode(win);
        } catch (error) {
            logger.logError("shuffle-window", error as Error);
            return false;
        }
    });

    ipcMain.handle(SHUFFLE_IPC_CHANNELS.exit, async () => {
        const win = getMainWindow();
        if (!win) {
            return false;
        }
        try {
            return await exitShuffleMode(win);
        } catch (error) {
            logger.logError("shuffle-window", error as Error);
            return false;
        }
    });

    logger.logInfo("[shuffle-window] IPC 已注册");
}

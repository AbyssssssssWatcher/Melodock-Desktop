/**
 * @file main/__tests__/window-fullscreen.test.ts
 * @description 主窗口全屏切换状态机的单测（`src/main/window-fullscreen.ts`）。
 *
 * 守的是「F 顶栏全屏按钮点第二次没反应」这个真实 bug：
 *
 * 1. **不能用 `isFullScreen()` 当判断依据** —— Windows 上 `setFullScreen` 是异步的，
 *    透明窗口更是进入全屏后 `isFullScreen()` 仍返回 `false`；用旧实现
 *    `setFullScreen(!isFullScreen())` 时第二下会再「进入全屏」，界面上就是没反应。
 * 2. **退出后要还原成进入前的几何** —— 只 `setFullScreen(false)` 时 Windows 会还原成
 *    「进入前的状态」，进入前若被系统还原成最大化，用户看到的是「还占着整屏」。
 *
 * 运行：`npx tsx --test src/main/__tests__/window-fullscreen.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    createFullscreenToggler,
    type IFullscreenWindow,
    type IWindowBounds,
} from "../window-fullscreen";

/** 进入全屏前 / 退出后的目标几何（避免用屏幕真实尺寸，单测与机器无关） */
const NORMAL_BOUNDS: IWindowBounds = { x: 600, y: 300, width: 1300, height: 900 };

/** 模拟最大化后的窗口矩形（Windows 会把窗口向外撑出一点） */
const MAXIMIZED_BOUNDS: IWindowBounds = { x: -8, y: -8, width: 3088, height: 1696 };

/**
 * 假窗口：只实现 {@link IFullscreenWindow} 用到的成员。
 *
 * - `isFullScreenLie` 为真时，`isFullScreen()` 永远返回 `false`（真机透明窗口的行为）；
 * - `asyncExit` 为真时，`setFullScreen(false)` 不会立刻生效，要 `flushLeave()` 才落地。
 */
class FakeWindow implements IFullscreenWindow {
    bounds: IWindowBounds;
    maximized: boolean;
    fullScreen = false;
    destroyed = false;
    /** 透明窗口上 `isFullScreen()` 恒为 false 的真机行为 */
    isFullScreenLie = false;
    /** 退出全屏是否异步（Windows 真实行为） */
    asyncExit = false;
    /** 记录还原时写入的 bounds（没写过为 null） */
    appliedBounds: IWindowBounds | null = null;
    /** `setBounds` 调用次数（断言「最大化时不要多写」用） */
    setBoundsCalls = 0;
    /** 窗口能力位：全屏期间被别的逻辑改过后，退出时必须恢复 */
    resizable = true;
    fullscreenable = true;
    leftListeners: Array<() => void> = [];

    constructor(bounds: IWindowBounds, maximized = false) {
        this.bounds = { ...bounds };
        this.maximized = maximized;
    }

    isDestroyed(): boolean {
        return this.destroyed;
    }

    isMaximized(): boolean {
        return this.maximized;
    }

    isFullScreen(): boolean {
        return this.isFullScreenLie ? false : this.fullScreen;
    }

    getBounds(): IWindowBounds {
        return { ...this.bounds };
    }

    setFullScreen(value: boolean): void {
        if (value) {
            this.fullScreen = true;
            return;
        }
        if (this.asyncExit) {
            // 真实 Windows：退出要等过渡完成，期间仍处于全屏
            return;
        }
        this.fullScreen = false;
        this.flushLeave();
    }

    setBounds(bounds: IWindowBounds): void {
        this.appliedBounds = { ...bounds };
        this.setBoundsCalls += 1;
        this.bounds = { ...bounds };
        this.maximized = false;
    }

    maximize(): void {
        this.maximized = true;
        this.bounds = { ...MAXIMIZED_BOUNDS };
    }

    unmaximize(): void {
        this.maximized = false;
    }

    isResizable(): boolean {
        return this.resizable;
    }

    setResizable(value: boolean): void {
        this.resizable = value;
    }

    isFullScreenable(): boolean {
        return this.fullscreenable;
    }

    setFullScreenable(value: boolean): void {
        this.fullscreenable = value;
    }

    once(event: "leave-full-screen", listener: () => void): unknown {
        if (event === "leave-full-screen") {
            this.leftListeners.push(listener);
        }
        return this;
    }

    /** 触发 leave-full-screen（模拟过渡结束 / 外部 Esc 退出） */
    flushLeave(): void {
        this.fullScreen = false;
        const listeners = this.leftListeners;
        this.leftListeners = [];
        for (const listener of listeners) {
            listener();
        }
    }

    /** 模拟「外部退出全屏」（Esc / 系统快捷键） */
    simulateExternalExit(): void {
        this.flushLeave();
    }
}

/** 建一个不落真实定时器的切换器（兜底定时器由用例自己决定要不要触发） */
function makeToggler() {
    return createFullscreenToggler({ schedule: () => undefined, restoreTimeoutMs: 0 });
}

test("第一次点击：记录进入前 bounds 并进入全屏", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    const entered = toggler.toggle(win);

    assert.equal(entered, true);
    assert.equal(win.fullScreen, true);
    assert.equal(toggler.isActive(), true);
});

test("第二次点击：退出全屏并精确还原进入前的 bounds（isFullScreen 报 false 也一样）", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);
    /** 透明窗口：进入全屏后 `isFullScreen()` 仍返回 false —— 旧实现就是被它坑的 */
    win.isFullScreenLie = true;

    toggler.toggle(win);
    assert.equal(win.fullScreen, true, "第一次点击必须真的进全屏");

    const exited = toggler.toggle(win);

    assert.equal(exited, false);
    assert.equal(win.fullScreen, false, "第二次点击必须退出全屏");
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS, "退出后必须还原成进入前的 bounds");
    assert.equal(toggler.isActive(), false);
});

test("进入前是最大化：退出后保持最大化，不写 setBounds", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(MAXIMIZED_BOUNDS, true);

    toggler.toggle(win);
    toggler.toggle(win);

    assert.equal(win.maximized, true, "进入前最大化就应该回到最大化");
    assert.equal(win.setBoundsCalls, 0, "最大化时 setBounds 会被系统忽略，不该调用");
    assert.deepEqual(win.getBounds(), MAXIMIZED_BOUNDS, "最大化矩形与进入前一致");
});

test("Windows 把退出还原成最大化：先取消最大化再 setBounds", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    toggler.toggle(win);
    /**
     * 模拟真机行为：退出全屏后窗口停在最大化（旧实现「停在全屏大小」的观感来源）。
     * 这里直接改状态，再点第二次会走「退出 → apply」。
     */
    win.maximized = true;
    win.bounds = { ...MAXIMIZED_BOUNDS };
    toggler.toggle(win);

    assert.equal(win.maximized, false);
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS);
});

test("退出全屏是异步的：还原发生在 leave-full-screen 之后", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);
    win.asyncExit = true;

    toggler.toggle(win);
    toggler.toggle(win);

    assert.equal(win.appliedBounds, null, "还在全屏过渡中，不能提前 setBounds（会被系统忽略）");

    win.flushLeave();
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS);
});

test("外部先退出全屏（Esc）：下一次点击是「进入」而不是「退出」", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    toggler.toggle(win);
    win.simulateExternalExit();
    assert.equal(toggler.isActive(), false, "外部退出后快照必须清掉");

    const enteredAgain = toggler.toggle(win);

    assert.equal(enteredAgain, true);
    assert.equal(win.fullScreen, true);
});

test("窗口已销毁：返回 null 且不抛错", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);
    win.destroyed = true;

    assert.equal(toggler.toggle(win), null);
    assert.equal(toggler.toggle(null), null);
    assert.equal(win.fullScreen, false);
});

test("reset() 丢弃快照（窗口重建后用）", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    toggler.toggle(win);
    toggler.reset();

    assert.equal(toggler.isActive(), false);
    /** 窗口重建：新窗口不在全屏，第一下应当是进入全屏 */
    const recreated = new FakeWindow(NORMAL_BOUNDS);
    assert.equal(toggler.toggle(recreated), true);
});

test("全屏期间被改过的 resizable / fullscreenable：退出后恢复成进入前的值", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    toggler.toggle(win);
    /**
     * 模拟全屏期间被别的逻辑改掉（壁纸模式 / 弹窗 / 外部插件都可能这么干）。
     * 不恢复的话，`fullscreenable = false` 会让下一次点击「进全屏」变成永久空操作。
     */
    win.setResizable(false);
    win.setFullScreenable(false);

    toggler.toggle(win);

    assert.equal(win.isResizable(), true, "resizable 必须恢复到进入前的 true");
    assert.equal(win.isFullScreenable(), true, "fullscreenable 必须恢复到进入前的 true");
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS, "能力位恢复不能影响几何还原");
});

test("进入前本来就不可调整 / 不可全屏：退出后保持原值，不被改成 true", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);
    win.setResizable(false);
    win.setFullScreenable(false);

    toggler.toggle(win);
    toggler.toggle(win);

    assert.equal(win.isResizable(), false);
    assert.equal(win.isFullScreenable(), false);
});

// ---------------------------------------------------------------------------
// set()：「设成我想要的样子」语义（播放页 / 顶栏走这条）
//
// 原来的播放页直接 `BrowserWindow.setFullScreen(false)`，真机上退出后窗口被 Windows
// 还原成客户区几何（1120×700 → 1069×649 @ (0,0)），并落盘复现。set() 让退出走
// 快照还原，几何与进入前完全一致。
// ---------------------------------------------------------------------------

test("set(true) 后再 set(true)：不重复重置快照，仍能精确还原（播放页重复挂载）", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    assert.equal(toggler.set(win, true), true);
    assert.equal(toggler.set(win, true), true, "幂等：第二次进入不应改变结果");
    assert.equal(win.fullScreen, true);

    assert.equal(toggler.set(win, false), false);
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS, "退出后必须回到进入前的完整几何");
    assert.equal(toggler.isActive(), false);
});

test("set(false)：本来不是全屏时是空操作（播放页每次挂载都会调）", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    assert.equal(toggler.set(win, false), false);
    assert.equal(win.fullScreen, false);
    assert.equal(win.setBoundsCalls, 0, "没有进入过全屏就不该动几何");
});

test("set(false)：外部进入的全屏（没有快照）也必须真的退出去", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);
    win.fullScreen = true;

    assert.equal(toggler.set(win, false), false);
    assert.equal(win.fullScreen, false);
});

test("set(true) → 外部退出（Esc）→ set(false)：不抛错、不重复 setBounds", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    toggler.set(win, true);
    win.simulateExternalExit();
    assert.equal(toggler.isActive(), false, "外部退出后快照必须清掉");

    const before = win.setBoundsCalls;
    assert.equal(toggler.set(win, false), false);
    assert.equal(win.setBoundsCalls, before, "已经退出全屏，不能再写一次几何");
});

test("set() 与 toggle() 共用同一份快照：混用时不会互相打架", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);

    /** 顶栏按钮（toggle）进全屏，播放页（set false）退出——反过来也一样 */
    toggler.toggle(win);
    assert.equal(toggler.set(win, false), false);
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS);
    assert.equal(toggler.isActive(), false);

    win.appliedBounds = null;
    toggler.set(win, true);
    assert.equal(toggler.toggle(win), false);
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS);
});

test("set()：窗口已销毁时返回 null 且不抛错", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);
    win.destroyed = true;

    assert.equal(toggler.set(win, true), null);
    assert.equal(toggler.set(null, false), null);
});

test("透明窗口 isFullScreen() 撒谎时：leave-full-screen 到达后仍按快照还原最终几何", () => {
    const toggler = makeToggler();
    const win = new FakeWindow(NORMAL_BOUNDS);
    /** 真机行为：透明窗口 `isFullScreen()` 恒为 false，且退出全屏是异步的 */
    win.isFullScreenLie = true;
    win.asyncExit = true;

    toggler.set(win, true);
    toggler.set(win, false);

    /**
     * 抢跑的那次 `apply()` 会以为「已经不在全屏」并写一次几何（那时还在过渡中，
     * 系统会忽略它）。随后 Windows 把窗口还原成客户区几何 —— 就是真机上
     * 那条 `1069×649 @ (0,0)` 脏记录的来源。
     */
    win.bounds = { x: 0, y: 0, width: 1069, height: 649 };

    win.flushLeave();

    assert.deepEqual(win.getBounds(), NORMAL_BOUNDS, "离开全屏后必须按快照还原成进入前的完整几何");
    assert.deepEqual(win.appliedBounds, NORMAL_BOUNDS);
});
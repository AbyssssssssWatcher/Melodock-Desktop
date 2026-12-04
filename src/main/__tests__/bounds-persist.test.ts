/**
 * @file main/__tests__/bounds-persist.test.ts
 * @description 窗口几何「能不能落盘」的裁决表单测（`main/window-manager/bounds-persist.ts`）。
 *
 * 缺陷 B 的脏记录（`1069×649 @ (0,0)`）之所以能写进配置，是因为「能不能写」的判断
 * 散在多个 if 里，每处只挡自己认识的形态。这里把裁决收敛成一个纯函数，并用这张表
 * 把每一种「不该写」的形态钉住 —— 尤其是 **`isFullScreen()` 撒谎（返回 false）但
 * 窗口其实在全屏** 这一条：主窗口是透明窗口，真机就是这样。
 *
 * 运行：`npx tsx --test src/main/__tests__/bounds-persist.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { decideMainWindowBoundsPersist } from "../window-manager/bounds-persist";
import { MAIN_WINDOW_MIN_SIZE } from "../window-manager/main-window-bounds";

/** 显示器整屏（125% / 3072×1728 的那台机器） */
const DISPLAY = { x: 0, y: 0, width: 3072, height: 1728 };

/** 工作区（扣掉任务栏） */
const WORK_AREA = { x: 0, y: 0, width: 3072, height: 1680 };

/** 一个正常的窗口几何 */
const NORMAL = { x: 700, y: 400, width: 1280, height: 800 };

/**
 * 造一份「一切正常」的输入，用例只改自己关心的字段。
 *
 * @param overrides 覆盖项
 * @returns 输入
 */
function input(overrides: Record<string, unknown> = {}) {
    return {
        bounds: NORMAL,
        maximized: false,
        minimized: false,
        fullScreenByOs: false,
        fullScreenByState: false,
        displayBounds: DISPLAY,
        inShuffleMode: false,
        workArea: WORK_AREA,
        minSize: MAIN_WINDOW_MIN_SIZE,
        ...overrides,
    } as Parameters<typeof decideMainWindowBoundsPersist>[0];
}

test("正常窗口：允许落盘，记录就是夹取后的几何", () => {
    const decision = decideMainWindowBoundsPersist(input());

    assert.equal(decision.persist, true);
    assert.deepEqual(decision.record, { ...NORMAL, maximized: false });
});

test("最大化：落盘的是 getNormalBounds() 拿到的普通几何 + maximized 标记", () => {
    const decision = decideMainWindowBoundsPersist(
        input({ maximized: true, bounds: { x: 100, y: 90, width: 1400, height: 820 } }),
    );

    assert.equal(decision.persist, true);
    assert.deepEqual(decision.record, { x: 100, y: 90, width: 1400, height: 820, maximized: true });
});

test("透明窗口「isFullScreen() 撒谎 + 全屏中触发 resize」：不落盘", () => {
    /** 真机形态：已经全屏（bounds 是整屏），但 OS 接口报 false */
    const decision = decideMainWindowBoundsPersist(
        input({
            bounds: { ...DISPLAY },
            fullScreenByOs: false,
            fullScreenByState: true,
        }),
    );

    assert.equal(decision.persist, false);
    assert.ok(decision.reason?.includes("状态机"), "日志要说明是按状态机判定的");
});

test("外部全屏（状态机没有快照，但 OS 报 true）：不落盘", () => {
    const decision = decideMainWindowBoundsPersist(
        input({ bounds: { ...DISPLAY }, fullScreenByOs: true, fullScreenByState: false }),
    );

    assert.equal(decision.persist, false);
});

test("两个状态位都不可信时（外部全屏 + 撒谎）：整屏矩形兜底拦住", () => {
    const decision = decideMainWindowBoundsPersist(
        input({
            bounds: { ...DISPLAY },
            fullScreenByOs: false,
            fullScreenByState: false,
        }),
    );

    assert.equal(decision.persist, false);
    assert.ok(decision.reason?.includes("整屏"));
});

test("壁纸模式把窗口撑成整屏但不等于 display（差 1px）：仍然允许，靠 max 尺寸夹取", () => {
    const decision = decideMainWindowBoundsPersist(
        input({ bounds: { x: 0, y: 0, width: DISPLAY.width, height: DISPLAY.height - 48 } }),
    );

    assert.equal(decision.persist, true);
    assert.equal(decision.record?.height, WORK_AREA.height, "超出工作区的尺寸必须夹回");
});

test("最小化：不落盘（几何是屏幕外哨兵）", () => {
    for (const minimized of [true]) {
        const decision = decideMainWindowBoundsPersist(
            input({ minimized, bounds: { x: -25600, y: -25600, width: 1280, height: 800 } }),
        );
        assert.equal(decision.persist, false);
    }
});

test("刷歌模式：不落盘（写进去就成了放不大的竖窗）", () => {
    const decision = decideMainWindowBoundsPersist(
        input({ inShuffleMode: true, bounds: { x: 1300, y: 300, width: 640, height: 960 } }),
    );

    assert.equal(decision.persist, false);
    assert.ok(decision.reason?.includes("刷歌"));
});

test("全屏退出残留（1069×649 @ (0,0)）：不落盘", () => {
    const decision = decideMainWindowBoundsPersist(
        input({ bounds: { x: 0, y: 0, width: 1069, height: 649 } }),
    );

    assert.equal(decision.persist, false);
    assert.ok(decision.reason?.includes("最小尺寸"));
});

test("坐标是 null / 字符串：不落盘（Number(null) === 0 的坑）", () => {
    const cases: Array<Record<string, unknown>> = [
        { x: null, y: null, width: 1120, height: 700 },
        { x: "", y: "", width: 1120, height: 700 },
        { x: [], y: [], width: 1120, height: 700 },
    ];
    for (const bounds of cases) {
        const decision = decideMainWindowBoundsPersist(
            input({ bounds: bounds as unknown as { x: number; y: number; width: number; height: number } }),
        );
        assert.equal(decision.persist, false, JSON.stringify(bounds));
    }
});

test("优先级：刷歌模式优先于全屏判定（日志给出最贴近事实的原因）", () => {
    const decision = decideMainWindowBoundsPersist(
        input({ inShuffleMode: true, fullScreenByOs: true }),
    );

    assert.equal(decision.persist, false);
    assert.ok(decision.reason?.includes("刷歌"));
});

/**
 * @file main/__tests__/main-window-bounds.test.ts
 * @description
 * 主窗口「启动尺寸 + 位置」纯逻辑单测。
 *
 * 守的四件事（对应真机反馈）：
 * 1. **有记录就原样还原**完整 bounds —— 位置和尺寸一起还原，不能再"每次都在左上角"；
 * 2. **没记录** → 默认 1280×800 且**居中**；
 * 3. **旧配置只有尺寸** → 保留尺寸、位置居中（平滑升级，不能让老用户窗口突然变色变小）；
 * 4. **非法 / 越界 / 小于最小尺寸** → 修正后再用（含 1366×768 这类小屏的高度夹取）。
 *
 * 运行：`node node_modules/tsx/dist/cli.mjs --test src/main/__tests__/main-window-bounds.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    MAIN_WINDOW_DEFAULT_SIZE,
    MAIN_WINDOW_MIN_SIZE,
    centerInWorkArea,
    clampWindowSize,
    hasEnoughVisibleArea,
    looksLikeFullscreenExitRecord,
    resolveMainWindowBounds,
    sanitizeMainWindowBoundsRecord,
    isFullScreenSizedRect,
} from "../window-manager/main-window-bounds";

/** 1920×1080、任务栏 40 的典型工作区 */
const WORK_AREA = { x: 0, y: 0, width: 1920, height: 1040 };

test("没有记录：默认 1280×800 并居中", () => {
    const result = resolveMainWindowBounds({ saved: null, workArea: WORK_AREA });

    assert.equal(result.source, "default");
    assert.equal(result.maximized, false);
    assert.deepEqual(result.bounds, {
        x: Math.round((1920 - MAIN_WINDOW_DEFAULT_SIZE.width) / 2),
        y: Math.round((1040 - MAIN_WINDOW_DEFAULT_SIZE.height) / 2),
        width: MAIN_WINDOW_DEFAULT_SIZE.width,
        height: MAIN_WINDOW_DEFAULT_SIZE.height,
    });
});

test("有完整记录：位置与尺寸原样还原（这是「每次都在左上角」的直接修复）", () => {
    const result = resolveMainWindowBounds({
        saved: { x: 300, y: 180, width: 1400, height: 800 },
        workArea: WORK_AREA,
    });

    assert.equal(result.source, "restored");
    assert.equal(result.reason, undefined);
    assert.deepEqual(result.bounds, { x: 300, y: 180, width: 1400, height: 800 });
});

test("记录里带最大化：bounds 仍按普通窗口还原，另带 maximized 标记", () => {
    const result = resolveMainWindowBounds({
        saved: { x: 120, y: 90, width: 1300, height: 820, maximized: true },
        workArea: WORK_AREA,
    });

    assert.equal(result.maximized, true);
    assert.equal(result.source, "restored");
    assert.deepEqual(result.bounds, { x: 120, y: 90, width: 1300, height: 820 });
});

test("旧配置只有尺寸：保留尺寸、位置居中（不能退化成左上角）", () => {
    const result = resolveMainWindowBounds({
        saved: { width: 1300, height: 780 },
        workArea: WORK_AREA,
    });

    assert.equal(result.source, "restored");
    assert.deepEqual(result.bounds, {
        x: Math.round((1920 - 1300) / 2),
        y: Math.round((1040 - 780) / 2),
        width: 1300,
        height: 780,
    });
});

test("记录尺寸小于最小尺寸：抬到 minSize（老用户升级后不能被卡在 1000px 宽）", () => {
    const result = resolveMainWindowBounds({
        saved: { x: 100, y: 100, width: 1000, height: 660 },
        workArea: WORK_AREA,
    });

    assert.equal(result.source, "repaired");
    assert.equal(result.bounds.width, MAIN_WINDOW_MIN_SIZE.width);
    assert.equal(result.bounds.height, MAIN_WINDOW_MIN_SIZE.height);
    // 位置不应被顺手改掉
    assert.equal(result.bounds.x, 100);
    assert.equal(result.bounds.y, 100);
});

test("记录位置完全在屏幕外（拔掉副屏）：居中，而不是留在看不见的地方", () => {
    const result = resolveMainWindowBounds({
        saved: { x: 5000, y: 3000, width: 1300, height: 800 },
        workArea: WORK_AREA,
    });

    assert.equal(result.source, "repaired");
    assert.ok(result.reason?.includes("不在任何显示器工作区内"));
    assert.deepEqual(result.bounds, centerInWorkArea(WORK_AREA, { width: 1300, height: 800 }));
});

test("记录位置只露一条缝（可见不足 64px）：同样居中", () => {
    const result = resolveMainWindowBounds({
        saved: { x: 1900, y: 100, width: 1300, height: 800 },
        workArea: WORK_AREA,
    });

    assert.equal(result.source, "repaired");
    assert.equal(result.bounds.x, Math.round((1920 - 1300) / 2));
});

test("记录位置稍微越界（还看得见）：夹回工作区，不整体居中", () => {
    const result = resolveMainWindowBounds({
        saved: { x: 1700, y: 900, width: 1300, height: 800 },
        workArea: WORK_AREA,
    });

    assert.equal(result.source, "repaired");
    assert.equal(result.bounds.width, 1300);
    assert.equal(result.bounds.x, 1920 - 1300);
    assert.equal(result.bounds.y, 1040 - 800);
});

test("1366×768 的小屏：默认高度不能超出工作区（工作区 728）", () => {
    const smallWorkArea = { x: 0, y: 0, width: 1366, height: 728 };
    const result = resolveMainWindowBounds({ saved: null, workArea: smallWorkArea });

    assert.equal(result.source, "default");
    assert.equal(result.bounds.height, 728);
    assert.equal(result.bounds.width, MAIN_WINDOW_DEFAULT_SIZE.width);
    assert.equal(result.bounds.y, 0);
});

test("副屏工作区带偏移：居中要算上 x / y，不能按 (0,0) 算", () => {
    const secondary = { x: 1920, y: 0, width: 1920, height: 1040 };
    const result = resolveMainWindowBounds({ saved: null, workArea: secondary });

    assert.deepEqual(result.bounds, {
        x: 1920 + Math.round((1920 - MAIN_WINDOW_DEFAULT_SIZE.width) / 2),
        y: Math.round((1040 - MAIN_WINDOW_DEFAULT_SIZE.height) / 2),
        width: MAIN_WINDOW_DEFAULT_SIZE.width,
        height: MAIN_WINDOW_DEFAULT_SIZE.height,
    });
});

test("非法尺寸（0 / 负数 / Infinity）：回落默认居中，不能让 BrowserWindow 收到 NaN/0", () => {
    for (const saved of [
        { x: 0, y: 0, width: 0, height: 800 },
        { x: 0, y: 0, width: -1300, height: 800 },
        { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 800 },
        { x: 0, y: 0, width: Number.NaN, height: Number.NaN },
    ]) {
        const result = resolveMainWindowBounds({ saved, workArea: WORK_AREA });
        assert.equal(result.source, "default");
        assert.deepEqual(result.bounds, centerInWorkArea(WORK_AREA, MAIN_WINDOW_DEFAULT_SIZE));
    }
});

test("位置只有一个轴非法（NaN）：尺寸保留、位置居中，绝不把 NaN 传给窗口", () => {
    const result = resolveMainWindowBounds({
        saved: { x: Number.NaN, y: 40, width: 1280, height: 800 },
        workArea: WORK_AREA,
    });

    assert.equal(result.source, "restored");
    assert.deepEqual(result.bounds, centerInWorkArea(WORK_AREA, { width: 1280, height: 800 }));
    assert.ok(Number.isFinite(result.bounds.x) && Number.isFinite(result.bounds.y));
});

test("clampWindowSize：上下界都生效，且返回值永远是整数", () => {
    assert.deepEqual(clampWindowSize({ width: 800, height: 500 }, MAIN_WINDOW_MIN_SIZE, WORK_AREA), {
        size: { width: MAIN_WINDOW_MIN_SIZE.width, height: MAIN_WINDOW_MIN_SIZE.height },
        clamped: true,
    });
    assert.deepEqual(clampWindowSize({ width: 4000, height: 3000 }, MAIN_WINDOW_MIN_SIZE, WORK_AREA), {
        size: { width: WORK_AREA.width, height: WORK_AREA.height },
        clamped: true,
    });
    // 小数只做四舍五入，不算"被夹取"（不触发 repaired）
    assert.deepEqual(clampWindowSize({ width: 1279.6, height: 799.4 }, MAIN_WINDOW_MIN_SIZE, WORK_AREA), {
        size: { width: 1280, height: 799 },
        clamped: false,
    });
});

test("hasEnoughVisibleArea：正好露出 64px 算有效，63px 算无效", () => {
    assert.equal(
        hasEnoughVisibleArea({ x: 1920 - 64, y: 0, width: 1300, height: 800 }, WORK_AREA),
        true,
    );
    assert.equal(
        hasEnoughVisibleArea({ x: 1920 - 63, y: 0, width: 1300, height: 800 }, WORK_AREA),
        false,
    );
});

// ---------------------------------------------------------------------------
// 「进出播放页后窗口回弹到最小尺寸并贴左上角」的回归防线
//
// 真机脏记录：`{x:0, y:0, width:1069, height:649}`——1069×649 恰好是 1120×700
// 主窗口的**客户区**尺寸（全屏退出时 Windows 按客户区几何还原窗口）。
// 它比最小尺寸小，所以启动时被「修复」成 1120×700 + 左上角 = 用户看到的那一幕。
// ---------------------------------------------------------------------------

/** 真机出现过的那条脏记录 */
const FULLSCREEN_EXIT_RECORD = { x: 0, y: 0, width: 1069, height: 649, maximized: false };

test("looksLikeFullscreenExitRecord：1069×649@(0,0) 判定为全屏退出残留", () => {
    assert.equal(looksLikeFullscreenExitRecord(FULLSCREEN_EXIT_RECORD, WORK_AREA), true);
});

test("looksLikeFullscreenExitRecord：尺寸合法 / 只是贴在左上角，都不算残留", () => {
    // 尺寸合法（用户故意把窗口摆在左上角，不能乱搬）
    assert.equal(
        looksLikeFullscreenExitRecord({ x: 0, y: 0, width: 1280, height: 800 }, WORK_AREA),
        false,
    );
    // 尺寸过小但不在原点（老配置）：保留位置，只抬尺寸
    assert.equal(
        looksLikeFullscreenExitRecord({ x: 100, y: 100, width: 1000, height: 660 }, WORK_AREA),
        false,
    );
    assert.equal(looksLikeFullscreenExitRecord(null, WORK_AREA), false);
});

test("启动时读到全屏退出残留：回落默认尺寸并居中，绝不是「最小尺寸 + 左上角」", () => {
    const result = resolveMainWindowBounds({ saved: FULLSCREEN_EXIT_RECORD, workArea: WORK_AREA });

    assert.equal(result.source, "repaired");
    assert.ok(result.reason?.includes("全屏退出残留"));
    assert.deepEqual(result.bounds, centerInWorkArea(WORK_AREA, MAIN_WINDOW_DEFAULT_SIZE));
    assert.notEqual(result.bounds.x, 0);
    assert.notEqual(result.bounds.y, 0);
});

test("sanitize：全屏退出残留（小于最小尺寸）拒绝写入", () => {
    const result = sanitizeMainWindowBoundsRecord({
        bounds: FULLSCREEN_EXIT_RECORD,
        maximized: false,
        workArea: WORK_AREA,
    });

    assert.equal(result.record, null);
    assert.ok(result.reason?.includes("最小尺寸"));
});

test("sanitize：宽高 ≤ 0 / 非有限数一律拒绝（最小化态的 getContentBounds）", () => {
    for (const bounds of [
        { x: 0, y: 0, width: 0, height: 0 },
        { x: 100, y: 100, width: 1280, height: 0 },
        { x: 100, y: 100, width: -1280, height: 800 },
        { x: 100, y: 100, width: Number.NaN, height: 800 },
        { x: 100, y: 100, width: Number.POSITIVE_INFINITY, height: 800 },
        { x: Number.NaN, y: 0, width: 1280, height: 800 },
    ]) {
        const result = sanitizeMainWindowBoundsRecord({ bounds, maximized: false, workArea: WORK_AREA });
        assert.equal(result.record, null, JSON.stringify(bounds));
    }
});

test("sanitize：坐标是 null / 空串 / 数组也拒绝（Number(null)===0 的坑）", () => {
    /**
     * `{x: null, y: null}` 经 `Number()` 之后是 (0,0) —— 正好是「跑到屏幕左上角」
     * 那个形状。判类型必须看**原值**，不能先转换。
     */
    const cases: Array<Record<string, unknown>> = [
        { x: null, y: null, width: 1120, height: 700 },
        { x: null, y: 100, width: 1120, height: 700 },
        { x: "", y: "", width: 1120, height: 700 },
        { x: [], y: [], width: 1120, height: 700 },
        { x: undefined, y: undefined, width: 1120, height: 700 },
    ];
    for (const bounds of cases) {
        const result = sanitizeMainWindowBoundsRecord({
            bounds: bounds as unknown as { x: number; y: number; width: number; height: number },
            maximized: false,
            workArea: WORK_AREA,
        });
        assert.equal(result.record, null, JSON.stringify(bounds));
        assert.ok(result.reason?.includes("坐标"), JSON.stringify(bounds));
    }
});

test("isFullScreenSizedRect：与显示器整屏完全相等才为真（差 1px 都不算）", () => {
    const display = { x: 0, y: 0, width: 3072, height: 1728 };

    assert.equal(isFullScreenSizedRect({ ...display }, display), true);
    assert.equal(isFullScreenSizedRect({ x: 0, y: 0, width: 3072, height: 1727 }, display), false);
    assert.equal(isFullScreenSizedRect({ x: 1, y: 0, width: 3071, height: 1728 }, display), false);
    /** 副屏带偏移：位置也要对上 */
    assert.equal(isFullScreenSizedRect({ x: 1920, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }), true);
    assert.equal(isFullScreenSizedRect({ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }), false);
});

test("sanitize：最小化哨兵几何（-25600）拒绝写入", () => {
    const result = sanitizeMainWindowBoundsRecord({
        bounds: { x: -25600, y: -25600, width: 1280, height: 800 },
        maximized: false,
        workArea: WORK_AREA,
    });

    assert.equal(result.record, null);
    assert.ok(result.reason?.includes("最小化"));
});

test("sanitize：合法记录原样通过（含最大化标记）", () => {
    const result = sanitizeMainWindowBoundsRecord({
        bounds: { x: 300, y: 180, width: 1400, height: 800 },
        maximized: true,
        workArea: WORK_AREA,
    });

    assert.deepEqual(result.record, { x: 300, y: 180, width: 1400, height: 800, maximized: true });
    assert.equal(result.reason, undefined);
});

test("sanitize：超出工作区的尺寸夹回来、越界位置夹回来（这类偏差是可恢复的）", () => {
    const oversized = sanitizeMainWindowBoundsRecord({
        bounds: { x: 0, y: 0, width: 3072, height: 1728 },
        maximized: false,
        workArea: WORK_AREA,
    });
    assert.deepEqual(oversized.record, {
        x: 0,
        y: 0,
        width: WORK_AREA.width,
        height: WORK_AREA.height,
        maximized: false,
    });

    const offscreen = sanitizeMainWindowBoundsRecord({
        bounds: { x: 5000, y: 3000, width: 1300, height: 800 },
        maximized: false,
        workArea: WORK_AREA,
    });
    assert.deepEqual(offscreen.record, {
        x: WORK_AREA.width - 1300,
        y: WORK_AREA.height - 800,
        width: 1300,
        height: 800,
        maximized: false,
    });
});
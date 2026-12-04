/**
 * @file main/__tests__/folia-window-policy.test.ts
 * @description
 * Folia 独立窗口纯逻辑的离线单测。
 *
 * 守的四件事：
 * 1. **默认尺寸 = 主窗口 `getSize()` 原值**（合法值不换算、不夹取工作区、
 *    不套最小尺寸；高 DPI / 副屏 / 跨屏 / 主窗口比屏幕大都严格相等）；
 * 2. **刷歌竖屏必须还原完再取尺寸** —— `exitShuffleMode()` 没 resolve 之前
 *    绝不能调 `readSize()`，否则 Folia 窗口会是 640×960 的竖条；
 * 3. **非法值兜底** —— 0 / 负数 / NaN / Infinity 都回落默认 1050×700；
 * 4. **单例 / focus** —— 重复点 F 不开第二个，且不覆盖用户手调过的尺寸。
 *
 * 运行：`node node_modules/tsx/dist/cli.mjs --test src/main/__tests__/folia-window-policy.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    FOLIA_WINDOW_DEFAULT_SIZE,
    FOLIA_WINDOW_IPC_CHANNELS,
    computeFoliaWindowSize,
    resolveFoliaWindowAction,
    resolveFoliaWindowSizeFrom,
    shouldApplyDefaultSize,
} from "../folia/window-policy";

test("普通主窗口：默认尺寸与主窗口完全一致", () => {
    const size = computeFoliaWindowSize({
        width: 1050,
        height: 700,
        maximized: false,
    });
    assert.deepEqual(size, { width: 1050, height: 700, maximized: false });
});

test("用户调过主窗口大小：照抄新尺寸，不做比例换算", () => {
    const size = computeFoliaWindowSize({
        width: 1440,
        height: 900,
        maximized: false,
    });
    assert.deepEqual(size, { width: 1440, height: 900, maximized: false });
});

test("主窗口最大化：同尺寸 + maximized 标记（创建后再 maximize 双保险）", () => {
    const size = computeFoliaWindowSize({
        width: 1920,
        height: 1040,
        maximized: true,
    });
    assert.deepEqual(size, { width: 1920, height: 1040, maximized: true });
});

test("工作区不参与尺寸计算：尺寸接口已无 workArea 字段，混入也不影响输出", () => {
    // 故意用变量传参混入旧字段：接口里已经没有 workArea，
    // 这条同时防止有人把「夹回工作区」重新加回 computeFoliaWindowSize。
    const input = {
        width: 1050,
        height: 700,
        maximized: false,
        workArea: { width: 1280, height: 688 },
    };
    assert.deepEqual(computeFoliaWindowSize(input), {
        width: 1050,
        height: 700,
        maximized: false,
    });
});

/**
 * QA Round 1 的 P1 黑盒用例。
 *
 * 这五组都是**真实用户场景**：以前会被 `workArea` 夹取或 `MIN_SIZE` 下限改掉
 * 尺寸（旧输出见 `actual` 列）。新口径要求输出严格等于主窗口宽高，
 * `workArea` 只是记录当时的屏幕环境，用于说明「为什么不能再夹」。
 */
const WORKAREA_REGRESSION_CASES: Array<{
    name: string;
    width: number;
    height: number;
    workArea: { width: number; height: number };
    oldOutput: { width: number; height: number };
}> = [
    {
        name: "1080p@150% 高 DPI 小工作区",
        width: 1050,
        height: 700,
        workArea: { width: 1280, height: 688 },
        oldOutput: { width: 1050, height: 688 },
    },
    {
        name: "1366×768@125% 副屏",
        width: 1050,
        height: 700,
        workArea: { width: 1092, height: 574 },
        oldOutput: { width: 1050, height: 574 },
    },
    {
        name: "主窗口比屏幕大（2200×1200）",
        width: 2200,
        height: 1200,
        workArea: { width: 1920, height: 1040 },
        oldOutput: { width: 1920, height: 1040 },
    },
    {
        name: "跨双屏的超宽窗口（2500×1000）",
        width: 2500,
        height: 1000,
        workArea: { width: 1920, height: 1040 },
        oldOutput: { width: 1920, height: 1000 },
    },
    {
        name: "工作区小于最小尺寸",
        width: 1050,
        height: 700,
        workArea: { width: 500, height: 400 },
        oldOutput: { width: 640, height: 480 },
    },
];

for (const item of WORKAREA_REGRESSION_CASES) {
    test(`P1 回归 · ${item.name}：${item.width}×${item.height} 原样输出（旧逻辑会变成 ${item.oldOutput.width}×${item.oldOutput.height}）`, async () => {
        const expected = {
            width: item.width,
            height: item.height,
            maximized: false,
        };
        const input = {
            width: item.width,
            height: item.height,
            maximized: false,
            // 混入旧字段也不该有任何影响（见「工作区不参与尺寸计算」）
            workArea: item.workArea,
        };

        // 纯函数层
        assert.deepEqual(computeFoliaWindowSize(input), expected);
        // 编排层（resolveFoliaWindowSizeFrom 只透传 readSize 的结果）
        const endToEnd = await resolveFoliaWindowSizeFrom({
            isShuffleMode: () => false,
            exitShuffleMode: async () => undefined,
            readSize: () => ({
                width: item.width,
                height: item.height,
                maximized: false,
            }),
        });
        assert.deepEqual(endToEnd, expected);
    });
}

test("非法尺寸兜底：0 / 负数 / NaN / Infinity 都回落默认 1050×700", () => {
    for (const bad of [0, -1, -960, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const size = computeFoliaWindowSize({
            width: bad,
            height: bad,
            maximized: false,
        });
        assert.deepEqual(
            size,
            { width: FOLIA_WINDOW_DEFAULT_SIZE.width, height: FOLIA_WINDOW_DEFAULT_SIZE.height, maximized: false },
            `非法输入 ${String(bad)} 没兜住`,
        );
    }
});

test("宽高分别非法时各自兜底；合法的小尺寸不受下限约束、结果全是整数", () => {
    const size = computeFoliaWindowSize({
        width: 100,
        height: Number.NaN,
        maximized: false,
    });
    // 100 是合法正有限数：即使小于 FOLIA_WINDOW_MIN_SIZE.width(640) 也原样返回
    assert.equal(size.width, 100);
    assert.equal(size.height, FOLIA_WINDOW_DEFAULT_SIZE.height);
    assert.ok(Number.isInteger(size.width));
    assert.ok(Number.isInteger(size.height));

    const fractional = computeFoliaWindowSize({
        width: 1234.6,
        height: 789.4,
        maximized: false,
    });
    assert.deepEqual(fractional, { width: 1235, height: 789, maximized: false });
});

test("刷歌竖屏：等 exitShuffleMode 完成后才读尺寸，拿到还原后的横屏值", async () => {
    const calls: string[] = [];
    let restored = false;

    const size = await resolveFoliaWindowSizeFrom({
        isShuffleMode: () => true,
        exitShuffleMode: async () => {
            calls.push("exit-start");
            // 模拟窗口变形动画：resolve 之前窗口仍是 640×960
            await Promise.resolve();
            restored = true;
            calls.push("exit-done");
        },
        readSize: () => {
            calls.push("read");
            return restored
                ? { width: 1050, height: 700, maximized: false }
                : { width: 640, height: 960, maximized: false };
        },
    });

    assert.deepEqual(size, { width: 1050, height: 700, maximized: false });
    assert.deepEqual(calls, ["exit-start", "exit-done", "read"]);
});

test("刷歌竖屏尺寸不会被当成主窗口默认尺寸（回归对照）", () => {
    // 640×960 是刷歌模式下主窗口的临时尺寸；它本身是合法的（不会被兜底改掉），
    // 所以「必须等还原再读」只能靠上面的调用顺序保证，不能指望尺寸计算拦住它。
    const portrait = computeFoliaWindowSize({
        width: 640,
        height: 960,
        maximized: false,
    });
    assert.deepEqual(portrait, { width: 640, height: 960, maximized: false });
    assert.notDeepEqual(portrait, { width: 1050, height: 700, maximized: false });
});

test("不在刷歌模式：不调 exitShuffleMode，直接读当前尺寸", async () => {
    let exitCalled = false;
    const size = await resolveFoliaWindowSizeFrom({
        isShuffleMode: () => false,
        exitShuffleMode: async () => {
            exitCalled = true;
        },
        readSize: () => ({ width: 1180, height: 820, maximized: false }),
    });
    assert.equal(exitCalled, false);
    assert.deepEqual(size, { width: 1180, height: 820, maximized: false });
});

test("单例：从未打开 / 窗口已销毁 → create", () => {
    assert.equal(resolveFoliaWindowAction(null), "create");
    assert.equal(
        resolveFoliaWindowAction({ destroyed: true, minimized: false, visible: true }),
        "create",
    );
});

test("单例：最小化 → restore，可见 → focus，隐藏 → show", () => {
    assert.equal(
        resolveFoliaWindowAction({ destroyed: false, minimized: true, visible: false }),
        "restore",
    );
    assert.equal(
        resolveFoliaWindowAction({ destroyed: false, minimized: false, visible: true }),
        "focus",
    );
    assert.equal(
        resolveFoliaWindowAction({ destroyed: false, minimized: false, visible: false }),
        "show",
    );
});

test("重复点 F 不覆盖用户手调过的尺寸：只有 create 才应用默认尺寸", () => {
    assert.equal(shouldApplyDefaultSize("create"), true);
    for (const action of ["restore", "focus", "show"] as const) {
        assert.equal(shouldApplyDefaultSize(action), false, `${action} 不该改尺寸`);
    }
    // 端到端口径：已有可见窗口 → focus → 不应用尺寸
    const existing = { destroyed: false, minimized: false, visible: true };
    assert.equal(shouldApplyDefaultSize(resolveFoliaWindowAction(existing)), false);
});

test("IPC 通道名逐字固定（preload 复制的就是这一份，改名必须两边同步）", () => {
    assert.deepEqual(FOLIA_WINDOW_IPC_CHANNELS, {
        open: "@main/folia/open-window",
        close: "@main/folia/close-window",
        toggleFullscreen: "@main/folia/toggle-fullscreen",
    });
});

/**
 * @file main/__tests__/folia-click-through.test.ts
 * @description
 * 「鼠标穿透」判定逻辑的离线单测。
 *
 * 守的四件事：
 * 1. **开启穿透的那一刻不能自己关掉** —— 点「穿透」的按钮就在顶部热区里，
 *    如果按「光标在热区就收回窗口」处理，点完第一次采样就把穿透关了，
 *    真机表现就是「点了没反应」。第一次进热区必须先「武装」过才算。
 * 2. **武装之后进热区要停留够长才收回**（200ms），避免擦过顶边就把顶栏拽出来。
 * 3. **收回（可点）之后光标一离开就恢复穿透**，画面继续当壁纸。
 * 4. 几何判定按**屏幕坐标**比较，多屏负坐标也要对（副屏放在主屏左边时 x 为负）。
 *
 * 运行：`node node_modules/tsx/dist/cli.mjs --test src/main/__tests__/folia-click-through.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    CLICK_THROUGH_DWELL_MS,
    CLICK_THROUGH_HOTSPOT_HEIGHT,
    INITIAL_CLICK_THROUGH_PROBE_STATE,
    isPointInHotspot,
    nextClickThroughProbe,
    type IClickThroughProbeState,
} from "../folia/click-through";

/** 主屏上的一个窗口（1920×1080 屏，窗口铺满） */
const bounds = { x: 0, y: 0, width: 1920, height: 1080 };

test("isPointInHotspot：顶部一条内为热区，条外不算", () => {
    assert.equal(isPointInHotspot({ x: 900, y: 0 }, bounds), true, "顶边");
    assert.equal(isPointInHotspot({ x: 900, y: CLICK_THROUGH_HOTSPOT_HEIGHT - 1 }, bounds), true, "热区最后一像素");
    assert.equal(isPointInHotspot({ x: 900, y: CLICK_THROUGH_HOTSPOT_HEIGHT }, bounds), false, "热区下方一像素");
    assert.equal(isPointInHotspot({ x: 900, y: 600 }, bounds), false, "画面中间");
});

test("isPointInHotspot：水平方向必须在窗口内（含贴右边界）", () => {
    assert.equal(isPointInHotspot({ x: -1, y: 10 }, bounds), false, "窗口左侧外面");
    assert.equal(isPointInHotspot({ x: 1919, y: 10 }, bounds), true, "窗口右边界内");
    assert.equal(isPointInHotspot({ x: 1920, y: 10 }, bounds), false, "窗口右侧外面");
});

test("isPointInHotspot：窗口尺寸非法（最小化 / 未布局）时不算热区", () => {
    const empty = { x: 0, y: 0, width: 0, height: 0 };
    assert.equal(isPointInHotspot({ x: 0, y: 0 }, empty), false);
    assert.equal(isPointInHotspot({ x: 0, y: 0 }, { ...bounds, height: 0 }), false);
});

test("isPointInHotspot：副屏在左边时窗口 x 为负，仍按屏幕坐标判定", () => {
    const leftScreen = { x: -1920, y: 120, width: 1920, height: 1080 };
    assert.equal(isPointInHotspot({ x: -960, y: 150 }, leftScreen), true, "副屏窗口顶部");
    assert.equal(isPointInHotspot({ x: -960, y: 120 + CLICK_THROUGH_HOTSPOT_HEIGHT - 1 }, leftScreen), true, "副屏热区最后一像素");
    assert.equal(isPointInHotspot({ x: -960, y: 120 + CLICK_THROUGH_HOTSPOT_HEIGHT }, leftScreen), false, "副屏热区下方");
    assert.equal(isPointInHotspot({ x: 0, y: 150 }, leftScreen), false, "主屏坐标不算这块窗口");
});

test("刚开启穿透：光标正压在按钮（热区）里也不能自己关掉 —— 原「点了没反应」的回归", () => {
    const bare = INITIAL_CLICK_THROUGH_PROBE_STATE;
    assert.equal(bare.armed, false, "初始必须未武装");

    const outcome = nextClickThroughProbe(bare, true, 1000);
    assert.equal(outcome.ignoreMouse, true, "仍在穿透");
    assert.equal(outcome.state.released, false);
    assert.equal(outcome.state.armed, false, "这一次不算数，继续保持未武装");

    // 连着几个 80ms 采样仍停在热区里：也绝不能把窗口收回来（否则真机表现为「没效果」）
    let state: IClickThroughProbeState = outcome.state;
    for (let time = 1080; time <= 2000; time += 80) {
        const next = nextClickThroughProbe(state, true, time);
        assert.equal(next.ignoreMouse, true, `第 ${time}ms 仍应穿透`);
        state = next.state;
    }
    assert.equal(state.armed, false);
});

test("离开热区后武装；再进热区停留 200ms 才收回窗口，离开立即恢复穿透", () => {
    // 1. 开启（光标在按钮上）
    let state = nextClickThroughProbe(INITIAL_CLICK_THROUGH_PROBE_STATE, true, 0).state;
    // 2. 光标下移到画面里 → 武装，继续穿透
    let outcome = nextClickThroughProbe(state, false, 400);
    state = outcome.state;
    assert.equal(outcome.ignoreMouse, true);
    assert.equal(state.armed, true, "离开热区后武装");

    // 3. 回到热区：不足停留时长 → 还是穿透
    outcome = nextClickThroughProbe(state, true, 1000);
    state = outcome.state;
    assert.equal(outcome.ignoreMouse, true, "刚进热区不收回");
    assert.equal(state.hoverSince, 1000);

    outcome = nextClickThroughProbe(state, true, 1000 + CLICK_THROUGH_DWELL_MS - 1);
    state = outcome.state;
    assert.equal(outcome.ignoreMouse, true, "差 1ms 也不收回");

    // 4. 停留满 200ms → 收回窗口（顶栏可点）
    outcome = nextClickThroughProbe(state, true, 1000 + CLICK_THROUGH_DWELL_MS);
    state = outcome.state;
    assert.equal(outcome.ignoreMouse, false, "到点收回窗口");
    assert.equal(state.released, true);

    // 5. 收回后继续停在热区：保持可点，不来回抖
    outcome = nextClickThroughProbe(state, true, 9000);
    assert.equal(outcome.ignoreMouse, false);
    assert.equal(outcome.state.released, true);

    // 6. 光标离开热区 → 立刻恢复穿透（画面继续当壁纸）
    outcome = nextClickThroughProbe(outcome.state, false, 9100);
    assert.equal(outcome.ignoreMouse, true);
    assert.equal(outcome.state.released, false);
    assert.equal(outcome.state.armed, true, "武装状态保留，下次进热区仍然有效");
});

test("推进采样不修改传入的状态对象（纯函数）", () => {
    const previous: IClickThroughProbeState = { armed: true, hoverSince: 500, released: false };
    const snapshot = { ...previous };
    nextClickThroughProbe(previous, true, 600);
    nextClickThroughProbe(previous, false, 700);
    assert.deepEqual(previous, snapshot);
});

test("初始状态是常量且未被共享状态污染", () => {
    assert.deepEqual(INITIAL_CLICK_THROUGH_PROBE_STATE, {
        armed: false,
        hoverSince: null,
        released: false,
    });
});
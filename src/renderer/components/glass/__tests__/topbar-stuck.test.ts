/**
 * @file renderer/components/glass/__tests__/topbar-stuck.test.ts
 * @description 顶栏「浮起」状态机的滞回逻辑单测（纯函数，无 DOM）。
 *
 * 钉住三件事：
 * 1. 进入阈值是 **> 24**（24 本身不算），退出阈值是 **< 6**；
 * 2. 7~24 这段"滞回带"里，两种状态都保持自己的现状 —— 这正是防抖的全部意义，
 *    写错成"用同一个阈值判进判出"时，滚动条轻微抖动就会让顶栏投影反复闪；
 * 3. 异常输入（负值 / NaN / Infinity）按 0 处理，不能让顶栏卡在浮起态。
 *
 * 运行：`npx tsx --test src/renderer/components/glass/__tests__/topbar-stuck.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    nextTopbarStuck,
    TOPBAR_STUCK_ENTER,
    TOPBAR_UNSTUCK_EXIT,
} from "../topbarStuck";

test("阈值常量：进入 24 / 退出 6，退出必须小于进入", () => {
    assert.equal(TOPBAR_STUCK_ENTER, 24);
    assert.equal(TOPBAR_UNSTUCK_EXIT, 6);
    assert.ok(
        TOPBAR_UNSTUCK_EXIT < TOPBAR_STUCK_ENTER,
        "退出阈值必须小于进入阈值，否则滞回带宽度为 0（等于没有防抖）"
    );
});

test("未浮起：24 以内保持落回态，只有超过 24 才浮起", () => {
    assert.equal(nextTopbarStuck(false, 0), false);
    assert.equal(nextTopbarStuck(false, 6), false);
    assert.equal(nextTopbarStuck(false, TOPBAR_STUCK_ENTER), false, "等于 24 不触发");
    assert.equal(nextTopbarStuck(false, TOPBAR_STUCK_ENTER + 1), true);
});

test("已浮起：回到 6 以内才落回，6 本身仍算浮起", () => {
    assert.equal(nextTopbarStuck(true, 240), true);
    assert.equal(nextTopbarStuck(true, TOPBAR_UNSTUCK_EXIT), true, "等于 6 仍浮起");
    assert.equal(nextTopbarStuck(true, TOPBAR_UNSTUCK_EXIT - 1), false);
    assert.equal(nextTopbarStuck(true, 0), false);
});

test("滞回带（7~24）内不闪：两种状态各自保持不变", () => {
    for (let y = TOPBAR_UNSTUCK_EXIT; y <= TOPBAR_STUCK_ENTER; y += 1) {
        assert.equal(nextTopbarStuck(false, y), false, `未浮起时 y=${y} 不该浮起`);
        assert.equal(nextTopbarStuck(true, y), true, `已浮起时 y=${y} 不该落回`);
    }
});

test("来回抖动一段（先 30 → 20 → 30 → 8 → 30）只切换一次", () => {
    let stuck = false;
    const trace: boolean[] = [];
    for (const y of [30, 20, 30, 8, 30]) {
        stuck = nextTopbarStuck(stuck, y);
        trace.push(stuck);
    }
    // 30 浮起 → 20/30 保持 → 8 仍保持（>6）→ 30 保持
    assert.deepEqual(trace, [true, true, true, true, true]);
});

test("异常输入按 0 处理（橡皮筋负值 / NaN / Infinity）", () => {
    assert.equal(nextTopbarStuck(true, -12), false);
    assert.equal(nextTopbarStuck(false, -12), false);
    assert.equal(nextTopbarStuck(true, Number.NaN), false);
    assert.equal(nextTopbarStuck(false, Number.NaN), false);
    // Infinity 不是合法的 scrollTop（视口高度有限），按 0 处理而不是永远浮起
    assert.equal(nextTopbarStuck(true, Number.POSITIVE_INFINITY), false);
});
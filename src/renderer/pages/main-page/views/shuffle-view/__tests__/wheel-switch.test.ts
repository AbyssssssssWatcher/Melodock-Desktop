/**
 * @file pages/main-page/views/shuffle-view/__tests__/wheel-switch.test.ts
 * @description
 * 滚轮切歌状态机单测（**纯离线**，注入时钟）：按事件量级分流的两条判据 ——
 * 满量程刻度（三连格）与惯性流（阈值 / 冷却 / 方向去抖）；外加 deltaMode 归一化。
 *
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/shuffle-view/__tests__/wheel-switch.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    createWheelSwitch,
    normalizeWheelDelta,
    DEFAULT_WHEEL_COOLDOWN_MS,
    DEFAULT_WHEEL_SETTLE_MS,
    DEFAULT_WHEEL_THRESHOLD,
    NOTCH_GAP_MS,
    WHEEL_LINE_HEIGHT_PX,
    WHEEL_PAGE_HEIGHT_PX,
} from "../wheel-switch";

/**
 * 造一个可控时钟。
 *
 * @returns `{ now, set }`：`now()` 取当前时间，`set(t)` 跳到某个时刻
 */
function createClock(): { now: () => number; set: (at: number) => void } {
    let current = 0;
    return {
        now: () => current,
        set: (at: number) => {
            current = at;
        },
    };
}

test("阈值：累计不到阈值不动作，攒够才切", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(30), 0);
    clock.set(10);
    assert.equal(wheel.push(29), 0, "59 < 60，不该触发");
    clock.set(20);
    assert.equal(wheel.push(1), 1, "累计 60 触发下一首");
});

test("阈值：负向（向上滚）走上一首", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(-30), 0);
    clock.set(10);
    assert.equal(wheel.push(-30), -1);
});

test("阈值可注入：一格滚轮（120）在默认阈值下就是一次", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(DEFAULT_WHEEL_THRESHOLD), 1);
});

test("冷却窗（惯性流）：触发后 cooldownMs 内的小幅事件全部丢弃", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    /**
     * ⚠️ 这条用例原本用 120px 的满量程事件，新模型下必须改成亚刻度幅度（50px）。
     *
     * 原因：满量程（`|Δ| >= NOTCH_MAGNITUDE`）现在走**离散刻度**分支 —— 一格就是
     * 一次独立的主动作，只受 `NOTCH_GAP_MS`（90ms）约束，**不看 700ms 冷却窗**。
     * 否则「300ms 内连推三格」只切一首（QA 报的唯一硬伤）。
     * 冷却窗这条闸现在只服务惯性流，所以用 50px 来验证它本身。
     */
    clock.set(0);
    assert.equal(wheel.push(50), 0);
    clock.set(10);
    assert.equal(wheel.push(50), 1, "累计 100 触发下一首");

    clock.set(20);
    assert.equal(wheel.push(50), 0, "冷却期内不动作");
    clock.set(300);
    assert.equal(wheel.push(50), 0, "冷却期内一路丢弃");

    // 冷却结束后：累计值已清零，必须重新攒满 60
    clock.set(DEFAULT_WHEEL_COOLDOWN_MS + 5);
    assert.equal(wheel.push(50), 0, "695ms < 700ms，仍在冷却内");
    clock.set(DEFAULT_WHEEL_COOLDOWN_MS + 15);
    assert.equal(wheel.push(50), 0, "冷却结束，但 50 < 60");
    clock.set(DEFAULT_WHEEL_COOLDOWN_MS + 25);
    assert.equal(wheel.push(10), 1, "攒满 60 才切");
});

test("方向去抖：冷却结束后同方向的残余惯性要重新攒满阈值", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(120), 1, "第一次触发");

    // 冷却结束后惯性还在流，但每帧位移已经很小（真实触控板就是这样衰减的）：
    // 必须从现在开始重新攒满 60，不能借触发前攒下的余量
    clock.set(DEFAULT_WHEEL_COOLDOWN_MS + 1);
    assert.equal(wheel.push(30), 0);
    clock.set(DEFAULT_WHEEL_COOLDOWN_MS + 16);
    assert.equal(wheel.push(20), 0, "50 < 60，还不够");
    clock.set(DEFAULT_WHEEL_COOLDOWN_MS + 32);
    assert.equal(wheel.push(10), 1, "攒满 60 才切第二首");
});

test("方向去抖：反向滚需要在新方向上重新攒满阈值", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(50), 0, "正向攒了 50");

    clock.set(10);
    assert.equal(wheel.push(-50), 0, "反向清空累计：-50 不够 -60");

    clock.set(20);
    assert.equal(wheel.push(-10), -1, "反向攒到 -60 才触发上一首");
});

test("触控板惯性：一次划动的整段事件流只切一首", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    // 模拟真实惯性流：幅度递减、间隔 16ms、持续约 1.2 秒
    // 第二段（80 76 70 62 ...）幅度回升，物理上更像「又划了一下」；
    // 但它每一个事件都 < NOTCH_MAGNITUDE（90），仍属惯性流，且整段落在第一段的
    // 700ms 冷却窗里 —— 所以新模型下这里的期望仍是「只切一首」。
    // 若哪天把阈值调到 90 以下，这段会被当成第二次独立刻度，断言就要跟着改。
    const deltas = [
        52, 41, 33, 27, 21, 17, 13, 10, 8, 6, 5, 4, 4, 3, 3, 2, 2, 2, 1, 1,
        80, 76, 70, 62, 55, 48, 40, 33, 26, 20, 15, 11, 8, 6, 5, 4, 3, 2, 2, 1,
    ];

    const actions: number[] = [];
    deltas.forEach((delta, order) => {
        clock.set(order * 16);
        const action = wheel.push(delta);
        if (action !== 0) {
            actions.push(action);
        }
    });

    assert.deepEqual(actions, [1], "整段惯性只应切一首");
});

test("停顿视为新手势：累计值归零，不会跨停顿攒阈值", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(50), 0);

    // 停顿超过 settleMs 后继续同方向：从 0 开始攒
    clock.set(DEFAULT_WHEEL_SETTLE_MS + 1);
    assert.equal(wheel.push(50), 0, "停顿后 50 不该接到上一个 50 上");
    clock.set(DEFAULT_WHEEL_SETTLE_MS + 11);
    assert.equal(wheel.push(10), 1);
});

test("无效应答：deltaY 为 0 / NaN 时忽略，且不影响累计", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(50), 0);
    clock.set(5);
    assert.equal(wheel.push(0), 0);
    clock.set(6);
    assert.equal(wheel.push(Number.NaN), 0);
    clock.set(7);
    assert.equal(wheel.push(10), 1, "无效事件没有打断累计");
});

test("触控板惯性（8ms 密集流）：整段只切一首", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    // 真实触控板一次两指滑动的原始事件流：幅度严格递减、间隔 8ms。
    // 这是「划一下切一首」的最小可信模型 —— 千万别按「一格 = 一个事件」去想。
    const deltas = [52, 41, 33, 27, 21, 17, 13, 10, 8, 6, 5, 4, 3, 2, 1];

    const actions: number[] = [];
    deltas.forEach((delta, order) => {
        clock.set(order * 8);
        const action = wheel.push(delta);
        if (action !== 0) {
            actions.push(action);
        }
    });

    assert.deepEqual(actions, [1], "整段惯性只能切一首（累计 60 时触发一次，余下全在冷却内）");
});

test("快速连滚三格（每 150ms 一格 120px）：三格都要切", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    /**
     * 用户很常见的一个动作：手指连推三下滚轮想跳三首。
     * 每格都是**满量程**（120px，>= 阈值），和惯性残留（个位数）在幅度上完全不同，
     * 所以这里不该被冷却窗当成同一次划动吞掉。
     */
    const actions: number[] = [];
    [0, 150, 300].forEach((at) => {
        clock.set(at);
        const action = wheel.push(120);
        if (action !== 0) {
            actions.push(action);
        }
    });

    assert.deepEqual(actions, [1, 1, 1], "三格满量程滚动应产生三次切歌");
});

test("自由滚轮飞快空转（每 60ms 一格）：允许只切两首", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    /**
     * 60ms < `NOTCH_GAP_MS`（90ms）：中间那格被判成「同一个刻度被拆成多个事件 /
     * 飞快空转」，只认第一次。
     *
     * 这是**刻意保留**的保守取舍：把间隔压到 0 会让一格被拆成两个事件时切两首，
     * 那种误切比少切一首更烦人。人手连推三格的实测间隔是 100~200ms，
     * 落在 90ms 之上，所以正常操作不受影响。
     */
    const actions: number[] = [];
    [0, 60, 120].forEach((at) => {
        clock.set(at);
        const action = wheel.push(120);
        if (action !== 0) {
            actions.push(action);
        }
    });

    assert.deepEqual(actions, [1, 1], "第 1、3 格生效，第 2 格（60ms）被丢");
});

test("满量程刻度之后的惯性尾巴：尾巴被冷却窗挡住，不再多切", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    const actions: number[] = [];
    // 第一格是满量程刻度，后面三个是同一物理动作的残余惯性（亚刻度幅度）
    const events: Array<[number, number]> = [
        [0, 120],
        [16, 30],
        [32, 30],
        [240, 20],
    ];
    events.forEach(([at, delta]) => {
        clock.set(at);
        const action = wheel.push(delta);
        if (action !== 0) {
            actions.push(action);
        }
    });

    assert.deepEqual(actions, [1], "只切一首：尾巴（30/30/20）全在 700ms 冷却窗内");
});

test("normalizeWheelDelta：行 / 页模式换算成像素", () => {
    // Chromium 几乎总是像素模式
    assert.equal(normalizeWheelDelta(120, 0), 120);
    // 行模式：一格 3 行 → 48px（不换算的话永远够不上任何阈值）
    assert.equal(normalizeWheelDelta(3, 1), 3 * WHEEL_LINE_HEIGHT_PX);
    assert.equal(normalizeWheelDelta(-3, 1), -3 * WHEEL_LINE_HEIGHT_PX);
    // 页模式：1 页 = 100px
    assert.equal(normalizeWheelDelta(1, 2), WHEEL_PAGE_HEIGHT_PX);
    // 未知 / 缺省 deltaMode 按像素处理，不能翻译成 0
    assert.equal(normalizeWheelDelta(120), 120);
    assert.equal(normalizeWheelDelta(120, 99), 120);
});

test("normalize 之后行模式也能切歌（单位问题不能变成「滚轮失效」）", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    // Firefox / 部分驱动的行模式：一格 3 行 = 48px，攒两格过阈值
    clock.set(0);
    assert.equal(wheel.push(normalizeWheelDelta(3, 1)), 0);
    clock.set(16);
    assert.equal(wheel.push(normalizeWheelDelta(3, 1)), 1);
});

test("冷却窗边界：间隔等于 cooldownMs 就允许再次触发", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    const actions: number[] = [];
    // 每格间隔恰好一个冷却窗：这是「慢慢滚」的下限，必须每格都生效
    [0, DEFAULT_WHEEL_COOLDOWN_MS, DEFAULT_WHEEL_COOLDOWN_MS * 2].forEach((at) => {
        clock.set(at);
        const action = wheel.push(120);
        if (action !== 0) {
            actions.push(action);
        }
    });

    assert.deepEqual(actions, [1, 1, 1], "间隔 >= cooldownMs 时每一格都该切一首");
});

test("满量程刻度 + 8ms 惯性尾巴（40/30/20）：尾巴不得再触发第二次", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    /**
     * 这是「按事件量级分流」的**关键副作用**，必须亲眼看到断言而不是信用例编号。
     *
     * 一次鼠标滚轮刻度（120px）之后，某些设备/平滑滚动会紧接着吐出几个亚刻度幅度
     * 的余波事件（8ms 间隔，40/30/20）。它们走惯性流那条路，而两条路共用
     * `lastTriggerAt` —— 刻度刚把 `lastTriggerAt` 推到 t=0，余波就全部落进
     * 700ms 冷却窗，一个都不能切歌。如果两条路各记各的时间戳，这里会切 2 首。
     */
    const events: Array<[number, number]> = [
        [0, 120],
        [8, 40],
        [16, 30],
        [24, 20],
    ];

    const actions: number[] = [];
    events.forEach(([at, delta]) => {
        clock.set(at);
        const action = wheel.push(delta);
        if (action !== 0) {
            actions.push(action);
        }
    });

    assert.deepEqual(actions, [1], "一次刻度 + 8ms 余波 = 一次切歌");
});

test("刻度间隔边界：>= NOTCH_GAP_MS 才认作两个独立刻度", () => {
    const early = createClock();
    const wheelEarly = createWheelSwitch({ now: early.now });
    early.set(0);
    assert.equal(wheelEarly.push(120), 1);
    early.set(89);
    assert.equal(wheelEarly.push(120), 0, "89ms < 90ms：判成同一刻度被拆开，丢弃");

    const onTime = createClock();
    const wheelOnTime = createWheelSwitch({ now: onTime.now });
    onTime.set(0);
    assert.equal(wheelOnTime.push(120), 1);
    onTime.set(NOTCH_GAP_MS);
    assert.equal(wheelOnTime.push(120), 1, "刚好 90ms：算两个独立刻度");
});

test("方向反转：上一首之后 150ms 反向滚，不该被冷却吞掉", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    // 用户「滚过头了，往回滚一格」：这是两次明确的主动作，700ms 冷却窗不该拦住
    clock.set(0);
    assert.equal(wheel.push(-120), -1, "向上滚 = 上一首");
    clock.set(150);
    assert.equal(wheel.push(120), 1, "150ms 后反向滚 = 下一首");
});

test("normalizeWheelDelta：行 48 / 页 300 / 像素 120（钉住换算数值）", () => {
    /**
     * 这里**故意写死数字**而不是 `3 * WHEEL_LINE_HEIGHT_PX`：
     * 用常量乘回去是自证（常量改成 8，断言也跟着变绿，用户却滚不动了）。
     */
    assert.equal(normalizeWheelDelta(3, 1), 48, "行模式 3 行 = 48px");
    assert.equal(normalizeWheelDelta(3, 2), 300, "页模式 3 页 = 300px");
    assert.equal(normalizeWheelDelta(120, 0), 120, "像素模式原样");
    assert.equal(normalizeWheelDelta(-3, 1), -48, "方向不能丢");
});

test("reset：清空累计与冷却", () => {
    const clock = createClock();
    const wheel = createWheelSwitch({ now: clock.now });

    clock.set(0);
    assert.equal(wheel.push(120), 1, "触发后进入冷却");

    wheel.reset();

    clock.set(10);
    assert.equal(wheel.push(120), 1, "reset 之后冷却也一并清掉了");
});

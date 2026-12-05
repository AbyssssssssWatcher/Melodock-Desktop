/**
 * @file renderer/core/home-feed/__tests__/day-seed.test.ts
 * @description
 * `day-seed` 的纯函数单测：本地日期天序号（同日稳定 / 跨天变化 / 跨月跨年不崩）、
 * 非负取模、按天选一个、按天确定性打乱。**不依赖网络、不依赖真实时间**。
 *
 * 运行：`node scripts/run-tests.mjs`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    getDayIndex,
    getDaySeed,
    nonNegativeMod,
    pickByDay,
    shuffleByDay,
} from "../day-seed";

test("day-seed：同一天（任意时刻）天序号相同", () => {
    const morning = new Date(2026, 11, 5, 8, 30, 0);
    const night = new Date(2026, 11, 5, 23, 59, 59);
    assert.equal(getDayIndex(morning), getDayIndex(night), "同一天的不同时刻必须同一天序号");
    // 别名一致
    assert.equal(getDaySeed(morning), getDayIndex(morning));
});

test("day-seed：相邻两天相差 1", () => {
    const d1 = getDayIndex(new Date(2026, 11, 5));
    const d2 = getDayIndex(new Date(2026, 11, 6));
    assert.equal(d2 - d1, 1, "第二天必须恰好 +1");
    assert.equal(Number.isInteger(d1), true, "天序号必须是整数");
});

test("day-seed：跨月 / 跨年 / 闰日都不崩，且逐日 +1", () => {
    // 跨月：1/31 → 2/1
    assert.equal(
        getDayIndex(new Date(2026, 1, 1)) - getDayIndex(new Date(2026, 0, 31)),
        1,
        "跨月 1/31 → 2/1 必须 +1",
    );
    // 跨年：2025-12-31 → 2026-01-01
    assert.equal(
        getDayIndex(new Date(2026, 0, 1)) - getDayIndex(new Date(2025, 11, 31)),
        1,
        "跨年 12/31 → 1/1 必须 +1",
    );
    // 闰日：2024-02-28 → 2024-02-29（2024 是闰年）
    assert.equal(
        getDayIndex(new Date(2024, 1, 29)) - getDayIndex(new Date(2024, 1, 28)),
        1,
        "闰年 2/28 → 2/29 必须 +1",
    );
    // 非闰年 2/28 → 3/1
    assert.equal(
        getDayIndex(new Date(2026, 2, 1)) - getDayIndex(new Date(2026, 1, 28)),
        1,
        "非闰年 2/28 → 3/1 必须 +1",
    );
});

test("day-seed：纪元之前返回负整数，不抛异常", () => {
    const before = getDayIndex(new Date(2023, 11, 31)); // 2024 纪元的前一天
    assert.equal(Number.isInteger(before), true);
    assert.equal(before, -1, "纪元前一天 = -1");
});

test("day-seed：nonNegativeMod 把负数映射到非负区间", () => {
    assert.equal(nonNegativeMod(0, 5), 0);
    assert.equal(nonNegativeMod(7, 5), 2);
    assert.equal(nonNegativeMod(-1, 5), 4, "负数取模必须回正");
    assert.equal(nonNegativeMod(-6, 5), 4);
    // 非法长度 / 非法值都回 0，绝不产生 NaN
    assert.equal(nonNegativeMod(3, 0), 0);
    assert.equal(nonNegativeMod(3, Number.NaN), 0);
    assert.equal(nonNegativeMod(Number.NaN, 5), 0);
});

test("day-seed：pickByDay 同日同值、相邻两天不同（列表长度 > 1）", () => {
    const list = ["a", "b", "c", "d", "e"];
    // 同一 dayIndex 重复取 → 同值
    assert.equal(pickByDay(list, 3), pickByDay(list, 3));
    // 相邻两天 → 不同元素（长度 5 > 1，索引 +1 必不同）
    assert.notEqual(pickByDay(list, 3), pickByDay(list, 4));
    // 空列表 → undefined，不崩
    assert.equal(pickByDay([], 3), undefined);
    // 负数种子也能选
    assert.ok(list.includes(pickByDay(list, -1) as string));
});

test("day-seed：shuffleByDay 同日同序、跨天变，且不修改入参", () => {
    const list = ["0", "1", "2", "3", "4", "5", "6", "7"];
    const snapshot = [...list];

    const a = shuffleByDay(list, 100);
    const b = shuffleByDay(list, 100);
    const c = shuffleByDay(list, 101);

    assert.deepEqual(a, b, "同一天两次打乱顺序必须一致（确定性）");
    assert.notDeepEqual(a, c, "相邻两天顺序必须变化");
    assert.deepEqual(list, snapshot, "打乱不能修改入参");
    // 打乱只是换序，元素集合不变
    assert.deepEqual([...a].sort(), [...snapshot].sort(), "元素集合不变");
});

test("day-seed：shuffleByDay 对长度 <= 1 的列表原样返回副本", () => {
    assert.deepEqual(shuffleByDay([], 5), []);
    const single = ["only"];
    const out = shuffleByDay(single, 5);
    assert.deepEqual(out, ["only"]);
    assert.notEqual(out, single, "返回新数组（副本），不共享引用");
});

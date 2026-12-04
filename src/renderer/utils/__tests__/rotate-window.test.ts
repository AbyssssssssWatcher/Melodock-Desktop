/**
 * @file renderer/utils/__tests__/rotate-window.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/utils/__tests__/rotate-window.test.ts`
 *
 * 环形窗口的纯函数单测。这条规则是「探索页换一批」的全部数学依据，钉住三件事：
 * 1. `round === 0` 与旧行为（`slice(0, count)`）完全一致；
 * 2. 池子比窗口长时，每一轮的起点都往后挪一个窗口（并在末尾绕回）；
 * 3. 池子不够长 / `count` 非法时不产生「有洞数组」，也不打乱顺序。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { rotateWindow } from "../rotate-window";

/** 造一个 0..n-1 的池子 */
function pool(n: number): number[] {
    return Array.from({ length: n }, (_, index) => index);
}

test("1. round=0 必须等于 slice(0, count)：A1 默认态零回归", () => {
    const list = pool(100);
    assert.deepEqual(rotateWindow(list, 0, 30), list.slice(0, 30));
    assert.deepEqual(rotateWindow(list, 0, 8), list.slice(0, 8));
    // 负数轮次也按第一次读处理（起点不能越界）
    assert.deepEqual(rotateWindow(list, -3, 30), list.slice(0, 30));
});

test("2. 每一轮的起点往后挪一个窗口，末尾绕回开头", () => {
    const list = pool(100);
    assert.deepEqual(rotateWindow(list, 1, 30), list.slice(30, 60));
    assert.deepEqual(rotateWindow(list, 2, 30), list.slice(60, 90));
    // 90 + 30 越界 → 绕回：90..99 + 0..19
    assert.deepEqual(rotateWindow(list, 3, 30), [...list.slice(90, 100), ...list.slice(0, 20)]);
    // 4 * 30 % 100 = 20
    assert.equal(rotateWindow(list, 4, 30)[0], 20);
});

test("3. 相邻两轮不重叠（池子足够大时），窗口长度恒定", () => {
    const list = pool(100);
    const first = rotateWindow(list, 1, 30);
    const second = rotateWindow(list, 2, 30);
    assert.equal(first.length, 30);
    assert.equal(second.length, 30);
    assert.equal(first.filter((item) => second.includes(item)).length, 0);
});

test("4. 池子不够长（<= count）时原样返回，不轮转也不报错", () => {
    assert.deepEqual(rotateWindow([1, 2, 3], 5, 8), [1, 2, 3]);
    assert.deepEqual(rotateWindow([1, 2, 3], 0, 8), [1, 2, 3]);
    assert.deepEqual(rotateWindow([], 7, 8), []);
});

test("5. count 非法（0 / 负数 / NaN）回空数组，不留 undefined 空洞", () => {
    const list = pool(10);
    assert.deepEqual(rotateWindow(list, 1, 0), []);
    assert.deepEqual(rotateWindow(list, 1, -5), []);
    assert.deepEqual(rotateWindow(list, 1, Number.NaN), []);
    assert.deepEqual(rotateWindow(list, Number.NaN, 3), [0, 1, 2], "NaN 轮次按第一次读处理");
});

test("6. 不修改入参（纯函数）", () => {
    const list = pool(10);
    const snapshot = [...list];
    rotateWindow(list, 3, 4);
    assert.deepEqual(list, snapshot);
});

/**
 * @file 同步减少保护纯函数单测（`evaluateSyncShrink`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/shrink-guard.test.ts`
 *
 * 覆盖 plan W5 §7.7 要求：
 * - `removed == threshold` 触发、`threshold - 1` 不触发；
 * - `remoteCount == 0` 不触发（空结果交给 `emptyBlocked`）；
 * - 本地为空 / 阈值 `<= 0` 不触发；
 * - removed 列表正确（跨平台不同 id、重复项只出现一次）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    DEFAULT_SYNC_SHRINK_THRESHOLD,
    evaluateSyncShrink,
    normalizeSyncShrinkThreshold,
    syncShrinkRefKey,
} from "../shrink-guard";

/** 造一首歌 */
function item(platform: string, id: string, title?: string) {
    return { platform, id, ...(title ? { title } : {}) };
}

/** 本地 10 首（wy S0…S9） */
function localTen() {
    return Array.from({ length: 10 }, (_, index) => item("wy", `S${index}`, `歌 S${index}`));
}

test("removed == threshold 触发拦截", () => {
    const result = evaluateSyncShrink({
        localItems: localTen(),
        remoteItems: localTen().slice(0, 5),
        threshold: 5,
    });

    assert.equal(result.shrink, true);
    assert.equal(result.localCount, 10);
    assert.equal(result.remoteCount, 5);
    assert.equal(result.removed.length, 5);
    assert.deepEqual(
        result.removed.map((entry) => entry.id),
        ["S5", "S6", "S7", "S8", "S9"],
    );
});

test("removed == threshold - 1 不触发（放行全量替换）", () => {
    const result = evaluateSyncShrink({
        localItems: localTen(),
        remoteItems: localTen().slice(0, 6),
        threshold: 5,
    });

    assert.equal(result.removed.length, 4);
    assert.equal(result.shrink, false);
});

test("平台返回空数组不触发（空结果走 emptyBlocked，不弹减少窗）", () => {
    const result = evaluateSyncShrink({
        localItems: localTen(),
        remoteItems: [],
        threshold: 1,
    });

    assert.equal(result.remoteCount, 0);
    assert.equal(result.removed.length, 10);
    assert.equal(result.shrink, false);
});

test("本地为空 / 阈值为 0 或负数时不触发", () => {
    assert.equal(
        evaluateSyncShrink({ localItems: [], remoteItems: localTen(), threshold: 5 }).shrink,
        false,
    );
    assert.equal(
        evaluateSyncShrink({ localItems: localTen(), remoteItems: [], threshold: 0 }).shrink,
        false,
    );
    assert.equal(
        evaluateSyncShrink({
            localItems: localTen(),
            remoteItems: localTen().slice(0, 1),
            threshold: -3,
        }).shrink,
        false,
    );
});

test("removed 列表跨平台按 platform+id 求差，带标题", () => {
    // 本地：wy S0..S4 + tx T0..T4；远端只保留 wy S0..S4 + tx T0
    const localItems = [
        ...Array.from({ length: 5 }, (_, index) => item("wy", `S${index}`, `网易 ${index}`)),
        ...Array.from({ length: 5 }, (_, index) => item("tx", `T${index}`, `QQ ${index}`)),
    ];
    const remoteItems = [
        ...Array.from({ length: 5 }, (_, index) => item("wy", `S${index}`, `网易 ${index}`)),
        item("tx", "T0", "QQ 0"),
    ];

    const result = evaluateSyncShrink({ localItems, remoteItems, threshold: 4 });

    assert.equal(result.localCount, 10);
    assert.equal(result.remoteCount, 6);
    assert.deepEqual(
        result.removed.map((entry) => `${entry.platform}:${entry.id}`),
        ["tx:T1", "tx:T2", "tx:T3", "tx:T4"],
    );
    assert.equal(result.removed[0].title, "QQ 1");
    assert.equal(result.shrink, true);
});

test("重复引用只计一次 removed，远端重复不影响 remoteCount", () => {
    const result = evaluateSyncShrink({
        localItems: [
            item("wy", "A"),
            item("wy", "A"),
            item("wy", "B"),
            item("wy", "C"),
        ],
        remoteItems: [item("wy", "A"), item("wy", "A")],
        threshold: 2,
    });

    // localCount 是原始合法引用条数（4），removed 去重后是 [B,C]
    assert.equal(result.localCount, 4);
    assert.equal(result.remoteCount, 1);
    assert.deepEqual(result.removed.map((entry) => entry.id), ["B", "C"]);
    assert.equal(result.shrink, true);
});

test("远端换了一批新歌（数量不变但本地内容大量丢失）同样触发", () => {
    const result = evaluateSyncShrink({
        localItems: localTen(),
        remoteItems: Array.from({ length: 10 }, (_, index) => item("wy", `N${index}`)),
        threshold: 5,
    });

    assert.equal(result.localCount, 10);
    assert.equal(result.remoteCount, 10);
    assert.equal(result.removed.length, 10);
    assert.equal(result.shrink, true);
});

test("阈值归一：非法值回退默认，小数向下取整，<=0 保留", () => {
    assert.equal(normalizeSyncShrinkThreshold(undefined), DEFAULT_SYNC_SHRINK_THRESHOLD);
    assert.equal(normalizeSyncShrinkThreshold(Number.NaN), DEFAULT_SYNC_SHRINK_THRESHOLD);
    assert.equal(normalizeSyncShrinkThreshold(Infinity, 7), 7);
    assert.equal(normalizeSyncShrinkThreshold("8.9"), 8);
    assert.equal(normalizeSyncShrinkThreshold(0), 0);
    assert.equal(normalizeSyncShrinkThreshold(-1), -1);
});

test("比较主键与 platform / id 内容无关（NUL 分隔）", () => {
    assert.equal(syncShrinkRefKey({ platform: "wy", id: "a:b" }), "wy\u0000a:b");
    assert.notEqual(
        syncShrinkRefKey({ platform: "wy", id: "a:b" }),
        syncShrinkRefKey({ platform: "wy:a", id: "b" }),
    );
});

test("脏数据（缺 platform / id）被忽略，不影响计数", () => {
    const result = evaluateSyncShrink({
        localItems: [
            item("wy", "A"),
            { platform: "", id: "B" } as any,
            { platform: "wy", id: "" } as any,
            undefined as any,
        ],
        remoteItems: [item("wy", "A")],
        threshold: 5,
    });

    assert.equal(result.localCount, 1);
    assert.equal(result.remoteCount, 1);
    assert.equal(result.removed.length, 0);
    assert.equal(result.shrink, false);
});
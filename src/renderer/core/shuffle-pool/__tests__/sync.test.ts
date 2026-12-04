/**
 * @file renderer/core/shuffle-pool/__tests__/sync.test.ts
 * @description
 * 「该不该跑一轮」与「这轮给多少预算」的纯函数单测（**零 IO**）。
 *
 * 覆盖真机事故：上一轮跑到一半被杀 → 库里 3043 首歌 / 68 张歌单，
 * `lastRunAt` 却是 null → 每次启动都被判成冷启动、反复跑满预算。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/sync.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { resolveRunBudget, resolveSyncBasis } from "../sync";
import { POOL } from "../consts";

test("resolveSyncBasis：优先取 lastRunAt", () => {
    assert.equal(
        resolveSyncBasis({ lastRunAt: 5000, lastProgressAt: 4000, songs: 100 }),
        5000,
    );
});

test("resolveSyncBasis：上一轮被打断（只有 lastProgressAt）也有基准", () => {
    assert.equal(resolveSyncBasis({ lastRunAt: null, lastProgressAt: 4000, songs: 3000 }), 4000);
});

test("resolveSyncBasis：两个 meta 都没有但有歌 → 用池内最新 updatedAt 兜底", () => {
    assert.equal(
        resolveSyncBasis({ songs: 3043, latestSongUpdatedAt: 9000, lastRunAt: null }),
        9000,
    );
});

test("resolveSyncBasis：池子是空的才是真冷启动（返回 null）", () => {
    // 有歌但没有时间戳 → 仍然给不出基准
    assert.equal(resolveSyncBasis({ songs: 0, latestSongUpdatedAt: 9000 }), null);
    assert.equal(resolveSyncBasis({ songs: 0 }), null);
    // 非法值一律当没有
    assert.equal(
        resolveSyncBasis({ songs: 10, lastRunAt: Number.NaN, latestSongUpdatedAt: -1 }),
        null,
    );
});

test("resolveRunBudget：池子空给冷启动预算，有歌给日常预算", () => {
    assert.equal(resolveRunBudget({ songs: 0 }), POOL.MAX_PLAYLISTS_PER_RUN);
    assert.equal(resolveRunBudget({ songs: 3043 }), POOL.PLAYLISTS_PER_RUN);
});

test("resolveRunBudget：调用方显式指定时钳进 [1, 硬上限]", () => {
    assert.equal(resolveRunBudget({ songs: 0, requested: 6 }), 6);
    assert.equal(resolveRunBudget({ songs: 0, requested: 0 }), 1);
    assert.equal(resolveRunBudget({ songs: 0, requested: -3 }), 1);
    assert.equal(
        resolveRunBudget({ songs: 0, requested: 9999 }),
        POOL.MAX_PLAYLISTS_PER_RUN,
    );
    // 非有限数按「没指定」处理
    assert.equal(resolveRunBudget({ songs: 0, requested: Number.NaN }), POOL.MAX_PLAYLISTS_PER_RUN);
});

test("resolveRunBudget：异常退出后（有歌无 lastRunAt）不会拿到冷启动预算", () => {
    // 这是真机事故的核心：3043 首歌 + lastRunAt null 曾被当成冷启动跑满预算
    const songs = 3043;
    assert.equal(resolveRunBudget({ songs }), POOL.PLAYLISTS_PER_RUN);
    assert.notEqual(resolveRunBudget({ songs }), POOL.MAX_PLAYLISTS_PER_RUN);
});

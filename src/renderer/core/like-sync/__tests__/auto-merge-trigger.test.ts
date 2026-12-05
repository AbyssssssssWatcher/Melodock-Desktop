/**
 * @file __tests__/auto-merge-trigger.test.ts
 * @description
 * 「进入『我喜欢』页自动拉取」薄触发层（`maybeTriggerAutoMergeOnFavoriteEnter`）的单测。
 *
 * 守四件事（与需求逐条对应）：
 * 1. **非「我喜欢」页不触发** —— 在别的歌单页不该发任何自动拉取请求；
 * 2. **页面未加载完成不触发** —— 避免用空列表当本地基线去规划；
 * 3. **进入「我喜欢」页触发一次** —— 正常路径会跑一遍合并；
 * 4. **1 分钟内重复进页只触发一次** —— 模块级节流窗口共享。
 *
 * 另外验证「无可用目标（未登录 / 未勾选）不触发合并」，作为「仅已登录且勾选」的下游保障。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/auto-merge-trigger.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { LIKED_TIMELINE_ORDER_MODE } from "../order-liked";
import {
    resetAutoLikedMergeState,
    type ILikedMergeRunResult,
    type IAutoLikedMergeTargets,
} from "../merge-liked";
import { maybeTriggerAutoMergeOnFavoriteEnter, type IAutoMergeTriggerOptions } from "../auto-merge-trigger";

/**
 * 造一个「空合并结果」桩（只关心是否被调用）。
 *
 * @returns 结果对象
 */
function stubMergeResult(): ILikedMergeRunResult {
    return {
        plan: {
            toAdd: [],
            existing: [],
            duplicates: [],
            failedPlatforms: [],
            partialPlatforms: [],
        },
        submitted: 0,
        written: true,
        attemptedPlatforms: [],
        orderMode: LIKED_TIMELINE_ORDER_MODE,
        reordered: false,
    };
}

/**
 * 造一个「有可用目标」的解析器（已登录 + 已勾选的结果）。
 *
 * @param platforms 平台列表
 * @returns 解析器
 */
function targetsResolver(
    platforms: string[] = ["wy"],
): () => Promise<IAutoLikedMergeTargets> {
    return async () => ({
        platforms,
        platformOrder: platforms,
        syncEnabled: true,
    });
}

test("[trigger] 非「我喜欢」页不触发（一个请求都不发）", async () => {
    resetAutoLikedMergeState();
    let calls = 0;
    const result = await maybeTriggerAutoMergeOnFavoriteEnter({
        isFavoriteSheet: false,
        pageReady: true,
        now: () => 1_000_000,
        resolveTargets: targetsResolver(),
        readLocalSongs: () => [],
        merge: async () => {
            calls += 1;
            return stubMergeResult();
        },
    });

    assert.equal(result, null);
    assert.equal(calls, 0, "不是「我喜欢」页时不得触发自动拉取");
});

test("[trigger] 页面未加载完成不触发", async () => {
    resetAutoLikedMergeState();
    let calls = 0;
    const result = await maybeTriggerAutoMergeOnFavoriteEnter({
        isFavoriteSheet: true,
        pageReady: false,
        now: () => 2_000_000,
        resolveTargets: targetsResolver(),
        readLocalSongs: () => [],
        merge: async () => {
            calls += 1;
            return stubMergeResult();
        },
    });

    assert.equal(result, null);
    assert.equal(calls, 0, "列表未加载完成时不得触发（防止用空列表当基线）");
});

test("[trigger] 进入「我喜欢」页触发一次合并", async () => {
    resetAutoLikedMergeState();
    let calls = 0;
    const result = await maybeTriggerAutoMergeOnFavoriteEnter({
        isFavoriteSheet: true,
        pageReady: true,
        now: () => 3_000_000,
        resolveTargets: targetsResolver(),
        readLocalSongs: () => [],
        merge: async () => {
            calls += 1;
            return stubMergeResult();
        },
    });

    assert.ok(result, "进入「我喜欢」页应触发并返回结果");
    assert.equal(calls, 1);
});

test("[trigger] 无可用目标（未登录 / 未勾选）不触发合并", async () => {
    resetAutoLikedMergeState();
    let calls = 0;
    const result = await maybeTriggerAutoMergeOnFavoriteEnter({
        isFavoriteSheet: true,
        pageReady: true,
        now: () => 4_000_000,
        resolveTargets: async () => null,
        readLocalSongs: () => [],
        merge: async () => {
            calls += 1;
            return stubMergeResult();
        },
    });

    assert.equal(result, null);
    assert.equal(calls, 0, "没有任何已登录且勾选的平台时不发请求");
});

test("[trigger] 1 分钟内重复进页只触发一次（节流共享）", async () => {
    resetAutoLikedMergeState();
    let calls = 0;
    let clock = 5_000_000;
    const options: IAutoMergeTriggerOptions = {
        isFavoriteSheet: true,
        pageReady: true,
        now: () => clock,
        resolveTargets: targetsResolver(),
        readLocalSongs: () => [],
        merge: async () => {
            calls += 1;
            return stubMergeResult();
        },
    };

    assert.ok(await maybeTriggerAutoMergeOnFavoriteEnter(options), "首次进入应触发");
    assert.equal(calls, 1);

    clock += 30_000; // 30 秒后再次进入（模拟来回切页）
    assert.equal(await maybeTriggerAutoMergeOnFavoriteEnter(options), null);
    assert.equal(calls, 1, "1 分钟内重复进页必须被节流");

    clock += 31_000; // 超过 1 分钟
    assert.ok(await maybeTriggerAutoMergeOnFavoriteEnter(options), "超过窗口后可再次触发");
    assert.equal(calls, 2);
});

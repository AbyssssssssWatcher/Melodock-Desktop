/**
 * @file renderer/core/recommend/__tests__/weight.test.ts
 * @description
 * 权重数学单测（**纯离线**）：开方压缩、dislike 惩罚、加权抽样。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/weight.test.ts`
 *
 * 这些数值是「用户口味」的口径，改一个数就等于换了推荐策略，
 * 所以每个公式都对着注释里的例子断言（0.5 → 0.71、0.1 → 0.32、1 次 dislike → 0.67）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    compressWeight,
    computeArtistWeight,
    computeSongWeight,
    dislikePenalty,
    representativeWeight,
    weightedPickIndex,
} from "../weight";
import { REC } from "../consts";

/** 允许的浮点误差 */
const EPS = 1e-9;

test("compressWeight：开方压缩（注释里的三个例子）", () => {
    // sqrt(0.5) ≈ 0.7071
    assert.ok(Math.abs(compressWeight(0.5) - 0.70710678) < 1e-6);
    // sqrt(0.1) ≈ 0.3162
    assert.ok(Math.abs(compressWeight(0.1) - 0.31622777) < 1e-6);
    // sqrt(1) = 1
    assert.equal(compressWeight(1), 1);
});

test("compressWeight：压缩但保持单调（听得多的一定权重高）", () => {
    const samples = [0.01, 0.05, 0.1, 0.2, 0.5, 0.9];
    const weights = samples.map((ratio) => compressWeight(ratio));
    for (let index = 1; index < weights.length; index += 1) {
        assert.ok(weights[index] > weights[index - 1], `第 ${index} 个权重没有变大`);
    }
    // 压缩的含义：占比差 5 倍时，权重差不到 5 倍
    assert.ok(weights[4] / weights[2] < 0.5 / 0.1);
});

test("compressWeight：非法入参一律 0（不返回 NaN）", () => {
    assert.equal(compressWeight(0), 0);
    assert.equal(compressWeight(-0.3), 0);
    assert.equal(compressWeight(Number.NaN), 0);
    assert.equal(compressWeight(Number.POSITIVE_INFINITY), 0);
});

test("compressWeight：占比 > 1（异常数据）被压回 1", () => {
    assert.equal(compressWeight(3), 1);
});

test("dislikePenalty：0/1/2/3 次的数值", () => {
    assert.equal(dislikePenalty(0), 1);
    assert.ok(Math.abs(dislikePenalty(1) - 1 / 1.5) < EPS); // 0.667
    assert.equal(dislikePenalty(2), 0.5);
    assert.equal(dislikePenalty(3), 0.4);
});

test("dislikePenalty：**永不归零**（合唱误伤时池子不能塌）", () => {
    for (const count of [1, 2, 5, 10, 100, 10_000]) {
        assert.ok(dislikePenalty(count) > 0, `${count} 次 dislike 把权重归零了`);
    }
});

test("dislikePenalty：非法入参当 0 次处理", () => {
    assert.equal(dislikePenalty(-1), 1);
    assert.equal(dislikePenalty(Number.NaN), 1);
});

test("computeArtistWeight：占比 × 惩罚", () => {
    // 49/181 ≈ 0.2707 → sqrt ≈ 0.5203
    const weight = computeArtistWeight(49, 181, 0);
    assert.ok(Math.abs(weight - Math.sqrt(49 / 181)) < 1e-9);

    // 同一歌手被 dislike 2 次 → 权重减半
    const penalized = computeArtistWeight(49, 181, 2);
    assert.ok(Math.abs(penalized - weight * 0.5) < 1e-9);

    // 但**不是 0**
    assert.ok(penalized > 0);
});

test("computeArtistWeight：totalPlays 为 0 时返回 0（冷启动不除零）", () => {
    assert.equal(computeArtistWeight(10, 0, 0), 0);
    assert.equal(computeSongWeight(10, 0), 0);
});

test("computeSongWeight：不乘 dislike 惩罚（歌曲级在过滤阶段剔除）", () => {
    assert.ok(Math.abs(computeSongWeight(9, 181) - Math.sqrt(9 / 181)) < 1e-9);
});

test("representativeWeight：多歌手里取最大值（合唱按主咖权重算）", () => {
    const weights: Record<string, number> = { 周杰伦: 0.52, 费玉清: 0.1 };
    const weight = representativeWeight("周杰伦/费玉清", (name) => weights[name] ?? 0);
    assert.equal(weight, 0.52);
});

test("representativeWeight：没有可解析歌手时落到地板值（不返回 0）", () => {
    assert.equal(representativeWeight("", () => 0), REC.WEIGHT_FLOOR);
    assert.equal(representativeWeight("查无此人", () => 0), REC.WEIGHT_FLOOR);
});

test("weightedPickIndex：空集合返回 -1", () => {
    assert.equal(weightedPickIndex([], () => 1, () => 0.5), -1);
});

test("weightedPickIndex：权重全 0 时退化成均匀随机（不返回 -1）", () => {
    const items = ["a", "b", "c"];
    for (const roll of [0, 0.2, 0.5, 0.99]) {
        const index = weightedPickIndex(items, () => 0, () => roll);
        assert.ok(index >= 0 && index < items.length, `roll=${roll} 得到 ${index}`);
    }
});

test("weightedPickIndex：按权重区间落点（确定性）", () => {
    const items = [
        { name: "heavy", weight: 9 },
        { name: "light", weight: 1 },
    ];
    // 总权重 10：roll=0.0 → 第一个；roll=0.95 → 第二个
    assert.equal(weightedPickIndex(items, (item) => item.weight, () => 0) % 2, 0);
    assert.equal(weightedPickIndex(items, (item) => item.weight, () => 0.95), 1);
});

test("weightedPickIndex：长跑下重权重被选中的次数明显更多（统计口径）", () => {
    const items = [
        { name: "heavy", weight: 0.8 },
        { name: "light", weight: 0.05 },
    ];
    let heavyHits = 0;
    // 确定性 LCG，避免用 Math.random 导致偶发 flake
    let state = 12345;
    const random = (): number => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
    for (let round = 0; round < 2000; round += 1) {
        if (weightedPickIndex(items, (item) => item.weight, random) === 0) {
            heavyHits += 1;
        }
    }
    const ratio = heavyHits / 2000;
    // 理论比例 0.8/0.85 ≈ 0.94，允许 ±5% 波动
    assert.ok(ratio > 0.85 && ratio < 1, `重权重占比 ${ratio.toFixed(3)} 不在预期区间`);
});

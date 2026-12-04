/**
 * @file renderer/core/home-feed/__tests__/quota.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/quota.test.ts`
 *
 * 配额是**产品写死的规则**（1 家全给 / 2 家对半 / 3 家均分），一旦算错，
 * 症状是「登录了两个平台但列表里几乎全是网易云的歌」—— 这种 bug 不会报错，
 * 只会让用户觉得「推荐不听话」，所以用测试把三条规则钉住。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { resolvePlatformQuotas } from "../quota";

/** 求和，用于断言「配额加起来必须正好等于总数」 */
function sum(quotas: Array<{ count: number }>): number {
    return quotas.reduce((acc, item) => acc + item.count, 0);
}

test("1. 只登录一个平台 → 全部 30 首给它", () => {
    const quotas = resolvePlatformQuotas(["wy"], 30);
    assert.deepEqual(quotas, [{ platform: "wy", count: 30 }]);
});

test("2. 登录两个平台 → 15 + 15", () => {
    const quotas = resolvePlatformQuotas(["wy", "tx"], 30);
    assert.deepEqual(quotas, [
        { platform: "wy", count: 15 },
        { platform: "tx", count: 15 },
    ]);
});

test("3. 登录三个平台 → 10 + 10 + 10（产品说的各 30% 归一化成均分）", () => {
    const quotas = resolvePlatformQuotas(["wy", "tx", "kg"], 30);
    assert.deepEqual(quotas, [
        { platform: "wy", count: 10 },
        { platform: "tx", count: 10 },
        { platform: "kg", count: 10 },
    ]);
    assert.equal(sum(quotas), 30);
});

test("4. 除不尽时余数给靠前的平台，且各家差值不超过 1", () => {
    // 31 首 / 3 家 = 10 余 1 → 11 + 10 + 10
    const quotas = resolvePlatformQuotas(["wy", "tx", "kg"], 31);
    assert.deepEqual(quotas.map((q) => q.count), [11, 10, 10]);
    assert.equal(sum(quotas), 31);

    // 32 / 3 = 10 余 2 → 11 + 11 + 10
    const quotas32 = resolvePlatformQuotas(["wy", "tx", "kg"], 32);
    assert.deepEqual(quotas32.map((q) => q.count), [11, 11, 10]);
    assert.equal(sum(quotas32), 32);
});

test("5. 任何情况下配额总和都等于总数（不超发、不漏发）", () => {
    const platformSets = [["wy"], ["wy", "tx"], ["wy", "tx", "kg"], ["wy", "tx", "kg", "kw"]];
    for (const platforms of platformSets) {
        for (let total = 1; total <= 40; total += 1) {
            const quotas = resolvePlatformQuotas(platforms, total);
            assert.equal(
                sum(quotas),
                total,
                `platforms=${platforms.join("/")} total=${total} 时配额总和不对`,
            );
        }
    }
});

test("6. 边界：平台为空 / 总数为 0 或负数 → 空配额（不崩、不返回占位）", () => {
    assert.deepEqual(resolvePlatformQuotas([], 30), []);
    assert.deepEqual(resolvePlatformQuotas(["wy"], 0), []);
    assert.deepEqual(resolvePlatformQuotas(["wy", "tx"], -5), []);
    // 脏输入：数组里混着空串
    assert.deepEqual(resolvePlatformQuotas(["wy", "", "tx"], 30), [
        { platform: "wy", count: 15 },
        { platform: "tx", count: 15 },
    ]);
});

test("7. 总数小于平台数时不超发（2 首分给 3 家 → 1 + 1 + 0）", () => {
    const quotas = resolvePlatformQuotas(["wy", "tx", "kg"], 2);
    assert.deepEqual(quotas.map((q) => q.count), [1, 1, 0]);
    assert.equal(sum(quotas), 2);
});

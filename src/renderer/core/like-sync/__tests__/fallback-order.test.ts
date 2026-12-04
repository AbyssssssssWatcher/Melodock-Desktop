/**
 * @file __tests__/fallback-order.test.ts
 * @description
 * T05 兜底顺序常量的单测：**顺序本身**、候选排布、以及与「展示顺序」的隔离。
 *
 * 守的是三件事：
 * 1. 顺序就是产品拍板的 `QQ → 网易云 → 酷狗 → 汽水 → 波点`（首元素 `tx`）；
 * 2. 候选排布 = 自身平台 → mirror 记忆 → 固定顺序（去重、保序）；
 * 3. `LIKE_FALLBACK_ORDER` 与 `order-liked.ts` 的展示顺序**取值不相同**
 *    （防「哪天有人把两套常量合并成一个」——那会让改兜底顺序悄悄改列表顺序）。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/fallback-order.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    LIKE_FALLBACK_ORDER,
    buildFallbackCandidateOrder,
    fallbackCandidateRank,
    isLikeFallbackPlatform,
    normalizeLikeFallbackPlatform,
    resolveCrossTargets,
} from "../fallback-order";
import { LIKED_TIMELINE_PLATFORM_ORDER } from "../order-liked";

test("[order] 兜底顺序 = tx → wy → kg → qishui → bodian（产品拍板，不可推翻）", () => {
    assert.deepEqual(
        [...LIKE_FALLBACK_ORDER],
        ["tx", "wy", "kg", "qishui", "bodian"],
        "兜底优先级固定为 QQ → 网易云 → 酷狗 → 汽水 → 波点",
    );
    assert.equal(LIKE_FALLBACK_ORDER[0], "tx", "QQ 必须在最前（写接口最稳）");
});

test("[order] 与展示顺序常量**不是同一套**：取值不同、首元素不同、不是同一个数组", () => {
    assert.notDeepEqual(
        [...LIKE_FALLBACK_ORDER],
        [...LIKED_TIMELINE_PLATFORM_ORDER],
        "兜底顺序与时间轴展示顺序不许相等（相等 = 被合并的前兆）",
    );
    assert.equal(LIKED_TIMELINE_PLATFORM_ORDER[0], "wy", "展示顺序仍以 wy 打头（= 拉取顺序）");
    assert.equal(LIKE_FALLBACK_ORDER[0], "tx", "兜底顺序以 tx 打头");
    assert.ok(
        (LIKE_FALLBACK_ORDER as readonly string[]) !==
            (LIKED_TIMELINE_PLATFORM_ORDER as readonly string[]),
        "两个常量必须是两个独立数组（不能互相引用）",
    );
});

test("[order] 常量是冻结的（运行期改不动，防止被别人 push 污染）", () => {
    assert.ok(Object.isFrozen(LIKE_FALLBACK_ORDER), "LIKE_FALLBACK_ORDER 必须 Object.freeze");
});

test("[order] 平台归一：大小写 / 空白 / 脏值", () => {
    assert.equal(normalizeLikeFallbackPlatform("  TX "), "tx");
    assert.equal(normalizeLikeFallbackPlatform("Qishui"), "qishui");
    assert.equal(normalizeLikeFallbackPlatform("kw"), null, "kw 不在兜底名单里");
    assert.equal(normalizeLikeFallbackPlatform("local"), null);
    assert.equal(normalizeLikeFallbackPlatform(""), null);
    assert.equal(normalizeLikeFallbackPlatform(undefined), null);
    assert.equal(normalizeLikeFallbackPlatform(123), null);
    assert.equal(isLikeFallbackPlatform("bodian"), true);
    assert.equal(isLikeFallbackPlatform("wy "), true);
    assert.equal(isLikeFallbackPlatform("mg"), false);
});

test("[order] 候选排布：自身平台最前，其余严格按兜底顺序", () => {
    assert.deepEqual(buildFallbackCandidateOrder({ sourcePlatform: "wy" }), [
        "wy",
        "tx",
        "kg",
        "qishui",
        "bodian",
    ]);
    assert.deepEqual(buildFallbackCandidateOrder({ sourcePlatform: "qishui" }), [
        "qishui",
        "tx",
        "wy",
        "kg",
        "bodian",
    ]);
});

test("[order] mirror 记忆排在自身平台之后、固定顺序之前（且不会重复）", () => {
    assert.deepEqual(
        buildFallbackCandidateOrder({ sourcePlatform: "wy", mirrorPlatform: "kg" }),
        ["wy", "kg", "tx", "qishui", "bodian"],
        "mirror=kg 必须插到 tx 前面（否则『记忆』等于没记）",
    );
    // mirror 与自身平台相同 → 去重，顺序不变
    assert.deepEqual(buildFallbackCandidateOrder({ sourcePlatform: "wy", mirrorPlatform: "wy" }), [
        "wy",
        "tx",
        "kg",
        "qishui",
        "bodian",
    ]);
});

test("[order] 脏 / 空平台：候选退化成完整兜底顺序（不抛错）", () => {
    assert.deepEqual(buildFallbackCandidateOrder({ sourcePlatform: "kw" }), [
        "tx",
        "wy",
        "kg",
        "qishui",
        "bodian",
    ]);
    assert.deepEqual(buildFallbackCandidateOrder({}), [
        "tx",
        "wy",
        "kg",
        "qishui",
        "bodian",
    ]);
});

test("[order] 顺位查询：用于诊断『为什么先写了 QQ』", () => {
    const order = buildFallbackCandidateOrder({ sourcePlatform: "wy", mirrorPlatform: "kg" });
    assert.equal(fallbackCandidateRank(order, "wy"), 0);
    assert.equal(fallbackCandidateRank(order, "kg"), 1);
    assert.equal(fallbackCandidateRank(order, "tx"), 2);
    assert.equal(fallbackCandidateRank(order, "kw"), -1);
});

test("[order] crossTargets（可选参数）只筛跨平台目标，不筛自身平台；不传 = 全量顺序", () => {
    assert.deepEqual(
        buildFallbackCandidateOrder({ sourcePlatform: "wy", crossTargets: ["kg"] }),
        ["wy", "kg"],
        "自身平台永远保留（它不叫跨平台匹配）",
    );
    assert.deepEqual(
        buildFallbackCandidateOrder({
            sourcePlatform: "wy",
            mirrorPlatform: "tx",
            crossTargets: ["kg"],
        }),
        ["wy", "kg"],
        "mirror 不在 crossTargets 里 → 不采纳",
    );
    assert.deepEqual(
        buildFallbackCandidateOrder({ sourcePlatform: "wy" }),
        ["wy", ...LIKE_FALLBACK_ORDER.filter((platform) => platform !== "wy")],
        "不传 = 完整兜底顺序",
    );

    assert.deepEqual(resolveCrossTargets(["KG", "kw", "kg"]), ["kg"], "归一 + 去重 + 丢脏值");
    assert.deepEqual(resolveCrossTargets([]), [...LIKE_FALLBACK_ORDER], "空数组 = 默认顺序");
    assert.deepEqual(resolveCrossTargets(["kw", "local"]), [...LIKE_FALLBACK_ORDER], "全是脏值 = 默认顺序");
});
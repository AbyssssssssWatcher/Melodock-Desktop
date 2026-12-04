/**
 * @file renderer/core/track-player/__tests__/failure-aggregation.test.ts
 * @description
 * 播放失败提示聚合（R6）的纯逻辑单测。
 *
 * 运行：`npx tsx --test src/renderer/core/track-player/__tests__/failure-aggregation.test.ts`
 *
 * 钉住：
 * 1. 单首失败静默（不 notify）；
 * 2. 普通队列连续失败到第 3 首才 notify，且同一轮只 notify 一次；
 * 3. 刷歌连续失败到第 2 首就 notify；
 * 4. reset 后重新计轮；
 * 5. 自动连跳上限：普通 3 / 刷歌 5。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    FailureAggregator,
    MAX_CONSECUTIVE_SKIPS,
    FAILURE_AGGREGATION_THRESHOLD,
    resolveMaxConsecutiveSkips,
    resolveFailureThreshold,
} from "../failure-aggregation";

test("① 单首失败静默（普通队列第一首失败不弹）", () => {
    const agg = new FailureAggregator();
    const result = agg.record("normal", { title: "A" });
    assert.equal(result.notify, false, "第一首失败不该弹");
    assert.equal(result.count, 1);
});

test("② 普通队列：第 3 首失败才弹，同一轮只弹一次", () => {
    const agg = new FailureAggregator();
    assert.equal(agg.record("normal", { title: "A" }).notify, false);
    assert.equal(agg.record("normal", { title: "B" }).notify, false);
    const third = agg.record("normal", { title: "C" });
    assert.equal(third.notify, true, "连续第 3 首失败弹概览");
    assert.equal(third.count, 3);
    // 同一轮继续失败：不重复弹
    assert.equal(agg.record("normal", { title: "D" }).notify, false, "同一轮不重复弹");
    assert.equal(agg.record("normal", { title: "E" }).notify, false);
});

test("③ 刷歌：连续第 2 首就弹（阈值 2）", () => {
    const agg = new FailureAggregator();
    assert.equal(agg.record("shuffle", { title: "A" }).notify, false);
    const second = agg.record("shuffle", { title: "B" });
    assert.equal(second.notify, true, "刷歌第 2 首失败就弹");
    assert.equal(second.threshold, 2);
    assert.equal(agg.record("shuffle", { title: "C" }).notify, false, "同一轮不重复弹");
});

test("④ reset 后重新计轮（成功起播 / 用户主动播放会 reset）", () => {
    const agg = new FailureAggregator();
    agg.record("normal", { title: "A" });
    agg.record("normal", { title: "B" });
    assert.equal(agg.record("normal", { title: "C" }).notify, true);
    agg.reset();
    assert.equal(agg.failureCount, 0);
    assert.equal(agg.record("normal", { title: "A2" }).notify, false);
    assert.equal(agg.record("normal", { title: "B2" }).notify, false);
    assert.equal(agg.record("normal", { title: "C2" }).notify, true, "reset 后新一轮再弹一次");
});

test("⑤ 自动连跳上限：普通 3 / 刷歌 5（3→5）", () => {
    assert.equal(resolveMaxConsecutiveSkips("normal"), 3);
    assert.equal(resolveMaxConsecutiveSkips("shuffle"), 5);
    assert.equal(MAX_CONSECUTIVE_SKIPS.shuffle, 5, "刷歌连跳上限必须是 5");
    assert.equal(MAX_CONSECUTIVE_SKIPS.normal, 3);
});

test("⑥ 提示阈值常量：普通 3 / 刷歌 2", () => {
    assert.equal(resolveFailureThreshold("normal"), 3);
    assert.equal(resolveFailureThreshold("shuffle"), 2);
    assert.equal(FAILURE_AGGREGATION_THRESHOLD.normal, 3);
    assert.equal(FAILURE_AGGREGATION_THRESHOLD.shuffle, 2);
});

test("⑦ 明细：保留本轮失败明细（供查看失败明细），reset 后清空", () => {
    const agg = new FailureAggregator();
    agg.record("normal", { title: "A", platform: "wy", message: "x" });
    agg.record("normal", { title: "B", platform: "tx", message: "y" });
    const details = agg.getDetails();
    assert.equal(details.length, 2);
    assert.equal(details[0].title, "A");
    agg.reset();
    assert.equal(agg.getDetails().length, 0);
});

test("⑧ 明细有上限，连续失败不会无限增长", () => {
    const agg = new FailureAggregator(3);
    for (let i = 0; i < 10; i += 1) {
        agg.record("normal", { title: `S${i}` });
    }
    assert.equal(agg.getDetails().length, 3);
});

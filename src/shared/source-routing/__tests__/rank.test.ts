/**
 * @file shared/source-routing/__tests__/rank.test.ts
 * @description
 * 排序引擎（纯函数）单测，对应 `docs/SOURCE-ROUTING-DESIGN.md` §9 P1 验收：
 * 冷启动 = 基线顺序、样本不足不越位、平局确定性、manual 缺项追加末尾、两种自动模式差异。
 *
 * 运行：
 * `npx tsx --test src/shared/source-routing/__tests__/rank.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    DEFAULT_MIN_SAMPLES,
    rankPlatforms,
    rankSources,
    type IStatSummary,
    type RoutingMode,
} from "../rank";

/** 构造统计摘要；successRate 由 requests/successes 现算，sampled 按默认阈值标 */
function stat(requests: number, successes: number, avgLatencyMs: number): IStatSummary {
    return {
        requests,
        successes,
        successRate: requests > 0 ? successes / requests : 0,
        avgLatencyMs,
        sampled: requests >= DEFAULT_MIN_SAMPLES,
    };
}

/** 便捷构造源列表：[id, baselineOrder] */
function src(id: string, baselineOrder: number): { sourceId: string; baselineOrder: number } {
    return { sourceId: id, baselineOrder };
}

/** 固定序列 rng：按传入顺序循环取值，用于可复现的随机平局测试 */
function seqRng(values: number[]): () => number {
    let i = 0;
    return () => values[i++ % values.length];
}

test("常数：DEFAULT_MIN_SAMPLES = 3", () => {
    assert.equal(DEFAULT_MIN_SAMPLES, 3);
});

test("冷启动：stats 为空 → 纯基线顺序（旧行为）", () => {
    const result = rankSources({
        sources: [src("c", 2), src("a", 0), src("b", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: {},
    });
    assert.deepEqual(result, ["a", "b", "c"]);
});

test("冷启动：所有项 requests < minSamples → 仍是纯基线顺序（不是按请求数）", () => {
    const result = rankSources({
        sources: [src("c", 2), src("a", 0), src("b", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: {
            // 全部样本不足，且请求数/成功率各不相同，仍不得改变基线顺序
            a: stat(2, 2, 10),
            b: stat(1, 0, 5000),
            c: stat(2, 0, 9000),
        },
    });
    assert.deepEqual(result, ["a", "b", "c"]);
});

test("冷启动（auto_latency）：全部样本不足 → 纯基线顺序", () => {
    const result = rankSources({
        sources: [src("c", 2), src("a", 0), src("b", 1)],
        mode: "auto_latency",
        manualOrder: [],
        stats: { a: stat(1, 1, 10), b: stat(2, 2, 20) },
    });
    assert.deepEqual(result, ["a", "b", "c"]);
});

test("样本不足不越位（部分）：已采样项在前，未采样项落末尾", () => {
    const result = rankSources({
        sources: [src("a", 0), src("b", 1), src("c", 2)],
        mode: "auto_success",
        manualOrder: [],
        stats: {
            a: stat(10, 9, 100), // 采样，成功率 0.9
            b: stat(2, 2, 10), // 样本不足（<3）
            c: stat(10, 5, 10), // 采样，成功率 0.5
        },
    });
    // b 虽然 baselineOrder=1 早于 c=2，但样本不足 → 落到末尾
    assert.deepEqual(result, ["a", "c", "b"]);
});

test("样本不足不越位：新增项即使 baselineOrder 最小也必须落在末尾", () => {
    const result = rankSources({
        sources: [src("fresh", 0), src("old", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: { old: stat(10, 9, 100) },
    });
    assert.deepEqual(result, ["old", "fresh"]);
});

test("无样本成功率按 0，但不参与「已采样」：requests=0 落到已采样项之后", () => {
    const result = rankSources({
        sources: [src("a", 0), src("zero", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: {
            a: stat(10, 0, 10), // 采样但全失败，成功率 0
            zero: { requests: 0, successes: 0, successRate: 0, avgLatencyMs: 0, sampled: false },
        },
    });
    // 已采样的 a（哪怕成功率 0）仍在无样本的 zero 之前
    assert.deepEqual(result, ["a", "zero"]);
});

test("auto_success：成功率降序优先", () => {
    const result = rankSources({
        sources: [src("low", 0), src("high", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: { low: stat(10, 2, 10), high: stat(10, 9, 900) },
    });
    assert.deepEqual(result, ["high", "low"]);
});

test("auto_success：成功率相同 → requests 不再参与（平局回到 baselineOrder）", () => {
    const result = rankSources({
        sources: [src("few", 0), src("many", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: { few: stat(4, 2, 10), many: stat(10, 5, 10) }, // 均 0.5、延迟相同，请求数不同
    });
    // requests 已从次级键移除 → 平局按 baselineOrder（few=0 早于 many=1）
    assert.deepEqual(result, ["few", "many"]);
});

test("auto_success：成功率相同 → 平均延迟升序（压过 baselineOrder）", () => {
    const result = rankSources({
        sources: [src("slow", 0), src("fast", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: { slow: stat(10, 5, 300), fast: stat(10, 5, 100) },
    });
    assert.deepEqual(result, ["fast", "slow"]);
});

test("auto_latency：平均延迟升序优先（压过成功率）", () => {
    const result = rankSources({
        sources: [src("accurate_slow", 0), src("rough_fast", 1)],
        mode: "auto_latency",
        manualOrder: [],
        stats: {
            accurate_slow: stat(10, 10, 900), // 成功率 1.0，但慢
            rough_fast: stat(10, 5, 50), // 成功率 0.5，但快
        },
    });
    assert.deepEqual(result, ["rough_fast", "accurate_slow"]);
});

test("两种自动模式产生不同顺序（同一份 stats）", () => {
    const input = {
        sources: [src("a", 0), src("b", 1)],
        manualOrder: [] as string[],
        stats: {
            a: stat(10, 10, 900), // 成功率最高、最慢
            b: stat(10, 5, 50), // 成功率较低、最快
        },
    };
    const bySuccess = rankSources({ ...input, mode: "auto_success" });
    const byLatency = rankSources({ ...input, mode: "auto_latency" });
    assert.deepEqual(bySuccess, ["a", "b"]);
    assert.deepEqual(byLatency, ["b", "a"]);
    assert.notDeepEqual(bySuccess, byLatency);
});

test("auto_latency：平均延迟只统计成功样本（全失败者按 +∞ 最慢）", () => {
    const result = rankSources({
        sources: [src("allfail", 0), src("ok", 1)],
        mode: "auto_latency",
        manualOrder: [],
        stats: {
            // 原始 avgLatencyMs 很小，但 successes=0 → 不得采信，按最慢处理
            allfail: stat(10, 0, 10),
            ok: stat(10, 5, 100),
        },
    });
    assert.deepEqual(result, ["ok", "allfail"]);
});

test("平局确定性：权重全等 → baselineOrder 升序", () => {
    const result = rankSources({
        sources: [src("c", 2), src("a", 0), src("b", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: { a: stat(10, 5, 100), b: stat(10, 5, 100), c: stat(10, 5, 100) },
    });
    assert.deepEqual(result, ["a", "b", "c"]);
});

test("平局确定性：权重与 baselineOrder 全等 → id 字典序兜底，结果可重复", () => {
    const once = rankSources({
        sources: [src("b", 0), src("a", 0), src("c", 0)],
        mode: "auto_success",
        manualOrder: [],
        stats: {},
    });
    const twice = rankSources({
        sources: [src("c", 0), src("a", 0), src("b", 0)],
        mode: "auto_success",
        manualOrder: [],
        stats: {},
    });
    assert.deepEqual(once, ["a", "b", "c"]);
    assert.deepEqual(twice, ["a", "b", "c"]);
});

test("随机平局：注入固定序列 rng → 权重全等时按 rng 升序，且可复现", () => {
    const input = {
        sources: [src("a", 0), src("b", 1), src("c", 2)],
        manualOrder: [] as string[],
        stats: { a: stat(10, 5, 100), b: stat(10, 5, 100), c: stat(10, 5, 100) },
        mode: "auto_success" as RoutingMode,
    };
    // rng 序列按输入顺序分配：a=0.9, b=0.1, c=0.5 → 升序 b < c < a
    const r1 = rankSources({ ...input, rng: seqRng([0.9, 0.1, 0.5]) });
    const r2 = rankSources({ ...input, rng: seqRng([0.9, 0.1, 0.5]) });
    assert.deepEqual(r1, ["b", "c", "a"]);
    assert.deepEqual(r2, r1, "同一 seed 结果可复现");
    // 不传 rng → 基线顺序，且与随机结果不同，证明 rng 真的生效
    assert.deepEqual(rankSources(input), ["a", "b", "c"]);
    assert.notDeepEqual(r1, rankSources(input));
});

test("随机平局：不传 rng → 平局按 baselineOrder（旧行为，确定性）", () => {
    const result = rankSources({
        sources: [src("a", 0), src("b", 1), src("c", 2)],
        mode: "auto_success",
        manualOrder: [],
        stats: { a: stat(10, 5, 100), b: stat(10, 5, 100), c: stat(10, 5, 100) },
    });
    assert.deepEqual(result, ["a", "b", "c"]);
});

test("随机平局：未采样组内部同样先按 rng、再按基线（仍整体排在已采样之后）", () => {
    const result = rankSources({
        sources: [src("hot", 0), src("n1", 1), src("n2", 2), src("n3", 3)],
        mode: "auto_success",
        manualOrder: [],
        // hot 已采样；n1/n2/n3 均未采样（requests=0）
        stats: { hot: stat(10, 9, 100), n1: stat(0, 0, 0), n2: stat(0, 0, 0), n3: stat(0, 0, 0) },
        // rng 按输入顺序预计算：hot=0.9, n1=0.8, n2=0.1, n3=0.5
        rng: seqRng([0.9, 0.8, 0.1, 0.5]),
    });
    // 已采样 hot 恒在最前；未采样按 rng 升序：n2(0.1) < n3(0.5) < n1(0.8)
    assert.deepEqual(result, ["hot", "n2", "n3", "n1"]);
});

test("manual：manualOrder 中出现的按数组序在前，未出现的按 baselineOrder 追加", () => {
    const result = rankSources({
        sources: [src("a", 0), src("b", 1), src("c", 2), src("d", 3)],
        mode: "manual",
        manualOrder: ["d", "b"],
        stats: { a: stat(100, 100, 1), b: stat(100, 0, 9999) }, // 手动模式忽略统计
    });
    assert.deepEqual(result, ["d", "b", "a", "c"]);
});

test("manual：manualOrder 里的未知 id 被忽略，不影响输出集合", () => {
    const result = rankSources({
        sources: [src("a", 0), src("b", 1)],
        mode: "manual",
        manualOrder: ["ghost", "b"],
        stats: {},
    });
    assert.deepEqual(result, ["b", "a"]);
});

test("manual：空 manualOrder → 纯 baselineOrder", () => {
    const result = rankSources({
        sources: [src("c", 2), src("a", 0), src("b", 1)],
        mode: "manual",
        manualOrder: [],
        stats: {},
    });
    assert.deepEqual(result, ["a", "b", "c"]);
});

test("minSamples 可覆盖：requests=4 在 minSamples=5 下不越位", () => {
    const stats = { a: stat(4, 4, 10), b: stat(10, 5, 900) };
    const sources = [src("a", 0), src("b", 1)];
    // 默认阈值 3：a 已采样（成功率 1.0）→ a 在前
    assert.deepEqual(rankSources({ sources, mode: "auto_success", manualOrder: [], stats }), ["a", "b"]);
    // minSamples=5：a 样本不足 → 落末尾（b 已采样）
    assert.deepEqual(
        rankSources({ sources, mode: "auto_success", manualOrder: [], stats, minSamples: 5 }),
        ["b", "a"],
    );
});

test("成功率为 0–1：内部按 successes/requests 现算，忽略传入的乱值", () => {
    // 传入 successRate 造假为 1，但 10 请求仅 1 成功 → 真实 0.1，应低于 0.5 的对手
    const result = rankSources({
        sources: [src("fake", 0), src("real", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: {
            fake: { requests: 10, successes: 1, successRate: 1, avgLatencyMs: 10, sampled: true },
            real: { requests: 10, successes: 5, successRate: 0.5, avgLatencyMs: 10, sampled: true },
        },
    });
    assert.deepEqual(result, ["real", "fake"]);
});

test("缺失统计 / 非法 baselineOrder 不抛错：无统计按无样本、缺 baseline 追加末尾", () => {
    const result = rankSources({
        sources: [src("a", 0), { sourceId: "nobase", baselineOrder: Number.NaN }],
        mode: "auto_success",
        manualOrder: [],
        stats: { a: stat(10, 9, 100) },
    });
    assert.deepEqual(result, ["a", "nobase"]);
});

test("去重：重复 id 只输出一次（保留首次出现）", () => {
    const result = rankSources({
        sources: [src("a", 0), src("a", 5), src("b", 1)],
        mode: "auto_success",
        manualOrder: [],
        stats: {},
    });
    assert.deepEqual(result, ["a", "b"]);
});

test("rankPlatforms：冷启动按 baselineOrder 排序，未列入基线的追加末尾", () => {
    const result = rankPlatforms({
        platforms: ["kg", "newp", "wy", "tx"],
        baselineOrder: ["wy", "tx", "kg"],
        mode: "auto_success",
        manualOrder: [],
        stats: {},
    });
    assert.deepEqual(result, ["wy", "tx", "kg", "newp"]);
});

test("rankPlatforms：auto_latency 按延迟升序", () => {
    const result = rankPlatforms({
        platforms: ["wy", "tx", "kg"],
        baselineOrder: ["wy", "tx", "kg"],
        mode: "auto_latency",
        manualOrder: [],
        stats: {
            wy: stat(10, 9, 800),
            tx: stat(10, 9, 100),
            kg: stat(10, 9, 400),
        },
    });
    assert.deepEqual(result, ["tx", "kg", "wy"]);
});

test("rankPlatforms：manual 缺项追加末尾", () => {
    const result = rankPlatforms({
        platforms: ["wy", "tx", "kg"],
        baselineOrder: ["wy", "tx", "kg"],
        mode: "manual",
        manualOrder: ["kg"],
        stats: {},
    });
    assert.deepEqual(result, ["kg", "wy", "tx"]);
});

test("rankPlatforms：样本不足同样不越位", () => {
    const result = rankPlatforms({
        platforms: ["wy", "tx"],
        baselineOrder: ["wy", "tx"],
        mode: "auto_success",
        manualOrder: [],
        stats: {
            wy: stat(2, 2, 10), // 样本不足
            tx: stat(10, 5, 10),
        },
    });
    assert.deepEqual(result, ["tx", "wy"]);
});

test("rankPlatforms：注入 rng 时权重全等按随机平局（可复现），不传 rng 按基线", () => {
    const input = {
        platforms: ["wy", "tx", "kg"],
        baselineOrder: ["wy", "tx", "kg"],
        mode: "auto_success" as RoutingMode,
        manualOrder: [] as string[],
        stats: { wy: stat(10, 5, 100), tx: stat(10, 5, 100), kg: stat(10, 5, 100) },
    };
    // rng 序列按输入顺序分配：wy=0.7, tx=0.2, kg=0.4 → 升序 tx < kg < wy
    const r1 = rankPlatforms({ ...input, rng: seqRng([0.7, 0.2, 0.4]) });
    const r2 = rankPlatforms({ ...input, rng: seqRng([0.7, 0.2, 0.4]) });
    assert.deepEqual(r1, ["tx", "kg", "wy"]);
    assert.deepEqual(r2, r1, "同一 seed 结果可复现");
    // 不传 rng → 基线顺序（旧行为）
    assert.deepEqual(rankPlatforms(input), ["wy", "tx", "kg"]);
});

test("非法 mode 回退 auto_success（不抛错，结果与 auto_success 一致）", () => {
    const input = {
        sources: [src("a", 0), src("b", 1)],
        manualOrder: [] as string[],
        stats: { a: stat(10, 2, 10), b: stat(10, 9, 10) },
    };
    const invalid = rankSources({ ...input, mode: "nonsense" as unknown as RoutingMode });
    assert.deepEqual(invalid, rankSources({ ...input, mode: "auto_success" }));
});

test("空输入返回空数组", () => {
    assert.deepEqual(
        rankSources({ sources: [], mode: "auto_success", manualOrder: [], stats: {} }),
        [],
    );
    assert.deepEqual(
        rankPlatforms({ platforms: [], baselineOrder: [], mode: "manual", manualOrder: [], stats: {} }),
        [],
    );
});

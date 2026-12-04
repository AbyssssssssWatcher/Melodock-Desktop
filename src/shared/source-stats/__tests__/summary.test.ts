/**
 * @file __tests__/summary.test.ts
 * @description
 * `shared/source-stats/summary.ts` 的纯函数单测（音源管理与平台路由 V2 约束 2）：
 * - `parseSourceStatKey`：与主进程同口径的 key 解析；
 * - `derivePlatformSummariesFromSourceKeys`：同平台多源取成功率最高者、
 *   无源样本的平台不产出、tie-break（延迟 → 样本数 → sourceId）确定；
 * - 结果与输入顺序无关，且不修改 / 不引用入参对象。
 *
 * 运行：`node scripts/run-tests.mjs`（全量；**不要**用裸 `npx tsx --test` 单跑，
 * 那样会绕过内存 logger 往真机 main.log 写测试日志）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { IStatSummary } from "../../source-routing/rank";
import { derivePlatformSummariesFromSourceKeys, parseSourceStatKey } from "../summary";

/** 构造一份摘要；未给的字段取默认值 */
function makeSummary(partial: Partial<IStatSummary>): IStatSummary {
    return {
        requests: 0,
        successes: 0,
        successRate: 0,
        avgLatencyMs: 0,
        sampled: false,
        ...partial,
    };
}

/** 生成源维度 key（与 `source-stats/main/index.ts` 的 `makeSourceStatKey` 同口径） */
function sourceKey(sourceId: string, platform: string): string {
    return `source:${sourceId}@${platform}`;
}

test("[V2] parseSourceStatKey：按最后一个 @ 切分，非源 key 返回 null", () => {
    assert.deepEqual(parseSourceStatKey("source:s1::a@b@wy"), {
        sourceId: "s1::a@b",
        platform: "wy",
    });
    assert.deepEqual(parseSourceStatKey("source:s1::wy@wy"), { sourceId: "s1::wy", platform: "wy" });
    assert.equal(parseSourceStatKey("source:nope"), null);
    assert.equal(parseSourceStatKey("source:@wy"), null);
    assert.equal(parseSourceStatKey("source:s1@"), null);
    assert.equal(parseSourceStatKey("platform:wy"), null);
    assert.equal(parseSourceStatKey(""), null);
});

test("[V2] 同平台多源：取成功率最高者的摘要，忽略 platform: 混算 key", () => {
    const result = derivePlatformSummariesFromSourceKeys({
        [sourceKey("a::x", "wy")]: makeSummary({ requests: 10, successes: 9, successRate: 0.9, avgLatencyMs: 200 }),
        [sourceKey("b::x", "wy")]: makeSummary({ requests: 10, successes: 5, successRate: 0.5, avgLatencyMs: 50 }),
        // 混算 key 成功率更高，但**不参与**平台摘要
        "platform:wy": makeSummary({ requests: 20, successes: 19, successRate: 0.95, avgLatencyMs: 10 }),
    });

    assert.deepEqual(Object.keys(result), ["wy"]);
    assert.equal(result.wy.successRate, 0.9);
    assert.equal(result.wy.requests, 10, "平台摘要取的是该源自己的样本数，不是混算值");
    assert.equal(result.wy.avgLatencyMs, 200);
});

test("[V2] 无源样本的平台不产出（只有 platform: key 也不算）", () => {
    assert.deepEqual(
        derivePlatformSummariesFromSourceKeys({
            "platform:tx": makeSummary({ requests: 5, successes: 5, successRate: 1 }),
            "platform:kg": makeSummary({ requests: 3, successes: 0, successRate: 0 }),
        }),
        {},
    );
    assert.deepEqual(derivePlatformSummariesFromSourceKeys(null), {});
    assert.deepEqual(derivePlatformSummariesFromSourceKeys(undefined), {});
    assert.deepEqual(derivePlatformSummariesFromSourceKeys({}), {});
});

test("[V2] tie-break：成功率相同 → 平均延迟升序", () => {
    const result = derivePlatformSummariesFromSourceKeys({
        [sourceKey("slow", "wy")]: makeSummary({ requests: 5, successRate: 0.8, avgLatencyMs: 900 }),
        [sourceKey("fast", "wy")]: makeSummary({ requests: 5, successRate: 0.8, avgLatencyMs: 120 }),
    });
    assert.equal(result.wy.avgLatencyMs, 120);
    assert.equal(result.wy.requests, 5);
});

test("[V2] tie-break：成功率 + 延迟相同 → 样本数降序", () => {
    const result = derivePlatformSummariesFromSourceKeys({
        [sourceKey("few", "wy")]: makeSummary({ requests: 4, successRate: 0.8, avgLatencyMs: 120 }),
        [sourceKey("many", "wy")]: makeSummary({ requests: 9, successRate: 0.8, avgLatencyMs: 120 }),
    });
    assert.equal(result.wy.requests, 9);
});

test("[V2] tie-break：全相同 → sourceId 字典序（结论与输入顺序无关）", () => {
    // 注意：当成功率 / 延迟 / 样本数三项全相同时，选中的 sourceId 本身在返回的
    // 平台摘要里**不可观测**（摘要字段一模一样）。能观测的是「结果确定」——
    // 即同一批输入换插入顺序，输出必须逐字段相同（sourceId 兜底比较器保证这一点）。
    const same = { requests: 6, successRate: 1, avgLatencyMs: 300 };
    const forward = derivePlatformSummariesFromSourceKeys({
        [sourceKey("z-first-inserted", "wy")]: makeSummary(same),
        [sourceKey("a-second-inserted", "wy")]: makeSummary(same),
    });
    const reversed = derivePlatformSummariesFromSourceKeys({
        [sourceKey("a-second-inserted", "wy")]: makeSummary(same),
        [sourceKey("z-first-inserted", "wy")]: makeSummary(same),
    });
    assert.deepEqual(forward, reversed);
    assert.deepEqual(forward, {
        wy: { requests: 6, successes: 0, successRate: 1, avgLatencyMs: 300, sampled: false },
    });
});

test("[V2] 多平台各自独立选最优源", () => {
    const result = derivePlatformSummariesFromSourceKeys({
        [sourceKey("a1", "wy")]: makeSummary({ requests: 5, successRate: 1, avgLatencyMs: 100 }),
        [sourceKey("a2", "wy")]: makeSummary({ requests: 5, successRate: 0.2, avgLatencyMs: 10 }),
        [sourceKey("b1", "tx")]: makeSummary({ requests: 5, successRate: 0.4, avgLatencyMs: 10 }),
        [sourceKey("b2", "tx")]: makeSummary({ requests: 5, successRate: 0.6, avgLatencyMs: 800 }),
    });
    assert.deepEqual(Object.keys(result).sort(), ["tx", "wy"]);
    assert.equal(result.wy.successRate, 1);
    assert.equal(result.tx.successRate, 0.6);
});

test("[V2] 脏数据不抛错、不产出；不修改也不引用入参", () => {
    const source = makeSummary({ requests: 3, successes: 2, successRate: 2 / 3, avgLatencyMs: 150 });
    const input: Record<string, IStatSummary> = {
        [sourceKey("s1", "wy")]: source,
        "source:broken": makeSummary({ requests: 99, successRate: 1 }),
        "platform:wy": makeSummary({ requests: 9, successRate: 1 }),
    };
    const snapshot = JSON.parse(JSON.stringify(input));

    const result = derivePlatformSummariesFromSourceKeys(input);
    assert.deepEqual(result, {
        wy: { requests: 3, successes: 2, successRate: 2 / 3, avgLatencyMs: 150, sampled: false },
    });
    // 入参未被修改
    assert.deepEqual(JSON.parse(JSON.stringify(input)), snapshot);
    // 返回值不是入参对象的引用
    assert.notEqual(result.wy, source);
});
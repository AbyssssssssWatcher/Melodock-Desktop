/**
 * @file renderer/pages/main-page/views/source-manager-view/__tests__/script-detail-model.test.ts
 * @description
 * P6a 音源详情页的纯逻辑测试：按平台聚合、统计 exact-key 查询、
 * 多源合并、样本不足判定与展示值。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { IStatSummary } from "@shared/source-routing/rank";
import {
    avgLatencyText,
    buildScriptDetailRows,
    mergeStatSummaries,
    sortQualities,
    sourceStatKey,
    successRateText,
} from "../script-detail-model";

/** 造一个源（`sourceIdSuffix` 用来构造「同一平台多个源」的场景） */
function source(
    scriptId: string,
    sourceKey: string,
    qualities: string[],
    enabled = true,
    sourceIdSuffix = sourceKey,
): ISource.IScriptSource {
    return {
        sourceId: `${scriptId}::${sourceIdSuffix}`,
        scriptId,
        sourceKey,
        displayName: sourceKey,
        kind: "lx",
        actions: ["musicUrl"],
        qualities,
        enabled,
        order: 0,
    };
}

/** 造一个统计 */
function stat(partial: Partial<IStatSummary>): IStatSummary {
    const requests = partial.requests ?? 0;
    const successes = partial.successes ?? 0;
    return {
        requests,
        successes,
        successRate: partial.successRate ?? (requests > 0 ? successes / requests : 0),
        avgLatencyMs: partial.avgLatencyMs ?? 0,
        sampled: partial.sampled ?? requests >= 3,
    };
}

describe("P6a 档位排序", () => {
    it("按品级从高到低排序并去重", () => {
        assert.deepEqual(
            sortQualities(["128k", "flac", "320k", "flac", "hires"]),
            ["hires", "flac", "320k", "128k"],
        );
    });

    it("未知档位保留在末尾，空值丢弃", () => {
        assert.deepEqual(
            sortQualities(["weird", "", "flac", "another"]),
            ["flac", "weird", "another"],
        );
    });

    it("空输入返回空数组（不抛错）", () => {
        assert.deepEqual(sortQualities(undefined), []);
        assert.deepEqual(sortQualities(null), []);
    });
});

describe("P6a 统计摘要合并", () => {
    it("请求/成功相加，成功率=成功/请求，延迟按成功样本加权", () => {
        const merged = mergeStatSummaries([
            stat({ requests: 10, successes: 9, avgLatencyMs: 100 }),
            stat({ requests: 10, successes: 1, avgLatencyMs: 1000 }),
        ]);
        assert.equal(merged.requests, 20);
        assert.equal(merged.successes, 10);
        assert.equal(merged.successRate, 0.5);
        // (100*9 + 1000*1) / 10 = 190
        assert.equal(merged.avgLatencyMs, 190);
        assert.equal(merged.sampled, true);
    });

    it("无样本 → 全 0 且 sampled=false", () => {
        const merged = mergeStatSummaries([undefined, undefined]);
        assert.deepEqual(merged, {
            requests: 0,
            successes: 0,
            successRate: 0,
            avgLatencyMs: 0,
            sampled: false,
        });
    });

    it("全部失败时平均延迟为 0（P2 只统计成功样本）", () => {
        const merged = mergeStatSummaries([
            stat({ requests: 5, successes: 0, avgLatencyMs: 0 }),
        ]);
        assert.equal(merged.requests, 5);
        assert.equal(merged.successes, 0);
        assert.equal(merged.avgLatencyMs, 0);
        assert.equal(merged.sampled, true);
    });
});

describe("P6a 每平台行构建", () => {
    it("按平台分组、保留声明顺序、合并档位并去重排序", () => {
        const rows = buildScriptDetailRows(
            [
                source("s1", "wy", ["128k", "flac"]),
                source("s1", "tx", ["320k"]),
                source("s1", "wy", ["flac", "hires"], true, "wy2"),
            ],
            {},
        );
        assert.deepEqual(
            rows.map((row) => row.platform),
            ["wy", "tx"],
        );
        assert.deepEqual(rows[0].qualities, ["hires", "flac", "128k"]);
        assert.deepEqual(rows[0].sourceIds, ["s1::wy", "s1::wy2"]);
        assert.deepEqual(rows[1].qualities, ["320k"]);
    });

    it("统计按 exact key（source:<sourceId>@<platform>）取，不误用其它脚本的样本", () => {
        const stats: Record<string, IStatSummary> = {
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 10, successes: 8, avgLatencyMs: 120 }),
            [sourceStatKey("s2::wy", "wy")]: stat({ requests: 99, successes: 0, avgLatencyMs: 9000 }),
        };
        const rows = buildScriptDetailRows([source("s1", "wy", ["flac"])], stats);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].stat.requests, 10);
        assert.equal(rows[0].stat.successes, 8);
        assert.equal(rows[0].stat.successRate, 0.8);
        assert.equal(rows[0].stat.avgLatencyMs, 120);
        assert.equal(rows[0].stat.sampled, true);
    });

    it("同平台多源时统计合并，开关状态取「任一启用」", () => {
        const stats: Record<string, IStatSummary> = {
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 3, successes: 3, avgLatencyMs: 100 }),
            [sourceStatKey("s1::wy2", "wy")]: stat({ requests: 1, successes: 0, avgLatencyMs: 0 }),
        };
        const rows = buildScriptDetailRows(
            [source("s1", "wy", ["flac"], true), source("s1", "wy", ["320k"], false, "wy2")],
            stats,
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].enabled, true);
        assert.deepEqual(rows[0].sourceIds, ["s1::wy", "s1::wy2"]);
        assert.equal(rows[0].stat.requests, 4);
        assert.equal(rows[0].stat.successes, 3);
        assert.equal(rows[0].stat.sampled, true);
    });

    it("全部源关闭时平台行为 enabled=false", () => {
        const rows = buildScriptDetailRows(
            [source("s1", "wy", ["flac"], false), source("s1", "wy", ["320k"], false, "wy2")],
            {},
        );
        assert.equal(rows[0].enabled, false);
    });

    it("qs 归一到 qishui：行平台为 qishui，sourceId 保持原样，统计按归一平台 key 命中", () => {
        // 引擎侧统计 key 用归一后的平台（`source:<sourceId>@qishui`）
        const stats = {
            [sourceStatKey("s1::qs", "qishui")]: stat({
                requests: 5,
                successes: 4,
                avgLatencyMs: 100,
            }),
        };
        const rows = buildScriptDetailRows([source("s1", "qs", ["flac"])], stats);

        assert.equal(rows.length, 1, "qs 不应单独多出一行");
        assert.equal(rows[0].platform, "qishui", "平台必须归一（否则 UI 上看到 qs 平台卡）");
        assert.deepEqual(rows[0].sourceIds, ["s1::qs"], "sourceId 不得被改写（脚本按自己的 key 路由）");
        assert.equal(rows[0].stat.requests, 5, "统计必须按归一平台 key 命中");
        assert.equal(rows[0].stat.successes, 4);
    });

    it("qs 与 qishui 混合声明 → 合并为同一平台行，两个源都保留", () => {
        const rows = buildScriptDetailRows(
            [source("s1", "qs", ["flac"]), source("s1", "qishui", ["320k"])],
            {},
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].platform, "qishui");
        assert.deepEqual(rows[0].sourceIds, ["s1::qs", "s1::qishui"]);
        assert.deepEqual(rows[0].qualities, ["flac", "320k"], "档位合并去重排序");
    });

    it("自定义平台 key 不归一（mycustom 保持原样）", () => {
        const rows = buildScriptDetailRows([source("s1", "mycustom", ["flac"])], {});
        assert.equal(rows[0].platform, "mycustom", "白名单之外不得猜测映射");
    });

    it("无源 → 空数组；stats 为 null 也不抛错", () => {
        assert.deepEqual(buildScriptDetailRows([], null), []);
        const rows = buildScriptDetailRows([source("s1", "wy", [])], null);
        assert.equal(rows.length, 1);
        assert.deepEqual(rows[0].stat, {
            requests: 0,
            successes: 0,
            successRate: 0,
            avgLatencyMs: 0,
            sampled: false,
        });
    });
});

describe("P6a 无样本展示", () => {
    it("无样本 / 少于 3 次样本 → 成功率与延迟返回 null（UI 显示「样本不足」）", () => {
        assert.equal(successRateText(undefined), null);
        assert.equal(successRateText(stat({ requests: 0, successes: 0 })), null);
        assert.equal(successRateText(stat({ requests: 2, successes: 2 })), null);
        assert.equal(avgLatencyText(stat({ requests: 2, successes: 2 })), null);
    });

    it("样本足够 → 成功率百分比（一位小数）与延迟毫秒", () => {
        const sampled = stat({ requests: 10, successes: 9, avgLatencyMs: 123.6 });
        assert.equal(successRateText(sampled), "90%");
        assert.equal(avgLatencyText(sampled), "124 ms");

        const partial = stat({ requests: 3, successes: 1, avgLatencyMs: 50 });
        assert.equal(successRateText(partial), "33.3%");
        assert.equal(avgLatencyText(partial), "50 ms");
    });
});
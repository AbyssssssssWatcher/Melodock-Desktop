/**
 * @file __tests__/source-stats-collect.test.ts
 * @description
 * P2 采集点 + 排序接线单测：
 * - 成功 / 失败 / 超时都落样本（`resolveSourceOnce` 出口）；
 * - 音质探测（`probeMode`）不落；
 * - 预加载（`purpose="preload"`）计入；
 * - onSourceStat 抛错不影响播放；
 * - `orderOrchestratorSources` / `getPlatformRouteForOrchestrator` 真的吃统计。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/source-stats-collect.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    resolveMusicUrl,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
} from "../resolve-orchestrator";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { toMusicInfo } from "../music-info";
import { LxRuntime, orderOrchestratorSources } from "../index";
import type { IStatSummary } from "../../../source-routing/rank";
import { SourceStatsStore, type ISourceStatsDeps } from "../../../source-stats/main/index";

/** 造一个源 */
function makeSource(platform: string, id = `s1::${platform}`, order = 0): IOrchestratorSource {
    return {
        sourceId: id,
        sourceKey: platform,
        scriptId: "s1",
        scriptName: "s1",
        enabled: true,
        order,
        qualities: ["128k"],
        supportsMusicUrl: true,
    };
}

interface IStatSample {
    sourceId: string;
    platform: string;
    ok: boolean;
    ms: number;
}

/**
 * 构造可控内存 `SourceStatsStore`（去抖定时器永不执行，避免断言间偷跑）。
 */
function makeStatsStore(): SourceStatsStore {
    let content: string | null = null;
    let clock = 1_000_000;
    const deps: ISourceStatsDeps = {
        read: () => content,
        write: (text) => {
            content = text;
        },
        now: () => clock,
        setTimeoutFn: () => 0,
        clearTimeoutFn: () => undefined,
    };
    const store = new SourceStatsStore(deps);
    store.load();
    return store;
}

/**
 * 跑一次取址并收集统计样本。
 *
 * @param behavior callMusicUrl 行为
 * @param requestExtra 额外请求字段（probeMode / purpose / quality）
 * @param onSourceStat 可覆盖的统计回调（默认收集）
 */
async function runResolve(
    behavior: (source: IOrchestratorSource) => Promise<string>,
    requestExtra: { probeMode?: boolean; purpose?: "preload"; quality?: IMusic.IQualityKey } = {},
    onSourceStat?: (sample: IStatSample) => void,
): Promise<{ ok: boolean; samples: IStatSample[] }> {
    const samples: IStatSample[] = [];
    const source = makeSource("wy");
    const deps: IResolveOrchestratorDeps = {
        getSources: (platform) => (platform === "wy" ? [source] : []),
        callMusicUrl: (s) => behavior(s),
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
        onSourceStat: onSourceStat ?? ((sample) => samples.push(sample)),
    };
    const result = await resolveMusicUrl(
        {
            item: { platform: "wy", id: "100", title: "t", artist: "a", duration: 200 },
            quality: requestExtra.quality ?? "standard",
            crossPlatformResolve: true,
            budgetMs: 5000,
            samePlatformBudgetMs: 3000,
            probeMode: requestExtra.probeMode,
            purpose: requestExtra.purpose,
        },
        deps,
    );
    return { ok: result.ok, samples };
}

test("[P2] 成功落样本", async () => {
    const { ok, samples } = await runResolve(async () => "https://cdn.example/a.mp3");
    assert.equal(ok, true);
    assert.ok(samples.length >= 1, "成功必须至少落 1 条样本");
    assert.equal(samples.every((s) => s.ok === true), true);
    assert.equal(samples.every((s) => s.platform === "wy"), true);
    assert.equal(samples[0].sourceId, "s1::wy");
});

test("[P2] 失败（报错）落样本", async () => {
    const { ok, samples } = await runResolve(async () => {
        throw new Error("boom");
    });
    assert.equal(ok, false);
    assert.ok(samples.length >= 1, "失败必须至少落 1 条样本");
    assert.equal(samples.every((s) => s.ok === false), true);
});

test("[P2] 超时落样本", async () => {
    const { ok, samples } = await runResolve(async () => {
        throw new Error("request timeout");
    });
    assert.equal(ok, false);
    assert.ok(samples.length >= 1, "超时也必须落样本");
    assert.equal(samples.every((s) => s.ok === false), true);
});

test("[P2] 音质探测（probeMode）不落样本", async () => {
    const { samples } = await runResolve(async () => "https://cdn.example/a.mp3", { probeMode: true });
    assert.deepEqual(samples, [], "probeMode 必须零样本");
});

test("[P2] 预加载（purpose=preload）计入", async () => {
    const { samples } = await runResolve(async () => "https://cdn.example/a.mp3", { purpose: "preload" });
    assert.ok(samples.length >= 1, "预加载必须计入统计");
    assert.equal(samples.every((s) => s.ok === true), true);
});

test("[P2] onSourceStat 抛错不影响播放", async () => {
    const { ok } = await runResolve(
        async () => "https://cdn.example/a.mp3",
        {},
        () => {
            throw new Error("stats sink broken");
        },
    );
    assert.equal(ok, true, "统计回调抛错不得影响取址成功");
});

test("[P2] orderOrchestratorSources 吃真实 stats：成功率高的源排前面", () => {
    const sources = [makeSource("wy", "a", 0), makeSource("wy", "b", 1)];
    const stats: Record<string, IStatSummary> = {
        a: { requests: 4, successes: 0, successRate: 0, avgLatencyMs: 0, sampled: true },
        b: { requests: 4, successes: 4, successRate: 1, avgLatencyMs: 5, sampled: true },
    };
    // 无样本 → 基线 a,b
    assert.deepEqual(
        orderOrchestratorSources(sources, { mode: "auto_success", manualOrder: [] }).map((s) => s.sourceId),
        ["a", "b"],
    );
    // 有样本 → b,a
    assert.deepEqual(
        orderOrchestratorSources(sources, { mode: "auto_success", manualOrder: [] }, stats).map((s) => s.sourceId),
        ["b", "a"],
    );
});

test("[P2] LxRuntime 平台排序吃真实 stats（样本变化 → 顺序变化）", () => {
    let platforms: Record<string, IStatSummary> = {};
    const runtime = new LxRuntime({
        proxy: false,
        onSourceStat: () => undefined,
        getSourceStatSummary: () => ({ sources: {}, platforms }),
        // 固定随机：本用例只验「统计影响顺序」，不引入随机平局抖动
        rng: () => 0.5,
    });
    try {
        runtime.setSourceRouting({
            version: 1,
            platformRoute: { mode: "auto_success", manualOrder: [], enabled: {} },
            platformSource: {},
        });
        // 无样本 → 基线顺序（wy 第一）
        const baseline = (runtime as unknown as { getPlatformRouteForOrchestrator: () => { order: string[] } })
            .getPlatformRouteForOrchestrator();
        assert.equal(baseline.order[0], "wy");

        // kg 成功率拉满 → kg 应排到最前
        platforms = {
            kg: { requests: 5, successes: 5, successRate: 1, avgLatencyMs: 5, sampled: true },
        };
        const withStats = (runtime as unknown as { getPlatformRouteForOrchestrator: () => { order: string[] } })
            .getPlatformRouteForOrchestrator();
        assert.equal(withStats.order[0], "kg", "统计样本必须影响平台顺序");
    } finally {
        runtime.dispose();
    }
});

test("[P2] LxRuntime 平台内源排序吃真实 stats", () => {
    let sources: Record<string, IStatSummary> = {};
    const runtime = new LxRuntime({
        proxy: false,
        getSourceStatSummary: () => ({ sources, platforms: {} }),
        // 固定随机：无样本基线断言必须确定（不传会按 Math.random 抖动）
        rng: () => 0.5,
    });
    try {
        runtime.setSourceRouting({
            version: 1,
            platformRoute: { mode: "auto_success", manualOrder: [], enabled: {} },
            platformSource: { wy: { mode: "auto_success", manualOrder: [] } },
        });
        const list = [makeSource("wy", "a", 0), makeSource("wy", "b", 1)];
        const apply = (runtime as unknown as {
            applySourceRouting: (platform: string, sources: IOrchestratorSource[]) => IOrchestratorSource[];
        }).applySourceRouting.bind(runtime);
        // 无样本 → 基线 a,b
        assert.deepEqual(apply("wy", list).map((s: IOrchestratorSource) => s.sourceId), ["a", "b"]);
        // b 成功率高 → b,a
        sources = {
            b: { requests: 5, successes: 5, successRate: 1, avgLatencyMs: 5, sampled: true },
            a: { requests: 5, successes: 0, successRate: 0, avgLatencyMs: 0, sampled: true },
        };
        assert.deepEqual(apply("wy", list).map((s: IOrchestratorSource) => s.sourceId), ["b", "a"]);
    } finally {
        runtime.dispose();
    }
});

test("[T3] 平台摘要 = 同平台 best 源；平台排序按 best 源（而非混算）", () => {
    const store = makeStatsStore();
    // kg 同平台两个源：kgA 全失败、kgB 全成功 → 平台 kg 摘要应取 kgB（successRate = 1）。
    for (let i = 0; i < 5; i += 1) {
        store.record({ sourceId: "kgA", platform: "kg", ok: false, ms: 100 });
    }
    for (let i = 0; i < 5; i += 1) {
        store.record({ sourceId: "kgB", platform: "kg", ok: true, ms: 5 });
    }
    // wy 单源 3/5 成功 = 0.6：若平台摘要是「全部脚本混算」，kg 只有 (0+5)/10=0.5 < 0.6 → 会仍让 wy 在前。
    for (let i = 0; i < 5; i += 1) {
        store.record({ sourceId: "wyA", platform: "wy", ok: i < 3, ms: 5 });
    }

    const platforms = store.getPlatformSummaries();
    assert.equal(platforms.kg.successRate, 1, "kg 平台摘要必须取成功率最高的源（kgB），而不是混算 0.5");
    assert.equal(platforms.wy.successRate, 0.6);

    const runtime = new LxRuntime({
        proxy: false,
        // 固定随机：本用例验证「统计（best 源）影响平台顺序」，不引入平局随机抖动
        rng: () => 0.5,
        getSourceStatSummary: () => ({
            sources: store.getSourceSummaries(),
            platforms: store.getPlatformSummaries(),
        }),
    });
    try {
        runtime.setSourceRouting({
            version: 1,
            platformRoute: { mode: "auto_success", manualOrder: [], enabled: {} },
            platformSource: {},
        });
        const route = (runtime as unknown as {
            getPlatformRouteForOrchestrator: () => { order: string[] };
        }).getPlatformRouteForOrchestrator();
        assert.equal(
            route.order[0],
            "kg",
            "kg 的 best 源成功率 1 > wy 0.6，平台应按 best 源排到最前（混算会仍是 wy）",
        );
    } finally {
        runtime.dispose();
        store.dispose();
    }
});

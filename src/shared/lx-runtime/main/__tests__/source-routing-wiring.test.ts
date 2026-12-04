/**
 * @file __tests__/source-routing-wiring.test.ts
 * @description
 * P3+P4 接线回归：
 * 1. `getPlatformPriority` 的 `enabledPlatforms` / `platformOrder`（关闭平台、自身关闭、顺序）；
 * 2. `orderOrchestratorSources`（auto 无样本 = 基线；manual 生效；缺项追加）；
 * 3. `resolve-orchestrator` 的 `getPlatformRoute` 接线（关闭平台零请求、不计熔断、从第一个启用平台开始）；
 * 4. `SourceRegistry.getRouting/setRouting`（默认归一化、写入并即时推给运行时）；
 * 5. 未配置路由 = 基线（零行为变化）。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/source-routing-wiring.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import {
    resolveMusicUrl,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
} from "../resolve-orchestrator";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { toMusicInfo } from "../music-info";
import { getPlatformPriority, UNIVERSAL_POOL } from "../platform-priority";
import { LxRuntime, orderOrchestratorSources } from "../index";
import {
    DEFAULT_PLATFORM_ROUTE_ORDER,
    createSourceRegistry,
} from "../../../source-registry/main/index";
import { SourceStorage } from "../../../source-registry/main/storage";
import type {
    IRegistryMetaStore,
    IRuntimeScriptInfoLike,
    IScriptRuntimeLike,
} from "../../../source-registry/main/installer";

/** 造编排层源 */
function makeOrchSource(id: string, order: number): IOrchestratorSource {
    return {
        sourceId: id,
        sourceKey: "wy",
        scriptId: "s",
        scriptName: "s",
        enabled: true,
        order,
        qualities: ["128k"],
        supportsMusicUrl: true,
    };
}

// ---------------------------------------------------------------------------
// 1. orderOrchestratorSources（P4）
// ---------------------------------------------------------------------------

test("[P4] auto_success 无样本 → 基线顺序（旧 order 不变）", () => {
    const sources = [makeOrchSource("a", 0), makeOrchSource("b", 1), makeOrchSource("c", 2)];
    assert.deepEqual(
        orderOrchestratorSources(sources, { mode: "auto_success", manualOrder: [] }).map((s) => s.sourceId),
        ["a", "b", "c"],
    );
    assert.deepEqual(
        orderOrchestratorSources(sources, undefined).map((s) => s.sourceId),
        ["a", "b", "c"],
    );
});

test("[P4] manual 生效；缺项按基线追加末尾；未知 id 忽略", () => {
    const sources = [makeOrchSource("a", 0), makeOrchSource("b", 1), makeOrchSource("c", 2)];
    assert.deepEqual(
        orderOrchestratorSources(sources, { mode: "manual", manualOrder: ["c", "a"] }).map((s) => s.sourceId),
        ["c", "a", "b"],
    );
    assert.deepEqual(
        orderOrchestratorSources(sources, { mode: "manual", manualOrder: ["c", "nope"] }).map((s) => s.sourceId),
        ["c", "a", "b"],
    );
});

/** 可复现的序列随机源（按顺序循环取值），用于验证 rng 透传 */
function makeSeqRng(values: number[]): () => number {
    let i = 0;
    return () => values[i++ % values.length];
}

test("[T3] orderOrchestratorSources 透传 rng：同权重源按注入随机排序；不传则基线确定", () => {
    const sources = [makeOrchSource("a", 0), makeOrchSource("b", 1)];
    const equalStats = {
        a: { requests: 5, successes: 5, successRate: 1, avgLatencyMs: 10, sampled: true },
        b: { requests: 5, successes: 5, successRate: 1, avgLatencyMs: 10, sampled: true },
    };
    // 不传 rng → 平局退回基线 a,b（旧确定性行为，不能因默认随机而抖动）
    assert.deepEqual(
        orderOrchestratorSources(sources, { mode: "auto_success", manualOrder: [] }, equalStats).map((s) => s.sourceId),
        ["a", "b"],
    );
    // 注入序列 a=0.9 / b=0.1 → b 先（证明 rng 真的进了 rankSources）
    assert.deepEqual(
        orderOrchestratorSources(
            sources,
            { mode: "auto_success", manualOrder: [] },
            equalStats,
            makeSeqRng([0.9, 0.1]),
        ).map((s) => s.sourceId),
        ["b", "a"],
    );
    // 反向序列 a=0.1 / b=0.9 → a 先（同一输入、不同 rng → 可复现地翻转）
    assert.deepEqual(
        orderOrchestratorSources(
            sources,
            { mode: "auto_success", manualOrder: [] },
            equalStats,
            makeSeqRng([0.1, 0.9]),
        ).map((s) => s.sourceId),
        ["a", "b"],
    );
});

test("[T3] LxRuntime 实际取址注入 rng：影响平台内源排序与平台排序", () => {
    // 平台内：同平台两源同权重，rng 决定先后
    const sources = [makeOrchSource("a", 0), makeOrchSource("b", 1)];
    const sourceStats = {
        a: { requests: 5, successes: 5, successRate: 1, avgLatencyMs: 10, sampled: true },
        b: { requests: 5, successes: 5, successRate: 1, avgLatencyMs: 10, sampled: true },
    };
    const applyOf = (runtime: LxRuntime) =>
        (runtime as unknown as {
            applySourceRouting: (platform: string, list: IOrchestratorSource[]) => IOrchestratorSource[];
        }).applySourceRouting.bind(runtime);

    const reversed = new LxRuntime({
        proxy: false,
        rng: makeSeqRng([0.9, 0.1]),
        getSourceStatSummary: () => ({ sources: sourceStats, platforms: {} }),
    });
    try {
        reversed.setSourceRouting({
            version: 1,
            platformRoute: { mode: "auto_success", manualOrder: [], enabled: {} },
            platformSource: { wy: { mode: "auto_success", manualOrder: [] } },
        });
        assert.deepEqual(
            applyOf(reversed)("wy", sources).map((s: IOrchestratorSource) => s.sourceId),
            ["b", "a"],
            "注入 rng 应影响平台内源顺序（a=0.9/b=0.1 → b 先）",
        );
    } finally {
        reversed.dispose();
    }

    // 平台级：全平台同权重，注入序列让 kg 拿最小随机键 → kg 排第一
    const platformRuntime = new LxRuntime({
        proxy: false,
        rng: makeSeqRng([0.5, 0.4, 0, 0.6, 0.7, 0.8]),
        getSourceStatSummary: () => ({ sources: {}, platforms: {} }),
    });
    try {
        platformRuntime.setSourceRouting({
            version: 1,
            platformRoute: { mode: "auto_success", manualOrder: [], enabled: {} },
            platformSource: {},
        });
        const route = (platformRuntime as unknown as {
            getPlatformRouteForOrchestrator: () => { order: string[] };
        }).getPlatformRouteForOrchestrator();
        assert.equal(route.order[0], "kg", "注入 rng 让 kg 拿最小随机键 → kg 第一（平台排序吃 rng）");
    } finally {
        platformRuntime.dispose();
    }
});

// ---------------------------------------------------------------------------
// 2. getPlatformPriority：关闭平台 / 自身关闭 / 顺序
// ---------------------------------------------------------------------------

test("[P3] platformOrder 生效；关闭平台从白名单里消失", () => {
    assert.deepEqual(
        getPlatformPriority(
            { platform: "wy" },
            { platformOrder: ["kg", "tx", "wy", "kw", "qishui", "bodian", "mg"], enabledPlatforms: ["wy", "tx", "kg"] },
        ),
        ["wy", "kg", "tx"],
    );
});

test("[P3] 关闭自身平台 → 从路由第一个启用平台开始", () => {
    assert.deepEqual(
        getPlatformPriority(
            { platform: "wy" },
            { platformOrder: ["tx", "kg", "wy", "kw", "qishui", "bodian", "mg"], enabledPlatforms: ["tx", "kg"] },
        ),
        ["tx", "kg"],
    );
});

test("[P5] 未配置路由（不传 options）→ 基线顺序、全平台参与", () => {
    assert.deepEqual(getPlatformPriority({ platform: "wy" }), ["wy", "tx", "kg", "kw", "qishui", "bodian", "mg"]);
});

test("[T5a] 两处基线同源：DEFAULT_PLATFORM_ROUTE_ORDER 与 UNIVERSAL_POOL 逐项一致（含 mg）", () => {
    assert.deepEqual([...DEFAULT_PLATFORM_ROUTE_ORDER], [...UNIVERSAL_POOL]);
    assert.equal(DEFAULT_PLATFORM_ROUTE_ORDER.includes("mg"), true, "平台路由基线必须含咪咕");
    assert.equal(UNIVERSAL_POOL.includes("mg"), true, "取址候选池必须含咪咕");
});

// ---------------------------------------------------------------------------
// 3. resolve-orchestrator 接线：关闭平台零请求 / 不计熔断 / 顺序
// ---------------------------------------------------------------------------

/** 造一个源 */
function makeSource(platform: string): IOrchestratorSource {
    return {
        sourceId: `s1::${platform}`,
        sourceKey: platform,
        scriptId: "s1",
        scriptName: "s1",
        enabled: true,
        order: 0,
        qualities: ["128k"],
        supportsMusicUrl: true,
    };
}

test("[P3] 关闭平台零请求、不计熔断；从第一个启用平台开始并按 platformOrder", async () => {
    const sources = [makeSource("wy"), makeSource("tx"), makeSource("kg")];
    const calls: string[] = [];
    const matchTargets: string[] = [];
    const attemptPlatforms: string[] = [];
    const breaker = new SourceBreaker();
    const deps: IResolveOrchestratorDeps = {
        getSources: (platform) => sources.filter((source) => source.sourceKey === platform),
        callMusicUrl: async (source) => {
            calls.push(source.sourceKey);
            if (source.sourceKey === "kg") {
                return "https://cdn.example/kg.mp3";
            }
            throw new Error("mock 该平台取址失败");
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        matchMusicItem: async (_item, target) => {
            matchTargets.push(target);
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock 命中" };
        },
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker,
        resolveCache: new ResolveCache(),
        onAttempt: (attempt) => {
            attemptPlatforms.push(attempt.platform);
        },
        getPlatformRoute: () => ({
            order: ["tx", "kg", "wy", "kw", "qishui", "bodian", "mg"],
            enabled: ["tx", "kg"],
        }),
    };

    const result = await resolveMusicUrl(
        {
            item: { platform: "wy", id: "100", title: "t", artist: "a", duration: 200 },
            quality: "standard",
            crossPlatformResolve: true,
            budgetMs: 4000,
            samePlatformBudgetMs: 200,
        },
        deps,
    );

    assert.equal(result.ok, true, "应落到 kg");
    if (result.ok) {
        assert.equal(result.actualPlatform, "kg");
    }
    assert.deepEqual(matchTargets, ["tx", "kg"], "关闭 wy 后从 tx 开始，顺序按 platformOrder");
    assert.deepEqual(calls.includes("wy"), false, "关闭的平台必须零请求");
    assert.equal(
        attemptPlatforms.includes("wy"),
        false,
        "关闭的平台不应产生逐源失败记录",
    );
    assert.equal(
        breaker.snapshot().some((entry) => entry.sourceId === "s1::wy"),
        false,
        "关闭的平台不计熔断",
    );
});

test("[P3] 全部平台关闭（enabled=[]）→ 零脚本请求、零跨平台匹配、零熔断（§7.4）", async () => {
    const sources = [makeSource("wy"), makeSource("tx"), makeSource("kg")];
    const calls: string[] = [];
    const matchTargets: string[] = [];
    const breaker = new SourceBreaker();
    const deps: IResolveOrchestratorDeps = {
        getSources: (platform) => sources.filter((source) => source.sourceKey === platform),
        callMusicUrl: async (source) => {
            calls.push(source.sourceKey);
            return "https://cdn.example/never.mp3";
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        matchMusicItem: async (_item, target) => {
            matchTargets.push(target);
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock 命中" };
        },
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker,
        resolveCache: new ResolveCache(),
        getPlatformRoute: () => ({
            order: ["wy", "tx", "kg", "kw", "qishui", "bodian", "mg"],
            // 全部关闭：空数组必须被当成「全关」，绝不回退全启用
            enabled: [],
        }),
        onWarn: () => undefined,
    };

    const result = await resolveMusicUrl(
        {
            item: { platform: "wy", id: "100", title: "t", artist: "a", duration: 200 },
            quality: "standard",
            crossPlatformResolve: true,
            budgetMs: 4000,
            samePlatformBudgetMs: 200,
        },
        deps,
    );

    assert.equal(result.ok, false, "全部平台关闭必须取址失败");
    assert.deepEqual(calls, [], "全部关闭时不得向任何脚本发请求");
    assert.deepEqual(matchTargets, [], "全部关闭时不得发起任何跨平台匹配");
    assert.deepEqual(breaker.snapshot(), [], "全部关闭时不得计熔断");
    if (!result.ok) {
        assert.ok(
            result.attempts.every((attempt) => attempt.sourceId === "-"),
            "只允许预算哨兵记录，不得有逐源失败记录",
        );
    }
});

// ---------------------------------------------------------------------------
// 4. SourceRegistry.getRouting / setRouting
// ---------------------------------------------------------------------------

/** 假运行时（只实现注册表用到的接口） */
class FakeRuntime implements IScriptRuntimeLike {
    public scripts: IRuntimeScriptInfoLike[] = [];

    public lastRouting: ISource.ISourceRoutingConfig | null = null;

    public async registerScript(): Promise<IRuntimeScriptInfoLike> {
        throw new Error("not used in this test");
    }

    public removeScript(): boolean {
        return false;
    }

    public getScriptList(): IRuntimeScriptInfoLike[] {
        return this.scripts;
    }

    public setSourceRouting(routing: ISource.ISourceRoutingConfig | null): void {
        this.lastRouting = routing;
    }
}

/** 内存元数据 */
class MemoryMeta implements IRegistryMetaStore {
    public getScriptMeta(): ISource.IScriptMeta {
        return {};
    }
    public setScriptMeta(): void {
        /* noop */
    }
    public getSourceMeta(): ISource.ISourceMeta {
        return {};
    }
    public setSourceMeta(): void {
        /* noop */
    }
}

/**
 * 造一个含 2 个平台源（wy 有 2 个源、tx 有 1 个）的注册表。
 *
 * @returns 注册表 + 假运行时 + 持久化读写
 */
function makeRegistry(): {
    registry: ReturnType<typeof createSourceRegistry>;
    runtime: FakeRuntime;
    read: () => ISource.ISourceRoutingConfig | null;
    writes: ISource.ISourceRoutingConfig[];
} {
    const runtime = new FakeRuntime();
    const sourcesOf = (
        scriptId: string,
        entries: Array<{ platform: string; order: number }>,
    ): IRuntimeScriptInfoLike => ({
        scriptId,
        name: scriptId,
        state: "ok",
        sources: entries.map((entry) => ({
            sourceId: `${scriptId}::${entry.platform}`,
            scriptId,
            sourceKey: entry.platform,
            displayName: entry.platform,
            actions: ["musicUrl"],
            qualities: ["128k"],
            enabled: true,
            order: entry.order,
        })),
    });
    runtime.scripts = [
        sourcesOf("s1", [
            { platform: "wy", order: 0 },
            { platform: "tx", order: 1 },
        ]),
        sourcesOf("s2", [{ platform: "wy", order: 0 }]),
    ];

    let persisted: ISource.ISourceRoutingConfig | null = null;
    const writes: ISource.ISourceRoutingConfig[] = [];
    const registry = createSourceRegistry({
        storage: new SourceStorage(path.join(os.tmpdir(), `md-routing-${process.pid}-${Date.now()}`)),
        runtime: runtime as unknown as IScriptRuntimeLike,
        meta: new MemoryMeta(),
        getRouting: () => persisted,
        setRouting: (routing) => {
            persisted = routing;
            writes.push(routing);
        },
    });
    return { registry, runtime, read: () => persisted, writes };
}

test("[P3] getRouting 默认归一化：platformRoute 七平台（含 mg）；platformSource = 各平台现有源基线顺序", () => {
    const { registry } = makeRegistry();
    const routing = registry.getRouting();
    assert.equal(routing.version, 1);
    assert.equal(routing.platformRoute.mode, "auto_success");
    assert.deepEqual(routing.platformRoute.manualOrder, [...DEFAULT_PLATFORM_ROUTE_ORDER]);
    assert.deepEqual(routing.platformRoute.enabled, {});
    assert.deepEqual(routing.platformSource.wy, {
        mode: "auto_success",
        manualOrder: ["s1::wy", "s2::wy"],
    });
    assert.deepEqual(routing.platformSource.tx, {
        mode: "auto_success",
        manualOrder: ["s1::tx"],
    });
});

test("[P3] setRouting 落盘 + 立即推给运行时（不重启）", () => {
    const { registry, runtime, read, writes } = makeRegistry();
    const normalized = registry.setRouting({
        version: 1,
        platformRoute: {
            mode: "manual",
            manualOrder: ["kg", "wy"],
            enabled: { wy: false },
        },
        platformSource: {
            wy: { mode: "manual", manualOrder: ["s2::wy", "s1::wy"] },
        },
    });

    assert.equal(writes.length, 1, "setRouting 必须持久化");
    assert.deepEqual(read(), normalized);
    assert.deepEqual(runtime.lastRouting, normalized, "写后必须立即推给 LxRuntime");
    assert.deepEqual(normalized.platformRoute.manualOrder, ["kg", "wy"]);
    assert.equal(normalized.platformRoute.enabled.wy, false);
    assert.deepEqual(normalized.platformSource.wy.manualOrder, ["s2::wy", "s1::wy"]);
});

test("[P3] 脏值归一化：非法 mode → auto_success；非字符串/空串被丢弃", () => {
    const { registry } = makeRegistry();
    const normalized = registry.setRouting({
        version: 1,
        platformRoute: {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            mode: "bogus" as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            manualOrder: [1 as any, "tx", ""],
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            enabled: { wy: "no" as any },
        },
        platformSource: {},
    });
    assert.equal(normalized.platformRoute.mode, "auto_success");
    assert.deepEqual(normalized.platformRoute.manualOrder, ["tx"]);
    assert.deepEqual(normalized.platformRoute.enabled, {});
    assert.deepEqual(normalized.platformSource.wy.manualOrder, ["s1::wy", "s2::wy"]);
});

// ---------------------------------------------------------------------------
// 5. 未配置路由 = 零行为变化
// ---------------------------------------------------------------------------

test("[P5] LxRuntime 未收到路由时 getSourceRouting() 为 null（沿用历史行为）", () => {
    const runtime = new LxRuntime({
        proxy: false,
        resolveCache: new ResolveCache(),
        breaker: new SourceBreaker(),
    });
    try {
        assert.equal(runtime.getSourceRouting(), null);
        runtime.setSourceRouting({
            version: 1,
            platformRoute: { mode: "auto_success", manualOrder: [], enabled: {} },
            platformSource: {},
        });
        assert.notEqual(runtime.getSourceRouting(), null);
        runtime.setSourceRouting(null);
        assert.equal(runtime.getSourceRouting(), null);
    } finally {
        runtime.dispose();
    }
});
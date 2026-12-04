/**
 * @file lx-runtime/main/__tests__/probe-cursor-wiring.test.ts
 * @description
 * T4 `LxRuntime` 接线单测（计划 §6.4）：
 * - `onSourceStat` 触发后 `probeCursor.noteAttempt` 生效（真实请求数 == 游标计数）；
 * - 未充分采样的源会被 `pickCold` 选中，并经编排层真正排到候选首位（进度 `start` 顺序）；
 * - P1-1：探测候选只包含「本次实际可达平台」的启用源（关闭平台 / 非池平台不得占坑）。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/probe-cursor-wiring.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { LxRuntime } from "../index";
import { DEFAULT_MIN_SAMPLES, ProbeCursor } from "../probe-cursor";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import type { IResolveRequest } from "../resolve-orchestrator";

/**
 * 造一段最小音源脚本源码：只声明源，不实现取址。
 *
 * `musicUrl` 处理器缺失 → 调用时立刻抛错，正好用来看「请求发生过」而不是「成功」。
 *
 * @param sources `inited.sources` 原始写法
 * @returns 脚本源码
 */
function makeScript(sources: Record<string, unknown>): string {
    return `lx.send("inited", ${JSON.stringify({ sources })});`;
}

/** 单个 wy 源声明 */
const SINGLE_SOURCE = {
    wy: { name: "网易云", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
};

/** 可达性脚本：wy / tx 可达，kg 被路由关闭，foo 是非池自定义平台 */
const REACHABILITY_SOURCES = {
    wy: { name: "网易云", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
    tx: { name: "QQ 音乐", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
    kg: { name: "酷狗", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
    foo: { name: "自定义平台", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
};

/** 关闭 kg 的路由（其余平台保持启用） */
const ROUTING_KG_OFF = {
    version: 1 as const,
    platformRoute: { mode: "auto_success" as const, manualOrder: [] as string[], enabled: { kg: false } },
    platformSource: {},
};

/**
 * 读取私有 `getPlatformRouteForOrchestrator`（接线断言用）。
 *
 * @param runtime 运行时
 * @returns 平台顺序 + 启用白名单
 */
function platformRouteOf(runtime: LxRuntime): { order: string[]; enabled: string[] } {
    const getter = (runtime as unknown as {
        getPlatformRouteForOrchestrator: () => { order: string[]; enabled: string[] } | null;
    }).getPlatformRouteForOrchestrator.bind(runtime);
    const route = getter();
    assert.ok(route, "已配置路由时必须返回平台路由");
    return route as { order: string[]; enabled: string[] };
}

/**
 * 调用私有 `attachProbeTarget`（只验候选过滤，不真发请求）。
 *
 * @param runtime 运行时
 * @param request 请求
 * @param route 平台路由
 * @returns 带探测字段的请求
 */
function attachOf(
    runtime: LxRuntime,
    request: IResolveRequest,
    route: { order: string[]; enabled: string[] } | null,
): IResolveRequest {
    const attach = (runtime as unknown as {
        attachProbeTarget: (
            req: IResolveRequest,
            platformRoute: { order: string[]; enabled: string[] } | null,
        ) => IResolveRequest;
    }).attachProbeTarget.bind(runtime);
    return attach(request, route);
}

test("[T4] onSourceStat 后 noteAttempt 生效（任何真实请求都算一次调用）", async () => {
    const cursor = new ProbeCursor();
    const samples: string[] = [];
    const runtime = new LxRuntime({
        proxy: false,
        resolveCache: new ResolveCache(),
        breaker: new SourceBreaker(),
        probeCursor: cursor,
        onSourceStat: (sample) => samples.push(sample.sourceId),
    });
    try {
        await runtime.registerScript({ scriptId: "t4", name: "采样脚本", code: makeScript(SINGLE_SOURCE) });
        const sourceId = runtime.getAllSources()[0].sourceId;
        assert.equal(cursor.getAttempts(sourceId), 0, "取址前不应有调用记录");

        await runtime.resolveMusicUrl({
            item: { platform: "wy", id: "1", title: "t", artist: "a", duration: 200 },
            quality: "standard",
            // 关闭跨平台：本用例只验统计 → 游标接线，不引入探测 / 匹配
            crossPlatformResolve: false,
            budgetMs: 1_000,
            samePlatformBudgetMs: 500,
        });

        assert.ok(samples.length >= 1, "取址必须真的产生一次源请求样本");
        assert.equal(
            cursor.getAttempts(sourceId),
            samples.length,
            "每一次 onSourceStat 都必须被 noteAttempt 记账（且不重复记）",
        );
    } finally {
        runtime.dispose();
    }
});

test("[T4] 未充分采样的源被提为首个探测（index → 编排层接线）", async () => {
    const cursor = new ProbeCursor();
    /** 进度里每个 `start` 的 (平台, 源) 顺序 */
    const started: Array<{ platform?: string; sourceId?: string }> = [];
    const runtime = new LxRuntime({
        proxy: false,
        resolveCache: new ResolveCache(),
        breaker: new SourceBreaker(),
        probeCursor: cursor,
        onResolveProgress: (event) => {
            if (event.phase === "start") {
                started.push({ platform: event.platform, sourceId: event.sourceId });
            }
        },
        // 跨平台探测需要匹配：给定确定性命中
        matchMusicItem: async (_item, target) => ({
            matched: { platform: target, id: `cross-${target}` },
            message: "mock 命中",
        }),
    });
    try {
        await runtime.registerScript({
            scriptId: "t4",
            name: "双源脚本",
            code: makeScript({
                wy: { name: "网易云", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
                tx: { name: "QQ 音乐", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
            }),
        });
        const sources = runtime.getAllSources();
        const wyId = sources.find((source) => source.sourceKey === "wy")?.sourceId;
        const txId = sources.find((source) => source.sourceKey === "tx")?.sourceId;
        assert.ok(wyId && txId, "脚本必须声明 wy / tx 两个源");

        // 让「自身平台」的源充分采样（暖），只剩 tx 未采样 → 探测目标应为 tx
        for (let index = 0; index < DEFAULT_MIN_SAMPLES; index += 1) {
            cursor.noteAttempt(wyId as string);
        }

        await runtime.resolveMusicUrl({
            item: { platform: "wy", id: "1", title: "t", artist: "a", duration: 200 },
            quality: "standard",
            budgetMs: 4_000,
            samePlatformBudgetMs: 1_000,
        });

        assert.ok(started.length >= 1, "必须至少开始一次源尝试");
        assert.equal(started[0].sourceId, txId, "未充分采样的探测源必须第一个被尝试");
        assert.equal(started[0].platform, "tx", "探测源所属平台必须被提到首位");
    } finally {
        runtime.dispose();
    }
});

test("[P1-1] attachProbeTarget 候选只含本次实际平台集合（关闭平台 / 非池源被剔除）", async () => {
    const cursor = new ProbeCursor();
    const runtime = new LxRuntime({
        proxy: false,
        resolveCache: new ResolveCache(),
        breaker: new SourceBreaker(),
        probeCursor: cursor,
    });
    try {
        await runtime.registerScript({
            scriptId: "p1",
            name: "可达性脚本",
            code: makeScript(REACHABILITY_SOURCES),
        });
        runtime.setSourceRouting(ROUTING_KG_OFF);
        const route = platformRouteOf(runtime);
        assert.equal(route.enabled.includes("kg"), false, "kg 必须在启用白名单之外");
        assert.equal(route.enabled.includes("foo"), false, "foo 是非池自定义平台，不在白名单");

        const sources = runtime.getAllSources();
        const wyId = sources.find((source) => source.sourceKey === "wy")?.sourceId as string;
        const txId = sources.find((source) => source.sourceKey === "tx")?.sourceId as string;
        const kgId = sources.find((source) => source.sourceKey === "kg")?.sourceId as string;
        const fooId = sources.find((source) => source.sourceKey === "foo")?.sourceId as string;
        const request: IResolveRequest = {
            item: { platform: "wy", id: "1", title: "t", artist: "a", duration: 200 },
            quality: "standard",
        };

        // ① 可达源全暖后必须停止探测 —— 不能被「永远 attempts=0」的 kg / foo 顶上
        for (let index = 0; index < DEFAULT_MIN_SAMPLES; index += 1) {
            cursor.noteAttempt(wyId);
            cursor.noteAttempt(txId);
        }
        const stopped = attachOf(runtime, request, route);
        assert.equal(
            stopped.probeSourceId,
            undefined,
            "可达源全部达标后必须返回不探测（不能选中不可达的冷源）",
        );

        // ② 连续探测直到探测槽关闭：必须覆盖全部可达源，且永不选中 kg / foo
        cursor.reset();
        const picks: string[] = [];
        for (let index = 0; index < 10; index += 1) {
            const probe = attachOf(runtime, request, route);
            if (!probe.probeSourceId) {
                break;
            }
            assert.notEqual(probe.probeSourceId, kgId, "关闭平台的源不得成为探测目标");
            assert.notEqual(probe.probeSourceId, fooId, "非池平台的源不得成为探测目标");
            picks.push(probe.probeSourceId);
            cursor.noteAttempt(probe.probeSourceId);
        }
        assert.deepEqual(
            [...new Set(picks)].sort(),
            [wyId, txId].sort(),
            "探测必须覆盖全部可达源（不可达源不得占用探测槽）",
        );
        assert.equal(
            cursor.getAttempts(kgId),
            0,
            "关闭平台的源整个轮换过程中一次都不该被选中",
        );
        assert.equal(
            cursor.getAttempts(fooId),
            0,
            "非池平台的源整个轮换过程中一次都不该被选中",
        );
        // 全部可达源达标后探测槽必须关闭（稳态零额外请求）
        assert.equal(attachOf(runtime, request, route).probeSourceId, undefined);
    } finally {
        runtime.dispose();
    }
});

test("[P1-1] 关闭平台 / 非池平台源零请求，可达源仍被正常尝试", async () => {
    const cursor = new ProbeCursor();
    const started: Array<{ platform?: string; sourceId?: string }> = [];
    const runtime = new LxRuntime({
        proxy: false,
        resolveCache: new ResolveCache(),
        breaker: new SourceBreaker(),
        probeCursor: cursor,
        onResolveProgress: (event) => {
            if (event.phase === "start") {
                started.push({ platform: event.platform, sourceId: event.sourceId });
            }
        },
        matchMusicItem: async (_item, target) => ({
            matched: { platform: target, id: `cross-${target}` },
            message: "mock 命中",
        }),
    });
    try {
        await runtime.registerScript({
            scriptId: "p1",
            name: "可达性脚本",
            code: makeScript(REACHABILITY_SOURCES),
        });
        runtime.setSourceRouting(ROUTING_KG_OFF);
        const sources = runtime.getAllSources();
        const kgId = sources.find((source) => source.sourceKey === "kg")?.sourceId as string;
        const fooId = sources.find((source) => source.sourceKey === "foo")?.sourceId as string;

        await runtime.resolveMusicUrl({
            item: { platform: "wy", id: "1", title: "t", artist: "a", duration: 200 },
            quality: "standard",
            budgetMs: 4_000,
            samePlatformBudgetMs: 1_000,
        });

        assert.ok(started.some((item) => item.platform === "wy"), "可达的 wy 必须被尝试");
        assert.ok(started.some((item) => item.platform === "tx"), "可达的 tx 必须被尝试");
        assert.equal(started.some((item) => item.platform === "kg"), false, "关闭平台零请求");
        assert.equal(started.some((item) => item.platform === "foo"), false, "非池平台零请求");
        assert.equal(cursor.getAttempts(kgId), 0, "关闭平台源不得产生调用记录");
        assert.equal(cursor.getAttempts(fooId), 0, "非池平台源不得产生调用记录");
    } finally {
        runtime.dispose();
    }
});
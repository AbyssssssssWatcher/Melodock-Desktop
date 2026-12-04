/**
 * @file shared/lx-runtime/main/__tests__/resolve-budget.test.ts
 * @description
 * R2 取址调度器回归：
 * 1. 整首总预算到点立即结束并归因 `budget`；
 * 2. 自身平台 5s 阶段预算耗尽后进入通用池（下一个平台）；
 * 3. 目标平台没有可用源时**不触发**跨平台搜索（先查源再跨平台）；
 * 4. 匹配超时按未命中处理，并写 5 分钟负缓存（同歌同目标平台不重复搜）；
 * 5. 预加载请求显式 `priority:"low"`，普通播放 `high`（复用 R1 host-context）；
 * 6. 归因日志字段：platform/sourceId/quality/elapsedMs/budgetMs/verdict。
 *
 * 全部离线：预算用很小的时间值，源/匹配/探测全部注入。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/resolve-budget.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    resolveMusicUrl,
    WJ_ERROR_BUDGET_EXHAUSTED,
    WJ_ERROR_SEARCH_RATE_LIMITED,
    MATCH_TIMEOUT_MS,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
    type IResolveRequest,
} from "../resolve-orchestrator";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { MATCH_NEGATIVE_TTL_MS, MatchNegativeCache, buildMatchNegativeKey } from "../match-negative-cache";
import { WJ_ERROR_NO_CROSS_MATCH } from "../cross-match";
import {
    clearResolveAttributionLog,
    getResolveAttributionLog,
} from "../resolve-attribution";
import { toMusicInfo } from "../music-info";

/** 造源 */
function makeSource(platform: string, qualities: string[], scriptId = "s1"): IOrchestratorSource {
    return {
        sourceId: `${scriptId}::${platform}`,
        sourceKey: platform,
        scriptId,
        scriptName: scriptId,
        enabled: true,
        order: 0,
        qualities,
        supportsMusicUrl: true,
    };
}

/** 造请求（wy 歌） */
function request(overrides: Partial<IResolveRequest> = {}): IResolveRequest {
    return {
        item: { platform: "wy", id: "100", title: "t", artist: "a", duration: 200 },
        quality: "standard",
        crossPlatformResolve: true,
        ...overrides,
    };
}

/** 造依赖 */
function makeDeps(options: {
    sources: IOrchestratorSource[];
    callMusicUrl: IResolveOrchestratorDeps["callMusicUrl"];
    matchMusicItem?: IResolveOrchestratorDeps["matchMusicItem"];
    negativeCache?: MatchNegativeCache;
    breaker?: SourceBreaker;
}): IResolveOrchestratorDeps {
    return {
        getSources: (platform) => options.sources.filter((source) => source.sourceKey === platform),
        callMusicUrl: options.callMusicUrl,
        matchMusicItem: options.matchMusicItem,
        matchNegativeCache: options.negativeCache ?? new MatchNegativeCache(),
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        // 探测全部通过（本文件不测探测细节）
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker: options.breaker ?? new SourceBreaker(),
        resolveCache: new ResolveCache(),
    };
}

/** 永不返回 */
function neverResolve(): Promise<string> {
    return new Promise<string>(() => {
        /* 故意悬挂 */
    });
}

test("[R2-1] 整首总预算到点立即结束，归因 budget，不再叠加平台×源×档位", async () => {
    clearResolveAttributionLog();
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k", "128k"])],
        callMusicUrl: () => neverResolve(),
    });

    const startedAt = Date.now();
    const result = await resolveMusicUrl(
        request({ budgetMs: 60, samePlatformBudgetMs: 1000, crossPlatformResolve: false }),
        deps,
    );
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 500, `总预算 60ms 应在约 60ms 结束，实际 ${elapsedMs}ms`);
    assert.equal(result.ok, false);
    if (!result.ok) {
        assert.equal(result.code, WJ_ERROR_BUDGET_EXHAUSTED, "预算耗尽的错误码");
    }

    const log = getResolveAttributionLog().at(-1);
    assert.ok(log, "必须产出归因记录");
    assert.equal(log?.verdict, "budget");
    assert.equal(log?.budgetMs, 60);
    assert.equal(typeof log?.platform, "string");
    assert.equal(typeof log?.sourceId, "string");
    assert.equal(typeof log?.quality, "string");
    assert.ok((log?.elapsedMs ?? 0) >= 0);
});

test("[R2-2] 自身平台阶段预算耗尽 → 立即进通用池（下一个平台）", async () => {
    clearResolveAttributionLog();
    const calls: string[] = [];
    const deps = makeDeps({
        sources: [
            makeSource("wy", ["320k"], "s1"),
            makeSource("wy", ["320k"], "s2"),
            makeSource("tx", ["320k"], "s3"),
        ],
        callMusicUrl: async (source) => {
            calls.push(`${source.sourceKey}/${source.scriptId}`);
            if (source.sourceKey === "wy") {
                return neverResolve();
            }
            return "https://cdn.example/tx.mp3";
        },
        matchMusicItem: async (item, target) => ({
            matched: { platform: target, id: "cross-tx" },
            message: "mock 命中",
        }),
    });

    const startedAt = Date.now();
    const result = await resolveMusicUrl(
        request({ budgetMs: 4000, samePlatformBudgetMs: 40 }),
        deps,
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result.ok, true, "自身平台超时后必须还能在通用池拿到地址");
    if (result.ok) {
        assert.equal(result.actualPlatform, "tx");
        assert.equal(result.url, "https://cdn.example/tx.mp3");
    }
    assert.ok(elapsedMs < 500, `40ms 同平台预算 + 立即可用的 tx 应在 500ms 内，实际 ${elapsedMs}ms`);
    assert.ok(calls.includes("tx/s3"), "必须进入通用池并请求 tx 源");
});

test("[R2-2] 同平台预算耗尽会留下一条可读的预算归因", async () => {
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("wy", ["320k"], "s2")],
        callMusicUrl: () => neverResolve(),
    });
    const result = await resolveMusicUrl(
        request({ budgetMs: 1000, samePlatformBudgetMs: 40, crossPlatformResolve: false }),
        deps,
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
        assert.ok(
            result.attempts.some((attempt) => /预算已耗尽/.test(attempt.message ?? "")),
            "应有「自身平台预算已耗尽」记录",
        );
    }
});

test("[R2-3] 目标平台没有可用源 → 不做跨平台搜索", async () => {
    const matches: string[] = [];
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1")],
        callMusicUrl: async () => {
            throw new Error("mock 取址失败");
        },
        matchMusicItem: async (item, target) => {
            matches.push(target);
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock 命中" };
        },
    });

    const result = await resolveMusicUrl(request({ budgetMs: 1000 }), deps);
    assert.equal(result.ok, false);
    assert.deepEqual(matches, [], "tx 没有任何源时不应再搜一次");
    if (!result.ok) {
        assert.ok(
            result.attempts.some((attempt) => attempt.platform === "tx" && attempt.verdict === "noSource"),
            "应留下 tx 的 noSource 记录",
        );
    }
});

test("[R3-fix] 匹配超时按未命中处理，但**不写**负缓存（第二次会重新搜）", async () => {
    let matchCalls = 0;
    const negativeCache = new MatchNegativeCache();
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("tx", ["320k"], "s2")],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "wy") {
                throw new Error("mock 自身平台失败");
            }
            return "https://cdn.example/tx.mp3";
        },
        matchMusicItem: async () => {
            matchCalls += 1;
            return new Promise(() => {
                /* 匹配永远不返回 */
            });
        },
        negativeCache,
    });

    const req = request({ budgetMs: 4000, samePlatformBudgetMs: 200, matchTimeoutMs: 30 });
    const first = await resolveMusicUrl(req, deps);
    assert.equal(first.ok, false, "匹配超时按未命中，不应拿 tx 地址");
    assert.equal(matchCalls, 1);
    assert.equal(negativeCache.size(), 0, "**超时不得写负缓存**（一次抖动不该把歌判死 1 分钟）");
    assert.ok(
        first.ok === false &&
            first.attempts.some((attempt) => /不写负缓存/.test(attempt.message ?? "")),
        "超时记录应说明不写负缓存",
    );

    const second = await resolveMusicUrl(req, deps);
    assert.equal(second.ok, false);
    assert.equal(matchCalls, 2, "未写负缓存 → 第二次必须重新搜索");
    assert.ok(
        second.ok === false &&
            second.attempts.every((attempt) => !/负缓存命中/.test(attempt.message ?? "")),
        "第二次不应命中负缓存",
    );
});

test("[F1] 预加载匹配失败**不写**负缓存", async () => {
    let matchCalls = 0;
    const negativeCache = new MatchNegativeCache();
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("tx", ["320k"], "s2")],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "wy") {
                throw new Error("mock 自身平台失败");
            }
            return "https://cdn.example/tx.mp3";
        },
        matchMusicItem: async () => {
            matchCalls += 1;
            return { matched: null, code: WJ_ERROR_NO_CROSS_MATCH, message: "mock：明确了没找到" };
        },
        negativeCache,
    });

    const result = await resolveMusicUrl(
        request({ purpose: "preload", budgetMs: 4000, samePlatformBudgetMs: 200, matchTimeoutMs: 200 }),
        deps,
    );
    assert.equal(result.ok, false);
    assert.equal(matchCalls, 1);
    assert.equal(negativeCache.size(), 0, "预加载失败不得污染用户播放");
});

test("[F1] 用户点播命中负缓存 → 强制重试一次（命中则清掉旧结论）", async () => {
    const negativeCache = new MatchNegativeCache();
    const negativeKey = buildMatchNegativeKey("wy", "100", "tx");
    negativeCache.remember(negativeKey);
    let matchCalls = 0;
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("tx", ["320k"], "s2")],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "wy") {
                throw new Error("mock 自身平台失败");
            }
            return "https://cdn.example/tx.mp3";
        },
        matchMusicItem: async (_item, target) => {
            matchCalls += 1;
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock 命中" };
        },
        negativeCache,
    });

    const result = await resolveMusicUrl(
        request({ budgetMs: 4000, samePlatformBudgetMs: 200, matchTimeoutMs: 200 }),
        deps,
    );
    assert.equal(result.ok, true, "用户点播必须绕过负缓存重新搜到");
    if (result.ok) {
        assert.equal(result.actualPlatform, "tx");
    }
    assert.equal(matchCalls, 1, "负缓存不得挡住用户点播");
    assert.equal(negativeCache.size(), 0, "命中后应清掉旧的不匹配结论");
});

test("[F1] 预加载命中负缓存 → 直接跳过（不触发用户可见重试）", async () => {
    const negativeCache = new MatchNegativeCache();
    negativeCache.remember(buildMatchNegativeKey("wy", "100", "tx"));
    let matchCalls = 0;
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("tx", ["320k"], "s2")],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "wy") {
                throw new Error("mock 自身平台失败");
            }
            return "https://cdn.example/tx.mp3";
        },
        matchMusicItem: async () => {
            matchCalls += 1;
            return { matched: null, code: WJ_ERROR_NO_CROSS_MATCH, message: "mock" };
        },
        negativeCache,
    });

    const result = await resolveMusicUrl(
        request({ purpose: "preload", budgetMs: 4000, samePlatformBudgetMs: 200, matchTimeoutMs: 200 }),
        deps,
    );
    assert.equal(result.ok, false);
    assert.equal(matchCalls, 0, "预加载命中负缓存应跳过");
    assert.equal(negativeCache.size(), 1);
});

test("[F1] 限流不写负缓存，下一次仍会重新搜索", async () => {
    let matchCalls = 0;
    const negativeCache = new MatchNegativeCache();
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("tx", ["320k"], "s2")],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "wy") {
                throw new Error("mock 自身平台失败");
            }
            return "https://cdn.example/tx.mp3";
        },
        matchMusicItem: async () => {
            matchCalls += 1;
            return {
                matched: null,
                code: WJ_ERROR_SEARCH_RATE_LIMITED,
                message: "mock：wy 搜索限流",
            };
        },
        negativeCache,
    });

    const req = request({ budgetMs: 4000, samePlatformBudgetMs: 200, matchTimeoutMs: 200 });
    const first = await resolveMusicUrl(req, deps);
    assert.equal(first.ok, false);
    assert.equal(matchCalls, 1);
    assert.equal(negativeCache.size(), 0, "**限流不得写负缓存**");
    assert.ok(
        first.ok === false && first.attempts.some((attempt) => /限流/.test(attempt.message ?? "")),
        "限流应留下可读记录",
    );

    const second = await resolveMusicUrl(req, deps);
    assert.equal(second.ok, false);
    assert.equal(matchCalls, 2, "限流后下一次必须重新搜索");
});

test("[T7] 首次失败写负缓存 → 用户再次点播不被 60s 负缓存秒杀（重搜成功）", async () => {
    const negativeCache = new MatchNegativeCache();
    const negativeKey = buildMatchNegativeKey("wy", "100", "tx");
    let matchCalls = 0;
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("tx", ["320k"], "s2")],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "wy") {
                throw new Error("mock 自身平台失败");
            }
            return "https://cdn.example/tx.mp3";
        },
        // 第一次「明确没找到」→ 写负缓存；第二次命中
        matchMusicItem: async (_item, target) => {
            matchCalls += 1;
            if (matchCalls === 1) {
                return { matched: null, code: WJ_ERROR_NO_CROSS_MATCH, message: "mock：第一次明确没找到" };
            }
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock：第二次命中" };
        },
        negativeCache,
    });

    const req = request({ budgetMs: 4000, samePlatformBudgetMs: 200, matchTimeoutMs: 200 });

    // 第一次：用户主动点播，确认没找到 → 写负缓存（这是正常行为）
    const first = await resolveMusicUrl(req, deps);
    assert.equal(first.ok, false);
    assert.equal(matchCalls, 1);
    assert.equal(negativeCache.has(negativeKey), true, "首次明确没找到应写负缓存");

    // 用户「再点一次」：同一请求、purpose 未传 = 用户主动 → 必须 forget 后真搜索
    const second = await resolveMusicUrl(req, deps);
    assert.equal(second.ok, true, "再次点播必须绕过 60s 负缓存重新搜到（不再「再点秒失败」）");
    if (second.ok) {
        assert.equal(second.actualPlatform, "tx");
    }
    assert.equal(matchCalls, 2, "用户再次点播必须真搜索一次");
    assert.equal(negativeCache.has(negativeKey), false, "命中后应清掉旧的不匹配结论");
});

test("[R2-4] 负缓存 TTL：默认 1 分钟；到时后允许重新搜索", () => {
    assert.equal(MATCH_NEGATIVE_TTL_MS, 60_000, "R3-fix：默认负缓存 TTL 由 5 分钟缩短到 1 分钟");
    const cache = new MatchNegativeCache(1000);
    cache.remember("wy:1::tx", 10_000);
    assert.equal(cache.has("wy:1::tx", 10_500), true);
    assert.equal(cache.has("wy:1::tx", 11_001), false);
});

test("[R3-fix] 默认匹配超时 6s；剩余预算不足时按 min(6s, 剩余-2s) 封顶", async () => {
    assert.equal(MATCH_TIMEOUT_MS, 6_000, "匹配超时由 3s 放宽到 6s");

    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"], "s1"), makeSource("tx", ["320k"], "s2")],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "wy") {
                throw new Error("mock 自身平台失败");
            }
            return "https://cdn.example/tx.mp3";
        },
        matchMusicItem: async () => new Promise(() => undefined),
        negativeCache: new MatchNegativeCache(),
    });

    const startedAt = Date.now();
    const result = await resolveMusicUrl(
        request({ budgetMs: 3000, samePlatformBudgetMs: 30 }),
        deps,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.ok, false);
    // 总预算 3000ms，匹配最多 ~1000ms（剩余-2s），而不是等满 6s
    assert.ok(elapsedMs < 2000, `匹配不得吃光/突破整首预算，实际 ${elapsedMs}ms`);
});

test("[F1] 预算分配：tx 匹配超时后 kg 仍被尝试一次", async () => {
    const matchTargets: string[] = [];
    const deps = makeDeps({
        sources: [
            makeSource("wy", ["320k"], "s1"),
            makeSource("tx", ["320k"], "s2"),
            makeSource("kg", ["320k"], "s3"),
        ],
        callMusicUrl: async (source) => {
            if (source.sourceKey === "kg") {
                return "https://cdn.example/kg.mp3";
            }
            throw new Error("mock 该平台取址失败");
        },
        matchMusicItem: async (_item, target) => {
            matchTargets.push(target);
            if (target === "tx") {
                // tx 匹配一直不返回 → 只能用到「剩余-2s」的预算
                return new Promise(() => undefined);
            }
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock 命中" };
        },
        negativeCache: new MatchNegativeCache(),
    });

    const startedAt = Date.now();
    const result = await resolveMusicUrl(
        request({ budgetMs: 3000, samePlatformBudgetMs: 30 }),
        deps,
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result.ok, true, "kg 必须至少被尝试一次并成功");
    if (result.ok) {
        assert.equal(result.actualPlatform, "kg");
    }
    assert.ok(matchTargets.includes("kg"), `kg 应被尝试，实际匹配目标：${matchTargets.join(",")}`);
    assert.ok(elapsedMs < 2500, `匹配不得耗尽全部预算，实际 ${elapsedMs}ms`);
});

test("[R2-5] 预加载请求传 priority=low，普通播放传 priority=high", async () => {
    const priorities: Array<string | undefined> = [];
    const deps = makeDeps({
        sources: [makeSource("wy", ["320k"])],
        callMusicUrl: async (_source, params) => {
            priorities.push(params.priority);
            throw new Error("mock 失败");
        },
    });

    await resolveMusicUrl(request({ purpose: "preload", budgetMs: 500 }), deps);
    await resolveMusicUrl(request({ budgetMs: 500 }), deps);

    assert.deepEqual(priorities, ["low", "high"], "预加载 low / 普通播放 high");
});
/**
 * @file shared/lx-runtime/main/__tests__/r1-regressions.test.ts
 * @description
 * 播放改造 R1 编排层回归：
 * - R1-2：预加载失败**不计熔断**（后台预热不能把播放源打死）；
 * - R1-5：档位探测（`probeMode`）成功**不写**主 ResolveCache（否则 5 档探测会挤掉播放缓存）；
 * - R1-3：被 abort 的取址不写回结果（迟到的成功不可信）。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/r1-regressions.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    LxPreemptedError,
    resolveMusicUrl,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
    type IResolveRequest,
} from "../resolve-orchestrator";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { toMusicInfo } from "../music-info";

/** 造源 */
function makeSource(): IOrchestratorSource {
    return {
        sourceId: "s1::tx",
        sourceKey: "tx",
        scriptId: "s1",
        scriptName: "s1",
        enabled: true,
        order: 0,
        qualities: ["128k"],
        supportsMusicUrl: true,
    };
}

/** 基础请求 */
function request(overrides: Partial<IResolveRequest> = {}): IResolveRequest {
    return {
        item: { platform: "tx", id: "m1", title: "t", artist: "a", duration: 200 },
        quality: "standard",
        crossPlatformResolve: false,
        ...overrides,
    };
}

/** 造依赖（callMusicUrl 默认恒失败） */
function makeDeps(overrides: Partial<IResolveOrchestratorDeps> = {}): {
    deps: IResolveOrchestratorDeps;
    breaker: SourceBreaker;
    cache: ResolveCache;
} {
    const source = makeSource();
    const breaker = new SourceBreaker();
    const cache = new ResolveCache();
    const deps: IResolveOrchestratorDeps = {
        getSources: () => [source],
        callMusicUrl: async () => {
            throw new Error("mock: 取址失败");
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker,
        resolveCache: cache,
        ...overrides,
    };
    return { deps, breaker, cache };
}

test("[R1-2] 预加载连续失败 3 次，源仍未熔断", async () => {
    const { deps, breaker } = makeDeps();
    for (let i = 0; i < 3; i += 1) {
        const result = await resolveMusicUrl(request({ purpose: "preload" }), deps);
        assert.equal(result.ok, false);
    }
    assert.equal(breaker.isAvailable("s1::tx"), true, "预加载失败不应计入熔断");
});

test("[R1-2] 对照组：普通播放失败 3 次会熔断（证明上面的断言不是恒真）", async () => {
    const { deps, breaker } = makeDeps();
    for (let i = 0; i < 3; i += 1) {
        await resolveMusicUrl(request(), deps);
    }
    assert.equal(breaker.isAvailable("s1::tx"), false, "普通播放失败 3 次应触发熔断");
});

test("[R1-5] 探测成功不写 ResolveCache；普通取址成功写入", async () => {
    const source = makeSource();
    const cache = new ResolveCache();
    const deps = makeDeps({
        resolveCache: cache,
        getSources: () => [source],
        callMusicUrl: async () => "https://cdn.example/song.flac",
        probe: async () => ({
            ok: true,
            verdict: "ok",
            fromCache: false,
            format: { codec: "flac", lossless: true, duration: 200 },
            totalLength: 1_000_000,
            verifiedAt: 1,
        }),
    }).deps;

    // 探测：成功但**不**写缓存
    const probeResult = await resolveMusicUrl(request({ probeMode: true }), deps);
    assert.equal(probeResult.ok, true);
    assert.equal(cache.size(), 0, "探测结果不得进入主 ResolveCache");

    // 普通取址：成功且写入（同一份缓存实例）
    const normalResult = await resolveMusicUrl(request(), deps);
    assert.equal(normalResult.ok, true);
    assert.equal(cache.size(), 1, "普通取址成功应写缓存");
});

test("[R1-5] 预加载成功仍写 ResolveCache（否则预加载白跑）", async () => {
    const source = makeSource();
    const cache = new ResolveCache();
    const deps = makeDeps({
        resolveCache: cache,
        getSources: () => [source],
        callMusicUrl: async () => "https://cdn.example/song.flac",
        probe: async () => ({
            ok: true,
            verdict: "ok",
            fromCache: false,
            format: { codec: "flac", lossless: true, duration: 200 },
            totalLength: 1_000_000,
            verifiedAt: 1,
        }),
    }).deps;

    const result = await resolveMusicUrl(request({ purpose: "preload" }), deps);
    assert.equal(result.ok, true);
    assert.equal(cache.size(), 1, "预加载成功必须写缓存");
});

test("[R1-3] 被 abort 的取址抛 LxPreemptedError 且不写缓存", async () => {
    const source = makeSource();
    const cache = new ResolveCache();
    const controller = new AbortController();
    const deps = makeDeps({
        resolveCache: cache,
        getSources: () => [source],
        callMusicUrl: (s, params) =>
            new Promise<string>((_resolve, reject) => {
                params.signal?.addEventListener("abort", () => reject(new Error("canceled")), { once: true });
            }),
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
    }).deps;

    setTimeout(() => controller.abort(), 10);
    await assert.rejects(
        () => resolveMusicUrl(request({ signal: controller.signal }), deps),
        LxPreemptedError,
    );
    assert.equal(cache.size(), 0, "被抢占的结果不得写回缓存");
});
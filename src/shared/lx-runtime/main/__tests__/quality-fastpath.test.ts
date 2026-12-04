/**
 * @file shared/lx-runtime/main/__tests__/quality-fastpath.test.ts
 * @description
 * R4 音质快速路径：
 * - 首次/自动取址只请求「最高可用档」，失败降一档，**最多 2 次**，不遍历整个阶梯；
 * - 手动切档（`exactNative`）/ 档位探测（`probeMode`）保留原有阶梯，不受 2 次上限；
 * - 最高档失败能自动回退下一档且不报错（由编排层继续试，不抛）。
 *
 * 全部离线：源/探测注入。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/quality-fastpath.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    resolveMusicUrl,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
    type IResolveRequest,
} from "../resolve-orchestrator";
import {
    FAST_RESOLVE_MAX_ATTEMPTS,
    buildFastSourceLadder,
    buildSourceLadder,
} from "../quality-map";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { toMusicInfo } from "../music-info";

/** 造源 */
function makeSource(qualities: string[]): IOrchestratorSource {
    return {
        sourceId: "s1::tx",
        sourceKey: "tx",
        scriptId: "s1",
        scriptName: "s1",
        enabled: true,
        order: 0,
        qualities,
        supportsMusicUrl: true,
    };
}

/** 造请求（tx 歌，限定自身平台，避免测试被跨平台干扰） */
function request(overrides: Partial<IResolveRequest> = {}): IResolveRequest {
    return {
        item: { platform: "tx", id: "m1", title: "t", artist: "a", duration: 200 },
        quality: "super",
        crossPlatformResolve: false,
        ...overrides,
    };
}

/** 造依赖；`succeedAt` 指定第几次调用开始成功（1 = 首次成功） */
function makeDeps(succeedAt: number | null): {
    deps: IResolveOrchestratorDeps;
    calls: string[];
} {
    const calls: string[] = [];
    const deps: IResolveOrchestratorDeps = {
        getSources: () => [makeSource(["master", "flac", "320k", "128k"])],
        callMusicUrl: async (_source, params) => {
            calls.push(params.quality);
            if (succeedAt !== null && calls.length >= succeedAt) {
                return "https://cdn.example/song.flac";
            }
            throw new Error("mock: 该档不可用");
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        probe: async () => ({
            ok: true,
            verdict: "ok",
            fromCache: false,
            format: { codec: "flac", lossless: true, sampleRate: 44_100, bitDepth: 16 },
        }),
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
    };
    return { deps, calls };
}

test("[R4-1] 首次取址只请求「最高可用档」，成功即播（1 次）", async () => {
    const { deps, calls } = makeDeps(1);
    const result = await resolveMusicUrl(request(), deps);

    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["master"], "用户 super + 源最高 master → 只请求 master");
    assert.equal(calls.length, 1);
});

test("[R4-2] 最高档失败降一档，第二档成功即播（2 次）", async () => {
    const { deps, calls } = makeDeps(2);
    const result = await resolveMusicUrl(request(), deps);

    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["master", "flac"], "只降一档，不遍历 flac 以下");
    if (result.ok) {
        assert.equal(result.nativeQuality, "flac");
    }
});

test("[R4-2] 前两档都失败 → 最多 2 次即停（不遍历 320k/128k）", async () => {
    const { deps, calls } = makeDeps(3);
    const result = await resolveMusicUrl(request(), deps);

    assert.equal(result.ok, false);
    assert.deepEqual(calls, ["master", "flac"], "最多请求 2 次");
    assert.equal(calls.length, FAST_RESOLVE_MAX_ATTEMPTS);
});

test("[R4-3] 手动切档 exactNative 保留完整阶梯，不被 2 次上限裁剪", () => {
    const source = makeSource(["master", "flac", "320k", "128k"]);
    const ladder = buildSourceLadder(source.qualities, { quality: "super" });
    assert.ok(ladder.length >= 3, "前提：源声明了 3 档以上");

    const auto = buildFastSourceLadder(ladder, {});
    assert.deepEqual(auto, ladder.slice(0, 2), "自动取址只保留前 2 档");

    const manual = buildFastSourceLadder(ladder, { exactNative: "flac" });
    assert.deepEqual(manual, ladder, "手动切档不裁剪");

    const probe = buildFastSourceLadder(ladder, { probeMode: true });
    assert.deepEqual(probe, ladder, "档位探测不裁剪");
});

test("[R4-3] exactNative 只请求指定档位（沿用既有语义）", async () => {
    const { deps, calls } = makeDeps(null);
    const result = await resolveMusicUrl(request({ exactNative: "flac" }), deps);

    assert.equal(result.ok, false);
    assert.deepEqual(calls, ["flac"], "手动指定 flac 就只问 flac");
});

test("[R4-6] 探测模式（tier-probe）成功不写主 ResolveCache", async () => {
    const { deps } = makeDeps(1);
    const cache = new ResolveCache();
    deps.resolveCache = cache;

    const result = await resolveMusicUrl(request({ probeMode: true }), deps);

    assert.equal(result.ok, true, "探测成功应返回结果");
    assert.equal(cache.size(), 0, "探测结果不得进入主 ResolveCache");
});
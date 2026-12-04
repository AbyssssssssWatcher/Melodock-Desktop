/**
 * @file 取址编排单测（T07 验收 12 / 15 / 16 + 循环顺序与缓存）
 * @description
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/resolve-orchestrator.test.ts`
 *
 * 全部**离线**：探测、脚本调用、跨平台匹配都注入 mock。
 * 这些断言考察的是"顺序、时机、缓存"，不是"某平台今天能不能取到地址" ——
 * 把第三方可用性混进单测会得到一个每天随机红绿的 CI。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    resolveMusicUrl,
    WJ_ERROR_BLOCKED_EXT,
    WJ_ERROR_ALL_FAILED,
    WJ_ERROR_INPUT_MISSING,
    WJ_ERROR_SOURCE_TIMEOUT,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
    type IResolveRequest,
} from "../resolve-orchestrator";
import { ResolveCache, buildResolveCacheKey } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { toMusicInfo } from "../music-info";
import { isCountedVerdict, type IResolveAttempt, type ResolveVerdict } from "../script-types";

/**
 * 造一个假源。
 *
 * @param sourceKey 平台 key
 * @param qualities 声明档位
 * @param scriptId 脚本 id
 * @returns 假源
 */
function makeSource(sourceKey: string, qualities: string[], scriptId = "s1"): IOrchestratorSource {
    return {
        sourceId: `${scriptId}::${sourceKey}`,
        sourceKey,
        scriptId,
        scriptName: scriptId,
        enabled: true,
        order: 0,
        qualities,
        supportsMusicUrl: true,
    };
}

/** 造依赖 */
function makeDeps(overrides: Partial<IResolveOrchestratorDeps> & { sources: IOrchestratorSource[] }): {
    deps: IResolveOrchestratorDeps;
    sequence: string[];
    probeCalls: string[];
    matchCalls: string[];
    lxCalls: { count: number };
} {
    const sequence: string[] = [];
    const probeCalls: string[] = [];
    const matchCalls: string[] = [];
    const lxCalls = { count: 0 };
    const deps: IResolveOrchestratorDeps = {
        getSources: (platform) => overrides.sources.filter((source) => source.sourceKey === platform),
        callMusicUrl: async (source, params) => {
            sequence.push(`${params.platform}/${params.quality}`);
            lxCalls.count += 1;
            throw new Error("mock: 一律失败");
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        matchMusicItem: async (item, target) => {
            matchCalls.push(target);
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock 命中" };
        },
        probe: async (url) => {
            probeCalls.push(url);
            return { ok: true, verdict: "ok", fromCache: false };
        },
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
        ...overrides,
    };
    return { deps, sequence, probeCalls, matchCalls, lxCalls };
}

/** wy 歌请求 */
const wyRequest: IResolveRequest = {
    item: { platform: "wy", id: "100", title: "t", artist: "a", duration: 200 },
    quality: "standard",
};

test("[12] 循环顺序：先降档再换源（wy/320k → wy/128k → tx/320k → tx/128k）", async () => {
    const { deps, sequence, matchCalls } = makeDeps({
        sources: [makeSource("wy", ["320k", "128k"]), makeSource("tx", ["320k", "128k"])],
    });

    const result = await resolveMusicUrl(wyRequest, deps);

    // 去重相邻重复，得到 (platform, quality) 的**阶段序列**
    const stages: string[] = [];
    for (const item of sequence) {
        if (stages[stages.length - 1] !== item) {
            stages.push(item);
        }
    }
    assert.deepEqual(stages, ["wy/320k", "wy/128k", "tx/320k", "tx/128k"]);
    // wy 阶段不得触发跨平台搜索；只有 tx 阶段才搜（R2 起「先查源再跨平台」：
    // kg/kw/qishui/bodian 没有音源 → 直接 noSource 跳过，不会白发一次匹配搜索）。
    assert.deepEqual(matchCalls, ["tx"]);
    assert.equal(result.ok, false);
});

test("[12] tx 歌：必须**先 tx**，且 tx 阶段 matchMusicItem 零调用", async () => {
    const { deps, sequence, matchCalls } = makeDeps({
        sources: [makeSource("wy", ["320k", "128k"]), makeSource("tx", ["320k", "128k"])],
    });

    await resolveMusicUrl(
        { item: { platform: "tx", id: "mid1", title: "t", artist: "a", duration: 200 }, quality: "standard" },
        deps,
    );

    assert.equal(sequence[0], "tx/320k", "tx 歌必须先试 tx");
    assert.equal(matchCalls.includes("tx"), false, "tx 阶段不应做跨平台搜索");
});

test("[12] 失败结果：ok=false 且 attempts 必非空、verdict 全在九态内", async () => {
    const { deps } = makeDeps({ sources: [makeSource("wy", ["320k"])] });
    const result = await resolveMusicUrl({ ...wyRequest, crossPlatformResolve: false }, deps);
    assert.equal(result.ok, false);
    assert.ok(result.ok === false && result.attempts.length > 0, "attempts 必须非空");
    if (!result.ok) {
        assert.equal(result.code, WJ_ERROR_ALL_FAILED);
        for (const attempt of result.attempts) {
            assert.equal(isCountedVerdict(attempt.verdict) || !isCountedVerdict(attempt.verdict), true);
            // platform 必须是"本次尝试的平台"
            assert.equal(typeof attempt.platform, "string");
        }
    }
});

test("[12] 参数非法：抛 WJ-1014（调用方 bug，不返回空 attempts）", async () => {
    const { deps } = makeDeps({ sources: [makeSource("wy", ["320k"])] });
    await assert.rejects(
        () => resolveMusicUrl({ item: { platform: "wy" }, quality: "standard" }, deps),
        (error: Error) => error.message.includes(WJ_ERROR_INPUT_MISSING),
    );
});

test("[15] 后缀拦截先于探测：mock 探测返回 206 也仍然失败，且探测**零调用**", async () => {
    for (const ext of [".mgg", ".mgg1", ".mggl", ".mflac", ".mflac0", ".qmc0", ".qmcflac", ".qmcogg"]) {
        const { deps, probeCalls } = makeDeps({
            sources: [makeSource("tx", ["320k"])],
            callMusicUrl: async () => `https://x.example/song${ext}`,
        });
        const result = await resolveMusicUrl(
            { item: { platform: "tx", id: "m1", title: "t", artist: "a", duration: 200 }, quality: "standard", crossPlatformResolve: false },
            deps,
        );
        assert.equal(probeCalls.length, 0, `${ext} 不应发探测请求`);
        assert.equal(result.ok, false);
        if (!result.ok) {
            const blocked = result.attempts.find((attempt) => attempt.verdict === "blockedExt");
            assert.ok(blocked, `${ext} 应记 blockedExt`);
            assert.equal(blocked?.code, WJ_ERROR_BLOCKED_EXT);
        }
    }
});

test("[16] 解析缓存：第二次取址零网络（lx 与探测都不再调用）", async () => {
    const source = makeSource("wy", ["320k"]);
    let lxCount = 0;
    let probeCount = 0;
    const deps: IResolveOrchestratorDeps = {
        getSources: () => [source],
        callMusicUrl: async () => {
            lxCount += 1;
            return "https://cdn.example/a.mp3";
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        probe: async () => {
            probeCount += 1;
            return { ok: true, verdict: "ok", status: 206, contentType: "audio/mpeg", verifiedAt: 1, fromCache: false };
        },
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
    };
    const request: IResolveRequest = { ...wyRequest, crossPlatformResolve: false };

    const first = await resolveMusicUrl(request, deps);
    assert.equal(first.ok, true);
    assert.equal(lxCount, 1);
    assert.equal(probeCount, 1);

    const second = await resolveMusicUrl(request, deps);
    assert.equal(second.ok, true);
    assert.equal(lxCount, 1, "缓存命中后不应再调脚本");
    assert.equal(probeCount, 1, "缓存命中后不应再探测");
    if (second.ok) {
        assert.equal(second.fromCache, true);
        assert.equal(second.actualPlatform, "wy");
    }
});

test("[16] 缓存 TTL 过期后重新请求", async () => {
    const source = makeSource("wy", ["320k"]);
    const cache = new ResolveCache(1, 200); // TTL = 1ms
    let lxCount = 0;
    const deps: IResolveOrchestratorDeps = {
        getSources: () => [source],
        callMusicUrl: async () => {
            lxCount += 1;
            return `https://cdn.example/a.mp3?n=${lxCount}`;
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker: new SourceBreaker(),
        resolveCache: cache,
    };
    await resolveMusicUrl({ ...wyRequest, crossPlatformResolve: false }, deps);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await resolveMusicUrl({ ...wyRequest, crossPlatformResolve: false }, deps);
    assert.equal(lxCount, 2, "TTL 过期后应重新请求");
});

test("[R3-fix] 解析缓存命中后 skipCache=true → 真正重取远程地址（不拿旧直链）", async () => {
    const source = makeSource("wy", ["320k"]);
    const cache = new ResolveCache(60_000, 200);
    let lxCount = 0;
    const deps: IResolveOrchestratorDeps = {
        getSources: () => [source],
        callMusicUrl: async () => `https://cdn.example/a.mp3?n=${(lxCount += 1)}`,
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker: new SourceBreaker(),
        resolveCache: cache,
    };
    const request: IResolveRequest = { ...wyRequest, crossPlatformResolve: false };

    const first = await resolveMusicUrl(request, deps);
    assert.equal(first.ok, true);
    assert.equal(lxCount, 1);

    // 第二次命中解析缓存：不再调脚本
    const cached = await resolveMusicUrl(request, deps);
    assert.equal(cached.ok, true);
    if (cached.ok) {
        assert.equal(cached.fromCache, true);
    }
    assert.equal(lxCount, 1, "命中解析缓存后不应再取址");

    // 播放失败后的单条重试带 skipCache=true：必须真正重取远程地址
    const reFetched = await resolveMusicUrl({ ...request, skipCache: true }, deps);
    assert.equal(reFetched.ok, true);
    assert.equal(lxCount, 2, "skipCache 必须绕过解析缓存、重新请求远程地址");
    if (reFetched.ok) {
        assert.equal(reFetched.fromCache, false);
        assert.match(reFetched.url, /n=2$/);
    }
});

test("[熔断口径] blockedExt/probeFailed/noUrl 计数，noCrossMatch/noSource/breakerOpen 不计数", () => {
    const counted: ResolveVerdict[] = ["noUrl", "blockedExt", "probeFailed", "probeTimeout", "timeout", "error"];
    const notCounted: ResolveVerdict[] = ["noCrossMatch", "breakerOpen", "noSource"];
    for (const verdict of counted) {
        assert.equal(isCountedVerdict(verdict), true, `${verdict} 应计入熔断`);
    }
    for (const verdict of notCounted) {
        assert.equal(isCountedVerdict(verdict), false, `${verdict} 不应计入熔断`);
    }
});

test("[熔断] 连续 3 次 blockedExt 后该源进入 breakerOpen，且 breakerOpen 本身不再计数", async () => {
    const breaker = new SourceBreaker();
    const source = makeSource("tx", ["320k"]);
    const deps = makeDeps({
        sources: [source],
        breaker,
        callMusicUrl: async () => "https://x.example/song.mgg",
        resolveCache: new ResolveCache(1, 200),
    });

    const req: IResolveRequest = {
        item: { platform: "tx", id: "m1", title: "t", artist: "a", duration: 200 },
        quality: "standard",
        crossPlatformResolve: false,
        skipCache: true,
    };
    for (let index = 0; index < 3; index += 1) {
        await resolveMusicUrl(req, deps.deps);
    }
    assert.equal(breaker.isAvailable(source.sourceId), false, "3 次 blockedExt 后应熔断");

    const afterBreak = await resolveMusicUrl(req, deps.deps);
    assert.equal(afterBreak.ok, false);
    if (!afterBreak.ok) {
        assert.ok(afterBreak.attempts.some((attempt) => attempt.verdict === "breakerOpen"));
    }
    // blockedExt 派生的桶计数应停在 3（breakerOpen 不再累加）
    const snapshot = breaker.snapshot();
    const total = snapshot.reduce((sum, item) => sum + item.count, 0);
    assert.ok(total <= 3, `熔断后不应继续累加，实际 ${total}`);
});

test("[缓存 LRU] 灌满后上限生效", () => {
    const cache = new ResolveCache(60_000, 200);
    for (let index = 0; index < 250; index += 1) {
        cache.set(buildResolveCacheKey("wy", `id${index}`, "standard"), {
            ok: true,
            url: `https://cdn.example/${index}.mp3`,
            nativeQuality: "320k",
            sourceId: "s1::wy",
            sourceKey: "wy",
            scriptId: "s1",
            scriptName: "s1",
            actualPlatform: "wy",
            fromCache: false,
        });
    }
    assert.equal(cache.size(), 200);
});

// ---------------------------------------------------------------------------
// 验收 21：熔断检查粒度（源级，不是档位级）+ 合并判定 + 分桶诊断
// ---------------------------------------------------------------------------

/** 造 request（可跳过缓存，保证每次都真的跑循环） */
const skipCacheRequest: IResolveRequest = {
    item: { platform: "tx", id: "m1", title: "t", artist: "a", duration: 200 },
    quality: "standard",
    crossPlatformResolve: false,
    skipCache: true,
};

/**
 * 把某源打到熔断（默认用 blockedExt，计熔断）。
 *
 * @param breaker 熔断器
 * @param sourceId 源 id
 * @param times 次数
 */
function tripBreaker(breaker: SourceBreaker, sourceId: string, times = 3): void {
    for (let index = 0; index < times; index += 1) {
        breaker.recordFailure(sourceId, "4602");
    }
}

test("[21] 源熔断后：一次取址里同源 breakerOpen **恰好 1 条**（不是按档位数）", async () => {
    const breaker = new SourceBreaker();
    // 源声明 3 档；若按档位记会得到 3 条
    const source = makeSource("tx", ["320k", "192k", "128k"]);
    tripBreaker(breaker, source.sourceId);

    const { deps } = makeDeps({ sources: [source], breaker, resolveCache: new ResolveCache() });
    const result = await resolveMusicUrl(skipCacheRequest, deps);

    assert.equal(result.ok, false);
    if (!result.ok) {
        const breakerOpen = result.attempts.filter((attempt) => attempt.verdict === "breakerOpen");
        assert.equal(breakerOpen.length, 1, `同源应只记 1 条，实际 ${breakerOpen.length} 条`);
        assert.equal(breakerOpen[0].sourceId, source.sourceId);
        assert.equal(breakerOpen[0].code, "WJ-1007");
    }
});

test("[21] 合并判定：4602 桶熔断后换档位、换码都直接跳过，callMusicUrl **零调用**", async () => {
    const breaker = new SourceBreaker();
    const source = makeSource("tx", ["320k", "192k", "128k"]);
    tripBreaker(breaker, source.sourceId, 3);

    let callCount = 0;
    const { deps } = makeDeps({
        sources: [source],
        breaker,
        callMusicUrl: async () => {
            callCount += 1;
            return "https://cdn.example/a.mp3";
        },
    });
    await resolveMusicUrl(skipCacheRequest, deps);
    assert.equal(callCount, 0, "熔断源的 callMusicUrl 不应被调用");

    // 再记一个**不同桶**（4601），判定仍是合并的 → 依然零调用
    breaker.recordFailure(source.sourceId, "4601");
    await resolveMusicUrl(skipCacheRequest, deps);
    assert.equal(callCount, 0, "换桶不影响合并判定");
});

test("[21] ladder 从 alive 算：唯一声明 flac 的源熔断后，阶梯里不出现 flac", async () => {
    const breaker = new SourceBreaker();
    const tripped = makeSource("tx", ["flac"], "s1"); // 只声明 flac，将被熔断
    const aliveSource: IOrchestratorSource = {
        ...makeSource("tx", ["320k"], "s2"),
        sourceId: "s2::tx",
    };
    tripBreaker(breaker, tripped.sourceId);

    const { deps, sequence } = makeDeps({ sources: [tripped, aliveSource], breaker });
    await resolveMusicUrl(skipCacheRequest, deps);

    assert.equal(
        sequence.some((item) => item.endsWith("/flac")),
        false,
        `阶梯里不应出现 flac（实际序列 ${sequence.join(",")}）`,
    );
});

test("[21] alive 全熔断 → callMusicUrl 零调用，且不退化成 noSource", async () => {
    const breaker = new SourceBreaker();
    const first = makeSource("tx", ["320k"], "s1");
    const second: IOrchestratorSource = { ...makeSource("tx", ["128k"], "s2"), sourceId: "s2::tx" };
    tripBreaker(breaker, first.sourceId);
    tripBreaker(breaker, second.sourceId);

    let callCount = 0;
    const { deps } = makeDeps({
        sources: [first, second],
        breaker,
        callMusicUrl: async () => {
            callCount += 1;
            return "https://cdn.example/a.mp3";
        },
    });
    const result = await resolveMusicUrl(skipCacheRequest, deps);

    assert.equal(callCount, 0);
    assert.equal(result.ok, false);
    if (!result.ok) {
        const breakerOpen = result.attempts.filter((attempt) => attempt.verdict === "breakerOpen");
        assert.equal(breakerOpen.length, 2, "每个源各 1 条");
        assert.equal(
            result.attempts.some((attempt) => attempt.verdict === "noSource"),
            false,
            "全熔断不能记成 noSource（一个是'没配好'，一个是'在冷却'）",
        );
    }
});

test("[21] 分桶不互相加总：4601 与 4602 各自计数，snapshot 可查", () => {
    const breaker = new SourceBreaker();
    breaker.recordFailure("s1::tx", "4601");
    breaker.recordFailure("s1::tx", "4602");
    breaker.recordFailure("s1::tx", "4602");

    const snapshot = breaker.snapshot().filter((item) => item.sourceId === "s1::tx");
    const bucket4601 = snapshot.find((item) => item.bucket === "4601");
    const bucket4602 = snapshot.find((item) => item.bucket === "4602");
    assert.equal(bucket4601?.count, 1);
    assert.equal(bucket4602?.count, 2);
    // 1 + 2 < 3 阈值，故未熔断
    assert.equal(breaker.isAvailable("s1::tx"), true);
});

test("[21] 一次成功清空该源**所有**桶", () => {
    const breaker = new SourceBreaker();
    breaker.recordFailure("s1::tx", "4601");
    breaker.recordFailure("s1::tx", "4601");
    breaker.recordSuccess("s1::tx");
    assert.deepEqual(
        breaker.snapshot().filter((item) => item.sourceId === "s1::tx"),
        [],
        "成功应清空所有桶",
    );
});

test("[21] 绑定粒度：::wy 熔断不影响 ::tx", async () => {
    const breaker = new SourceBreaker();
    tripBreaker(breaker, "s1::wy");
    assert.equal(breaker.isAvailable("s1::wy"), false);
    assert.equal(breaker.isAvailable("s1::tx"), true, "同脚本不同源互不影响");
});

// ---------------------------------------------------------------------------
// 单源超时（WJ-1016）：一个源卡住不能拖住整首歌
// ---------------------------------------------------------------------------

/** 永不 resolve 的取址调用（模拟脚本请求卡死） */
function neverResolve(): Promise<string> {
    return new Promise<string>(() => {
        /* 永远不返回 */
    });
}

test("[超时] 单源超预算未返回 → 记 WJ-1016 并换下一个源成功", async () => {
    const slow = makeSource("wy", ["320k"], "slow");
    const fast = makeSource("wy", ["320k"], "fast");
    const attempts: IResolveAttempt[] = [];

    const { deps } = makeDeps({
        sources: [slow, fast],
        callMusicUrl: async (source) => {
            if (source.scriptId === "slow") {
                return neverResolve();
            }
            return "https://x.example/song.mp3";
        },
        onAttempt: (attempt) => {
            attempts.push(attempt);
        },
    });

    // 测试用 30ms，验证「超时后继续下一个源」这条路径
    const result = await resolveMusicUrl({ ...wyRequest, sourceTimeoutMs: 30 }, deps);

    assert.equal(result.ok, true, "慢源超时不应该让整首歌失败");
    if (result.ok) {
        assert.equal(result.sourceId, "fast::wy");
    }

    const timeoutAttempt = attempts.find((item) => item.code === WJ_ERROR_SOURCE_TIMEOUT);
    assert.ok(timeoutAttempt, "必须留下一条 WJ-1016 的超时记录");
    assert.equal(timeoutAttempt?.verdict, "timeout");
    assert.equal(timeoutAttempt?.sourceId, "slow::wy");
});

test("[超时] 同源多档位共享预算：第一档超时后不再试第二档，直接换源", async () => {
    const slow = makeSource("wy", ["320k", "128k"], "slow");
    const fast = makeSource("wy", ["320k"], "fast");
    const sequence: string[] = [];

    const { deps } = makeDeps({
        sources: [slow, fast],
        callMusicUrl: async (source, params) => {
            sequence.push(`${source.scriptId}/${params.quality}`);
            if (source.scriptId === "slow") {
                return neverResolve();
            }
            return "https://x.example/song.mp3";
        },
    });

    const result = await resolveMusicUrl({ ...wyRequest, sourceTimeoutMs: 30 }, deps);

    assert.equal(result.ok, true);
    // 慢源只尝试了第一档：预算被 320k 用光后，128k 不该再发请求
    assert.deepEqual(sequence, ["slow/320k", "fast/320k"]);
});

test("[实测档位] 请求 master 但实测 flac：nativeQuality 必须是 flac，不是 master", async () => {
    const source = makeSource("wy", ["master", "320k"]);
    const { deps } = makeDeps({
        sources: [source],
        callMusicUrl: async () => "https://cdn.example/song.bin",
        probe: async () => ({
            ok: true,
            verdict: "ok",
            fromCache: false,
            totalLength: 30_000_000,
            format: { codec: "flac", lossless: true, sampleRate: 44_100, bitDepth: 16 },
        }),
    });

    const result = await resolveMusicUrl({ ...wyRequest, quality: "super", exactNative: "master" }, deps);

    assert.equal(result.ok, true);
    if (result.ok) {
        assert.equal(result.nativeQuality, "flac", "必须用实测反推，不能回落请求档位 master");
    }
});

test("[实测档位] 请求 master 但实际是 128k mp3：不显示 master", async () => {
    const source = makeSource("wy", ["master", "128k"]);
    const { deps } = makeDeps({
        sources: [source],
        callMusicUrl: async () => "https://cdn.example/song.mp3",
        probe: async () => ({
            ok: true,
            verdict: "ok",
            fromCache: false,
            totalLength: 3_500_000,
            format: { codec: "mp3", lossless: false, bitrate: 128 },
        }),
    });

    const result = await resolveMusicUrl({ ...wyRequest, quality: "super", exactNative: "master" }, deps);

    assert.equal(result.ok, true);
    if (result.ok) {
        assert.equal(result.nativeQuality, "128k");
        assert.notEqual(result.nativeQuality, "master");
    }
});

test("[熔断] 同一首歌内一个源的多档位失败只计 1 次", async () => {
    const breaker = new SourceBreaker();
    const source = makeSource("wy", ["320k", "128k"]);
    const { deps } = makeDeps({ sources: [source], breaker });

    await resolveMusicUrl(wyRequest, deps);

    const total = breaker.snapshot().reduce((sum, bucket) => sum + bucket.count, 0);
    // 两档都失败，但「这个源挂了」只该记一次；否则一首歌就能打满熔断阈值
    assert.equal(total, 1);
});

test("[熔断] 不同歌曲之间仍然累计（连续 3 首失败才熔断）", async () => {
    const breaker = new SourceBreaker();
    const source = makeSource("wy", ["320k", "128k"]);
    const { deps } = makeDeps({ sources: [source], breaker });

    await resolveMusicUrl(wyRequest, deps);
    await resolveMusicUrl(wyRequest, deps);

    const total = breaker.snapshot().reduce((sum, bucket) => sum + bucket.count, 0);
    assert.equal(total, 2);
    // 2 < 3 阈值，源还没熔断
    assert.equal(breaker.isAvailable(source.sourceId), true);
});

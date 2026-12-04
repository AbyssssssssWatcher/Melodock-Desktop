/**
 * @file main/__tests__/cross-match-provider.test.ts
 * @description
 * 跨平台匹配接线单测（歌单来源平台 ↔ 播放取址平台解耦）。
 *
 * 运行：`npx tsx --test src/main/__tests__/cross-match-provider.test.ts`
 *
 * ## 这一组守的是什么
 * 1. **注入存在**：`createCrossMatchProvider()` 返回的东西能被编排层直接消费
 *    （以前 `matchMusicItem` 恒为 `undefined`，汽水歌单一首也播不出来）；
 * 2. **不播错**：三条件（歌名完全相等 + 歌手有交集 + 时长差 ≤15s）不许被"顺手优化"放宽；
 * 3. **不加钱**：同平台同 id 直接复用，**不许**触发一次搜索（那是纯粹的浪费）；
 * 4. **不雪崩**：搜索抛错 / 平台没搜索能力 → 返回空候选 + 一条告警，**不冒泡成播放失败**。
 *
 * ## 怎么"mock getAdapter"
 * 不去 mock 模块（`node:test` 的模块 mock 与 CJS/tsx 交互不稳），
 * 而是用**生产代码本来就有的扩展点** `registerAdapter()`：注册表里
 * `EXTRA_ADAPTERS` 优先于内置适配器，所以注册一个同平台假适配器等于把
 * `getAdapter("wy")` 换成测试替身 —— 走的是真实代码路径，没有额外的测试开关。
 * 每个用例前重新注册，避免互相污染；整个文件结束时 `resetExtraAdapters()` 清干净。
 */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
    registerAdapter,
    resetExtraAdapters,
    type IParseSheetResult,
    type IPlatformAdapter,
    type IPlatformSearchResult,
    type IRemoteSheet,
    type SheetPlatform,
} from "@shared/platform-adapter/main";
import {
    clearCrossMatchCache,
    WJ_ERROR_NO_CROSS_MATCH,
    type ICrossMatchResult,
} from "@shared/lx-runtime/main/cross-match";
import {
    resolveMusicUrl,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
} from "@shared/lx-runtime/main/resolve-orchestrator";
import { ResolveCache } from "@shared/lx-runtime/main/resolve-cache";
import { SourceBreaker } from "@shared/lx-runtime/main/source-breaker";
import { toMusicInfo } from "@shared/lx-runtime/main/music-info";
import { getPlatformPriority } from "@shared/lx-runtime/main/platform-priority";

import { createCrossMatchProvider, type CrossMatchProvider } from "../cross-match-provider";

/** 搜索桩统计 */
interface ISearchSpy {
    /** 收到的 `platform` 参数序列 */
    platforms: string[];
    /** 收到的 `keyword` 参数序列 */
    keywords: string[];
    /** 收到的 `limit` 参数序列 */
    limits: number[];
}

/**
 * 造一个只实现 `search` 的假适配器（其余方法一律抛错，**用到就说明测错了方向**）。
 *
 * @param platform 平台 key
 * @param search 搜索实现
 * @returns 假适配器
 */
function makeFakeAdapter(
    platform: SheetPlatform,
    search: (keyword: string, page?: number) => Promise<IPlatformSearchResult | null>,
): IPlatformAdapter {
    const notImplemented = (name: string) => async (): Promise<never> => {
        throw new Error(`测试替身不支持 ${platform}.${name}`);
    };
    return {
        platform,
        displayName: `假${platform}`,
        tier: 1,
        verified: true,
        parseSheet: notImplemented("parseSheet") as unknown as () => Promise<IParseSheetResult>,
        search,
        parseSongId: () => null,
        getSheetDetail: notImplemented("getSheetDetail") as unknown as () => Promise<IRemoteSheet>,
    };
}

/**
 * 造一个返回固定候选、并记录每次调用的搜索函数。
 *
 * @param candidates 候选（直接作为 `songs` 返回）
 * @param spy 统计对象
 * @returns 搜索函数
 */
function makeSearchFn(
    candidates: Array<{ id: string; title: string; artist: string; duration: number }>,
    spy: ISearchSpy,
): (keyword: string, page?: number) => Promise<IPlatformSearchResult | null> {
    return async (keyword: string, page = 1) => {
        spy.keywords.push(keyword);
        spy.platforms.push(String(page));
        return {
            platform: "wy",
            keyword,
            page,
            pageSize: candidates.length,
            total: candidates.length,
            isEnd: true,
            songs: candidates.map((item) => ({ ...item, platform: "wy" })),
        };
    };
}

/** 造统计对象 */
function makeSpy(): ISearchSpy {
    return { platforms: [], keywords: [], limits: [] };
}

/**
 * 包一层，统计 `search(platform, keyword, limit)` 的入参
 * （`search` 是 provider 内部构造的，测试只能从"适配器被怎么调"间接观测）。
 *
 * @param provider 原始 provider
 * @param spy 统计对象
 * @returns 带计数的 provider 与其调用次数
 */
function wrapWithSpy(provider: CrossMatchProvider): {
    provider: CrossMatchProvider;
    calls: { count: number; results: ICrossMatchResult[] };
} {
    const calls: { count: number; results: ICrossMatchResult[] } = { count: 0, results: [] };
    return {
        provider: async (item, target) => {
            calls.count += 1;
            const result = (await provider(item, target)) as ICrossMatchResult;
            calls.results.push(result);
            return result;
        },
        calls,
    };
}

after(() => {
    // 别把测试替身留给同进程的其它用例
    resetExtraAdapters();
});

beforeEach(() => {
    clearCrossMatchCache();
    resetExtraAdapters();
});

// ---------------------------------------------------------------------------
// 1. 汽水歌 → wy 命中（离线复现"汽水歌单可播"的关键一跳）
// ---------------------------------------------------------------------------

test("[接线] 汽水歌 → wy：搜歌名+歌手，命中同歌手候选，返回 wy 的 id", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter(
            "wy",
            makeSearchFn(
                [
                    // 同名但**别的歌手** —— 必须被 ② 歌手条件挡掉
                    { id: "wrong-artist", title: "晴天", artist: "隔壁老王", duration: 269 },
                    { id: "wy-186016", title: "晴天", artist: "周杰伦", duration: 269 },
                ],
                spy,
            ),
        ),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "qishui", id: "7412web", title: "晴天", artist: "周杰伦", duration: 269 },
        "wy",
    )) as ICrossMatchResult;

    assert.deepEqual(result.matched, { platform: "wy", id: "wy-186016" });
    assert.equal(result.fromCache, false);
    assert.equal(result.candidateCount, 2);
    // 搜索词 = 歌名 + 歌手，且只搜第 1 页
    assert.deepEqual(spy.keywords, ["晴天 周杰伦"]);
    assert.deepEqual(spy.platforms, ["1"]);
});

test("[接线] 汽水歌 → tx：目标平台是 tx 时走 tx 适配器", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter(
            "tx",
            makeSearchFn([{ id: "tx-mid-1", title: "晴天", artist: "周杰伦", duration: 270 }], spy),
        ),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "qishui", id: "7412web", title: "晴天", artist: "周杰伦", duration: 269 },
        "tx",
    )) as ICrossMatchResult;

    assert.deepEqual(result.matched, { platform: "tx", id: "tx-mid-1" });
    assert.deepEqual(spy.keywords, ["晴天 周杰伦"]);
});

// ---------------------------------------------------------------------------
// 2. 同平台：零搜索（"网易云/QQ 行为不变"）
// ---------------------------------------------------------------------------

test("[不加钱] 同平台 wy：直接复用原 id，一次搜索都不发", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "should-not-be-used", title: "晴天", artist: "周杰伦", duration: 269 }], spy)),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "wy", id: "186016", title: "晴天", artist: "周杰伦", duration: 269 },
        "wy",
    )) as ICrossMatchResult;

    assert.deepEqual(result.matched, { platform: "wy", id: "186016" });
    assert.equal(result.fromCache, false);
    assert.equal(result.candidateCount, 0);
    // ★ 核心断言：同平台不搜索
    assert.deepEqual(spy.keywords, []);
});

test("[不加钱] 完整取址链路：wy 歌走 wy 源，跨平台匹配 0 次调用", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "should-not-be-used", title: "晴天", artist: "周杰伦", duration: 269 }], spy)),
    );
    const { provider, calls } = wrapWithSpy(createCrossMatchProvider());

    const result = await resolveMusicUrl(
        {
            item: { platform: "wy", id: "186016", title: "晴天", artist: "周杰伦", duration: 269 },
            quality: "standard",
            crossPlatformResolve: true,
        },
        makeOrchestratorDeps(provider, [makeSource("wy")]),
    );

    assert.equal(result.ok, true);
    assert.equal(result.ok && result.actualPlatform, "wy");
    assert.equal(calls.count, 0, "同平台居然调了跨平台匹配");
    assert.deepEqual(spy.keywords, []);
});

test("[不加钱] 精确档位（crossPlatformResolve: false）：平台优先级只留自身平台，不跨过去", () => {
    // 用户在 UI 手点「母带/精确档位」时走这条，注入 matchMusicItem **不能**改变它
    assert.deepEqual(getPlatformPriority({ platform: "wy" }, { crossPlatformResolve: false }), ["wy"]);
    assert.deepEqual(getPlatformPriority({ platform: "tx" }, { crossPlatformResolve: false }), ["tx"]);
    // 汽水歌手动精确档位时也只试 qishui（该平台无取址源 → 明确失败，而不是偷偷换成别人的版本）
    assert.deepEqual(getPlatformPriority({ platform: "qishui" }, { crossPlatformResolve: false }), ["qishui"]);
});

// ---------------------------------------------------------------------------
// 3. 匹配不到：宁可少播，不许乱播
// ---------------------------------------------------------------------------

test("[不播错] 候选都不满足强/弱条件 → matched: null + WJ-1011，绝不挑一条凑数", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter(
            "wy",
            makeSearchFn(
                [
                    { id: "c1", title: "不是这首歌", artist: "周杰伦", duration: 269 },
                    // 同名但时长差 9s（>3s 弱匹配阈值），且歌手不同 → 强/弱都不成立
                    { id: "c2", title: "晴天", artist: "隔壁老王", duration: 260 },
                    { id: "c3", title: "晴天", artist: "周杰伦", duration: 300 },
                ],
                spy,
            ),
        ),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "qishui", id: "x", title: "晴天", artist: "周杰伦", duration: 269 },
        "wy",
    )) as ICrossMatchResult;

    assert.equal(result.matched, null);
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.equal(result.candidateCount, 3, "候选读了但一个都不许命中");
    // 多组合回退：①（歌名+歌手）与 ④（歌名单独）各搜一次
    assert.equal(spy.keywords.length, 2);
});

test("[不播错] 原曲只有占位歌手「群星」→ 直接判不匹配（即使候选同名同群星）", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "c1", title: "群星合唱", artist: "群星", duration: 200 }], spy)),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "qishui", id: "x", title: "群星合唱", artist: "群星", duration: 200 },
        "wy",
    )) as ICrossMatchResult;

    assert.equal(result.matched, null);
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.match(result.message, /占位歌手/);
});

test("[不播错] 完整取址链路：匹配失败 → 该平台记 noCrossMatch 后跳过，整体失败而非放错歌", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "c1", title: "另一个版本", artist: "周杰伦", duration: 269 }], spy)),
    );
    // tx 也必须替换成替身：编排层会**先匹配再找源**，不挡住就会打到真实 QQ 音乐接口
    registerAdapter(makeFakeAdapter("tx", async () => null));
    const attempts: string[] = [];
    const result = await resolveMusicUrl(
        {
            item: { platform: "qishui", id: "q1", title: "晴天", artist: "周杰伦", duration: 269 },
            quality: "standard",
            crossPlatformResolve: true,
        },
        makeOrchestratorDeps(createCrossMatchProvider(), [makeSource("wy"), makeSource("tx")], {
            onAttempt: (attempt) => attempts.push(`${attempt.platform}:${attempt.verdict}:${attempt.code ?? ""}`),
        }),
    );

    assert.equal(result.ok, false);
    // qishui 没有源 → noSource；wy/tx 匹配不到 → noCrossMatch
    assert.ok(
        attempts.some((item) => item.includes("noCrossMatch")),
        `应记录 noCrossMatch，实际：${attempts.join(" | ")}`,
    );
});

// ---------------------------------------------------------------------------
// 4. 缓存：命中只搜一次
// ---------------------------------------------------------------------------

test("[缓存] 同一首歌连续解析两次：第二次 fromCache，搜索只发生 1 次", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "wy-186016", title: "晴天", artist: "周杰伦", duration: 269 }], spy)),
    );
    const provider = createCrossMatchProvider();
    const item = { platform: "qishui", id: "q1", title: "晴天", artist: "周杰伦", duration: 269 };

    const first = (await provider(item, "wy")) as ICrossMatchResult;
    const second = (await provider(item, "wy")) as ICrossMatchResult;

    assert.equal(first.fromCache, false);
    assert.equal(second.fromCache, true);
    assert.deepEqual(second.matched, first.matched);
    assert.equal(spy.keywords.length, 1, "缓存没生效，搜了两次");
});

test("[缓存] 未命中**不进**缓存：两次都重新搜（一次抖动不该把歌永久判死）", async () => {
    const spy = makeSpy();
    registerAdapter(makeFakeAdapter("wy", makeSearchFn([{ id: "c1", title: "别的歌", artist: "周杰伦", duration: 269 }], spy)));
    const provider = createCrossMatchProvider();
    const item = { platform: "qishui", id: "q2", title: "晴天", artist: "周杰伦", duration: 269 };

    await provider(item, "wy");
    await provider(item, "wy");

    // 每次调用会试 ① 与 ④ 两个组合 → 2 次调用共 4 次搜索
    assert.equal(spy.keywords.length, 4);
});

// ---------------------------------------------------------------------------
// 5. 时长容差边界
// ---------------------------------------------------------------------------

test("[容差] 时长差 16s > 15s → 不匹配", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "c1", title: "边界歌", artist: "边界歌手", duration: 216 }], spy)),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "qishui", id: "b1", title: "边界歌", artist: "边界歌手", duration: 200 },
        "wy",
    )) as ICrossMatchResult;

    assert.equal(result.matched, null);
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.match(result.message, /时长差 16s/);
});

test("[容差] 时长差 4s ≤ 5s 强匹配容差 → 匹配", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "c1", title: "边界歌2", artist: "边界歌手", duration: 204 }], spy)),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "qishui", id: "b2", title: "边界歌2", artist: "边界歌手", duration: 200 },
        "wy",
    )) as ICrossMatchResult;

    assert.deepEqual(result.matched, { platform: "wy", id: "c1" });
    assert.equal(result.matchLevel, "strong");
});

// ---------------------------------------------------------------------------
// 6. 异常兜底：搜索挂了 ≠ 播放挂了
// ---------------------------------------------------------------------------

test("[兜底] 平台返回 null（无搜索能力）→ 空候选 + 告警，不抛错", async () => {
    const warnings: string[] = [];
    registerAdapter(makeFakeAdapter("wy", async () => null));
    const provider = createCrossMatchProvider({ onWarn: (message) => warnings.push(message) });
    const result = (await provider(
        { platform: "kg", id: "hash1", title: "晴天", artist: "周杰伦", duration: 269 },
        "wy",
    )) as ICrossMatchResult;

    assert.equal(result.matched, null);
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    // 多组合回退下可能多次告警，但至少有一条「没有搜索能力」
    assert.ok(warnings.length >= 1);
    assert.ok(warnings.some((line) => /没有搜索能力/.test(line)), warnings.join(" | "));
});

test("[兜底] 适配器抛错 → 空候选 + 告警，不抛错", async () => {
    const warnings: string[] = [];
    registerAdapter(
        makeFakeAdapter("wy", async () => {
            throw new Error("接口 500");
        }),
    );
    const provider = createCrossMatchProvider({ onWarn: (message) => warnings.push(message) });
    const result = (await provider(
        { platform: "qishui", id: "q3", title: "晴天", artist: "周杰伦", duration: 269 },
        "wy",
    )) as ICrossMatchResult;

    assert.equal(result.matched, null);
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.match(warnings[0], /搜索失败/);
});

test("[兜底] 目标平台没有适配器 → 空候选 + 告警，不抛错", async () => {
    const warnings: string[] = [];
    // 不注册任何替身，且 tx 的内置适配器被 resetExtraAdapters 后仍在 —— 这里用一个不存在的平台验证防御分支
    const provider = createCrossMatchProvider({ onWarn: (message) => warnings.push(message) });
    const result = (await provider(
        { platform: "qishui", id: "q4", title: "晴天", artist: "周杰伦", duration: 269 },
        "not-a-platform",
    )) as ICrossMatchResult;

    // 非 wy/tx 目标在 cross-match 里就被拦掉（先于 search），仍然必须是不匹配而不是抛错
    assert.equal(result.matched, null);
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.match(result.message, /不支持跨平台匹配/);
});

test("[兜底] 候选缺 id / 缺字段不会导致匹配崩掉", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", async (keyword: string, page = 1) => {
            spy.keywords.push(keyword);
            return {
                platform: "wy",
                keyword,
                page,
                pageSize: 2,
                total: 2,
                isEnd: true,
                // 故意造脏数据：一条没 id，一条正常
                songs: [
                    { platform: "wy", id: "", title: "晴天", artist: "周杰伦", duration: 269 },
                    { platform: "wy", id: "ok-1", title: "晴天", artist: "周杰伦", duration: 269 },
                ],
            } as IPlatformSearchResult;
        }),
    );
    const provider = createCrossMatchProvider();
    const result = (await provider(
        { platform: "qishui", id: "q5", title: "晴天", artist: "周杰伦", duration: 269 },
        "wy",
    )) as ICrossMatchResult;

    assert.deepEqual(result.matched, { platform: "wy", id: "ok-1" });
});

// ---------------------------------------------------------------------------
// 7. 端到端（离线）：汽水歌单第一首 → wy 源出地址，actualPlatform 不是 qishui
// ---------------------------------------------------------------------------

test("[端到端] 汽水歌 → 跨平台匹配 → wy 源出地址：actualPlatform === 'wy'", async () => {
    const spy = makeSpy();
    registerAdapter(
        makeFakeAdapter("wy", makeSearchFn([{ id: "wy-186016", title: "晴天", artist: "周杰伦", duration: 269 }], spy)),
    );
    const result = await resolveMusicUrl(
        {
            item: { platform: "qishui", id: "7412web", title: "晴天", artist: "周杰伦", duration: 269 },
            quality: "standard",
            crossPlatformResolve: true,
        },
        makeOrchestratorDeps(createCrossMatchProvider(), [makeSource("wy")]),
    );

    assert.equal(result.ok, true);
    if (!result.ok) {
        return;
    }
    assert.equal(result.actualPlatform, "wy");
    assert.equal(result.sourceId, "s1::wy");
    assert.equal(spy.keywords.length, 1);
});

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------

/**
 * 造一个源。
 *
 * @param sourceKey 平台 key
 * @returns 源
 */
function makeSource(sourceKey: string): IOrchestratorSource {
    return {
        sourceId: `s1::${sourceKey}`,
        sourceKey,
        scriptId: "s1",
        scriptName: `脚本-${sourceKey}`,
        enabled: true,
        order: 0,
        qualities: ["standard", "high", "lossless"],
        supportsMusicUrl: true,
    };
}

/**
 * 造编排依赖（探测 / 脚本调用全部 mock，只留真实的平台循环与匹配接线）。
 *
 * @param matchMusicItem 跨平台匹配实现（被测对象）
 * @param sources 可用源
 * @param overrides 覆盖项（`onAttempt` 等）
 * @returns 编排依赖
 */
function makeOrchestratorDeps(
    matchMusicItem: CrossMatchProvider,
    sources: IOrchestratorSource[],
    overrides: Partial<IResolveOrchestratorDeps> = {},
): IResolveOrchestratorDeps {
    return {
        getSources: (platform) => sources.filter((source) => source.sourceKey === platform),
        callMusicUrl: async (source, params) => `https://cdn.example.com/${source.sourceKey}/${params.quality}.mp3`,
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        matchMusicItem,
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false, verifiedAt: Date.now() }),
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
        ...overrides,
    };
}

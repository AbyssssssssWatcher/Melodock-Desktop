/**
 * @file lx-runtime/main/__tests__/probe-injection.test.ts
 * @description
 * T4 探测注入单测（计划 §3.4-F / §6.4）：
 * - 探测平台在候选里 → 移到首位，探测源第一个被 `callMusicUrl` 调用；
 * - 探测失败**不吞后续平台**（正常顺序继续）；
 * - 探测平台被路由关闭（不在 `platforms`）→ 不注入、零请求；
 * - `preferredSourceId` / `exactNative` / `probeMode` / 关闭跨平台时不注入。
 *
 * 全部离线：脚本调用 / 跨平台匹配 / 流探测都注入 mock。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/probe-injection.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    resolveMusicUrl,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
    type IResolveRequest,
} from "../resolve-orchestrator";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { toMusicInfo } from "../music-info";

/** 造一个假源 */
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

/** 造依赖 + 调用序列记录 */
function makeDeps(overrides: Partial<IResolveOrchestratorDeps> & { sources: IOrchestratorSource[] }): {
    deps: IResolveOrchestratorDeps;
    sequence: string[];
} {
    const sequence: string[] = [];
    const deps: IResolveOrchestratorDeps = {
        getSources: (platform) => overrides.sources.filter((source) => source.sourceKey === platform),
        callMusicUrl: async (source, params) => {
            sequence.push(`${params.platform}/${source.sourceId}`);
            throw new Error("mock: 一律失败");
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        matchMusicItem: async (_item, target) => ({
            matched: { platform: target, id: `cross-${target}` },
            message: "mock 命中",
        }),
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
        ...overrides,
    };
    return { deps, sequence };
}

/** wy 歌请求（可带探测字段） */
function wyRequest(extra: Partial<IResolveRequest> = {}): IResolveRequest {
    return {
        item: { platform: "wy", id: "100", title: "t", artist: "a", duration: 200 },
        quality: "standard",
        crossPlatformResolve: true,
        // 压低预算，避免边界用例真的等待
        budgetMs: 8_000,
        samePlatformBudgetMs: 2_000,
        ...extra,
    };
}

test("[T4] 探测平台/源被提升为首个尝试，且真的被 callMusicUrl 调用", async () => {
    const wySource = makeSource("wy", ["320k", "128k"]);
    const txSource = makeSource("tx", ["320k", "128k"]);
    const { deps, sequence } = makeDeps({ sources: [wySource, txSource] });

    const result = await resolveMusicUrl(
        wyRequest({
            probeSourcePlatform: "tx",
            probeSourceId: txSource.sourceId,
            probeAttemptBudgetMs: 1_000,
        }),
        deps,
    );

    assert.equal(result.ok, false);
    assert.equal(sequence[0], `tx/${txSource.sourceId}`, "探测源必须是第一个被调用的 (平台, 源)");
    assert.ok(
        sequence.filter((item) => item === `tx/${txSource.sourceId}`).length >= 1,
        "探测源必须真的被 callMusicUrl 调用",
    );
    // 探测失败不吞后续平台：wy（歌曲自身平台）仍然被尝试
    assert.ok(
        sequence.some((item) => item.startsWith("wy/")),
        "探测失败后必须继续尝试后续平台",
    );
});

test("[T4] 探测平台被路由关闭（不在 platforms）→ 不注入、零请求", async () => {
    const wySource = makeSource("wy", ["320k"]);
    const txSource = makeSource("tx", ["320k"]);
    const { deps, sequence } = makeDeps({
        sources: [wySource, txSource],
        // 平台启用白名单只有 wy：tx 被关闭后不应出现在 platforms
        getPlatformRoute: () => ({
            order: ["wy", "tx", "kg"],
            enabled: ["wy"],
        }),
    });

    const result = await resolveMusicUrl(
        wyRequest({
            probeSourcePlatform: "tx",
            probeSourceId: txSource.sourceId,
        }),
        deps,
    );

    assert.equal(result.ok, false);
    assert.equal(
        sequence.some((item) => item.startsWith("tx/")),
        false,
        "被关闭的平台必须零请求（探测也不得注入）",
    );
    assert.ok(
        result.ok === false && result.attempts.every((attempt) => attempt.platform !== "tx"),
        "被关闭的平台不应产生任何 attempt",
    );
});

test("[T4] 指定源（preferredSourceId）时不注入探测", async () => {
    const wySource = makeSource("wy", ["320k", "128k"]);
    const txSource = makeSource("tx", ["320k"]);
    const { deps, sequence } = makeDeps({ sources: [wySource, txSource] });

    await resolveMusicUrl(
        wyRequest({
            preferredSourceId: wySource.sourceId,
            probeSourcePlatform: "tx",
            probeSourceId: txSource.sourceId,
        }),
        deps,
    );

    assert.equal(sequence[0], `wy/${wySource.sourceId}`, "指定源时不应把探测源提到首位");
});

test("[T4] probeMode / exactNative 时不注入探测", async () => {
    const wySource = makeSource("wy", ["320k", "128k"]);
    const txSource = makeSource("tx", ["320k"]);

    // probeMode：不注入探测 → 首个调用仍是歌曲自身平台（而不是探测平台 tx）
    {
        const { deps, sequence } = makeDeps({ sources: [wySource, txSource] });
        await resolveMusicUrl(
            wyRequest({
                probeMode: true,
                probeSourcePlatform: "tx",
                probeSourceId: txSource.sourceId,
            }),
            deps,
        );
        assert.equal(sequence[0], `wy/${wySource.sourceId}`, "probeMode 时不应注入探测");
    }

    // exactNative：只问第一个可用源，探测平台不得被提前
    {
        const { deps, sequence } = makeDeps({ sources: [wySource, txSource] });
        await resolveMusicUrl(
            wyRequest({
                exactNative: "320k",
                probeSourcePlatform: "tx",
                probeSourceId: txSource.sourceId,
            }),
            deps,
        );
        assert.equal(sequence[0], `wy/${wySource.sourceId}`, "exactNative 时不应注入探测");
    }
});

test("[T4] crossPlatformResolve=false 时不注入探测器跨平台探测", async () => {
    const wySource = makeSource("wy", ["320k"]);
    const txSource = makeSource("tx", ["320k"]);
    const { deps, sequence } = makeDeps({ sources: [wySource, txSource] });

    await resolveMusicUrl(
        wyRequest({
            crossPlatformResolve: false,
            probeSourcePlatform: "tx",
            probeSourceId: txSource.sourceId,
        }),
        deps,
    );

    assert.equal(
        sequence.some((item) => item.startsWith("tx/")),
        false,
        "关闭跨平台后探测不得跨平台",
    );
});

test("[T4-fix] 同平台多源：探测源被提到该平台首位，其余源相对顺序不变", async () => {
    // 同平台两个源（getSources 默认返回 [first, second]）
    const first = makeSource("wy", ["320k"], "sA");
    const second = makeSource("wy", ["320k"], "sB");
    const { deps, sequence } = makeDeps({ sources: [first, second] });

    await resolveMusicUrl(
        wyRequest({ probeSourcePlatform: "wy", probeSourceId: second.sourceId }),
        deps,
    );

    assert.equal(sequence[0], `wy/${second.sourceId}`, "探测源必须是本平台第一个被调用的源");
    assert.equal(sequence[1], `wy/${first.sourceId}`, "其余源保持相对顺序，探测失败后继续");
});

test("[T4-fix] 探测平台 match 预算被 probeAttemptBudgetMs 封顶；非探测平台不变", async () => {
    const txSource = makeSource("tx", ["320k"]);
    /** 永不返回的匹配：交给 withMatchTimeout 按预算收口 */
    const neverMatch = (): Promise<{ matched: null; message: string }> => new Promise(() => undefined);

    // ① 探测平台（tx）：matchTimeoutMs 6s，但探测预算 50ms → 必须 ~50ms 收口
    {
        const messages: string[] = [];
        const { deps } = makeDeps({
            sources: [txSource],
            matchMusicItem: neverMatch,
            onProgress: (event) => {
                if (event.phase === "fail" && event.message) {
                    messages.push(event.message);
                }
            },
        });
        await resolveMusicUrl(
            wyRequest({
                probeSourcePlatform: "tx",
                probeSourceId: txSource.sourceId,
                probeAttemptBudgetMs: 50,
                matchTimeoutMs: 6_000,
            }),
            deps,
        );
        const matchMessage = messages.find((message) => message.includes("跨平台匹配超过"));
        assert.ok(matchMessage, "探测平台必须因匹配超时留下 noCrossMatch 记录");
        const budgetMs = Number(/超过\s+(\d+)ms/.exec(matchMessage as string)?.[1]);
        assert.ok(
            budgetMs > 0 && budgetMs <= 100,
            `探测平台的 match 预算必须被 50ms 封顶（实际 ${budgetMs}ms）`,
        );
    }

    // ② 非探测平台（同一 tx，未注入 probe）：仍按 matchTimeoutMs（200ms），不被探测预算误伤
    {
        const messages: string[] = [];
        const { deps } = makeDeps({
            sources: [txSource],
            matchMusicItem: neverMatch,
            onProgress: (event) => {
                if (event.phase === "fail" && event.message) {
                    messages.push(event.message);
                }
            },
        });
        await resolveMusicUrl(
            wyRequest({
                probeAttemptBudgetMs: 50,
                matchTimeoutMs: 200,
            }),
            deps,
        );
        const matchMessage = messages.find((message) => message.includes("跨平台匹配超过"));
        assert.ok(matchMessage, "非探测平台同样要有匹配超时记录");
        const budgetMs = Number(/超过\s+(\d+)ms/.exec(matchMessage as string)?.[1]);
        assert.ok(
            budgetMs >= 150 && budgetMs <= 400,
            `非探测平台的 match 预算必须保持 matchTimeoutMs（实际 ${budgetMs}ms）`,
        );
    }
});
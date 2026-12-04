/**
 * @file main/playback-diag/__tests__/resolve-events.test.ts
 * @description
 * 取址进度 → 诊断事件映射单测：
 * - 正常：resolve_start → resolve_attempt → resolve_ok（不产生 resolve_fail）；
 * - 全失败：resolve_fail 带「尝试过的平台 / 源 / 档位序列」；
 * - 预加载：只产生 preload_result，不产生 resolve_*；
 * - 探测：完全丢弃。
 *
 * 运行：`npx tsx --test src/main/playback-diag/__tests__/resolve-events.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createResolveDiagEmitter } from "../resolve-events";
import type { IPlaybackDiagInput } from "@shared/playback-diag/channels";
import type { IResolveProgressEvent } from "@shared/lx-runtime/main/resolve-orchestrator";

/** 构造一个收集事件的 sink + 可控时钟 */
function makeHarness() {
    const events: IPlaybackDiagInput[] = [];
    let clock = 1000;
    const emit = createResolveDiagEmitter(
        { record: (input) => events.push(input) },
        () => clock,
    );
    return {
        events,
        emit,
        advance: (ms: number) => {
            clock += ms;
        },
        eventNames: () => events.map((item) => item.event),
    };
}

const base = { songKey: "wy:100", title: "晴天", artist: "周杰伦" };

test("成功：start → attempt(ok) → ok，无 fail", () => {
    const harness = makeHarness();
    harness.emit({ ...base, phase: "start", sourceId: "s1", platform: "wy", quality: "super", budgetMs: 12000, purpose: "play" } as IResolveProgressEvent);
    harness.advance(120);
    harness.emit({ ...base, phase: "ok", sourceId: "s1", platform: "wy", quality: "super", budgetMs: 12000, purpose: "play" } as IResolveProgressEvent);
    harness.emit({ ...base, phase: "finish", ok: true, attemptCount: 1, budgetMs: 12000, purpose: "play" } as IResolveProgressEvent);

    assert.deepEqual(harness.eventNames(), ["resolve_start", "resolve_attempt", "resolve_ok"]);
    const attempt = harness.events[1];
    assert.equal(attempt.data.verdict, "ok");
    assert.equal(attempt.data.elapsedMs, 120);
    assert.equal(attempt.data.budgetMs, 12000);
    // resolve_start 只发一次
    assert.equal(harness.eventNames().filter((name) => name === "resolve_start").length, 1);
});

test("失败：resolve_fail 携带尝试序列（平台 / 源 / 档位 / verdict）", () => {
    const harness = makeHarness();
    harness.emit({ ...base, phase: "start", sourceId: "s1", platform: "wy", quality: "super", budgetMs: 12000 } as IResolveProgressEvent);
    harness.advance(50);
    harness.emit({ ...base, phase: "fail", sourceId: "s1", platform: "wy", quality: "super", message: "no url", budgetMs: 12000 } as IResolveProgressEvent);
    harness.emit({ ...base, phase: "start", sourceId: "s2", platform: "wy", quality: "high", budgetMs: 12000 } as IResolveProgressEvent);
    harness.advance(30);
    harness.emit({ ...base, phase: "fail", sourceId: "s2", platform: "wy", quality: "high", message: "timeout", budgetMs: 12000 } as IResolveProgressEvent);
    harness.emit({ ...base, phase: "finish", ok: false, attemptCount: 2, message: "全失败", budgetMs: 12000 } as IResolveProgressEvent);

    const names = harness.eventNames();
    assert.equal(names.filter((name) => name === "resolve_attempt").length, 2);
    assert.equal(names.filter((name) => name === "resolve_fail").length, 1);
    const fail = harness.events.find((item) => item.event === "resolve_fail");
    assert.ok(fail);
    const tried = fail!.data.tried as Array<Record<string, unknown>>;
    assert.equal(tried.length, 2);
    assert.deepEqual(tried.map((item) => item.quality), ["super", "high"]);
    assert.deepEqual(tried.map((item) => item.verdict), ["fail", "fail"]);
});

test("预加载：只产 preload_result，不产 resolve_* 噪音", () => {
    const harness = makeHarness();
    harness.emit({ ...base, phase: "start", sourceId: "s1", platform: "wy", quality: "high", purpose: "preload" } as IResolveProgressEvent);
    harness.emit({ ...base, phase: "fail", sourceId: "s1", platform: "wy", quality: "high", message: "x", purpose: "preload" } as IResolveProgressEvent);
    harness.emit({ ...base, phase: "finish", ok: false, attemptCount: 1, purpose: "preload" } as IResolveProgressEvent);

    assert.deepEqual(harness.eventNames(), ["preload_result"]);
    const result = harness.events[0];
    assert.equal(result.data.ok, false);
});

test("探测事件完全丢弃", () => {
    const harness = makeHarness();
    harness.emit({ ...base, phase: "start", sourceId: "s1", platform: "wy", quality: "super", probe: true } as IResolveProgressEvent);
    harness.emit({ ...base, phase: "fail", sourceId: "s1", platform: "wy", quality: "super", probe: true } as IResolveProgressEvent);
    assert.equal(harness.events.length, 0);
});

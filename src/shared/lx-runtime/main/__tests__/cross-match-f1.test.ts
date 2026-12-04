/**
 * @file __tests__/cross-match-f1.test.ts
 * @description
 * F1 播放修复的匹配侧回归：
 * 1. 时长阈值分档（wy/tx 5s/3s；kg/qishui/bodian 10s/8s）；
 * 2. album 档**不要求时长**（14s 差仍可命中；双方缺时长也不拦）；
 * 3. Live/伴奏 仍硬拒；
 * 4. wy 搜索限流 → 专用错误码、不写匹配缓存。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/cross-match-f1.test.ts`
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
    clearCrossMatchCache,
    classifyMatch,
    matchMusicItem,
    getDurationTolerances,
    WJ_ERROR_SEARCH_RATE_LIMITED,
    type ICrossMatchDeps,
} from "../cross-match";
import { RateLimitError, TokenBucket, resetRateLimiters } from "../../../platform-http/main/rate-limit";

beforeEach(() => {
    clearCrossMatchCache();
    resetRateLimiters();
});

// ---------------------------------------------------------------------------
// 1. 时长阈值分档
// ---------------------------------------------------------------------------

test("[F1] 时长阈值表：wy/tx 5/3；kg/qishui/bodian/未知 10/8", () => {
    assert.deepEqual(getDurationTolerances("wy"), { strong: 5, weak: 3 });
    assert.deepEqual(getDurationTolerances("tx"), { strong: 5, weak: 3 });
    assert.deepEqual(getDurationTolerances("kg"), { strong: 10, weak: 8 });
    assert.deepEqual(getDurationTolerances("qishui"), { strong: 10, weak: 8 });
    assert.deepEqual(getDurationTolerances("bodian"), { strong: 10, weak: 8 });
    assert.deepEqual(getDurationTolerances(undefined), { strong: 10, weak: 8 });
    assert.deepEqual(getDurationTolerances("unknown-platform"), { strong: 10, weak: 8 });
});

test("[F1] kg 强匹配放宽到 10s（9s 命中；14s 仍拒绝）", async () => {
    const stub = (duration: number): NonNullable<ICrossMatchDeps["search"]> => async () => [
        { id: "kg-1", title: "托斯卡纳的晚风", artist: "歌手A", duration },
    ];
    const base = { platform: "wy", id: "1", title: "托斯卡纳的晚风", artist: "歌手A", duration: 200 };

    const near = await matchMusicItem(base, "kg", { search: stub(209) });
    assert.deepEqual(near.matched, { platform: "kg", id: "kg-1" });
    assert.equal(near.matchLevel, "strong");

    // 清缓存：命中缓存会复用第一次的目标 id（缓存只记源时长），这里要重新判定候选时长
    clearCrossMatchCache();
    const far = await matchMusicItem(base, "kg", { search: stub(214) });
    assert.equal(far.matched, null, "14s > 10s 仍应拒绝");
});

test("[F1] wy 保持 5s：14s 且无专辑 → 拒绝", () => {
    const verdict = classifyMatch(
        { title: "托斯卡纳的晚风", artist: "歌手A", duration: 200 },
        { title: "托斯卡纳的晚风", artist: "歌手A", duration: 214 },
        { targetPlatform: "wy" },
    );
    assert.equal(verdict.level, null);
});

// ---------------------------------------------------------------------------
// 2. album 档不要求时长
// ---------------------------------------------------------------------------

test("[F1] album 档：14s 差 + 同专辑 + 歌手不同 → album（替代版本）", async () => {
    const result = await matchMusicItem(
        {
            platform: "qishui",
            id: "q-1",
            title: "托斯卡纳的晚风",
            artist: "临水清",
            duration: 200,
            album: "托斯卡纳的晚风",
        },
        "wy",
        {
            search: async () => [
                { id: "wy-1", title: "托斯卡纳的晚风", artist: "宋巨东", duration: 214, album: "托斯卡纳的晚风" },
            ],
        },
    );
    assert.deepEqual(result.matched, { platform: "wy", id: "wy-1" });
    assert.equal(result.matchLevel, "album");
});

test("[F1] 双方缺时长也不拦 album（严格目标同样）", () => {
    const verdict = classifyMatch(
        { title: "我要（吉他弹唱祝福版）", artist: "临水清", album: "我要" },
        { title: "我要", artist: "宋巨东", album: "我要" },
        { requiresKnownDuration: true, targetPlatform: "kg" },
    );
    assert.equal(verdict.level, "album", "缺时长只该拦强/弱，不该拦 album");
});

test("[F1] Live / 伴奏 即使同专辑仍硬拒", () => {
    for (const title of ["我要 (Live)", "我要【伴奏】", "我要 (Remix)"]) {
        const verdict = classifyMatch(
            { title: "我要（吉他弹唱祝福版）", artist: "临水清", duration: 200, album: "我要" },
            { title, artist: "临水清", duration: 200, album: "我要" },
            { targetPlatform: "kg" },
        );
        assert.equal(verdict.level, null, `${title} 不应命中`);
        assert.match(String(verdict.reason), /版本词/);
    }
});

// ---------------------------------------------------------------------------
// 3. wy 限流 → 专用错误码，不缓存
// ---------------------------------------------------------------------------

test("[F1] 搜索限流 → WJ-1018（不是「没找到」），不写命中缓存且下次重搜", async () => {
    let calls = 0;
    const search: NonNullable<ICrossMatchDeps["search"]> = async () => {
        calls += 1;
        throw new RateLimitError("wy:search", 30_000);
    };
    const item = { platform: "qishui", id: "q", title: "托斯卡纳的晚风", artist: "临水清", duration: 200 };

    const first = await matchMusicItem(item, "wy", { search });
    assert.equal(first.matched, null);
    assert.equal(first.code, WJ_ERROR_SEARCH_RATE_LIMITED);

    const second = await matchMusicItem(item, "wy", { search });
    assert.equal(second.code, WJ_ERROR_SEARCH_RATE_LIMITED);
    assert.equal(second.fromCache, false, "限流结果不得进入匹配缓存");
    assert.ok(calls >= 2, "第二次必须重新搜索（限流不缓存）");
});

// ---------------------------------------------------------------------------
// 4. 令牌桶本身
// ---------------------------------------------------------------------------

test("[F1] 令牌桶：8 次/10s，超限冷却 30s，冷却后恢复", () => {
    const bucket = new TokenBucket({ capacity: 8, windowMs: 10_000, cooldownMs: 30_000 }, 0);
    for (let index = 0; index < 8; index += 1) {
        assert.equal(bucket.tryAcquire(0).ok, true, `第 ${index + 1} 次应放行`);
    }
    const denied = bucket.tryAcquire(0);
    assert.equal(denied.ok, false, "第 9 次应被限流");
    assert.ok((denied.retryAfterMs ?? 0) > 0);

    assert.equal(bucket.tryAcquire(20_000).ok, false, "冷却期内仍拒绝");
    assert.equal(bucket.tryAcquire(30_000).ok, true, "冷却结束后重新放行");
});
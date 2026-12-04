/**
 * @file T45 · 回响文案 15 模板健壮性（6 组 fixture 遍历）
 * @description
 * 运行：`npx tsx --test src/renderer/core/echo/__tests__/narrative.test.ts`
 *
 * 核心断言：**任何数据组合下，模板返回的字符串都不含 `undefined` / `NaN` / `null`**；
 * 没有数据时返回 `null`（UI 渲染「—」），绝不返回 `"0%"`。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    NARRATIVE_TEMPLATES,
    compareText,
    humanDuration,
    periodDayCount,
    type INarrativeData,
} from "../narrative";
import { computeEchoStats } from "../metrics/seventeen";

const BASE = new Date(2026, 10, 15, 12).getTime();
const DAY = 86_400_000;

/** 造一条事件 */
function event(index: number, overrides: Partial<IEcho.IPlayEvent> = {}): IEcho.IPlayEvent {
    const startedAt = BASE - (index % 30) * DAY;
    const duration = 200;
    return {
        id: `e${index}`,
        platform: "wy",
        musicId: `m${index % 5}`,
        title: `歌${index % 5}`,
        artist: index % 2 === 0 ? "周杰伦" : "Taylor Swift",
        artwork: undefined,
        startedAt,
        endedAt: startedAt + 30_000,
        playedSec: 30,
        duration,
        completed: false,
        skipped: false,
        context: "sheet",
        contextId: "s1",
        hour: new Date(startedAt).getHours(),
        sessionId: `s${Math.floor(index / 5)}`,
        ...overrides,
    };
}

/** 6 组 fixture 的 stats */
function buildFixtures(): Array<{ name: string; data: INarrativeData }> {
    const empty = computeEchoStats([], { range: "MONTH", period: "2026-11", now: BASE, fromMs: 0, toMs: BASE });
    const one = computeEchoStats([event(0)], { range: "MONTH", period: "2026-11", now: BASE, fromMs: 0, toMs: BASE });
    const missingDuration = computeEchoStats(
        Array.from({ length: 20 }, (_x, index) => event(index, { duration: 0, playedSec: 12 })),
        { range: "MONTH", period: "2026-11", now: BASE, fromMs: 0, toMs: BASE },
    );
    const noPrev = computeEchoStats(Array.from({ length: 40 }, (_x, index) => event(index)), {
        range: "MONTH",
        period: "2026-11",
        now: BASE,
        fromMs: 0,
        toMs: BASE,
        comparison: { kind: "first" },
    });
    const crossYear = computeEchoStats(
        Array.from({ length: 60 }, (_x, index) => event(index, { startedAt: new Date(2025, 11, 31, 23).getTime() - index * 3_600_000 })),
        { range: "YEAR", period: "2025", now: BASE, fromMs: 0, toMs: BASE },
    );
    const typical = computeEchoStats(
        Array.from({ length: 200 }, (_x, index) =>
            event(index, {
                completed: index % 2 === 0,
                skipped: index % 5 === 0,
                hour: index % 24,
                artwork: index % 3 === 0 ? `https://img/${index}.jpg` : undefined,
            }),
        ),
        { range: "MONTH", period: "2026-11", now: BASE, fromMs: 0, toMs: BASE },
    );

    return [
        { name: "全 0", data: { stats: empty, periodDays: 30 } },
        { name: "只 1 首歌", data: { stats: one, periodDays: 30 } },
        { name: "缺失 duration", data: { stats: missingDuration, periodDays: 30 } },
        { name: "无上期", data: { stats: noPrev, periodDays: 30 } },
        { name: "跨年", data: { stats: crossYear, periodDays: 365 } },
        { name: "典型", data: { stats: typical, periodDays: 30 } },
    ];
}

test("[T45-1] 6 组 fixture × 14 模板：结果不含 undefined / NaN / null", () => {
    const fixtures = buildFixtures();
    const names = Object.keys(NARRATIVE_TEMPLATES) as Array<keyof typeof NARRATIVE_TEMPLATES>;

    assert.equal(names.length, 14, "模板数应为 14（compareText 单独测）");
    for (const fixture of fixtures) {
        for (const name of names) {
            const text = NARRATIVE_TEMPLATES[name](fixture.data);
            if (text === null) {
                continue; // null = 无数据，UI 渲染「—」，允许
            }
            assert.equal(typeof text, "string", `[${fixture.name}] ${name} 应是字符串`);
            assert.equal(/undefined|NaN|null/.test(text), false, `[${fixture.name}] ${name} 含非法占位：${text}`);
            assert.ok(text.length > 0, `[${fixture.name}] ${name} 不应是空串`);
        }
    }
    console.log(`  ✓ ${fixtures.length} 组 × ${names.length} 模板，无 undefined/NaN/null`);
});

test("[T45] 除数为 0 → 模板返回 null（UI 显示「—」），不是 0%", () => {
    const empty = buildFixtures()[0].data;
    assert.equal(empty.stats.completionRate, null);
    assert.equal(NARRATIVE_TEMPLATES.completionText(empty), null);
    assert.equal(NARRATIVE_TEMPLATES.discoveryText(empty), null);
    assert.equal(NARRATIVE_TEMPLATES.daysText(empty), null);
    assert.equal(NARRATIVE_TEMPLATES.totalText(empty), null);
});

test("[T45] 典型数据：文案与数字正确", () => {
    const typical = buildFixtures()[5].data;
    assert.ok(NARRATIVE_TEMPLATES.totalText(typical)?.includes(String(typical.stats.playCount)));
    assert.ok(NARRATIVE_TEMPLATES.daysText(typical)?.includes("天里有"));
    assert.ok(NARRATIVE_TEMPLATES.focusText(typical)?.includes("一半的播放集中在"));
    assert.ok(NARRATIVE_TEMPLATES.streakText(typical)?.includes("最长连续"));
});

test("[T45] humanDuration 与 periodDayCount", () => {
    assert.equal(humanDuration(0), "0 秒");
    assert.equal(humanDuration(40_000), "40 秒");
    assert.equal(humanDuration(18 * 60_000), "18 分钟");
    assert.equal(humanDuration((2 * 3600 + 5 * 60) * 1000), "2 小时 5 分钟");

    assert.equal(periodDayCount("2026-11", BASE), 30);
    assert.equal(periodDayCount("2024-02", BASE), 29, "2024 闰年");
    assert.equal(periodDayCount("2025", BASE), 365);
    assert.equal(periodDayCount("ALL", BASE), 0);
});

test("[T45] skipText：原文案「听了 n 次, 只有 m 次听到最后」", () => {
    // 一首歌播 6 次：2 次完播、4 次切走（≥ SKIP_MIN_PLAYS 才进榜）
    const events = Array.from({ length: 6 }, (_x, index) =>
        event(index, {
            musicId: "target",
            title: "目标曲",
            completed: index < 2,
            skipped: index >= 2,
            duration: 200,
            playedSec: index < 2 ? 190 : 30,
        }),
    );
    const stats = computeEchoStats(events, {
        range: "MONTH",
        period: "2026-11",
        now: BASE,
        fromMs: 0,
        toMs: BASE,
    });
    assert.ok(stats.mostSkippedSong, "应进切走榜");
    assert.equal(stats.mostSkippedSong?.playedTimes, 6, "总播放 6 次");
    assert.equal(stats.mostSkippedSong?.completedTimes, 2, "完播 2 次");
    assert.equal(stats.mostSkippedSong?.count, 4, "被切走 4 次");

    const text = NARRATIVE_TEMPLATES.skipText({ stats, periodDays: 30 });
    assert.equal(text, "听了 6 次, 只有 2 次听到最后");

    // 一次都没听完的分支
    const allSkipped = computeEchoStats(
        Array.from({ length: 6 }, (_x, index) => event(index, { musicId: "t2", title: "又一曲", completed: false, skipped: true })),
        { range: "MONTH", period: "2026-11", now: BASE, fromMs: 0, toMs: BASE },
    );
    assert.equal(
        NARRATIVE_TEMPLATES.skipText({ stats: allSkipped, periodDays: 30 }),
        "听了 6 次, 一次都没听到最后",
    );
});

test("[T45] compareText：四个分支 + ALL 不渲染", () => {
    assert.deepEqual(compareText(100, 100, "MONTH", "上个月"), { branch: "same", text: "和上个月差不多" });
    assert.deepEqual(compareText(500, 100, "MONTH", "上个月"), { branch: "times", text: "是上个月的 5 倍" });
    assert.equal(compareText(120, 100, "MONTH", "上个月").text, "比上个月多 20%");
    assert.equal(compareText(80, 100, "MONTH", "上个月").text, "比上个月少 20%");
    assert.equal(compareText(10, 0, "MONTH", "上个月").branch, "more", "上期 0 不能算百分比");
    assert.deepEqual(compareText(10, 5, "ALL"), { branch: "none", text: null }, "ALL 不做环比");
    // 输出永不含 NaN
    assert.equal(/NaN/.test(compareText(10, 0, "MONTH").text ?? ""), false);
});

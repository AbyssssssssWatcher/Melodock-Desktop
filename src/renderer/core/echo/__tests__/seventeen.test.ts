/**
 * @file T44 · 17 项指标：与独立实现对拍 + 缓存/范围/空月/耗时
 * @description
 * 运行：`npx tsx --test src/renderer/core/echo/__tests__/seventeen.test.ts`
 *
 * 全部离线：事件数组直接喂给 `computeEchoStats`，报告用内存 `IEchoReportSource`。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { computeEchoStats } from "../metrics/seventeen";
import { computeIndependent } from "./seventeen-independent";
import { createEchoReport, type IEchoReportSource } from "../report";
import { clearEchoCache } from "../cache";
import { ECHO } from "../consts";

/** 固定基准时间（2026-11-15 12:00 本地） */
const BASE = new Date(2026, 10, 15, 12, 0, 0, 0).getTime();
const DAY = 86_400_000;

/** 造 200 条确定性事件 */
function makeEvents(count = 200): IEcho.IPlayEvent[] {
    const artists = ["周杰伦", "周杰伦/费玉清", "Taylor Swift", "陈奕迅 & 王菲"];
    const durations = [20, 100, 200, 300];
    const events: IEcho.IPlayEvent[] = [];
    for (let index = 0; index < count; index += 1) {
        const song = index % 12;
        const duration = durations[song % durations.length];
        const playedSec = 5 + ((index * 7) % duration);
        const completed = duration > 0 && playedSec / duration >= ECHO.COMPLETE_RATIO;
        const skipped = !completed && duration > 0 && playedSec >= ECHO.SKIP_EVENT_MIN_SEC && playedSec / duration < ECHO.SKIP_EVENT_RATIO;
        const startedAt = BASE - (index % 40) * DAY + ((index * 3) % 24) * 3_600_000;
        events.push({
            id: `e${index}`,
            platform: song % 2 === 0 ? "wy" : "tx",
            musicId: `m${song}`,
            title: `歌${song}`,
            artist: artists[song % artists.length],
            artwork: index % 3 === 0 ? `https://img/${song}.jpg` : undefined,
            startedAt,
            endedAt: startedAt + playedSec * 1000,
            playedSec,
            duration,
            completed,
            skipped,
            context: "sheet",
            contextId: "s1",
            hour: new Date(startedAt).getHours(),
            sessionId: `s${Math.floor(index / 8)}`,
        });
    }
    return events;
}

/** 首播时间表：一半视为期内新发现 */
function makeFirstSeen(events: IEcho.IPlayEvent[]): (key: string) => number | undefined {
    const map = new Map<string, number>();
    for (const event of events) {
        const key = `${event.platform}:${event.musicId}`;
        if (!map.has(key)) {
            map.set(key, event.startedAt);
        }
    }
    return (key) => map.get(key);
}

const FROM = BASE - 40 * DAY;
const TO = BASE;

/** 公共口径 */
function makeOptions(events: IEcho.IPlayEvent[]) {
    return {
        range: "MONTH" as const,
        period: "2026-11",
        now: BASE,
        fromMs: FROM,
        toMs: TO,
        prevLastDay: "2026-10-20",
        firstSeenAt: makeFirstSeen(events),
        newFavoriteCount: 7,
        comparison: { kind: "first" as const },
    };
}

test("[T44-1] 200 条 fixture：生产实现与独立实现逐项完全相等（容差 0）", () => {
    const events = makeEvents(200);
    const options = makeOptions(events);

    const production = computeEchoStats(events, options);
    const independent = computeIndependent(events, options);

    // 整对象深比较：任何一项差 1 都会红
    assert.deepEqual(production, independent);

    // 再逐项打印关键值，便于人工核对
    const keys = [
        "uniqueSongCount",
        "playCount",
        "totalPlayedSec",
        "uniqueArtistCount",
        "listeningDays",
        "longestStreakDays",
        "longestGapDays",
        "focusSongCount",
        "completionRate",
        "newFavoriteCount",
        "longestSessionSec",
    ] as const;
    for (const key of keys) {
        assert.equal(production[key], independent[key], `逐项：${key}`);
    }
    assert.deepEqual(production.peakDay, independent.peakDay);
    assert.deepEqual(production.peakHour, independent.peakHour);
    assert.deepEqual(production.newDiscovery, independent.newDiscovery);
    assert.deepEqual(production.topNightSong, independent.topNightSong);
    assert.deepEqual(production.mostSkippedSong, independent.mostSkippedSong);
    assert.deepEqual(production.topLoopSong, independent.topLoopSong);
    assert.deepEqual(production.hourHistogram, independent.hourHistogram);
    assert.deepEqual(production.dailyHeatmap, independent.dailyHeatmap);
    assert.deepEqual(production.topSongs, independent.topSongs);
    assert.deepEqual(production.topArtists, independent.topArtists);
    assert.deepEqual(production.topAlbums, independent.topAlbums);

    console.log(
        `  ✓ 对拍一致 — playCount=${production.playCount} songs=${production.uniqueSongCount} artists=${production.uniqueArtistCount} days=${production.listeningDays} streak=${production.longestStreakDays} gap=${production.longestGapDays} focus=${production.focusSongCount}`,
    );
});

test("[T44-3] 空月：17 项无 NaN/undefined，playCount=0，除数为 0 的项是 null", () => {
    const stats = computeEchoStats([], {
        range: "MONTH",
        period: "2026-11",
        now: BASE,
        fromMs: FROM,
        toMs: TO,
    });
    assert.equal(stats.playCount, 0);
    assert.equal(stats.eventCount, 0);
    assert.equal(stats.completionRate, null, "0 次播放的完播率必须是 null（不是 0）");
    assert.equal(stats.newDiscovery.ratio, null);
    assert.equal(stats.peakDay, null);
    assert.equal(stats.peakHour, null);
    assert.equal(stats.topNightSong, null);
    assert.equal(stats.mostSkippedSong, null);
    assert.equal(stats.topLoopSong, null);
    assert.deepEqual(stats.hourHistogram, new Array(24).fill(0));

    // 遍历所有数值字段，确保没有 NaN / undefined
    const walk = (value: unknown, path: string): void => {
        if (typeof value === "number") {
            assert.equal(Number.isNaN(value), false, `${path} 不应是 NaN`);
        }
        assert.notEqual(value, undefined, `${path} 不应是 undefined`);
    };
    for (const [key, value] of Object.entries(stats)) {
        walk(value, key);
    }
});

/** 内存取数端口 */
function makeSource(events: IEcho.IPlayEvent[]): IEchoReportSource {
    return {
        loadEvents: async (fromMs, toMs) => events.filter((event) => event.startedAt >= fromMs && event.startedAt <= toMs),
        countEvents: async (fromMs, toMs) => events.filter((event) => event.startedAt >= fromMs && event.startedAt <= toMs).length,
    };
}

test("[T44-4] 无上期 → comparison.kind === 'first'（不编「多 100%」）", async () => {
    const events = makeEvents(60).filter((event) => event.startedAt >= new Date(2026, 10, 1).getTime());
    const service = createEchoReport({ source: makeSource(events), now: () => BASE });
    const stats = await service.getEchoReport("MONTH", "2026-11", { force: true });
    assert.equal(stats.comparison.kind, "first");
});

test("[T44] 有上期 → comparison.kind === 'compare'，prevPeriod 是上月", async () => {
    const events = [
        ...makeEvents(20).map((event) => ({ ...event, startedAt: new Date(2026, 9, 10, 9).getTime() })), // 10 月
        ...makeEvents(20).map((event) => ({ ...event, startedAt: new Date(2026, 10, 10, 9).getTime() })), // 11 月
    ];
    const service = createEchoReport({ source: makeSource(events), now: () => BASE });
    const stats = await service.getEchoReport("MONTH", "2026-11", { force: true });
    assert.equal(stats.comparison.kind, "compare");
    if (stats.comparison.kind === "compare") {
        assert.equal(stats.comparison.prevPeriod, "2026-10");
        assert.equal(stats.comparison.prev.playCount, 20);
    }
});

test("[T44-5] getAvailablePeriods：上限是当前月/年，不含未来", () => {
    const service = createEchoReport({ source: makeSource([]), now: () => BASE });

    const months = service.getAvailablePeriods("MONTH");
    assert.equal(months[0], "2026-11", "第一个应是当前月");
    assert.equal(months.includes("2026-12"), false, "不许出现未来月份");
    assert.ok(months.length > 0);

    const years = service.getAvailablePeriods("YEAR");
    assert.equal(years[0], "2026");
    assert.equal(years.includes("2027"), false, "不许出现未来年份");

    assert.deepEqual(service.getAvailablePeriods("ALL"), ["ALL"]);
});

test("[T44] range 与 period 不匹配 → 归一化到当期，不向数据层传 NaN 区间（切月/年闪退回归）", async () => {
    clearEchoCache();
    const calls: Array<[number, number]> = [];
    const source: IEchoReportSource = {
        loadEvents: async (fromMs, toMs) => {
            calls.push([fromMs, toMs]);
            return [];
        },
        countEvents: async (fromMs, toMs) => {
            calls.push([fromMs, toMs]);
            return 0;
        },
    };
    const service = createEchoReport({ source, now: () => BASE });

    // UI 切「月 → 年」那一帧的真实组合：range 已变、period 还是上月
    const monthAsYear = await service.getEchoReport("YEAR", "2026-11", { force: true });
    assert.equal(monthAsYear.period, "2026", "YEAR 收到月份期间时应回退到当前年");

    const yearAsMonth = await service.getEchoReport("MONTH", "ALL", { force: true });
    assert.equal(yearAsMonth.period, "2026-11", "MONTH 收到 ALL 时应回退到当前月");

    const allAsAll = await service.getEchoReport("ALL", "2026-11", { force: true });
    assert.equal(allAsAll.period, "ALL", "ALL 不管传什么都只看全部");

    assert.ok(calls.length > 0);
    for (const [fromMs, toMs] of calls) {
        assert.equal(Number.isFinite(fromMs), true, `fromMs 不应是 NaN：${fromMs}`);
        assert.equal(Number.isFinite(toMs), true, `toMs 不应是 NaN：${toMs}`);
        assert.ok(fromMs <= toMs, `区间起点应不大于终点：${fromMs} > ${toMs}`);
    }
});

test("[T44-6] 当月新增一首 → 缓存按 eventCount 失效；切上月再回来 → 数字一致", async () => {
    clearEchoCache();
    const list = makeEvents(30).map((event) => ({ ...event, startedAt: new Date(2026, 10, 5, 10).getTime() }));
    const source = makeSource(list);
    const service = createEchoReport({ source, now: () => BASE });

    const first = await service.getEchoReport("MONTH", "2026-11");
    assert.equal(first.playCount, 30);

    // 再听一首（当月）
    list.push({
        ...makeEvents(1)[0],
        id: "new",
        startedAt: new Date(2026, 10, 6, 10).getTime(),
    });

    const second = await service.getEchoReport("MONTH", "2026-11");
    assert.equal(second.playCount, 31, "当月又听一首，缓存应失效并 +1");

    // 切到上月（空），再回当月 → 数字仍是 31（且命中缓存）
    const prev = await service.getEchoReport("MONTH", "2026-10");
    assert.equal(prev.playCount, 0);
    const back = await service.getEchoReport("MONTH", "2026-11");
    assert.equal(back.playCount, 31, "回到当月数字应一致");
});

test("[T44-2] 单月 3000 条事件 → 计算 ≤500ms（一次遍历）", () => {
    const events = makeEvents(3000);
    const startedAt = Date.now();
    const stats = computeEchoStats(events, makeOptions(events));
    const elapsed = Date.now() - startedAt;
    assert.equal(stats.playCount, 3000);
    assert.ok(elapsed <= 500, `MONTH 计算应 ≤500ms，实际 ${elapsed}ms`);
    console.log(`  ✓ 3000 条一次遍历耗时 ${elapsed}ms`);
});

test("[T44-2] getEchoReport 耗时：MONTH 首次 ≤500ms / 二次命中 ≤50ms / YEAR ≤1500ms", async () => {
    clearEchoCache();
    const events = makeEvents(3000);
    const service = createEchoReport({ source: makeSource(events), now: () => BASE });

    const t0 = Date.now();
    const first = await service.getEchoReport("MONTH", "2026-11", { force: true });
    const firstMs = Date.now() - t0;

    const t1 = Date.now();
    const second = await service.getEchoReport("MONTH", "2026-11");
    const secondMs = Date.now() - t1;

    const t2 = Date.now();
    const year = await service.getEchoReport("YEAR", "2026", { force: true });
    const yearMs = Date.now() - t2;

    assert.ok(firstMs <= 500, `MONTH 首次应 ≤500ms，实际 ${firstMs}ms`);
    assert.ok(secondMs <= 50, `MONTH 二次命中应 ≤50ms，实际 ${secondMs}ms`);
    assert.ok(yearMs <= 1500, `YEAR 应 ≤1500ms，实际 ${yearMs}ms`);
    assert.equal(second.playCount, first.playCount);
    assert.ok(year.playCount >= first.playCount);

    console.log(`  ✓ 耗时 — MONTH 首次 ${firstMs}ms / 二次 ${secondMs}ms / YEAR ${yearMs}ms`);
});

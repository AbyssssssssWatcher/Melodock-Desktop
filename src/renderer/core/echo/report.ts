/**
 * @file renderer/core/echo/report.ts
 * @description
 * 回响报告入口（T44）：把「按月 / 按年 / 全部」翻译成「一次取事件 + 一次遍历 + 缓存」。
 *
 * ## 分工
 * - `metrics/seventeen.ts`：纯计算（不碰 DB、不碰缓存）；
 * - 本文件：**范围 → 时间区间 → 取事件（端口）→ 调计算 → 写缓存**；
 * - 取库能力经 `IEchoReportSource` 注入（单测用内存数组，生产用 Dexie 适配器）。
 *
 * ## 缓存
 * `echo:v{CACHE_VERSION}:{range}:{period}`（当前 v4，见 `cache.ts`）；
 * 历史期间永久命中，当月/当年用 `eventCount` 校验。
 *
 * ## 环比
 * MONTH 比上月、YEAR 比去年；**ALL 不做环比**（固定 `{ kind: "first" }`）。
 * 无上期数据时返回 `{ kind: "first" }` —— 绝不编「比上期多 100%」。
 */

import { computeEchoStats, toDayKey } from "./metrics/seventeen";
import { echoCacheKey, getCachedReport, setCachedReport } from "./cache";

/** 取数端口（生产用 Dexie，单测用内存） */
export interface IEchoReportSource {
    /** 取 [fromMs, toMs] 内的事件（按 startedAt 索引） */
    loadEvents(fromMs: number, toMs: number): Promise<IEcho.IPlayEvent[]>;
    /** 只数条数（缓存校验用；不实现则退化为「取回来再数」） */
    countEvents?(fromMs: number, toMs: number): Promise<number>;
    /** 某首歌的首次播放时间（新发现占比用） */
    firstSeenAt?(key: string): number | undefined;
    /** 范围内新增收藏数（favorite 歌单新增） */
    newFavoriteCount?(fromMs: number, toMs: number): number;
    /**
     * 歌单元信息（名称 / 封面）。
     *
     * 播放事件只记 `contextId`，歌单名与封面存在 `sheets` 表里，
     * 由生产层注入查询；单测不实现时「常听歌单」只显示次数。
     */
    sheetMeta?(ids: string[]): Promise<Record<string, { title?: string; artwork?: string }>>;
}

/** 报告依赖 */
export interface IEchoReportDeps {
    /** 取数端口 */
    source: IEchoReportSource;
    /** 当前时间（单测注入） */
    now?: () => number;
}

/** 报告服务 */
export interface IEchoReportService {
    /**
     * 取报告。
     *
     * @param range 范围
     * @param period 期间（缺省 = 当前月/年/ALL）
     * @param opts `force` 跳过缓存
     * @returns 报告
     */
    getEchoReport(
        range: IEcho.EchoRange,
        period?: string,
        opts?: { force?: boolean },
    ): Promise<IEcho.IEchoStats>;
    /**
     * 可选期间列表（**不含未来**）。
     *
     * @param range 范围
     * @returns 期间列表（新的在前）
     */
    getAvailablePeriods(range: IEcho.EchoRange): string[];
}

/** 两位补零 */
function pad(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

/** 当前月标识 */
function currentMonth(now: number): string {
    const date = new Date(now);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

/** 当前年标识 */
function currentYear(now: number): string {
    return String(new Date(now).getFullYear());
}

/** 月份期间格式：`2026-11` */
const MONTH_PATTERN = /^\d{4}-\d{2}$/;

/** 年份期间格式：`2026` */
const YEAR_PATTERN = /^\d{4}$/;

/**
 * 把外部传来的期间归一化成与 range 匹配的值。
 *
 * UI 切「月 → 年」的那一帧里，`period` 还是上一个月（`2026-11`），
 * 直接拿去 `yearRange()` 会得到 `NaN`，`IndexedDB` 的 `between(NaN, NaN)`
 * 会抛错甚至把渲染进程带崩。这里兜底成当前月 / 当前年，
 * **任何非法组合都不再落到区间计算里**。
 *
 * @param range 范围
 * @param period 期间（可能是旧范围留下的）
 * @param nowMs 当前时间
 * @returns 合法期间
 */
function normalizePeriod(range: IEcho.EchoRange, period: string | undefined, nowMs: number): string {
    if (range === "ALL") {
        return "ALL";
    }
    if (range === "MONTH") {
        return period && MONTH_PATTERN.test(period) ? period : currentMonth(nowMs);
    }
    return period && YEAR_PATTERN.test(period) ? period : currentYear(nowMs);
}

/** 某月的时间区间（左闭右开），返回 [from, to] */
function monthRange(period: string): [number, number] {
    const [year, month] = period.split("-").map((part) => Number(part));
    const from = new Date(year, month - 1, 1, 0, 0, 0, 0).getTime();
    const to = new Date(year, month, 1, 0, 0, 0, 0).getTime() - 1;
    return [from, to];
}

/** 某年的时间区间 */
function yearRange(period: string): [number, number] {
    const year = Number(period);
    const from = new Date(year, 0, 1, 0, 0, 0, 0).getTime();
    const to = new Date(year + 1, 0, 1, 0, 0, 0, 0).getTime() - 1;
    return [from, to];
}

/** 上一个月 */
function previousMonth(period: string): string {
    const [year, month] = period.split("-").map((part) => Number(part));
    const date = new Date(year, month - 2, 1);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

/** 上一年 */
function previousYear(period: string): string {
    return String(Number(period) - 1);
}

/**
 * 造回响报告服务。
 *
 * @param deps 依赖
 * @returns 服务
 */
export function createEchoReport(deps: IEchoReportDeps): IEchoReportService {
    const now = deps.now ?? ((): number => Date.now());

    /** 取某期间的事件（条数直接取去重后数组的长度） */
    async function loadRange(
        range: IEcho.EchoRange,
        period: string,
    ): Promise<{ events: IEcho.IPlayEvent[]; fromMs: number; toMs: number; eventCount: number }> {
        let fromMs = 0;
        let toMs = now();
        if (range === "MONTH") {
            [fromMs, toMs] = monthRange(period);
        } else if (range === "YEAR") {
            [fromMs, toMs] = yearRange(period);
        }
        // 不能取到未来
        toMs = Math.min(toMs, now());

        const events = await deps.source.loadEvents(fromMs, toMs);
        // 「当期缓存失效」只认 eventCount 是否变化：写入缓存（buildAndCache）与命中校验
        // （getEchoReport）都取这里的同一个值，因此只要口径稳定，缓存机制就自洽。
        //
        // 生产 source（dexieEchoSource）刻意**不提供 countEvents**：loadEvents 已经返回
        // 「同一段播放」去重后的数组，条数直接取 length 即可，值与另写一次计数完全一致，
        // 却省掉一整次区间全读（YEAR / ALL 大库尤其明显）。端口 countEvents 是可选的，
        // 仅供单测内存 source 等需要自定义条数口径的场景使用；缺省时退化为 events.length，
        // 天然同源、同样自洽。
        const eventCount = deps.source.countEvents
            ? await deps.source.countEvents(fromMs, toMs)
            : events.length;
        return { events, fromMs, toMs, eventCount };
    }

    /** 计算某期间的环比 */
    async function buildComparison(
        range: IEcho.EchoRange,
        period: string,
        current: { playCount: number; totalPlayedSec: number; uniqueSongCount: number; uniqueArtistCount: number; listeningDays: number },
    ): Promise<{ comparison: IEcho.IEchoComparison; prevLastDay?: string }> {
        if (range === "ALL") {
            return { comparison: { kind: "first" } };
        }
        const prevPeriod = range === "MONTH" ? previousMonth(period) : previousYear(period);
        const prev = await loadRange(range, prevPeriod);
        if (prev.events.length === 0) {
            return { comparison: { kind: "first" } };
        }

        // 上期最后一个「有播放」的日期 → 最长断更要跨期算
        let prevLastDay: string | undefined;
        for (const event of prev.events) {
            const day = toDayKey(event.startedAt);
            if (!prevLastDay || day > prevLastDay) {
                prevLastDay = day;
            }
        }

        const prevStats = computeEchoStats(prev.events, {
            range,
            period: prevPeriod,
            now: now(),
            fromMs: prev.fromMs,
            toMs: prev.toMs,
        });

        void current;
        return {
            comparison: {
                kind: "compare",
                prevPeriod,
                prev: {
                    playCount: prevStats.playCount,
                    totalPlayedSec: prevStats.totalPlayedSec,
                    uniqueSongCount: prevStats.uniqueSongCount,
                    uniqueArtistCount: prevStats.uniqueArtistCount,
                    listeningDays: prevStats.listeningDays,
                },
            },
            prevLastDay,
        };
    }

    return {
        async getEchoReport(
            range: IEcho.EchoRange,
            period?: string,
            opts: { force?: boolean } = {},
        ): Promise<IEcho.IEchoStats> {
            const nowMs = now();
            const effectivePeriod = normalizePeriod(range, period, nowMs);
            const key = echoCacheKey(range, effectivePeriod);

            // 1) 缓存：历史期间永久命中；当期用 eventCount 校验
            if (!opts.force) {
                const cached = getCachedReport(key);
                if (cached) {
                    const isCurrent =
                        range === "ALL" ||
                        (range === "MONTH" && effectivePeriod === currentMonth(now())) ||
                        (range === "YEAR" && effectivePeriod === currentYear(now()));
                    if (!isCurrent) {
                        return cached;
                    }
                    // 当期：只有 eventCount 变化才失效
                    const { eventCount } = await loadRange(range, effectivePeriod);
                    const hit = getCachedReport(key, eventCount);
                    if (hit) {
                        return hit;
                    }
                    // 失效后继续往下重算（注意不要重复 load 两次）
                    const computed = await buildAndCache(range, effectivePeriod, eventCount);
                    return computed;
                }
            }

            return buildAndCache(range, effectivePeriod);
        },

        getAvailablePeriods(range: IEcho.EchoRange): string[] {
            const nowMs = now();
            if (range === "ALL") {
                return ["ALL"];
            }
            if (range === "MONTH") {
                const periods: string[] = [];
                const base = new Date(nowMs);
                for (let offset = 0; offset < 24; offset += 1) {
                    const date = new Date(base.getFullYear(), base.getMonth() - offset, 1);
                    periods.push(`${date.getFullYear()}-${pad(date.getMonth() + 1)}`);
                }
                return periods;
            }
            const currentY = new Date(nowMs).getFullYear();
            const years: string[] = [];
            for (let offset = 0; offset < 5; offset += 1) {
                years.push(String(currentY - offset));
            }
            return years;
        },
    };

    /**
     * 计算并写缓存。
     *
     * @param range 范围
     * @param period 期间
     * @param knownEventCount 已取过的条数（避免重复 count）
     */
    async function buildAndCache(
        range: IEcho.EchoRange,
        period: string,
        knownEventCount?: number,
    ): Promise<IEcho.IEchoStats> {
        const { events, fromMs, toMs, eventCount } = await loadRange(range, period);
        const { comparison, prevLastDay } = await buildComparison(range, period, {
            playCount: events.length,
            totalPlayedSec: 0,
            uniqueSongCount: 0,
            uniqueArtistCount: 0,
            listeningDays: 0,
        });

        const stats = computeEchoStats(events, {
            range,
            period,
            now: now(),
            fromMs,
            toMs,
            prevLastDay,
            firstSeenAt: deps.source.firstSeenAt,
            newFavoriteCount: deps.source.newFavoriteCount?.(fromMs, toMs) ?? 0,
            comparison,
        });

        // 「常听歌单」：事件里只有 id，名称与封面查 `sheets` 表补全
        if (deps.source.sheetMeta && stats.topSheets.length > 0) {
            try {
                const meta = await deps.source.sheetMeta(stats.topSheets.map((sheet) => sheet.id));
                stats.topSheets = stats.topSheets.map((sheet) => ({
                    ...sheet,
                    title: meta[sheet.id]?.title || sheet.title,
                    artwork: meta[sheet.id]?.artwork || sheet.artwork,
                }));
            } catch {
                // 查表失败保留空名称（页面显示「未知歌单」），不影响其它统计
            }
        }

        setCachedReport(echoCacheKey(range, period), stats, knownEventCount ?? eventCount);
        return stats;
    }
}

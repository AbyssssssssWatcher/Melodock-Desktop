/**
 * @file renderer/core/echo/cache.ts
 * @description
 * 回响报告缓存（T44）：`echo:v{CACHE_VERSION}:{range}:{period}`（当前 v4）+ `eventCount` 校验。
 *
 * ## 失效策略（来自任务卡）
 * - **历史月永久缓存**：已经过去的月份，事件不会再变；
 * - **当月只在 `eventCount` 变化时失效**：用户又听了一首，报告要 +1；
 * - 手动 `invalidateReport()` 供「同步/清空」等动作兜底。
 *
 * 缓存是**进程内内存**（不落库）：报告是派生数据，重算成本远低于维护一份一致性存储。
 */

/** 缓存条目 */
interface ICacheEntry {
    /** 报告 */
    stats: IEcho.IEchoStats;
    /** 生成时的事件条数（校验用） */
    eventCount: number;
}

/** 内存缓存表 */
const cache = new Map<string, ICacheEntry>();

/**
 * 统计口径版本。
 *
 * 统计逻辑或取数补全（例如给历史事件补专辑名）变化时 +1：
 * 键一变，进程内的旧缓存自然失效，用户升级后不会继续看到旧口径的报告。
 *
 * v4：取数侧新增「同一段播放」去重（历史重复行不再被算成 3 次）。
 * 必须 +1 —— 否则本会话已经按旧口径（含重复行）算好的报告会一直命中内存缓存，
 * 用户不重启就看不到修正后的次数。
 */
const CACHE_VERSION = 4;

/**
 * 生成缓存键。
 *
 * @param range 范围
 * @param period 期间
 * @returns 键
 */
export function echoCacheKey(range: IEcho.EchoRange, period: string): string {
    return `echo:v${CACHE_VERSION}:${range}:${period}`;
}

/**
 * 取缓存。
 *
 * @param key 缓存键
 * @param eventCount 当前事件条数（传了就校验，不一致则失效并返回 null）
 * @returns 报告或 null
 */
export function getCachedReport(key: string, eventCount?: number): IEcho.IEchoStats | null {
    const entry = cache.get(key);
    if (!entry) {
        return null;
    }
    if (eventCount !== undefined && entry.eventCount !== eventCount) {
        cache.delete(key);
        return null;
    }
    return entry.stats;
}

/**
 * 写缓存。
 *
 * @param key 缓存键
 * @param stats 报告
 * @param eventCount 事件条数
 */
export function setCachedReport(key: string, stats: IEcho.IEchoStats, eventCount: number): void {
    cache.set(key, { stats, eventCount });
}

/**
 * 失效缓存。
 *
 * @param period 期间（不给则全清）
 */
export function invalidateReport(period?: string): void {
    if (period === undefined) {
        cache.clear();
        return;
    }
    for (const key of [...cache.keys()]) {
        if (key.endsWith(`:${period}`)) {
            cache.delete(key);
        }
    }
}

/** 清空全部缓存（单测用） */
export function clearEchoCache(): void {
    cache.clear();
}

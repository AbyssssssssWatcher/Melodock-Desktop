/**
 * @file lx-runtime/main/match-negative-cache.ts
 * @description
 * 跨平台匹配的**未命中负缓存**（R2 调度器）。
 *
 * ## 为什么需要
 * `cross-match` 只缓存「命中」，未命中（平台没这首歌 / 搜不到同一首）每首都要
 * 重新付费搜索：一次搜索是平台 HTTP + 歌名/歌手比对，刷歌一批 30 首会重复打几十次，
 * 既慢又容易触发限流。这里把「这首 × 该目标平台」的未命中记 1 分钟，
 * 期间同一首歌换源 / 重试都不再搜同一个目标平台。
 *
 * ## 边界
 * - **只缓存未命中**：命中仍走 `cross-match` 自己的缓存（带 id 信息）。
 * - **超时不缓存**：`resolve-orchestrator` 只在「搜索正常返回但明确不匹配」时记，
 *   超时 / 抛错不记（否则一次抖动会让用户 1 分钟内重试也搜不到）。
 * - **不跨进程**：主进程内存，重启即清；同一批播放周期足够用。
 * - **key 不含歌名/歌手**：以 `platform:id:target` 为稳定身份；同 id 换标题属于
 *   平台侧元数据更新，负缓存最多影响 1 分钟，可接受。
 * - **与 `cross-match.ts` 解耦**：R3 正在改匹配实现，这里不改匹配逻辑，只包一层
 *   「最近问过且没有」的短路。
 */

/** 默认未命中负缓存 TTL（1 分钟；R3-fix 由 5 分钟缩短，给短时间重试重新搜的机会） */
export const MATCH_NEGATIVE_TTL_MS = 60_000;

/**
 * 生成负缓存键。
 *
 * @param sourcePlatform 歌曲自身平台
 * @param sourceId 歌曲在自身平台的 id
 * @param targetPlatform 目标平台
 * @returns 稳定键
 */
export function buildMatchNegativeKey(
    sourcePlatform: string,
    sourceId: string,
    targetPlatform: string,
): string {
    return `${sourcePlatform}:${sourceId}::${targetPlatform}`;
}

/** 未命中负缓存（TTL + 上限，避免长会话无限增长） */
export class MatchNegativeCache {
    private readonly entries = new Map<string, number>();

    private readonly ttlMs: number;

    private readonly maxEntries: number;

    /**
     * @param ttlMs TTL，默认 5 分钟
     * @param maxEntries 上限，默认 1000
     */
    public constructor(ttlMs = MATCH_NEGATIVE_TTL_MS, maxEntries = 1000) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
    }

    /**
     * 是否命中负缓存（过期项顺手删除）。
     *
     * @param key 键
     * @param now 当前时间
     * @returns 是否「最近问过且没有」
     */
    public has(key: string, now = Date.now()): boolean {
        const storedAt = this.entries.get(key);
        if (storedAt === undefined) {
            return false;
        }
        if (now - storedAt >= this.ttlMs) {
            this.entries.delete(key);
            return false;
        }
        return true;
    }

    /**
     * 记一次未命中。
     *
     * @param key 键
     * @param now 当前时间
     */
    public remember(key: string, now = Date.now()): void {
        this.entries.set(key, now);
        if (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next();
            if (!oldest.done) {
                this.entries.delete(oldest.value);
            }
        }
    }

    /**
     * 删除一条未命中记录（用户主动播放绕过负缓存后，命中则清掉旧结论）。
     *
     * @param key 键
     */
    public forget(key: string): void {
        this.entries.delete(key);
    }

    /** 当前条数（单测） */
    public size(): number {
        return this.entries.size;
    }

    /** 清空（单测 / 音源管理「清缓存」） */
    public clear(): void {
        this.entries.clear();
    }
}

/** 全局实例（主进程单例） */
const globalNegativeCache = new MatchNegativeCache();

/**
 * 取全局负缓存。
 *
 * @returns 缓存
 */
export function getMatchNegativeCache(): MatchNegativeCache {
    return globalNegativeCache;
}

/**
 * 清空全局负缓存。
 */
export function clearMatchNegativeCache(): void {
    globalNegativeCache.clear();
}
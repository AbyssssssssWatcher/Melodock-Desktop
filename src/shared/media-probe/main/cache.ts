/**
 * @file media-probe/main/cache.ts
 * @description
 * 探测缓存（URL → 探测结果，LRU + TTL 5min，上限 500 条）。
 *
 * 与「解析缓存」（`lx-runtime/main/resolve-cache.ts`）**刻意分开**（ARCHITECTURE §3.13.3）：
 *
 * | 缓存 | Key | TTL | 命中行为 |
 * | --- | --- | --- | --- |
 * | 解析缓存 | `(platform, songId, quality)` | 10min | 直接返回 URL，**不再探测** |
 * | 探测缓存 | URL 原串 | 5min | 跳过网络探测，复用 `verifiedAt` |
 *
 * 为什么必须两层：同一首歌换档位会得到**不同 URL**，此时解析缓存 miss 但探测缓存可能命中；
 * 反过来同一 URL 被多首歌共用（同名不同 id）时，探测缓存命中而解析缓存 miss。
 */

import type { IProbeResult } from "./index";

/** 探测缓存项 */
interface IProbeCacheEntry {
    /** 结果快照（存副本，避免外部改动污染缓存） */
    result: IProbeResult;
    /** 写入时间 */
    storedAt: number;
}

/**
 * 探测结果 LRU 缓存。
 */
export class ProbeCache {
    private readonly map = new Map<string, IProbeCacheEntry>();

    private readonly maxEntries: number;

    private readonly ttlMs: number;

    /**
     * @param ttlMs TTL，默认 5min
     * @param maxEntries 上限条数，默认 500
     */
    public constructor(ttlMs = 5 * 60_000, maxEntries = 500) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
    }

    /**
     * 读缓存。过期项视为 miss 并删除（**不许**"先返回再刷新"）。
     *
     * @param url 地址
     * @param now 当前时间（单测注入）
     * @returns 命中结果（`fromCache: true`）或 null
     */
    public get(url: string, now = Date.now()): IProbeResult | null {
        const entry = this.map.get(url);
        if (!entry) {
            return null;
        }
        if (now - entry.storedAt >= this.ttlMs) {
            this.map.delete(url);
            return null;
        }
        // LRU：命中后移到队尾（Map 保序）
        this.map.delete(url);
        this.map.set(url, entry);
        return { ...entry.result, fromCache: true };
    }

    /**
     * 写缓存。
     *
     * @param url 地址
     * @param result 探测结果
     * @param now 当前时间
     */
    public set(url: string, result: IProbeResult, now = Date.now()): void {
        if (this.map.has(url)) {
            this.map.delete(url);
        }
        this.map.set(url, { result: { ...result, fromCache: false }, storedAt: now });
        while (this.map.size > this.maxEntries) {
            const oldest = this.map.keys().next();
            if (oldest.done) {
                break;
            }
            this.map.delete(oldest.value);
        }
    }

    /** 清空（音源管理页调试按钮 / 单测） */
    public clear(): void {
        this.map.clear();
    }

    /** 当前条数（诊断） */
    public size(): number {
        return this.map.size;
    }

    /** TTL（诊断） */
    public getTtlMs(): number {
        return this.ttlMs;
    }
}

/** 全局探测缓存单例（主进程共享，跨脚本复用） */
const globalProbeCache = new ProbeCache();

/**
 * 取全局探测缓存实例。
 *
 * @returns 缓存
 */
export function getProbeCache(): ProbeCache {
    return globalProbeCache;
}

/**
 * 清空探测缓存。
 */
export function clearProbeCache(): void {
    globalProbeCache.clear();
}

/**
 * 替换全局缓存实例（单测用；正式路径不要调）。
 *
 * @param cache 新实例
 */
export function setProbeCacheForTest(cache: ProbeCache): void {
    globalProbeCache.clear();
    // 复制内容而非换引用，避免已经持有引用的调用方失联
    const source = cache as unknown as { map?: Map<string, IProbeCacheEntry> };
    if (source.map) {
        for (const [key, value] of source.map.entries()) {
            globalProbeCache.set(key, value.result, value.storedAt);
        }
    }
}

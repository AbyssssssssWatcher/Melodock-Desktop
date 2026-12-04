/**
 * @file lx-runtime/main/resolve-cache.ts
 * @description
 * 解析缓存（ARCHITECTURE §3.13.3）：`(platform, songId, quality)` → 取址结果，LRU + TTL 10min，上限 200 条。
 *
 * ## 为什么 TTL 只有 10 分钟
 * tx 的直链带 `vkey` 时效签名，跨小时会失效。长存缓存会返回一个"看起来完全正常"但实际 403 的 URL，
 * 用户看到的是「播放没反应」—— 比"直接失败"更难查。所以宁可短 TTL + 失败即失效。
 *
 * ## 与探测缓存的关系
 * 两层**刻意分开**，见 `media-probe/main/cache.ts` 的注释。
 * 解析缓存命中时**不再做流探测**（但仍跑后缀拦截），这是为了"同一首歌连续取址 2 次零网络请求"。
 */

import type { IResolveSuccess } from "./script-types";

/** 缓存项 */
interface IResolveCacheEntry {
    /** 取址结果（存副本） */
    value: IResolveSuccess;
    /** 写入时间 */
    storedAt: number;
}

/** 缓存 key 构造函数 */
export function buildResolveCacheKey(
    platform: string,
    songId: string,
    quality: string,
    exactNative?: string,
): string {
    // **必须带 exactNative**：四档抽象里「无损」和「Hi-Res」都是 `high`，
    // 不带的话两者共用一个缓存键 —— 探测完无损再探 Hi-Res 会直接命中上一条，
    // 于是「五个档位全部可用」的假象就出来了，点下去也不换地址。
    return `${platform}:${songId}:${quality}:${exactNative ?? ""}`;
}

/**
 * 取址结果 LRU 缓存。
 */
export class ResolveCache {
    private readonly map = new Map<string, IResolveCacheEntry>();

    private readonly maxEntries: number;

    private ttlMs: number;

    /**
     * @param ttlMs TTL，默认 10min
     * @param maxEntries 上限，默认 200
     */
    public constructor(ttlMs = 10 * 60_000, maxEntries = 200) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
    }

    /**
     * 读缓存。过期项视为 miss 并删除。
     *
     * @param key 缓存 key
     * @param now 当前时间（单测注入）
     * @returns 命中结果（`fromCache: true`）或 null
     */
    public get(key: string, now = Date.now()): IResolveSuccess | null {
        const entry = this.map.get(key);
        if (!entry) {
            return null;
        }
        if (now - entry.storedAt >= this.ttlMs) {
            this.map.delete(key);
            return null;
        }
        this.map.delete(key);
        this.map.set(key, entry);
        return { ...entry.value, fromCache: true };
    }

    /**
     * 写缓存。
     *
     * @param key 缓存 key
     * @param value 结果
     * @param now 当前时间
     */
    public set(key: string, value: IResolveSuccess, now = Date.now()): void {
        if (this.map.has(key)) {
            this.map.delete(key);
        }
        this.map.set(key, { value: { ...value }, storedAt: now });
        while (this.map.size > this.maxEntries) {
            const oldest = this.map.keys().next();
            if (oldest.done) {
                break;
            }
            this.map.delete(oldest.value);
        }
    }

    /**
     * 单条失效（播放失败时调用，避免拿到坏 URL 反复重试）。
     *
     * @param key 缓存 key
     */
    public invalidate(key: string): void {
        this.map.delete(key);
    }

    /** 清空 */
    public clear(): void {
        this.map.clear();
    }

    /** 当前条数 */
    public size(): number {
        return this.map.size;
    }

    /** 当前 TTL */
    public getTtlMs(): number {
        return this.ttlMs;
    }

    /**
     * 改 TTL（单测把 TTL 调到 1ms 验过期用）。
     *
     * @param ttlMs 新 TTL
     */
    public setTtlMs(ttlMs: number): void {
        this.ttlMs = ttlMs;
    }
}

/** 全局解析缓存单例 */
const globalResolveCache = new ResolveCache();

/**
 * 取全局解析缓存。
 *
 * @returns 缓存
 */
export function getResolveCache(): ResolveCache {
    return globalResolveCache;
}

/**
 * 清空解析缓存（音源管理页「清空缓存」/ 单条重试 / 单测）。
 */
export function clearResolveCache(): void {
    globalResolveCache.clear();
}

/**
 * @file platform-http/main/rate-limit.ts
 * @description
 * **出网口的令牌桶限流**（F1 修复）。
 *
 * ## 为什么需要
 * 网易云搜索接口对「短时间大量同一 UA 的搜索」有明显风控（实测：一批 18 首跨平台匹配
 * 连续搜 wy → 后续正常请求也拿 `405`）。跨平台匹配、歌词搜索、搜索页这三个入口
 * 本质上在打**同一个** wy 搜索端点，各自限流等于没限流 —— 必须共用同一个桶。
 *
 * ## 口径
 * - 默认 **8 次 / 10s**，桶满即补；超限后进入 **30s 冷却**，冷却期内直接拒绝（不排队）；
 * - 拒绝时抛 {@link RateLimitError}（message 含 `rateLimited`），调用方据此
 *   **不写负缓存**、只延迟/跳过本轮（见 `resolve-orchestrator` 与 `cross-match`）。
 *
 * ## 位置
 * 限流发生在 `platformRequest` 的出口处（`rateLimitKey` 显式声明才生效），
 * 不污染无关请求；单测注入 `request` 替身时不会走到这里。
 */

/** 令牌桶配置 */
export interface ITokenBucketConfig {
    /** 桶容量（允许的突发次数） */
    capacity: number;
    /** 补满整桶所需窗口（毫秒） */
    windowMs: number;
    /** 超限后的冷却时长（毫秒） */
    cooldownMs: number;
}

/** 默认限流配置：8 次 / 10s，超限冷却 30s */
export const DEFAULT_RATE_LIMIT: Readonly<ITokenBucketConfig> = Object.freeze({
    capacity: 8,
    windowMs: 10_000,
    cooldownMs: 30_000,
});

/** 限流拒绝错误（调用方据此跳过本轮，不写负缓存） */
export class RateLimitError extends Error {
    public readonly code = "RATE_LIMITED";

    /** 建议等待毫秒（冷却剩余） */
    public readonly retryAfterMs: number;

    public readonly key: string;

    constructor(key: string, retryAfterMs: number) {
        super(`网易云搜索限流（${key}）：冷却中，${Math.max(0, retryAfterMs)}ms 后可重试（rateLimited）`);
        this.name = "RateLimitError";
        this.key = key;
        this.retryAfterMs = Math.max(0, retryAfterMs);
    }
}

/** 单次获取结果 */
export interface IAcquireResult {
    ok: boolean;
    /** 允许时 = 剩余令牌；拒绝时 = 0 */
    remaining: number;
    /** 拒绝时 = 冷却剩余毫秒 */
    retryAfterMs?: number;
}

/**
 * 令牌桶。
 *
 * 时间源可注入（单测用假时钟），实现是**惰性补充**：每次 acquire 时按经过时间补 token，
 * 不依赖定时器（主进程没有常驻 tick）。
 */
export class TokenBucket {
    private tokens: number;

    private lastRefillAt: number;

    private cooldownUntil = 0;

    private readonly config: ITokenBucketConfig;

    public constructor(config: Partial<ITokenBucketConfig> = {}, now = Date.now()) {
        this.config = { ...DEFAULT_RATE_LIMIT, ...config };
        this.tokens = this.config.capacity;
        this.lastRefillAt = now;
    }

    /**
     * 尝试取一个令牌。
     *
     * @param now 当前时间（单测注入）
     * @returns 是否允许 + 剩余信息
     */
    public tryAcquire(now = Date.now()): IAcquireResult {
        if (now < this.cooldownUntil) {
            return { ok: false, remaining: 0, retryAfterMs: this.cooldownUntil - now };
        }
        // 惰性补充：按窗口线性补满
        const elapsed = now - this.lastRefillAt;
        if (elapsed > 0) {
            const refill = (elapsed / this.config.windowMs) * this.config.capacity;
            this.tokens = Math.min(this.config.capacity, this.tokens + refill);
            this.lastRefillAt = now;
        }
        if (this.tokens < 1) {
            // 超限 → 进入冷却，期间直接拒绝（不排队，避免把播放拖住）
            this.cooldownUntil = now + this.config.cooldownMs;
            return { ok: false, remaining: 0, retryAfterMs: this.config.cooldownMs };
        }
        this.tokens -= 1;
        return { ok: true, remaining: this.tokens };
    }

    /** 冷却剩余（0 = 未冷却） */
    public cooldownRemaining(now = Date.now()): number {
        return Math.max(0, this.cooldownUntil - now);
    }

    /** 重置（单测 / 清缓存） */
    public reset(now = Date.now()): void {
        this.tokens = this.config.capacity;
        this.lastRefillAt = now;
        this.cooldownUntil = 0;
    }
}

/** key → 桶（进程级共享） */
const buckets = new Map<string, TokenBucket>();

/**
 * 取（或创建）某个 key 的令牌桶。
 *
 * @param key 限流键（如 `wy:search`）
 * @param config 自定义配置（仅首次创建时生效）
 * @returns 令牌桶
 */
export function getRateLimitBucket(key: string, config?: Partial<ITokenBucketConfig>): TokenBucket {
    let bucket = buckets.get(key);
    if (!bucket) {
        bucket = new TokenBucket(config);
        buckets.set(key, bucket);
    }
    return bucket;
}

/**
 * 获取一个令牌；超限抛 {@link RateLimitError}。
 *
 * @param key 限流键
 * @param now 当前时间
 */
export function acquireRateLimit(key: string, now = Date.now()): void {
    const result = getRateLimitBucket(key).tryAcquire(now);
    if (!result.ok) {
        throw new RateLimitError(key, result.retryAfterMs ?? 0);
    }
}

/** 当前冷却剩余（0 = 正常）；给调用方做「跳过 / 延迟」判断 */
export function rateLimitCooldownRemaining(key: string, now = Date.now()): number {
    return getRateLimitBucket(key).cooldownRemaining(now);
}

/** 重置全部桶（单测用） */
export function resetRateLimiters(): void {
    buckets.clear();
}
/**
 * @file common/cache-retry-guard.ts
 * @description
 * 「坏缓存 → 自动重取一次」的**会话内节流**（R1-4 回归修复）。
 *
 * ## 历史行为与问题
 * `track-player` 里原本是一个字符串 `cacheRetriedKey`：同一首歌唱过缓存失败重取之后，
 * 这个 key 就**永久粘住**直到进程重启。问题有两个：
 * 1. 用户手动点重试 / 重新点播同一首，仍然不会走「作废坏缓存再取」的路径；
 * 2. 缓存目录被外部改走、网络恢复等场景，用户只能重启应用。
 *
 * ## 现行为
 * 记录「上一次自动重取的时间」，冷却 {@link CACHE_RETRY_COOLDOWN_MS} 后允许再试；
 * 同时提供 `forgetCacheRetry` 供**手动重试 / 切档 / 重新点播**时立即复位。
 * 纯函数集中在这里，生产侧只维护一个 `Map<key, timestamp>`。
 */

/** 自动重取的最小间隔（毫秒） */
export const CACHE_RETRY_COOLDOWN_MS = 30_000;

/**
 * 现在是否允许对这首歌再做一次「坏缓存重取」。
 *
 * @param lastRetryAt 上次自动重取的时间戳（`undefined` = 从未重取过）
 * @param now 当前时间戳
 * @param cooldownMs 冷却窗口
 * @returns 是否允许
 */
export function shouldRetryCacheFailure(
    lastRetryAt: number | undefined,
    now: number,
    cooldownMs = CACHE_RETRY_COOLDOWN_MS,
): boolean {
    if (typeof lastRetryAt !== "number" || !Number.isFinite(lastRetryAt)) {
        return true;
    }
    return now - lastRetryAt >= cooldownMs;
}
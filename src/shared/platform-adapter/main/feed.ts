/**
 * @file platform-adapter/main/feed.ts
 * @description
 * 首页 feed（每日推荐 / 热歌 / 新歌）的**跨平台共用小工具**。
 *
 * 为什么单独一个文件而不是塞进 `types.ts`：
 * `types.ts` 是纯类型契约（编译后零运行时代码），把 `clampFeedLimit` 放进去会让它变成
 * 运行时模块，`import type` 的调用方就开始有隐式依赖了。
 *
 * 这里只放**与平台无关**的口径，平台各自的「哪一类能拿到」写在对应 adapter 里。
 */

import type { FeedKind } from "./types";

/**
 * feed 条数硬上限。
 *
 * 实测口径（三个平台一致，所以统一成常量）：
 * - wy 热歌/新歌榜单次返回 200 首、每日推荐固定 31 首 → 上层没必要要更多；
 * - tx `fcg_v8_toplist_cp` 的 `song_num` 实测最大 100（传更大值不生效）；
 * - kg `rank/song` 的 `pagesize` 实测最大 100（传更大值不生效）。
 */
export const FEED_LIMIT_MAX = 100;

/** 各 kind 的默认条数（首页一屏 30 张卡足够，热歌/新歌默认多给一些好看） */
export const FEED_DEFAULT_LIMIT: Record<FeedKind, number> = {
    daily: 30,
    hot: 50,
    new: 50,
};

/**
 * 把调用方传来的 `limit` 钳到 `[1, FEED_LIMIT_MAX]`。
 *
 * 设计取舍：**宽容而非报错**。`limit` 来自渲染进程，可能是 `undefined` / `NaN` /
 * 字符串 / 负数；为一个纯展示参数抛错会让首页整块挂掉，不如退回默认值。
 *
 * @param limit 原始条数（可能非法）
 * @param fallback 非法或缺失时用的默认值
 * @returns 钳制后的整数条数
 */
export function clampFeedLimit(
    limit: number | undefined | null,
    fallback = FEED_DEFAULT_LIMIT.hot,
): number {
    const raw = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : fallback;
    const safeFallback = Math.max(1, Math.min(Math.floor(fallback) || 1, FEED_LIMIT_MAX));
    if (!Number.isFinite(raw) || raw <= 0) {
        return safeFallback;
    }
    return Math.min(Math.max(raw, 1), FEED_LIMIT_MAX);
}

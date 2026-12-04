/**
 * @file renderer/core/home-feed/account-daily.ts
 * @description
 * 首页「每日推荐」的**账号个性化**取数：按已登录平台 + 配额分配取歌。
 *
 * ## 与 `loadFeed("daily")` 的分工
 *
 * - `loadFeed("daily")`：平台给**所有人**的公共推荐（wy 的 v3 匿名接口就是这种，
 *   两次调用前 10 首 id 完全相同）。**未登录时用它**，保证首页不是空的。
 * - 本模块：平台给**当前登录账号**的推荐。登录了几个平台就按份额取。
 *
 * 两者**不能混着用**：如果个性化取不到就偷偷用公共推荐顶上，用户会以为
 * 「我登录了但推荐跟以前一模一样」。所以这里的规则是「要么是个性化的，
 * 要么明确走 `fallback`（公共推荐）」，中间不留灰色地带。
 *
 * ## 配额（产品规则，见 `quota.ts`）
 *
 * 1 家 → 30 首全给它；2 家 → 15 + 15；3 家 → 10 + 10 + 10。
 *
 * ## 为什么「多取再分配」，而不是「按配额去请求」
 *
 * 平台的日推是**固定 30 首**，不给你按需取 12 首。如果按配额请求、再逐家截断，
 * 只要有一家当天只给 20 首，整张卡片就会缺斤少两（30 → 27）。
 *
 * 所以这里反着来：**每家都问满 30 首**，先按配额分配，某家不够就把它的
 * 剩余额度让给别家（别家手里有富余）。只有在所有平台加起来都不足时，
 * 卡片才会真的短 —— 那时候是真的没数据，不该编。
 */

import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSong } from "@shared/platform-adapter/main/types";
import { FEED_SIZE, mergeFeedResults, type FeedKind, type IFeedResult } from "./merge";
import type { FeedPlatform } from "./platforms";
import { resolvePlatformQuotas } from "./quota";

/** 账号日推结果（比 `IFeedResult` 多一个「个性化是否成立」的标记） */
export interface IAccountDailyResult extends IFeedResult {
    /**
     * 本次数据是不是**真的**账号个性化。
     *
     * `false` = 没有登录账号（或全部平台的凭证都失效了），`songs` 来自公共推荐。
     * 首页卡片用它决定副标题写「来自 网易云」还是「公共推荐（登录后个性化）」。
     */
    personalized: boolean;
}

/** 依赖注入（便于单测替换平台与账号来源） */
export interface IAccountDailyDeps {
    /** 当前已登录且**未过期**的平台（顺序即配额优先顺序） */
    getLoggedInPlatforms: () => Promise<FeedPlatform[]>;
    /** 单平台账号日推（失败应 reject，由调用方降级成空批次） */
    fetchAccountDaily: (platform: FeedPlatform, limit: number) => Promise<IMusic.IMusicItem[]>;
    /** 没有任何登录账号时的保底：走公共日推 */
    fallback: (size: number) => Promise<IFeedResult>;
}

/** 生产依赖 */
const defaultDeps: IAccountDailyDeps = {
    getLoggedInPlatforms: async () => {
        /**
         * 惰性 require：`@shared/platform-auth/renderer` 依赖 preload 桥，
         * 而本模块要被 node:test 直接 import 纯函数部分。顶层静态 import 会让
         * 「只想测配额分配」的测试进程直接炸在 `window is not defined`。
         */
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: PlatformAuth } = require("@shared/platform-auth/renderer") as {
            default: typeof import("@shared/platform-auth/renderer").default;
        };
        const accounts = await PlatformAuth.getAccounts();
        return accounts
            .filter((account) => account.status === "loggedIn")
            .map((account) => account.platform)
            .filter((platform) => ALLOWED.includes(platform as FeedPlatform)) as FeedPlatform[];
    },
    fetchAccountDaily: async (platform, limit) =>
        (await PlatformAdapter.getAccountDailyRecommend(platform, limit)) as IRemoteSong[],
    fallback: async (size) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { loadFeed } = require("./index") as typeof import("./index");
        return loadFeed("daily", size);
    },
};

/**
 * 账号日推只支持这几家（`FeedPlatform` 里 `kg` 暂无账号体系，先排除）。
 *
 * 与 `ACCOUNT_PLATFORMS`（wy / tx）不同：这里多留了 `kg` 的位置 —— 酷狗登录
 * 一旦落地，往这个数组加 `kg` 就能生效，不用改上层逻辑。
 */
const ALLOWED: readonly FeedPlatform[] = ["wy", "tx", "kg"];

/**
 * 按配额从各平台的结果里挑歌，并把它们**交错**排开。
 *
 * 纯函数，无网络无副作用，单测覆盖（`__tests__/account-daily.test.ts`）。
 *
 * 分配两轮：
 * 1. 每家先拿 `min(配额, 实际条数)`；
 * 2. 还有缺口时，从**有富余**的平台按顺序补（富余 = 实际条数 > 已拿条数）。
 *
 * 差额补位是必要的：平台日推固定 30 首，但账号冷启动/版权变动时可能只给十几首，
 * 不补位的话用户看到的是「每日推荐 23 首」这种没头没尾的数字。
 *
 * @param quotas 配额（顺序即补位优先顺序）
 * @param batches 各平台返回的原始列表（可能与 quotas 顺序一致，也可能缺项）
 * @param size 目标总数
 * @returns 交错后的歌曲列表（长度 ≤ size）
 */
export function allocateAccountDaily(
    quotas: ReadonlyArray<{ platform: FeedPlatform; count: number }>,
    batches: ReadonlyArray<{ platform: FeedPlatform; songs: IMusic.IMusicItem[] }>,
    size: number = FEED_SIZE,
): IMusic.IMusicItem[] {
    const limit = Math.max(0, Math.floor(size));
    if (!quotas.length || limit === 0) {
        return [];
    }

    const byPlatform = new Map<FeedPlatform, IMusic.IMusicItem[]>();
    for (const batch of batches ?? []) {
        if (batch?.platform) {
            byPlatform.set(batch.platform, Array.isArray(batch.songs) ? batch.songs : []);
        }
    }

    /** 每家已取的条数（游标），两轮分配共用 */
    const taken = new Map<FeedPlatform, number>();
    const picked = new Map<FeedPlatform, IMusic.IMusicItem[]>();

    /** 第一轮：按配额取 */
    let total = 0;
    for (const quota of quotas) {
        const songs = byPlatform.get(quota.platform) ?? [];
        const want = Math.max(0, Math.min(quota.count, songs.length, limit - total));
        if (want > 0) {
            picked.set(quota.platform, songs.slice(0, want));
            taken.set(quota.platform, want);
            total += want;
        }
    }

    /** 第二轮：补位（谁的额度没用满，就把缺口给还有富余的平台） */
    let deficit = limit - total;
    if (deficit > 0) {
        for (const quota of quotas) {
            if (deficit <= 0) {
                break;
            }
            const songs = byPlatform.get(quota.platform) ?? [];
            const used = taken.get(quota.platform) ?? 0;
            const spare = songs.length - used;
            if (spare <= 0) {
                continue;
            }
            const extra = Math.min(spare, deficit);
            const list = picked.get(quota.platform) ?? [];
            picked.set(quota.platform, list.concat(songs.slice(used, used + extra)));
            taken.set(quota.platform, used + extra);
            deficit -= extra;
        }
    }

    /** 交错：保证列表开头不会全是同一家的歌 */
    const batchesForMerge = quotas
        .map((quota) => ({ platform: quota.platform, songs: picked.get(quota.platform) ?? [] }))
        .filter((batch) => batch.songs.length > 0);

    return mergeFeedResults("daily", batchesForMerge, limit).songs;
}

/**
 * 加载首页「每日推荐」。
 *
 * - 没有已登录平台 → 直接走 `fallback`（公共日推），`personalized: false`；
 * - 有登录平台但全部返回空 → 同样走 `fallback`，但 **`personalized: false`**：
 *   凭证可能刚过期，这时给用户一份公共推荐比给一张空卡片好，
 *   而卡片副标题会说明「公共推荐」，不会骗人。
 * - 正常 → 按配额合并，`personalized: true`。
 *
 * @param size 目标条数
 * @param deps 依赖（默认走真实平台）
 * @returns 账号日推结果
 */
export async function loadAccountDaily(
    size: number = FEED_SIZE,
    deps: IAccountDailyDeps = defaultDeps,
): Promise<IAccountDailyResult> {
    const limit = Math.max(0, Math.floor(size));

    let platforms: FeedPlatform[] = [];
    try {
        platforms = (await deps.getLoggedInPlatforms()) ?? [];
    } catch (error) {
        console.warn("[home-feed] 读取登录账号失败，按未登录处理", error);
        platforms = [];
    }

    if (!platforms.length) {
        const result = await deps.fallback(limit);
        return { ...result, personalized: false };
    }

    /**
     * 每家都问满 `limit`（不是问配额）：见文件头「多取再分配」的说明。
     * `allSettled` 而不是 `all`：一家挂了不该让整张卡片空掉。
     */
    const settled = await Promise.allSettled(
        platforms.map(async (platform) => ({
            platform,
            songs: ((await deps.fetchAccountDaily(platform, limit)) ??
                []) as IMusic.IMusicItem[],
        })),
    );

    const batches = settled
        .filter(
            (item): item is PromiseFulfilledResult<{ platform: FeedPlatform; songs: IMusic.IMusicItem[] }> =>
                item.status === "fulfilled",
        )
        .map((item) => item.value);

    const quotas = resolvePlatformQuotas(platforms, limit);
    const songs = allocateAccountDaily(quotas, batches, limit);

    if (!songs.length) {
        const result = await deps.fallback(limit);
        return { ...result, personalized: false };
    }

    return {
        kind: "daily" as FeedKind,
        songs,
        platforms: Array.from(new Set(songs.map((song) => song.platform).filter(Boolean))) as FeedPlatform[],
        fallback: false,
        personalized: true,
    };
}

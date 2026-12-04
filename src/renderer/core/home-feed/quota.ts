/**
 * @file renderer/core/home-feed/quota.ts
 * @description
 * 首页「每日推荐」的**按平台配额分配**（纯函数，零网络、零渲染）。
 *
 * ## 为什么要配额，而不是「谁先回来谁多占」
 *
 * 登录多个平台后，各家都会给 30 首日推。如果把三批直接 interleave 再截断到 30，
 * 结果会被**响应最快的平台**主导（而且各批长度不等时，靠后的平台可能一首都不剩）。
 * 用户要的是明确的份额：登录几家就均分，一家独大是不可接受的。
 *
 * ## 份额规则（产品明确指定）
 *
 * | 已登录平台数 | 30 首的分配 |
 * | --- | --- |
 * | 1 | 30（全给它） |
 * | 2 | 15 + 15 |
 * | 3 | 10 + 10 + 10 |
 *
 * ⚠️ 产品原话是「三个平台各 30%」。30% × 3 = 90%，缺 10% —— 已跟产品确认：
 * **按均分归一化**（33/33/33 → 30 首正好 10+10+10）。所以这里实现的是
 * `floor/ceil` 均分，而不是字面的 30%。**不要**改回「各取 30% 向下取整再丢余量」，
 * 那会让卡片显示 27 首这种不整的数字。
 *
 * ## 余数怎么分
 *
 * 除不尽时（比如 31 首分给 3 家）多出来的名额给**靠前**的平台：
 * `ceil` 依次分配，保证 `sum(quota) === total` 且 `max - min <= 1`。
 * 「靠前」= 传入数组的顺序 = 调用方按固定优先级（wy / tx / kg）排好的顺序，
 * 所以同一组输入必得同一组输出，不会因为对象遍历顺序不同而抖动。
 */

/** 一条配额：从哪个平台取几首 */
export interface IPlatformQuota<T extends string = string> {
    platform: T;
    count: number;
}

/**
 * 把 `total` 首按平台数量均分。
 *
 * @param platforms 已登录平台（**顺序即优先顺序**，决定余数给谁）
 * @param total 总条数（通常 `FEED_SIZE` = 30）
 * @returns 每条配额；`platforms` 为空或 `total <= 0` 时返回空数组
 *
 * @example
 * resolvePlatformQuotas(["wy"], 30)             // [{ wy, 30 }]
 * resolvePlatformQuotas(["wy", "tx"], 30)       // [{ wy, 15 }, { tx, 15 }]
 * resolvePlatformQuotas(["wy", "tx", "kg"], 30) // [{ wy, 10 }, { tx, 10 }, { kg, 10 }]
 */
export function resolvePlatformQuotas<T extends string>(
    platforms: readonly T[],
    total: number,
): Array<IPlatformQuota<T>> {
    const safeTotal = Number.isFinite(total) ? Math.floor(total) : 0;
    const list = (platforms ?? []).filter(Boolean);

    if (list.length === 0 || safeTotal <= 0) {
        return [];
    }
    if (list.length === 1) {
        return [{ platform: list[0], count: safeTotal }];
    }

    /**
     * 先给每家 `floor`，再把剩下的 `remainder` 个名额按顺序补在**前面**几家上。
     *
     * 用 `floor + 余数` 而不是「逐家 ceil」：后者在 `total < platforms.length` 时
     * 会算出总和大于 total 的配额（比如 2 首要分给 3 家），截断逻辑就会失效。
     */
    const base = Math.floor(safeTotal / list.length);
    const remainder = safeTotal - base * list.length;

    return list.map((platform, index) => ({
        platform,
        count: base + (index < remainder ? 1 : 0),
    }));
}

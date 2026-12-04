/**
 * @file common/quality-guard.ts
 * @description
 * `currentQuality` 的**语义护栏**（E27 回归修复）。
 *
 * ## 为什么需要
 * `currentQuality` 在产品里表示「用户选择的四档」：`low / standard / high / super`。
 * 它会被持久化到 `userPreference`，并作为**播放缓存的键**（`platform:songId:quality`）使用。
 *
 * 历史实现曾把「脚本实际返回的原生档位」（`128k / 320k / flac / master` 等）写回
 * `currentQuality`，带来两个连锁问题：
 * 1. 界面上四档选择器拿到的值不在四档内，选中态错乱；
 * 2. 缓存键从「用户档位」变成「原生档位」，之后同档位取址读不到旧缓存，
 *    还会把不同语义的条目混在同一个索引里。
 *
 * 本文件只放**纯函数**，方便在 Node（`node:test`）里直接断言；
 * 生产写入点（`track-player` 的 `setup` / `setCurrentQuality`、`media-source` 的缓存读）
 * 都从这里取判据，避免两处口径再次分叉。
 */

/** 用户可选的四档（顺序即从低到高，不含任何原生档位） */
export const USER_QUALITY_TIERS: readonly IMusic.IQualityKey[] = ["low", "standard", "high", "super"];

/**
 * 判断一个值是否是合法的用户四档。
 *
 * @param value 任意值
 * @returns 是否是四档之一
 */
export function isUserQuality(value: unknown): value is IMusic.IQualityKey {
    return typeof value === "string" && (USER_QUALITY_TIERS as readonly string[]).includes(value);
}

/**
 * 把持久化读到的档位清洗成合法四档。
 *
 * 非法值（例如历史遗留的 `flac` / `master` / 空串 / `undefined`）一律回落 `fallback`；
 * `fallback` 本身非法时再兜底 `standard` —— 保证返回值**永远**是四档之一，
 * 否则清洗函数自己就成了新的污染源。
 *
 * @param value 持久化值
 * @param fallback `playMusic.defaultQuality`
 * @returns 合法的用户四档
 */
export function sanitizeUserQuality(
    value: unknown,
    fallback: unknown,
): IMusic.IQualityKey {
    if (isUserQuality(value)) {
        return value;
    }
    if (isUserQuality(fallback)) {
        return fallback;
    }
    return "standard";
}

/**
 * 决定一次**自动播放**（切下一首 / 连播）该用哪一档（R4 切档延续）。
 *
 * 优先级：显式请求的档位 → 用户当前档位（`currentQuality`）→ 配置默认档位。
 *
 * ## 为什么需要它
 * 以前 `fetchMediaSource` 在没传 `quality` 时直接用 `playMusic.defaultQuality`，
 * 用户在播放页手动切到「无损」后，**下一首又回到默认档位** —— 表现为「切档只管一首」。
 * 现在自动播放延续 `currentQuality`，手动切档只影响用户主动选的那一档。
 *
 * @param intended 本次调用显式要求的四档（手动切档 / setup 恢复）
 * @param current 当前生效的用户四档
 * @param defaultQuality 配置默认档位
 * @returns 合法的用户四档
 */
export function resolvePlaybackQuality(
    intended: unknown,
    current: unknown,
    defaultQuality: unknown,
): IMusic.IQualityKey {
    if (isUserQuality(intended)) {
        return intended;
    }
    if (isUserQuality(current)) {
        return current;
    }
    return sanitizeUserQuality(defaultQuality, "standard");
}
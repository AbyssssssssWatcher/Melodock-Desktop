/**
 * @file renderer/core/media-source/next-tier-probe.ts
 * @description
 * 「切歌时自动探测下一首全部档位」的开关（R8）。
 *
 * ## 为什么默认关
 * 全档位探测会串行对下一首的每个档位各发一次请求（`tier-probe` 每档间隔 120ms），
 * 用户实际只想按脚本声明的档位选一次；预热换来的收益远小于它抢走的源配额。
 * R8 起默认关闭，**函数与实现保留**（`tier-probe.ts`），需要时可把开关打开。
 */

/** 自动全档位探测开关：R8 默认关闭 */
export const AUTO_TIER_PROBE_ENABLED = false;

/**
 * 默认探测实现：**动态 import**，开关关闭时连 `tier-probe`/`singleton` 都不加载。
 *
 * 这样纯单测导入本模块时不会牵出 Electron 渲染层的 `window` 依赖。
 *
 * @param item 下一首
 */
function probeNextTierByDefault(item: IMusic.IMusicItem): void {
    void import("./tier-probe").then((mod) => mod.probeTiersForSong(item));
}

/**
 * 视开关决定是否自动探测下一首。
 *
 * 抽成函数是为了让单测能注入 spy，「关闭时不调用」可以被直接断言，
 * 而不是靠读源码猜。
 *
 * @param next 下一首（可为空）
 * @param probe 探测实现（单测注入）
 * @param enabled 开关（默认读模块常量）
 */
export function maybeProbeNextTier(
    next: IMusic.IMusicItem | null | undefined,
    probe: (item: IMusic.IMusicItem) => void = probeNextTierByDefault,
    enabled: boolean = AUTO_TIER_PROBE_ENABLED,
): void {
    if (!enabled || !next) {
        return;
    }
    probe(next);
}
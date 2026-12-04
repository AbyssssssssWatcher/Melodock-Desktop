/**
 * @file renderer/core/media-source/tier-probe.ts
 * @description
 * 「这首歌到底能拿到哪几档音质」的可用性探测。
 *
 * ## 为什么必须真的去请求
 * 音源脚本声明的 `qualities` 只是**作者声称支持**，不代表这首歌唱片公司给了版权。
 * 之前弹窗直接列声明档位，用户看到「母带」却播不出来，会以为是软件扣着不让用。
 * 唯一可靠的做法是拿这首歌真的去要一次，拿到可播放地址才算「有」。
 *
 * ## 三个约束
 * 1. **不能污染播放状态**：探测走 `probeMode`，不写 `currentResolveMeta`、不落失败库、不弹 Toast；
 * 2. **不能打死音源**：探测天然会去试拿不到的档位，`probeMode` 下不计熔断；
 * 3. **同一首歌只探一次**：结果缓存到会话结束，弹窗反复开关不重复打源服务器。
 */
import MediaSourceService from "./singleton";
import { QUALITY_TIERS, describeMeasuredQuality, type IQualityTier } from "@/common/quality-meta";

/** 单档探测状态 */
export type TierProbeStatus = "pending" | "ok" | "fail";

/** songKey → 各档状态 */
const cache = new Map<string, Record<string, TierProbeStatus>>();

/** songKey → 在飞探测（同曲并发只跑一次） */
const inflight = new Map<string, Promise<void>>();

/**
 * songKey → 每一档**实际成功的原生 key**。
 *
 * 探测时「高品」会先试 `320k`、失败再试 `192k`；如果只记住「这档可用」，
 * 用户点击时又拿 `natives[0]`（320k）去请求，就会「菜单说有、点了却失败」。
 * 所以把探测成功的那一个 key 记下来，点击时优先用它。
 */
const resolvedNative = new Map<string, Record<string, string>>();

/**
 * 歌曲的稳定键（换源不算换歌）。
 *
 * @param item 歌曲
 * @returns `平台:id`
 */
export function songKeyOf(item?: IMusic.IMusicItem | null): string {
    if (!item?.platform || !item?.id) {
        return "";
    }
    return `${item.platform}:${item.id}`;
}

/**
 * 取已缓存的探测结果。
 *
 * @param key 歌曲键
 * @returns 结果；没探过返回 null
 */
export function getCachedTierProbe(key: string): Record<string, TierProbeStatus> | null {
    return key ? (cache.get(key) ?? null) : null;
}

/**
 * 探测一首歌各档位的可用性。
 *
 * 每档内部按 `natives` 顺序试（例如「无损」先试 `flac`，不行再试 `flac24bit`），
 * 任一命中即算该档可用；全部失败记为不可用。
 *
 * @param item 歌曲
 * @param onUpdate 每次有档位出结果时回调（用于逐行刷新状态）
 * @param tiers 要探测的档位（默认 5 个实体档位，不含「未知」）
 */
export async function probeTiersForSong(
    item: IMusic.IMusicItem | null | undefined,
    onUpdate?: (status: Record<string, TierProbeStatus>) => void,
    tiers: readonly IQualityTier[] = QUALITY_TIERS.filter((tier) => tier.request),
    preferredSourceId?: string,
): Promise<void> {
    const key = songKeyOf(item);
    if (!item || !key) {
        return;
    }

    const cached = cache.get(key) ?? {};

    /** 已经探过的档位不重复打源（同一首歌反复开菜单不该发请求） */
    const pendingTiers = tiers.filter((tier) => !cached[tier.key]);
    if (pendingTiers.length === 0) {
        onUpdate?.({ ...cached });
        return;
    }

    const running = inflight.get(key);
    if (running) {
        await running;
        onUpdate?.({ ...(cache.get(key) ?? {}) });
        return;
    }

    /** 先整体置为「探测中」，UI 立刻能画出来 */
    const status: Record<string, TierProbeStatus> = { ...cached };
    for (const tier of pendingTiers) {
        status[tier.key] = "pending";
    }
    cache.set(key, status);
    onUpdate?.({ ...status });

    const task = (async () => {
        /**
         * **串行探测**（一次一个）。
         *
         * 并行发 5 个请求给同一个第三方源，很容易触发 403/限流 ——
         * 一旦被限流，紧接着的用户切档也会失败，看起来就是「之后所有档都切不动」。
         * 慢一点没关系，菜单是后台跑的。
         */
        for (const tier of pendingTiers) {
            await (async () => {
                for (const native of tier.natives) {
                    try {
                        const result = await MediaSourceService.fetch(item, tier.request!, {
                            exactNative: native,
                            probeMode: true,
                            preferredSourceId,
                        });
                        if (!result?.mediaSource?.url) {
                            continue;
                        }
                        /**
                         * **要了高档位 ≠ 真给了高档位**。
                         *
                         * 脚本可能把 hires 请求翻译成一个 16/44.1 的地址，
                         * 只判「有 URL」会把这一档也列出来，用户点了听着没区别。
                         * 所以拿容器头实测结果反查档位，比目标档低就算没拿到。
                         */
                        if (result.measured) {
                            const measuredTier = describeMeasuredQuality(result.measured).tier;
                            if (measuredTier.rank < tier.rank) {
                                continue;
                            }
                        }
                        status[tier.key] = "ok";
                        const bucket = resolvedNative.get(key) ?? {};
                        bucket[tier.key] = native;
                        resolvedNative.set(key, bucket);
                        onUpdate?.({ ...status });
                        return;
                    } catch {
                        // 该原生档位拿不到，继续试下一个候选
                    }
                }
                status[tier.key] = "fail";
                onUpdate?.({ ...status });
            })();
            // 留一点间隔，别把源当压测对象
            await new Promise((resolve) => setTimeout(resolve, 120));
        }
    })();

    inflight.set(key, task);
    try {
        await task;
    } finally {
        inflight.delete(key);
    }
}

/**
 * 取某一档实际探测成功的原生 key。
 *
 * @param songKey 歌曲键
 * @param tierKey 档位 key
 * @returns 原生 key；没探过返回 undefined
 */
export function getProbedNative(songKey: string, tierKey: string): string | undefined {
    return resolvedNative.get(songKey)?.[tierKey];
}

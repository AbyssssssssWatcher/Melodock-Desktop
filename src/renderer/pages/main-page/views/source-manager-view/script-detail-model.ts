/**
 * @file renderer/pages/main-page/views/source-manager-view/script-detail-model.ts
 * @description
 * 音源详情页（P6a）的**纯逻辑模型**：把「脚本声明的源」与 P2 的运行统计
 * （`get-source-stats` 的 `Record<string, IStatSummary>`）整理成「每平台一行」。
 *
 * 这里不碰 React / IPC / DOM，Node 里可直接单测。
 *
 * ## 统计 key 的口径（沿用 P2，不改数据层）
 *
 * `source-stats` 的 key 是 **源维度**：`source:<sourceId>@<platform>`
 * （见 `shared/source-stats/main/index.ts` 的 `makeSourceStatKey`）。
 * 而 `sourceId` 的约定是 `${scriptId}::${sourceKey}`（`types/source.d.ts:26`）。
 * 因此按脚本聚合**不需要前缀扫描**：直接对脚本的每个源拼出 exact key 查询即可；
 * 这样也不会把「同名 sourceKey 的其它脚本」的样本算进来。
 *
 * 一个脚本理论上可能有多个源声明同一个平台（当前没有，但类型允许），
 * 这时按平台合并：请求/成功数相加、成功率 = 成功/请求、平均延迟按成功样本加权
 * （与 P2 的 `IStatSummary` 口径一致：平均延迟只统计成功样本）。
 *
 * ## 平台 key 归一（与引擎同口径）
 *
 * 分组的平台 key 一律取 `canonicalPlatformKey(sourceKey)`（`qs → qishui`、
 * `netease → wy` …），因为引擎侧 `source.platform` 与统计 key 用的都是归一值。
 * `sourceId` 不归一：它仍是 `${scriptId}::${原始 sourceKey}`，脚本按自己的 key 路由。
 */
import { DEFAULT_MIN_SAMPLES, type IStatSummary } from "@shared/source-routing/rank";
import { canonicalPlatformKey } from "@/common/platform-alias";

/** 原生音质档位从高到低的展示顺序（与 P5 卡片旧口径一致） */
export const NATIVE_QUALITY_ORDER: readonly string[] = [
    "jymaster",
    "master",
    "atmos_plus",
    "atmos",
    "hires",
    "flac24bit",
    "flac",
    "320k",
    "192k",
    "128k",
];

/**
 * 源统计 key（与 P2 `makeSourceStatKey` 同口径）。
 *
 * 刻意在本模块重写而不 import `source-stats/main`：渲染层只需要这一个纯字符串规则，
 * 引入整个 store 模块既不必要，也会把「主进程模块」拖进渲染层打包图。
 *
 * @param sourceId 源 id
 * @param platform 平台 key
 */
export function sourceStatKey(sourceId: string, platform: string): string {
    return `source:${sourceId}@${platform}`;
}

/** 音质档位排序 + 去重（不认识的档位按原顺序追加到末尾） */
export function sortQualities(qualities: readonly string[] | undefined | null): string[] {
    const seen = new Set<string>();
    const known: string[] = [];
    const unknown: string[] = [];
    for (const raw of Array.isArray(qualities) ? qualities : []) {
        const quality = String(raw ?? "").trim();
        if (!quality || seen.has(quality)) {
            continue;
        }
        seen.add(quality);
        if (NATIVE_QUALITY_ORDER.includes(quality)) {
            known.push(quality);
        } else {
            unknown.push(quality);
        }
    }
    known.sort((left, right) => NATIVE_QUALITY_ORDER.indexOf(left) - NATIVE_QUALITY_ORDER.indexOf(right));
    return [...known, ...unknown];
}

/** 把多个 `IStatSummary` 合并成平台级摘要（无样本 → 全 0、`sampled:false`） */
export function mergeStatSummaries(
    summaries: ReadonlyArray<IStatSummary | undefined>,
): IStatSummary {
    let requests = 0;
    let successes = 0;
    /** 成功样本的「延迟 × 成功数」加权和 */
    let latencyWeighted = 0;
    /** 参与延迟加权的成功样本数 */
    let latencySamples = 0;

    for (const summary of summaries) {
        if (!summary) {
            continue;
        }
        const itemRequests = Math.max(0, Math.floor(Number(summary.requests) || 0));
        const itemSuccessesRaw = Math.max(0, Math.floor(Number(summary.successes) || 0));
        const itemSuccesses = Math.min(itemRequests, itemSuccessesRaw);
        requests += itemRequests;
        successes += itemSuccesses;

        const latency = Number(summary.avgLatencyMs);
        if (itemSuccesses > 0 && Number.isFinite(latency) && latency >= 0) {
            // P2 的平均延迟只对成功样本求均值，所以这里用成功数加权还原总耗时
            latencyWeighted += latency * itemSuccesses;
            latencySamples += itemSuccesses;
        }
    }

    const successRate = requests > 0 ? successes / requests : 0;
    const avgLatencyMs = latencySamples > 0 ? latencyWeighted / latencySamples : 0;
    return {
        requests,
        successes,
        successRate,
        avgLatencyMs,
        sampled: requests > 0 && requests >= DEFAULT_MIN_SAMPLES,
    };
}

/** 「每平台一行」的展示模型 */
export interface IScriptDetailRow {
    /** 平台 key（`canonicalPlatformKey(sourceKey)`，如 `qs → qishui`） */
    platform: string;
    /** 该平台下的源 id（通常 1 个；开关会逐个写入） */
    sourceIds: string[];
    /** 合并后的声明档位（已按品级排序、去重） */
    qualities: string[];
    /** 该平台是否仍有启用的源（组内任一启用即为 true） */
    enabled: boolean;
    /** 合并后的统计摘要（恒有值；无样本时 requests=0） */
    stat: IStatSummary;
}

/**
 * 把脚本的源整理成「每平台一行」。
 *
 * - 行的顺序 = 源在脚本里的声明顺序（首次出现的平台在前），与 P5 卡片稳定性一致；
 * - 统计按 exact key 取，不会误算其它脚本的样本；
 * - 同一平台多个源时启用状态取「任一启用」，开关关闭时会把该组所有源一起关闭。
 *
 * @param sources 脚本声明的源（`script.sources`）
 * @param stats `get-source-stats` 返回的 `{key: IStatSummary}`（缺省视为空）
 */
export function buildScriptDetailRows(
    sources: readonly ISource.IScriptSource[],
    stats: Record<string, IStatSummary> | undefined | null,
): IScriptDetailRow[] {
    const safeStats = stats && typeof stats === "object" ? stats : {};
    const groups = new Map<
        string,
        { sourceIds: string[]; qualities: string[]; enabled: boolean }
    >();

    for (const source of Array.isArray(sources) ? sources : []) {
        /**
         * 平台 key 归一（与引擎 / 统计同口径）：脚本把汽水声明成 `qs` 时，行必须
         * 并到 `qishui` 上 —— 引擎的统计 key 也是 `source:<sourceId>@qishui`，
         * 若这里用原始 `qs`，既会多出一张错平台行，也永远查不到自己的统计。
         * `sourceId` 保持原样（`${scriptId}::qs`，脚本内部按自己的 key 路由）。
         */
        const platform = canonicalPlatformKey(source?.sourceKey ?? "") || "unknown";
        const sourceId = String(source?.sourceId ?? "").trim();
        const group =
            groups.get(platform) ?? { sourceIds: [], qualities: [], enabled: false };
        if (sourceId) {
            group.sourceIds.push(sourceId);
        }
        group.qualities.push(...(Array.isArray(source?.qualities) ? source.qualities : []));
        group.enabled = group.enabled || source?.enabled !== false;
        groups.set(platform, group);
    }

    return [...groups.entries()].map(([platform, group]) => {
        const summaries = group.sourceIds.map((sourceId) => safeStats[sourceStatKey(sourceId, platform)]);
        return {
            platform,
            sourceIds: group.sourceIds,
            qualities: sortQualities(group.qualities),
            enabled: group.enabled,
            stat: mergeStatSummaries(summaries),
        };
    });
}

/**
 * 成功率的展示值。
 *
 * **样本不足（`sampled:false`，即最近请求 < 3 次）时返回 null**，由 UI 显示
 * 「样本不足」——避免 0% 这种会误导用户以为「这个源完全不可用」的数字。
 *
 * @param stat 统计摘要
 */
export function successRateText(stat: IStatSummary | undefined | null): string | null {
    if (!stat || !stat.sampled) {
        return null;
    }
    return `${Math.round(stat.successRate * 1000) / 10}%`;
}

/** 平均延迟展示值（样本不足返回 null；只展示 P2 已按成功样本算好的均值） */
export function avgLatencyText(stat: IStatSummary | undefined | null): string | null {
    if (!stat || !stat.sampled) {
        return null;
    }
    return `${Math.round(stat.avgLatencyMs)} ms`;
}

/** 成功率数值（0–1）——只用于测试/调试，UI 走 {@link successRateText} */
export function successRateOf(stat: IStatSummary | undefined | null): number {
    if (!stat || !stat.sampled) {
        return 0;
    }
    return stat.successRate;
}
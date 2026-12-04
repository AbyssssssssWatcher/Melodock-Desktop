/**
 * @file shared/source-stats/summary.ts
 * @description
 * 「源 / 平台」统计的**共享派生纯函数**（**无 IO / 无 electron / 无 React**）。
 *
 * 为什么单独一个模块：
 * - 主进程 `SourceStatsStore.getPlatformSummaries()` 与渲染层
 *   `routing-model.splitRoutingStats()` 必须产出**同一份**平台摘要
 *   （音源管理与平台路由 V2 约束 2 / 计划 §5.2），否则「界面显示的顺序」
 *   与「实际取址顺序」会漂移；
 * - `parseSourceStatKey` 原先在主进程与渲染层各写了一份同构实现，
 *   收敛到这里后两边共用同一份规则。
 *
 * ## 平台摘要口径（约束 2）
 * `platformSummary(p)` = 「平台 `p` 下**成功率最高**的那个源」的摘要：
 * 1. `successRate` 降序；
 * 2. 平局：`avgLatencyMs` 升序；
 * 3. 再平局：`requests` 降序（样本多者更可信）；
 * 4. 再平局：`sourceId` 字典序升序（保证结果确定、可测）。
 *
 * `platform:<platform>` key 是平台级「混算」样本（诊断 / 兼容用），
 * **不参与**平台排序，本模块也完全不消费它。
 */

import type { IStatSummary } from "../source-routing/rank";

/** 源维度统计 key 前缀（与 `./main/index.ts` 的 `makeSourceStatKey` 同口径） */
const SOURCE_STAT_PREFIX = "source:";

/**
 * 解析源维度统计 key。
 *
 * `sourceId` 里若含 `@`，按**最后一个** `@` 切分（平台 key 不含 `@`）。
 *
 * @param key 形如 `source:s1::wy@wy`
 * @returns `{ sourceId, platform }`；非源 key / 畸形 key 返回 null
 */
export function parseSourceStatKey(key: string): { sourceId: string; platform: string } | null {
    if (typeof key !== "string" || !key.startsWith(SOURCE_STAT_PREFIX)) {
        return null;
    }
    const rest = key.slice(SOURCE_STAT_PREFIX.length);
    const at = rest.lastIndexOf("@");
    if (at <= 0 || at >= rest.length - 1) {
        return null;
    }
    return { sourceId: rest.slice(0, at), platform: rest.slice(at + 1) };
}

/** 平台分组内的一个候选源 */
interface IPlatformCandidate {
    sourceId: string;
    summary: IStatSummary;
}

/** 把外部传入（可能来自 IPC / 旧文件）的数值字段收敛成有限非负数 */
function safeNumber(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** 复制并规整一份摘要（不修改入参对象，也不把入参引用透传给调用方） */
function normalizeSummary(raw: IStatSummary): IStatSummary {
    return {
        requests: safeNumber(raw.requests),
        successes: safeNumber(raw.successes),
        successRate: safeNumber(raw.successRate),
        avgLatencyMs: safeNumber(raw.avgLatencyMs),
        sampled: raw.sampled === true,
    };
}

/**
 * 候选 `candidate` 是否优于当前最优 `current`。
 *
 * 顺序：成功率降 → 平均延迟升 → 样本数降 → sourceId 字典序升。
 * `sourceId` 是源 id（`${scriptId}::${sourceKey}`），字符串比较在 JS 里是确定性的。
 */
function isBetterCandidate(candidate: IPlatformCandidate, current: IPlatformCandidate): boolean {
    const left = candidate.summary;
    const right = current.summary;
    if (left.successRate !== right.successRate) {
        return left.successRate > right.successRate;
    }
    if (left.avgLatencyMs !== right.avgLatencyMs) {
        return left.avgLatencyMs < right.avgLatencyMs;
    }
    if (left.requests !== right.requests) {
        return left.requests > right.requests;
    }
    return candidate.sourceId < current.sourceId;
}

/**
 * 从「统计 key → 摘要」派生出「平台 → best-source 摘要」。
 *
 * 只消费 `source:<sourceId>@<platform>` 前缀的 key；`platform:` 等其它 key 一律忽略
 * （因此无任何源样本的平台**不会**产出条目，调用方应按「无样本」处理）。
 *
 * 纯函数：不读全局、不写外部状态、不抛错（脏数据按无数据处理）。
 *
 * @param statsByKey 统计 key → {@link IStatSummary}（主进程为 `getSummaries()`，
 *                   渲染层为 `get-source-stats` 的原始返回值）
 * @returns 平台 key → best-source 摘要（浅拷贝，调用方可以随意改）
 */
export function derivePlatformSummariesFromSourceKeys(
    statsByKey: Record<string, IStatSummary> | null | undefined,
): Record<string, IStatSummary> {
    const out: Record<string, IStatSummary> = {};
    if (!statsByKey || typeof statsByKey !== "object") {
        return out;
    }

    const bestByPlatform = new Map<string, IPlatformCandidate>();
    for (const [key, value] of Object.entries(statsByKey)) {
        if (!value || typeof value !== "object") {
            continue;
        }
        const parsed = parseSourceStatKey(key);
        if (!parsed) {
            continue;
        }
        const candidate: IPlatformCandidate = {
            sourceId: parsed.sourceId,
            summary: normalizeSummary(value),
        };
        const current = bestByPlatform.get(parsed.platform);
        if (!current || isBetterCandidate(candidate, current)) {
            bestByPlatform.set(parsed.platform, candidate);
        }
    }

    for (const [platform, candidate] of bestByPlatform) {
        out[platform] = { ...candidate.summary };
    }
    return out;
}
/**
 * @file shared/source-routing/rank.ts
 * @description
 * 音源 / 平台取址顺序排序引擎（纯函数，**无 IO / 无 React / 无 electron 依赖**）。
 *
 * 设计来源：`docs/SOURCE-ROUTING-DESIGN.md` §4.3。
 * 主进程真正取址与渲染层管理页的即时预览**共用同一份算法**，避免「界面顺序」和
 * 「实际取址顺序」两套实现漂移。
 *
 * ## 排序键（写死口径，改动必须同步 §4.3 与本文件单测）
 *
 * | mode | 优先级（从高到低） |
 * | --- | --- |
 * | `auto_success` | `successRate` 降序 → `avgLatencyMs` 升序 → 随机平局 → `baselineOrder` 升序 → `id` |
 * | `auto_latency` | `avgLatencyMs` 升序 → `successRate` 降序 → 随机平局 → `baselineOrder` 升序 → `id` |
 * | `manual`       | `manualOrder` 中出现的按数组序在前；其余按 `baselineOrder` 追加到末尾 |
 * | 全部模式 | 最后再以 `id` 字典序兜底，保证**任意输入都有确定性全序**（平局不乱） |
 *
 * 注：`requests`（样本数）**不参与排序**，仅用于判断是否「已采样」与展示。
 *
 * ## 随机平局（`rng`，可选入参）
 *
 * 两种自动模式在「成功率 / 延迟」都相等时，用 `randomTieBreak` 打破平局，避免排在前面的源长期霸占请求。
 * - 调用方可在入参传 `rng: () => number`（返回 `[0,1)`）；**排序前**为每个条目预计算一次
 *   `randomTieBreak = rng()`，同一 entry 只取一次，保证一次排序内比较稳定（不会因比较器反复取值而抖动）。
 * - **不传 `rng` 时** `randomTieBreak` 恒为 `0` → 平局退回 `baselineOrder` 升序 → `id` 的旧确定性行为；
 *   现有调用方与单测因此不受影响。实际取址层显式传 `Math.random`，UI 预览不传（稳定展示）。
 *
 * ## 样本不足（`requests < minSamples`，默认 3）
 *
 * 视为「最差权重」：`successRate = -1`、`avgLatencyMs = +∞`。
 * 由此得到两个必须成立的性质：
 * 1. **全部不足**（新装 / 冷启动）→ 所有项权重相同 → 由 `randomTieBreak`（若有）再 `baselineOrder` 决定；未传 `rng` 时即纯基线；
 * 2. **部分不足**（老用户新增了一个源）→ 已采样项恒在前，新增项恒落末尾，不会「一装上就抢第一位」。
 *
 * 未采样组**内部**平局同样先按 `randomTieBreak`（若有），再按 `baselineOrder` → `id`。
 *
 * ## 平均延迟
 *
 * `avgLatencyMs` **只统计成功样本**（失败含 10s 超时，混入均值会污染）。因此：
 * - 已采样且 `successes > 0` → 采用传入的 `avgLatencyMs`；
 * - 已采样但 `successes === 0`（全失败）→ 无有效延迟，按 `+∞`（最慢，且被 `successRate=0` 继续惩罚）；
 * - 未采样 → `+∞`。
 *
 * 本文件**不得依赖任何具体平台名**：全部以调用方传入的 `sourceId` / 平台 key 指称。
 */

/**
 * 排序模式。
 * - `auto_success`：按成功率自动排序（默认）；
 * - `auto_latency`：按平均延迟自动排序；
 * - `manual`：按用户手动顺序。
 */
export type RoutingMode = "auto_success" | "auto_latency" | "manual";

/**
 * 派生统计摘要（UI 展示与排序共用，不持久化）。
 *
 * `successRate` 取值 0–1；`avgLatencyMs` 仅对成功样本求均值；`sampled` 表示
 * `requests >= MIN_SAMPLES`（默认 3）。
 */
export interface IStatSummary {
    /** 样本数（≤100） */
    requests: number;
    /** 成功样本数（ok=1） */
    successes: number;
    /** 成功率 0–1（requests=0 → 0，UI 显示「样本不足」） */
    successRate: number;
    /** 仅对成功样本求均值（无成功样本时的值无意义，排序会当作最慢处理） */
    avgLatencyMs: number;
    /** requests >= MIN_SAMPLES(3) */
    sampled: boolean;
}

/** 参与自动排名的默认最小样本数 */
export const DEFAULT_MIN_SAMPLES = 3;

/** 缺失 / 非法 baselineOrder 时使用的大值，保证「新项追加到末尾」 */
const MISSING_BASELINE_ORDER = Number.MAX_SAFE_INTEGER;

/** 单个源的排序输入 */
export interface ISourceRankItem {
    sourceId: string;
    /** 静态基线顺序（越小越靠前），对应旧 `sourceMeta.order` */
    baselineOrder: number;
}

/** `rankSources` 入参 */
export interface IRankSourcesInput {
    sources: Array<ISourceRankItem>;
    mode: RoutingMode;
    /** 手动模式下的顺序；不在数组里的 item 追加到末尾 */
    manualOrder: string[];
    /** key = sourceId 的统计摘要；缺失视为无样本 */
    stats: Record<string, IStatSummary>;
    /** 最小样本阈值，默认 {@link DEFAULT_MIN_SAMPLES} */
    minSamples?: number;
    /**
     * 可选随机源，返回 `[0,1)`。传入时排序前为每个条目预计算一次 `randomTieBreak`，
     * 用于「成功率/延迟全等」时的随机平局；不传则平局退回 `baselineOrder`（旧行为）。
     */
    rng?: () => number;
}

/** `rankPlatforms` 入参 */
export interface IRankPlatformsInput {
    /** 待排序的平台 key 集合（输出只含这里的项） */
    platforms: string[];
    /** 迁移来的基线顺序（如 UNIVERSAL_POOL），未列入的平台追加到末尾 */
    baselineOrder: string[];
    mode: RoutingMode;
    /** 手动模式下的顺序；不在数组里的平台追加到末尾 */
    manualOrder: string[];
    /** key = 平台 key 的统计摘要；缺失视为无样本 */
    stats: Record<string, IStatSummary>;
    /** 最小样本阈值，默认 {@link DEFAULT_MIN_SAMPLES} */
    minSamples?: number;
    /**
     * 可选随机源，返回 `[0,1)`。传入时排序前为每个条目预计算一次 `randomTieBreak`，
     * 用于「成功率/延迟全等」时的随机平局；不传则平局退回 `baselineOrder`（旧行为）。
     */
    rng?: () => number;
}

/** 类型守卫：是否合法 {@link RoutingMode} */
export function isRoutingMode(value: unknown): value is RoutingMode {
    return value === "auto_success" || value === "auto_latency" || value === "manual";
}

/** 归一化排序模式：非法 / 缺省一律回退 `auto_success`（与默认值一致，不抛错） */
export function normalizeRoutingMode(value: unknown): RoutingMode {
    return isRoutingMode(value) ? value : "auto_success";
}

/** 内部可比较项（已把「样本不足」折算为最差权重） */
interface IComparableEntry {
    id: string;
    baselineOrder: number;
    sampled: boolean;
    /** 已采样为真实 0–1；未采样为 -1（最差） */
    successRate: number;
    /** 已采样且成功样本>0 为真实值；否则 +∞（最慢） */
    avgLatencyMs: number;
    /**
     * 随机平局键：传入 `rng` 时在排序前预计算一次（同一 entry 只取一次）；
     * 未传 `rng` 时恒为 0，退化为「baselineOrder → id」的旧确定性行为。
     */
    randomTieBreak: number;
}

function toFiniteNumber(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clamp01(value: number): number {
    if (value < 0) {
        return 0;
    }
    if (value > 1) {
        return 1;
    }
    return value;
}

function normalizeMinSamples(value: unknown): number {
    const n = toFiniteNumber(value);
    if (n === null || n < 0) {
        return DEFAULT_MIN_SAMPLES;
    }
    // 0 等价于 1：`requests === 0` 永远不算已采样（见需求 4）
    return Math.max(1, Math.floor(n));
}

function normalizeBaselineOrder(value: unknown): number {
    const n = toFiniteNumber(value);
    return n === null ? MISSING_BASELINE_ORDER : n;
}

/**
 * 归一化单条统计摘要。任何缺失 / 非法字段都退化为「无样本」，不抛错。
 * `sampled` 一律由 `requests >= minSamples` 现算（不轻信传入的 sampled 字段）。
 */
function normalizeStat(
    stats: Record<string, IStatSummary> | undefined,
    key: string,
    minSamples: number,
): { requests: number; successes: number; successRate: number; avgLatencyMs: number; sampled: boolean } {
    const raw = stats ? stats[key] : undefined;

    const rawRequests = toFiniteNumber(raw?.requests);
    const requests = rawRequests !== null ? Math.max(0, Math.floor(rawRequests)) : 0;

    const rawSuccesses = toFiniteNumber(raw?.successes);
    let successes = rawSuccesses !== null ? Math.max(0, Math.floor(rawSuccesses)) : 0;
    if (successes > requests) {
        successes = requests;
    }

    // 成功率：有请求数就用 successes/requests（口径唯一，防两处漂移）；
    // 无请求数时退回传入值（仅当有限），否则 0。
    let successRate: number;
    if (requests > 0) {
        successRate = successes / requests;
    } else {
        const rawRate = toFiniteNumber(raw?.successRate);
        successRate = rawRate !== null ? clamp01(rawRate) : 0;
    }

    const sampled = requests >= minSamples && requests > 0;

    // 平均延迟只对「已采样且有成功样本」有意义；其余按最慢（+∞）。
    let avgLatencyMs: number;
    const rawLatency = toFiniteNumber(raw?.avgLatencyMs);
    if (sampled && successes > 0 && rawLatency !== null) {
        avgLatencyMs = rawLatency < 0 ? 0 : rawLatency;
    } else {
        avgLatencyMs = Number.POSITIVE_INFINITY;
    }

    return { requests, successes, successRate, avgLatencyMs, sampled };
}

function buildEntry(
    id: string,
    baselineOrder: number,
    stats: Record<string, IStatSummary> | undefined,
    minSamples: number,
): IComparableEntry {
    const stat = normalizeStat(stats, id, minSamples);
    if (!stat.sampled) {
        // 样本不足：视为最差权重，仅在 baselineOrder（及随机平局）上参与比较
        return {
            id,
            baselineOrder,
            sampled: false,
            successRate: -1,
            avgLatencyMs: Number.POSITIVE_INFINITY,
            randomTieBreak: 0,
        };
    }
    return {
        id,
        baselineOrder,
        sampled: true,
        successRate: stat.successRate,
        avgLatencyMs: stat.avgLatencyMs,
        randomTieBreak: 0,
    };
}

/** 按 code unit 比较 id，保证与区域设置无关的确定性 */
function compareId(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

/** 平均延迟升序，`+∞` 视为最慢；相等返回 0 交给后续键 */
function compareLatencyAsc(a: IComparableEntry, b: IComparableEntry): number {
    const la = a.avgLatencyMs;
    const lb = b.avgLatencyMs;
    if (la === lb) {
        return 0;
    }
    if (la === Number.POSITIVE_INFINITY) {
        return 1;
    }
    if (lb === Number.POSITIVE_INFINITY) {
        return -1;
    }
    return la - lb;
}

/** baselineOrder 升序 → id 字典序，作为最终确定性兜底 */
function compareBaseline(a: IComparableEntry, b: IComparableEntry): number {
    return a.baselineOrder - b.baselineOrder || compareId(a.id, b.id);
}

/**
 * 随机平局键升序。未传 `rng` 时所有条目恒为 0 → 返回 0，交给 `compareBaseline` 兜底
 * （即退化为旧的「baselineOrder → id」确定性行为）。
 */
function compareRandomTieBreak(a: IComparableEntry, b: IComparableEntry): number {
    return a.randomTieBreak - b.randomTieBreak;
}

/** `auto_success`：成功率降序 → 平均延迟升序 → 随机平局 → baselineOrder 升序 → id */
function compareAutoSuccess(a: IComparableEntry, b: IComparableEntry): number {
    return (
        b.successRate - a.successRate ||
        compareLatencyAsc(a, b) ||
        compareRandomTieBreak(a, b) ||
        compareBaseline(a, b)
    );
}

/** `auto_latency`：平均延迟升序 → 成功率降序 → 随机平局 → baselineOrder 升序 → id */
function compareAutoLatency(a: IComparableEntry, b: IComparableEntry): number {
    return (
        compareLatencyAsc(a, b) ||
        b.successRate - a.successRate ||
        compareRandomTieBreak(a, b) ||
        compareBaseline(a, b)
    );
}

/** 去重（同一 id 只保留首次出现），保持输入顺序 */
function dedupeById(entries: IComparableEntry[]): IComparableEntry[] {
    const seen = new Set<string>();
    const out: IComparableEntry[] = [];
    for (const entry of entries) {
        if (seen.has(entry.id)) {
            continue;
        }
        seen.add(entry.id);
        out.push(entry);
    }
    return out;
}

/**
 * `manual`：`manualOrder` 中出现的按数组序在前；未出现的按 baselineOrder 追加到末尾。
 * `manualOrder` 里的未知 id（不在待排序集合中）一律忽略。
 */
function sortManual(entries: IComparableEntry[], manualOrder: string[] | undefined): string[] {
    const orderIndex = new Map<string, number>();
    if (Array.isArray(manualOrder)) {
        for (let i = 0; i < manualOrder.length; i += 1) {
            const id = manualOrder[i];
            if (typeof id === "string" && !orderIndex.has(id)) {
                orderIndex.set(id, i);
            }
        }
    }

    const inManual: IComparableEntry[] = [];
    const rest: IComparableEntry[] = [];
    for (const entry of entries) {
        if (orderIndex.has(entry.id)) {
            inManual.push(entry);
        } else {
            rest.push(entry);
        }
    }

    inManual.sort((a, b) => (orderIndex.get(a.id) as number) - (orderIndex.get(b.id) as number));
    rest.sort(compareBaseline);

    return [...inManual, ...rest].map((entry) => entry.id);
}

function rankEntries(
    entries: IComparableEntry[],
    mode: RoutingMode,
    manualOrder: string[] | undefined,
    rng?: () => number,
): string[] {
    const unique = dedupeById(entries);
    const normalizedMode = normalizeRoutingMode(mode);

    if (normalizedMode === "manual") {
        return sortManual(unique, manualOrder);
    }

    // 排序前为每个 entry 预计算一次随机平局键（同一 entry 只取一次，避免比较器内反复取值）。
    // 未传 rng（或返回非法值）→ 0，退化为「baselineOrder → id」的旧确定性行为。
    if (typeof rng === "function") {
        for (const entry of unique) {
            const value = rng();
            entry.randomTieBreak = typeof value === "number" && Number.isFinite(value) ? value : 0;
        }
    }

    const comparator = normalizedMode === "auto_latency" ? compareAutoLatency : compareAutoSuccess;
    return unique
        .slice()
        .sort(comparator)
        .map((entry) => entry.id);
}

/**
 * 源排序：返回排好序的 `sourceId` 数组。
 *
 * @example
 * rankSources({ sources: [{ sourceId: "a", baselineOrder: 0 }], mode: "auto_success", manualOrder: [], stats: {} })
 * // ["a"]
 */
export function rankSources(input: IRankSourcesInput): string[] {
    const minSamples = normalizeMinSamples(input?.minSamples);
    const sources = Array.isArray(input?.sources) ? input.sources : [];
    const entries = sources
        .filter((item): item is ISourceRankItem => !!item && typeof item.sourceId === "string")
        .map((item) => buildEntry(item.sourceId, normalizeBaselineOrder(item.baselineOrder), input?.stats, minSamples));
    return rankEntries(entries, input?.mode, input?.manualOrder, input?.rng);
}

/**
 * 平台排序：返回排好序的平台 key 数组（**不含**「自身平台强制前置」，那是编排层职责）。
 *
 * `platforms` 中未在 `baselineOrder` 里出现的平台，按追加顺序（`baselineOrder=+∞`）落到末尾。
 */
export function rankPlatforms(input: IRankPlatformsInput): string[] {
    const minSamples = normalizeMinSamples(input?.minSamples);
    const platforms = Array.isArray(input?.platforms) ? input.platforms : [];

    const baselineIndex = new Map<string, number>();
    if (Array.isArray(input?.baselineOrder)) {
        for (let i = 0; i < input.baselineOrder.length; i += 1) {
            const id = input.baselineOrder[i];
            if (typeof id === "string" && !baselineIndex.has(id)) {
                baselineIndex.set(id, i);
            }
        }
    }

    const entries = platforms
        .filter((platform): platform is string => typeof platform === "string")
        .map((platform) => {
            const index = baselineIndex.get(platform);
            return buildEntry(
                platform,
                index === undefined ? MISSING_BASELINE_ORDER : index,
                input?.stats,
                minSamples,
            );
        });

    return rankEntries(entries, input?.mode, input?.manualOrder, input?.rng);
}

/**
 * @file shared/source-stats/main/index.ts
 * @description
 * 落雪取址「源 / 平台」运行统计的纯逻辑内核（**无 IO / 无 electron / 无 React**）。
 *
 * 设计来源：`docs/SOURCE-ROUTING-DESIGN.md` §4.2。
 *
 * ## 为什么单独一个模块
 * - 取址发生在**主进程**（`resolve-orchestrator`），渲染层只能经 IPC 读聚合结果；
 * - 统计是高频写（每首歌每次请求一条），**绝不能**塞进 `config.json`
 *   （`AppConfig.setConfig` 会广播到渲染层，触发无谓重渲染 / IPC 风暴，见 §4.2）；
 * - 也不能进备份白名单（属于设备本地运行指标），所以落在独立文件
 *   `userData/source-stats.json`，由 `./io.ts` 负责 electron 装配。
 *
 * ## 数据结构（落盘）
 * ```jsonc
 * {
 *   "version": 1,
 *   "updatedAt": 1730000000000,
 *   "keys": {
 *     "source:<sourceId>@<platform>": [[t, ok, ms], ...],
 *     "platform:<platform>": [[t, ok, ms], ...]
 *   }
 * }
 * ```
 * 每个样本是紧凑三元组 `[t, ok, ms]`（`ok: 0|1`）。每 key 最多 {@link MAX_SAMPLES_PER_KEY}
 * 条（环形，超出丢最旧），总 key 数最多 {@link MAX_KEYS}（按最后样本时间淘汰最久未更新）。
 *
 * ## 派生 `IStatSummary`（**不落盘**，UI / 排序引擎现算）
 * `avgLatencyMs` **只统计成功样本** —— 失败里含 10s 超时，混进均值会让「爱超时的源」
 * 看起来比实际更慢，而这本应由成功率惩罚。
 */
import {
    DEFAULT_MIN_SAMPLES,
    type IStatSummary,
} from "../../source-routing/rank";
import { derivePlatformSummariesFromSourceKeys, parseSourceStatKey } from "../summary";

/** 落盘结构版本（当前恒为 1） */
export const SOURCE_STATS_VERSION = 1;

/**
 * 每个 key 最多保留的样本条数（= 「最近 10 次请求」）。
 *
 * 口径来自「音源管理与平台路由 V2」约束 1：窗口从 100 收紧到 10，
 * 让统计更快反映**当前**状态（脚本升级 / 平台风控变化后不必等上百次才扭转）。
 * 旧文件里最多 100 条样本，`load()` 与本文件的 `appendSample()` 都按该常量裁剪，
 * 升级后首次载入即收敛到最新 10 条，**不需要迁移脚本**。
 */
export const MAX_SAMPLES_PER_KEY = 10;

/** 总 key 数上限（约 60 源 + 10 平台 + 余量），超出按最后样本时间淘汰 */
export const MAX_KEYS = 200;

/** 默认写盘去抖（毫秒） */
export const DEFAULT_STATS_DEBOUNCE_MS = 3000;

/** 单个样本三元组 `[t, ok, ms]` */
export type StatSample = [t: number, ok: 0 | 1, ms: number];

/** 落盘文件结构 */
export interface ISourceStatsFile {
    version: 1;
    updatedAt: number;
    keys: Record<string, StatSample[]>;
}

/** 一次统计采集输入（一次「真实源请求」= 一条样本，同时进 source 与 platform 两个 key） */
export interface ISourceStatRecordInput {
    /** 源 id（不含平台；平台维度由 `platform` 提供） */
    sourceId: string;
    /** 平台 key（`wy` / `tx` / ...） */
    platform: string;
    /** 是否成功 */
    ok: boolean;
    /** 本次耗时（毫秒，含失败 / 超时） */
    ms: number;
}

/** 存储依赖（装配层注入真实 fs；单测注入内存实现） */
export interface ISourceStatsDeps {
    /** 读取文件内容；不存在返回 null */
    read: () => string | null;
    /** 写入文件内容（应同步完成；异常由 store 捕获） */
    write: (text: string) => void;
    /** 当前时间（单测注入，默认 `Date.now`） */
    now?: () => number;
    /** 写盘去抖毫秒（默认 {@link DEFAULT_STATS_DEBOUNCE_MS}） */
    debounceMs?: number;
    /** 日志（可选；只用于「写盘失败」等，不影响主流程） */
    logger?: {
        warn?: (message: string, extra?: unknown) => void;
        error?: (message: string, extra?: unknown) => void;
    };
    /** 定时器实现（单测注入；默认 setTimeout / clearTimeout） */
    setTimeoutFn?: (fn: () => void, ms: number) => unknown;
    clearTimeoutFn?: (handle: unknown) => void;
}

/** 生成源维度 key：`source:<sourceId>@<platform>` */
export function makeSourceStatKey(sourceId: string, platform: string): string {
    return `source:${sourceId}@${platform}`;
}

/** 生成平台维度 key：`platform:<platform>` */
export function makePlatformStatKey(platform: string): string {
    return `platform:${platform}`;
}

/**
 * 解析源维度 key。sourceId 里若含 `@`，按**最后一个** `@` 切分（平台 key 不含 `@`）。
 *
 * 实现已收敛到 {@link ../summary.ts} 的同一份纯函数（主进程 / 渲染层共用，
 * 避免两处各写一份漂移）；此处 re-export 保持既有调用点（本文件与单测）不变。
 *
 * @param key 形如 `source:s1::wy@wy`
 * @returns `{ sourceId, platform }`；非源 key 返回 null
 */
export { parseSourceStatKey };

/** 规整单个样本（非法值丢弃，返回 null） */
function normalizeSample(raw: unknown): StatSample | null {
    if (!Array.isArray(raw) || raw.length < 3) {
        return null;
    }
    const t = Number(raw[0]);
    const okRaw = Number(raw[1]);
    const msRaw = Number(raw[2]);
    if (!Number.isFinite(t)) {
        return null;
    }
    const ok: 0 | 1 = okRaw === 1 ? 1 : 0;
    const ms = Number.isFinite(msRaw) && msRaw >= 0 ? msRaw : 0;
    return [t, ok, ms];
}

/**
 * 由样本数组派生 {@link IStatSummary}（不落盘）。
 *
 * - `requests` = 样本数（≤ {@link MAX_SAMPLES_PER_KEY}）；
 * - `successes` = `ok===1` 条数；
 * - `successRate` = successes / requests（requests=0 → 0）；
 * - `avgLatencyMs` **只对成功样本求均值**（无成功样本 → 0）；
 * - `sampled` = requests ≥ minSamples（默认 {@link DEFAULT_MIN_SAMPLES} = 3）。
 *
 * @param samples 样本数组（可空）
 * @param minSamples 最小样本阈值（默认 3）
 * @returns 聚合摘要
 */
export function summarizeSamples(
    samples: readonly StatSample[] | undefined,
    minSamples: number = DEFAULT_MIN_SAMPLES,
): IStatSummary {
    const list = Array.isArray(samples) ? samples : [];
    const requests = list.length;
    let successes = 0;
    let latencySum = 0;
    for (const sample of list) {
        if (!Array.isArray(sample)) {
            continue;
        }
        if (sample[1] === 1) {
            successes += 1;
            const ms = Number(sample[2]);
            if (Number.isFinite(ms) && ms >= 0) {
                latencySum += ms;
            }
        }
    }
    const successRate = requests > 0 ? successes / requests : 0;
    const avgLatencyMs = successes > 0 ? latencySum / successes : 0;
    const threshold = Number.isFinite(minSamples) && minSamples > 0 ? Math.floor(minSamples) : DEFAULT_MIN_SAMPLES;
    const sampled = requests >= threshold && requests > 0;
    return { requests, successes, successRate, avgLatencyMs, sampled };
}

/**
 * 冻结一份摘要对象（浅冻结即可，字段全是原始值）。
 *
 * 缓存里的摘要会被多个调用方共享，冻结后即使调用方拿到引用也改不动，
 * 从而保证「缓存命中 = 与重算结果一致」。
 */
function freezeSummary(summary: IStatSummary): IStatSummary {
    return Object.freeze({ ...summary });
}

/**
 * 摘要缓存（派生结果，不落盘）。
 *
 * 触发频率：每次取址都会经 `getPlatformRouteForOrchestrator`（一次）+
 * 每个平台 `applySourceRouting`（多次）读摘要；若每次都全表 `summarizeSamples`，
 * 一首歌就会扫几十遍。这里按「一次 `record` 到下一次读取之间最多重算一次」缓存。
 *
 * 失效：`record()` / `load()` / `clear()` 把整个缓存置 null。
 * 值对象在构建时 `Object.freeze`，各 getter 返回**浅拷贝的容器**，
 * 保证调用方（渲染层 / IPC）改不到缓存内部。
 */
interface ISummaryCache {
    /** key（`source:` / `platform:`）→ 摘要 */
    all: Record<string, IStatSummary>;
    /** sourceId → 摘要（供 `rankSources`） */
    sources: Record<string, IStatSummary>;
    /** platform → best-source 摘要（供 `rankPlatforms`） */
    platforms: Record<string, IStatSummary>;
}

/**
 * 统计存储（内存 + 去抖落盘）。
 *
 * 线程模型：只在主进程单实例使用（`./io.ts` 提供单例），无需加锁。
 */
export class SourceStatsStore {
    private readonly deps: ISourceStatsDeps;

    /** key → 样本环形数组 */
    private keys = new Map<string, StatSample[]>();

    /** 文件级最后更新时间 */
    private updatedAt = 0;

    /** 是否有未落盘的变更 */
    private dirty = false;

    /** 摘要缓存；null = 失效（下次读取时重算） */
    private summaryCache: ISummaryCache | null = null;

    /** 去抖定时器句柄 */
    private timer: unknown = null;

    private readonly now: () => number;

    private readonly debounceMs: number;

    private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;

    private readonly clearTimeoutFn: (handle: unknown) => void;

    public constructor(deps: ISourceStatsDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
        const debounce = Number(deps.debounceMs);
        this.debounceMs = Number.isFinite(debounce) && debounce >= 0 ? debounce : DEFAULT_STATS_DEBOUNCE_MS;
        this.setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
        this.clearTimeoutFn =
            deps.clearTimeoutFn ??
            ((handle) => {
                clearTimeout(handle as ReturnType<typeof setTimeout>);
            });
    }

    /**
     * 从持久化内容加载。坏数据一律忽略（不抛错），保证损坏文件不影响播放。
     */
    public load(): void {
        this.keys = new Map();
        this.updatedAt = 0;
        this.dirty = false;
        this.summaryCache = null;
        let raw: string | null = null;
        try {
            raw = this.deps.read();
        } catch (error) {
            this.deps.logger?.warn?.("source-stats: 读取失败，按空统计启动", error);
            return;
        }
        if (!raw) {
            return;
        }
        try {
            const parsed = JSON.parse(raw) as Partial<ISourceStatsFile> | null;
            const keys = parsed?.keys;
            if (keys && typeof keys === "object") {
                for (const [key, value] of Object.entries(keys)) {
                    if (typeof key !== "string" || !Array.isArray(value)) {
                        continue;
                    }
                    const samples: StatSample[] = [];
                    for (const item of value) {
                        const sample = normalizeSample(item);
                        if (sample) {
                            samples.push(sample);
                        }
                    }
                    if (samples.length > MAX_SAMPLES_PER_KEY) {
                        samples.splice(0, samples.length - MAX_SAMPLES_PER_KEY);
                    }
                    if (samples.length > 0) {
                        this.keys.set(key, samples);
                    }
                }
            }
            const updatedAt = Number(parsed?.updatedAt);
            this.updatedAt = Number.isFinite(updatedAt) ? updatedAt : 0;
            this.enforceKeyCap();
        } catch (error) {
            this.deps.logger?.warn?.("source-stats: 解析失败，按空统计启动", error);
            this.keys = new Map();
            this.updatedAt = 0;
        }
    }

    /**
     * 记录一次真实源请求样本。
     *
     * 同时写入 `source:<id>@<platform>` 与 `platform:<platform>` 两个 key。
     * **不抛错**（统计故障不得影响播放）。
     *
     * @param input 样本输入
     */
    public record(input: ISourceStatRecordInput): void {
        try {
            const sourceId = String(input?.sourceId ?? "").trim();
            const platform = String(input?.platform ?? "").trim();
            if (!sourceId || !platform) {
                return;
            }
            const t = this.now();
            const ok: 0 | 1 = input.ok ? 1 : 0;
            const ms = Number.isFinite(input.ms) && input.ms >= 0 ? input.ms : 0;
            const sample: StatSample = [t, ok, ms];
            this.appendSample(makeSourceStatKey(sourceId, platform), sample);
            this.appendSample(makePlatformStatKey(platform), sample);
            this.updatedAt = t;
            this.enforceKeyCap();
            this.dirty = true;
            this.summaryCache = null;
            this.scheduleFlush();
        } catch (error) {
            this.deps.logger?.warn?.("source-stats: 记录样本失败（已忽略）", error);
        }
    }

    /** 向指定 key 追加样本（保持每 key ≤ {@link MAX_SAMPLES_PER_KEY}） */
    private appendSample(key: string, sample: StatSample): void {
        let list = this.keys.get(key);
        if (!list) {
            list = [];
            this.keys.set(key, list);
        }
        list.push(sample);
        if (list.length > MAX_SAMPLES_PER_KEY) {
            list.splice(0, list.length - MAX_SAMPLES_PER_KEY);
        }
    }

    /** key 的最后样本时间（用于按「最久未更新」淘汰；无样本返回 0） */
    private lastSampleTime(key: string): number {
        const list = this.keys.get(key);
        if (!list || list.length === 0) {
            return 0;
        }
        return Number(list[list.length - 1]?.[0]) || 0;
    }

    /** 淘汰超过 {@link MAX_KEYS} 的最旧 key（按最后样本时间升序） */
    private enforceKeyCap(): void {
        if (this.keys.size <= MAX_KEYS) {
            return;
        }
        const entries = [...this.keys.keys()].map((key) => ({ key, t: this.lastSampleTime(key) }));
        entries.sort((left, right) => left.t - right.t || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
        let overflow = this.keys.size - MAX_KEYS;
        for (const entry of entries) {
            if (overflow <= 0) {
                break;
            }
            this.keys.delete(entry.key);
            overflow -= 1;
        }
    }

    /** 安排一次去抖落盘（已有定时器则复用） */
    private scheduleFlush(): void {
        if (this.timer !== null) {
            return;
        }
        this.timer = this.setTimeoutFn(() => {
            this.timer = null;
            this.flush();
        }, this.debounceMs);
    }

    /** 取消待执行定时器 */
    private cancelTimer(): void {
        if (this.timer !== null) {
            try {
                this.clearTimeoutFn(this.timer);
            } catch {
                /* 忽略 */
            }
            this.timer = null;
        }
    }

    /** 立即同步落盘（若有未落盘变更）。**不抛错**。 */
    public flush(): void {
        this.cancelTimer();
        if (!this.dirty) {
            return;
        }
        try {
            this.deps.write(JSON.stringify(this.buildFile()));
            this.dirty = false;
        } catch (error) {
            // 写失败保留 dirty（下次 play 再试），只记日志，不影响播放
            this.deps.logger?.error?.("source-stats: 写盘失败（下次重试）", error);
        }
    }

    /** 构造落盘对象（深拷贝样本，避免外部改动内部状态） */
    public buildFile(): ISourceStatsFile {
        const keys: Record<string, StatSample[]> = {};
        for (const [key, list] of this.keys) {
            keys[key] = list.map((sample) => [sample[0], sample[1], sample[2]] as StatSample);
        }
        return { version: SOURCE_STATS_VERSION, updatedAt: this.updatedAt, keys };
    }

    /** 清空全部统计并立即落盘 */
    public clear(): void {
        this.keys = new Map();
        this.summaryCache = null;
        this.updatedAt = this.now();
        this.dirty = true;
        this.flush();
    }

    /** 全部 key 的聚合摘要（IPC 给渲染层 / 通用展示） */
    public getSummaries(): Record<string, IStatSummary> {
        return { ...this.ensureSummaryCache().all };
    }

    /** 源维度摘要：`sourceId → IStatSummary`（供 `rankSources`） */
    public getSourceSummaries(): Record<string, IStatSummary> {
        return { ...this.ensureSummaryCache().sources };
    }

    /**
     * 平台维度摘要：`platform → IStatSummary`（供 `rankPlatforms`）。
     *
     * 口径 = 「该平台**成功率最高的脚本**的摘要」（音源管理与平台路由 V2 约束 2）：
     * 只遍历 `source:<id>@<platform>` 分组，由共享纯函数
     * {@link derivePlatformSummariesFromSourceKeys} 选出 best-source；
     * `platform:<platform>` key 仍继续写入（诊断 / 兼容），但**不参与平台排序**。
     */
    public getPlatformSummaries(): Record<string, IStatSummary> {
        return { ...this.ensureSummaryCache().platforms };
    }

    /**
     * 取摘要缓存；未命中（或被 `record` / `load` / `clear` 置空）时重算一次。
     *
     * 重算成本 O(#keys × MAX_SAMPLES_PER_KEY)，一首歌内多次 `applySourceRouting`
     * 共享同一份缓存，可接受（见计划 §5.3）。
     */
    private ensureSummaryCache(): ISummaryCache {
        const cached = this.summaryCache;
        if (cached) {
            return cached;
        }
        const all: Record<string, IStatSummary> = {};
        const sources: Record<string, IStatSummary> = {};
        for (const [key, list] of this.keys) {
            const summary = freezeSummary(summarizeSamples(list));
            all[key] = summary;
            const parsed = parseSourceStatKey(key);
            if (parsed) {
                // 与渲染层 `splitRoutingStats` 同口径：同一 sourceId 出现多平台时后者覆盖前者。
                sources[parsed.sourceId] = summary;
            }
        }
        const platforms: Record<string, IStatSummary> = {};
        const derived = derivePlatformSummariesFromSourceKeys(all);
        for (const [platform, summary] of Object.entries(derived)) {
            platforms[platform] = freezeSummary(summary);
        }
        const cache: ISummaryCache = { all, sources, platforms };
        this.summaryCache = cache;
        return cache;
    }

    /** 当前 key 数量（诊断 / 单测） */
    public getKeyCount(): number {
        return this.keys.size;
    }

    /** 释放：flush + 取消定时器 */
    public dispose(): void {
        this.flush();
        this.cancelTimer();
    }
}

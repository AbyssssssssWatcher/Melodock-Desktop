/**
 * @file lx-runtime/main/probe-cursor.ts
 * @description
 * 轮换探测游标（T4，计划 §3.4-E / §6）：**纯逻辑、内存态**。
 *
 * ## 为什么需要它
 * 取址是串行的（`平台 → 源 → 档位`），平台内顺序由路由 / 统计决定。
 * 一个从未被调用过的源没有样本，自动排序会把它当「最差」压在末尾 ——
 * 于是「没样本 → 排最后 → 永远没样本」，源永远拿不到公平采样机会。
 *
 * 这里用一个「最冷优先」的游标，每次真实请求后记一次调用（`noteAttempt`），
 * 下一次取址时把**最少被调用 / 最久没被调用**的源作为探测目标注入到候选首位，
 * 保证 N 个启用源在连续 N 次取址内都被调用至少一次。
 *
 * ## 为什么**不落盘**
 * 探测只是公平性调度，不是业务状态：重启后重新轮换完全可以接受；
 * 落盘只会带来写放大与迁移负担（计划 §6.1 已拍板内存态）。
 *
 * ## 边界
 * - 没有 IO、不依赖 electron / React，可在纯 Node 单测里直接跑；
 * - 关闭的源 / 平台**不会进入候选**（调用方负责过滤），所以「零请求」语义不变；
 * - 全部候选都达到 `minSamples` 后返回 `null`，进入稳态、不再产生额外请求。
 */

/** 探测候选：调用方传入「启用中且声明 musicUrl」的全部源（已拍平平台） */
export interface IProbeCandidate {
    /** 源稳定 id：`${scriptId}::${sourceKey}` */
    sourceId: string;
    /** 源所属平台（当前为声明的 `sourceKey`，别名归一后由调用方传入归一值） */
    platform: string;
}

/** `pickCold` 的可选参数 */
export interface IPickColdOptions {
    /**
     * 优先平台（通常是歌曲自身平台）。
     *
     * 先在该平台内挑最冷源，避免为首次探测额外付一次跨平台搜索；
     * 该平台全部达标（暖）时再退回全平台挑最冷。
     */
    preferPlatform?: string;
    /** 采样达标线：`attempts >= minSamples` 视为已充分采样，默认 {@link DEFAULT_MIN_SAMPLES} */
    minSamples?: number;
}

/**
 * 探测游标能力接口。
 *
 * 抽成接口是为了让 `LxRuntime` 的接线测试能注入 spy（只观察 `noteAttempt` 调用），
 * 不必真的构造取址流程。
 */
export interface IProbeCursor {
    /** 记一次**真实源请求**（成功 / 失败 / 超时都算） */
    noteAttempt(sourceId: string): void;
    /** 在候选里挑「最冷」的一个；全部充分采样时返回 null */
    pickCold(
        candidates: IProbeCandidate[],
        options?: IPickColdOptions,
    ): IProbeCandidate | null;
    /** 清空全部状态（单测 / 运行时重置用） */
    reset(): void;
}

/** 采样达标线：每个源至少被真实调用 3 次才算「暖」，之后不再注入探测 */
export const DEFAULT_MIN_SAMPLES = 3;

/** 游标内部状态：一个源的累计调用次数与最近一次调用序号 */
export interface IProbeEntry {
    /** 累计真实请求次数 */
    attempts: number;
    /** 最近一次调用时的全局序号（越大越新；0 = 从未调用） */
    lastAttemptSeq: number;
}

/**
 * 归一 `minSamples`：非法值回落到默认；负数按 0（= 永不注入）处理。
 *
 * @param raw 调用方传入值
 * @returns 非负整数
 */
function normalizeMinSamples(raw: number | undefined): number {
    const value = Number(raw);
    if (!Number.isFinite(value)) {
        return DEFAULT_MIN_SAMPLES;
    }
    return Math.max(0, Math.floor(value));
}

/**
 * 轮换探测游标。
 *
 * 状态只保留 `sourceId → { attempts, lastAttemptSeq }` 与一个单调递增序号，
 * 内存开销与源数量线性相关（几十个源 = 几十条记录）。
 */
export class ProbeCursor implements IProbeCursor {
    /** 源状态表 */
    private readonly entries = new Map<string, IProbeEntry>();

    /** 单调递增的调用序号（每次 `noteAttempt` +1） */
    private seq = 0;

    /**
     * 记一次真实源请求。
     *
     * 调用点只有一个：编排层 `onSourceStat`（`resolveSourceOnce` 的唯一出口），
     * 所以成功 / 失败 / 超时 / 跨平台未命中都不会漏记，也不会重复记。
     *
     * @param sourceId 源 id（空值直接忽略）
     */
    public noteAttempt(sourceId: string): void {
        const id = String(sourceId ?? "").trim();
        if (!id) {
            return;
        }
        const entry = this.entries.get(id) ?? { attempts: 0, lastAttemptSeq: 0 };
        entry.attempts += 1;
        this.seq += 1;
        entry.lastAttemptSeq = this.seq;
        this.entries.set(id, entry);
    }

    /**
     * 在候选里挑「最冷」的源。
     *
     * 选择规则（计划 §6.2）：
     * 1. `attempts` 升序 → `lastAttemptSeq` 升序（越久没被调用越靠前）；
     * 2. `preferPlatform` 存在且该平台内有**未达标**的冷源 → 优先返回它；
     * 3. 该平台全暖（或无候选）时退回全平台最冷；
     * 4. 最冷源仍 `attempts >= minSamples` → 返回 `null`（已充分采样，本轮不探测）；
     * 5. 平局按候选原顺序稳定打破（`Array#sort` 稳定 + 显式下标兜底），保证可测。
     *
     * @param candidates 候选（已由调用方过滤为「启用且声明 musicUrl」）
     * @param options 优先平台 / 达标线
     * @returns 探测目标；无需探测时 null
     */
    public pickCold(
        candidates: IProbeCandidate[],
        options: IPickColdOptions = {},
    ): IProbeCandidate | null {
        const list = Array.isArray(candidates) ? candidates.filter(isValidCandidate) : [];
        if (list.length === 0) {
            return null;
        }
        const minSamples = normalizeMinSamples(options.minSamples);
        const preferPlatform =
            typeof options.preferPlatform === "string" ? options.preferPlatform.trim() : "";

        // ① 优先平台：只在该平台内挑最冷（避免为采样额外付跨平台搜索）
        if (preferPlatform) {
            const samePlatform = list.filter((candidate) => candidate.platform === preferPlatform);
            const coldInPlatform = pickColdest(samePlatform, (sourceId) => this.stateOf(sourceId));
            if (coldInPlatform && this.stateOf(coldInPlatform.sourceId).attempts < minSamples) {
                return coldInPlatform;
            }
        }

        // ② 全平台最冷；③ 已达达标线 = 稳态，不再注入
        const coldest = pickColdest(list, (sourceId) => this.stateOf(sourceId));
        if (!coldest) {
            return null;
        }
        return this.stateOf(coldest.sourceId).attempts >= minSamples ? null : coldest;
    }

    /** 清空全部状态（序号也归零） */
    public reset(): void {
        this.entries.clear();
        this.seq = 0;
    }

    /**
     * 读取某源已记录的调用次数（诊断 / 单测用）。
     *
     * @param sourceId 源 id
     * @returns 次数（从未记录 = 0）
     */
    public getAttempts(sourceId: string): number {
        return this.entries.get(String(sourceId ?? "").trim())?.attempts ?? 0;
    }

    /**
     * 状态快照（只读副本，诊断 / 单测用）。
     *
     * @returns `sourceId → { attempts, lastAttemptSeq }`
     */
    public snapshot(): Record<string, IProbeEntry> {
        const result: Record<string, IProbeEntry> = {};
        for (const [sourceId, entry] of this.entries) {
            result[sourceId] = { ...entry };
        }
        return result;
    }

    /**
     * 读取某源状态；未记录时返回全零（**不是 undefined**，让排序逻辑无需判空）。
     *
     * @param sourceId 源 id
     * @returns 状态副本
     */
    private stateOf(sourceId: string): IProbeEntry {
        const entry = this.entries.get(sourceId);
        return entry ? { ...entry } : { attempts: 0, lastAttemptSeq: 0 };
    }
}

/**
 * 校验候选，过滤掉空 id / 空平台（脏数据不应参与探测，也不应抛错）。
 *
 * @param candidate 候选
 * @returns 是否合法
 */
function isValidCandidate(candidate: IProbeCandidate | null | undefined): candidate is IProbeCandidate {
    if (!candidate) {
        return false;
    }
    // 没有平台就无法把探测目标提升到某个平台的候选首位，按脏数据丢弃
    return (
        String(candidate.sourceId ?? "").trim().length > 0 &&
        String(candidate.platform ?? "").trim().length > 0
    );
}

/**
 * 在给定候选里挑「最冷」的一个（不判断达标线）。
 *
 * @param list 非空候选
 * @param stateOf 读状态
 * @returns 最冷候选；list 为空时 null
 */
function pickColdest(
    list: IProbeCandidate[],
    stateOf: (sourceId: string) => IProbeEntry,
): IProbeCandidate | null {
    if (list.length === 0) {
        return null;
    }
    let best: IProbeCandidate | null = null;
    let bestState: IProbeEntry | null = null;
    for (const candidate of list) {
        const state = stateOf(candidate.sourceId);
        if (!best || !bestState || isColder(state, bestState)) {
            best = candidate;
            bestState = state;
        }
    }
    return best;
}

/**
 * `left` 是否比 `right` 更冷：attempts 更少；attempts 相同则更久未被调用。
 *
 * 严格小于（而非 <=）保证平局保留**先出现**的候选 → 稳定、可测。
 *
 * @param left 左
 * @param right 右
 * @returns 左是否更冷
 */
function isColder(left: IProbeEntry, right: IProbeEntry): boolean {
    if (left.attempts !== right.attempts) {
        return left.attempts < right.attempts;
    }
    return left.lastAttemptSeq < right.lastAttemptSeq;
}
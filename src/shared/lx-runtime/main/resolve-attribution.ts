/**
 * @file lx-runtime/main/resolve-attribution.ts
 * @description
 * 取址归因的**内存运行日志**（R2 调度器）。
 *
 * ## 为什么单独开一份
 * 取址发生在主进程。写 `main.log` 会把磁盘日志刷满（每一首、每一档、每个源都是一条），
 * 而排障真正需要的是「最近 N 次取址分别卡在哪」—— 一份带上限的内存环形缓冲即可。
 * 设置页 / 诊断弹窗读 `getResolveAttributionLog()` 就能看到最近记录；重启即清空。
 *
 * ## 字段（与验收指标对齐）
 * `at / platform / sourceId / quality / elapsedMs / budgetMs / verdict`。
 * verdict 是**结果级归因**，不是单次 attempt 的九态：
 * - `ok`：拿到可用地址
 * - `budget`：整首总预算耗尽
 * - `noSource`：目标平台没有任何可用源（或自身平台没源）
 * - `breaker`：目标平台有源但全部熔断
 * - `noMatch`：跨平台匹配未命中 / 超时
 * - `probeFailed`：源给了地址但探测/播放不可用（含脚本报错、超时、空地址）
 */

/** 结果级归因 */
export type ResolveAttributionVerdict =
    | "ok"
    | "budget"
    | "noSource"
    | "breaker"
    | "noMatch"
    | "probeFailed";

/** 一条取址归因记录 */
export interface IResolveAttribution {
    /** 记录时间 */
    at: number;
    /** 最终（或最后一次尝试的）平台 */
    platform: string;
    /** 最终（或最后一次尝试的）源 id */
    sourceId: string;
    /** 最终实际原生档位 / 最后一次尝试的档位 */
    quality: string;
    /** 本次取址耗时 */
    elapsedMs: number;
    /** 本次取址的总预算 */
    budgetMs: number;
    /** 结果归因 */
    verdict: ResolveAttributionVerdict;
    /** 歌曲键 `platform:id`（便于按歌聚合） */
    songKey?: string;
    /** 探测请求标记（探测也记录，但可以据此过滤） */
    probe?: boolean;
}

/** 内存保留上限（最近 N 条） */
export const RESOLVE_ATTRIBUTION_LIMIT = 200;

/** 环形缓冲（时间正序：旧 → 新） */
const buffer: IResolveAttribution[] = [];

/**
 * 写一条归因（**只进内存**，不写 main.log）。
 *
 * @param entry 记录（`at` 缺省为当前时间）
 */
export function recordResolveAttribution(
    entry: Omit<IResolveAttribution, "at"> & { at?: number },
): void {
    buffer.push({ ...entry, at: entry.at ?? Date.now() });
    while (buffer.length > RESOLVE_ATTRIBUTION_LIMIT) {
        buffer.shift();
    }
}

/**
 * 取全部归因记录（副本，调用方改不到内部）。
 *
 * @returns 记录数组
 */
export function getResolveAttributionLog(): IResolveAttribution[] {
    return buffer.map((item) => ({ ...item }));
}

/**
 * 清空归因记录（单测 / 用户手动清日志）。
 */
export function clearResolveAttributionLog(): void {
    buffer.length = 0;
}
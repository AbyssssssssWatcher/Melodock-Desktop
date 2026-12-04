/**
 * @file renderer/core/music-sheet/sync/scheduler.ts
 * @description
 * 订阅歌单同步的**无定时器执行层**（纯逻辑 + 依赖注入：不 import store / Dexie / PlatformAdapter）。
 *
 * ## 为什么这里不再有 `setInterval`（改造背景）
 *
 * 原先这里是一个「每 60 秒一拍」的定时调度器。用户裁决改成**事件驱动**：
 * 只在「应用启动 / 打开歌单 / 点更新」时同步，同一歌单 1 分钟内最多一次网络请求。
 * 于是本文件的两块能力被拆开、各自留在最合适的位置：
 *
 * | 原能力 | 现在住在哪 |
 * | --- | --- |
 * | 定时器（`start` / `stop` / `tick` + 递归排拍） | **删除** —— 没有周期性任务了 |
 * | 退避策略（连续失败 `f` 次的延迟） | 本文件 `computeBackoffDelay`（纯函数），由 `throttle.ts` 使用 |
 * | 串行批次（启动时逐个同步） | 本文件 `runSerialBatch` |
 * | 单歌单互斥 / 节流窗口 | `throttle.ts`（窗口语义）与 `sync-gate.ts`（reason 分支） |
 *
 * ## 退避口径（连续失败 `f` 次）
 * | 上次结果 | 下次延迟 |
 * | --- | --- |
 * | `ok` | 正常间隔（窗口 = `windowMs`，失败计数清零） |
 * | `empty` | 固定 10 分钟（远端确实是空的，没必要一分钟后又打一遍） |
 * | `rateLimited` | `min(30 分钟, windowMs * 2^f)` |
 * | `authFailed` | 停摆（`nextAllowedAt = Infinity`），直到用户手动「更新」或重启应用 |
 * | `failed` / `unknown` | 正常间隔（网络抖动不该把歌单饿死） |
 *
 * 注意：`authFailed` 的停摆**只拦自动触发**（启动 / 打开），手动「更新」会绕开退避
 * —— 用户可能刚登录完账号，此时不让他点才是 bug（见 `sync-gate.ts` 的 `ignoreBackoff`）。
 *
 * ## 启动批次为什么是串行
 * 应用启动瞬间 N 个订阅一起发请求，是**平台风控最喜欢抓的形状**（同一 IP 同一时刻
 * 一堆列表接口）。所以启动同步严格串行，相邻两次之间留 `SHEET_SYNC_STARTUP_GAP_MS`
 * （400ms，落在要求的 300~500ms 区间中部）：5 个订阅 = 约 2 秒，
 * 用户完全没有感知，但请求曲线从「瞬间尖峰」变成「平缓斜坡」。
 */

import type { SheetSyncOutcomeKind } from "./subscribed-sync";

/** 限流退避的上限：30 分钟 */
const RATE_LIMIT_MAX_DELAY_MS = 30 * 60_000;

/** 空结果的固定重试延迟：10 分钟 */
const EMPTY_RETRY_DELAY_MS = 10 * 60_000;

/**
 * 启动批次里相邻两次同步的启动间隔（毫秒）。
 *
 * 取 400：要求区间 300~500 的中位。太小（< 300）起不到「削峰」作用，
 * 太大（> 500）会让订阅多的用户在启动后等太久才看到新内容。
 */
export const SHEET_SYNC_STARTUP_GAP_MS = 400;

/**
 * 按「连续失败次数 + 上次结果」算下次的**最小延迟**。
 *
 * @param failures 连续失败次数（成功时传 0）
 * @param lastKind 上次结果分类
 * @param minIntervalMs 正常间隔（= 同歌单两次同步的节流窗口）
 * @returns 延迟（ms）；`Infinity` = 停摆（等手动触发或重启）
 *
 * @example
 * computeBackoffDelay(0, "ok", 60_000)          // 60_000
 * computeBackoffDelay(3, "rateLimited", 60_000) // 480_000（封顶 30 分钟）
 * computeBackoffDelay(1, "authFailed", 60_000)  // Infinity
 */
export function computeBackoffDelay(
    failures: number,
    lastKind: SheetSyncOutcomeKind | undefined,
    minIntervalMs: number,
): number {
    if (!failures || failures <= 0) {
        return minIntervalMs;
    }
    switch (lastKind) {
        case "authFailed":
            // 需要登录才能读：反复重试只会刷平台风控，直接停摆，等用户登录后手动更新 / 重启
            return Number.POSITIVE_INFINITY;
        case "rateLimited":
            return Math.min(RATE_LIMIT_MAX_DELAY_MS, minIntervalMs * 2 ** failures);
        case "empty":
            return EMPTY_RETRY_DELAY_MS;
        default:
            return minIntervalMs;
    }
}

/** 批次里单个条目的结果分类（只用于统计与汇总日志） */
export type BatchRunKind = "ok" | "failed" | "skipped";

/** 批次执行结果 */
export interface ISerialBatchResult<T, R> {
    /** 计划执行的条目数（不含非法条目） */
    total: number;
    /** 成功条目数 */
    ok: number;
    /** 失败条目数（含抛错） */
    failed: number;
    /** 因互斥 / 已停手而跳过的条目数 */
    skipped: number;
    /** 逐条结果（顺序与入参一致；抛错的条目 `result` 为 undefined） */
    entries: Array<{ item: T; result?: R; error?: unknown }>;
}

/** `runSerialBatch` 的选项 */
export interface ISerialBatchOptions<T, R> {
    /** 相邻两次执行的**启动**间隔（默认 {@link SHEET_SYNC_STARTUP_GAP_MS}） */
    gapMs?: number;
    /** 当前时间戳（注入便于单测，不需要真等待） */
    now?: () => number;
    /** 等待函数（注入便于单测直接跳过真实计时） */
    sleep?: (ms: number) => Promise<void>;
    /**
     * 结果分类器：决定这一条算成功 / 失败 / 跳过。
     * 缺省一律算成功（抛出异常则算失败）。
     */
    classify?: (result: R) => BatchRunKind;
    /** 单条抛错时回调（**不中断批次**） */
    onError?: (item: T, error: unknown) => void;
    /** 批次结束时的一条汇总信息（只打一条，避免刷屏） */
    onInfo?: (message: string) => void;
    /** 汇总日志前缀（默认「订阅同步」） */
    summaryPrefix?: string;
}

/**
 * 默认的等待实现。
 *
 * @param ms 毫秒
 */
function defaultSleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * 把外部传入的正数收敛成合法值。
 *
 * @param value 原始值
 * @param fallback 兜底值
 */
function toPositiveNumber(value: number | undefined, fallback: number): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return fallback;
    }
    return value;
}

/**
 * **严格串行**地跑一批任务，相邻两次之间留出固定间隔。
 *
 * 语义保证（每一条都有单测）：
 * 1. **串行**：任一时刻最多一个任务在跑（启动同步不能并发打平台）；
 * 2. **削峰**：相邻两次的**启动**时间至少相差 `gapMs`（按启动时间算，不按完成时间，
 *    否则一个慢请求会把整批拖成「慢 + 间隔」）；
 * 3. **隔离失败**：某一条抛错只记一条 error 并继续后面的，绝不中断批次；
 * 4. **一条汇总**：整批只打一条 info（「订阅同步：5 个歌单，4 成功 1 失败」）。
 *
 * @param list 待执行条目（顺序即执行顺序；`id` 为空 / 重复的条目会被跳过）
 * @param run 单个条目的执行动作
 * @param opts 选项（见 {@link ISerialBatchOptions}）
 * @returns 统计结果 + 逐条结果
 *
 * @example
 * const summary = await runSerialBatch(sheets, (sheet) => syncNow(sheet.id, "startup"), {
 *     gapMs: 400,
 *     onInfo: (message) => logger.logInfo("music-sheet:sync", message),
 * });
 */
export async function runSerialBatch<T extends { id?: string }, R>(
    list: readonly T[],
    run: (item: T) => Promise<R>,
    opts: ISerialBatchOptions<T, R> = {},
): Promise<ISerialBatchResult<T, R>> {
    const gapMs = Math.max(0, toPositiveNumber(opts.gapMs, SHEET_SYNC_STARTUP_GAP_MS));
    const now = opts.now ?? Date.now;
    const sleep = opts.sleep ?? defaultSleep;
    const classify =
        opts.classify ??
        ((): BatchRunKind => {
            return "ok";
        });

    // 去重 + 去脏：同一 id 在一批里只跑一次（重复跑等于自打一次网络请求）
    const seen = new Set<string>();
    const items: T[] = [];
    for (const item of list ?? []) {
        const id = typeof item?.id === "string" ? item.id : "";
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        items.push(item);
    }

    const entries: ISerialBatchResult<T, R>["entries"] = [];
    let lastStartAt = Number.NEGATIVE_INFINITY;

    for (const item of items) {
        // 按「启动时间」补间隔：第一条不等，之后每条都至少与上一条的启动相差 gapMs
        const waitMs = lastStartAt + gapMs - now();
        if (Number.isFinite(lastStartAt) && waitMs > 0) {
            await sleep(waitMs);
        }
        lastStartAt = now();
        try {
            const result = await run(item);
            entries.push({ item, result });
        } catch (error) {
            entries.push({ item, error });
            opts.onError?.(item, error);
        }
    }

    const summary: ISerialBatchResult<T, R> = {
        total: items.length,
        ok: 0,
        failed: 0,
        skipped: 0,
        entries,
    };
    for (const entry of entries) {
        if (entry.error !== undefined) {
            summary.failed += 1;
            continue;
        }
        const kind = classify(entry.result as R);
        if (kind === "ok") {
            summary.ok += 1;
        } else if (kind === "skipped") {
            summary.skipped += 1;
        } else {
            summary.failed += 1;
        }
    }

    if (summary.total > 0) {
        const parts = [
            `${opts.summaryPrefix ?? "订阅同步"}：${summary.total} 个歌单，` +
                `${summary.ok} 成功 ${summary.failed} 失败`,
        ];
        if (summary.skipped) {
            parts.push(`${summary.skipped} 个跳过`);
        }
        opts.onInfo?.(parts.join("，"));
    }

    return summary;
}

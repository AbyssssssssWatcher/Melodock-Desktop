/**
 * @file renderer/core/music-sheet/sync/sync-gate.ts
 * @description
 * **「什么时候同步、同步什么」的唯一决策处**（依赖注入，零 store / 零 Dexie / 零 window）。
 *
 * 三条触发链路最终都汇到 `syncNow(sheetId, reason)`：
 * ```text
 * 应用启动  ──► runStartupSync() ────┐
 * 打开歌单  ──► syncNow(id, "open") ─┼─► 伪协议守卫 ─► 聚合订阅? 本地重算（不节流）
 * 页头更新  ──► syncNow(id, "manual")┘               └► 订阅歌单? 1 分钟窗口 + 网络同步
 * ```
 *
 * ## 为什么要有这一层（而不是让页面各写一段）
 * 改造前「打开歌单同步」的判断写在 `local-sheet/index.tsx` 的 `useEffect` 里，
 * 「定时同步」写在旧的调度器里 —— 两套口径各自去重，撞车就白发请求。
 * 现在窗口、退避、互斥、级联全部收在这一个函数里，UI 只负责「调它 + 按结果弹提示」。
 *
 * ## 四条不可破坏的规则
 * 1. **同一歌单 1 分钟内只发一次网络请求**（`throttle.remainMs`），无论用户点几次；
 * 2. **聚合订阅不发网络**：`refreshAggregateSheet` 只按**本地已订阅**的歌单内容重算
 *    （用户原话 d）。它是本地操作，很快，所以**不受 1 分钟窗口限制**，
 *    但要做 in-flight 互斥，避免连点导致同一张聚合并发重算；
 * 3. **历史伪协议订阅（`melodock://feed|toplist`）一个请求都不发**，直接返回可读原因；
 *    注意 `melodock://sheet/...`（波点直取源）**不在**此列 —— 它是在用的订阅，照常同步。
 * 4. **手动「更新」绕开失败退避、但不绕开 1 分钟窗口**（见 `throttle.ts` 的说明）。
 *
 * ## 自动同步总开关
 * `playMusic.sheetAutoSync === false` 时，`startup` 与 `open` **什么都不做**（不发请求、
 * 不落状态），但 `manual` 仍然可用 —— 手动是用户在这一刻的显式意图，
 * 总开关表达的是「别自己偷偷同步」。
 */

import type { IAggregateRefreshLock, IAggregateRefreshResult } from "../aggregate-refresh";
import { createAggregateRefreshLock } from "../aggregate-refresh";
import { runSerialBatch, type BatchRunKind, type ISerialBatchResult } from "./scheduler";
import {
    isLegacyPseudoSourceUrl,
    type ISheetSyncOutcome,
    type ISubscribedSyncSheetLike,
} from "./subscribed-sync";
import type { IShrinkGuardItem } from "./shrink-guard";
import type { ISyncThrottle, SheetSyncTrigger } from "./throttle";

/** 同步决策能用到的最小歌单信息 */
export interface ISyncGateSheet extends ISubscribedSyncSheetLike {
    /** 聚合形态（`type === "aggregate"` 时有意义） */
    aggregateMode?: AggregateMode;
    /** 最近一次**成功**同步时间（跨启动的持久锚点） */
    lastSyncedAt?: number;
}

/** `syncNow` 的返回结构 */
export interface ISyncNowResult {
    /** 真正发起了同步并成功（聚合本地重算成功也算） */
    synced: boolean;
    /** 因为 1 分钟窗口 / 在飞互斥被拦下 */
    throttled: boolean;
    /** 内容有变化（订阅歌单看远端差集，聚合看本地重算结果） */
    changed?: boolean;
    /** 失败或跳过时的中文原因（**面向用户**，不含堆栈） */
    error?: string;
    /** 被拦下时还需等待多少毫秒（`undefined` = 已停摆，只能手动触发） */
    retryAfterMs?: number;
    /**
     * **减少保护命中（W5）**：本次同步被拦下、内容一行未写。
     *
     * `manual` 由上层弹窗询问「本地保留 / 按平台删除」；
     * `startup` / `open` 由 `onShrinkSkipped` 标成 `shrinkSkipped`，不弹、不删。
     */
    confirmDecrease?: boolean;
    /** 自动触发时已按「本地保留」跳过（供启动批次统计为 skipped，而非 failed） */
    shrinkSkipped?: boolean;
    /** 减少保护命中时：会被删掉的本地条目（带标题） */
    removedItems?: IShrinkGuardItem[];
    /** 减少保护命中时：会被删掉的条数 */
    removed?: number;
    /** 减少保护命中时：本地条数 */
    localCount?: number;
    /** 减少保护命中时：平台条数 */
    remoteCount?: number;
}

/** 启动批次的结果 */
export type IStartupSyncResult = ISerialBatchResult<ISyncGateSheet, ISyncNowResult>;

/** 决策层依赖（生产实现见 `sync/index.ts`） */
export interface ISyncGateDeps {
    /** 按 id 取歌单（读内存快照） */
    getSheet: (sheetId: string) => ISyncGateSheet | undefined;
    /** 全量歌单（启动批次用；同步读内存快照） */
    listSheets: () => readonly ISyncGateSheet[];
    /** 订阅歌单的网络同步（`syncSubscribedSheet`） */
    syncSubscribed: (sheet: ISyncGateSheet) => Promise<ISheetSyncOutcome>;
    /** 聚合订阅的**本地**重算（`refreshAggregateSheet`，不得发任何网络请求） */
    refreshAggregate: (sheetId: string) => Promise<IAggregateRefreshResult>;
    /** 节流器（窗口 + 退避） */
    throttle: ISyncThrottle;
    /**
     * 聚合重算的单飞锁。
     *
     * 生产必须传 `sync/index.ts` 里那个**模块级单例** —— 级联重算与这里的用户触发
     * 必须共用同一把锁，否则「来源刚变 + 用户刚点开聚合」会并发重算同一张聚合。
     */
    aggregateLock?: IAggregateRefreshLock;
    /** 自动同步总开关（`playMusic.sheetAutoSync`）；缺省视为开启 */
    isAutoSyncEnabled?: () => boolean;
    /** 订阅歌单内容**有变化**后的级联动作（重算引用它的聚合订阅） */
    onSourceChanged?: (sheet: ISyncGateSheet) => Promise<void>;
    /**
     * **自动同步**（启动 / 打开）命中减少保护时的处理（W5）。
     *
     * 生产实现（`sync/index.ts`）会把歌单标成 `shrinkSkipped` 并弹一次轻提示；
     * 手动「更新」不会走这里 —— 它由上层弹窗询问用户。
     */
    onShrinkSkipped?: (
        sheet: ISyncGateSheet,
        outcome: ISheetSyncOutcome,
    ) => Promise<void> | void;
    /** 启动批次相邻两次同步的间隔（默认 400ms，见 `SHEET_SYNC_STARTUP_GAP_MS`） */
    startupGapMs?: number;
    /** 当前时间戳 */
    now?: () => number;
    /** 等待函数（单测注入即可不真等） */
    sleep?: (ms: number) => Promise<void>;
    /** 一条信息级日志 */
    onInfo?: (message: string) => void;
    /** 一条错误日志 */
    onError?: (message: string, error: unknown) => void;
}

/** 决策层句柄 */
export interface ISheetSyncGate {
    /**
     * 唯一同步入口。
     *
     * @param sheetId 歌单 id
     * @param reason 触发来源（`startup` / `open` / `manual`）
     * @returns 结构化结果（**不 reject**）
     */
    syncNow(sheetId: string, reason: SheetSyncTrigger): Promise<ISyncNowResult>;

    /**
     * 应用启动时的「逐个同步一次」。
     *
     * 只处理 `type === "subscribed"`：聚合订阅的重算由「源同步成功后级联」负责，
     * 没有源变化时它的内容本来就是一致的，启动时再算一遍纯属白烧 CPU。
     */
    runStartupSync(): Promise<IStartupSyncResult>;

    /** 正在重算的聚合 id（诊断用） */
    busyAggregateIds(): string[];

    /** 清空节流状态（退出登录 / 热重载） */
    reset(): void;
}

/** 历史伪协议订阅的固定提示（`melodock://feed|toplist`，见 `subscribed-sync`） */
const LEGACY_PSEUDO_MESSAGE = "该歌单类型已不支持自动同步";

/**
 * 把 `ISyncNowResult` 压成启动批次用的三态统计。
 *
 * @param result 单条结果
 */
function classifyStartupResult(result: ISyncNowResult): BatchRunKind {
    if (result.shrinkSkipped) {
        // 减少保护按「本地保留」跳过：不是失败，也不该触发退避
        return "skipped";
    }
    if (result.synced) {
        return "ok";
    }
    return result.throttled ? "skipped" : "failed";
}

/**
 * 创建同步决策层。
 *
 * @param deps 依赖（见 {@link ISyncGateDeps}）
 * @returns 决策层句柄
 *
 * @example
 * const gate = createSheetSyncGate({
 *     getSheet: (id) => MusicSheet.frontend.getAllSheets().find((s) => s.id === id),
 *     listSheets: () => MusicSheet.frontend.getAllSheets(),
 *     syncSubscribed: (sheet) => syncSubscribedSheet(sheet, createSubscribedSyncDeps()),
 *     refreshAggregate: (id) => refreshAggregateSheet(id, createAggregateRefreshDeps()),
 *     throttle: createSyncThrottle({ windowMs: () => readMinIntervalMs() }),
 * });
 * await gate.syncNow("sheet-id", "open");
 */
export function createSheetSyncGate(deps: ISyncGateDeps): ISheetSyncGate {
    const now = deps.now ?? Date.now;
    const aggregateLock = deps.aggregateLock ?? createAggregateRefreshLock();

    /**
     * 聚合订阅的本地重算（**不节流、不发网络**，只做 in-flight 互斥）。
     *
     * @param sheet 聚合歌单
     */
    async function refreshAggregateLocal(sheet: ISyncGateSheet): Promise<ISyncNowResult> {
        if (!aggregateLock.tryAcquire(sheet.id)) {
            // 另一条路径（源变化级联 / 上一次连点）正在重算这张聚合
            return {
                synced: false,
                throttled: true,
                error: "该聚合歌单正在刷新，请稍后再试",
            };
        }
        try {
            const result = await deps.refreshAggregate(sheet.id);
            if (result.ok) {
                return { synced: true, throttled: false, changed: result.changed === true };
            }
            if (result.reason === "notAggregateSubscribe") {
                return { synced: false, throttled: false, error: "该歌单不是聚合订阅歌单" };
            }
            if (result.reason === "noSourceSheets") {
                return {
                    synced: false,
                    throttled: false,
                    error: "聚合来源歌单已不可用，已保留现有内容",
                };
            }
            return {
                synced: false,
                throttled: false,
                error: `聚合歌单刷新失败：${result.reason ?? "未知原因"}`,
            };
        } catch (error) {
            deps.onError?.("聚合歌单本地重算异常", error);
            return {
                synced: false,
                throttled: false,
                error: `聚合歌单刷新失败：${
                    error instanceof Error ? error.message : String(error)
                }`,
            };
        } finally {
            aggregateLock.release(sheet.id);
        }
    }

    /**
     * 订阅歌单的网络同步（受 1 分钟窗口 + 失败退避约束）。
     *
     * @param sheet 订阅歌单
     * @param reason 触发来源（决定要不要绕开失败退避）
     */
    async function syncSubscribedWithThrottle(
        sheet: ISyncGateSheet,
        reason: SheetSyncTrigger,
    ): Promise<ISyncNowResult> {
        const remain = deps.throttle.remainMs(sheet.id, sheet.lastSyncedAt, {
            // 手动「更新」是用户显式意图：绕开失败退避，但仍然受 1 分钟窗口约束
            ignoreBackoff: reason === "manual",
        });
        if (remain > 0) {
            return {
                synced: false,
                throttled: true,
                retryAfterMs: Number.isFinite(remain) ? remain : undefined,
            };
        }

        const startedAt = now();
        // ⚠️ 必须在 await 之前同步写入：连点时第二次调用靠它看到「刚刚尝试过」
        deps.throttle.markAttempt(sheet.id, startedAt);

        let outcome: ISheetSyncOutcome;
        try {
            outcome = await deps.syncSubscribed(sheet);
        } catch (error) {
            // `syncSubscribedSheet` 承诺不 reject；真 reject 了也不能让 UI 拿到未捕获异常
            deps.throttle.recordOutcome(sheet.id, undefined, startedAt);
            deps.onError?.("订阅歌单同步异常", error);
            return {
                synced: false,
                throttled: false,
                error: `同步失败：${error instanceof Error ? error.message : String(error)}`,
            };
        }
        deps.throttle.recordOutcome(
            sheet.id,
            // `confirmDecrease` 不是失败：按「跳过」记账，不触发失败退避
            outcome.kind === "confirmDecrease" ? "skipped" : outcome.kind,
            startedAt,
        );

        if (outcome.kind === "skipped") {
            // 互斥（上一次还没跑完）按「节流」呈现，UI 提示「稍后再试」而不是报错
            return {
                synced: false,
                throttled: true,
                retryAfterMs: deps.throttle.getWindowMs(),
            };
        }
        if (outcome.kind === "confirmDecrease") {
            // 减少保护命中：写入层一行未写。手动由上层弹窗；自动直接按「本地保留」跳过。
            const autoSkipped = reason !== "manual";
            if (autoSkipped && deps.onShrinkSkipped) {
                try {
                    await deps.onShrinkSkipped(sheet, outcome);
                } catch (error) {
                    // 标记状态 / 轻提示失败不影响「本次没有删除任何内容」这个事实
                    deps.onError?.("自动同步跳过减少保护处理失败", error);
                }
            }
            return {
                synced: false,
                throttled: false,
                confirmDecrease: true,
                shrinkSkipped: autoSkipped,
                removed: outcome.removed,
                removedItems: outcome.removedItems,
                localCount: outcome.localCount,
                remoteCount: outcome.remoteCount,
            };
        }
        if (outcome.kind !== "ok") {
            return {
                synced: false,
                throttled: false,
                error: outcome.error ?? "同步失败，稍后会自动重试",
            };
        }

        if (outcome.changed && deps.onSourceChanged) {
            try {
                await deps.onSourceChanged(sheet);
            } catch (error) {
                // 级联失败不影响「这张订阅同步成功了」这个事实
                deps.onError?.("来源变化后重算聚合订阅失败", error);
            }
        }
        return { synced: true, throttled: false, changed: outcome.changed === true };
    }

    /**
     * 唯一同步入口。
     *
     * @param sheetId 歌单 id
     * @param reason 触发来源
     */
    async function syncNow(sheetId: string, reason: SheetSyncTrigger): Promise<ISyncNowResult> {
        const sheet = sheetId ? deps.getSheet(sheetId) : undefined;
        if (!sheet) {
            return { synced: false, throttled: false, error: "歌单不存在或已被删除" };
        }

        // ① 总开关：自动触发一律不发请求（手动仍可用，见文件头）
        const autoEnabled = deps.isAutoSyncEnabled ? deps.isAutoSyncEnabled() !== false : true;
        if (!autoEnabled && reason !== "manual") {
            return { synced: false, throttled: false };
        }

        // ② 历史伪协议订阅：发请求前就停手（内容保持快照，不是失败）
        if (sheet.type === "subscribed" && isLegacyPseudoSourceUrl(sheet.sourceUrl)) {
            return { synced: false, throttled: false, error: LEGACY_PSEUDO_MESSAGE };
        }

        // ③ 聚合订阅：按**本地**已订阅歌单重算，不发网络、不受 1 分钟窗口限制
        if (sheet.type === "aggregate" && sheet.aggregateMode === "subscribe") {
            return refreshAggregateLocal(sheet);
        }

        // ④ 订阅歌单：网络同步
        if (sheet.type === "subscribed") {
            return syncSubscribedWithThrottle(sheet, reason);
        }

        // ⑤ 本地歌单 / 我喜欢 / 聚合快照：没有可同步的远端，静默返回
        return { synced: false, throttled: false };
    }

    /**
     * 应用启动时的「逐个同步一次」（串行 + 间隔 300~500ms，见 `runSerialBatch`）。
     */
    async function runStartupSync(): Promise<IStartupSyncResult> {
        const autoEnabled = deps.isAutoSyncEnabled ? deps.isAutoSyncEnabled() !== false : true;
        if (!autoEnabled) {
            deps.onInfo?.("自动同步已关闭（playMusic.sheetAutoSync = false），启动同步跳过");
            return { total: 0, ok: 0, failed: 0, skipped: 0, entries: [] };
        }

        const sheets = (deps.listSheets() ?? []).filter(
            (sheet) => sheet?.type === "subscribed" && typeof sheet.id === "string" && !!sheet.id,
        );
        if (!sheets.length) {
            return { total: 0, ok: 0, failed: 0, skipped: 0, entries: [] };
        }

        deps.onInfo?.(`启动同步开始：${sheets.length} 个订阅歌单，逐个串行同步`);

        return runSerialBatch<ISyncGateSheet, ISyncNowResult>(
            sheets,
            (sheet) => syncNow(sheet.id, "startup"),
            {
                gapMs: deps.startupGapMs,
                now: deps.now,
                sleep: deps.sleep,
                classify: classifyStartupResult,
                onError: (sheet, error) => {
                    deps.onError?.(`启动同步：歌单 ${sheet.id} 异常`, error);
                },
                onInfo: (message) => {
                    deps.onInfo?.(message);
                },
                summaryPrefix: "启动同步",
            },
        );
    }

    return {
        syncNow,
        runStartupSync,
        busyAggregateIds(): string[] {
            return aggregateLock.busyIds();
        },
        reset(): void {
            deps.throttle.reset();
        },
    };
}

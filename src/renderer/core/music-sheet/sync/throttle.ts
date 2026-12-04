/**
 * @file renderer/core/music-sheet/sync/throttle.ts
 * @description
 * **同一歌单两次自动同步之间的最小间隔**（窗口判定 + 失败退避），纯内存、纯逻辑、可注入时钟。
 *
 * ## 用户原话（这就是规格）
 * > 当我点击到这个歌单时，进行一次同步。但这个请求在每一分钟之内只进行一次：
 * > 这一分钟之内不管我点击几次这个歌单，都只触发一次同步；不点击就不触发。
 * > 在页头增加一个『更新』按钮，点击时触发一次；同样，1 分钟之内只触发一次。
 * > 频繁点击就给提示，说等 1 分钟后再试。
 *
 * ## 为什么窗口锚点要取「两个时间的较大值」
 * | 锚点 | 来源 | 解决什么 |
 * | --- | --- | --- |
 * | `lastAttemptAt` | 本进程内存（每次尝试开始时写入） | 失败不写 `lastSyncedAt`，只靠库里的值会让失败歌单被连点反复打 |
 * | `lastSyncedAt` | 库里的持久字段（最近一次**成功**同步时间） | 重启后内存归零，只靠内存会让「刚同步完就重启」立刻再来一次 |
 *
 * 两者取 `max` 才是完整口径：**跨启动不重复打，进程内也不重复打**。
 *
 * ## 为什么还要退避
 * 节流窗口只能保证「1 分钟最多一次」。对 `rateLimited`（平台明确说太快了）与
 * `authFailed`（没登录，重试一万次也是同一个结果）来说，1 分钟一次仍然是无意义的重复。
 * 所以窗口之外再叠一层退避（策略见 `scheduler.ts` 的 `computeBackoffDelay`），
 * 两者取**较大值**作为「还要等多久」。
 *
 * ## 与 reason 的关系（谁受退避约束）
 * - `open` / `startup`：受窗口 **和** 退避双重约束（自动触发，不必跟平台硬碰）；
 * - `manual`（页头「更新」）：只受窗口约束，**绕开退避**。
 *   理由：手动是用户显式意图 —— 用户可能刚登录完账号，`authFailed` 的无限停摆
 *   如果连手动都拦，那就变成了「点了没反应」的死路。
 */

import { computeBackoffDelay } from "./scheduler";
import type { SheetSyncOutcomeKind } from "./subscribed-sync";

/**
 * 触发同步的来源。
 *
 * - `startup` 应用启动时逐个同步一次；
 * - `open` 用户点开这张歌单；
 * - `manual` 用户点页头「更新」按钮。
 */
export type SheetSyncTrigger = "open" | "manual" | "startup";

/** 默认最小间隔：1 分钟（= 用户原话里的「每一分钟之内只进行一次」） */
export const DEFAULT_MIN_SYNC_INTERVAL_MS = 60_000;

/** 单歌单的节流 / 退避状态（内存态，不落库） */
export interface ISyncThrottleState {
    /** 连续失败次数 */
    failures: number;
    /** 上次结果分类 */
    lastKind?: SheetSyncOutcomeKind;
    /** 上次**尝试**时间（含失败） */
    lastAttemptAt: number;
    /** 退避到期时间（`Infinity` = 停摆，只能手动触发） */
    nextAllowedAt: number;
}

/** `remainMs` 的附加选项 */
export interface IRemainOptions {
    /**
     * 忽略失败退避，只算 1 分钟窗口（手动「更新」用）。
     */
    ignoreBackoff?: boolean;
}

/** 节流器句柄 */
export interface ISyncThrottle {
    /**
     * 距离下次允许同步还要等多久。
     *
     * @param sheetId 歌单 id
     * @param lastSyncedAt 库里记录的「最近一次成功同步时间」
     * @param opts 见 {@link IRemainOptions}
     * @returns 毫秒；`0` = 现在就可以；`Infinity` = 已停摆
     */
    remainMs(sheetId: string, lastSyncedAt?: number, opts?: IRemainOptions): number;

    /**
     * 记录一次**尝试开始**（必须在发起网络请求前同步调用）。
     *
     * 同步调用是关键：JS 单线程下，两个连点的事件处理器必然先后进入，
     * 第一个已经写好 `lastAttemptAt`，第二个的 `remainMs` 立刻就能看到，
     * 于是「连点 5 次只发 1 个请求」不需要额外的锁。
     *
     * @param sheetId 歌单 id
     * @param at 尝试时间（默认当前时间）
     */
    markAttempt(sheetId: string, at?: number): void;

    /**
     * 记录一次尝试的**结果**（更新失败计数与退避到期时间）。
     *
     * @param sheetId 歌单 id
     * @param kind 结果分类（`undefined` = 执行本身抛错，按失败处理）
     * @param startedAt 本次尝试的开始时间
     */
    recordOutcome(sheetId: string, kind: SheetSyncOutcomeKind | undefined, startedAt: number): void;

    /** 读某个歌单的状态（诊断 / 单测观察用） */
    getState(sheetId: string): ISyncThrottleState | undefined;

    /** 忘掉某个歌单（歌单被删 / 取消订阅时调用） */
    forget(sheetId: string): void;

    /** 清空全部状态（退出登录 / 热重载时调用） */
    reset(): void;

    /** 当前生效的窗口长度（毫秒） */
    getWindowMs(): number;
}

/** 构造选项 */
export interface ISyncThrottleOptions {
    /**
     * 窗口长度（毫秒），默认 {@link DEFAULT_MIN_SYNC_INTERVAL_MS}。
     *
     * 支持传函数：生产上直连 `playMusic.sheetSyncMinIntervalMin` 配置，
     * 用户在设置里改完**立刻生效**，不用重建节流器（重建会丢掉退避状态）。
     */
    windowMs?: number | (() => number);
    /** 当前时间戳（注入便于单测） */
    now?: () => number;
}

/**
 * 把任意输入收敛成合法的窗口长度。
 *
 * @param raw 原始值
 * @returns 毫秒数（至少 1 分钟 —— 比 1 分钟更小的窗口等于没有节流）
 */
function normalizeWindowMs(raw: unknown): number {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        return DEFAULT_MIN_SYNC_INTERVAL_MS;
    }
    return Math.max(DEFAULT_MIN_SYNC_INTERVAL_MS, Math.floor(value));
}

/**
 * 创建节流器。
 *
 * @param opts 选项（见 {@link ISyncThrottleOptions}）
 * @returns 节流器句柄
 *
 * @example
 * const throttle = createSyncThrottle({ windowMs: 60_000 });
 * if (throttle.remainMs("sheet-a") > 0) {
 *     // 1 分钟内已经同步过（或刚失败过），本次不再发请求
 * }
 */
export function createSyncThrottle(opts: ISyncThrottleOptions = {}): ISyncThrottle {
    const now = opts.now ?? Date.now;
    const states = new Map<string, ISyncThrottleState>();

    /**
     * 解析当前生效的窗口长度。
     */
    function resolveWindowMs(): number {
        const raw = typeof opts.windowMs === "function" ? opts.windowMs() : opts.windowMs;
        return normalizeWindowMs(raw);
    }

    return {
        getWindowMs(): number {
            return resolveWindowMs();
        },

        remainMs(sheetId: string, lastSyncedAt?: number, remainOpts?: IRemainOptions): number {
            if (!sheetId) {
                return 0;
            }
            const current = now();
            const state = states.get(sheetId);
            const persistedSyncedAt =
                typeof lastSyncedAt === "number" && Number.isFinite(lastSyncedAt) ? lastSyncedAt : 0;
            // 锚点取「内存里的上次尝试」与「库里的上次成功」的较大值：
            // 前者覆盖失败场景与连点，后者覆盖「同步完立刻重启」
            const anchor = Math.max(state?.lastAttemptAt ?? 0, persistedSyncedAt);
            const windowRemain = anchor + resolveWindowMs() - current;

            let backoffRemain = 0;
            if (!remainOpts?.ignoreBackoff && state) {
                backoffRemain = state.nextAllowedAt - current;
            }

            const remain = Math.max(windowRemain, backoffRemain);
            if (!Number.isFinite(remain)) {
                return Number.POSITIVE_INFINITY;
            }
            return remain > 0 ? remain : 0;
        },

        markAttempt(sheetId: string, at?: number): void {
            if (!sheetId) {
                return;
            }
            const previous = states.get(sheetId);
            states.set(sheetId, {
                failures: previous?.failures ?? 0,
                lastKind: previous?.lastKind,
                lastAttemptAt: typeof at === "number" ? at : now(),
                // 退避到期时间不在这里改：它由 recordOutcome 按实际结果算
                nextAllowedAt: previous?.nextAllowedAt ?? 0,
            });
        },

        recordOutcome(
            sheetId: string,
            kind: SheetSyncOutcomeKind | undefined,
            startedAt: number,
        ): void {
            if (!sheetId) {
                return;
            }
            const previous = states.get(sheetId);
            let failures: number;
            if (kind === "ok") {
                failures = 0;
            } else if (kind === "skipped") {
                // 跳过（互斥 / 已停用）不是失败，不动计数
                failures = previous?.failures ?? 0;
            } else {
                failures = (previous?.failures ?? 0) + 1;
            }
            const delay = computeBackoffDelay(failures, kind, resolveWindowMs());
            states.set(sheetId, {
                failures,
                lastKind: kind,
                lastAttemptAt: Math.max(previous?.lastAttemptAt ?? 0, startedAt),
                nextAllowedAt: Number.isFinite(delay)
                    ? startedAt + delay
                    : Number.POSITIVE_INFINITY,
            });
        },

        getState(sheetId: string): ISyncThrottleState | undefined {
            const state = states.get(sheetId);
            if (!state) {
                return undefined;
            }
            // 返回副本：调用方不该顺手改内部状态
            return { ...state };
        },

        forget(sheetId: string): void {
            states.delete(sheetId);
        },

        reset(): void {
            states.clear();
        },
    };
}

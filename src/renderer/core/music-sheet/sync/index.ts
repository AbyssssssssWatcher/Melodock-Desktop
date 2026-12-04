/**
 * @file renderer/core/music-sheet/sync/index.ts
 * @description
 * **订阅同步的生产接线**：把决策层（`sync-gate`）、节流（`throttle`）、
 * 执行池（`scheduler`）与纯同步动作（`subscribed-sync` / `aggregate-refresh`）
 * 接到真实的 store、适配层与配置上。
 *
 * ## 触发策略（用户裁决：**事件驱动 + 节流**，不再每分钟轮询）
 * ```text
 * a. 应用启动  bootstrap → setupSheetSyncCoordinator() → gate.runStartupSync()
 *      遍历 type === "subscribed"，逐个串行同步一次（间隔 400ms 削峰）
 *      伪协议**历史**订阅（melodock://feed|toplist）直接 skip（一个请求都不发）
 *      直取平台订阅（melodock://sheet，波点）照常同步：走适配器 getSheetDetail
 *
 * b. 打开歌单  local-sheet 的 useEffect → syncSheetNow(id, "open")
 *      同一歌单 1 分钟内只发一次网络请求；不点就不触发
 *      刚启动同步过的歌单，因为 lastSyncedAt 已经写新，这一步天然被跳过
 *
 * c. 页头更新  订阅歌单页的「更新」按钮 → syncSheetNow(id, "manual")
 *      同样 1 分钟窗口；窗口内再点返回 `throttled: true`，UI 提示「等 1 分钟后再试」
 *
 * d. 聚合订阅  打开 / 点更新 → syncSheetNow 识别出 `aggregate + subscribe`
 *      → **本地**按已订阅歌单重算（`refreshAggregateSheet`，零网络请求）
 *      → 不受 1 分钟窗口限制（本地操作很快），只做 in-flight 互斥
 *      源订阅歌单同步到新内容时，级联重算引用它的聚合（`refreshAggregatesFor`）
 * ```
 *
 * ## 配置
 * - `playMusic.sheetAutoSync`：自动同步总开关。`false` 时**启动与打开都不做**，
 *   但页头「更新」按钮仍然可用（手动是用户显式意图）。改完实时生效（每次都读配置）。
 * - `playMusic.sheetSyncMinIntervalMin`：**同一歌单两次自动同步的最小间隔**（分钟，默认 1）。
 *   改完实时生效（节流器持有的是 getter，不缓存数值）。
 *
 * ## 日志纪律
 * - 启动批次：1 条开始 + 1 条汇总，失败单独 `logError`；
 * - 单次触发（打开 / 更新）：**静默**，只有失败才 `logError` ——
 *   用户点一次歌单就打一条 info 会把日志刷满。
 */

import AppConfig from "@shared/app-config/renderer";
import logger from "@shared/logger/renderer";
import { i18n } from "@shared/i18n/renderer";
import { createElement, type ReactNode } from "react";
import { toast } from "react-toastify";
import PlatformAdapter, { type SheetPlatform } from "@shared/platform-adapter/renderer";
import { loadFeed, type FeedKind, type FeedPlatform } from "@renderer/core/home-feed";
import { fetchToplistSongs } from "../save-as";
import type {
    IAggregateMetaPatch,
    IReplaceSheetMusicListOptions,
    ISheetSyncStatePatch,
    IUpsertSubscribedSheetInput,
} from "../backend";
import MusicSheet from "..";
import {
    createAggregateRefreshLock,
    refreshAggregateSheet,
    type IAggregateRefreshDeps,
} from "../aggregate-refresh";
import {
    syncSubscribedSheet,
    type ISheetSyncOutcome,
    type ISubscribedSyncDeps,
} from "./subscribed-sync";
import {
    DEFAULT_SYNC_SHRINK_THRESHOLD,
    normalizeSyncShrinkThreshold,
} from "./shrink-guard";
import { createSyncThrottle, DEFAULT_MIN_SYNC_INTERVAL_MS } from "./throttle";
import {
    createSheetSyncGate,
    type ISheetSyncGate,
    type ISyncGateSheet,
    type ISyncNowResult,
    type IStartupSyncResult,
} from "./sync-gate";
import type { SheetSyncTrigger } from "./throttle";

/** 日志命名空间 */
const LOG_TAG = "music-sheet:sync";

/**
 * 同一歌单两次**自动**同步之间的最小间隔（毫秒）的兜底值。
 *
 * ⚠️ 语义已变更：这是「同一歌单两次同步的最小间隔」，**不是**「定时器每拍间隔」——
 * 定时器已经删掉了（用户裁决：每分钟轮询没必要，还会增加风控）。
 * 真实取值来自配置 `playMusic.sheetSyncMinIntervalMin`（默认 1 分钟），
 * 这里的常量只在配置缺失 / 非法时兜底，也是 UI 侧解释「为什么被节流」的依据。
 */
export const MIN_SYNC_INTERVAL_MS = DEFAULT_MIN_SYNC_INTERVAL_MS;

/** 最小间隔配置缺失时的兜底（分钟） */
const DEFAULT_MIN_INTERVAL_MIN = 1;

/**
 * 读「同一歌单两次自动同步的最小间隔」配置（分钟 → ms）。
 *
 * 每次判定都会读一次（节流器持有 getter），所以用户在设置里改完**立刻生效**。
 *
 * @returns 毫秒数，至少 1 分钟
 */
function readMinIntervalMs(): number {
    const minutes = Number(AppConfig.getConfig("playMusic.sheetSyncMinIntervalMin"));
    const safeMinutes = Number.isFinite(minutes)
        ? Math.max(DEFAULT_MIN_INTERVAL_MIN, Math.floor(minutes))
        : DEFAULT_MIN_INTERVAL_MIN;
    return safeMinutes * 60_000;
}

/**
 * 是否开启自动同步（配置缺失时按开启处理，与默认值一致）。
 */
function isAutoSyncEnabled(): boolean {
    return AppConfig.getConfig("playMusic.sheetAutoSync") !== false;
}

/**
 * 读「同步减少保护」阈值（W5）。
 *
 * - 默认 5；`<= 0` 表示关闭保护（平台为准）；
 * - 配置缺失 / 非法 → 回退默认值（`normalizeSyncShrinkThreshold`）。
 */
function readShrinkThreshold(): number {
    return normalizeSyncShrinkThreshold(
        AppConfig.getConfig("playMusic.syncShrinkThreshold"),
        DEFAULT_SYNC_SHRINK_THRESHOLD,
    );
}

/**
 * 订阅同步的**生产依赖**（网络同步的唯一实现来源）。
 *
 * @param ignoreShrinkGuard 为 true 时**不启用**减少保护（用户在确认弹窗里选了
 *   「按平台删除」后重跑全量替换用）。
 * @returns 依赖实现
 */
export function createSubscribedSyncDeps(
    ignoreShrinkGuard = false,
): ISubscribedSyncDeps {
    return {
        parseSheet: (url: string) => PlatformAdapter.parseSheet(url),
        // feed 订阅（⚠️ 仅历史兼容，产品已不提供订阅入口）必须绕过 10 分钟缓存
        loadFeed: (kind, size, opts) =>
            loadFeed(kind as FeedKind, size, {
                platforms: opts.platforms as FeedPlatform[],
                bypassCache: opts.bypassCache,
            }),
        // 榜单订阅（⚠️ 同样仅历史兼容）：`melodock://toplist/<platform>/<id>`
        // 每次同步都重新翻页拉全量
        fetchToplistSongs: (input) => fetchToplistSongs(input),
        // 直取平台订阅（**在用**，波点）：`melodock://sheet/<platform>/<id>`
        // 没有可解析的公开链接，只能按「平台 + id」调适配器的 `getSheetDetail`
        fetchSheetDetail: (input) =>
            PlatformAdapter.getSheetDetail(input.platform as SheetPlatform, input.id),
        upsertSubscribedSheet: (input) =>
            MusicSheet.frontend.upsertSubscribedSheet(input as IUpsertSubscribedSheetInput),
        updateSyncState: (sheetId: string, patch: ISheetSyncStatePatch) =>
            MusicSheet.frontend.updateSyncState(sheetId, patch),
        // 减少保护：只在「正常同步」时启用；用户确认按平台删除后重跑时整段关闭
        readShrinkThreshold: ignoreShrinkGuard ? undefined : () => readShrinkThreshold(),
    };
}

/** 减少保护弹窗里最多列出多少首（超出部分只显示「还有 N 首」） */
const SHRINK_PREVIEW_LIMIT = 30;

/**
 * 把被删条目拼成 `Reconfirm` 的弹窗内容（标题由调用方给）。
 *
 * 用 `createElement` 而不是 JSX：本文件是 `.ts`，且这里只在弹窗打开时执行一次。
 *
 * @param result 被拦下的同步结果
 */
function buildShrinkContent(result: ISyncNowResult): ReactNode {
    const items = result.removedItems ?? [];
    const shown = items.slice(0, SHRINK_PREVIEW_LIMIT);
    const children: ReactNode[] = [
        createElement(
            "p",
            { key: "desc" },
            i18n.t("sync_shrink.desc", {
                localCount: result.localCount ?? 0,
                remoteCount: result.remoteCount ?? 0,
            }),
        ),
        createElement(
            "ul",
            { key: "list", className: "sync-shrink-list" },
            shown.map((item, index) =>
                createElement(
                    "li",
                    { key: `${item.platform}\u0000${item.id}\u0000${index}` },
                    item.title || item.id,
                ),
            ),
        ),
    ];
    if (items.length > shown.length) {
        children.push(
            createElement(
                "p",
                { key: "more" },
                i18n.t("sync_shrink.more", { count: items.length - shown.length }),
            ),
        );
    }
    children.push(
        createElement(
            "p",
            { key: "hint", className: "sync-shrink-hint" },
            `${i18n.t("sync_shrink.keep_local")} = ${i18n.t("common.cancel")} / ` +
                `${i18n.t("sync_shrink.delete_by_platform")} = ${i18n.t("common.confirm")}`,
        ),
    );
    return createElement("div", { className: "sync-shrink-confirm" }, children);
}

/**
 * 减少保护确认的**看门狗**上限（毫秒）。
 *
 * 正常关闭路径由 `Reconfirm.onClose`（组件卸载）立刻结算；这个计时器只兜
 * 「弹窗以某种未知方式消失但没触发卸载回调」的极端情况，
 * 保证手动「更新」不会永久卡在「同步中…」。
 *
 * 取 5 分钟：正常阅读 30 条列表远用不到这么久，又不会在用户犹豫时抢答。
 */
const SHRINK_DECISION_WATCHDOG_MS = 5 * 60_000;

/**
 * 手动「更新」命中减少保护时，等用户在弹窗里做选择。
 *
 * `Reconfirm` 的「取消」= **本地保留**（安全默认），「确认」= **按平台删除**。
 * 弹窗模块用**动态 import**：`core` 不静态依赖 `components`（否则会牵进整棵 UI 树，
 * 也避免测试环境下的循环依赖）。
 *
 * ## 为什么有三条结算路径
 * P1 事故：`Reconfirm` 右上角 × 只调 `hideModal()`、**不走 `onCancel`**，
 * 若这里只靠 `onCancel` / `onConfirm`，Promise 会永远悬挂，调用方的
 * `syncing` 一直为 true（按钮永久「同步中…」）。现在：
 * 1. `onCancel` → 本地保留；
 * 2. `onConfirm` → 按平台删除；
 * 3. `onClose` → **任何关闭方式**（× / 遮罩 / Esc / 代码 `hideModal` / 组件卸载）
 *    一律按「本地保留」结算；
 * 4. `SHRINK_DECISION_WATCHDOG_MS` 超时兜底（防止未知路径再次漏掉）。
 *
 * 所有路径都经过同一个 `settled` guard，只有第一次生效。
 *
 * @param result 被拦下的同步结果
 * @returns `true` = 按平台删除；`false` = 本地保留（含弹窗失败 / 关闭 / 超时）
 */
function askShrinkDecision(result: ISyncNowResult): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        let watchdog: ReturnType<typeof setTimeout> | null = null;
        /** 弹窗模块加载后拿到 `hideModal`；看门狗触发时只在 Reconfirm 还挂着时才关 */
        let hideShrinkModal: (() => void) | null = null;
        const finish = (value: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (watchdog) {
                clearTimeout(watchdog);
                watchdog = null;
            }
            resolve(value);
        };

        // 看门狗：任何原因没触发卸载回调，也不能让调用方永久等待
        watchdog = setTimeout(() => {
            logger.logInfo(LOG_TAG, {
                message: "减少保护确认弹窗超时未返回，按「本地保留」结算",
                watchdogMs: SHRINK_DECISION_WATCHDOG_MS,
            });
            finish(false);
            /**
             * 只有确认弹窗**还挂在 DOM 上**时才主动关掉：
             * 若它已被别的路径关掉（卸载回调会先结算），这里不会再误关新弹窗。
             */
            if (
                typeof document !== "undefined" &&
                document.querySelector(".modal--reconfirm")
            ) {
                hideShrinkModal?.();
            }
        }, SHRINK_DECISION_WATCHDOG_MS);

        void import("@renderer/components/Modal")
            .then((modal) => {
                // 动态 import 期间看门狗可能已经结算：不要再弹一个已无人等待的窗
                if (settled) {
                    return;
                }
                hideShrinkModal = modal.hideModal;
                modal.showModal("Reconfirm", {
                    title: i18n.t("sync_shrink.title", { count: result.removed ?? 0 }),
                    content: buildShrinkContent(result),
                    onCancel: () => finish(false),
                    onConfirm: () => {
                        // 先结算 true 再关窗：卸载回调的 onClose 会被 settled 吞掉
                        finish(true);
                        modal.hideModal();
                    },
                    // 关键兜底：× / 遮罩 / Esc / 其它 hideModal → 组件卸载 → 本地保留
                    onClose: () => finish(false),
                });
            })
            .catch((error) => {
                // 弹窗没打开时**宁可保留本地**，也绝不能静默按平台删除
                logger.logError(
                    LOG_TAG,
                    error instanceof Error ? error : new Error(String(error)),
                    { message: "减少保护确认弹窗打开失败" },
                );
                finish(false);
            });
    });
}

/**
 * 标记「本次同步因减少保护而跳过」（不写 `syncedAt`，不碰内容）。
 *
 * @param sheetId 歌单 id
 */
async function markShrinkSkipped(sheetId: string): Promise<void> {
    try {
        await MusicSheet.frontend.updateSyncState(sheetId, { status: "shrinkSkipped" });
    } catch (error) {
        logger.logError(
            LOG_TAG,
            error instanceof Error ? error : new Error(String(error)),
            { sheetId, message: "写入 shrinkSkipped 状态失败" },
        );
    }
}

/**
 * **自动同步**（启动 / 打开）命中减少保护：不弹、不删，标状态 + 一次轻提示。
 *
 * @param sheet 当前歌单
 * @param outcome 同步结果（带被删条目数）
 */
async function handleAutoShrinkSkipped(
    sheet: ISyncGateSheet,
    outcome: ISheetSyncOutcome,
): Promise<void> {
    await markShrinkSkipped(sheet.id);
    const removed = outcome.removed ?? 0;
    if (removed <= 0) {
        return;
    }
    // 同一歌单的提示用固定 toastId：短时间重复同步时只保留一条
    toast.info(i18n.t("sync_shrink.auto_skipped", { count: removed }), {
        toastId: `sync-shrink-skipped:${sheet.id}`,
    });
}

/**
 * 用户确认「按平台删除」后，**关闭减少保护**重跑一次全量替换。
 *
 * 会重新请求一次平台（用户显式确认，值得多一次请求），成功后同样级联重算聚合订阅。
 *
 * @param sheetId 歌单 id
 */
async function runSyncIgnoringShrink(sheetId: string): Promise<ISyncNowResult> {
    const sheet = (MusicSheet.frontend.getAllSheets() ?? []).find(
        (item) => item?.id === sheetId,
    );
    if (!sheet) {
        return { synced: false, throttled: false, error: "歌单不存在或已被删除" };
    }
    try {
        const outcome = await syncSubscribedSheet(sheet, createSubscribedSyncDeps(true));
        if (outcome.kind === "ok") {
            if (outcome.changed) {
                try {
                    await refreshAggregatesFor(sheet);
                } catch (error) {
                    logger.logError(
                        LOG_TAG,
                        error instanceof Error ? error : new Error(String(error)),
                        { sheetId, message: "确认删除后重算聚合订阅失败" },
                    );
                }
            }
            return {
                synced: true,
                throttled: false,
                changed: outcome.changed === true,
            };
        }
        return {
            synced: false,
            throttled: false,
            error: outcome.error ?? "同步失败，稍后会自动重试",
        };
    } catch (error) {
        logger.logError(
            LOG_TAG,
            error instanceof Error ? error : new Error(String(error)),
            { sheetId, message: "确认删除后重跑同步异常" },
        );
        return {
            synced: false,
            throttled: false,
            error: `同步失败：${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

/**
 * 聚合重算的**生产依赖**（全部是本地读写，零网络请求）。
 *
 * @returns 依赖实现
 */
export function createAggregateRefreshDeps(): IAggregateRefreshDeps {
    return {
        getAllSheets: () => MusicSheet.frontend.getAllSheets(),
        getSheetSongsForMerge: (ids: readonly string[]) =>
            MusicSheet.frontend.getSheetSongsForMerge(ids),
        replaceSheetMusicList: (
            sheetId: string,
            list: IMusic.IMusicItem[],
            options: unknown,
        ) =>
            MusicSheet.frontend.replaceSheetMusicList(
                sheetId,
                list,
                options as IReplaceSheetMusicListOptions,
            ),
        updateAggregateMeta: (sheetId: string, patch: unknown) =>
            MusicSheet.frontend.updateAggregateMeta(sheetId, patch as IAggregateMetaPatch),
    };
}

/**
 * 聚合重算的单飞锁（**模块级单例**）。
 *
 * 三条路径共用同一把锁，否则「来源刚变 + 用户刚点开这张聚合 + 用户又点更新」
 * 会并发重算同一张聚合：
 * 1. 打开 / 更新聚合订阅（`syncSheetNow`）；
 * 2. 来源订阅歌单同步到新内容后的级联重算。
 *
 * 结果幂等，但每次重算都要 `bulkGet` 上千行 `musicStore`，白烧 CPU 与写盘。
 */
const aggregateRefreshLock = createAggregateRefreshLock();

/**
 * 内容有变化的订阅歌单同步完成后，重算所有引用它的聚合订阅歌单。
 *
 * 串行执行：聚合重算要读多张歌单的 `musicStore`，并发只会互相抢事务。
 * 单个聚合失败只记日志，不影响其它聚合；正在被另一条路径重算的聚合同样记一条 info 后跳过
 * （跳过**不算失败**：内容会在那条路径里落库，用户下次点开时也能补上）。
 *
 * @param sheet 刚同步成功的订阅歌单
 */
async function refreshAggregatesFor(sheet: IMusic.IDBMusicSheetItem): Promise<void> {
    const sourcePlatform = sheet.sourcePlatform;
    const sourceListId = sheet.sourceListId;
    if (!sourcePlatform || !sourceListId) {
        return;
    }
    const deps = createAggregateRefreshDeps();
    const targets = (MusicSheet.frontend.getAllSheets() ?? []).filter(
        (item) =>
            item?.type === "aggregate" &&
            item.aggregateMode === "subscribe" &&
            (item.aggregateSources ?? []).some(
                (meta) =>
                    meta?.source === sourcePlatform && meta?.sourceListId === sourceListId,
            ),
    );
    for (const target of targets) {
        if (!aggregateRefreshLock.tryAcquire(target.id)) {
            logger.logInfo(LOG_TAG, {
                message: "聚合重算进行中，级联重算跳过",
                aggregateId: target.id,
            });
            continue;
        }
        try {
            const result = await refreshAggregateSheet(target.id, deps);
            if (!result.ok) {
                logger.logError(
                    LOG_TAG,
                    new Error(
                        `聚合订阅「${target.title ?? target.id}」重算未成功：${result.reason ?? "未知原因"}`,
                    ),
                );
            }
        } catch (error) {
            logger.logError(
                LOG_TAG,
                error instanceof Error ? error : new Error(String(error)),
                { aggregateId: target.id },
            );
        } finally {
            aggregateRefreshLock.release(target.id);
        }
    }
}

/**
 * 模块级单例决策层。
 *
 * 为什么是单例：节流窗口与聚合互斥锁都必须是**全应用唯一**的 ——
 * 页面各建一份的话，「打开歌单」与「点更新」会各自算各自的 1 分钟，等于没节流。
 */
let gateSingleton: ISheetSyncGate | null = null;
/** 是否已由 `setupSheetSyncCoordinator()` 装配过（只用于日志与防重） */
let coordinatorReady = false;

/**
 * 取（必要时创建）决策层单例。
 *
 * 懒创建是安全的：所有依赖都是「调用时才读」的闭包
 * （`getAllSheets()` / `getConfig()`），不会在 import 期抓快照。
 *
 * @returns 决策层句柄
 */
export function getSheetSyncGate(): ISheetSyncGate {
    if (gateSingleton) {
        return gateSingleton;
    }
    gateSingleton = createSheetSyncGate({
        getSheet: (sheetId: string) =>
            (MusicSheet.frontend.getAllSheets() ?? []).find(
                (item) => item?.id === sheetId,
            ) as ISyncGateSheet | undefined,
        listSheets: () => (MusicSheet.frontend.getAllSheets() ?? []) as ISyncGateSheet[],
        syncSubscribed: (sheet) =>
            syncSubscribedSheet(sheet, createSubscribedSyncDeps()),
        refreshAggregate: (sheetId: string) =>
            refreshAggregateSheet(sheetId, createAggregateRefreshDeps()),
        throttle: createSyncThrottle({ windowMs: readMinIntervalMs }),
        aggregateLock: aggregateRefreshLock,
        isAutoSyncEnabled,
        onSourceChanged: (sheet) =>
            refreshAggregatesFor(sheet as IMusic.IDBMusicSheetItem),
        // 自动同步（启动 / 打开）命中减少保护：不弹、不删，标 shrinkSkipped + 轻提示
        onShrinkSkipped: (sheet, outcome) => handleAutoShrinkSkipped(sheet, outcome),
        onInfo: (message) => {
            logger.logInfo(LOG_TAG, message);
        },
        onError: (message, error) => {
            logger.logError(
                LOG_TAG,
                error instanceof Error ? error : new Error(String(error)),
                { message },
            );
        },
    });
    return gateSingleton;
}

/**
 * **唯一的同步入口**：启动 / 打开 / 手动「更新」全走这里。
 *
 * 语义（细节见 `sync-gate.ts`）：
 * - 同一歌单 1 分钟内只发一次网络请求（`throttled: true` 表示被拦下）；
 * - 聚合订阅走本地重算，不发网络、不受 1 分钟窗口限制；
 * - 历史伪协议订阅（`melodock://…`）一个请求都不发；
 * - 自动同步总开关关掉时，`startup` / `open` 直接 no-op，`manual` 仍可用。
 *
 * **永不 reject**：失败信息在返回值的 `error` 里（UI 直接 toast）。
 *
 * @param sheetId 歌单 id
 * @param reason 触发来源
 * @returns 结构化结果
 *
 * @example
 * // 页头「更新」按钮
 * const result = await syncSheetNow(sheet.id, "manual");
 * if (result.throttled) {
 *     toast.info("同步太频繁，请等 1 分钟后再试");
 * } else if (!result.synced) {
 *     toast.error(result.error ?? "同步失败");
 * } else {
 *     toast.success(result.changed ? "已同步最新内容" : "已是最新");
 * }
 */
export async function syncSheetNow(
    sheetId: string,
    reason: SheetSyncTrigger,
): Promise<ISyncNowResult> {
    try {
        const result = await getSheetSyncGate().syncNow(sheetId, reason);
        if (!result.confirmDecrease) {
            return result;
        }
        /**
         * —— 减少保护命中（W5）——
         *
         * 此时写入层一行未写。自动触发（`startup` / `open`）已经由 gate 的
         * `onShrinkSkipped` 标成跳过；只有手动「更新」才弹窗询问用户。
         */
        if (reason !== "manual") {
            return { ...result, confirmDecrease: false, shrinkSkipped: true };
        }
        const confirmed = await askShrinkDecision(result);
        if (!confirmed) {
            // 本地保留：不删任何内容，只把状态标成「本次已跳过」（不写 syncedAt）
            await markShrinkSkipped(sheetId);
            return { synced: true, throttled: false, changed: false };
        }
        // 按平台删除：关闭 guard 重跑全量替换
        return await runSyncIgnoringShrink(sheetId);
    } catch (error) {
        // 决策层承诺不 reject；这里只是最后一道保险，避免 UI 出现未捕获的 Promise
        logger.logError(
            LOG_TAG,
            error instanceof Error ? error : new Error(String(error)),
            { sheetId, reason },
        );
        return {
            synced: false,
            throttled: false,
            error: `同步失败：${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

/**
 * 启动时的「逐个同步一次」（a）。**不阻塞**调用方，失败只记日志。
 *
 * @returns 批次结果（诊断 / 单测用）
 *
 * @example
 * // bootstrap.ts
 * await MusicSheet.frontend.setupMusicSheets();
 * setupSheetSyncCoordinator();
 */
export function runStartupSheetSync(): Promise<IStartupSyncResult> {
    return getSheetSyncGate().runStartupSync();
}

/**
 * **装配同步协调器**（`bootstrap.ts` 在歌单 store 就绪后调用）。
 *
 * 与改造前的 `setupSheetSyncScheduler()` 的差别：
 * - **不再创建任何定时器 / 不再周期性轮询**（用户裁决：每分钟同步没必要且增加风控）；
 * - 只在装配完成时触发**一次**启动同步，之后完全靠事件（打开 / 手动更新）驱动；
 * - 配置变更不需要监听：总开关与最小间隔都是「每次判定时现读」，天然实时生效。
 *
 * @returns `stop()`：清空节流状态（热重载 / 单测用）
 */
export function setupSheetSyncCoordinator(): { stop(): void } {
    const gate = getSheetSyncGate();
    if (coordinatorReady) {
        logger.logInfo(LOG_TAG, { message: "同步协调器已装配过，跳过重复初始化" });
        return {
            stop(): void {
                gate.reset();
            },
        };
    }
    coordinatorReady = true;

    logger.logInfo(LOG_TAG, {
        message: "订阅同步协调器已装配（事件驱动：启动一次 + 打开一次 + 手动更新，无定时轮询）",
        minIntervalMs: readMinIntervalMs(),
        autoSync: isAutoSyncEnabled(),
    });

    /**
     * 启动同步**不 await**：bootstrap 之后还有一长串初始化（下载器 / 本地音乐 / 预加载），
     * 让「逐个同步 5 个歌单」挡在首屏前面是不可接受的。
     * 串行与间隔由决策层保证，这里只兜住异常。
     */
    void runStartupSheetSync().catch((error) => {
        logger.logError(
            LOG_TAG,
            error instanceof Error ? error : new Error(String(error)),
            { message: "启动同步批次异常" },
        );
    });

    return {
        stop(): void {
            coordinatorReady = false;
            gate.reset();
            logger.logInfo(LOG_TAG, { message: "订阅同步协调器已停止（节流状态已清空）" });
        },
    };
}

export { syncSubscribedSheet, createSheetSyncGate, createSyncThrottle };
export type {
    ISheetSyncOutcome,
    ISubscribedSyncDeps,
    ISyncGateSheet,
    ISheetSyncGate,
    ISyncNowResult,
    IStartupSyncResult,
    SheetSyncTrigger,
};

/**
 * 订阅源地址的生成 / 解析（feed / 榜单 / 直取三类伪协议）。
 *
 * ⚠️ feed 与榜单两种伪协议都**只剩历史兼容**：按产品裁决（2026-11-08），
 * 每日推荐 / 热歌 / 新歌 / 排行榜属于周期性内容，只能收藏为快照、不再提供订阅入口，
 * 因此不会产生新的这两类伪协议订阅。导出这些函数是为了解析 / 展示库里已有的旧订阅
 * （以及单测），不是给新功能用的。
 *
 * ✅ **直取平台（`melodock://sheet/...`，波点）是在用的**：它表示「按平台 + id
 * 调适配器 `getSheetDetail`」，与上面两类「周期性内容的快照」语义不同，
 * 同步决策层不会跳过它。
 *
 * 统一从这里出口，调用方（订阅入口、导入页、复制链接）不用知道这些函数
 * 具体住在 `subscribed-sync.ts` / `save-as.ts` / `sheet-url.ts` —— 也避免有人自己去拼字符串，
 * 拼错一个分隔符就会变成一条永远同步失败的订阅。
 */
export {
    buildFeedSourceUrl,
    isLegacyPseudoSourceUrl,
    parseFeedSourceUrl,
    parseToplistSourceUrl,
    FEED_SOURCE_PREFIX,
    TOPLIST_SOURCE_PREFIX,
} from "./subscribed-sync";
/** 榜单地址的生成侧（字面量定义在 `save-as`，与解析侧共用同一前缀常量） */
export { buildToplistSourceUrl } from "../save-as";
/** 直取平台订阅源（波点）：生成 / 解析 / 判定都在 `sheet-url`，前缀与平台白名单只在那里定义一份 */
export {
    buildDirectSheetSourceUrl,
    isDirectSheetSourceUrl,
    parseDirectSheetSourceUrl,
    DIRECT_SHEET_SOURCE_PREFIX,
    DIRECT_SHEET_SOURCE_PLATFORMS,
} from "../sheet-url";

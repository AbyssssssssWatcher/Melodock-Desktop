/**
 * @file renderer/core/music-sheet/sync/shrink-guard.ts
 * @description
 * **订阅同步「减少保护」的纯判定函数**（零副作用 / 零 store / 零 Dexie / 零 i18n）。
 *
 * ## 为什么需要它
 * 订阅歌单同步走的是「全量替换」：平台返回什么，本地就变成什么。
 * 空结果已有 `allowEmpty: false` 保护，但「500 首突然变成 3 首」这种**非空骤减**
 * 会直接把本地 497 首删掉 —— 平台接口抖动、风控返回半截列表、账号切错，
 * 都会让用户看到「歌单被清空」。本模块负责在**写库之前**把这种可疑减少识别出来，
 * 交给上层弹窗确认，而不是直接删。
 *
 * ## 比较口径（与 plan W5 §7.1 对齐）
 * - **localCount**：本地 `musicList` 中合法引用（`platform` / `id` 均非空）的条数；
 * - **remoteCount**：平台返回条目**按 `platform + id` 去重**后的条数；
 * - **removed**：本地引用里，`platform + id` 不在远端集合中的条目（按首次出现去重，带标题）；
 * - **触发条件（全部满足）**：
 *   1. `threshold > 0`（`<= 0` 表示关闭保护）；
 *   2. `remoteCount > 0`（空列表交给既有 `emptyBlocked` 保护，不弹「减少」窗）；
 *   3. `localCount > 0`（新歌单 / 空歌单不可能「减少」）；
 *   4. `removed.length >= threshold`。
 *
 * > 说明：这里用 `removed.length` 而不是 `localCount - remoteCount`。
 * > 后者会把「删 10 首、同时新增 10 首」判成「没减少」，但用户实际丢失了 10 首本地内容，
 * > 恰恰是最该确认的情况。
 */

/** 参与比较的最小歌曲字段（`IMusic.IMusicItem` 的结构化子集） */
export interface IShrinkGuardItem {
    /** 平台 key（wy / tx / kg / kw …） */
    platform: string;
    /** 平台内歌曲 id */
    id: string;
    /** 歌名（弹窗展示用；调用方可能没有） */
    title?: string;
    /** 歌手（弹窗展示用；调用方可能没有） */
    artist?: string;
}

/** `evaluateSyncShrink` 的入参 */
export interface IEvaluateSyncShrinkInput {
    /** 本地当前歌单引用 */
    localItems: readonly IShrinkGuardItem[];
    /** 平台本次返回的歌曲 */
    remoteItems: readonly IShrinkGuardItem[];
    /** 触发阈值（`<= 0` 关闭保护） */
    threshold: number;
}

/** `evaluateSyncShrink` 的返回值 */
export interface IEvaluateSyncShrinkResult {
    /** 是否应拦截本次全量替换 */
    shrink: boolean;
    /** 本地合法引用条数 */
    localCount: number;
    /** 平台返回去重后的条数 */
    remoteCount: number;
    /** 本地有、平台没有的条目（首次出现去重，供弹窗逐行展示） */
    removed: IShrinkGuardItem[];
}

/** 阈值缺失 / 非法时的默认值（与配置默认值一致） */
export const DEFAULT_SYNC_SHRINK_THRESHOLD = 5;

/**
 * 把任意输入收敛成可用阈值。
 *
 * - 非有限值（缺失 / `NaN` / `Infinity`）→ `fallback`（默认 5）；
 * - 其余向下取整（`3.9 → 3`）；`<= 0` 原样保留，表示关闭保护。
 *
 * @param raw 原始值（通常来自配置）
 * @param fallback 非法时的回退值
 */
export function normalizeSyncShrinkThreshold(
    raw: unknown,
    fallback: number = DEFAULT_SYNC_SHRINK_THRESHOLD,
): number {
    const value = Number(raw);
    if (!Number.isFinite(value)) {
        return fallback;
    }
    return Math.floor(value);
}

/**
 * 生成比较用的主键（与 `write-service.refKey` 同口径：`platform\u0000id`）。
 *
 * 用 `\u0000` 分隔：平台 key 与歌曲 id 都是普通字符串，不会包含 NUL，
 * 比 `${platform}:${id}` 更安全（后者在 id 里带冒号时可能碰撞）。
 *
 * @param item 歌曲引用
 */
export function syncShrinkRefKey(item: { platform: string; id: string }): string {
    return `${item.platform}\u0000${item.id}`;
}

/** 合法引用（`platform` / `id` 都是非空字符串） */
function isValidRef(item: IShrinkGuardItem | null | undefined): item is IShrinkGuardItem {
    return (
        !!item &&
        typeof item.platform === "string" &&
        !!item.platform &&
        typeof item.id === "string" &&
        !!item.id
    );
}

/**
 * 判断「本次同步会删掉多少本地歌曲」，并给出被删列表。
 *
 * **纯函数**：不读配置、不打日志、不写库 —— 同样的输入永远得到同样的输出，
 * 便于单测与在写入层复用。
 *
 * @param input 本地 / 远端列表与阈值
 * @returns 是否拦截 + 计数 + 被删条目
 *
 * @example
 * // 本地 100 首，平台返回 90 首（少 10 首），阈值 5 → 拦截
 * const result = evaluateSyncShrink({ localItems, remoteItems, threshold: 5 });
 * // { shrink: true, localCount: 100, remoteCount: 90, removed: [10 首] }
 *
 * @example
 * // 平台返回空数组 / 本地为空 / 阈值 <= 0 → 不拦截
 * evaluateSyncShrink({ localItems, remoteItems: [], threshold: 5 }).shrink === false;
 */
export function evaluateSyncShrink(
    input: IEvaluateSyncShrinkInput,
): IEvaluateSyncShrinkResult {
    const localItems = Array.isArray(input?.localItems) ? input.localItems : [];
    const remoteItems = Array.isArray(input?.remoteItems) ? input.remoteItems : [];
    const threshold = normalizeSyncShrinkThreshold(input?.threshold);

    const remoteKeys = new Set<string>();
    for (const item of remoteItems) {
        if (isValidRef(item)) {
            remoteKeys.add(syncShrinkRefKey(item));
        }
    }

    const seenLocalKeys = new Set<string>();
    const removed: IShrinkGuardItem[] = [];
    let localCount = 0;

    for (const item of localItems) {
        if (!isValidRef(item)) {
            continue;
        }
        localCount += 1;
        const key = syncShrinkRefKey(item);
        if (seenLocalKeys.has(key)) {
            // 本地重复引用只算一次「被删」，避免弹窗里同一首歌出现多行
            continue;
        }
        seenLocalKeys.add(key);
        if (!remoteKeys.has(key)) {
            removed.push({
                platform: item.platform,
                id: item.id,
                ...(typeof item.title === "string" ? { title: item.title } : {}),
                ...(typeof item.artist === "string" ? { artist: item.artist } : {}),
            });
        }
    }

    const remoteCount = remoteKeys.size;
    const shrink =
        threshold > 0 &&
        remoteCount > 0 &&
        localCount > 0 &&
        removed.length >= threshold;

    return { shrink, localCount, remoteCount, removed };
}
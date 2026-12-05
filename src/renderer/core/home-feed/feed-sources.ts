/**
 * @file renderer/core/home-feed/feed-sources.ts
 * @description
 * 三类 feed（每日推荐 / 热歌速递 / 新歌推荐）**「来源」窗口**的纯逻辑：
 * 每个栏目能选哪些来源、配置键是哪个、勾选 / 拖动顺序怎么落盘。
 *
 * ## 为什么单独一个文件
 * 「来源」窗口是三栏共用的一个 UI，但三栏的**可选来源不同**：
 * - `daily`：四家有账号日推能力的平台 + `md`（本地候选池）；
 * - `hot` / `new`：只有实现了 `getFeed` 的三家（`FEED_PLATFORMS`）——
 *   波点没有热歌 / 新歌接口，MD 也没有对应语义，列上去只会永远取不到歌。
 *
 * 这些判定既被 UI（勾选 / 拖动）用，也被取数侧（`loadFeed` 的 `platforms`）用，
 * 放一份在这里，两边不会各写一份字面量。
 *
 * ## 纯函数、零 IO
 * 除了 {@link readFeedSources}（惰性 require `app-config`，永不抛异常）之外，
 * 本文件不碰 `window` / Dexie / i18n，`node:test` 可直接跑。
 */

import { DAILY_SOURCE_MD, DAILY_SOURCE_PLATFORMS } from "./daily-all";
import { FEED_PLATFORMS, type FeedPlatform } from "./platforms";
import type { FeedKind } from "./merge";

/** 「来源」窗口里的一行（顺序即用户拖出来的顺序） */
export interface IFeedSourceItem {
    /** 来源 key（平台 key 或 `md`） */
    key: string;
    /** 是否勾选 */
    checked: boolean;
}

/** 三类栏目各自写哪个配置键 */
export type FeedSourceConfigKey =
    | "recommend.dailySources"
    | "recommend.hotSources"
    | "recommend.newSources";

/**
 * 某一栏**能勾选**的来源（顺序 = 默认顺序）。
 *
 * @param kind 栏目
 * @returns 来源 key 列表（`daily` 含 `md`，`hot` / `new` 只有三家 feed 平台）
 */
export function getFeedSourceOptions(kind: FeedKind): string[] {
    return kind === "daily"
        ? [...DAILY_SOURCE_PLATFORMS, DAILY_SOURCE_MD]
        : [...FEED_PLATFORMS];
}

/**
 * 某一栏的来源配置键。
 *
 * @param kind 栏目
 */
export function getFeedSourceConfigKey(kind: FeedKind): FeedSourceConfigKey {
    if (kind === "daily") {
        return "recommend.dailySources";
    }
    return kind === "hot" ? "recommend.hotSources" : "recommend.newSources";
}

/**
 * 归一配置里的来源列表。
 *
 * 口径（遵守「禁止静默修正」）：
 * - 只保留**该栏认识**的 key；不认识的 key 记入 `dropped` 交给调用方计数告警；
 * - 去重、保持配置里的原顺序；
 * - **不补齐**没勾的来源 —— 补齐是 UI 层的事（`buildFeedSourceItems`），落盘只存勾选的。
 *
 * @param kind 栏目
 * @param raw 配置原始值（可能是 `undefined` / 非数组脏数据）
 * @returns 归一后的勾选列表 + 被丢弃的 key
 */
export function normalizeFeedSources(
    kind: FeedKind,
    raw: unknown,
): { sources: string[]; dropped: string[] } {
    const options = getFeedSourceOptions(kind);
    const sources: string[] = [];
    const dropped: string[] = [];
    if (!Array.isArray(raw)) {
        return { sources, dropped };
    }
    for (const item of raw) {
        const key = typeof item === "string" ? item.trim() : "";
        if (!key) {
            continue;
        }
        if (!options.includes(key)) {
            if (!dropped.includes(key)) {
                dropped.push(key);
            }
            continue;
        }
        if (!sources.includes(key)) {
            sources.push(key);
        }
    }
    return { sources, dropped };
}

/**
 * 把配置变成「来源」窗口的完整行列表（**所有可选项都在**，未勾的排在已勾之后）。
 *
 * 为什么不能只渲染勾选项：用户要能在窗口里看到全部平台并随时勾上；
 * 顺序 = 配置里的勾选顺序 + 其余可选项按默认顺序补在后面。
 *
 * @param kind 栏目
 * @param configured 配置里的勾选列表（可为空 / 脏数据）
 * @returns 行列表（长度恒等于 {@link getFeedSourceOptions} 的长度）
 */
export function buildFeedSourceItems(
    kind: FeedKind,
    configured: readonly string[] | null | undefined,
): IFeedSourceItem[] {
    const options = getFeedSourceOptions(kind);
    const selected = (configured ?? []).filter(
        (key): key is string => typeof key === "string" && options.includes(key),
    );
    const ordered = [
        ...selected,
        ...options.filter((key) => !selected.includes(key)),
    ];
    return ordered.map((key) => ({ key, checked: selected.includes(key) }));
}

/**
 * 行列表 → 落盘值（只存勾选的，保持当前顺序）。
 *
 * @param items 行列表
 * @returns 勾选的 key 列表
 */
export function serializeFeedSourceItems(items: readonly IFeedSourceItem[]): string[] {
    return (items ?? []).filter((item) => item?.checked).map((item) => item.key);
}

/**
 * 勾选 / 取消某一行。
 *
 * **至少保留一个来源**：取消最后一个勾选项时返回 `null`（调用方据此拒绝并提示），
 * 绝不落一份空配置 —— 空配置等于这一栏永远取不到歌。
 *
 * @param items 当前行列表
 * @param key 要切换的来源
 * @returns 新的行列表；会清空时返回 `null`
 */
export function toggleFeedSourceItem(
    items: readonly IFeedSourceItem[],
    key: string,
): IFeedSourceItem[] | null {
    const target = (items ?? []).find((item) => item.key === key);
    if (!target) {
        return null;
    }
    const next = items.map((item) =>
        item.key === key ? { ...item, checked: !item.checked } : item,
    );
    if (next.every((item) => !item.checked)) {
        return null;
    }
    return next;
}

/**
 * 拖动排序：把 `fromIndex` 那一行移到 `toIndex`。
 *
 * @param items 当前行列表
 * @param fromIndex 拖起的下标
 * @param toIndex 落点下标
 * @returns 新行列表；下标非法 / 相同时返回 `null`（调用方不落盘）
 */
export function moveFeedSourceItem(
    items: readonly IFeedSourceItem[],
    fromIndex: number,
    toIndex: number,
): IFeedSourceItem[] | null {
    const list = [...(items ?? [])];
    if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= list.length ||
        toIndex >= list.length ||
        fromIndex === toIndex
    ) {
        return null;
    }
    const [moved] = list.splice(fromIndex, 1);
    list.splice(toIndex, 0, moved);
    return list;
}

/**
 * 读某一栏**当前勾选且顺序如用户所拖**的来源（生产实现，永不抛异常）。
 *
 * 读不到配置 / 配置是空数组时回落到「全部可选项」并告警：
 * 这一栏宁可多取几家，也不能因为一次读配置失败整页空白。
 *
 * @param kind 栏目
 * @returns 勾选的来源 key（顺序即用户拖出来的顺序）
 */
export function readFeedSources(kind: FeedKind): string[] {
    const options = getFeedSourceOptions(kind);
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: AppConfig } = require("@shared/app-config/renderer") as {
            default: typeof import("@shared/app-config/renderer").default;
        };
        const raw = AppConfig.getConfig(getFeedSourceConfigKey(kind));
        if (raw === undefined || raw === null) {
            return options;
        }
        const { sources, dropped } = normalizeFeedSources(kind, raw);
        if (dropped.length > 0) {
            console.warn(
                `[home-feed] ${getFeedSourceConfigKey(kind)} 含 ${dropped.length} 个该栏不认识的来源 key，` +
                    `已忽略：${dropped.join(", ")}`,
            );
        }
        if (sources.length === 0) {
            console.warn(
                `[warn] ${getFeedSourceConfigKey(kind)} 没有任何可用来源，已回落到全部默认来源：` +
                    `回落默认=${JSON.stringify(options)}`,
            );
            return options;
        }
        return sources;
    } catch (error) {
        console.warn(`[home-feed] 读取 ${kind} 来源配置失败（按默认处理）`, error);
        return options;
    }
}

/**
 * 把某一栏的来源列表收敛成 `loadFeed` 能吃的平台参数（`hot` / `new` 用）。
 *
 * 口径：与 {@link FEED_PLATFORMS} 取交集 —— 只有这三家真的实现了 `getFeed`，
 * `md` / 波点 / 任何脏 key 一律丢掉（`daily` 不走这里：它有自己的取数链路，
 * 来源里还带 `md`）。
 *
 * @param kind 栏目
 * @param sources 来源 key（可含脏值）
 * @returns 合法的 feed 平台列表（顺序保持输入顺序）
 */
export function toFeedPlatforms(
    kind: FeedKind,
    sources: readonly string[] | null | undefined,
): FeedPlatform[] {
    const options = getFeedSourceOptions(kind);
    const result: FeedPlatform[] = [];
    for (const key of sources ?? []) {
        if (
            typeof key === "string" &&
            options.includes(key) &&
            (FEED_PLATFORMS as readonly string[]).includes(key) &&
            !result.includes(key as FeedPlatform)
        ) {
            result.push(key as FeedPlatform);
        }
    }
    return result;
}

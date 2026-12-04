/**
 * @file renderer/core/like-sync/platform-like-settings.ts
 * @description
 * 「平台♥️歌曲管理」弹窗的**配置层**：6 个平台的展示顺序、要拉取哪几家（勾选集合），
 * 以及「是否开启同步」的读取 / 写入。纯函数做归一与排序，持久化走仓库既有的
 * `window.localStorage`（与 `fallback-mirror.ts` / `liked-source-record.ts` 同一个套路），
 * 同步开关本身复用既有配置 `playMusic.syncFavoriteToPlatform`（不新造存储）。
 *
 * ## ⚠️ 三套顺序，禁止互相引用（这是本仓库反复踩过的坑）
 *
 * | 常量 | 语义 | 首元素 | 谁在用 |
 * | --- | --- | --- | --- |
 * | 本文件的 {@link PLATFORM_LIKE_DEFAULT_ORDER} | 弹窗里 6 个平台 icon 的**默认**上下顺序（可被用户拖拽覆盖） | `md` | 本弹窗 UI / `runLikedMerge` 默认顺序 |
 * | `order-liked.ts` 的 `LIKED_TIMELINE_PLATFORM_ORDER` | 合并进本地列表时的**默认拼接顺序**（历史 T04b 的「固定时间轴」，现在只是默认值） | `wy` | `orderLikedItemsByTimeline` 的缺省值 |
 * | `fallback-order.ts` 的 `LIKE_FALLBACK_ORDER` | 点♥️写不进去时**去别家找替代音源**的重试顺序 | `tx` | T05 跨平台兜底 |
 *
 * 产品决策（本次）：用户拖拽定义的平台顺序**取代** T04b 的「固定时间轴顺序」——
 * 合并时的拼接顺序由本弹窗配置决定；但当用户还没配置（默认值）时，
 * 顺序回落成 {@link PLATFORM_LIKE_DEFAULT_ORDER}（`md / tx / wy / qishui / kg / bodian`）。
 * **兜底顺序 `LIKE_FALLBACK_ORDER` 不受任何影响，也绝不被本文件引用**（用例锁了这件事）。
 *
 * ## 「MD」这个平台的特殊性
 *
 * 六个平台里只有五个（QQ / 网易云 / 酷狗 / 汽水 / 波点）能真正拉取「我喜欢」；
 * `md` 表示「MeloDock 本地归属」——它没有远端「我喜欢」可拉，所以：
 * - 它在弹窗里**可拖拽**（决定本地归属条目落在哪个位置），但**勾选框禁用**（拉不到东西）；
 * - 「关闭同步功能」时，新合并进来的条目统一归属 `md`（见 `runLikedMerge` 的 `syncEnabled`）。
 *
 * ## 纯函数、零 IO
 *
 * 归一 / 排序函数不摸 `window`、不摸 `AppConfig`，`node:test` 里可直接跑；
 * 持久化后端在 {@link createLocalStoragePlatformLikeSettingsBackend} 里**惰性**摸 `window`。
 */

import { LIKE_SYNC_PLATFORMS } from "./index";

/**
 * 弹窗里 6 个平台的**默认**上下顺序（用户拖拽后会被其自定义顺序覆盖）。
 *
 * 默认按产品给的展示顺序：MD、QQ、网易云、汽水、酷狗、波点。
 *
 * ⚠️ 这不是兜底顺序（`LIKE_FALLBACK_ORDER`），两者首元素就不同（`md` vs `tx`），
 * 也**不允许**互相引用 —— 见文件头表格。
 *
 * @type {readonly ["md", "tx", "wy", "qishui", "kg", "bodian"]}
 */
export const PLATFORM_LIKE_DEFAULT_ORDER = Object.freeze([
    "md",
    "tx",
    "wy",
    "qishui",
    "kg",
    "bodian",
] as const);

/** 弹窗顺序里认识的全部平台 key（含 `md`） */
export type PlatformLikeOrderKey = (typeof PLATFORM_LIKE_DEFAULT_ORDER)[number];

/** 「本地 / 无同步归属」的伪平台 key */
export const PLATFORM_LIKE_MD = "md" as const;

/**
 * 真正能拉取「我喜欢」的平台（不含 `md`）。
 *
 * 元素集合与 {@link LIKE_SYNC_PLATFORMS} 一致（用例锁了集合相等），
 * 但这里**独立声明**：白名单管「能不能读写」，这里管「这个弹窗能勾选谁」，
 * 语义不同，将来扩白名单时两边都要改（用例会提醒）。
 *
 * @type {readonly ["wy", "tx", "kg", "qishui", "bodian"]}
 */
export const PLATFORM_LIKE_PULLABLE_PLATFORMS = Object.freeze([
    "wy",
    "tx",
    "kg",
    "qishui",
    "bodian",
] as const);

/** 能拉取「我喜欢」的平台 key */
export type PlatformLikePullable = (typeof PLATFORM_LIKE_PULLABLE_PLATFORMS)[number];

/** 判断是否「能拉取」的平台（`md` 与脏值返回 false） */
export function isPullableLikePlatform(value: unknown): value is PlatformLikePullable {
    return (
        typeof value === "string" &&
        (PLATFORM_LIKE_PULLABLE_PLATFORMS as readonly string[]).includes(
            value.trim().toLowerCase(),
        )
    );
}

/** 判断是否是弹窗顺序里认识的平台（含 `md`） */
export function isKnownLikeOrderKey(value: unknown): value is PlatformLikeOrderKey {
    return (
        typeof value === "string" &&
        (PLATFORM_LIKE_DEFAULT_ORDER as readonly string[]).includes(value.trim().toLowerCase())
    );
}

/** 「平台♥️歌曲管理」持久化的结构 */
export interface IPlatformLikeSettings {
    /**
     * 6 个平台的自上而下顺序（**恒为 6 个**，含 `md`）。
     * 归一时认识的排前面、不认识的丢弃、缺失的按默认顺序补到末尾。
     */
    order: string[];
    /**
     * 要拉取「我喜欢」的平台集合（`PLATFORM_LIKE_PULLABLE_PLATFORMS` 的子集）。
     * 空数组 = 一家都不拉。
     */
    enabled: string[];
}

/** 持久化后端（单测注入内存；生产是 localStorage） */
export interface IPlatformLikeSettingsBackend {
    /** 读原始 JSON（读不到返回 `null`） */
    read: () => string | null;
    /** 写原始 JSON（写失败请自行吞咽，不要抛） */
    write: (raw: string) => void;
}

/** localStorage 键名（改结构时必须同步升版本号） */
export const PLATFORM_LIKE_SETTINGS_STORAGE_KEY = "melodock.like-sync.platform-settings.v1";

/** 默认配置（全部平台按默认顺序、全部可拉取平台都勾上） */
export const DEFAULT_PLATFORM_LIKE_SETTINGS: Readonly<IPlatformLikeSettings> = Object.freeze({
    order: [...PLATFORM_LIKE_DEFAULT_ORDER],
    enabled: [...PLATFORM_LIKE_PULLABLE_PLATFORMS],
});

/**
 * 把任意 `order` 归一成「6 个 key、保序、去重、补全」的数组。
 *
 * 规则：
 * 1. 只认 {@link PLATFORM_LIKE_DEFAULT_ORDER} 里的 key（`md` 也算）；
 * 2. 保留调用方给的先后（= 用户拖拽后的顺序）；
 * 3. 缺失的 key 按默认顺序补到末尾（保证弹窗永远是 6 行，不会因为旧数据少了某家就消失）。
 *
 * @param order 原始顺序（可能是脏数据）
 * @returns 归一后的 6 个 key 顺序
 */
export function normalizePlatformLikeOrder(
    order: readonly unknown[] | null | undefined,
): string[] {
    const out: string[] = [];
    for (const item of order ?? []) {
        const key = typeof item === "string" ? item.trim().toLowerCase() : "";
        if (!isKnownLikeOrderKey(key) || out.includes(key)) {
            continue;
        }
        out.push(key);
    }
    for (const key of PLATFORM_LIKE_DEFAULT_ORDER) {
        if (!out.includes(key)) {
            out.push(key);
        }
    }
    return out;
}

/**
 * 把任意 `enabled` 归一成「可拉取平台的子集」。
 *
 * - `undefined` / 非数组 → 默认**全部可拉取平台**（旧配置没有这个字段时的兼容行为）；
 * - 空数组 → **空**（用户主动一家都不勾）；
 * - 结果按 {@link PLATFORM_LIKE_PULLABLE_PLATFORMS} 的固定顺序输出（集合，顺序不影响语义，
 *   固定下来便于测试与展示一致）。
 *
 * @param enabled 原始勾选集合
 * @returns 归一后的勾选平台（固定顺序）
 */
export function normalizePlatformLikeEnabled(
    enabled: readonly unknown[] | null | undefined,
): string[] {
    if (!Array.isArray(enabled)) {
        return [...PLATFORM_LIKE_PULLABLE_PLATFORMS];
    }
    const seen = new Set<string>();
    for (const item of enabled) {
        const key = typeof item === "string" ? item.trim().toLowerCase() : "";
        if (isPullableLikePlatform(key)) {
            seen.add(key);
        }
    }
    return PLATFORM_LIKE_PULLABLE_PLATFORMS.filter((key) => seen.has(key));
}

/**
 * 归一整份配置（`order` + `enabled`）。
 *
 * @param input 原始配置（可能是 `null` / 脏结构）
 * @returns 干净的配置（永远可直接使用）
 */
export function normalizePlatformLikeSettings(input: unknown): IPlatformLikeSettings {
    const record = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    return {
        order: normalizePlatformLikeOrder(record.order as readonly unknown[] | undefined),
        enabled: normalizePlatformLikeEnabled(record.enabled as readonly unknown[] | undefined),
    };
}

/**
 * 由「6 个平台的顺序」解析出**可拉取平台**的相对顺序（去掉 `md`、去重、补全）。
 *
 * 这就是要交给 `runLikedMerge({ platformOrder })` 的东西：合并时按这个顺序拼接。
 *
 * @param order 6 个平台的顺序（可含 `md` / 脏值）
 * @returns 可拉取平台的顺序（按用户拖拽的相对先后）
 */
export function resolvePullPlatformOrder(
    order: readonly unknown[] | null | undefined,
): PlatformLikePullable[] {
    const normalized = normalizePlatformLikeOrder(order);
    const out: PlatformLikePullable[] = [];
    for (const key of normalized) {
        if (isPullableLikePlatform(key) && !out.includes(key as PlatformLikePullable)) {
            out.push(key as PlatformLikePullable);
        }
    }
    for (const key of PLATFORM_LIKE_PULLABLE_PLATFORMS) {
        if (!out.includes(key)) {
            out.push(key);
        }
    }
    return out;
}

/**
 * 把某一项从 `fromIndex` 移到 `toIndex`（用于拖拽排序），返回**新的 6 个 key 顺序**。
 *
 * 越界 / 脏值一律返回归一后的顺序（不抛异常）。
 *
 * @param order 当前顺序（会被归一）
 * @param fromIndex 拖起的位置
 * @param toIndex 放下的位置
 * @returns 移动后的顺序
 */
export function movePlatformInOrder(
    order: readonly unknown[] | null | undefined,
    fromIndex: number,
    toIndex: number,
): string[] {
    const list = normalizePlatformLikeOrder(order);
    if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= list.length ||
        toIndex >= list.length ||
        fromIndex === toIndex
    ) {
        return list;
    }
    const [moved] = list.splice(fromIndex, 1);
    list.splice(toIndex, 0, moved);
    return list;
}

/**
 * 「是否开启同步」的纯归一：只有**显式 `false`** 才算关闭，其它（`undefined` / 脏值）都算开启。
 *
 * 与 `createDefaultDeps().isEnabled` 的「缺省视为开启」同口径；
 * 真正的写请求 fail-closed 由 `like-sync/index.ts` 的 `isEnabledSafely` 负责
 * （读配置抛异常时按关闭处理），本函数只负责把配置值翻译成布尔。
 *
 * @param value 配置值
 * @returns 是否开启
 */
export function resolvePlatformLikeSyncEnabled(value: unknown): boolean {
    return value !== false;
}

/** 「平台♥️歌曲管理」配置的 store（单测可注入内存后端） */
export interface IPlatformLikeSettingsStore {
    /** 读当前配置（已归一） */
    get: () => IPlatformLikeSettings;
    /** 覆盖写入整份配置（已归一），返回落盘后的值 */
    save: (next: IPlatformLikeSettings) => IPlatformLikeSettings;
    /** 只改顺序 */
    setOrder: (order: readonly unknown[]) => IPlatformLikeSettings;
    /** 只改勾选集合 */
    setEnabled: (enabled: readonly unknown[]) => IPlatformLikeSettings;
    /** 切换某个可拉取平台的勾选状态（`md` 与脏值忽略） */
    toggle: (platform: string) => IPlatformLikeSettings;
    /** 恢复默认 */
    reset: () => IPlatformLikeSettings;
}

/**
 * 用给定后端造一个 store。
 *
 * **永不抛异常**：读写 localStorage 失败（隐私模式 / 配额满）都退化成默认值 / 静默失败。
 *
 * @param backend 持久化后端
 * @returns store
 */
export function createPlatformLikeSettingsStore(
    backend: IPlatformLikeSettingsBackend,
): IPlatformLikeSettingsStore {
    const read = (): IPlatformLikeSettings => {
        let raw: string | null = null;
        try {
            raw = backend.read();
        } catch {
            raw = null;
        }
        if (!raw) {
            return normalizePlatformLikeSettings(DEFAULT_PLATFORM_LIKE_SETTINGS);
        }
        try {
            return normalizePlatformLikeSettings(JSON.parse(raw));
        } catch {
            // 结构性损坏（手改 / 半截写入）：回默认值，绝不把坏数据继续传下去
            return normalizePlatformLikeSettings(DEFAULT_PLATFORM_LIKE_SETTINGS);
        }
    };

    const save = (next: IPlatformLikeSettings): IPlatformLikeSettings => {
        const normalized = normalizePlatformLikeSettings(next);
        try {
            backend.write(JSON.stringify(normalized));
        } catch {
            // 写失败（配额满 / 被禁用）：当前会话仍按 normalized 生效，只是下次读不到
        }
        return normalized;
    };

    return {
        get: read,
        save,
        setOrder: (order) => {
            const current = read();
            return save({ order: normalizePlatformLikeOrder(order), enabled: current.enabled });
        },
        setEnabled: (enabled) => {
            const current = read();
            return save({ order: current.order, enabled: normalizePlatformLikeEnabled(enabled) });
        },
        toggle: (platform) => {
            const key = typeof platform === "string" ? platform.trim().toLowerCase() : "";
            const current = read();
            if (!isPullableLikePlatform(key)) {
                // md 与脏值不可勾选：原样返回（但仍确保是归一后的值）
                return current;
            }
            const set = new Set(current.enabled);
            if (set.has(key)) {
                set.delete(key);
            } else {
                set.add(key);
            }
            return save({
                order: current.order,
                enabled: PLATFORM_LIKE_PULLABLE_PLATFORMS.filter((item) => set.has(item)),
            });
        },
        reset: () => save(normalizePlatformLikeSettings(DEFAULT_PLATFORM_LIKE_SETTINGS)),
    };
}

/**
 * 造生产后端：读写 `window.localStorage`。
 *
 * **惰性**摸 `window`（模块顶层不碰）：`node:test` 里没有 `window`，顶层摸会直接炸。
 *
 * @returns 后端（`window` 不存在 / 被禁用时退化为「读不到写不进」）
 */
export function createLocalStoragePlatformLikeSettingsBackend(): IPlatformLikeSettingsBackend {
    const storage = (): Storage | null => {
        try {
            if (typeof window === "undefined" || !window.localStorage) {
                return null;
            }
            return window.localStorage;
        } catch {
            // 隐私模式 / 存储被禁用：getter 本身就会抛
            return null;
        }
    };
    return {
        read: () => {
            try {
                return storage()?.getItem(PLATFORM_LIKE_SETTINGS_STORAGE_KEY) ?? null;
            } catch {
                return null;
            }
        },
        write: (raw: string) => {
            try {
                storage()?.setItem(PLATFORM_LIKE_SETTINGS_STORAGE_KEY, raw);
            } catch {
                // 配额满 / 被禁用：忽略
            }
        },
    };
}

/** 生产用的 store 单例（懒构造一次；`node:test` 走注入，不会碰它） */
let defaultStoreCache: IPlatformLikeSettingsStore | null = null;

/**
 * 取生产 store 单例。
 *
 * @returns store
 */
export function getPlatformLikeSettingsStore(): IPlatformLikeSettingsStore {
    if (!defaultStoreCache) {
        defaultStoreCache = createPlatformLikeSettingsStore(
            createLocalStoragePlatformLikeSettingsBackend(),
        );
    }
    return defaultStoreCache;
}

/**
 * 便捷读当前配置。
 *
 * @returns 当前「平台♥️歌曲管理」配置
 */
export function getPlatformLikeSettings(): IPlatformLikeSettings {
    return getPlatformLikeSettingsStore().get();
}

/**
 * 读「是否开启同步」（= 既有配置 `playMusic.syncFavoriteToPlatform`，缺省视为开启）。
 *
 * **惰性 require**：`@shared/app-config/renderer` 在模块顶层就摸 `window`，
 * `node:test` 里加载会直接炸。
 *
 * @returns 是否开启
 */
export function readPlatformLikeSyncEnabled(): boolean {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const appConfig = require("@shared/app-config/renderer")
            .default as typeof import("@shared/app-config/renderer").default;
        return resolvePlatformLikeSyncEnabled(
            appConfig.getConfig("playMusic.syncFavoriteToPlatform"),
        );
    } catch {
        // 读配置失败：按「开启」返回（只是 UI 显示），真正的写请求 fail-closed 不依赖这里
        return true;
    }
}

/**
 * 写「是否开启同步」（复用既有配置键 `playMusic.syncFavoriteToPlatform`）。
 *
 * **永不抛异常**：写失败只吞掉（UI 会通过 `useAppConfig` 的广播回落）。
 *
 * @param enabled 是否开启
 */
export function writePlatformLikeSyncEnabled(enabled: boolean): void {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const appConfig = require("@shared/app-config/renderer")
            .default as typeof import("@shared/app-config/renderer").default;
        appConfig.setConfig({ "playMusic.syncFavoriteToPlatform": enabled === true });
    } catch {
        // 忽略：不阻断用户操作
    }
}

/**
 * 断言用：可拉取平台集合与写白名单一致（导出给测试，避免测试里重复写字面量）。
 *
 * @returns {@link LIKE_SYNC_PLATFORMS} 的快照
 */
export function getLikeSyncPlatformsSnapshot(): readonly string[] {
    return [...LIKE_SYNC_PLATFORMS];
}

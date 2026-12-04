/**
 * @file renderer/core/like-sync/liked-source-record.ts
 * @description
 * 「这首歌上一次**同步落地**到了哪个平台」的**小表**（`platform:id → 平台`）。
 *
 * ## 它解决什么
 *
 * 「平台」列要按规则 b/c 显示图标：
 * - 点♥️后**同步成功** → 显示**目标平台**（跨平台兜底成功时是兜底到的那家，不是歌曲自身平台）；
 * - 没同步成功（未登录 / 开关关闭 / 不支持 / 网络失败）→ 显示 **MeloDock** 图标。
 *
 * 这两条都要求「知道同步的**结果**」。`like-sync/index.ts` 的 `lastSuccess` 只活在
 * **一次连点爆发**里（槽位一释放就没了），`fallback-mirror` 只记**跨平台兜底**落点
 * （同平台写成功它根本不记）—— 两个都不能直接当「平台」列的数据源。
 *
 * 所以这里加一张**轻量**表：键 `platform:id`，值 `{ platform, updatedAt }`。
 * 它只在**同步结束**后写一次，容量上限 {@link LIKED_SOURCE_RECORD_MAX_ENTRIES}。
 *
 * ## 为什么不是「新造一套大存储」
 *
 * - 介质与会话偏好一致：`window.localStorage`（与 `fallback-mirror` 同一个套路），
 *   **不碰 Dexie / 不建表 / 不改备份格式**；
 * - 只是**一张有上限的映射**（默认 2000 条，超出按 `updatedAt` 淘汰最旧），
 *   值里不存歌名、不存凭证、不存 id 列表；
 * - 读不到 / 写不进（隐私模式、配额满）一律当「没有记录」—— 那时「平台」列会回落到
 *   条目自身的 `platform`（见 `liked-source.ts` 的优先级 3），功能降级而不是坏掉。
 *
 * ## 失效
 *
 * - 取消收藏成功 → `forget`（歌已经不在「我喜欢」里，留着只会误导）；
 * - 记录条数超上限 → 淘汰 `updatedAt` 最旧的；
 * - 值不是认识的平台 key → 读到就当作没有（并由下一次 `remember` 覆盖）。
 *
 * 本文件**不 import** `./index`（避免 `index → record → liked-source → index` 的循环）：
 * 平台合法性由调用方（`liked-source.ts` / `index.ts`）负责，这里只做「像不像一个平台 key」
 * 的形状校验。
 */

/** localStorage 键名（改结构时必须同步升版本号） */
export const LIKED_SOURCE_RECORD_STORAGE_KEY = "melodock.like-sync.source-record.v1";

/**
 * 记录条数上限。
 *
 * 2000 条 × 约 60 字节 ≈ 120KB：即使「我喜欢」有几千首，也只留在**最近同步过**的那批；
 * 更老的条目回落到自身 `platform`（对合并来的歌完全正确，对老的手动收藏略保守）。
 */
export const LIKED_SOURCE_RECORD_MAX_ENTRIES = 2000;

/** 一条记录 */
export interface ILikedSourceRecordEntry {
    /** 上次同步落地的平台（`wy` / … / `md`） */
    platform: string;
    /** 写入时间（毫秒时间戳，淘汰用） */
    updatedAt: number;
}

/** 记录表后端（单测注入内存；生产是 localStorage） */
export interface ILikedSourceRecordBackend {
    /** 读原始 JSON（读不到返回 `null`） */
    read: () => string | null;
    /** 写原始 JSON（写失败请自行吞咽，不要抛） */
    write: (raw: string) => void;
}

/** 记录表对外接口（「平台」列与同步层只用这几个方法） */
export interface ILikedSourceRecordStore {
    /** 读某首歌的落地平台（无记录 / 脏值 → `null`） */
    get: (songKey: string) => string | null;
    /** 记下「这首歌这次落到了哪个平台」 */
    remember: (songKey: string, platform: string, updatedAt?: number) => void;
    /** 忘掉某首歌（取消收藏 / 确认不可用） */
    forget: (songKey: string) => void;
    /** 当前条数（用例断言用） */
    size: () => number;
    /** 变更版本号（`useSyncExternalStore` 的订阅快照） */
    getVersion: () => number;
    /**
     * 订阅变更（返回退订函数）。
     *
     * 组件靠它在下一次同步结束后重渲染「平台」列 —— 否则图标会停在同步前的猜测值上。
     */
    subscribe: (listener: () => void) => () => void;
}

/** 造记录表时的可选参数（单测用） */
export interface ILikedSourceRecordOptions {
    /** 条数上限（默认 {@link LIKED_SOURCE_RECORD_MAX_ENTRIES}） */
    maxEntries?: number;
    /** 当前时间（默认 `Date.now`） */
    now?: () => number;
}

/**
 * 平台 key 的形状校验（**不查白名单**，白名单在调用方）。
 *
 * @param value 原始值
 * @returns 归一后的 key；形状不对 → `""`
 */
function normalizeRecordPlatform(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    const key = value.trim().toLowerCase();
    if (!key || key.length > 24 || !/^[a-z0-9_-]+$/.test(key)) {
        return "";
    }
    return key;
}

/**
 * 把落盘的原始 JSON 解析成「key → 记录」。
 *
 * @param raw `localStorage` 里的原始串
 * @returns 解析结果（结构损坏 / 脏条目一律丢掉，不传染）
 */
function parseEntries(raw: string | null): Map<string, ILikedSourceRecordEntry> {
    const out = new Map<string, ILikedSourceRecordEntry>();
    if (!raw) {
        return out;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        // 手改 / 半截写入：整表丢掉比逐个猜安全
        return out;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return out;
    }
    for (const [songKey, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!songKey || !value || typeof value !== "object") {
            continue;
        }
        const entry = value as Partial<ILikedSourceRecordEntry>;
        const platform = normalizeRecordPlatform(entry.platform);
        const updatedAt = Number(entry.updatedAt);
        if (!platform || !Number.isFinite(updatedAt) || updatedAt <= 0) {
            continue;
        }
        out.set(songKey, { platform, updatedAt });
    }
    return out;
}

/**
 * 创建一张记录表（后端可注入）。
 *
 * @param backend 存储后端
 * @param options 上限 / 时钟
 * @returns 记录表接口（**永不抛异常**）
 */
export function createLikedSourceRecordStore(
    backend: ILikedSourceRecordBackend,
    options: ILikedSourceRecordOptions = {},
): ILikedSourceRecordStore {
    const maxEntries =
        Number.isFinite(options.maxEntries) && (options.maxEntries as number) > 0
            ? (options.maxEntries as number)
            : LIKED_SOURCE_RECORD_MAX_ENTRIES;
    const now = options.now ?? (() => Date.now());

    const entries = new Map<string, ILikedSourceRecordEntry>();
    const listeners = new Set<() => void>();
    let loaded = false;
    let version = 0;

    /** 懒加载一次（之后以内存为准） */
    const ensureLoaded = (): void => {
        if (loaded) {
            return;
        }
        loaded = true;
        let raw: string | null = null;
        try {
            raw = backend.read();
        } catch {
            raw = null;
        }
        for (const [key, value] of parseEntries(raw)) {
            entries.set(key, value);
        }
    };

    /** 整体落盘（写不进去 = 本次会话内仍然有效） */
    const persist = (): void => {
        try {
            const plain: Record<string, ILikedSourceRecordEntry> = {};
            for (const [key, value] of entries) {
                plain[key] = value;
            }
            backend.write(JSON.stringify(plain));
        } catch {
            // 配额满 / 被禁用：忽略，「平台」列会回落到自身平台
        }
    };

    /** 通知订阅者（同步层在「点♥️ → 网络返回」之后触发，UI 靠它刷新） */
    const emit = (): void => {
        version += 1;
        for (const listener of [...listeners]) {
            try {
                listener();
            } catch {
                // 单个订阅者抛异常不该影响其他人
            }
        }
    };

    /** 超上限时按 `updatedAt` 淘汰最旧的 */
    const prune = (): void => {
        if (entries.size <= maxEntries) {
            return;
        }
        const sorted = [...entries.entries()].sort(
            (left, right) => left[1].updatedAt - right[1].updatedAt,
        );
        const overflow = entries.size - maxEntries;
        for (let index = 0; index < overflow; index += 1) {
            entries.delete(sorted[index][0]);
        }
    };

    return {
        get(songKey: string): string | null {
            const key = typeof songKey === "string" ? songKey.trim() : "";
            if (!key) {
                return null;
            }
            ensureLoaded();
            const entry = entries.get(key);
            if (!entry) {
                return null;
            }
            const platform = normalizeRecordPlatform(entry.platform);
            if (!platform) {
                entries.delete(key);
                persist();
                return null;
            }
            return platform;
        },

        remember(songKey: string, platform: string, updatedAt?: number): void {
            const key = typeof songKey === "string" ? songKey.trim() : "";
            const normalized = normalizeRecordPlatform(platform);
            if (!key || !normalized) {
                // 记不住的东西就别记：宁可不显示，也不要留一条假记录
                return;
            }
            ensureLoaded();
            entries.set(key, {
                platform: normalized,
                updatedAt:
                    typeof updatedAt === "number" && Number.isFinite(updatedAt)
                        ? updatedAt
                        : now(),
            });
            prune();
            persist();
            emit();
        },

        forget(songKey: string): void {
            const key = typeof songKey === "string" ? songKey.trim() : "";
            if (!key) {
                return;
            }
            ensureLoaded();
            if (entries.delete(key)) {
                persist();
                emit();
            }
        },

        size(): number {
            ensureLoaded();
            return entries.size;
        },

        getVersion(): number {
            return version;
        },

        subscribe(listener: () => void): () => void {
            if (typeof listener !== "function") {
                return () => undefined;
            }
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
}

/**
 * 造一个**内存后端**（单测用；生产不要用 —— 那样重启就忘）。
 *
 * @returns 后端 + 当前原始串（断言落盘内容用）
 */
export function createMemoryLikedSourceRecordBackend(): ILikedSourceRecordBackend & {
    raw: () => string | null;
} {
    let raw: string | null = null;
    return {
        read: () => raw,
        write: (next: string) => {
            raw = next;
        },
        raw: () => raw,
    };
}

/**
 * 造生产后端：读写 `window.localStorage`。
 *
 * **惰性**摸 `window`（模块顶层不碰）：`node:test` 里没有 `window`，顶层摸会直接炸。
 *
 * @returns 后端（`window` 不存在 / 被禁用时退化为「读不到写不进」）
 */
export function createLocalStorageLikedSourceRecordBackend(): ILikedSourceRecordBackend {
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
                return storage()?.getItem(LIKED_SOURCE_RECORD_STORAGE_KEY) ?? null;
            } catch {
                return null;
            }
        },
        write: (raw: string) => {
            try {
                storage()?.setItem(LIKED_SOURCE_RECORD_STORAGE_KEY, raw);
            } catch {
                // 配额满 / 被禁用：忽略
            }
        },
    };
}

/** 生产用的单例（懒构造一次；`node:test` 走注入 / 内存，不会碰它） */
let defaultStoreCache: ILikedSourceRecordStore | null = null;

/**
 * 取生产记录表单例。
 *
 * @returns 记录表
 */
export function getDefaultLikedSourceRecords(): ILikedSourceRecordStore {
    if (!defaultStoreCache) {
        defaultStoreCache = createLikedSourceRecordStore(
            createLocalStorageLikedSourceRecordBackend(),
        );
    }
    return defaultStoreCache;
}

/**
 * 读「这首歌上次同步落到了哪个平台」（「平台」列的直接数据源）。
 *
 * @param songKey `platform:id`
 * @returns 平台 key / `md`；无记录 → `null`
 */
export function getLikedSourcePlatformRecord(songKey: string): string | null {
    return getDefaultLikedSourceRecords().get(songKey);
}

/**
 * 订阅记录表变更（组件用；配 `useSyncExternalStore`）。
 *
 * @param listener 回调
 * @returns 退订函数
 */
export function subscribeLikedSourceRecords(listener: () => void): () => void {
    return getDefaultLikedSourceRecords().subscribe(listener);
}

/**
 * 记录表的变更版本号（`useSyncExternalStore` 的快照）。
 *
 * @returns 版本号
 */
export function getLikedSourceRecordsVersion(): number {
    return getDefaultLikedSourceRecords().getVersion();
}

/**
 * 清空生产单例（**仅供单测**：用例之间互不影响）。
 */
export function resetDefaultLikedSourceRecords(): void {
    defaultStoreCache = null;
}
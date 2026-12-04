/**
 * @file renderer/core/like-sync/fallback-mirror.ts
 * @description
 * 「上一次这首歌兜底写到了哪个平台」的**记忆**（mirror）。
 *
 * ## 它解决什么
 *
 * 一首汽水歌点♥️，自身平台写不进去 → 兜底写到了 QQ 音乐（`tx`）。
 * 用户过一会儿取消♥️：如果下一次还从「自身平台」开始挨个试，很可能先在别的平台
 * 写一笔（甚至写不出），而真正落地的那家（QQ）没人管 —— 记忆就是用来
 * **让第二次优先走上一次成功的那家**（产品决策 ④）。
 *
 * ## 存储
 *
 * - **介质**：`window.localStorage`（与渲染层其它偏好一致：`shuffle-view/store.ts`、
 *   `use-folia-stage.ts` 都是这套，**不引入第二套持久化**）；
 * - **键名**：{@link LIKE_FALLBACK_MIRROR_STORAGE_KEY}
 *   （`melodock.like-sync.fallback-mirror.v1`，`v1` 留给以后改结构）；
 * - **值**：JSON 对象，`{ "<platform>:<songId>": { platform, songId, updatedAt } }`
 *   —— key 用**歌曲自身的** `platform:id`（`songKey`），value 记的是**落地平台**与
 *   它那边的 id（跨平台匹配出来的 id 与自身 id 不同，必须一起记住）；
 * - **上限**：{@link LIKE_FALLBACK_MIRROR_MAX_ENTRIES} 条（按 `updatedAt` 淘汰最旧的），
 *   防止「听了半年歌 → localStorage 里几万条」。
 *
 * ## 失效（任何一条命中就不再用这条记忆）
 *
 * 1. **过期**：{@link LIKE_FALLBACK_MIRROR_TTL_MS}（默认 30 天）没再成功过；
 * 2. **平台已登出 / 不可用**：编排层用 `isPlatformUsable()` 探一下，探到不可用就
 *    立刻 `forget()` 并回到正常顺序（**不去请求、不留脏记忆**）；
 * 3. **平台不再支持**：写请求回 `unsupported` → `forget()`（能力可能被下架）；
 * 4. **平台未登录**：写请求回 `not_logged_in` → `forget()`（下次别再浪费一次尝试）；
 * 5. **原平台自己写成功了**：记忆失去意义 → `forget()`；
 * 6. **数据坏了**（JSON 解析失败 / 平台 key 不认识）→ 当作没有记忆，并把整表清空。
 *
 * 全程 **永不抛异常**：localStorage 在隐私模式 / 存储被禁用时会抛，记忆只是优化，
 * 为它把「点♥️」搞崩是不可接受的。
 */

import {
    LIKE_FALLBACK_ORDER,
    normalizeLikeFallbackPlatform,
    type LikeFallbackPlatform,
} from "./fallback-order";

/** localStorage 键名（改结构时必须同步升版本号） */
export const LIKE_FALLBACK_MIRROR_STORAGE_KEY = "melodock.like-sync.fallback-mirror.v1";

/**
 * 记忆有效期（毫秒）。
 *
 * 30 天：跨平台「同一首歌」的关系本身很稳定（`cross-match` 的命中缓存是 24h），
 * 但用户可能整月不点那首歌，太久远的记忆既没用也可能指向已经变了的平台状态。
 */
export const LIKE_FALLBACK_MIRROR_TTL_MS = 30 * 24 * 60 * 60_000;

/** 记忆条数上限（超出按 `updatedAt` 淘汰最旧的） */
export const LIKE_FALLBACK_MIRROR_MAX_ENTRIES = 300;

/** 一条记忆 */
export interface ILikeFallbackMirrorEntry {
    /** 上次成功写到的平台 */
    platform: LikeFallbackPlatform;
    /** 该平台上的歌曲 id（跨平台匹配得到的 id，**不是**歌曲自身的 id） */
    songId: string;
    /** 写入时间（毫秒时间戳） */
    updatedAt: number;
}

/** 记忆的后端（单测注入内存 / 桩；生产是 localStorage） */
export interface ILikeFallbackMirrorBackend {
    /** 读原始 JSON（读不到返回 `null`） */
    read: () => string | null;
    /** 写原始 JSON（写失败请自行吞咽，不要抛） */
    write: (raw: string) => void;
}

/**
 * 记忆的对外接口（编排层只用这三个方法）。
 *
 * 方法调用顺序无关：内部有一次性的懒加载 + 每次变更都整体落盘。
 */
export interface ILikeFallbackMirrorLike {
    /** 读某首歌的记忆（过期 / 脏值返回 `null`，并顺手清掉） */
    get: (songKey: string, now?: number) => ILikeFallbackMirrorEntry | null;
    /** 记下「这首歌这次落地到了哪个平台」 */
    remember: (input: {
        songKey: string;
        platform: LikeFallbackPlatform;
        songId: string;
        updatedAt?: number;
    }) => void;
    /** 忘掉某首歌的记忆（失效条件命中时调用） */
    forget: (songKey: string) => void;
    /** 当前记忆条数（单测断言用） */
    size: () => number;
}

/** 造记忆时可选参数（单测用） */
export interface ILikeFallbackMirrorOptions {
    /** TTL（默认 {@link LIKE_FALLBACK_MIRROR_TTL_MS}） */
    ttlMs?: number;
    /** 条数上限（默认 {@link LIKE_FALLBACK_MIRROR_MAX_ENTRIES}） */
    maxEntries?: number;
    /** 当前时间（默认 `Date.now`） */
    now?: () => number;
}

/**
 * 把落盘的原始 JSON 解析成「key → 记忆」。
 *
 * 只认合法平台 key 与非空 songId；任何不合法的条目**直接丢掉**（脏数据不传染）。
 *
 * @param raw `localStorage` 里的原始串
 * @returns 解析结果（解析失败返回空表）
 */
function parseEntries(raw: string | null): Map<string, ILikeFallbackMirrorEntry> {
    const out = new Map<string, ILikeFallbackMirrorEntry>();
    if (!raw) {
        return out;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        // 结构性损坏（手改 / 半截写入）：整表丢掉比逐个猜更安全
        return out;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return out;
    }
    for (const [songKey, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!songKey || !value || typeof value !== "object") {
            continue;
        }
        const entry = value as Partial<ILikeFallbackMirrorEntry>;
        const platform = normalizeLikeFallbackPlatform(entry.platform);
        const songId = typeof entry.songId === "string" ? entry.songId.trim() : "";
        const updatedAt = Number(entry.updatedAt);
        if (!platform || !songId || !Number.isFinite(updatedAt) || updatedAt <= 0) {
            continue;
        }
        out.set(songKey, { platform, songId, updatedAt });
    }
    return out;
}

/**
 * 创建一份记忆（后端可注入）。
 *
 * @param backend 存储后端（{@link ILikeFallbackMirrorBackend}）
 * @param options TTL / 上限 / 时钟
 * @returns 记忆接口
 */
export function createLikeFallbackMirror(
    backend: ILikeFallbackMirrorBackend,
    options: ILikeFallbackMirrorOptions = {},
): ILikeFallbackMirrorLike {
    const ttlMs = Number.isFinite(options.ttlMs) && (options.ttlMs as number) > 0
        ? (options.ttlMs as number)
        : LIKE_FALLBACK_MIRROR_TTL_MS;
    const maxEntries = Number.isFinite(options.maxEntries) && (options.maxEntries as number) > 0
        ? (options.maxEntries as number)
        : LIKE_FALLBACK_MIRROR_MAX_ENTRIES;
    const now = options.now ?? (() => Date.now());

    /** 内存里的当前值（懒加载一次，之后以内存为准） */
    const entries = new Map<string, ILikeFallbackMirrorEntry>();
    /** 是否已经从后端读过（`false` 时第一次访问才读） */
    let loaded = false;

    /** 懒加载 */
    const ensureLoaded = (): void => {
        if (loaded) {
            return;
        }
        loaded = true;
        let raw: string | null = null;
        try {
            raw = backend.read();
        } catch {
            // 隐私模式 / 存储被禁用：当作没有记忆
            raw = null;
        }
        for (const [key, value] of parseEntries(raw)) {
            entries.set(key, value);
        }
    };

    /** 整体落盘（失败 = 本次会话内仍然有效） */
    const persist = (): void => {
        try {
            const plain: Record<string, ILikeFallbackMirrorEntry> = {};
            for (const [key, value] of entries) {
                plain[key] = value;
            }
            backend.write(JSON.stringify(plain));
        } catch {
            // 写不进去就算了：记忆是优化，不能影响点♥️
        }
    };

    /** 超出上限时按 `updatedAt` 淘汰最旧的（O(n log n)，n ≤ 300 级别） */
    const prune = (): boolean => {
        if (entries.size <= maxEntries) {
            return false;
        }
        const sorted = [...entries.entries()].sort(
            (left, right) => left[1].updatedAt - right[1].updatedAt,
        );
        const overflow = entries.size - maxEntries;
        for (let index = 0; index < overflow; index += 1) {
            entries.delete(sorted[index][0]);
        }
        return true;
    };

    return {
        get(songKey: string, at?: number): ILikeFallbackMirrorEntry | null {
            const key = String(songKey ?? "").trim();
            if (!key) {
                return null;
            }
            ensureLoaded();
            const entry = entries.get(key);
            if (!entry) {
                return null;
            }
            const timestamp = typeof at === "number" && Number.isFinite(at) ? at : now();
            // ①②：过期 / 平台 key 变了（结构升级）→ 当场清掉，下次不再惦记
            if (timestamp - entry.updatedAt > ttlMs || !LIKE_FALLBACK_ORDER.includes(entry.platform)) {
                entries.delete(key);
                persist();
                return null;
            }
            return { ...entry };
        },

        remember(input): void {
            const key = String(input?.songKey ?? "").trim();
            const platform = normalizeLikeFallbackPlatform(input?.platform);
            const songId = typeof input?.songId === "string" ? input.songId.trim() : "";
            if (!key || !platform || !songId) {
                // 记不住的东西就别记：宁可下次多试一次，也不留一条假记忆
                return;
            }
            ensureLoaded();
            entries.set(key, {
                platform,
                songId,
                updatedAt:
                    typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt)
                        ? input.updatedAt
                        : now(),
            });
            prune();
            persist();
        },

        forget(songKey: string): void {
            const key = String(songKey ?? "").trim();
            if (!key) {
                return;
            }
            ensureLoaded();
            if (entries.delete(key)) {
                persist();
            }
        },

        size(): number {
            ensureLoaded();
            return entries.size;
        },
    };
}

/**
 * 造一个**内存后端**（单测用；生产不要用 —— 那样重启就忘）。
 *
 * @returns 后端 + 当前原始串（断言落盘内容用）
 */
export function createMemoryMirrorBackend(): ILikeFallbackMirrorBackend & {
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
 * 造 production 后端：读写 `window.localStorage`。
 *
 * **惰性**摸 `window`（模块顶层不碰）：`node:test` 里没有 `window`，顶层摸会直接炸。
 *
 * @returns 后端（`window` 不存在 / 被禁用时退化为「读不到写不进」，即无记忆）
 */
export function createLocalStorageMirrorBackend(): ILikeFallbackMirrorBackend {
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
                return storage()?.getItem(LIKE_FALLBACK_MIRROR_STORAGE_KEY) ?? null;
            } catch {
                return null;
            }
        },
        write: (raw: string) => {
            try {
                storage()?.setItem(LIKE_FALLBACK_MIRROR_STORAGE_KEY, raw);
            } catch {
                // 配额满 / 被禁用：忽略
            }
        },
    };
}

/** 生产用的记忆单例（懒构造一次；`node:test` 走注入，不会碰它） */
let defaultMirrorCache: ILikeFallbackMirrorLike | null = null;

/**
 * 取生产记忆单例。
 *
 * @returns 记忆接口
 */
export function getDefaultLikeFallbackMirror(): ILikeFallbackMirrorLike {
    if (!defaultMirrorCache) {
        defaultMirrorCache = createLikeFallbackMirror(createLocalStorageMirrorBackend());
    }
    return defaultMirrorCache;
}
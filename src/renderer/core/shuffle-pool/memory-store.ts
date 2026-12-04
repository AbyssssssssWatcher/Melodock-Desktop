/**
 * @file renderer/core/shuffle-pool/memory-store.ts
 * @description
 * 池子的**内存版 `IPoolStore`**：本机 IndexedDB 打不开时的降级实现。
 *
 * ## 为什么需要它
 *
 * 真机事故（1.1.5，Windows）：`indexedDB.open("melodock-shuffle-pool")` 抛
 * `UnknownError: Internal error opening backing store for indexedDB.open.`。
 * 池子库是**纯派生数据**（删掉只是重爬），没有理由让它把整个刷歌页拖死：
 * 退化成内存池后，本次运行照样能靠实时抓取出歌，只是重启后不保留。
 *
 * ## 语义上的两个差异（有意为之，不是 bug）
 *
 * 1. **只在本次会话有效**：进程退出即丢。派生数据 + 重启会重新爬，代价可接受；
 * 2. **不做结构化克隆**：Dexie 读出来的是副本，这里存的是同一个对象引用。
 *    现有调用方（`crawler` / `feedback` / `pickPoolSongs`）都是「读出 → 造新对象
 *    → 写回」，没有就地改行的写法；真出现就地改的代码，见 `getSong` 的注释。
 */

import type {
    IPoolMetaRow,
    IPoolPlaylistRow,
    IPoolSnapshot,
    IPoolSongRow,
    IPoolStore,
    ITagWeightRow,
} from "./types";

/**
 * 内存版存储（额外暴露 `kind` / `snapshot` / `clear`，供降级态判断与统计）。
 */
export interface IMemoryPoolStore extends IPoolStore {
    /** 固定判别字段：`store-provider` 靠它区分降级态与 Dexie */
    readonly kind: "memory";
    /**
     * 取行数快照。
     *
     * 与 Dexie 版同语义：**不抛错**，永远返回可用数字。
     *
     * @returns 行数快照
     */
    snapshot(): IPoolSnapshot;
    /** 清空（重建索引后旧内存数据必须作废，否则「看起来有数据但没落库」） */
    clear(): void;
    /**
     * 直接拿歌曲行的只读视图（调试 / 单测用）。
     *
     * @returns 全部歌曲行
     */
    peekSongs(): IPoolSongRow[];
}

/**
 * 造一个内存版池子存储。
 *
 * @returns 内存存储（空库）
 */
export function createMemoryPoolStore(): IMemoryPoolStore {
    const playlists = new Map<string, IPoolPlaylistRow>();
    const songs = new Map<string, IPoolSongRow>();
    const tagWeights = new Map<string, ITagWeightRow>();
    const meta = new Map<string, IPoolMetaRow>();

    return {
        kind: "memory",

        async getPlaylist(key: string): Promise<IPoolPlaylistRow | undefined> {
            if (typeof key !== "string") {
                return undefined;
            }
            return playlists.get(key);
        },
        async putPlaylist(row: IPoolPlaylistRow): Promise<void> {
            if (!row?.key) {
                return;
            }
            playlists.set(row.key, row);
        },

        async getSong(key: string): Promise<IPoolSongRow | undefined> {
            if (typeof key !== "string") {
                return undefined;
            }
            const row = songs.get(key);
            if (!row) {
                return undefined;
            }
            /**
             * 浅拷贝一层：`row.song` 仍是同一份引用（与 Dexie 不同），
             * 但至少保证「改 `row.state` 不会污染库里的行」——
             * 这是 `applyPoolFeedback` 唯一依赖的可变字段。
             */
            return { ...row, tags: [...(row.tags ?? [])] };
        },
        async putSong(row: IPoolSongRow): Promise<void> {
            if (!row?.key) {
                return;
            }
            songs.set(row.key, row);
        },
        async getAllSongs(): Promise<IPoolSongRow[]> {
            return [...songs.values()];
        },
        async deleteSongs(keys: string[]): Promise<void> {
            if (!Array.isArray(keys) || keys.length === 0) {
                return;
            }
            for (const key of keys) {
                songs.delete(key);
            }
        },

        async putTagWeight(row: ITagWeightRow): Promise<void> {
            if (!row?.key) {
                return;
            }
            tagWeights.set(row.key, row);
        },
        async getAllTagWeights(): Promise<ITagWeightRow[]> {
            return [...tagWeights.values()];
        },

        async getMeta<T>(key: string): Promise<T | undefined> {
            if (typeof key !== "string") {
                return undefined;
            }
            return meta.get(key)?.value as T | undefined;
        },
        async setMeta(key: string, value: unknown): Promise<void> {
            if (typeof key !== "string" || key.length === 0) {
                return;
            }
            meta.set(key, { key, value });
        },

        snapshot(): IPoolSnapshot {
            let latest: number | null = null;
            for (const row of songs.values()) {
                const updatedAt = row?.updatedAt;
                if (Number.isFinite(updatedAt) && (updatedAt as number) > 0) {
                    if (latest === null || (updatedAt as number) > latest) {
                        latest = updatedAt as number;
                    }
                }
            }
            return {
                songs: songs.size,
                playlists: playlists.size,
                tags: tagWeights.size,
                latestSongUpdatedAt: latest,
            };
        },

        clear(): void {
            playlists.clear();
            songs.clear();
            tagWeights.clear();
            meta.clear();
        },

        peekSongs(): IPoolSongRow[] {
            return [...songs.values()];
        },
    };
}

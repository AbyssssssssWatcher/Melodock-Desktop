/**
 * @file renderer/core/shuffle-pool/db.ts
 * @description
 * 池子的**独立 Dexie 库**（`melodock-shuffle-pool`）与它的 `IPoolStore` 实现。
 *
 * ## 为什么另开一个库，而不是加进 `musicSheetDB`
 *
 * 1. `db/music-sheet-db.ts` 是**独占文件**：schema 只允许一个任务改。
 *    往那里加四张表要动版本链，会跟并行开发的其他任务打起来；
 * 2. 这四张表是**纯派生数据**：删掉只是「下次重新爬一遍」，
 *    不应该进备份白名单（备份里塞 5000 首候选歌纯属浪费用户流量）；
 * 3. 池子的写入量（一轮几百行）与主库的用户数据**隔离**，
 *    池子写坏了不至于影响歌单 / 播放历史。
 *
 * ## 索引为什么这么少
 *
 * - `songs` 只按主键 `key` 取，外加 `state` / `updatedAt`（清理用）；
 *   `tags` **不建索引** —— 它是数组，Dexie 的多值索引会把 5000 首 × 3 个标签
 *   膨胀成 15000 条索引项，而查询永远是「全量读一次再内存过滤」；
 * - `playlists` 的 `fetchedAt` 索引给「24h 内不重复抓」的判断兜底（其实按主键读即可，
 *   留索引是为了将来能按时间清理歌单行）。
 *
 * ## 连接为什么不再是 `const`
 *
 * 1.1.5 真机上这个库出现 `Internal error opening backing store for indexedDB.open.`。
 * 唯一的用户可见解法是「删库重建」，而 Dexie 的实例会缓存自己的打开状态 ——
 * 删完之后**必须换一个新实例**，否则复用旧实例会继续报同一个错。
 * 所以连接改成可变绑定（{@link getPoolDB} / {@link recreatePoolDB}），
 * 由 `pool-store.ts` 的容器统一调度；本文件只提供原子的几个动作。
 */

import Dexie, { Table } from "dexie";
import {
    type IPoolMetaRow,
    type IPoolPlaylistRow,
    type IPoolSnapshot,
    type IPoolSongRow,
    type IPoolStore,
    type ITagWeightRow,
} from "./types";

/** 数据库名（改它等于丢掉所有用户的池子，不要动） */
export const POOL_DB_NAME = "melodock-shuffle-pool";

/**
 * 池子的数据库。
 *
 * 只有 version 1（新库没有历史包袱）。将来要加表 / 加索引，
 * 必须新开 `version(2)` 并**保留** `version(1)` 的声明 —— 否则 Dexie
 * 会把老库当成未知版本而删库重建（主库注释里同样的坑）。
 */
export class ShufflePoolDB extends Dexie {
    /** 抓过的歌单（防重复抓 + 记录来源标签） */
    playlists: Table<IPoolPlaylistRow, string>;
    /** 有标签的歌曲（池子主体） */
    songs: Table<IPoolSongRow, string>;
    /** 标签权重（种子命中 + 用户反馈） */
    tagWeights: Table<ITagWeightRow, string>;
    /** 运行状态 */
    meta: Table<IPoolMetaRow, string>;

    constructor() {
        super(POOL_DB_NAME);
        this.version(1).stores({
            playlists: "key, platform, tagKey, fetchedAt",
            songs: "key, state, firstSeenAt, updatedAt",
            tagWeights: "key, platform, weight, updatedAt",
            meta: "key",
        });
    }
}

/**
 * 当前连接（**模块级单例**，但可以被 {@link recreatePoolDB} 换掉）。
 *
 * 渲染进程内共用一份连接：两个 Dexie 实例连同一个库会互相阻塞 versionchange，
 * 而池子的读写都是短事务，共享一份完全够用。
 */
let poolDB = new ShufflePoolDB();

/**
 * 取当前连接。
 *
 * @returns 当前 Dexie 实例
 */
export function getPoolDB(): ShufflePoolDB {
    return poolDB;
}

/**
 * 关闭当前连接（删库前必须调，Windows 上打开着的库删不掉）。
 *
 * 失败静默：连接可能本来就没打开过。
 */
export function closePoolDB(): void {
    try {
        poolDB.close();
    } catch (error) {
        console.warn("[shuffle-pool] 关闭池子库连接失败（继续删除）", error);
    }
}

/**
 * 丢弃旧实例并新建一个（**只在删库重建后调用**）。
 *
 * 不这么做的话，旧实例内部缓存的「打开失败」状态会让后续每次操作继续报错。
 *
 * @returns 新实例
 */
export function recreatePoolDB(): ShufflePoolDB {
    closePoolDB();
    poolDB = new ShufflePoolDB();
    return poolDB;
}

/**
 * 删除整个池子库（`Dexie.delete` = `indexedDB.deleteDatabase`）。
 *
 * 池子是**纯派生数据**：删掉只是「下次重新爬一遍」，所以这是最彻底、
 * 也最安全的自我修复手段（对比「改库名」，那等于把用户已有的池子丢掉
 * 且把真因藏起来）。
 *
 * @returns 完成 Promise（可能 reject，由调用方降级）
 */
export async function deletePoolDB(): Promise<void> {
    await Dexie.delete(POOL_DB_NAME);
}

/**
 * 把数据库包成 `IPoolStore`。
 *
 * @param db 数据库（默认当前连接；单测不会走到这里）
 * @returns 存储端口
 */
export function createDexiePoolStore(
    db: ShufflePoolDB = getPoolDB(),
): IPoolStore {
    return {
        async getPlaylist(key: string): Promise<IPoolPlaylistRow | undefined> {
            return await db.playlists.get(key);
        },
        async putPlaylist(row: IPoolPlaylistRow): Promise<void> {
            await db.playlists.put(row);
        },
        async getSong(key: string): Promise<IPoolSongRow | undefined> {
            return await db.songs.get(key);
        },
        async putSong(row: IPoolSongRow): Promise<void> {
            await db.songs.put(row);
        },
        async getAllSongs(): Promise<IPoolSongRow[]> {
            return await db.songs.toArray();
        },
        async deleteSongs(keys: string[]): Promise<void> {
            if (!keys || keys.length === 0) {
                return;
            }
            await db.songs.bulkDelete(keys);
        },
        async putTagWeight(row: ITagWeightRow): Promise<void> {
            await db.tagWeights.put(row);
        },
        async getAllTagWeights(): Promise<ITagWeightRow[]> {
            return await db.tagWeights.toArray();
        },
        async getMeta<T>(key: string): Promise<T | undefined> {
            const row = await db.meta.get(key);
            return row?.value as T | undefined;
        },
        async setMeta(key: string, value: unknown): Promise<void> {
            await db.meta.put({ key, value });
        },
    };
}

/**
 * 池子的行数快照 + 最新歌曲时间（统计与冷却判断用）。
 *
 * `latestSongUpdatedAt` 是「上一轮写到一半被打断」时的兜底信号：
 * 那种情况下 `lastRunAt` 根本没有，但歌曲行是真的写进去了
 * （详见 `sync.ts` 文件头的真机事故说明）。走 `updatedAt` 索引取最后一行，
 * 不 `toArray()` 全表 —— 5000 行读出来只为取一个最大值太浪费。
 *
 * ⚠️ 本函数**只读 Dexie**，失败会把错误抛给调用方（`store-provider` 据此降级）。
 * 需要「绝不抛错」的调用方请用 `pool-store.readPoolSnapshot()`。
 *
 * @param db 数据库（默认当前连接）
 * @returns 行数 + 最新歌曲更新时间
 */
export async function readDexieSnapshot(
    db: ShufflePoolDB = getPoolDB(),
): Promise<IPoolSnapshot> {
    const [songs, playlists, tags, latest] = await Promise.all([
        db.songs.count(),
        db.playlists.count(),
        db.tagWeights.count(),
        db.songs.orderBy("updatedAt").last(),
    ]);
    const latestUpdatedAt = latest?.updatedAt;
    return {
        songs,
        playlists,
        tags,
        latestSongUpdatedAt:
            Number.isFinite(latestUpdatedAt) && (latestUpdatedAt as number) > 0
                ? (latestUpdatedAt as number)
                : null,
    };
}

/**
 * 兼容旧调用方的快照入口：读当前连接，**库不可用时返回全 0 / null，不抛错**。
 *
 * 生产代码走 `pool-store.readPoolSnapshot()`（它会在失败时降级到内存版，
 * 数字更真实）；这个保留给「只想要一个不会炸的数字」的旧路径。
 *
 * @returns 行数 + 最新歌曲更新时间
 */
export async function readPoolSnapshot(): Promise<IPoolSnapshot> {
    try {
        return await readDexieSnapshot();
    } catch (error) {
        console.warn("[shuffle-pool] 统计行数失败", error);
        return { songs: 0, playlists: 0, tags: 0, latestSongUpdatedAt: null };
    }
}

/**
 * @file renderer/core/shuffle-pool/__tests__/store-provider.test.ts
 * @description
 * 池子存储容器的**状态机**：打开成功 → Dexie；打开失败 → 内存降级；重建 → 回 Dexie。
 *
 * 这些断言对应 1.1.5 真机事故的行为修复，而且是**用户可见**的部分：
 *
 * 1. 库打不开时刷歌**不能整页不可用**（降级到内存版，读写照旧）；
 * 2. 降级只能发生一次（否则每次刷歌都卡一次 `indexedDB.open` 超时）；
 * 3. 「重建索引」必须真的删库 + **换新连接**（Dexie 实例会缓存失败状态）；
 * 4. 重建后内存版里的旧数据必须丢掉（否则「看着有歌但没落库」）。
 *
 * 全部依赖注入，零 Dexie、零 indexedDB —— 这段逻辑在真机上很难复现，
 * 只能靠单测钉住。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/store-provider.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryPoolStore, type IMemoryPoolStore } from "../memory-store";
import {
    createPoolStoreProvider,
    type IPoolStoreFailure,
    type IPoolStoreProviderDeps,
} from "../store-provider";
import type { IPoolSnapshot, IPoolSongRow, IPoolStore } from "../types";

/** 假 Dexie store（只实现被断言到的方法，其余给空实现） */
interface IFakeDexieStore extends IPoolStore {
    /** 内部行（断言用） */
    rows: Map<string, IPoolSongRow>;
}

/**
 * 造一个假 Dexie store。
 *
 * @returns 假 store
 */
function createFakeDexieStore(): IFakeDexieStore {
    const rows = new Map<string, IPoolSongRow>();
    return {
        rows,
        async getPlaylist() {
            return undefined;
        },
        async putPlaylist() {
            return undefined;
        },
        async getSong(key: string) {
            return rows.get(key);
        },
        async putSong(row: IPoolSongRow) {
            rows.set(row.key, row);
        },
        async getAllSongs() {
            return [...rows.values()];
        },
        async deleteSongs(keys: string[]) {
            for (const key of keys) {
                rows.delete(key);
            }
        },
        async putTagWeight() {
            return undefined;
        },
        async getAllTagWeights() {
            return [];
        },
        async getMeta<T>() {
            return undefined as T | undefined;
        },
        async setMeta() {
            return undefined;
        },
    };
}

/** 依赖调用计数（断言「只尝试一次」「重建真的删了库」） */
interface ICounters {
    open: number;
    close: number;
    del: number;
    recreate: number;
    /**
     * 模拟「`indexedDB.open` 实际发起过几次」。
     *
     * 生产实现里一次 `openDexie()` 内部会重试（最多 4 次 open），
     * 所以这个数和 `open`（`openDexie()` 被调用几次）不是一回事。
     */
    attempts: number;
    failures: IPoolStoreFailure[];
}

/**
 * 造一套可控的 deps。
 *
 * @param options 开关（`openFails` 打开失败；`readFails` 打开成功但读失败）
 * @returns deps + 计数器
 */
function createDeps(options: {
    openFails?: boolean;
    readFails?: boolean;
    snapshot?: () => IPoolSnapshot;
} = {}): { deps: IPoolStoreProviderDeps; counters: ICounters; state: Record<string, boolean> } {
    const counters: ICounters = {
        open: 0,
        close: 0,
        del: 0,
        recreate: 0,
        attempts: 0,
        failures: [],
    };
    /** 可被测试中途翻转的开关 */
    const state: Record<string, boolean> = {
        openFails: options.openFails === true,
        readFails: options.readFails === true,
    };
    let current = createFakeDexieStore();

    const deps: IPoolStoreProviderDeps = {
        dbName: "melodock-shuffle-pool",
        async openDexie() {
            counters.open += 1;
            if (state.openFails) {
                const error = new Error(
                    "Internal error opening backing store for indexedDB.open.",
                );
                error.name = "UnknownError";
                throw error;
            }
        },
        closeDexie() {
            counters.close += 1;
        },
        async deleteDexie() {
            counters.del += 1;
        },
        recreateDexie() {
            counters.recreate += 1;
            current = createFakeDexieStore();
        },
        createDexieStore() {
            return current;
        },
        createMemoryStore(): IMemoryPoolStore {
            return createMemoryPoolStore();
        },
        async readDexieSnapshot() {
            if (state.readFails) {
                throw new Error("Database has been closed");
            }
            return (
                options.snapshot?.() ?? {
                    songs: current.rows.size,
                    playlists: 0,
                    tags: 0,
                    latestSongUpdatedAt: null,
                }
            );
        },
        onFailure(failure) {
            counters.failures.push(failure);
        },
        getOpenAttempts: () => counters.open,
        now: () => 1000,
    };

    return { deps, counters, state };
}

/**
 * 造一行歌。
 *
 * @param key 主键
 * @returns 歌曲行
 */
function songRow(key: string): IPoolSongRow {
    return {
        key,
        song: { platform: "wy", id: key, title: key, artist: "测试歌手" },
        tags: [],
        state: "new",
        firstSeenAt: 1,
        updatedAt: 1,
    };
}

test("[SP1] 打开成功：生效实现是 Dexie，状态不降级，只打开一次", async () => {
    const { deps, counters } = createDeps();
    const provider = createPoolStoreProvider(deps);

    const first = await provider.ready();
    const second = await provider.ready();

    assert.equal(first, second);
    assert.equal(provider.getStatus().mode, "dexie");
    assert.equal(provider.getStatus().degraded, false);
    assert.equal(provider.getStatus().failure, null);
    assert.equal(counters.open, 1);
    assert.deepEqual(counters.failures, []);
});

test("[SP2] 打开失败：降级到内存版，状态可订阅，只尝试一次", async () => {
    const { deps, counters } = createDeps({ openFails: true });
    const provider = createPoolStoreProvider(deps);

    const statuses: boolean[] = [];
    provider.statusStore.onValueChange((value) => statuses.push(value.degraded));

    const store = await provider.ready();
    assert.equal(provider.getStatus().mode, "memory");
    assert.equal(provider.getStatus().degraded, true);
    assert.equal(provider.getStatus().failure?.name, "UnknownError");
    assert.equal(
        provider.getStatus().failure?.message.includes("backing store"),
        true,
    );
    assert.equal(provider.getStatus().failure?.phase, "open");
    assert.deepEqual(statuses, [true]);
    assert.equal(counters.failures.length, 1);

    // 内存版真的能用（这是「刷歌不至于整页不可用」的核心保证）
    await store.putSong(songRow("a"));
    assert.equal((await store.getAllSongs()).length, 1);
    assert.equal(provider.getStore(), store);

    // 再调 N 次 ready 不该重复 open
    await provider.ready();
    await provider.ready();
    assert.equal(counters.open, 1);
});

test("[SP3] 降级后 readSnapshot 返回内存版数字（不是全 0）", async () => {
    const { deps } = createDeps({ openFails: true });
    const provider = createPoolStoreProvider(deps);

    const store = await provider.ready();
    await store.putSong(songRow("a"));
    await store.putSong(songRow("b"));

    const snapshot = await provider.readSnapshot();
    assert.equal(snapshot.songs, 2);
    assert.equal(snapshot.latestSongUpdatedAt, 1);
});

test("[SP4] 打开成功但读失败：自动降级，快照回落到内存版（不抛错）", async () => {
    const { deps, counters } = createDeps({ readFails: true });
    const provider = createPoolStoreProvider(deps);

    const snapshot = await provider.readSnapshot();

    assert.deepEqual(snapshot, {
        songs: 0,
        playlists: 0,
        tags: 0,
        latestSongUpdatedAt: null,
    });
    assert.equal(provider.getStatus().mode, "memory");
    assert.equal(provider.getStatus().failure?.phase, "read");
    assert.equal(counters.failures.length, 1);
});

test("[SP5] 重建成功：删库 → 换连接 → 回 Dexie，内存旧数据作废", async () => {
    const { deps, counters, state } = createDeps({ openFails: true });
    const provider = createPoolStoreProvider(deps);

    // 先处于降级态，并往内存版写两首歌
    const degradedStore = await provider.ready();
    await degradedStore.putSong(songRow("a"));
    await degradedStore.putSong(songRow("b"));
    assert.equal(provider.getStatus().degraded, true);

    // 用户点了「重建索引」：这次打开会成功
    state.openFails = false;
    const rebuilt = await provider.rebuild();

    assert.equal(rebuilt, true);
    assert.equal(provider.getStatus().mode, "dexie");
    assert.equal(provider.getStatus().degraded, false);
    assert.equal(provider.getStatus().failure, null);
    assert.equal(counters.del, 1);
    assert.equal(counters.close, 1);
    assert.equal(counters.recreate, 1);
    // open 一共两次：首次失败 + 重建成功
    assert.equal(counters.open, 2);

    // 重建后再读失败 → 回到内存版，且**旧的两首歌已经没了**（否则是「假有数据」）
    state.readFails = true;
    const snapshot = await provider.readSnapshot();
    assert.equal(snapshot.songs, 0);
    assert.equal(provider.getStatus().mode, "memory");
});

test("[SP6] 重建失败（库仍然打不开）：返回 false，保持内存降级态", async () => {
    const { deps, counters } = createDeps({ openFails: true });
    const provider = createPoolStoreProvider(deps);

    await provider.ready();
    const rebuilt = await provider.rebuild();

    assert.equal(rebuilt, false);
    assert.equal(provider.getStatus().mode, "memory");
    assert.equal(provider.getStatus().degraded, true);
    assert.equal(provider.getStatus().failure?.phase, "rebuild");
    assert.equal(counters.del, 1);
    // 失败也要把「重建中」的标记复位，否则按钮永远转圈
    assert.equal(provider.getStatus().rebuilding, false);
});

test("[SP7] 并发重建只跑一次（连点按钮不会堆积删库请求）", async () => {
    const { deps, counters, state } = createDeps({ openFails: true });
    const provider = createPoolStoreProvider(deps);
    await provider.ready();

    // 这次打开会成功；第二次调用在第一次还没结束时应立即返回 false
    state.openFails = false;
    const results = await Promise.all([provider.rebuild(), provider.rebuild()]);
    assert.deepEqual(results.slice().sort(), [false, true]);
    assert.equal(counters.del, 1);
    assert.equal(provider.getStatus().mode, "dexie");
});

test("[SP8] 重建期间状态里 rebuilding 为 true（按钮置灰依据）", async () => {
    const { deps } = createDeps({ openFails: true });
    const provider = createPoolStoreProvider(deps);
    await provider.ready();

    const rebuildingFlags: boolean[] = [];
    provider.statusStore.onValueChange((value) => rebuildingFlags.push(value.rebuilding));

    await provider.rebuild();

    // 先 true（开始）后 false（结束）
    assert.equal(rebuildingFlags[0], true);
    assert.equal(rebuildingFlags[rebuildingFlags.length - 1], false);
});

test("[SP9] reset：回到初始态（单测 / 调试用）", async () => {
    const { deps, counters } = createDeps({ openFails: true });
    const provider = createPoolStoreProvider(deps);

    await provider.ready();
    assert.equal(provider.getStatus().degraded, true);

    provider.reset();
    assert.equal(provider.getStatus().degraded, false);
    assert.equal(provider.getStatus().mode, "dexie");

    // reset 后允许再尝试一次打开
    await provider.ready();
    assert.equal(counters.open, 2);
});

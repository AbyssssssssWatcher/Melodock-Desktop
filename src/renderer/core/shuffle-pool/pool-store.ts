/**
 * @file renderer/core/shuffle-pool/pool-store.ts
 * @description
 * 池子存储的**生产装配**：全项目唯一把 `db.ts`（Dexie）、`memory-store.ts`
 * （降级实现）与 `diagnostics.ts`（取证）接在一起的地方。
 *
 * ## 为什么单独一个文件
 *
 * `store-provider.ts` 是纯状态机（零 Dexie / 零单例，可在 Node 里单测），
 * 而这里全是要真实副作用的东西（`new Dexie`、`indexedDB.deleteDatabase`、
 * 往主进程写日志）。混在一起的话，单测一 import 就会把 Dexie 拖进 Node。
 *
 * ## 对外只有六个函数
 *
 * | 用途 | 函数 |
 * | --- | --- |
 * | 取「已就绪」的 store（写路径都该用这个） | {@link getReadyPoolStore} |
 * | 取「当前生效」的 store（不想等打开） | {@link getActivePoolStore} |
 * | 读行数快照 | {@link readPoolSnapshot} |
 * | 读降级状态 / 订阅 | {@link poolStoreStatusStore} / {@link getPoolStoreStatus} |
 * | 删库重建 | {@link rebuildPoolStore} |
 * | 采集并上报一次故障 | {@link reportShufflePoolFailure} |
 */

import { createDexiePoolStore, closePoolDB, deletePoolDB, getPoolDB, POOL_DB_NAME, readDexieSnapshot, recreatePoolDB } from "./db";
import { reportPoolFailure } from "./diagnostics";
import { createMemoryPoolStore } from "./memory-store";
import { withOpenRetry } from "./open-retry";
import {
    createPoolStoreProvider,
    type IPoolStoreProvider,
    type IPoolStoreStatus,
} from "./store-provider";
import type { IPoolSnapshot, IPoolStore } from "./types";

/**
 * 本次进程里为打开池子库**实际发起过几次** `indexedDB.open`。
 *
 * 只用于取证：`attempts > 1` 说明撞上了"上一个进程正在退出"的窗口
 * （重试救回来了），`attempts === 4` 说明 1.8s 内都没恢复 → 降级。
 * 这是区分「瞬时竞争」与「库真的坏了」最直接的证据。
 */
let openAttempts = 0;

/**
 * 池子库容器（生产单例）。
 *
 * 每个依赖都写得**很薄**：真正的判断（是否降级、要不要重试）全在
 * `store-provider` 里，这里只负责「调哪个 API」。
 */
const provider: IPoolStoreProvider = createPoolStoreProvider({
    dbName: POOL_DB_NAME,

    async openDexie(): Promise<void> {
        if (getPoolDB().isOpen()) {
            return;
        }
        openAttempts = 0;
        /**
         * 首次 + 3 次重试（300 / 600 / 900ms）。
         *
         * 为什么要重试：安装器强杀旧进程后立刻拉起新版本时，上一个进程的
         * LevelDB 句柄可能还没释放完，第一次 `indexedDB.open` 会报
         * `Internal error opening backing store`。那是**瞬时**竞争，不是库损坏
         * （用户实测：正常退出后重开即正常）。详见 `open-retry.ts` 文件头。
         *
         * 每次重试都**换一个新实例**：Dexie 会在实例上缓存"打开失败"的状态，
         * 复用同一个实例继续 `open()` 很可能原地失败。
         */
        await withOpenRetry(
            async () => {
                openAttempts += 1;
                const db = openAttempts === 1 ? getPoolDB() : recreatePoolDB();
                await db.open();
            },
            {
                onRetry: ({ attempt, delayMs, error }) => {
                    console.warn(
                        `[shuffle-pool] 打开候选池失败（第 ${attempt} 次），${delayMs}ms 后重试`,
                        error,
                    );
                },
            },
        );
    },

    closeDexie(): void {
        closePoolDB();
    },

    async deleteDexie(): Promise<void> {
        await deletePoolDB();
    },

    recreateDexie(): void {
        recreatePoolDB();
    },

    createDexieStore(): IPoolStore {
        return createDexiePoolStore(getPoolDB());
    },

    createMemoryStore() {
        return createMemoryPoolStore();
    },

    readDexieSnapshot(): Promise<IPoolSnapshot> {
        return readDexieSnapshot(getPoolDB());
    },

    getOpenAttempts(): number {
        return openAttempts;
    },

    onFailure(failure, error): void {
        // 上报是「尽力而为」：`reportPoolFailure` 内部已吞掉所有异常
        void reportPoolFailure(POOL_DB_NAME, error, failure.phase, undefined, {
            attempts: failure.attempts ?? null,
        });
    },
});

/** 降级状态（UI 订阅用：`shuffle-view` 的错误提示条） */
export const poolStoreStatusStore = provider.statusStore;

/**
 * 读当前降级状态。
 *
 * @returns 状态快照
 */
export function getPoolStoreStatus(): IPoolStoreStatus {
    return provider.getStatus();
}

/**
 * 取**当前生效**的 store（不会触发打开）。
 *
 * 只在「已经就绪」的同步路径用（如调试入口）；业务读写请用
 * {@link getReadyPoolStore}，否则首次调用会拿到一个还没打开的 Dexie。
 *
 * @returns 存储端口
 */
export function getActivePoolStore(): IPoolStore {
    return provider.getStore();
}

/**
 * 取**就绪**的 store：内部保证「打开失败 → 降级到内存版」这件事发生且只发生一次。
 *
 * 失败不抛错：返回的是内存版，调用方照常读写（本次会话有效）。
 *
 * @returns 存储端口
 */
export function getReadyPoolStore(): Promise<IPoolStore> {
    return provider.ready();
}

/**
 * 读池子行数快照（库坏了先降级再返回内存版快照，**绝不抛错**）。
 *
 * @returns 行数快照
 */
export function readPoolSnapshot(): Promise<IPoolSnapshot> {
    return provider.readSnapshot();
}

/**
 * 一键重建池子索引：`deleteDatabase` → 重新打开 → 恢复 Dexie。
 *
 * 池子是纯派生数据，所以这是「最彻底且无损用户资产」的修复手段。
 *
 * @returns 是否重建成功（失败时仍留在内存版，调用方应提示用户）
 */
export async function rebuildPoolStore(): Promise<boolean> {
    return await provider.rebuild();
}

/**
 * 采集并上报一次「刷歌失败」（非池子库专用：任何刷歌链路上的异常都可以送）。
 *
 * @param error 异常
 * @param phase 阶段（`load` / `append` / `open` …）
 */
export async function reportShufflePoolFailure(
    error: unknown,
    phase: "open" | "read" | "write" | "rebuild",
): Promise<void> {
    await reportPoolFailure(POOL_DB_NAME, error, phase);
}

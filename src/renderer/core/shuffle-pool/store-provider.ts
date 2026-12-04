/**
 * @file renderer/core/shuffle-pool/store-provider.ts
 * @description
 * 池子存储的**运行期容器**：谁在生效（Dexie / 内存降级）、能不能用、怎么重建。
 *
 * ## 这个文件为什么是纯工厂
 *
 * 它**不 import Dexie、不 import 任何单例**，所有副作用（打开库、删库、建 store）
 * 都由 `deps` 注入。理由和 `crawler.ts` 一样：单测要在 Node 里跑，
 * 而「打不开 → 降级 → 重建 → 恢复」这条状态机恰恰是最该被钉住的行为。
 * 生产装配在 `pool-store.ts`（唯一 import `db.ts` 的地方）。
 *
 * ## 状态机
 *
 * ```
 *          ┌──────────── ready() 成功 ────────────┐
 *   idle ──┤                                       ├──▶ dexie
 *          └──────────── ready() 失败 ─────────────┘
 *                            │
 *                            ▼
 *                        memory（本次会话有效）
 *                            │  rebuild() 成功
 *                            ▼
 *                          dexie（池子为空，等下一轮抓取填）
 * ```
 *
 * 三条硬规则：
 *
 * 1. **只尝试一次**：`ready()` 的结果会缓存。失败后每个读写都重试打开，
 *    等于每次刷歌都卡一次 `indexedDB.open` 超时；
 * 2. **降级不丢能力**：内存版实现了 `IPoolStore` 的全部方法，抓取 / 打分 /
 *    反馈照旧能跑，只是不落盘；
 * 3. **重建要换连接**：删库之后必须新建 Dexie 实例 —— 旧实例上挂着的
 *    「打开失败」状态在 Dexie 内部是有缓存的，复用它会继续失败。
 */

import Store from "@/common/store";
import type { IMemoryPoolStore } from "./memory-store";
import type { IPoolSnapshot, IPoolStore } from "./types";

/** 当前生效的存储实现 */
export type PoolStoreMode = "dexie" | "memory";

/** 一次失败的极简快照（结构化取证在 `diagnostics.ts`，这里只留 UI / 判断要用的） */
export interface IPoolStoreFailure {
    /** `error.name` */
    name: string;
    /** `error.message` */
    message: string;
    /** 发生时间戳 */
    timestamp: number;
    /** 失败阶段 */
    phase: "open" | "read" | "write" | "rebuild";
    /**
     * 打开阶段实际发起过几次 `indexedDB.open`（1 = 首次就成功/失败；
     * 4 = 3 次重试全部用尽）。
     *
     * 取证关键：`> 1` 说明撞上了「上一个进程正在退出」的瞬时窗口。
     */
    attempts?: number;
}

/** UI 订阅的降级状态（`shuffle-view` 的错误提示条读它） */
export interface IPoolStoreStatus {
    /** 当前生效的实现 */
    mode: PoolStoreMode;
    /** 是否处于降级（= 本机存储不可用，数据只在本次会话有效） */
    degraded: boolean;
    /** 是否正在重建索引（按钮置灰用） */
    rebuilding: boolean;
    /** 最近一次失败（没失败过为 `null`） */
    failure: IPoolStoreFailure | null;
    /** 库名（提示文案里展示，让用户知道重建的是哪个库） */
    dbName: string;
}

/**
 * 生产 / 测试注入的副作用集合。
 *
 * 每个方法都只做一件事，且**允许抛错** —— 由 provider 统一捕获并降级。
 */
export interface IPoolStoreProviderDeps {
    /** 库名 */
    dbName: string;

    /** 打开 Dexie 连接（已打开时应当直接 resolve） */
    openDexie(): Promise<void>;
    /** 关闭当前连接（删库前调用，否则 Windows 上会删不掉） */
    closeDexie(): void;
    /** 删除整个库（`Dexie.delete(name)`） */
    deleteDexie(): Promise<void>;
    /** 丢弃旧实例并新建一个（删库后必须调，见文件头第 3 条） */
    recreateDexie(): void;
    /** 用**当前**连接造一个 `IPoolStore` */
    createDexieStore(): IPoolStore;
    /** 造一个内存版 store（降级 / 重建后清空） */
    createMemoryStore(): IMemoryPoolStore;
    /** 读 Dexie 的行数快照（失败由 provider 捕获） */
    readDexieSnapshot(): Promise<IPoolSnapshot>;

    /**
     * 打开阶段已经发起过几次 `indexedDB.open`（诊断用；实现回填）。
     *
     * @returns 尝试次数（0 = 还没试过）
     */
    getOpenAttempts?(): number;

    /** 失败上报（生产实现 → `diagnostics.reportPoolFailure`；单测收集） */
    onFailure?(failure: IPoolStoreFailure, error: unknown): void;

    /** 当前时间戳（单测注入） */
    now?(): number;
}

/** 对外暴露的容器接口 */
export interface IPoolStoreProvider {
    /** UI 订阅用量：降级 / 重建时变化 */
    statusStore: Store<IPoolStoreStatus>;
    /** 读当前状态 */
    getStatus(): IPoolStoreStatus;
    /** 当前生效的 store（**同步**；未 `ready()` 过时返回 Dexie 版） */
    getStore(): IPoolStore;
    /**
     * 确保「尝试过一次打开」，返回生效的 store。
     *
     * 失败不抛错：降级到内存版后照常返回。
     */
    ready(): Promise<IPoolStore>;
    /** 读行数快照（库坏了自动降级并返回内存版快照，**不抛错**） */
    readSnapshot(): Promise<IPoolSnapshot>;
    /** 一键重建：删库 → 打开 → 恢复 Dexie。失败返回 `false`（保持在内存版） */
    rebuild(): Promise<boolean>;
    /** 复位（单测用；生产不调） */
    reset(): void;
}

/**
 * 空快照（内存版 / 失败兜底）。
 *
 * @returns 全 0 快照
 */
function emptySnapshot(): IPoolSnapshot {
    return { songs: 0, playlists: 0, tags: 0, latestSongUpdatedAt: null };
}

/**
 * 把任意异常收成 `IPoolStoreFailure`。
 *
 * @param error 异常
 * @param phase 阶段
 * @param now 时间戳
 * @returns 失败快照
 */
function toFailure(
    error: unknown,
    phase: IPoolStoreFailure["phase"],
    now: number,
): IPoolStoreFailure {
    const name = (error as { name?: unknown })?.name;
    const message = (error as { message?: unknown })?.message;
    return {
        name: typeof name === "string" && name.length > 0 ? name : "Error",
        message:
            typeof message === "string" && message.length > 0
                ? message
                : String(error ?? ""),
        timestamp: now,
        phase,
    };
}

/**
 * 造一个池子存储容器。
 *
 * @param deps 副作用集合
 * @returns 容器
 */
export function createPoolStoreProvider(
    deps: IPoolStoreProviderDeps,
): IPoolStoreProvider {
    const now = deps.now ?? ((): number => Date.now());

    /** 当前生效模式 */
    let mode: PoolStoreMode = "dexie";
    /** 是否已经尝试过打开（只尝试一次的闸门） */
    let attempted = false;
    /** 正在进行的打开（并发 `ready()` 复用同一个 Promise） */
    let pendingOpen: Promise<void> | null = null;
    /** 正在重建（并发点「重建」只跑一次） */
    let rebuilding = false;

    let dexieStore: IPoolStore = deps.createDexieStore();
    let memoryStore: IMemoryPoolStore = deps.createMemoryStore();
    let failure: IPoolStoreFailure | null = null;

    const statusStore = new Store<IPoolStoreStatus>({
        mode,
        degraded: false,
        rebuilding: false,
        failure: null,
        dbName: deps.dbName,
    });

    /**
     * 对外发布当前状态。
     *
     * 每次都新建对象（而不是就地改）：`Store` 用引用比较决定要不要重渲染。
     */
    const publish = (): void => {
        statusStore.setValue({
            mode,
            degraded: mode === "memory",
            rebuilding,
            failure,
            dbName: deps.dbName,
        });
    };

    /**
     * 记录失败并切到内存版。
     *
     * @param error 异常
     * @param phase 阶段
     */
    const degrade = (error: unknown, phase: IPoolStoreFailure["phase"]): void => {
        failure = toFailure(error, phase, now());
        if (phase === "open" || phase === "rebuild") {
            // 打开 / 重建失败时把「实际发起了几次 open」带进取证
            const attempts = deps.getOpenAttempts?.();
            if (typeof attempts === "number" && Number.isFinite(attempts) && attempts > 0) {
                failure.attempts = attempts;
            }
        }
        mode = "memory";
        // 内存版只在第一次降级时创建；之后沿用同一份，避免「刚抓到的歌凭空消失」
        publish();
        try {
            deps.onFailure?.(failure, error);
        } catch {
            // 上报通道自己抛错时不能反过来把降级流程搞挂
        }
    };

    /**
     * 真的去打开一次 Dexie。
     *
     * @returns 成功 resolve；失败 reject（由调用方降级）
     */
    const openOnce = async (): Promise<void> => {
        await deps.openDexie();
        mode = "dexie";
        failure = null;
        dexieStore = deps.createDexieStore();
    };

    /** 当前生效的 store（`mode` 决定） */
    const currentStore = (): IPoolStore =>
        mode === "memory" ? memoryStore : dexieStore;

    const ready = async (): Promise<IPoolStore> => {
        // 有正在进行的打开：等它落地（不能提前把「将要失败」的 Dexie 交给调用方）
        if (pendingOpen) {
            await pendingOpen;
            return currentStore();
        }
        if (attempted) {
            return currentStore();
        }
        pendingOpen = (async () => {
            attempted = true;
            try {
                await openOnce();
            } catch (error) {
                degrade(error, "open");
                return;
            }
            publish();
        })();
        await pendingOpen;
        // 打开成功后把闸门放开：失败时 `attempted` 已为 true，不会再重试
        pendingOpen = null;
        return currentStore();
    };

    return {
        statusStore,

        getStatus(): IPoolStoreStatus {
            return statusStore.getValue();
        },

        getStore(): IPoolStore {
            return mode === "memory" ? memoryStore : dexieStore;
        },

        ready,

        async readSnapshot(): Promise<IPoolSnapshot> {
            const store = await ready();
            if (store === memoryStore) {
                return memoryStore.snapshot();
            }
            try {
                const snapshot = await deps.readDexieSnapshot();
                return snapshot ?? emptySnapshot();
            } catch (error) {
                /**
                 * 打开成功但读失败（库被外部删掉 / 连接被关 / 磁盘突然只读）：
                 * 同样降级，并把内存版设为生效实现 —— 之后的抓取写内存，不会每写一次错一次。
                 */
                degrade(error, "read");
                return memoryStore.snapshot();
            }
        },

        async rebuild(): Promise<boolean> {
            if (rebuilding) {
                return false;
            }
            rebuilding = true;
            publish();
            try {
                try {
                    deps.closeDexie();
                } catch {
                    // 关不掉也继续：删库失败会在下面统一降级
                }
                await deps.deleteDexie();
                deps.recreateDexie();
                await deps.openDexie();
                dexieStore = deps.createDexieStore();
                // 重建后的池子是空的：内存版里的旧数据必须丢掉，否则「看着有歌但没落库」
                memoryStore.clear();
                memoryStore = deps.createMemoryStore();
                mode = "dexie";
                failure = null;
                attempted = true;
                pendingOpen = null;
                return true;
            } catch (error) {
                degrade(error, "rebuild");
                return false;
            } finally {
                rebuilding = false;
                publish();
            }
        },

        reset(): void {
            mode = "dexie";
            attempted = false;
            pendingOpen = null;
            rebuilding = false;
            failure = null;
            memoryStore = deps.createMemoryStore();
            dexieStore = deps.createDexieStore();
            publish();
        },
    };
}

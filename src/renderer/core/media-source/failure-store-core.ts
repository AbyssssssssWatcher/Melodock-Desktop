/**
 * @file renderer/core/media-source/failure-store-core.ts
 * @description
 * `createFailureStore` 的**纯实现**（端口注入，**不 import Dexie**）。
 *
 * 拆出来的理由：`failure-store.ts` 为了拿到 `db` 会 import Dexie，
 * 而 Dexie 在 Node（无 indexedDB）里加载即抛错。测试要跑 `record()` 的行为，
 * 就必然不能经过 Dexie —— 所以工厂函数与端口实现必须分文件。
 */
import {
    countUnresolved,
    makeFailureId,
    mergeFailureRow,
    pickTrimIds,
    sortRecent,
    type IFailurePort,
    type IRecordInput,
} from "./failure-core";

/** 失败记录服务 */
export interface IFailureStore {
    /**
     * 幂等 upsert：同 id 覆盖 `attempts`、`failedAt` 刷新、`retryCount` 沿用旧值。
     *
     * @param input 记录内容
     */
    record(input: IRecordInput): Promise<void>;
    /**
     * 按 `failedAt` 倒序取最近 N 条。
     *
     * @param limit 条数，默认 50
     */
    listRecent(limit?: number): Promise<IPlayFailure.IPlayFailure[]>;
    /** 角标用（只算未恢复的） */
    count(): Promise<number>;
    /**
     * 重试成功：写 `resolvedAt`，**不删行**（保留诊断价值）。
     *
     * @param id 记录 id
     */
    markResolved(id: string): Promise<void>;
    /**
     * 用户手动重试前 +1（**自动失败不自增**）。
     *
     * @param id 记录 id
     */
    bumpRetryCount(id: string): Promise<void>;
    /**
     * 单条删除。
     *
     * @param id 记录 id
     */
    remove(id: string): Promise<void>;
    /** 清空（二次确认在 UI 层） */
    clear(): Promise<void>;
}

/**
 * 构造失败记录服务（**双注入**：端口 + 时钟，便于单测）。
 *
 * @param port 持久化端口
 * @param now 时钟
 * @returns 服务实例
 */
export function createFailureStore(port: IFailurePort, now: () => number = Date.now): IFailureStore {
    return {
        async record(input: IRecordInput): Promise<void> {
            const id = makeFailureId(input.platform, input.musicId);
            const prev = await port.get(id);
            // 事务内 get→merge→put 由调用方（Dexie）保证；端口层只保证"合并而非覆盖"
            await port.put(mergeFailureRow(prev, input, now()));
            // 裁剪：写入后独立查询，不塞进写事务（避免拉长锁时间）
            await port.deleteMany(pickTrimIds(await port.all()));
        },

        async listRecent(limit = 50): Promise<IPlayFailure.IPlayFailure[]> {
            return sortRecent(await port.all(), limit);
        },

        async count(): Promise<number> {
            return countUnresolved(await port.all());
        },

        async markResolved(id: string): Promise<void> {
            const row = await port.get(id);
            if (!row) {
                return;
            }
            await port.put({ ...row, resolvedAt: now() });
        },

        async bumpRetryCount(id: string): Promise<void> {
            const row = await port.get(id);
            if (!row) {
                return;
            }
            await port.put({ ...row, retryCount: (row.retryCount ?? 0) + 1 });
        },

        async remove(id: string): Promise<void> {
            await port.deleteMany([id]);
        },

        async clear(): Promise<void> {
            const rows = await port.all();
            await port.deleteMany(rows.map((row) => row.id));
        },
    };
}

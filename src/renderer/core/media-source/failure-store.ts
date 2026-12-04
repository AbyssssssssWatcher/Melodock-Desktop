/**
 * @file renderer/core/media-source/failure-store.ts
 * @description
 * `playFailures` 的**唯一读写口**（T08 Block A 的 Dexie 薄壳）。
 *
 * 纯逻辑在 `failure-core.ts`（可测），本文件只负责把端口接到 Dexie 表上。
 * **UI 组件不许直接 `db.playFailures.xxx`**，一律经 `failureStore`（T10 验收 18）。
 *
 * ## 事务
 * `record()` 必须「`get` → merge → `put`」在同一 `transaction("rw")` 内，
 * 否则并发两次失败会互相覆盖（`retryCount` 被冲回 0）。
 * 裁剪（`pickTrimIds`）放在事务**外**用独立查询：塞进写事务会拉长锁时间，
 * 并发场景最多多留 1 条，无害。
 */
import db from "@/renderer/core/db/music-sheet-db";
import type { IFailurePort } from "./failure-core";
import { createFailureStore } from "./failure-store-core";

/**
 * Dexie 端口实现（生产环境唯一使用）。
 */
export const dexieFailurePort: IFailurePort = {
    async get(id: string) {
        return db.playFailures.get(id);
    },
    async put(row: IPlayFailure.IPlayFailure) {
        await db.playFailures.put(row);
    },
    async all() {
        return db.playFailures.toArray();
    },
    async deleteMany(ids: string[]) {
        if (ids.length === 0) {
            return;
        }
        await db.playFailures.bulkDelete(ids);
    },
};

/** 生产单例（UI 与业务只允许经它读写，不许直接 db.playFailures） */
export const failureStore = createFailureStore(dexieFailurePort);

export type { IFailureStore } from "./failure-store-core";
export { createFailureStore } from "./failure-store-core";

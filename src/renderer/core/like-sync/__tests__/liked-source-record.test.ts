/**
 * @file __tests__/liked-source-record.test.ts
 * @description
 * 「平台」列的**同步落点小表**（`liked-source-record.ts`）单测：注入内存后端，不碰 localStorage。
 *
 * 守的四件事：
 * 1. `remember` / `get` / `forget` 的基本语义（值归一、键 trim）；
 * 2. **上限淘汰**：超出 `maxEntries` 时按 `updatedAt` 删最旧的（不是随机删）；
 * 3. **脏数据不传染**：落盘串损坏 / 平台 key 形状不对 → 当作没有记录；
 * 4. **订阅**：每次真实变更版本号 +1 并通知；无变更（forget 不存在的键）不通知。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/liked-source-record.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    createLikedSourceRecordStore,
    createMemoryLikedSourceRecordBackend,
    LIKED_SOURCE_RECORD_MAX_ENTRIES,
    LIKED_SOURCE_RECORD_STORAGE_KEY,
} from "../liked-source-record";

test("[store] remember → get；键与平台都做归一", () => {
    const backend = createMemoryLikedSourceRecordBackend();
    const store = createLikedSourceRecordStore(backend);

    store.remember(" wy:1 ", " WY ");
    assert.equal(store.get("wy:1"), "wy", "值按小写归一，键去空白");
    assert.equal(store.get("  wy:1  "), "wy", "读的时候也 trim");
    assert.equal(store.size(), 1);

    store.remember("wy:1", "md");
    assert.equal(store.get("wy:1"), "md", "后写的覆盖先写的（同步失败会把记录改成 md）");

    // 落盘内容可读（重启后还能用）
    const raw = backend.raw();
    assert.ok(raw && raw.includes("wy:1"), "必须真的写进后端");
    assert.equal(JSON.parse(raw as string)["wy:1"].platform, "md");
});

test("[store] forget 删除记录；删不存在的键不报错、不算变更", () => {
    const backend = createMemoryLikedSourceRecordBackend();
    const store = createLikedSourceRecordStore(backend);
    let notified = 0;
    store.subscribe(() => {
        notified += 1;
    });

    store.remember("wy:1", "wy");
    assert.equal(notified, 1);
    store.forget("wy:1");
    assert.equal(notified, 2);
    assert.equal(store.get("wy:1"), null);

    store.forget("wy:1");
    assert.equal(notified, 2, "没有实际变更就不该通知（否则组件白重渲染）");
    assert.equal(store.get("wy:1"), null);
});

test("[store] 平台值形状不对 → 不记（宁可不显示，也不留假记录）", () => {
    const backend = createMemoryLikedSourceRecordBackend();
    const store = createLikedSourceRecordStore(backend);

    store.remember("wy:1", "");
    store.remember("wy:1", "  ");
    store.remember("wy:1", "wy wy");
    store.remember("wy:1", "a".repeat(30));
    store.remember("", "wy");
    assert.equal(store.size(), 0);
    assert.equal(store.get("wy:1"), null);
});

test("[store] 超出上限按 updatedAt 淘汰最旧的", () => {
    const backend = createMemoryLikedSourceRecordBackend();
    const store = createLikedSourceRecordStore(backend, { maxEntries: 3 });

    store.remember("wy:1", "wy", 10);
    store.remember("wy:2", "wy", 20);
    store.remember("wy:3", "wy", 30);
    store.remember("wy:4", "wy", 40);

    assert.equal(store.size(), 3);
    assert.equal(store.get("wy:1"), null, "最旧的必须被淘汰");
    assert.equal(store.get("wy:2"), "wy");
    assert.equal(store.get("wy:4"), "wy");
});

test("[store] 落盘串损坏 / 脏条目 → 当作没有记录（不抛）", () => {
    for (const raw of ["not json", "[]", "null", '{"wy:1":"wy","wy:2":{"platform":"","updatedAt":1}}']) {
        const store = createLikedSourceRecordStore({
            read: () => raw,
            write: () => undefined,
        });
        assert.equal(store.size(), 0, `${raw} 不该解析出任何记录`);
        assert.equal(store.get("wy:1"), null);
    }
});

test("[store] 后端读写抛异常 → 降级为「没有记录」，绝不影响点♥️", () => {
    const store = createLikedSourceRecordStore({
        read: () => {
            throw new Error("localStorage disabled");
        },
        write: () => {
            throw new Error("quota exceeded");
        },
    });

    store.remember("wy:1", "wy");
    assert.equal(store.get("wy:1"), "wy", "内存里仍然有效（本次会话可用）");
});

test("[store] 版本号随变更递增（useSyncExternalStore 的快照）", () => {
    const backend = createMemoryLikedSourceRecordBackend();
    const store = createLikedSourceRecordStore(backend);
    const before = store.getVersion();

    store.remember("wy:1", "wy");
    const afterRemember = store.getVersion();
    assert.equal(afterRemember, before + 1);

    store.forget("wy:1");
    assert.equal(store.getVersion(), afterRemember + 1);
});

test("[store] 常量稳定（改结构必须升版本号）", () => {
    assert.equal(LIKED_SOURCE_RECORD_STORAGE_KEY, "melodock.like-sync.source-record.v1");
    assert.equal(LIKED_SOURCE_RECORD_MAX_ENTRIES, 2000);
});
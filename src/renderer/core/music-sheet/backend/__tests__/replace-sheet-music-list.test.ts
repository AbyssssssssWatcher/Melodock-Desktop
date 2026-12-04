/**
 * @file 歌单写入服务单测 —— `$$ref` 引用计数不变式（T13 验收核心）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/backend/__tests__/replace-sheet-music-list.test.ts`
 *
 * 为什么要自己写一个内存 DB：
 * - `backend/index.ts` 会 import `default-sheet` → `@/shared/i18n/renderer` → 依赖 `window`，
 *   在 Node 里无法加载（这正是内核被拆到 `write-service.ts` 的原因）；
 * - 项目不新增 npm 依赖（`fake-indexeddb` 未获批），所以这里用一个**行为对齐 Dexie** 的最小实现：
 *   `transaction()` 串行化 + 作用域抛错即回滚 + 读写都做结构化克隆（Symbol 键会被丢弃，与 IndexedDB 一致）。
 *
 * 覆盖 team-lead 指定的 8 项：共享引用 / 纯顺序变化 / 空数组保护 / 首次同步 /
 * 重复歌曲 / 事务回滚 / `updateSyncState` 不动内容 / 并发。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { sortIndexSymbol } from "@/common/constant";
import {
    executeSheetMusicReplace,
    executeUpdateSyncState,
    planSheetMusicReplace,
    refKey,
    type ISheetMusicStoreLike,
} from "../write-service";

/** 固定时间戳，避免用例之间互相干扰 */
const T0 = 1_700_000_000_000;
const T1 = T0 + 60_000;

/** 造一首歌（只关心主键 + 少量字段） */
function song(platform: string, id: string, extra: Record<string, unknown> = {}) {
    return { platform, id, title: `歌 ${id}`, artist: `歌手 ${id}`, ...extra };
}

/** 造一个引用 */
function ref(platform: string, id: string) {
    return { platform, id };
}

/** 深拷贝（对齐 IndexedDB 的结构化克隆：Symbol 键不会被保留） */
function clone<T>(value: T): T {
    return value === undefined ? value : structuredClone(value);
}

/**
 * 最小 Dexie 替身：
 * - `transaction()` 用 Promise 队列**串行化**（Dexie 对同一批表的 rw 事务也是串行的）；
 * - 作用域抛错 → 恢复快照（Dexie 的 abort 语义）；
 * - 读返回克隆（避免调用方直接改到「库」里的对象），写存克隆。
 */
class MemoryDb implements ISheetMusicStoreLike {
    private sheetRows = new Map<string, IMusic.IDBMusicSheetItem>();
    private musicRows = new Map<string, Record<string, any>>();
    private queue: Promise<unknown> = Promise.resolve();
    /** 注入一次写入失败（用于事务回滚用例） */
    public failNextBulkPut = false;
    /** 统计事务次数（并发用例断言串行化） */
    public transactionCount = 0;

    sheets = {
        get: async (id: string) => clone(this.sheetRows.get(id)),
        update: async (id: string, changes: Record<string, unknown>) => {
            const row = this.sheetRows.get(id);
            if (!row) {
                return 0;
            }
            this.sheetRows.set(id, clone({ ...row, ...changes }));
            return 1;
        },
        toArray: async () => Array.from(this.sheetRows.values()).map((row) => clone(row)),
    };

    musicStore = {
        bulkGet: async (keys: Array<[string, string]>) =>
            keys.map(([platform, id]) => clone(this.musicRows.get(refKey({ platform, id })))),
        bulkPut: async (items: Array<Record<string, any>>) => {
            if (this.failNextBulkPut) {
                this.failNextBulkPut = false;
                throw new Error("模拟写入失败");
            }
            for (const item of items) {
                this.musicRows.set(refKey({ platform: item.platform, id: item.id }), clone(item));
            }
            return items.length;
        },
        bulkDelete: async (keys: Array<[string, string]>) => {
            let count = 0;
            for (const [platform, id] of keys) {
                if (this.musicRows.delete(refKey({ platform, id }))) {
                    count++;
                }
            }
            return count;
        },
    };

    transaction(
        _mode: "rw" | "r",
        _tables: unknown[],
        scope: () => Promise<unknown>,
    ): Promise<unknown> {
        const run = this.queue.then(async () => {
            this.transactionCount++;
            const sheetSnapshot = new Map(
                Array.from(this.sheetRows.entries()).map(([k, v]) => [k, clone(v)]),
            );
            const musicSnapshot = new Map(
                Array.from(this.musicRows.entries()).map(([k, v]) => [k, clone(v)]),
            );
            try {
                return await scope();
            } catch (e) {
                // 回滚：整体恢复快照
                this.sheetRows = sheetSnapshot;
                this.musicRows = musicSnapshot;
                throw e;
            }
        });
        this.queue = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    /** 直接播种歌单（绕过事务，模拟「库中已有数据」） */
    seedSheet(sheet: IMusic.IDBMusicSheetItem): void {
        this.sheetRows.set(sheet.id, clone(sheet));
    }

    /** 直接播种 musicStore 行（带 `$$ref`） */
    seedMusic(item: Record<string, any>, refCount: number): void {
        this.musicRows.set(refKey({ platform: item.platform, id: item.id }), {
            ...clone(item),
            $$ref: refCount,
        });
    }

    getSheet(id: string): IMusic.IDBMusicSheetItem | undefined {
        return clone(this.sheetRows.get(id));
    }

    /** 取 `$$ref`；行不存在返回 undefined */
    getRef(platform: string, id: string): number | undefined {
        return this.musicRows.get(refKey({ platform, id }))?.$$ref;
    }

    hasMusic(platform: string, id: string): boolean {
        return this.musicRows.has(refKey({ platform, id }));
    }

    get musicRowCount(): number {
        return this.musicRows.size;
    }

    /**
     * 校验不变式：每条 musicStore 行的 `$$ref` 必须等于「有多少个歌单引用了它」，
     * 且每个被引用的歌曲都必须有行；`$$ref` 不允许为 0 或负数。
     */
    verifyInvariant(): { ok: boolean; detail: string } {
        const counts = new Map<string, number>();
        for (const sheet of this.sheetRows.values()) {
            for (const item of sheet.musicList ?? []) {
                const key = refKey(item);
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
        }
        for (const [key, row] of this.musicRows.entries()) {
            const expected = counts.get(key) ?? 0;
            if (row.$$ref !== expected) {
                return { ok: false, detail: `${key} 的 $$ref=${row.$$ref}，实际引用=${expected}` };
            }
            if (!(row.$$ref > 0)) {
                return { ok: false, detail: `${key} 的 $$ref 非法：${row.$$ref}` };
            }
        }
        for (const key of counts.keys()) {
            if (!this.musicRows.has(key)) {
                return { ok: false, detail: `${key} 被引用但 musicStore 无行` };
            }
        }
        return { ok: true, detail: `一致（${this.musicRows.size} 行 / ${counts.size} 个被引用 key）` };
    }
}

/** 结果打印，便于 CI 里直接看 */
function log(id: string, name: string, detail: string): void {
    console.log(`  \u2713 [${id}] ${name} — ${detail}`);
}

test("1. 共享引用：A 改为 [Y] 后 X 删除、Z 从 2 降到 1、B 仍能读到 Y/Z", async () => {
    const db = new MemoryDb();
    const X = song("wy", "X");
    const Y = song("wy", "Y");
    const Z = song("wy", "Z");
    const W = song("wy", "W");

    // A=[X,Y,Z]  B=[Y,Z,W] → X:1 Y:2 Z:2 W:1
    db.seedSheet({ id: "A", title: "A", platform: "本地", musicList: [ref("wy", "X"), ref("wy", "Y"), ref("wy", "Z")] });
    db.seedSheet({ id: "B", title: "B", platform: "本地", musicList: [ref("wy", "Y"), ref("wy", "Z"), ref("wy", "W")] });
    db.seedMusic(X, 1);
    db.seedMusic(Y, 2);
    db.seedMusic(Z, 2);
    db.seedMusic(W, 1);

    const output = await executeSheetMusicReplace(db, "A", [Y], {}, T1);

    assert.equal(output.result.ok, true);
    assert.equal(output.result.removed, 2); // X、Z 从 A 移除
    assert.equal(output.result.kept, 1); // Y 保留
    assert.equal(db.getRef("wy", "X"), undefined, "X 的 $$ref 归零后必须被删除");
    assert.equal(db.hasMusic("wy", "X"), false);
    // ⚠️ 注意：新列表是 [Y]，A 仍然引用 Y，所以 Y 的 $$ref 应保持 2（A、B 各一次）。
    //    派工用例里写的「Y/Z 都从 2 降到 1」对 Y 不成立（A 并没有移除 Y），对 Z 成立。
    assert.equal(db.getRef("wy", "Y"), 2, "A 仍引用 Y，$$ref 应保持 2");
    assert.equal(db.getRef("wy", "Z"), 1, "Z 只被 B 引用，应从 2 降到 1");
    assert.deepEqual(db.getSheet("A")?.musicList?.map((it) => it.id), ["Y"]);
    assert.deepEqual(db.getSheet("B")?.musicList?.map((it) => it.id), ["Y", "Z", "W"], "B 不受影响");

    let invariant = db.verifyInvariant();
    assert.equal(invariant.ok, true, invariant.detail);
    log("1", "共享引用（第一步）", `X 删除 | Y:2（A 仍在引用）| Z:2→1 | ${invariant.detail}`);

    // 第二步：A 也移除 Y → Y 降到 1（被 B 引用），Z/W 不受影响
    await executeSheetMusicReplace(db, "A", [], { allowEmpty: true }, T1 + 1);
    assert.equal(db.getRef("wy", "Y"), 1, "A 清空后 Y 只剩 B 引用");
    assert.equal(db.hasMusic("wy", "Y"), true, "仍被引用，不能删");
    assert.equal(db.getRef("wy", "Z"), 1);
    assert.equal(db.getRef("wy", "W"), 1);

    // 第三步：B 也移除 Y/Z/W → 全部归零删除（对应 TASKS T13 验收 1 的后半段）
    await executeSheetMusicReplace(db, "B", [], { allowEmpty: true }, T1 + 2);
    assert.equal(db.hasMusic("wy", "Y"), false, "B 也移除后 Y 应被删除");
    assert.equal(db.hasMusic("wy", "Z"), false);
    assert.equal(db.hasMusic("wy", "W"), false);
    assert.equal(db.musicRowCount, 0);

    invariant = db.verifyInvariant();
    assert.equal(invariant.ok, true, invariant.detail);
    log("1b", "逐步归零", `Y:2→1→删除 | musicStore 行数 4→0 | ${invariant.detail}`);
});

test("2. 纯顺序变化：[X,Y,Z] → [Z,Y,X]，$$ref 不变、位置符号刷新、updateAt 不变", async () => {
    const db = new MemoryDb();
    const items = [song("wy", "X"), song("wy", "Y"), song("wy", "Z")];
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: items.map((it) => ref("wy", it.id)),
        updateAt: T0,
    });
    for (const item of items) {
        db.seedMusic(item, 1);
    }

    // 注意：这里传的 time 比 updateAt 更晚，若实现错误地「无条件更新 updateAt」就会被抓出来
    const output = await executeSheetMusicReplace(db, "A", [items[2], items[1], items[0]], {}, T1);

    assert.equal(output.result.ok, true);
    assert.equal(output.result.changed, false, "纯重排不算集合变化");
    assert.equal(output.result.orderChanged, true, "但顺序确实变了");
    assert.equal(output.result.added, 0);
    assert.equal(output.result.removed, 0);
    for (const item of items) {
        assert.equal(db.getRef("wy", item.id), 1, `${item.id} 的 $$ref 不应变化`);
    }
    assert.deepEqual(db.getSheet("A")?.musicList?.map((it) => it.id), ["Z", "Y", "X"], "新顺序必须落库");
    assert.deepEqual(
        output.musicList?.map((it: any) => it[sortIndexSymbol]),
        [0, 1, 2],
        "位置符号应按最终顺序刷新",
    );
    assert.equal(db.getSheet("A")?.updateAt, T0, "纯重排不更新 updateAt（按团队裁决）");

    const invariant = db.verifyInvariant();
    assert.equal(invariant.ok, true, invariant.detail);
    log("2", "纯顺序变化", `$$ref 全部保持 1 | 顺序 Z,Y,X | ${invariant.detail}`);
});

test("2b. 内容完全相同时不更新 updateAt（幂等）", async () => {
    const db = new MemoryDb();
    const items = [song("wy", "X"), song("wy", "Y")];
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: items.map((it) => ref("wy", it.id)),
        updateAt: T0,
    });
    for (const item of items) {
        db.seedMusic(item, 1);
    }

    const output = await executeSheetMusicReplace(db, "A", items, {}, T1);

    assert.equal(output.result.ok, true);
    assert.equal(output.result.changed, false);
    assert.equal(db.getSheet("A")?.updateAt, T0, "内容一致时 updateAt 必须保持原值");
    log("2b", "同内容幂等", "changed=false，updateAt 保持 T0");

    // force=true 时无条件刷新（「立即同步」按钮）
    const forced = await executeSheetMusicReplace(db, "A", items, { force: true }, T1);
    assert.equal(forced.result.changed, false);
    assert.equal(db.getSheet("A")?.updateAt, T1, "force=true 应强制刷新 updateAt");
    log("2c", "force 强制刷新", "updateAt → T1");
});

test("3. 空数组保护：不传 allowEmpty 时不清空，并标记同步失败", async () => {
    const db = new MemoryDb();
    const items = [song("wy", "X"), song("wy", "Y"), song("wy", "Z")];
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: items.map((it) => ref("wy", it.id)),
        updateAt: T0,
        syncStatus: "ok",
    });
    for (const item of items) {
        db.seedMusic(item, 1);
    }

    const output = await executeSheetMusicReplace(db, "A", [], {}, T1);

    assert.equal(output.result.ok, false);
    assert.equal(output.result.reason, "emptyBlocked");
    const sheet = db.getSheet("A");
    assert.deepEqual(sheet?.musicList?.map((it) => it.id), ["X", "Y", "Z"], "内容必须保持不变");
    assert.equal(sheet?.updateAt, T0, "被拦下时不该动 updateAt");
    assert.equal(sheet?.syncStatus, "failed");
    assert.equal(sheet?.syncErrorKind, "emptyResult", "空结果是独立一态，不能记成 authFailed");
    assert.ok((sheet?.syncError ?? "").length > 0);
    assert.equal(db.musicRowCount, 3, "musicStore 不应有任何变化");
    log("3", "空数组保护", `reason=emptyBlocked，内容保持 3 首，syncStatus=failed/${sheet?.syncErrorKind}`);

    // 显式允许清空：应当真的清空并删除无引用的行
    const cleared = await executeSheetMusicReplace(db, "A", [], { allowEmpty: true }, T1);
    assert.equal(cleared.result.ok, true);
    assert.equal(db.getSheet("A")?.musicList?.length, 0);
    assert.equal(db.musicRowCount, 0, "清空后无引用的行必须删除");
    log("3b", "allowEmpty 清空", "musicStore 行数 3→0");
});

test("3c. 空结果保护不得推进 lastSyncedAt（即使调用方传了 status=ok 的补丁）", async () => {
    /**
     * 回归点：`upsertSubscribedSheet` 传的是 `{ status: "ok", syncedAt }`，
     * 走到空结果保护时会变成失败态，但曾经把 `syncedAt` 原样写进了 `lastSyncedAt`。
     * 后果是 UI 显示「刚刚同步成功」而歌单一首都没更新，且下次到期判断被带偏。
     *
     * `lastSyncedAt` 的语义是「最近一次**成功**同步」——失败态绝不能推进。
     */
    const db = new MemoryDb();
    const items = [song("wy", "X"), song("wy", "Y")];
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: items.map((it) => ref("wy", it.id)),
        updateAt: T0,
        syncStatus: "ok",
        lastSyncedAt: T0,
    });
    for (const item of items) {
        db.seedMusic(item, 1);
    }

    const output = await executeSheetMusicReplace(
        db,
        "A",
        [],
        { syncState: { status: "ok", syncedAt: T1 } },
        T1,
    );

    assert.equal(output.result.reason, "emptyBlocked");
    const sheet = db.getSheet("A");
    assert.equal(sheet?.syncStatus, "failed", "空结果一律落失败态");
    assert.equal(
        sheet?.lastSyncedAt,
        T0,
        "失败不得推进 lastSyncedAt（它只记成功时间）",
    );
    assert.equal(
        Object.prototype.hasOwnProperty.call(output.sheetPatch ?? {}, "lastSyncedAt"),
        false,
        "提交的字段里不该出现 lastSyncedAt",
    );
    log("3c", "失败不推进 lastSyncedAt", "保持 T0，未写入 lastSyncedAt");

    // 对照：真的写成功时才推进
    const ok = await executeSheetMusicReplace(
        db,
        "A",
        items,
        { syncState: { status: "ok", syncedAt: T1 } },
        T1,
    );
    assert.equal(ok.result.ok, true);
    assert.equal(db.getSheet("A")?.lastSyncedAt, T1, "成功必须推进");
    log("3c-2", "成功推进 lastSyncedAt", "T0 → T1");
});

test("4. 首次同步：空歌单 → 100 首，全部 $$ref=1 且 updateAt 更新", async () => {
    const db = new MemoryDb();
    db.seedSheet({ id: "A", title: "A", platform: "本地", musicList: [], updateAt: T0 });

    const list = Array.from({ length: 100 }, (_, index) => song("wy", `S${index}`));
    const output = await executeSheetMusicReplace(db, "A", list, {}, T1);

    assert.equal(output.result.ok, true);
    assert.equal(output.result.added, 100);
    assert.equal(output.result.kept, 0);
    assert.equal(output.result.total, 100);
    assert.equal(db.getSheet("A")?.musicList?.length, 100);
    assert.equal(db.getSheet("A")?.updateAt, T1, "首次同步属于内容变化");
    for (let index = 0; index < 100; index++) {
        assert.equal(db.getRef("wy", `S${index}`), 1);
    }
    const invariant = db.verifyInvariant();
    assert.equal(invariant.ok, true, invariant.detail);
    log("4", "首次同步", `100 首全部 $$ref=1，updateAt ${T0}→${T1}`);
});

test("5. 重复歌曲：新列表含 2 首相同 → 只留 1 条引用、$$ref=1", async () => {
    const db = new MemoryDb();
    db.seedSheet({ id: "A", title: "A", platform: "本地", musicList: [] });
    const X = song("wy", "X");
    const Y = song("wy", "Y");

    const output = await executeSheetMusicReplace(db, "A", [X, Y, { ...X }], {}, T1);

    assert.equal(output.result.ok, true);
    assert.equal(output.result.deduped, 1, "重复项应被丢弃 1 条");
    assert.equal(output.result.total, 2);
    assert.deepEqual(db.getSheet("A")?.musicList?.map((it) => it.id), ["X", "Y"]);
    assert.equal(db.getRef("wy", "X"), 1, "重复不会把 $$ref 加成 2");
    const invariant = db.verifyInvariant();
    assert.equal(invariant.ok, true, invariant.detail);
    log("5", "重复歌曲", `deduped=1，X 的 $$ref=1，${invariant.detail}`);
});

test("6. 事务回滚：中途写入失败 → 歌单与 musicStore 均回到初始状态", async () => {
    const db = new MemoryDb();
    const X = song("wy", "X");
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: [ref("wy", "X")],
        updateAt: T0,
    });
    db.seedMusic(X, 1);

    const beforeMusicCount = db.musicRowCount;
    db.failNextBulkPut = true; // 让「加引用」那一步炸掉

    let threw = false;
    try {
        await executeSheetMusicReplace(db, "A", [X, song("wy", "NEW")], {}, T1);
    } catch {
        threw = true;
    }

    assert.equal(threw, true, "异常必须冒泡给调用方（由 index.ts 转成 reason=error）");
    assert.deepEqual(db.getSheet("A")?.musicList?.map((it) => it.id), ["X"], "歌单必须回滚");
    assert.equal(db.getSheet("A")?.updateAt, T0, "updateAt 必须回滚");
    assert.equal(db.musicRowCount, beforeMusicCount, "musicStore 必须回滚");
    assert.equal(db.getRef("wy", "X"), 1);
    const invariant = db.verifyInvariant();
    assert.equal(invariant.ok, true, invariant.detail);
    log("6", "事务回滚", `抛错后歌单/musicStore/updateAt 全部回滚，${invariant.detail}`);
});

test("7. updateSyncState 不动内容：musicList 字节级一致，只改同步字段", async () => {
    const db = new MemoryDb();
    const items = [song("wy", "X"), song("wy", "Y")];
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: items.map((it) => ref("wy", it.id)),
        updateAt: T0,
        syncStatus: "failed",
        syncError: "上次失败了",
        syncErrorKind: "authFailed",
    });
    const before = JSON.stringify(db.getSheet("A")?.musicList);

    const patch = await executeUpdateSyncState(db, "A", { status: "ok", syncedAt: T1 });

    assert.ok(patch, "应返回实际提交的字段");
    assert.deepEqual(Object.keys(patch ?? {}).sort(), ["lastSyncedAt", "syncError", "syncErrorKind", "syncStatus"]);
    assert.equal(JSON.stringify(db.getSheet("A")?.musicList), before, "musicList 必须完全一致");
    assert.equal(db.getSheet("A")?.updateAt, T0, "updateAt 不应变化");
    const sheet = db.getSheet("A");
    assert.equal(sheet?.syncStatus, "ok");
    assert.equal(sheet?.lastSyncedAt, T1);
    assert.equal(sheet?.syncError, undefined, "成功后必须清掉旧的失败信息");
    assert.equal(sheet?.syncErrorKind, undefined);
    log("7", "updateSyncState 不动内容", "仅 4 个同步字段被提交，musicList 未变");

    // 失败态：errorKind 必须落库
    await executeUpdateSyncState(db, "A", {
        status: "failed",
        error: "请求超时",
        errorKind: "rateLimited",
        syncedAt: T1 + 1,
    });
    assert.equal(db.getSheet("A")?.syncErrorKind, "rateLimited");
    log("7b", "失败态落库", "syncErrorKind=rateLimited");
});

test("8. 并发：同时两次写入同一歌单 → 事务串行、$$ref 不为负、不变式成立", async () => {
    const db = new MemoryDb();
    const X = song("wy", "X");
    const Y = song("wy", "Y");
    const Z = song("wy", "Z");
    db.seedSheet({ id: "A", title: "A", platform: "本地", musicList: [ref("wy", "X")] });
    db.seedMusic(X, 1);

    const [r1, r2] = await Promise.all([
        executeSheetMusicReplace(db, "A", [X, Y], {}, T1),
        executeSheetMusicReplace(db, "A", [Y, Z], {}, T1 + 1),
    ]);

    assert.equal(r1.result.ok, true);
    assert.equal(r2.result.ok, true);
    assert.equal(db.transactionCount, 2, "两次写入各自开了事务（并被串行化）");

    for (const id of ["X", "Y", "Z"]) {
        const refCount = db.getRef("wy", id);
        if (refCount !== undefined) {
            assert.ok(refCount > 0, `${id} 的 $$ref 不能为 0 或负数，实际 ${refCount}`);
        }
    }
    const invariant = db.verifyInvariant();
    assert.equal(invariant.ok, true, invariant.detail);

    // 后一次写入的内容应当胜出（串行化的必然结果）
    assert.deepEqual(db.getSheet("A")?.musicList?.map((it) => it.id), ["Y", "Z"]);
    log("8", "并发写入", `${invariant.detail}，最终内容为 [Y,Z]`);
});

test("9. 差集计划（纯函数）：added / removed / deduped / changed 计算正确", () => {
    const oldRefs = [ref("wy", "A"), ref("wy", "B"), ref("wy", "C")];

    const unchanged = planSheetMusicReplace(oldRefs, [song("wy", "A"), song("wy", "B"), song("wy", "C")]);
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.addedItems.length, 0);
    assert.equal(unchanged.removedRefs.length, 0);

    const reordered = planSheetMusicReplace(oldRefs, [
        song("wy", "C"),
        song("wy", "B"),
        song("wy", "A"),
    ]);
    assert.equal(reordered.changed, false, "纯重排不是集合变化");
    assert.equal(reordered.orderChanged, true);

    const mixed = planSheetMusicReplace(oldRefs, [
        song("wy", "C"),
        song("wy", "D"),
        song("wy", "D"),
        song("wy", "A"),
    ]);
    assert.equal(mixed.changed, true);
    assert.equal(mixed.orderChanged, false, "集合已变化时 orderChanged 不重复报");
    assert.deepEqual(mixed.nextRefs.map((it) => it.id), ["C", "D", "A"]);
    assert.deepEqual(mixed.removedRefs.map((it) => it.id), ["B"]);
    assert.deepEqual(mixed.addedItems.map((it) => it.id), ["D"]);
    assert.equal(mixed.deduped, 1);
    log("9", "差集纯函数", "changed/added/removed/deduped 全部正确");

    // 空 old + 非法项（缺 platform/id）应被跳过
    const dirty = planSheetMusicReplace([], [{ title: "无主键" } as any, song("wy", "A")]);
    assert.deepEqual(dirty.nextRefs.map((it) => it.id), ["A"]);
    log("9b", "脏数据容错", "缺 platform/id 的项被跳过");
});

test("10. 歌单不存在：返回 sheetNotFound 且不产生任何写入", async () => {
    const db = new MemoryDb();
    const output = await executeSheetMusicReplace(db, "NOT_EXIST", [song("wy", "X")], {}, T1);
    assert.equal(output.result.ok, false);
    assert.equal(output.result.reason, "sheetNotFound");
    assert.equal(db.musicRowCount, 0);
    log("10", "歌单不存在", "reason=sheetNotFound，无写入");
});

test("11. 减少保护命中：removed >= 阈值 → shrinkBlocked，一行都不写", async () => {
    const db = new MemoryDb();
    const all = Array.from({ length: 10 }, (_, index) => song("wy", `S${index}`));
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: all.map((it) => ref(it.platform, it.id)),
        // 已有一次成功同步：命中减少保护时不能被推进
        lastSyncedAt: T0,
    } as IMusic.IDBMusicSheetItem);
    for (const it of all) {
        db.seedMusic(it, 1);
    }

    const output = await executeSheetMusicReplace(
        db,
        "A",
        all.slice(0, 5),
        { shrinkGuard: { threshold: 5 } },
        T1,
    );

    assert.equal(output.result.ok, false);
    assert.equal(output.result.reason, "shrinkBlocked");
    assert.equal(output.result.removed, 5);
    assert.equal(output.result.localCount, 10);
    assert.equal(output.result.remoteCount, 5);
    assert.equal(output.result.removedItems?.length, 5);
    assert.equal(output.result.removedItems?.[0]?.title, "歌 S5");
    assert.equal(output.musicList, undefined, "命中减少保护时不返回新的 musicList");
    assert.equal(output.sheetPatch, undefined, "命中减少保护时不提交任何字段补丁");

    const sheet = db.getSheet("A");
    assert.equal(sheet?.musicList?.length, 10, "本地内容原样保留");
    assert.equal(sheet?.lastSyncedAt, T0, "命中减少保护时不推进 lastSyncedAt");
    assert.equal(db.getRef("wy", "S5"), 1, "被判定会删掉的歌曲引用计数不变");
    assert.equal(db.musicRowCount, 10, "没有任何行被删除");

    log("11", "减少保护命中", "reason=shrinkBlocked，10 首原样保留");
});

test("12. 减少保护未命中（removed < 阈值）→ 正常全量替换", async () => {
    const db = new MemoryDb();
    const all = Array.from({ length: 10 }, (_, index) => song("wy", `S${index}`));
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: all.map((it) => ref(it.platform, it.id)),
    } as IMusic.IDBMusicSheetItem);
    for (const it of all) {
        db.seedMusic(it, 1);
    }

    // 少 4 首 < 阈值 5：按平台为准正常替换
    const output = await executeSheetMusicReplace(
        db,
        "A",
        all.slice(0, 6),
        { shrinkGuard: { threshold: 5 } },
        T1,
    );

    assert.equal(output.result.ok, true);
    assert.equal(output.result.removed, 4);
    assert.equal(output.result.total, 6);
    assert.equal(db.getSheet("A")?.musicList?.length, 6);

    log("12", "减少保护未命中", "removed=4<5，正常替换为 6 首");
});

test("13. 平台返回空数组：即使带 shrinkGuard 也走 emptyBlocked，内容保留", async () => {
    const db = new MemoryDb();
    const all = Array.from({ length: 3 }, (_, index) => song("wy", `S${index}`));
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: all.map((it) => ref(it.platform, it.id)),
    } as IMusic.IDBMusicSheetItem);
    for (const it of all) {
        db.seedMusic(it, 1);
    }

    const output = await executeSheetMusicReplace(
        db,
        "A",
        [],
        { shrinkGuard: { threshold: 1 } },
        T1,
    );

    assert.equal(output.result.ok, false);
    assert.equal(output.result.reason, "emptyBlocked", "空列表走既有 emptyBlocked，不弹减少窗");
    assert.equal(db.getSheet("A")?.musicList?.length, 3);
    assert.equal(db.getSheet("A")?.syncErrorKind, "emptyResult");

    log("13", "空列表优先级", "shrinkGuard 不会抢占 emptyBlocked 分支");
});

test("14. 阈值 <= 0 / 未传 shrinkGuard：行为与改造前一致（直接替换）", async () => {
    const all = Array.from({ length: 5 }, (_, index) => song("wy", `S${index}`));

    for (const options of [{}, { shrinkGuard: { threshold: 0 } }]) {
        const db = new MemoryDb();
        db.seedSheet({
            id: "A",
            title: "A",
            platform: "本地",
            musicList: all.map((it) => ref(it.platform, it.id)),
        } as IMusic.IDBMusicSheetItem);
        for (const it of all) {
            db.seedMusic(it, 1);
        }

        const output = await executeSheetMusicReplace(db, "A", all.slice(0, 1), options, T1);
        assert.equal(output.result.ok, true);
        assert.equal(output.result.reason, undefined);
        assert.equal(output.result.removed, 4);
        assert.equal(db.getSheet("A")?.musicList?.length, 1);
    }

    log("14", "保护关闭", "未传 / threshold<=0 都会直接按平台替换");
});

test("15. 减少保护命中时 removedItems 跨平台取标题", async () => {
    const db = new MemoryDb();
    const localList = [
        song("wy", "A"),
        song("wy", "B"),
        song("tx", "C", { title: "QQ 的 C" }),
    ];
    db.seedSheet({
        id: "A",
        title: "A",
        platform: "本地",
        musicList: localList.map((it) => ref(it.platform, it.id)),
    } as IMusic.IDBMusicSheetItem);
    for (const it of localList) {
        db.seedMusic(it, 1);
    }

    const output = await executeSheetMusicReplace(
        db,
        "A",
        [song("wy", "A")],
        { shrinkGuard: { threshold: 2 } },
        T1,
    );

    assert.equal(output.result.reason, "shrinkBlocked");
    assert.deepEqual(
        (output.result.removedItems ?? []).map((it) => `${it.platform}:${it.id}`),
        ["wy:B", "tx:C"],
    );
    assert.equal(output.result.removedItems?.[1]?.title, "QQ 的 C");

    log("15", "跨平台 removedItems", "标题从 musicStore 行取到");
});

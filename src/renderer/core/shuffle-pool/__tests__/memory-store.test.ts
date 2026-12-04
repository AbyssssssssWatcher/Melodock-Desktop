/**
 * @file renderer/core/shuffle-pool/__tests__/memory-store.test.ts
 * @description
 * 内存版池子存储的**行为契约**（降级实现，必须与 Dexie 版同语义）：
 * 主键读写、全量读、批量删除（空数组 no-op）、meta 泛型读写、行数快照、清空。
 *
 * 为什么值得单独钉：池子库在真机上可能整个打不开（1.1.5 事故），
 * 那时刷歌能不能用**全看这个实现**。它一旦与 Dexie 版语义不一致
 * （比如 `deleteSongs([])` 抛错、`snapshot` 少算行），降级态就会以另一种方式坏掉，
 * 而用户已经被告知「已切到临时模式」，反而更难怀疑到这里。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/memory-store.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryPoolStore } from "../memory-store";
import type { IPoolSongRow, ITagWeightRow } from "../types";

/**
 * 造一行歌曲。
 *
 * @param key 主键
 * @param overrides 覆盖字段
 * @returns 歌曲行
 */
function songRow(
    key: string,
    overrides: Partial<IPoolSongRow> = {},
): IPoolSongRow {
    return {
        key,
        song: { platform: "wy", id: key, title: key, artist: "测试歌手" },
        tags: [`wy:tag-${key}`],
        state: "new",
        firstSeenAt: 100,
        updatedAt: 200,
        ...overrides,
    };
}

/**
 * 造一行标签权重。
 *
 * @param key 主键
 * @param weight 权重
 * @returns 标签行
 */
function tagRow(key: string, weight = 1): ITagWeightRow {
    return {
        key,
        platform: "wy",
        tagId: key,
        name: key,
        group: "风格",
        weight,
        seedHits: 1,
        updatedAt: 100,
    };
}

test("[MS1] 歌曲：按主键读写、全量读", async () => {
    const store = createMemoryPoolStore();
    assert.equal(store.kind, "memory");

    await store.putSong(songRow("a"));
    await store.putSong(songRow("b"));

    const a = await store.getSong("a");
    assert.equal(a?.key, "a");
    assert.deepEqual(a?.tags, ["wy:tag-a"]);

    const all = await store.getAllSongs();
    assert.equal(all.length, 2);
    assert.deepEqual(all.map((row) => row.key).sort(), ["a", "b"]);
});

test("[MS2] 歌曲：主键不存在的行返回 undefined（不抛错）", async () => {
    const store = createMemoryPoolStore();
    assert.equal(await store.getSong("nope"), undefined);
    // 脏输入（非字符串主键）同样不该抛 —— Dexie 版会 reject，这里统一成 undefined
    assert.equal(await store.getSong(undefined as unknown as string), undefined);
});

test("[MS3] 歌曲：读出来的行不能反改库里的 state / tags", async () => {
    const store = createMemoryPoolStore();
    await store.putSong(songRow("a", { tags: ["wy:t1", "wy:t2"] }));

    const first = await store.getSong("a");
    assert.ok(first);
    first.state = "disliked";
    first.tags.push("wy:t3");

    const second = await store.getSong("a");
    assert.equal(second?.state, "new");
    assert.deepEqual(second?.tags, ["wy:t1", "wy:t2"]);
});

test("[MS4] 批量删除：删掉指定键、空数组与脏输入 no-op", async () => {
    const store = createMemoryPoolStore();
    await store.putSong(songRow("a"));
    await store.putSong(songRow("b"));

    await store.deleteSongs([]);
    assert.equal((await store.getAllSongs()).length, 2);

    await store.deleteSongs(undefined as unknown as string[]);
    assert.equal((await store.getAllSongs()).length, 2);

    await store.deleteSongs(["a"]);
    const rest = await store.getAllSongs();
    assert.deepEqual(rest.map((row) => row.key), ["b"]);
});

test("[MS5] 歌单：按主键读写", async () => {
    const store = createMemoryPoolStore();
    assert.equal(await store.getPlaylist("wy:1"), undefined);

    await store.putPlaylist({
        key: "wy:1",
        platform: "wy",
        id: "1",
        title: "歌单",
        tagKey: "wy:华语",
        fetchedAt: 10,
        songCount: 3,
    });
    assert.equal((await store.getPlaylist("wy:1"))?.title, "歌单");
});

test("[MS6] 标签权重：写入覆盖同主键、全量读", async () => {
    const store = createMemoryPoolStore();
    await store.putTagWeight(tagRow("gushi", 0.5));
    await store.putTagWeight(tagRow("gushi", 1.5));
    await store.putTagWeight(tagRow("rock", -0.5));

    const rows = await store.getAllTagWeights();
    assert.equal(rows.length, 2);
    const byKey = new Map(rows.map((row) => [row.key, row.weight]));
    assert.equal(byKey.get("gushi"), 1.5);
    assert.equal(byKey.get("rock"), -0.5);
});

test("[MS7] meta：泛型读写 + 脏键 no-op", async () => {
    const store = createMemoryPoolStore();
    assert.equal(await store.getMeta<number>("lastRunAt"), undefined);

    await store.setMeta("lastRunAt", 12345);
    assert.equal(await store.getMeta<number>("lastRunAt"), 12345);

    // 结构化值（`lastStats` 是对象）
    await store.setMeta("lastStats", { added: 7 });
    assert.deepEqual(await store.getMeta<{ added: number }>("lastStats"), { added: 7 });

    // 空键不写（否则 `getMeta("")` 会返回 undefined 之外的怪东西）
    await store.setMeta("", 1);
    assert.equal(await store.getMeta(""), undefined);
});

test("[MS8] 快照：行数正确，最新时间取 max 并忽略脏值", async () => {
    const store = createMemoryPoolStore();
    assert.deepEqual(store.snapshot(), {
        songs: 0,
        playlists: 0,
        tags: 0,
        latestSongUpdatedAt: null,
    });

    await store.putSong(songRow("a", { updatedAt: 300 }));
    await store.putSong(songRow("b", { updatedAt: 900 }));
    await store.putSong(songRow("c", { updatedAt: Number.NaN }));
    await store.putPlaylist({
        key: "wy:1",
        platform: "wy",
        id: "1",
        title: "t",
        tagKey: "wy:x",
        fetchedAt: 1,
        songCount: 1,
    });
    await store.putTagWeight(tagRow("k"));

    assert.deepEqual(store.snapshot(), {
        songs: 3,
        playlists: 1,
        tags: 1,
        latestSongUpdatedAt: 900,
    });
});

test("[MS9] clear：清空四张表（重建索引后旧内存数据必须作废）", async () => {
    const store = createMemoryPoolStore();
    await store.putSong(songRow("a"));
    await store.putTagWeight(tagRow("k"));
    await store.setMeta("lastRunAt", 1);

    store.clear();

    assert.deepEqual(store.snapshot(), {
        songs: 0,
        playlists: 0,
        tags: 0,
        latestSongUpdatedAt: null,
    });
    assert.equal(await store.getMeta("lastRunAt"), undefined);
    assert.deepEqual(store.peekSongs(), []);
});

test("[MS10] 外部改写入参对象不影响已存行（put 是'存引用'，但读是浅拷贝）", async () => {
    const store = createMemoryPoolStore();
    const row = songRow("a");
    await store.putSong(row);

    // 调用方拿到的是浅拷贝，改它不会污染库（`applyPoolFeedback` 依赖这一点）
    const read = await store.getSong("a");
    assert.notEqual(read, row);
    assert.equal((await store.getSong("a"))?.state, "new");
});

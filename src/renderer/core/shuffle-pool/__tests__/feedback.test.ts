/**
 * @file renderer/core/shuffle-pool/__tests__/feedback.test.ts
 * @description
 * 「喜欢 / 不喜欢」→ 标签权重单测（**内存 store**）：
 * +1/-1 的步长、权重 clamp、state 变化、`firstSeenAt` 不被改写、
 * 池子外的歌静默返回、没有权重行的标签用兜底行创建。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/feedback.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { applyPoolFeedback } from "../feedback";
import { songKeyOf } from "@renderer/core/recommend/keys";
import type { IPoolSongRow, IPoolStore, ITagWeightRow } from "../types";

/** 内存版 store（只实现反馈用到的部分） */
interface IMemoryStore extends IPoolStore {
    songMap: Map<string, IPoolSongRow>;
    tagMap: Map<string, ITagWeightRow>;
}

/**
 * 造一个内存 store。
 *
 * @returns store
 */
function createStore(): IMemoryStore {
    const songMap = new Map<string, IPoolSongRow>();
    const tagMap = new Map<string, ITagWeightRow>();
    return {
        songMap,
        tagMap,
        async getPlaylist() {
            return undefined;
        },
        async putPlaylist() {
            /* 反馈不写歌单 */
        },
        async getSong(key: string) {
            return songMap.get(key);
        },
        async putSong(row: IPoolSongRow) {
            songMap.set(row.key, row);
        },
        async getAllSongs() {
            return [...songMap.values()];
        },
        async deleteSongs(keys: string[]) {
            for (const key of keys) {
                songMap.delete(key);
            }
        },
        async putTagWeight(row: ITagWeightRow) {
            tagMap.set(row.key, row);
        },
        async getAllTagWeights() {
            return [...tagMap.values()];
        },
        async getMeta<T>() {
            return undefined as T | undefined;
        },
        async setMeta() {
            /* 反馈不写 meta */
        },
    };
}

/**
 * 造一首歌（只需要 platform + id 能定位池内行）。
 *
 * @param id 歌曲 id
 * @returns 歌曲
 */
function song(id: string): IMusic.IMusicItem {
    return { platform: "wy", id, artist: "歌手A", title: `歌-${id}` };
}

/**
 * 造一行池内歌曲。
 *
 * @param id 歌曲 id
 * @param tags 标签键
 * @returns 行
 */
function songRow(id: string, tags: string[]): IPoolSongRow {
    const song: IMusic.IMusicItem = { platform: "wy", id, artist: "歌手A", title: `歌-${id}` };
    return {
        key: songKeyOf(song),
        song,
        tags,
        state: "new",
        firstSeenAt: 111,
        updatedAt: 111,
    };
}

test("+1：每个标签 +0.2，state 变 liked，firstSeenAt 不动", async () => {
    const store = createStore();
    store.songMap.set("wy|1", songRow("1", ["wy:华语", "wy:摇滚"]));
    store.tagMap.set("wy:华语", {
        key: "wy:华语",
        platform: "wy",
        tagId: "华语",
        name: "华语",
        group: "语种",
        weight: 0.5,
        seedHits: 2,
        updatedAt: 1,
    });

    const hit = await applyPoolFeedback(store, song("1"), 1, 999);
    assert.equal(hit, true);
    assert.ok(Math.abs((store.tagMap.get("wy:华语")?.weight as number) - 0.7) < 1e-9);
    // 没有权重行的标签：用兜底行（name 退化成 tagId）创建并同样 +0.2
    const created = store.tagMap.get("wy:摇滚");
    assert.ok(Math.abs((created?.weight as number) - 0.2) < 1e-9);
    assert.equal(created?.name, "摇滚");
    assert.equal(created?.tagId, "摇滚");

    const row = store.songMap.get("wy|1");
    assert.equal(row?.state, "liked");
    assert.equal(row?.firstSeenAt, 111);
    assert.equal(row?.updatedAt, 999);
});

test("-1：每个标签 -0.35，state 变 disliked", async () => {
    const store = createStore();
    store.songMap.set("wy|2", songRow("2", ["wy:华语"]));
    store.tagMap.set("wy:华语", {
        key: "wy:华语",
        platform: "wy",
        tagId: "华语",
        name: "华语",
        group: "语种",
        weight: 1,
        seedHits: 1,
        updatedAt: 1,
    });

    await applyPoolFeedback(store, song("2"), -1, 999);
    assert.ok(Math.abs((store.tagMap.get("wy:华语")?.weight as number) - 0.65) < 1e-9);
    assert.equal(store.songMap.get("wy|2")?.state, "disliked");
});

test("权重 clamp 在 [-2, 2]", async () => {
    const store = createStore();
    store.songMap.set("wy|3", songRow("3", ["wy:高", "wy:低"]));
    store.tagMap.set("wy:高", {
        key: "wy:高",
        platform: "wy",
        tagId: "高",
        name: "高",
        group: "",
        weight: 1.9,
        seedHits: 1,
        updatedAt: 1,
    });
    store.tagMap.set("wy:低", {
        key: "wy:低",
        platform: "wy",
        tagId: "低",
        name: "低",
        group: "",
        weight: -1.9,
        seedHits: 1,
        updatedAt: 1,
    });

    await applyPoolFeedback(store, song("3"), 1, 999);
    assert.equal(store.tagMap.get("wy:高")?.weight, 2);

    await applyPoolFeedback(store, song("3"), -1, 1000);
    assert.equal(store.tagMap.get("wy:低")?.weight, -2);
});

test("池子里没有这首歌：静默返回 false，不写任何东西", async () => {
    const store = createStore();
    const hit = await applyPoolFeedback(store, song("不存在"), 1, 999);
    assert.equal(hit, false);
    assert.equal(store.tagMap.size, 0);
    assert.equal(store.songMap.size, 0);
});

test("非法歌曲（缺 id / 缺平台）不写库", async () => {
    const store = createStore();
    assert.equal(await applyPoolFeedback(store, { platform: "wy" } as IMusic.IMusicItem, 1), false);
    assert.equal(await applyPoolFeedback(store, {} as IMusic.IMusicItem, 1), false);
    assert.equal(store.songMap.size, 0);
});

test("反馈不改变 seedHits（它记录的是种子命中事实）", async () => {
    const store = createStore();
    store.songMap.set("wy|4", songRow("4", ["wy:华语"]));
    store.tagMap.set("wy:华语", {
        key: "wy:华语",
        platform: "wy",
        tagId: "华语",
        name: "华语",
        group: "语种",
        weight: 0,
        seedHits: 0,
        updatedAt: 1,
    });

    await applyPoolFeedback(store, song("4"), 1, 999);
    const row = store.tagMap.get("wy:华语");
    assert.equal(row?.seedHits, 0);
    // weight !== 0 且 seedHits === 0 → plan.planTagWeights 会把它当「只有反馈」保护起来
    assert.ok(Math.abs((row?.weight as number) - 0.2) < 1e-9);
});

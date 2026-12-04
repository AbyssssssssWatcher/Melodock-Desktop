/**
 * @file renderer/core/recommend/__tests__/dislike.test.ts
 * @description
 * 「不喜欢」数据层单测（**纯离线**，内存 store）：
 * 幂等、双键（id + normKey）、歌手聚合、撤销。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/dislike.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    clearDislike,
    createMemoryDislikeStore,
    getDislikedArtistWeights,
    getDislikedNormKeys,
    getDislikedSet,
    isDisliked,
    recordDislike,
    toDislikeRow,
} from "../dislike";
import { dislikeRowId, songKey } from "../keys";
import type { IRecommendDeps } from "../ports";

/**
 * 造一首歌。
 *
 * @param overrides 覆盖字段
 * @returns 歌曲
 */
function makeMusic(overrides: Partial<IMusic.IMusicItem> = {}): IMusic.IMusicItem {
    return {
        platform: "wy",
        id: "1901371647",
        title: "晴天",
        artist: "周杰伦",
        album: "叶惠美",
        duration: 269,
        ...overrides,
    };
}

/**
 * 造一份依赖（只有 dislike 与本时钟是真的）。
 *
 * @param now 当前时间
 * @param rows 初始 dislike 行
 * @returns 依赖
 */
function makeDeps(now = 1_700_000_000_000, rows: IRecommend.IDislikeItem[] = []): IRecommendDeps {
    return {
        events: {
            loadEvents: async () => [],
            countEvents: async () => 0,
        },
        adapter: {} as never,
        artistIds: { resolve: async () => [] },
        favorites: { loadFavorites: async () => [] },
        dislikes: createMemoryDislikeStore(rows),
        now: () => now,
    };
}

test("toDislikeRow：主键用 `platform:musicId`，normKey 用聚合去重口径", () => {
    const row = toDislikeRow(makeMusic(), 123);
    assert.equal(row.id, dislikeRowId("wy", "1901371647"));
    assert.equal(row.id, "wy:1901371647");
    assert.equal(row.platform, "wy");
    assert.equal(row.musicId, "1901371647");
    assert.equal(row.title, "晴天");
    assert.equal(row.artist, "周杰伦");
    assert.equal(row.album, "叶惠美");
    assert.equal(row.createdAt, 123);
    assert.equal(row.normKey, "晴天|周杰伦");
});

test("recordDislike：写一条，isDisliked 立刻为真", async () => {
    const deps = makeDeps();
    assert.equal(await isDisliked("wy", "1901371647", deps), false);
    await recordDislike(makeMusic(), deps);
    assert.equal(await isDisliked("wy", "1901371647", deps), true);
});

test("recordDislike：幂等（重复点不产生第二行，createdAt 保留第一次）", async () => {
    let now = 1_000;
    const deps = makeDeps(now);
    deps.now = () => now;

    await recordDislike(makeMusic(), deps);
    now = 9_999;
    // 第二次点击时歌名快照变了（平台改了名），也不该覆盖历史
    await recordDislike(makeMusic({ title: "晴天（新版）" }), deps);

    const store = deps.dislikes as ReturnType<typeof createMemoryDislikeStore>;
    const rows = store.snapshot();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].createdAt, 1_000);
    assert.equal(rows[0].title, "晴天");
});

test("recordDislike：缺 platform / id 时静默丢弃（按钮点了不该报错）", async () => {
    const deps = makeDeps();
    await recordDislike(makeMusic({ platform: "" }), deps);
    await recordDislike(makeMusic({ id: "" }), deps);
    const store = deps.dislikes as ReturnType<typeof createMemoryDislikeStore>;
    assert.equal(store.snapshot().length, 0);
});

test("getDislikedSet：键是 `platform|musicId`（与刷歌的 exclude 同口径）", async () => {
    const deps = makeDeps();
    await recordDislike(makeMusic(), deps);
    await recordDislike(makeMusic({ platform: "tx", id: "abc" }), deps);
    const keys = await getDislikedSet(deps);
    assert.deepEqual([...keys].sort(), [songKey("tx", "abc"), songKey("wy", "1901371647")].sort());
});

test("getDislikedNormKeys：产出跨平台屏蔽用的归一化键", async () => {
    const deps = makeDeps();
    await recordDislike(makeMusic(), deps);
    const keys = await getDislikedNormKeys(deps);
    assert.ok(keys.has("晴天|周杰伦"));
});

test("getDislikedArtistWeights：合唱串按人各 +1（不是给整串 +1）", async () => {
    const deps = makeDeps();
    await recordDislike(makeMusic({ artist: "周杰伦/费玉清", id: "1" }), deps);
    await recordDislike(makeMusic({ artist: "周杰伦", id: "2" }), deps);
    const weights = await getDislikedArtistWeights(deps);
    assert.equal(weights.get("周杰伦"), 2);
    assert.equal(weights.get("费玉清"), 1);
});

test("clearDislike：撤销后不再命中，且幂等", async () => {
    const deps = makeDeps();
    await recordDislike(makeMusic(), deps);
    await clearDislike("wy", "1901371647", deps);
    assert.equal(await isDisliked("wy", "1901371647", deps), false);
    // 再撤销一次不抛错
    await clearDislike("wy", "1901371647", deps);
});

test("different platform + same musicId 是两条独立记录（不互相屏蔽）", async () => {
    const deps = makeDeps();
    await recordDislike(makeMusic({ platform: "wy", id: "1" }), deps);
    assert.equal(await isDisliked("tx", "1", deps), false);
});

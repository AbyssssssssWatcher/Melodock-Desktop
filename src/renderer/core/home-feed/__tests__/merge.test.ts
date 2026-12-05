/**
 * @file 首页 feed 单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/merge.test.ts`
 *
 * 两块：
 * 1. `../merge` 纯计算（合并 / 去重 / 截断 / 兜底判定）；
 * 2. `../index` 的 `loadFeedWith` —— **依赖注入版**加载器，
 *    fetcher 与平台列表都由测试提供，不发真实请求。
 *
 * 全程 **不碰 Dexie / window / IPC**：`index.ts` 顶层的 `PlatformAdapter` 只是被 import，
 * 它的 `window` 访问发生在 `getBridge()` 内部（调用时才触发），
 * `platforms.ts` 的 store 读取同样是惰性 `require`。
 *
 * 覆盖：
 * 1. 跨平台同曲保留两条 / 同平台同曲合并；
 * 2. 超过 size 截断；
 * 3. 某平台返回空数组不影响其它平台；
 * 4. 全空 + 不含 wy 时 `fallback` 标记为 true；
 * 5. 顺带覆盖 `shouldFallback` 与 `normalizeFeedSize` 的边界；
 * 6. **缓存键不含 size**：同一 kind 的 30 / 100 共用同一次底层请求。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    FEED_SIZE,
    isFeedKind,
    mergeFeedResults,
    normalizeFeedSize,
    shouldFallback,
    collectSongPlatforms,
    formatFeedSourceFromPlatforms,
    type IFeedBatch,
} from "../merge";
import type { FeedPlatform } from "../platforms";
import {
    FEED_FETCH_MAX,
    clearFeedCache,
    getFeedCacheSize,
    loadFeedWith,
    type IFeedLoaderDeps,
} from "../index";

test("[feed-merge] collectSongPlatforms / formatFeedSourceFromPlatforms：每日推荐含波点且空不回退三家", () => {
    // 仅波点：来源必须含「波点」，绝不能回退成「网易云·QQ·酷狗」三家
    assert.deepEqual(collectSongPlatforms([song("bodian", "b1", "x"), song("bodian", "b2", "y")]), [
        "bodian",
    ]);
    assert.equal(formatFeedSourceFromPlatforms(["bodian"]), "来自 波点");

    // 混合：按基线顺序 wy → tx → kg → bodian
    const mixed = [
        song("bodian", "b3", "x"),
        song("tx", "t1", "y"),
        song("wy", "w1", "z"),
    ];
    assert.deepEqual(collectSongPlatforms(mixed), ["wy", "tx", "bodian"]);
    assert.equal(
        formatFeedSourceFromPlatforms(collectSongPlatforms(mixed)),
        "来自 网易云 · QQ音乐 · 波点",
    );

    // 空 → 空串（不像 formatFeedSource 那样兜底三家）
    assert.equal(formatFeedSourceFromPlatforms([]), "");
});

/** 造一首歌（默认带 platform / id / title / artist） */
function song(platform: string, id: string, title: string, artist = "某人"): IMusic.IMusicItem {
    return { platform, id, title, artist };
}

/** 批量造 n 首互不相同的歌 */
function bulk(platform: string, count: number, prefix = "歌"): IMusic.IMusicItem[] {
    return Array.from({ length: count }, (_item, index) =>
        song(platform, `${platform}-${index}`, `${prefix}${index}`, `歌手${index}`),
    );
}

// ---------------------------------------------------------------------------
// 验收 1：去重口径
// ---------------------------------------------------------------------------

test("[feed-merge] 跨平台同曲保留两条（换源要用各自的 id）", () => {
    const result = mergeFeedResults("hot", [
        { platform: "wy", songs: [song("wy", "1", "晴天", "周杰伦")] },
        { platform: "tx", songs: [song("tx", "mid-1", "晴天", "周杰伦")] },
    ]);

    assert.equal(result.songs.length, 2, "wy 与 tx 的《晴天》都必须留着");
    assert.deepEqual(
        result.songs.map((item) => item.platform),
        ["wy", "tx"],
        "轮转交织：wy 先出现，tx 紧随其后",
    );
    assert.deepEqual(result.platforms, ["wy", "tx"], "副标题应显示两家");
    assert.equal(result.fallback, false);
});

test("[feed-merge] 同平台同曲合并成一条（跨平台两条不受影响）", () => {
    const result = mergeFeedResults("hot", [
        {
            platform: "wy",
            songs: [
                song("wy", "1", "晴天", "周杰伦"),
                // 同平台同曲不同 id（同一平台内重复出现）→ 合并
                song("wy", "2", "晴天", "周杰伦"),
                song("wy", "3", "七里香", "周杰伦"),
            ],
        },
        { platform: "tx", songs: [song("tx", "m1", "晴天", "周杰伦")] },
    ]);

    assert.deepEqual(
        result.songs.map((item) => `${item.platform}:${item.id}`),
        ["wy:1", "tx:m1", "wy:3"],
        "wy 的两条《晴天》合成一条，tx 那条保留",
    );
    assert.deepEqual(result.platforms, ["wy", "tx"]);
});

test("[feed-merge] 轮转交织：30 个名额不会让第一家独占", () => {
    const batches: IFeedBatch[] = [
        { platform: "wy", songs: bulk("wy", 100) },
        { platform: "tx", songs: bulk("tx", 100) },
        { platform: "kg", songs: bulk("kg", 100) },
    ];
    const result = mergeFeedResults("hot", batches, FEED_SIZE);

    assert.equal(result.songs.length, FEED_SIZE);
    const counts = new Map<string, number>();
    for (const item of result.songs) {
        counts.set(item.platform, (counts.get(item.platform) ?? 0) + 1);
    }
    assert.equal(counts.get("wy"), 10);
    assert.equal(counts.get("tx"), 10);
    assert.equal(counts.get("kg"), 10);
    console.log(`  ✓ 轮转交织 — ${JSON.stringify(Object.fromEntries(counts))}`);
});

// ---------------------------------------------------------------------------
// 验收 2：截断
// ---------------------------------------------------------------------------

test("[feed-merge] 超过 size 截断，且顺序稳定（同输入同输出）", () => {
    const batches: IFeedBatch[] = [
        { platform: "wy", songs: bulk("wy", 60) },
        { platform: "tx", songs: bulk("tx", 60) },
    ];

    const first = mergeFeedResults("new", batches, 30);
    const second = mergeFeedResults("new", batches, 30);

    assert.equal(first.songs.length, 30, "必须截断到 30");
    assert.deepEqual(
        first.songs.map((item) => `${item.platform}:${item.id}`),
        second.songs.map((item) => `${item.platform}:${item.id}`),
        "同样的输入必须给同样的顺序",
    );
});

test("[feed-merge] size 非法时回落 FEED_SIZE；超过 100 会被钳制到 100", () => {
    assert.equal(normalizeFeedSize(undefined), FEED_SIZE);
    assert.equal(normalizeFeedSize(0), FEED_SIZE);
    assert.equal(normalizeFeedSize(-5), FEED_SIZE);
    assert.equal(normalizeFeedSize(Number.NaN), FEED_SIZE);
    assert.equal(normalizeFeedSize(7.9), 7);
    assert.equal(normalizeFeedSize(9999), 100);

    const big = mergeFeedResults("hot", [
        { platform: "wy", songs: bulk("wy", 200) },
    ], 9999);
    assert.equal(big.songs.length, 100);
});

// ---------------------------------------------------------------------------
// 验收 3：空平台不影响其它平台
// ---------------------------------------------------------------------------

test("[feed-merge] 某平台返回空数组不影响其它平台", () => {
    const result = mergeFeedResults("daily", [
        { platform: "wy", songs: [song("wy", "1", "甲"), song("wy", "2", "乙")] },
        { platform: "tx", songs: [] },
        { platform: "kg", songs: [song("kg", "k1", "丙")] },
    ]);

    assert.equal(result.songs.length, 3, "空的 tx 不应吞掉别家的结果");
    assert.deepEqual(result.platforms, ["wy", "kg"], "空的平台不出现在副标题里");
    assert.equal(result.fallback, false);
});

test("[feed-merge] 只有 tx 有数据（wy/kg 都空）时仍能凑满 30 首", () => {
    const result = mergeFeedResults("new", [
        { platform: "wy", songs: [] },
        { platform: "tx", songs: bulk("tx", 100) },
        { platform: "kg", songs: [] },
    ], 30);

    assert.equal(result.songs.length, 30);
    assert.deepEqual(result.platforms, ["tx"]);
});

// ---------------------------------------------------------------------------
// 验收 4：兜底标记
// ---------------------------------------------------------------------------

test("[feed-merge] 全空 + 不含 wy：fallback=true，songs 为空", () => {
    const platforms: FeedPlatform[] = ["tx", "kg"];
    const emptyBatches: IFeedBatch[] = [
        { platform: "tx", songs: [] },
        { platform: "kg", songs: [] },
    ];

    const primary = mergeFeedResults("daily", emptyBatches, 30);
    assert.equal(primary.songs.length, 0);
    assert.equal(primary.fallback, false, "还没走兜底时不许标 fallback");
    assert.equal(shouldFallback(platforms, primary.songs, 30), true, "全空必须触发兜底");

    // 模拟「补请求了 wy，但 wy 也没数据」：兜底已发生 → fallback 仍为 true
    const afterFallback = mergeFeedResults(
        "daily",
        [...emptyBatches, { platform: "wy", songs: [] }],
        30,
        ["wy"],
    );
    assert.equal(afterFallback.songs.length, 0);
    assert.equal(afterFallback.fallback, true, "补请求过 wy 就要标 fallback");
    assert.deepEqual(afterFallback.platforms, []);
});

test("[feed-merge] 兜底生效：wy 补齐后 songs 非空且 platforms 含 wy", () => {
    const result = mergeFeedResults(
        "daily",
        [
            { platform: "tx", songs: [] },
            { platform: "wy", songs: [song("wy", "1", "甲"), song("wy", "2", "乙")] },
        ],
        30,
        ["wy"],
    );

    assert.equal(result.songs.length, 2);
    assert.equal(result.fallback, true);
    assert.deepEqual(result.platforms, ["wy"]);
});

test("[feed-merge] shouldFallback：已含 wy 不兜底；不足一半才兜底；凑够一半不兜底", () => {
    assert.equal(shouldFallback(["wy", "tx"], [], 30), false, "已在请求 wy 就不用再兜");
    assert.equal(shouldFallback(["tx", "kg"], [], 30), true, "0 首 → 兜底");
    assert.equal(shouldFallback(["tx", "kg"], bulk("tx", 14), 30), true, "14 < 15 → 兜底");
    assert.equal(shouldFallback(["tx", "kg"], bulk("tx", 15), 30), false, "15 首够了，不兜底");
    assert.equal(shouldFallback(["tx", "kg"], bulk("tx", 30), 30), false);
});

// ---------------------------------------------------------------------------
// 其它边界
// ---------------------------------------------------------------------------

test("[feed-merge] 空入参 / 脏入参不抛错", () => {
    const empty = mergeFeedResults("hot", []);
    assert.deepEqual(empty, { kind: "hot", songs: [], platforms: [], fallback: false });

    const dirty = mergeFeedResults("hot", [
        { platform: "wy", songs: [null as unknown as IMusic.IMusicItem, song("wy", "1", "甲")] },
    ]);
    assert.equal(dirty.songs.length, 1, "null 条目被直接丢弃，不做任何猜测");
    assert.equal(dirty.songs[0].id, "1");
});

test("[feed-merge] isFeedKind 只认三类", () => {
    assert.equal(isFeedKind("daily"), true);
    assert.equal(isFeedKind("hot"), true);
    assert.equal(isFeedKind("new"), true);
    assert.equal(isFeedKind("brush"), false);
    assert.equal(isFeedKind(undefined), false);
    assert.equal(isFeedKind("DAILY"), false);
});

// ---------------------------------------------------------------------------
// 验收 5：缓存键不含 size —— 30 与 100 共用同一次请求
// ---------------------------------------------------------------------------

/** 计数桩：记录每次底层请求，并按 limit 造出等量互不相同的歌 */
function countingDeps(platforms: FeedPlatform[]): {
    deps: IFeedLoaderDeps;
    calls: Array<{ platform: FeedPlatform; kind: string; limit: number }>;
} {
    const calls: Array<{ platform: FeedPlatform; kind: string; limit: number }> = [];
    const deps: IFeedLoaderDeps = {
        getPlatforms: () => platforms,
        fetchFeed: async (platform, kind, limit) => {
            calls.push({ platform, kind, limit });
            return Array.from({ length: limit }, (_item, index) =>
                song(platform, `${platform}-${index}`, `${platform}第${index}首`, `歌手${index}`),
            );
        },
    };
    return { deps, calls };
}

test("[feed-load] 同一 kind 的 size=30 与 size=100 只打一次请求（缓存键不含 size）", async () => {
    clearFeedCache();
    const { deps, calls } = countingDeps(["wy", "tx"]);

    const small = await loadFeedWith(deps, "hot", 30);
    const callsAfterSmall = calls.length;
    const big = await loadFeedWith(deps, "hot", 100);
    const callsAfterBig = calls.length;

    assert.equal(callsAfterSmall, 2, "第一次：wy / tx 各请求一次");
    assert.equal(callsAfterBig, 2, "第二次必须全部命中缓存，一次网络请求都不许再发");
    assert.ok(
        calls.every((call) => call.limit === FEED_FETCH_MAX),
        `请求量必须固定为 FEED_FETCH_MAX（${FEED_FETCH_MAX}），与实际 size 无关`,
    );
    assert.equal(getFeedCacheSize(), 1, "30 与 100 共用 1 个缓存条目");

    assert.equal(small.songs.length, 30);
    assert.equal(big.songs.length, 100);
    assert.deepEqual(
        small.songs.map((item) => item.id),
        big.songs.slice(0, 30).map((item) => item.id),
        "小份必须是同一条缓存的前缀（截断而不是另一份数据）",
    );
    assert.deepEqual(small.platforms, big.platforms, "截断后平台列表仍一致");
    console.log(`  ✓ 共用请求 — calls=${callsAfterBig} / cacheSize=${getFeedCacheSize()}`);
});

test("[feed-load] clearFeedCache 之后重新请求", async () => {
    clearFeedCache();
    const { deps, calls } = countingDeps(["wy", "tx"]);

    await loadFeedWith(deps, "hot", 30);
    assert.equal(calls.length, 2);

    clearFeedCache();
    await loadFeedWith(deps, "hot", 30);
    assert.equal(calls.length, 4, "清缓存后必须重新取（「换一批」依赖这个语义）");
    assert.equal(getFeedCacheSize(), 1);
});

test("[feed-load] 不同 kind 各自一个缓存条目", async () => {
    clearFeedCache();
    const { deps, calls } = countingDeps(["wy"]);

    await loadFeedWith(deps, "hot", 30);
    await loadFeedWith(deps, "new", 30);
    await loadFeedWith(deps, "hot", 30);

    assert.equal(calls.filter((call) => call.kind === "hot").length, 1, "hot 只请求一次");
    assert.equal(calls.filter((call) => call.kind === "new").length, 1, "new 只请求一次");
    assert.equal(getFeedCacheSize(), 2);
});

test("[feed-load] 单平台失败降级成空批次，不 reject", async () => {
    clearFeedCache();
    const deps: IFeedLoaderDeps = {
        getPlatforms: () => ["wy", "tx"],
        fetchFeed: async (platform, kind, limit) => {
            if (platform === "tx") {
                throw new Error("mock 平台挂掉");
            }
            return Array.from({ length: limit }, (_item, index) =>
                song(platform, `${platform}-${index}`, `第${index}首`, `歌手${index}`),
            );
        },
    };

    const result = await loadFeedWith(deps, "hot", 30);
    assert.equal(result.songs.length, 30, "wy 一家就够 30 首");
    assert.deepEqual(result.platforms, ["wy"]);
});

test("[feed-load] 并发调用（同一缓存键 30 + 100 同时发起）也只打一次请求", async () => {
    clearFeedCache();
    const { deps, calls } = countingDeps(["wy", "tx", "kg"]);

    // 同一缓存键的两个不同 size 请求同时发出（缓存键不含 size）
    const [small, big] = await Promise.all([
        loadFeedWith(deps, "hot", 30),
        loadFeedWith(deps, "hot", 100),
    ]);

    assert.equal(calls.length, 3, "3 个平台各请求一次；并发不能变成 6 次");
    assert.equal(small.songs.length, 30);
    assert.equal(big.songs.length, 100);
    assert.deepEqual(
        small.songs.map((item) => item.id),
        big.songs.slice(0, 30).map((item) => item.id),
        "两个调用方拿到的是同一份数据的不同长度",
    );
    console.log(`  ✓ 并发合并 — calls=${calls.length}`);
});

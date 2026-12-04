/**
 * @file renderer/core/shuffle-pool/__tests__/crawler.test.ts
 * @description
 * 抓取编排单测（**内存 store + 假 source**，零 Dexie、零网络、零真实延迟）：
 * 预算上限、每标签上限、同一歌单 24h 内不重复抓、歌曲 tags 合并去重、
 * 连续 3 次失败中止、成功才写 `lastRunAt`、种子 → 标签权重、过期/超容清理。
 *
 * 断言的都是**行为契约**，不是实现细节；换实现（比如把并发改成串行）仍然要过。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/crawler.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { crawlShufflePool, type ICrawlOptions } from "../crawler";
import { songKeyOf } from "@renderer/core/recommend/keys";
import type {
    IPoolPlaylistRow,
    IPoolSongRow,
    IPoolSource,
    IPoolStore,
    ITagWeightRow,
} from "../types";
import type {
    IRemoteSheet,
    IRemoteSheetBrief,
    IRemoteSong,
    ISheetTagGroup,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/** 内存版 store（同时暴露内部 Map 供断言） */
interface IMemoryStore extends IPoolStore {
    playlistMap: Map<string, IPoolPlaylistRow>;
    songMap: Map<string, IPoolSongRow>;
    tagMap: Map<string, ITagWeightRow>;
    metaMap: Map<string, unknown>;
}

/**
 * 造一个内存 store。
 *
 * @returns store
 */
function createStore(): IMemoryStore {
    const playlistMap = new Map<string, IPoolPlaylistRow>();
    const songMap = new Map<string, IPoolSongRow>();
    const tagMap = new Map<string, ITagWeightRow>();
    const metaMap = new Map<string, unknown>();
    return {
        playlistMap,
        songMap,
        tagMap,
        metaMap,
        async getPlaylist(key: string) {
            return playlistMap.get(key);
        },
        async putPlaylist(row: IPoolPlaylistRow) {
            playlistMap.set(row.key, row);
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
        async getMeta<T>(key: string) {
            return metaMap.get(key) as T | undefined;
        },
        async setMeta(key: string, value: unknown) {
            metaMap.set(key, value);
        },
    };
}

/**
 * 造一首远端歌曲。
 *
 * @param platform 平台
 * @param id 歌曲 id
 * @param artist 歌手
 * @returns 歌曲
 */
function remoteSong(platform: SheetPlatform, id: string, artist = "歌手A"): IRemoteSong {
    return { platform, id, title: `歌-${id}`, artist, duration: 180 };
}

/**
 * 造一份歌单详情。
 *
 * @param platform 平台
 * @param id 歌单 id
 * @param songs 曲目
 * @returns 歌单
 */
function remoteSheet(
    platform: SheetPlatform,
    id: string,
    songs: IRemoteSong[],
): IRemoteSheet {
    return {
        platform,
        id,
        title: `歌单-${id}`,
        declaredTotal: songs.length,
        songCount: songs.length,
        degraded: false,
        songs,
    };
}

/** 一个含「全部」伪标签的分组 */
function tagGroups(platform: SheetPlatform, tags: string[]): ISheetTagGroup[] {
    return [
        {
            id: "g",
            name: "语种",
            tags: [{ id: "全部", name: "全部" }, ...tags.map((tag) => ({ id: tag, name: tag }))],
        },
    ];
}

/** 假 source 的配置 */
interface ISourceConfig {
    /** 平台 → 分组 */
    groups: Partial<Record<string, ISheetTagGroup[]>>;
    /** 某标签下的歌单摘要 */
    briefs?: (platform: SheetPlatform, tagId: string) => IRemoteSheetBrief[];
    /**
     * 歌单曲目（端口契约：失败返回 `null`，生产实现内部已 catch 过 parseSheet 的抛错）。
     * 抛错也允许 —— 编排层必须同样只算一次失败。
     */
    detail?: (platform: SheetPlatform, id: string) => IRemoteSheet | null;
}

/** 假 source + 调用计数 */
interface IFakeSource extends IPoolSource {
    squareCalls: string[];
    detailCalls: string[];
}

/**
 * 造一个假 source。
 *
 * @param config 配置
 * @returns source（带调用计数）
 */
function createSource(config: ISourceConfig): IFakeSource {
    const squareCalls: string[] = [];
    const detailCalls: string[] = [];
    return {
        squareCalls,
        detailCalls,
        async getTagGroups(platform: SheetPlatform) {
            return config.groups[platform] ?? [];
        },
        async getSquare(platform: SheetPlatform, tagId: string) {
            squareCalls.push(`${platform}:${tagId}`);
            return config.briefs?.(platform, tagId) ?? [];
        },
        async getSheet(platform: SheetPlatform, id: string) {
            detailCalls.push(`${platform}:${id}`);
            if (!config.detail) {
                return remoteSheet(platform, id, []);
            }
            return config.detail(platform, id);
        },
    };
}

/** 不真的等待的选项（默认并发 2 / 无抖动 / 固定时钟） */
function fastOptions(extra: Partial<ICrawlOptions> = {}): ICrawlOptions {
    return {
        platforms: ["wy"],
        sleep: async () => undefined,
        random: () => 0,
        now: () => 1_000_000,
        ...extra,
    };
}

test("预算上限：maxPlaylists 就是本轮最多抓几张歌单", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语", "欧美"]) },
        briefs: (platform, tagId) =>
            ["1", "2", "3"].map((id) => ({
                platform,
                id: `${tagId}-${id}`,
                title: `歌单-${tagId}-${id}`,
            })),
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, `${id}-s`)]),
    });

    const result = await crawlShufflePool(
        store,
        source,
        // 串行跑，断言才确定（并发下两个 worker 都会先拉一次广场页）
        fastOptions({ maxPlaylists: 2, concurrency: 1 }),
    );
    assert.equal(result.playlists, 2);
    assert.equal(store.playlistMap.size, 2);
    assert.equal(source.detailCalls.length, 2);
    // 只抓了一个标签（预算就没了），第二个标签的广场页不该发请求
    assert.equal(source.squareCalls.length, 1);
});

test("每标签上限：perTag 决定从广场页取前几张", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: (platform) =>
            ["1", "2", "3", "4", "5"].map((id) => ({
                platform,
                id,
                title: `歌单-${id}`,
            })),
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, `${id}-s`)]),
    });

    await crawlShufflePool(store, source, fastOptions({ perTag: 3, maxPlaylists: 60 }));
    assert.equal(source.detailCalls.length, 3);
    assert.deepEqual(source.detailCalls, ["wy:1", "wy:2", "wy:3"]);
});

test("同一歌单 24h 内不重复抓（第二次同步零详情请求）", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: (platform) => [{ platform, id: "p1", title: "歌单" }],
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, "s1")]),
    });
    const options = fastOptions({ playlistTtlMs: 24 * 60 * 60 * 1000 });

    const first = await crawlShufflePool(store, source, options);
    assert.equal(first.playlists, 1);
    assert.equal(source.detailCalls.length, 1);

    // 同一时刻再跑一轮：歌单还新鲜 → 跳过，不发详情请求
    const second = await crawlShufflePool(store, source, options);
    assert.equal(second.playlists, 0);
    assert.equal(source.detailCalls.length, 1);
    // 一张歌单都没抓到 → 不刷新 lastRunAt
    assert.equal(second.lastRunAt, null);
    assert.equal(store.metaMap.get("lastRunAt"), 1_000_000);
});

test("歌曲 tags 合并去重，且保留 state / firstSeenAt", async () => {
    const store = createStore();
    let clock = 1_000_000;
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语", "欧美"]) },
        briefs: (platform, tagId) => [{ platform, id: `p-${tagId}`, title: tagId }],
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, "s1")]),
    });
    const options: ICrawlOptions = {
        platforms: ["wy"],
        sleep: async () => undefined,
        random: () => 0,
        now: () => clock,
        perTag: 1,
        maxPlaylists: 60,
        playlistTtlMs: 1000,
    };

    await crawlShufflePool(store, source, options);
    const first = store.songMap.get("wy|s1");
    assert.deepEqual(first?.tags, ["wy:华语", "wy:欧美"]);
    assert.equal(first?.state, "new");
    assert.ok(first, "第一轮应该把歌曲写进池子");

    // 用户点了不喜欢，之后重抓（TTL 已过）不能把 state 抹掉
    store.songMap.set("wy|s1", { ...first, state: "disliked", firstSeenAt: 123 });

    clock += 5000;
    await crawlShufflePool(store, source, options);
    const second = store.songMap.get("wy|s1");
    assert.equal(second?.state, "disliked");
    assert.equal(second?.firstSeenAt, 123);
    // tags 不重复累积
    assert.deepEqual(second?.tags, ["wy:华语", "wy:欧美"]);
    assert.equal(second?.updatedAt, clock);
});

test("连续 3 次失败：中止本轮、不写 lastRunAt", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语", "欧美", "摇滚", "电子"]) },
        briefs: (platform, tagId) => [{ platform, id: `p-${tagId}`, title: tagId }],
        detail: () => {
            throw new Error("模拟网络失败");
        },
    });

    const result = await crawlShufflePool(store, source, fastOptions({ perTag: 1 }));
    assert.equal(result.aborted, true);
    assert.equal(result.playlists, 0);
    assert.equal(result.failed, false);
    assert.equal(result.lastRunAt, null);
    assert.equal(store.playlistMap.size, 0);
    assert.equal(store.metaMap.has("lastRunAt"), false);
});

test("详情返回 null 也算一次失败：连续 3 次中止，不写 lastRunAt", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语", "欧美", "摇滚", "电子"]) },
        briefs: (platform, tagId) => [{ platform, id: `p-${tagId}`, title: tagId }],
        // 生产实现走 parseSheet，失败时返回 null（不抛）
        detail: () => null,
    });

    const result = await crawlShufflePool(store, source, fastOptions({ perTag: 1 }));
    assert.equal(result.aborted, true);
    assert.equal(result.playlists, 0);
    assert.equal(store.metaMap.has("lastRunAt"), false);
});

test("单张歌单失败不中止整轮（还能继续抓后面的）", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: (platform) => [
            { platform, id: "bad", title: "坏歌单" },
            { platform, id: "good", title: "好歌单" },
        ],
        detail: (platform, id) =>
            id === "bad" ? null : remoteSheet(platform, id, [remoteSong(platform, "s1")]),
    });

    const result = await crawlShufflePool(store, source, fastOptions({ perTag: 2 }));
    assert.equal(result.aborted, false);
    assert.equal(result.playlists, 1);
    assert.equal(store.playlistMap.has("wy:good"), true);
    assert.equal(store.playlistMap.has("wy:bad"), false);
});

test("成功抓到歌单才写 lastRunAt / tagCursor / lastStats", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: (platform) => [{ platform, id: "p1", title: "歌单" }],
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, "s1")]),
    });

    const result = await crawlShufflePool(store, source, fastOptions({ perTag: 1 }));
    assert.equal(result.playlists, 1);
    assert.equal(result.added, 1);
    assert.equal(result.lastRunAt, 1_000_000);
    assert.equal(store.metaMap.get("lastRunAt"), 1_000_000);
    assert.equal(store.metaMap.get("tagCursor"), "wy:华语");
    // 心跳：第一张歌单落地就写，用来兜住「跑到一半被杀」的情况
    assert.equal(store.metaMap.get("lastProgressAt"), 1_000_000);
    const stats = store.metaMap.get("lastStats") as { playlists: number };
    assert.equal(stats.playlists, 1);
});

test("一张歌单都没抓到时不写心跳（否则失败轮会被当成刚同步过）", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: () => [],
    });

    await crawlShufflePool(store, source, fastOptions());
    assert.equal(store.metaMap.has("lastProgressAt"), false);
    assert.equal(store.metaMap.has("lastRunAt"), false);
});

test("种子 → 标签权重：命中种子的标签拿到归一化权重", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: (platform) => [{ platform, id: "p1", title: "歌单" }],
        detail: (platform, id) =>
            remoteSheet(platform, id, [remoteSong(platform, "s1"), remoteSong(platform, "s2")]),
    });

    const seedKey = songKeyOf({ platform: "wy", id: "s1" });
    await crawlShufflePool(
        store,
        source,
        fastOptions({ perTag: 1, loadSeeds: async () => [{ key: seedKey, weight: 1 }] }),
    );

    const row = store.tagMap.get("wy:华语");
    assert.ok(row, "应该写入标签权重行");
    assert.equal(row?.weight, 2); // 唯一命中 → 归一化到满权重
    assert.equal(row?.seedHits, 1);
    assert.equal(row?.name, "华语");
    assert.equal(row?.group, "语种");
});

test("种子权重重算失败不影响抓取（保留旧权重）", async () => {
    const store = createStore();
    store.tagMap.set("wy:华语", {
        key: "wy:华语",
        platform: "wy",
        tagId: "华语",
        name: "华语",
        group: "语种",
        weight: 1.2,
        seedHits: 3,
        updatedAt: 1,
    });
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: (platform) => [{ platform, id: "p1", title: "歌单" }],
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, "s1")]),
    });

    const result = await crawlShufflePool(
        store,
        source,
        fastOptions({
            perTag: 1,
            loadSeeds: async () => {
                throw new Error("主库读失败");
            },
        }),
    );
    assert.equal(result.playlists, 1);
    // 权重没变（updatedAt 被刷新是预期的：这个标签本轮确实被处理过）
    assert.equal(store.tagMap.get("wy:华语")?.weight, 1.2);
});

test("清理：30 天没再出现的歌被删，liked 永不删除", async () => {
    const store = createStore();
    const stale = remoteSong("wy", "old");
    store.songMap.set("wy|old", {
        key: "wy|old",
        song: stale,
        tags: ["wy:华语"],
        state: "new",
        firstSeenAt: 1,
        updatedAt: 1,
    });
    const liked = remoteSong("wy", "love");
    store.songMap.set("wy|love", {
        key: "wy|love",
        song: liked,
        tags: ["wy:华语"],
        state: "liked",
        firstSeenAt: 1,
        updatedAt: 1,
    });

    const source = createSource({ groups: { wy: [] } });
    const result = await crawlShufflePool(
        store,
        source,
        fastOptions({ staleMs: 1000, maxSongs: 5000 }),
    );
    assert.equal(result.removed, 1);
    assert.equal(store.songMap.has("wy|old"), false);
    assert.equal(store.songMap.has("wy|love"), true);
});

test("清理：超出容量时删最久没出现的（liked 仍受保护）", async () => {
    const store = createStore();
    for (const [id, updatedAt] of [
        ["a", 10],
        ["b", 20],
        ["c", 30],
    ] as [string, number][]) {
        store.songMap.set(`wy|${id}`, {
            key: `wy|${id}`,
            song: remoteSong("wy", id),
            tags: ["wy:华语"],
            state: "new",
            firstSeenAt: updatedAt,
            updatedAt,
        });
    }
    store.songMap.set("wy|liked", {
        key: "wy|liked",
        song: remoteSong("wy", "liked"),
        tags: ["wy:华语"],
        state: "liked",
        firstSeenAt: 5,
        updatedAt: 5,
    });

    const source = createSource({ groups: { wy: [] } });
    const result = await crawlShufflePool(
        store,
        source,
        fastOptions({ maxSongs: 2, staleMs: 10 * 24 * 60 * 60 * 1000 }),
    );
    // 4 首裁到 2 首：最久没出现的 a、b 被删（liked 只占位不被删）
    assert.equal(result.removed, 2);
    assert.equal(store.songMap.has("wy|liked"), true);
    assert.equal(store.songMap.has("wy|c"), true);
});

test("标签平台获取失败时跳过该平台，另一家照常抓", async () => {
    const store = createStore();
    const source = createSource({
        groups: { tx: tagGroups("tx", ["流行"]) },
        briefs: (platform) => [{ platform, id: "p1", title: "歌单" }],
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, "s1")]),
    });
    const broken: IPoolSource = {
        ...source,
        async getTagGroups(platform: SheetPlatform) {
            if (platform === "wy") {
                throw new Error("wy 挂了");
            }
            return source.getTagGroups(platform);
        },
    };

    const result = await crawlShufflePool(
        store,
        broken,
        fastOptions({ platforms: ["wy", "tx"], perTag: 1 }),
    );
    assert.equal(result.playlists, 1);
    assert.equal(store.playlistMap.has("tx:p1"), true);
});

test("store 抛错时整轮降级为 failed（不向调用方抛）", async () => {
    const store = createStore();
    const brokenStore: IPoolStore = {
        ...store,
        async getAllTagWeights() {
            throw new Error("库坏了");
        },
    };
    const source = createSource({ groups: { wy: [] } });
    const result = await crawlShufflePool(brokenStore, source, fastOptions());
    assert.equal(result.failed, true);
    assert.equal(result.playlists, 0);
});

test("一个口味种子都没有 → 整轮跳过：不发请求、不写歌、不写 lastRunAt", async () => {
    const store = createStore();
    const source = createSource({
        groups: { wy: tagGroups("wy", ["华语"]) },
        briefs: (platform) => [{ platform, id: "p1", title: "歌单" }],
        detail: (platform, id) => remoteSheet(platform, id, [remoteSong(platform, "s1")]),
    });

    const result = await crawlShufflePool(
        store,
        source,
        fastOptions({ loadSeeds: async () => [] }),
    );

    assert.equal(result.skippedNoSeed, true);
    // 不是失败，只是「不该跑」
    assert.equal(result.failed, false);
    assert.equal(result.playlists, 0);
    assert.equal(result.added, 0);
    // 关键：一张广场页都没请求，池子里也没落下随机歌
    assert.deepEqual(source.squareCalls, []);
    assert.deepEqual(source.detailCalls, []);
    assert.equal(store.songMap.size, 0);
    // 不写 lastRunAt：用户听完第一首歌后的下一次启动要能立刻跑起来
    assert.equal(result.lastRunAt, null);
    assert.equal(store.metaMap.get("lastRunAt"), undefined);
});

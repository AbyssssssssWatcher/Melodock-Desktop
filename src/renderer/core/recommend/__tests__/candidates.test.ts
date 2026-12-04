/**
 * @file renderer/core/recommend/__tests__/candidates.test.ts
 * @description
 * 候选扩展单测（**纯离线**，假适配器）：过滤（dislike / 常听 / 调用方排除）、
 * 跨平台选平台、去重、专辑扩展、并发不炸、凑够就停。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/candidates.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { expandCandidates, expandCandidatesDetailed } from "../candidates";
import { buildProfileFromEvents } from "../profile";
import type { IUserProfile } from "../profile";
import type { IArtistIdHit, IRecommendAdapterPort, IRecommendDeps } from "../ports";
import { songKey } from "../keys";
import type { IRemoteAlbum, IRemoteArtist, IRemoteArtistBrief, IRemoteSong, SheetPlatform } from "@shared/platform-adapter/main/types";

/** 固定时间 */
const NOW = 1_762_718_400_000;

/**
 * 造歌曲。
 *
 * @param platform 平台
 * @param id id
 * @param title 歌名
 * @param artist 歌手
 * @returns 歌曲
 */
function song(platform: string, id: string, title: string, artist: string): IRemoteSong {
    return { platform: platform as SheetPlatform, id, title, artist, duration: 200 };
}

/**
 * 造一个有播放历史的画像。
 *
 * @param artists 歌手 → 播放次数
 * @param extra 额外画像字段
 * @returns 画像
 */
function makeProfile(
    artists: Record<string, number>,
    extra: Partial<IUserProfile> = {},
): IUserProfile {
    const events: IEcho.IPlayEvent[] = [];
    let index = 0;
    for (const [name, count] of Object.entries(artists)) {
        for (let round = 0; round < count; round += 1) {
            events.push({
                id: `e-${index}`,
                platform: "wy",
                musicId: `heard-${name}-${round}`,
                title: `听过的歌${round}`,
                artist: name,
                startedAt: NOW - 86_400_000,
                endedAt: NOW,
                playedSec: 200,
                duration: 240,
                completed: true,
                skipped: false,
                context: "queue",
                hour: 20,
                sessionId: "s",
            });
            index += 1;
        }
    }
    const profile = buildProfileFromEvents({
        events,
        allTimePlays: events.length,
        window: { fromMs: NOW - 30 * 86_400_000, toMs: NOW, days: 30, widened: false },
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    return { ...profile, ...extra };
}

/**
 * 造假适配器：按 artistId 返回固定歌曲。
 *
 * @param table artistId → 歌曲
 * @param calls 请求计数（验证并发/提前退出）
 * @param albums 专辑表
 * @returns 适配器
 */
function makeAdapter(
    table: Record<string, IRemoteSong[]>,
    calls: string[] = [],
    albums: Record<string, IRemoteSong[]> = {},
): IRecommendAdapterPort {
    return {
        async searchArtists(platform: SheetPlatform, keyword: string): Promise<IRemoteArtistBrief[]> {
            return [{ platform, id: `id-${keyword}`, name: keyword }];
        },
        async getArtistDetail(platform: SheetPlatform, artistId: string): Promise<IRemoteArtist> {
            calls.push(artistId);
            // 并发上限检查：同一时刻最多 3 个（这里只能间接验证调用次数）
            await new Promise((resolve) => setTimeout(resolve, 1));
            return {
                platform,
                id: artistId,
                name: artistId,
                songs: table[artistId] ?? [],
            };
        },
        async getAlbumDetail(platform: SheetPlatform, albumId: string): Promise<IRemoteAlbum> {
            return { platform, id: albumId, title: albumId, songs: albums[albumId] ?? [] };
        },
        async searchAlbums(platform: SheetPlatform, keyword: string) {
            return {
                items: [{ platform, id: `album-${keyword}`, title: keyword }],
                isEnd: true,
            };
        },
    };
}

/**
 * 造依赖。
 *
 * @param profile 用不到（画像单独传）
 * @param adapter 适配器
 * @param hits 歌手反查结果
 * @returns 依赖
 */
function makeDeps(
    adapter: IRecommendAdapterPort,
    hits: (name: string) => IArtistIdHit[],
): IRecommendDeps {
    return {
        events: { loadEvents: async () => [], countEvents: async () => 0 },
        adapter,
        artistIds: { resolve: async (name: string) => hits(name) },
        favorites: { loadFavorites: async () => [] },
        dislikes: {
            put: async () => undefined,
            get: async () => undefined,
            getAll: async () => [],
            delete: async () => undefined,
        },
        now: () => NOW,
        random: () => 0.5,
    };
}

test("歌手扩展：按画像前 N 个歌手拉热门歌", async () => {
    const profile = makeProfile({ 周杰伦: 10, 孙燕姿: 5 });
    const adapter = makeAdapter({
        "id-周杰伦": [song("tx", "a1", "七里香", "周杰伦")],
        "id-孙燕姿": [song("wy", "b1", "遇见", "孙燕姿")],
    });
    const deps = makeDeps(adapter, (name) => [{ platform: name === "周杰伦" ? "tx" : "wy", id: `id-${name}` }]);

    const result = await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(result.songs.length, 2);
    assert.deepEqual(result.artists, ["周杰伦", "孙燕姿"]);
    assert.equal(result.artistSummary.artists, 2);
});

test("歌手扩展：常听歌（已在 topSongs）被过滤掉", async () => {
    const profile = makeProfile({ 周杰伦: 3 });
    const heardKey = profile.topSongs[0];
    const adapter = makeAdapter({
        "id-周杰伦": [
            song("wy", heardKey.musicId, heardKey.title, heardKey.artist),
            song("wy", "fresh-1", "新歌", "周杰伦"),
        ],
    });
    const deps = makeDeps(adapter, (name) => [{ platform: "wy", id: `id-${name}` }]);

    const result = await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(result.songs.length, 1);
    assert.equal(result.songs[0].id, "fresh-1");
});

test("歌手扩展：已 dislike 的歌曲（同平台同 id）被过滤", async () => {
    const profile = makeProfile({ 周杰伦: 3 });
    const disliked = songKey("tx", "bad-1");
    const adapter = makeAdapter({
        "id-周杰伦": [song("tx", "bad-1", "讨厌的歌", "周杰伦"), song("tx", "ok-1", "能听的", "周杰伦")],
    });
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);

    const result = await expandCandidatesDetailed(
        profile,
        10,
        deps,
    );
    // 未设置 dislikedSongs → 两条都在
    assert.equal(result.songs.length, 2);

    const filtered = await expandCandidatesDetailed(
        { ...profile, dislikedSongs: new Set([disliked]) },
        10,
        deps,
    );
    assert.equal(filtered.songs.length, 1);
    assert.equal(filtered.songs[0].id, "ok-1");
});

test("歌手扩展：跨平台同曲被 dislike（normKey 命中）也过滤", async () => {
    const profile = makeProfile({ 周杰伦: 3 });
    const adapter = makeAdapter({
        // 注意：这里是 tx 的 id，但用户是在 wy 上点的「不喜欢」
        "id-周杰伦": [song("tx", "tx-999", "晴天", "周杰伦"), song("tx", "tx-1000", "夜曲", "周杰伦")],
    });
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);
    const result = await expandCandidatesDetailed(
        { ...profile, dislikedNormKeys: new Set(["晴天|周杰伦"]) },
        10,
        deps,
    );
    assert.deepEqual(result.songs.map((item) => item.id), ["tx-1000"]);
});

test("歌手扩展：调用方 exclude 生效", async () => {
    const profile = makeProfile({ 周杰伦: 3 });
    const adapter = makeAdapter({
        "id-周杰伦": [song("tx", "a", "甲", "周杰伦"), song("tx", "b", "乙", "周杰伦")],
    });
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);
    const result = await expandCandidatesDetailed(profile, 10, deps, new Set([songKey("tx", "a")]));
    assert.deepEqual(result.songs.map((item) => item.id), ["b"]);
});

test("歌手扩展：多个歌手返回同一首歌只留一条", async () => {
    const profile = makeProfile({ 周杰伦: 6, 费玉清: 4 });
    const adapter = makeAdapter({
        "id-周杰伦": [song("tx", "same", "千里之外", "周杰伦/费玉清")],
        "id-费玉清": [song("tx", "same", "千里之外", "周杰伦/费玉清")],
    });
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);
    const result = await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(result.songs.length, 1);
});

test("跨平台选平台：优先用画像里的主平台", async () => {
    const profile = makeProfile({ 周杰伦: 6 });
    // 画像里周杰伦的主平台是 wy（事件都是 wy）
    assert.equal(profile.artists[0].platform, "wy");

    const calls: Array<{ platform: string; id: string }> = [];
    const adapter = makeAdapter({});
    const original = adapter.getArtistDetail.bind(adapter);
    adapter.getArtistDetail = async (platform, artistId, limit) => {
        calls.push({ platform, id: artistId });
        return await original(platform, artistId, limit);
    };
    const deps = makeDeps(adapter, (name) => [
        { platform: "tx", id: `id-tx-${name}` },
        { platform: "wy", id: `id-wy-${name}` },
    ]);
    await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].platform, "wy");
    assert.equal(calls[0].id, "id-wy-周杰伦");
});

test("跨平台选平台：画像主平台没有该歌手时降级到反查结果里的第一个", async () => {
    const profile = makeProfile({ 周杰伦: 6 });
    const calls: string[] = [];
    const adapter = makeAdapter({});
    const original = adapter.getArtistDetail.bind(adapter);
    adapter.getArtistDetail = async (platform, artistId, limit) => {
        calls.push(`${platform}:${artistId}`);
        return await original(platform, artistId, limit);
    };
    // 只有 kw 有这个人（画像主平台是 wy）
    const deps = makeDeps(adapter, (name) => [{ platform: "kw", id: `id-${name}` }]);
    await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(calls[0], "kw:id-周杰伦");
});

test("反查不到歌手 id 时静默跳过（不打接口、不抛错）", async () => {
    const profile = makeProfile({ 查无此人: 5 });
    let called = 0;
    const adapter = makeAdapter({});
    adapter.getArtistDetail = async () => {
        called += 1;
        return { platform: "wy", id: "x", name: "", songs: [] };
    };
    const deps = makeDeps(adapter, () => []);
    const result = await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(called, 0);
    assert.equal(result.songs.length, 0);
});

test("凑够 limit 就停：不会把所有歌手都打一遍", async () => {
    const artists: Record<string, number> = {};
    const table: Record<string, IRemoteSong[]> = {};
    for (let index = 0; index < 12; index += 1) {
        artists[`歌手${index}`] = 12 - index;
        table[`id-歌手${index}`] = Array.from({ length: 5 }, (_unused, songIndex) =>
            song("wy", `s-${index}-${songIndex}`, `歌${index}-${songIndex}`, `歌手${index}`),
        );
    }
    const profile = makeProfile(artists);
    const calls: string[] = [];
    const adapter = makeAdapter(table, calls);
    const deps = makeDeps(adapter, (name) => [{ platform: "wy", id: `id-${name}` }]);

    const result = await expandCandidatesDetailed(profile, 5, deps);
    assert.equal(result.songs.length, 5);
    // 每批 3 个并发 + 每批后检查 → 最多打到第 2 批（6 个歌手）
    assert.ok(calls.length <= 6, `打了 ${calls.length} 个歌手，没有提前停`);
});

test("专辑扩展：歌手扩展不足时才跑，且真的能补量", async () => {
    const profile = makeProfile({ 周杰伦: 6 });
    profile.topAlbums = [{ name: "七里香", artist: "周杰伦", weight: 0.4, platform: "tx" }];

    const adapter = makeAdapter(
        { "id-周杰伦": [] },
        [],
        { "album-七里香": [song("tx", "al-1", "我的地盘", "周杰伦"), song("tx", "al-2", "借口", "周杰伦")] },
    );
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);

    const result = await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(result.albumSummary.albums, 1);
    assert.equal(result.albumSummary.songs, 2);
    assert.equal(result.songs.length, 2);
});

test("专辑扩展：同名才算（搜索首条常是翻唱合集）", async () => {
    const profile = makeProfile({ 周杰伦: 6 });
    profile.topAlbums = [{ name: "七里香", artist: "周杰伦", weight: 0.4, platform: "tx" }];

    const adapter = makeAdapter({ "id-周杰伦": [] }, [], {});
    adapter.searchAlbums = async (platform: SheetPlatform) => ({
        items: [{ platform, id: "wrong", title: "七里香（翻唱合集）" }],
        isEnd: true,
    });
    let detailCalled = 0;
    adapter.getAlbumDetail = async (platform, albumId) => {
        detailCalled += 1;
        return { platform, id: albumId, title: "", songs: [] };
    };
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);
    const result = await expandCandidatesDetailed(profile, 10, deps);
    assert.equal(detailCalled, 0);
    assert.equal(result.songs.length, 0);
});

test("候选不足时不塞垃圾：只返回真实拿到的", async () => {
    const profile = makeProfile({ 周杰伦: 3 });
    const adapter = makeAdapter({ "id-周杰伦": [song("tx", "only", "唯一一首", "周杰伦")] });
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);
    const songs = await expandCandidates(profile, 100, deps);
    assert.equal(songs.length, 1);
});

test("插件源 / 未知平台不进候选池（取不到播放地址）", async () => {
    const profile = makeProfile({ 周杰伦: 3 });
    const adapter = makeAdapter({
        "id-周杰伦": [song("plugin-x", "p1", "插件歌", "周杰伦"), song("tx", "ok", "正常歌", "周杰伦")],
    });
    const deps = makeDeps(adapter, (name) => [{ platform: "tx", id: `id-${name}` }]);
    const result = await expandCandidatesDetailed(profile, 10, deps);
    assert.deepEqual(result.songs.map((item) => item.id), ["ok"]);
});

/**
 * @file renderer/core/recommend/__tests__/pipeline.test.ts
 * @description
 * 编排层单测（**纯离线**）：冷启动回落到「我喜欢」、常规路径的过滤、
 * 候选不足时的收藏兜底、`exclude` 生效、`artists` 去重。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/pipeline.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { runNextBatch } from "../pipeline";
import { buildProfileFromEvents } from "../profile";
import { songKey } from "../keys";
import { createMemoryDislikeStore } from "../dislike";
import type { IRecommendDeps } from "../ports";
import type {
    IRemoteAlbum,
    IRemoteArtist,
    IRemoteArtistBrief,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

const NOW = 1_762_718_400_000;
const DAY = 86_400_000;

/**
 * 造一条播放事件。
 *
 * @param artist 歌手
 * @param musicId id
 * @param platform 平台
 * @returns 事件
 */
function event(artist: string, musicId: string, platform = "wy"): IEcho.IPlayEvent {
    return {
        id: `e-${platform}-${musicId}`,
        platform,
        musicId,
        title: `听过-${musicId}`,
        artist,
        startedAt: NOW - DAY,
        endedAt: NOW - DAY + 200_000,
        playedSec: 200,
        duration: 240,
        completed: true,
        skipped: false,
        context: "queue",
        hour: 20,
        sessionId: "s",
    };
}

/**
 * 造歌。
 *
 * @param platform 平台
 * @param id id
 * @param title 歌名
 * @param artist 歌手
 * @returns 歌曲
 */
function song(platform: string, id: string, title: string, artist: string): IRemoteSong {
    return { platform: platform as SheetPlatform, id, title, artist, duration: 220 };
}

/**
 * 造依赖。
 *
 * @param events 播放事件
 * @param artistSongs artistId → 歌
 * @param favorites 收藏
 * @param now 固定时间
 * @returns 依赖
 */
function makeDeps(
    events: IEcho.IPlayEvent[],
    artistSongs: Record<string, IRemoteSong[]>,
    favorites: IMusic.IMusicItem[] = [],
): IRecommendDeps {
    return {
        events: {
            async loadEvents(fromMs: number, toMs: number): Promise<IEcho.IPlayEvent[]> {
                return events.filter((item) => item.startedAt >= fromMs && item.startedAt <= toMs);
            },
            async countEvents(fromMs: number, toMs: number): Promise<number> {
                return events.filter((item) => item.startedAt >= fromMs && item.startedAt <= toMs).length;
            },
        },
        adapter: {
            async searchArtists(platform: SheetPlatform, keyword: string): Promise<IRemoteArtistBrief[]> {
                return [{ platform, id: `id-${keyword}`, name: keyword }];
            },
            async getArtistDetail(platform: SheetPlatform, artistId: string): Promise<IRemoteArtist> {
                return { platform, id: artistId, name: artistId, songs: artistSongs[artistId] ?? [] };
            },
            async getAlbumDetail(platform: SheetPlatform, albumId: string): Promise<IRemoteAlbum> {
                return { platform, id: albumId, title: "", songs: [] };
            },
        },
        artistIds: {
            async resolve(name: string) {
                return artistSongs[`id-${name}`] ? [{ platform: "wy" as SheetPlatform, id: `id-${name}` }] : [];
            },
        },
        favorites: {
            async loadFavorites(limit: number): Promise<IMusic.IMusicItem[]> {
                return favorites.slice(0, limit);
            },
        },
        dislikes: createMemoryDislikeStore(),
        now: () => NOW,
        random: () => 0.42,
    };
}

test("冷启动：没有播放历史 → 用「我喜欢」兜底，冷启动标记为真", async () => {
    const favorites: IMusic.IMusicItem[] = [
        { platform: "wy", id: "f1", title: "收藏1", artist: "甲", duration: 200 },
        { platform: "tx", id: "f2", title: "收藏2", artist: "乙", duration: 200 },
    ];
    const deps = makeDeps([], {}, favorites);
    const batch = await runNextBatch(deps, 10);
    assert.equal(batch.coldStart, true);
    assert.equal(batch.songs.length, 2);
    assert.deepEqual(batch.artists.sort(), ["乙", "甲"].sort());
});

test("冷启动：连收藏都没有 → 返回空批（不编造）", async () => {
    const deps = makeDeps([], {}, []);
    const batch = await runNextBatch(deps, 10);
    assert.equal(batch.coldStart, true);
    assert.equal(batch.songs.length, 0);
    assert.equal(batch.profile.totalPlays, 0);
});

test("常规路径：按画像扩展 + 过滤常听歌", async () => {
    const events = [event("周杰伦", "heard-1"), event("周杰伦", "heard-2"), event("孙燕姿", "heard-3")];
    const deps = makeDeps(events, {
        "id-周杰伦": [
            song("wy", "heard-1", "听过-1", "周杰伦"),
            song("wy", "fresh-1", "新歌1", "周杰伦"),
            song("wy", "fresh-2", "新歌2", "周杰伦"),
        ],
        "id-孙燕姿": [song("wy", "fresh-3", "新歌3", "孙燕姿")],
    });
    const batch = await runNextBatch(deps, 10);
    assert.equal(batch.coldStart, false);
    const ids = batch.songs.map((item) => item.id).sort();
    assert.deepEqual(ids, ["fresh-1", "fresh-2", "fresh-3"]);
    // 常听歌一首都不该出现
    assert.ok(!batch.songs.some((item) => item.title.startsWith("听过")));
});

test("常规路径：options.exclude 生效（当前队列不重复）", async () => {
    const events = [event("周杰伦", "heard-1")];
    const deps = makeDeps(events, {
        "id-周杰伦": [
            song("wy", "fresh-1", "新歌1", "周杰伦"),
            song("wy", "fresh-2", "新歌2", "周杰伦"),
        ],
    });
    const batch = await runNextBatch(deps, 10, { exclude: new Set([songKey("wy", "fresh-1")]) });
    assert.deepEqual(batch.songs.map((item) => item.id), ["fresh-2"]);
});

test("常规路径：候选不足 → 用收藏补齐并标记 fellBackToFavorites", async () => {
    const events = [event("周杰伦", "heard-1")];
    const favorites: IMusic.IMusicItem[] = [
        { platform: "kw", id: "fav-1", title: "收藏1", artist: "丙", duration: 200 },
    ];
    const deps = makeDeps(events, { "id-周杰伦": [song("wy", "fresh-1", "新歌1", "周杰伦")] }, favorites);
    const batch = await runNextBatch(deps, 5);
    assert.equal(batch.songs.length, 2);
    assert.equal(batch.fellBackToFavorites, true);
    // 候选在前，收藏补在后（顺序不能反：收藏是兜底，不该占头部）
    assert.equal(batch.songs[0].id, "fresh-1");
    assert.equal(batch.songs[1].id, "fav-1");
});

test("常规路径：收藏兜底时不重复已有的歌", async () => {
    const events = [event("周杰伦", "heard-1")];
    const favorites: IMusic.IMusicItem[] = [
        { platform: "wy", id: "fresh-1", title: "新歌1", artist: "周杰伦", duration: 200 },
    ];
    const deps = makeDeps(events, { "id-周杰伦": [song("wy", "fresh-1", "新歌1", "周杰伦")] }, favorites);
    const batch = await runNextBatch(deps, 5);
    assert.equal(batch.songs.length, 1);
    assert.equal(batch.songs.filter((item) => item.id === "fresh-1").length, 1);
});

test("常规路径：已 dislike 的歌不会出现在批次里", async () => {
    const events = [event("周杰伦", "heard-1")];
    const deps = makeDeps(events, {
        "id-周杰伦": [
            song("wy", "bad-1", "讨厌", "周杰伦"),
            song("wy", "ok-1", "能听", "周杰伦"),
        ],
    });
    // 直接改一个 dislike 行进去
    await deps.dislikes.put({
        id: "wy:bad-1",
        platform: "wy",
        musicId: "bad-1",
        normKey: "讨厌|周杰伦",
        title: "讨厌",
        artist: "周杰伦",
        createdAt: NOW,
    });
    const batch = await runNextBatch(deps, 10);
    assert.deepEqual(batch.songs.map((item) => item.id), ["ok-1"]);
});

test("artists 去重：合唱曲目的两个歌手都进 artists 列表", async () => {
    const events = [event("周杰伦", "heard-1")];
    const deps = makeDeps(events, {
        "id-周杰伦": [song("wy", "dup-1", "合唱", "周杰伦/费玉清")],
    });
    const batch = await runNextBatch(deps, 10);
    assert.deepEqual(batch.artists.sort(), ["周杰伦", "费玉清"].sort());
});

test("注入 profile 时不重复算画像（用同一份画像）", async () => {
    const events = [event("周杰伦", "heard-1")];
    const deps = makeDeps(events, { "id-周杰伦": [song("wy", "fresh-1", "新歌", "周杰伦")] });
    const profile = buildProfileFromEvents({
        events,
        allTimePlays: 1,
        window: { fromMs: NOW - 30 * DAY, toMs: NOW, days: 30, widened: false },
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    const batch = await runNextBatch(deps, 5, { profile });
    assert.equal(batch.profile, profile);
    assert.equal(batch.songs.length, 1);
});

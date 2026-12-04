/**
 * @file renderer/core/recommend/__tests__/profile.test.ts
 * @description
 * 画像单测（**纯离线**）：时间窗、放宽、`splitArtists` 复用、dislike 惩罚、冷启动。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/profile.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildProfileFromEvents,
    buildUserProfile,
    topSongKeys,
    type IProfileWindow,
} from "../profile";
import { REC } from "../consts";
import { songKey } from "../keys";
import { createMemoryDislikeStore } from "../dislike";
import type { IPlayEventSource, IRecommendDeps } from "../ports";

/** 固定基准时间：2026-11-09 20:00 UTC */
const NOW = 1_762_718_400_000;
const DAY = 86_400_000;

/**
 * 造一条播放事件。
 *
 * @param overrides 覆盖字段
 * @returns 事件
 */
function makeEvent(overrides: Partial<IEcho.IPlayEvent> = {}): IEcho.IPlayEvent {
    return {
        id: `e-${Math.random().toString(36).slice(2)}`,
        platform: "wy",
        musicId: "1",
        title: "晴天",
        artist: "周杰伦",
        startedAt: NOW - DAY,
        endedAt: NOW - DAY + 200_000,
        playedSec: 200,
        duration: 240,
        completed: true,
        skipped: false,
        context: "queue",
        hour: 20,
        sessionId: "s1",
        ...overrides,
    };
}

/**
 * 造 n 条同一首歌的事件。
 *
 * @param count 条数
 * @param overrides 覆盖字段
 * @returns 事件数组
 */
function repeat(count: number, overrides: Partial<IEcho.IPlayEvent> = {}): IEcho.IPlayEvent[] {
    return Array.from({ length: count }, (_unused, index) =>
        makeEvent({ ...overrides, id: `e-${index}-${overrides.musicId ?? "1"}` }),
    );
}

/** 造一个默认窗口 */
function makeWindow(overrides: Partial<IProfileWindow> = {}): IProfileWindow {
    return { fromMs: NOW - REC.PROFILE_DAYS * DAY, toMs: NOW, days: REC.PROFILE_DAYS, widened: false, ...overrides };
}

/** 内存事件源（语义与 Dexie 的 `between(from, to, true, true)` 一致） */
function createSource(events: IEcho.IPlayEvent[]): IPlayEventSource {
    return {
        async loadEvents(fromMs: number, toMs: number): Promise<IEcho.IPlayEvent[]> {
            return events.filter((event) => event.startedAt >= fromMs && event.startedAt <= toMs);
        },
        async countEvents(fromMs: number, toMs: number): Promise<number> {
            return events.filter((event) => event.startedAt >= fromMs && event.startedAt <= toMs).length;
        },
    };
}

test("冷启动：没有任何播放 → 空画像（结构完整，不是 null）", () => {
    const profile = buildProfileFromEvents({
        events: [],
        allTimePlays: 0,
        window: makeWindow(),
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    assert.equal(profile.totalPlays, 0);
    assert.deepEqual(profile.artists, []);
    assert.deepEqual(profile.topSongs, []);
    assert.deepEqual(profile.topAlbums, []);
    assert.equal(profile.builtAt, NOW);
});

test("歌手拆分：'周杰伦/费玉清' 是两个人（复用 splitArtists）", () => {
    const profile = buildProfileFromEvents({
        events: repeat(4, { artist: "周杰伦/费玉清", musicId: "9" }),
        allTimePlays: 4,
        window: makeWindow(),
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    const names = profile.artists.map((artist) => artist.name).sort();
    assert.deepEqual(names, ["周杰伦", "费玉清"].sort());
    // 两个歌手各 4 次
    for (const artist of profile.artists) {
        assert.equal(artist.playCount, 4);
    }
});

test("歌手权重 = sqrt(count/totalPlays) × dislike 惩罚", () => {
    const events = [...repeat(8, { artist: "周杰伦", musicId: "1" }), ...repeat(2, { artist: "孙燕姿", musicId: "2" })];
    const profile = buildProfileFromEvents({
        events,
        allTimePlays: 10,
        window: makeWindow(),
        dislikedArtists: new Map([["孙燕姿", 2]]),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    const jay = profile.artists.find((artist) => artist.name === "周杰伦");
    const stefanie = profile.artists.find((artist) => artist.name === "孙燕姿");
    assert.ok(jay && stefanie);
    assert.ok(Math.abs(jay.weight - Math.sqrt(0.8)) < 1e-9);
    // 2 次 dislike → ×0.5
    assert.ok(Math.abs(stefanie.weight - Math.sqrt(0.2) * 0.5) < 1e-9);
    // 排序：周杰伦在前
    assert.equal(profile.artists[0].name, "周杰伦");
});

test("歌手主平台：取播放次数最多的那个", () => {
    const events = [
        ...repeat(5, { artist: "周杰伦", platform: "tx", musicId: "1" }),
        ...repeat(2, { artist: "周杰伦", platform: "wy", musicId: "2" }),
    ];
    const profile = buildProfileFromEvents({
        events,
        allTimePlays: 7,
        window: makeWindow(),
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    assert.equal(profile.artists[0].platform, "tx");
    assert.deepEqual(profile.artists[0].platformCounts, { tx: 5, wy: 2 });
});

test("专辑：事件里没有 album（老数据）→ topAlbums 为空，不报错", () => {
    const profile = buildProfileFromEvents({
        events: repeat(3, { album: undefined }),
        allTimePlays: 3,
        window: makeWindow(),
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    assert.deepEqual(profile.topAlbums, []);
});

test("专辑：事件里有 album（v5 起）→ 聚合出权重与平台", () => {
    const events = [
        ...repeat(3, { album: "七里香", platform: "tx", musicId: "1" }),
        ...repeat(1, { album: "叶惠美", platform: "tx", musicId: "2" }),
    ];
    const profile = buildProfileFromEvents({
        events,
        allTimePlays: 4,
        window: makeWindow(),
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    assert.equal(profile.topAlbums.length, 2);
    assert.equal(profile.topAlbums[0].name, "七里香");
    assert.equal(profile.topAlbums[0].platform, "tx");
    assert.ok(Math.abs(profile.topAlbums[0].weight - Math.sqrt(3 / 4)) < 1e-9);
});

test("topSongKeys：常听歌键集合用 platform|musicId 口径", () => {
    const profile = buildProfileFromEvents({
        events: repeat(3, { platform: "tx", musicId: "abc" }),
        allTimePlays: 3,
        window: makeWindow(),
        dislikedArtists: new Map(),
        dislikedSongs: new Set(),
        builtAt: NOW,
    });
    assert.deepEqual([...topSongKeys(profile)], [songKey("tx", "abc")]);
});

test("buildUserProfile：窗口内数据够多时不放宽", async () => {
    const events = repeat(30, { startedAt: NOW - DAY });
    const deps: IRecommendDeps = {
        events: createSource(events),
        adapter: {} as never,
        artistIds: { resolve: async () => [] },
        favorites: { loadFavorites: async () => [] },
        dislikes: createMemoryDislikeStore(),
        now: () => NOW,
    };
    const profile = await buildUserProfile({}, deps);
    assert.equal(profile.window.widened, false);
    assert.equal(profile.totalPlays, 30);
    assert.equal(profile.allTimePlays, 30);
});

test("buildUserProfile：窗口内不足 20 次 → 自动放宽到全部历史", async () => {
    // 3 条在窗口内，20 条在 60 天前（窗口外）
    const events = [
        ...repeat(3, { startedAt: NOW - DAY }),
        ...Array.from({ length: 20 }, (_unused, index) =>
            makeEvent({ id: `old-${index}`, musicId: "old", startedAt: NOW - 60 * DAY }),
        ),
    ];
    const deps: IRecommendDeps = {
        events: createSource(events),
        adapter: {} as never,
        artistIds: { resolve: async () => [] },
        favorites: { loadFavorites: async () => [] },
        dislikes: createMemoryDislikeStore(),
        now: () => NOW,
    };
    const profile = await buildUserProfile({}, deps);
    assert.equal(profile.window.widened, true);
    assert.equal(profile.totalPlays, 23);
    assert.equal(profile.allTimePlays, 23);
});

test("buildUserProfile：noWiden 时只用窗口", async () => {
    const events = [
        ...repeat(2, { startedAt: NOW - DAY }),
        ...Array.from({ length: 20 }, (_unused, index) =>
            makeEvent({ id: `old-${index}`, musicId: "old", startedAt: NOW - 60 * DAY }),
        ),
    ];
    const deps: IRecommendDeps = {
        events: createSource(events),
        adapter: {} as never,
        artistIds: { resolve: async () => [] },
        favorites: { loadFavorites: async () => [] },
        dislikes: createMemoryDislikeStore(),
        now: () => NOW,
    };
    const profile = await buildUserProfile({ noWiden: true }, deps);
    assert.equal(profile.window.widened, false);
    // 画像只用窗口内的 2 条
    assert.equal(profile.totalPlays, 2);
    assert.equal(profile.topSongs[0].playCount, 2);
    // 但「全部历史」仍然是真实的全量条数（展示用，不参与占比）
    assert.equal(profile.allTimePlays, 22);
});

test("buildUserProfile：dislike 行同时产出「歌曲键」与「歌手次数」", async () => {
    const events = repeat(5, { startedAt: NOW - DAY, artist: "周杰伦/费玉清" });
    const deps: IRecommendDeps = {
        events: createSource(events),
        adapter: {} as never,
        artistIds: { resolve: async () => [] },
        favorites: { loadFavorites: async () => [] },
        dislikes: createMemoryDislikeStore([
            {
                id: "wy:9",
                platform: "wy",
                musicId: "9",
                normKey: "千里之外|周杰伦/费玉清",
                title: "千里之外",
                artist: "周杰伦/费玉清",
                createdAt: NOW,
            },
        ]),
        now: () => NOW,
    };
    const profile = await buildUserProfile({}, deps);
    assert.ok(profile.dislikedSongs.has(songKey("wy", "9")));
    assert.ok(profile.dislikedNormKeys.has("千里之外|周杰伦/费玉清"));
    // 合唱串按人各记 1 次，而不是给整串记 1 次
    assert.equal(profile.dislikedArtists.get("周杰伦"), 1);
    assert.equal(profile.dislikedArtists.get("费玉清"), 1);
});

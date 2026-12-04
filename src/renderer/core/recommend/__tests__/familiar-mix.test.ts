/**
 * @file renderer/core/recommend/__tests__/familiar-mix.test.ts
 * @description
 * 「熟悉歌曲配比」的单测（**纯离线**）：三档配比的位置表、连续 `den` 首恰好 `num` 首、
 * 池子为空不掺、`exclude` / dislike 不会被熟悉身份混回来、脏数据与重复的过滤。
 *
 * 本文件用 **1/3、2/5、3/8** 当夹具，验证的是 `isFamiliarSlot` / 掺配逻辑的**通用**正确性：
 * 差分公式不攒误差、某一侧提前取空时怎么退位。
 *
 * ⚠️ 线上三档**不是**这三个数：真实口径是「每 30 首 20 / 15 / 10 首」
 * （`shuffle-view/store.ts` 的 `*_RATIO`）。针对真实口径、以及「分批补歌时按全局序号
 * 算配比」的断言在 `familiar-offset.test.ts`。
 *
 * 这里刻意留着 2/5、3/8 这种**分母不能被 30 整除**的配比：它们更容易暴露差分公式的
 * 取整错误；全换成 20/30 反而会被「整除」这个巧合掩盖（30 × 2/3 恰好是整数）。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/familiar-mix.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { isFamiliarSlot, runNextBatch } from "../pipeline";
import type { IFamiliarRatio } from "../pipeline";
import { songKey, songKeyOf } from "../keys";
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

/** 夹具：每 3 首 1 首（**不是**线上「熟悉」档的 20/30，见文件头） */
const FAMILIAR: IFamiliarRatio = { num: 1, den: 3 };
/** 夹具：每 5 首 2 首（**不是**线上「均衡」档的 15/30） */
const BALANCED: IFamiliarRatio = { num: 2, den: 5 };
/** 夹具：每 8 首 3 首（**不是**线上「探索」档的 10/30） */
const EXPLORE: IFamiliarRatio = { num: 3, den: 8 };

/**
 * 造一条播放事件。
 *
 * @param artist 歌手
 * @param musicId id
 * @returns 事件
 */
function event(artist: string, musicId: string): IEcho.IPlayEvent {
    return {
        id: `e-wy-${musicId}`,
        platform: "wy",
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
 * 造推荐候选（未听过的歌）。
 *
 * @param count 条数
 * @returns 歌曲
 */
function freshSongs(count: number): IRemoteSong[] {
    const songs: IRemoteSong[] = [];
    for (let index = 1; index <= count; index += 1) {
        songs.push({
            platform: "wy" as SheetPlatform,
            id: `fresh-${index}`,
            title: `新歌${index}`,
            artist: "周杰伦",
            duration: 220,
        });
    }
    return songs;
}

/**
 * 造熟悉歌曲池（模拟调用方从「我喜欢 + 收藏歌单 + 订阅歌单」拼好的结果）。
 *
 * @param count 条数
 * @returns 歌曲
 */
function poolSongs(count: number): IMusic.IMusicItem[] {
    const songs: IMusic.IMusicItem[] = [];
    for (let index = 1; index <= count; index += 1) {
        songs.push({
            platform: "kw",
            id: `fav-${index}`,
            title: `收藏${index}`,
            artist: "孙燕姿",
            duration: 200,
        });
    }
    return songs;
}

/**
 * 造依赖。
 *
 * @param events 播放事件
 * @param artistSongs artistId → 候选歌
 * @returns 依赖
 */
function makeDeps(
    events: IEcho.IPlayEvent[],
    artistSongs: Record<string, IRemoteSong[]>,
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
            async searchArtists(
                platform: SheetPlatform,
                keyword: string,
            ): Promise<IRemoteArtistBrief[]> {
                return [{ platform, id: `id-${keyword}`, name: keyword }];
            },
            async getArtistDetail(
                platform: SheetPlatform,
                artistId: string,
            ): Promise<IRemoteArtist> {
                return { platform, id: artistId, name: artistId, songs: artistSongs[artistId] ?? [] };
            },
            async getAlbumDetail(platform: SheetPlatform, albumId: string): Promise<IRemoteAlbum> {
                return { platform, id: albumId, title: "", songs: [] };
            },
        },
        artistIds: {
            async resolve(name: string) {
                return artistSongs[`id-${name}`]
                    ? [{ platform: "wy" as SheetPlatform, id: `id-${name}` }]
                    : [];
            },
        },
        favorites: {
            async loadFavorites(): Promise<IMusic.IMusicItem[]> {
                return [];
            },
        },
        dislikes: createMemoryDislikeStore(),
        now: () => NOW,
        random: () => 0.42,
    };
}

/**
 * 有画像、候选管够的常规场景。
 *
 * @returns 依赖
 */
function regularDeps(): IRecommendDeps {
    // 40 首候选：掺 12 首熟悉歌曲之后，推荐那一侧也够 18 首
    return makeDeps([event("周杰伦", "heard-1")], { "id-周杰伦": freshSongs(40) });
}

/**
 * 收集一批里所有歌曲键。
 *
 * @param songs 歌曲
 * @returns 键数组
 */
function keysOf(songs: readonly IMusic.IMusicItem[]): string[] {
    return songs.map((song) => songKeyOf(song));
}

/* --------------------------------------------------------- 配比纯函数 */

test("isFamiliarSlot：1/3 → 30 首里恰好 10 首，位置固定", () => {
    const slots: number[] = [];
    for (let index = 0; index < 30; index += 1) {
        if (isFamiliarSlot(index, FAMILIAR)) {
            slots.push(index);
        }
    }
    assert.deepEqual(slots, [2, 5, 8, 11, 14, 17, 20, 23, 26, 29]);
    assert.equal(slots.length, 10);
});

test("isFamiliarSlot：2/5 → 30 首里恰好 12 首，位置固定", () => {
    const slots: number[] = [];
    for (let index = 0; index < 30; index += 1) {
        if (isFamiliarSlot(index, BALANCED)) {
            slots.push(index);
        }
    }
    assert.deepEqual(slots, [2, 4, 7, 9, 12, 14, 17, 19, 22, 24, 27, 29]);
    assert.equal(slots.length, 12);
});

test("isFamiliarSlot：3/8 → 30 首里恰好 11 首，位置固定", () => {
    const slots: number[] = [];
    for (let index = 0; index < 30; index += 1) {
        if (isFamiliarSlot(index, EXPLORE)) {
            slots.push(index);
        }
    }
    assert.deepEqual(slots, [2, 5, 7, 10, 13, 15, 18, 21, 23, 26, 29]);
    assert.equal(slots.length, 11);
});

test("isFamiliarSlot：任意连续 den 首里恰好 num 首（不攒误差）", () => {
    const ratios: IFamiliarRatio[] = [FAMILIAR, BALANCED, EXPLORE];
    for (const ratio of ratios) {
        // 对齐到 den 的整数倍开窗：起始偏移那一段本来就没有完整窗口
        for (let windowStart = 0; windowStart < 100; windowStart += ratio.den) {
            let count = 0;
            for (let offset = 0; offset < ratio.den; offset += 1) {
                if (isFamiliarSlot(windowStart + offset, ratio)) {
                    count += 1;
                }
            }
            assert.equal(
                count,
                ratio.num,
                `配比 ${ratio.num}/${ratio.den} 在 [${windowStart}, ${windowStart + ratio.den}) 里应恰好 ${ratio.num} 首`,
            );
        }
    }
});

test("isFamiliarSlot：配比非法（0 首 / 分母 0）一律不掺，绝不出 NaN", () => {
    assert.equal(isFamiliarSlot(0, { num: 0, den: 3 }), false);
    assert.equal(isFamiliarSlot(7, { num: 0, den: 3 }), false);
    assert.equal(isFamiliarSlot(7, { num: 1, den: 0 }), false);
    assert.equal(isFamiliarSlot(-1, FAMILIAR), false);
});

/* --------------------------------------------------------- 掺入逻辑 */

test("池子为空 → 不掺（familiarCount 为 0，行为与旧版一致）", async () => {
    const deps = regularDeps();
    const batch = await runNextBatch(deps, 30, { familiarRatio: BALANCED });
    assert.equal(batch.familiarCount, 0);
    assert.equal(batch.songs.length, 30);
    // 一首来自池子的都没有（池子压根没传）
    assert.ok(batch.songs.every((song) => song.platform === "wy"));

    const emptyPool = await runNextBatch(deps, 30, {
        familiarRatio: BALANCED,
        familiarPool: [],
    });
    assert.equal(emptyPool.familiarCount, 0);
    assert.ok(emptyPool.songs.every((song) => song.platform === "wy"));
});

test("2/5 配比：30 首里恰好 12 首熟悉，且落在配比规定的位置上", async () => {
    const pool = poolSongs(40);
    const poolKeys = new Set(keysOf(pool));
    const batch = await runNextBatch(regularDeps(), 30, {
        familiarRatio: BALANCED,
        familiarPool: pool,
    });

    assert.equal(batch.songs.length, 30);
    assert.equal(batch.familiarCount, 12);

    // 逐位核对：该是熟悉位的必须来自池子，不该是的必须不是
    for (let index = 0; index < batch.songs.length; index += 1) {
        const fromPool = poolKeys.has(songKeyOf(batch.songs[index]));
        assert.equal(
            fromPool,
            isFamiliarSlot(index, BALANCED),
            `第 ${index} 首的来路与配比不符`,
        );
    }

    // 实际数出来的熟悉歌曲数必须与 familiarCount 对得上
    assert.equal(batch.songs.filter((song) => poolKeys.has(songKeyOf(song))).length, 12);
});

test("同一批里不出重复歌曲", async () => {
    const batch = await runNextBatch(regularDeps(), 30, {
        familiarRatio: FAMILIAR,
        familiarPool: poolSongs(40),
    });
    const keys = keysOf(batch.songs);
    assert.equal(new Set(keys).size, keys.length);
});

test("exclude / dislike 里的歌不会以「熟悉」身份混回来", async () => {
    const deps = regularDeps();
    await deps.dislikes.put({
        id: "kw:fav-2",
        platform: "kw",
        musicId: "fav-2",
        normKey: "收藏2|孙燕姿",
        title: "收藏2",
        artist: "孙燕姿",
        createdAt: NOW,
    });
    const batch = await runNextBatch(deps, 15, {
        familiarRatio: FAMILIAR,
        familiarPool: poolSongs(20),
        // 当前队列里的歌：调用方会用 songKey() 拼这个集合
        exclude: new Set([songKey("kw", "fav-1")]),
    });

    const ids = batch.songs.map((song) => song.id);
    assert.ok(!ids.includes("fav-1"), "exclude 里的歌不该出现");
    assert.ok(!ids.includes("fav-2"), "dislike 过的歌不该出现");
    // 15 首里 1/3 → 5 首熟悉（池子够，第 6 个熟悉位在 index 17，超出范围）
    assert.equal(batch.familiarCount, 5);
});

test("池子里的脏数据与重复被过滤掉，不足的一侧退到推荐歌", async () => {
    const dirtyPool: IMusic.IMusicItem[] = [
        { platform: "kw", id: "fav-1", title: "收藏1", artist: "孙燕姿" },
        { platform: "kw", id: "fav-1", title: "收藏1(重复)", artist: "孙燕姿" },
        { platform: "kw", id: "fav-2", title: "收藏2", artist: "孙燕姿" },
        { platform: "kw", id: "", title: "缺 id", artist: "孙燕姿" },
        { platform: "", id: "no-platform", title: "缺平台", artist: "孙燕姿" },
    ];
    const batch = await runNextBatch(regularDeps(), 12, {
        familiarRatio: BALANCED,
        familiarPool: dirtyPool,
    });

    // 12 首里有 4 个熟悉位（2/5），池子只有 2 首可用 → 只掺 2 首，其余位退到推荐
    assert.equal(batch.familiarCount, 2);
    assert.equal(batch.songs.length, 12);
    const keys = keysOf(batch.songs);
    assert.equal(new Set(keys).size, keys.length);
});

test("推荐批次提前取空时退到池子，familiarCount 如实统计", async () => {
    // 候选只有 3 首，池子很足：最终整批主要由熟悉歌曲兜底
    const deps = makeDeps([event("周杰伦", "heard-1")], { "id-周杰伦": freshSongs(3) });
    const batch = await runNextBatch(deps, 20, {
        familiarRatio: EXPLORE,
        familiarPool: poolSongs(40),
    });

    assert.equal(batch.songs.length, 20);
    // 3/8 → 20 首里 7 个熟悉位（2,5,7,10,13,15,18），其余位退到池子 → 20 - 3 = 17
    assert.equal(batch.songs.filter((song) => song.platform === "wy").length, 3);
    assert.equal(batch.familiarCount, 17);
});

test("冷启动：整批就是「我喜欢」，familiarCount 如实等于条数", async () => {
    const deps = makeDeps([], {});
    const favorites: IMusic.IMusicItem[] = poolSongs(5);
    deps.favorites = {
        async loadFavorites(limit: number): Promise<IMusic.IMusicItem[]> {
            return favorites.slice(0, limit);
        },
    };
    const batch = await runNextBatch(deps, 10, {
        familiarRatio: FAMILIAR,
        familiarPool: poolSongs(40),
    });

    assert.equal(batch.coldStart, true);
    assert.equal(batch.songs.length, 5);
    assert.equal(batch.familiarCount, 5);
});

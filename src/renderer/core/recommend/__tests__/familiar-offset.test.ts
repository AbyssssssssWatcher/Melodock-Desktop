/**
 * @file renderer/core/recommend/__tests__/familiar-offset.test.ts
 * @description
 * 「配比的全局序号」（`INextBatchOptions.familiarOffset`）的单测（**纯离线**）。
 *
 * ## 这条特性为什么需要单测
 *
 * 用户要的是「每 30 首里 20 / 15 / 10 首熟悉」，而补歌是**每 5 首一小批**。
 * 配比函数按「第 index 首该不该是熟悉歌」逐位判断，如果每一小批都从 0 起算，
 * 30 首的尺度就被切成六个独立小窗：熟悉档每窗只掺 3 首（60%），
 * 探索档每窗只掺 1~2 首 —— 和档位说明差得离谱，而且**没有任何报错**，
 * 只能靠数歌才能发现。这里用「六批 5 首合计恰好 20 首」把这件事钉死。
 *
 * ## 为什么直接 import `../pipeline` 而不是 `../index`
 *
 * `index.ts` 一 import 就执行 `setRecommendDeps(createProductionRecommendDeps())`，
 * 把 Dexie 和 `PlatformAdapter` 拉进来 —— 在 Node 里跑不起来。
 * 探针与单测要验证的是同一份编排逻辑，依赖走端口注入即可，不必碰 `index`。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/familiar-offset.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { isFamiliarSlot, runNextBatch } from "../pipeline";
import type { IFamiliarRatio } from "../pipeline";
import { songKeyOf } from "../keys";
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
 * 三档配比，与 `shuffle-view/store.ts` 的 `FAMILIAR_RATIO` / `BALANCED_RATIO` /
 * `EXPLORE_RATIO` **同值**（那边是常量、这边是测试夹具，改了档位这里也该跟着改）。
 */
const FAMILIAR: IFamiliarRatio = { num: 20, den: 30 };
const BALANCED: IFamiliarRatio = { num: 15, den: 30 };
const EXPLORE: IFamiliarRatio = { num: 10, den: 30 };

/**
 * 造一条播放事件（只为让画像非空，避免走冷启动分支）。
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
 * 造推荐候选（未听过的歌，平台 `wy`）。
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
 * 造熟悉歌曲池（模拟渲染层从「我喜欢 + 收藏歌单 + 订阅歌单」拼好的结果，平台 `kw`）。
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
 * 造依赖：单一歌手画像 + 足够多的候选，随机源固定（可复现）。
 *
 * @param freshCount 候选条数
 * @returns 依赖
 */
function makeDeps(freshCount: number): IRecommendDeps {
    const events = [event("周杰伦", "heard-1")];
    const artistSongs: Record<string, IRemoteSong[]> = {
        "id-周杰伦": freshSongs(freshCount),
    };
    return {
        events: {
            async loadEvents(fromMs: number, toMs: number): Promise<IEcho.IPlayEvent[]> {
                return events.filter(
                    (item) => item.startedAt >= fromMs && item.startedAt <= toMs,
                );
            },
            async countEvents(fromMs: number, toMs: number): Promise<number> {
                return events.filter(
                    (item) => item.startedAt >= fromMs && item.startedAt <= toMs,
                ).length;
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
                return {
                    platform,
                    id: artistId,
                    name: artistId,
                    songs: artistSongs[artistId] ?? [],
                };
            },
            async getAlbumDetail(
                platform: SheetPlatform,
                albumId: string,
            ): Promise<IRemoteAlbum> {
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
 * 取从 `start` 开始的 `count` 个位置，每一位该不该是熟悉歌曲。
 *
 * @param start 全局起始序号
 * @param count 位置个数
 * @param ratio 配比
 * @returns 布尔数组（`true` = 熟悉位）
 */
function slotsFrom(
    start: number,
    count: number,
    ratio: IFamiliarRatio,
): boolean[] {
    const slots: boolean[] = [];
    for (let index = 0; index < count; index += 1) {
        slots.push(isFamiliarSlot(start + index, ratio));
    }
    return slots;
}

/**
 * 数从 `start` 开始连续 `den` 个位置里有几个熟悉位。
 *
 * @param start 起始序号
 * @param ratio 配比
 * @returns 熟悉位数
 */
function countInWindow(start: number, ratio: IFamiliarRatio): number {
    return slotsFrom(start, ratio.den, ratio).filter(Boolean).length;
}

/* ------------------------------------------------- 三档新配比的 30 首落位 */

test("三档新配比：30 个位置里恰好 20 / 15 / 10 首熟悉", () => {
    assert.equal(countInWindow(0, FAMILIAR), 20);
    assert.equal(countInWindow(0, BALANCED), 15);
    assert.equal(countInWindow(0, EXPLORE), 10);

    // 顺手钉死具体落位：将来有人改动差分公式，这里会立刻红
    assert.deepEqual(slotsFrom(0, 30, FAMILIAR), [
        false, true, true, false, true, true, false, true, true, false,
        true, true, false, true, true, false, true, true, false, true,
        true, false, true, true, false, true, true, false, true, true,
    ]);
});

test("三档新配比：任意连续 30 个位置都恰好是该数量（不攒误差）", () => {
    for (const ratio of [FAMILIAR, BALANCED, EXPLORE]) {
        /**
         * 起始位置刻意取**不对齐 den** 的值：分母是 30，如果只在 0 / 30 / 60
         * 这些对齐点验证，偏移算错也测不出来 —— 而补歌的偏移恰恰都是 5 的倍数（5 / 10 / 15…）。
         */
        for (let start = 0; start <= 120; start += 1) {
            assert.equal(
                countInWindow(start, ratio),
                ratio.num,
                `配比 ${ratio.num}/${ratio.den} 在 [${start}, ${start + ratio.den}) 里应恰好 ${ratio.num} 首`,
            );
        }
    }
});

/* --------------------------------------------------------- 偏移生效的证据 */

test("熟悉档 20/30：偏移 30 起的五位是 [否,是,是,否,是]", () => {
    assert.deepEqual(slotsFrom(30, 5, FAMILIAR), [false, true, true, false, true]);
});

test("熟悉档 20/30：偏移 35 起的五位是 [是,否,是,是,否]", () => {
    assert.deepEqual(slotsFrom(35, 5, FAMILIAR), [true, false, true, true, false]);
});

test("熟悉档 20/30：偏移 40 起的五位是 [是,是,否,是,是]", () => {
    assert.deepEqual(slotsFrom(40, 5, FAMILIAR), [true, true, false, true, true]);
});

/* --------------------------------------------- 偏移真的被 runNextBatch 用上 */

test("runNextBatch：familiarOffset=40 的 5 首里 4 首熟悉，不传时只有 3 首", async () => {
    const pool = poolSongs(20);
    const poolKeys = new Set(pool.map((song) => songKeyOf(song)));

    const withOffset = await runNextBatch(makeDeps(40), 5, {
        familiarRatio: FAMILIAR,
        familiarPool: pool,
        familiarOffset: 40,
    });
    assert.equal(withOffset.songs.length, 5);
    assert.equal(withOffset.familiarCount, 4);
    // 逐位核对来路：[是,是,否,是,是] —— 熟悉位必须真的来自池子
    assert.deepEqual(
        withOffset.songs.map((song) => poolKeys.has(songKeyOf(song))),
        [true, true, false, true, true],
    );

    const withoutOffset = await runNextBatch(makeDeps(40), 5, {
        familiarRatio: FAMILIAR,
        familiarPool: pool,
    });
    assert.equal(withoutOffset.songs.length, 5);
    assert.equal(withoutOffset.familiarCount, 3);
    assert.deepEqual(
        withoutOffset.songs.map((song) => poolKeys.has(songKeyOf(song))),
        [false, true, true, false, true],
    );
});

test("runNextBatch：每批 5 首、偏移累加，六批合计恰好 20 首熟悉（30 首窗口成立）", async () => {
    const pool = poolSongs(20);
    const expectedPerBatch = [3, 3, 4, 3, 3, 4];

    let total = 0;
    for (let batchIndex = 0; batchIndex < expectedPerBatch.length; batchIndex += 1) {
        const offset = batchIndex * 5;
        const batch = await runNextBatch(makeDeps(40), 5, {
            familiarRatio: FAMILIAR,
            familiarPool: pool,
            familiarOffset: offset,
        });
        assert.equal(
            batch.familiarCount,
            expectedPerBatch[batchIndex],
            `偏移 ${offset} 的 5 首里应有 ${expectedPerBatch[batchIndex]} 首熟悉`,
        );
        total += batch.familiarCount;
    }
    assert.equal(total, 20, "30 首的窗口里必须恰好 20 首熟悉");

    // 对照：如果每批都从 0 起算（旧行为），六批只有 18 首 —— 这正是要修的缺陷
    let legacyTotal = 0;
    for (let batchIndex = 0; batchIndex < 6; batchIndex += 1) {
        const batch = await runNextBatch(makeDeps(40), 5, {
            familiarRatio: FAMILIAR,
            familiarPool: pool,
        });
        legacyTotal += batch.familiarCount;
    }
    assert.equal(legacyTotal, 18);
});

test("familiarOffset 为脏值（负数 / NaN / 小数）时夹成合法序号，绝不改变配比口径", async () => {
    const pool = poolSongs(20);
    const baseline = await runNextBatch(makeDeps(40), 5, {
        familiarRatio: FAMILIAR,
        familiarPool: pool,
        familiarOffset: 0,
    });

    for (const dirty of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0.9]) {
        const batch = await runNextBatch(makeDeps(40), 5, {
            familiarRatio: FAMILIAR,
            familiarPool: pool,
            familiarOffset: dirty,
        });
        assert.equal(
            batch.familiarCount,
            baseline.familiarCount,
            `familiarOffset=${String(dirty)} 应等价于 0`,
        );
    }
});

test("探索档 10/30：偏移 5 起的 5 首掺 2 首（每批独立起算只有 1 首）", async () => {
    const pool = poolSongs(20);
    const withOffset = await runNextBatch(makeDeps(40), 5, {
        familiarRatio: EXPLORE,
        familiarPool: pool,
        familiarOffset: 5,
    });
    assert.equal(withOffset.familiarCount, 2);

    const withoutOffset = await runNextBatch(makeDeps(40), 5, {
        familiarRatio: EXPLORE,
        familiarPool: pool,
    });
    assert.equal(withoutOffset.familiarCount, 1);
});

/**
 * 造「本地刷歌池」候选：每首歌不同歌手，便于验证顺序与去重。
 *
 * @param count 条数
 * @returns 歌曲
 */
function poolCandidates(count: number): IMusic.IMusicItem[] {
    const songs: IMusic.IMusicItem[] = [];
    for (let index = 1; index <= count; index += 1) {
        songs.push({
            platform: "wy",
            id: `pool-${index}`,
            title: `池子${index}`,
            artist: `歌手${index}`,
            duration: 210,
        });
    }
    return songs;
}

test("candidateSongs：按调用方给的顺序直接采用，不再走平台扩展", async () => {
    // 平台侧一个候选都没有：能出歌只可能是用了 candidateSongs
    const deps = makeDeps(0);
    const provided = poolCandidates(8);
    const batch = await runNextBatch(deps, 6, { candidateSongs: provided });

    assert.deepEqual(
        batch.songs.map((song) => songKeyOf(song)),
        provided.slice(0, 6).map((song) => songKeyOf(song)),
    );
});

test("candidateSongs：黑名单与批内重复会被过滤，数量不足也不硬凑", async () => {
    const deps = makeDeps(0);
    const [first, second, third] = poolCandidates(3);
    const batch = await runNextBatch(deps, 6, {
        candidateSongs: [first, first, second, third],
        exclude: new Set([songKeyOf(second)]),
    });

    assert.deepEqual(
        batch.songs.map((song) => songKeyOf(song)),
        [songKeyOf(first), songKeyOf(third)],
    );
});

test("candidateSongs 为空时回落到平台扩展（旧行为不变）", async () => {
    const deps = makeDeps(8);
    const batch = await runNextBatch(deps, 6, { candidateSongs: [] });
    assert.equal(batch.songs.length, 6);
});

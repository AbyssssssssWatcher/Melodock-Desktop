/**
 * @file renderer/core/recommend/__tests__/rank.test.ts
 * @description
 * 出队排序单测（**纯离线**）：加权随机的「随机性 / 偏向性」、
 * 同歌手 ≤2 连出、同平台 ≤2 连出、同平台同曲去重。
 *
 * 运行：`npx tsx --test src/renderer/core/recommend/__tests__/rank.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { countByArtist, countByPlatform, rankSongs } from "../rank";
import { REC } from "../consts";

/**
 * 造一首候选歌。
 *
 * @param platform 平台
 * @param id 歌曲 id
 * @param artist 歌手
 * @param title 歌名
 * @returns 歌曲
 */
function song(platform: string, id: string, artist: string, title = `歌-${id}`): IMusic.IMusicItem {
    return { platform, id, artist, title, duration: 200 };
}

/**
 * 确定性随机源（避免 Math.random 让断言偶发失败）。
 *
 * @param seed 种子
 * @returns `[0,1)` 生成器
 */
function createRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) % 4294967296;
        return state / 4294967296;
    };
}

/**
 * 造一个池子：`count` 个歌手，每人 `perArtist` 首，平台轮转。
 *
 * @param count 歌手数
 * @param perArtist 每人几首
 * @returns 候选
 */
function createPool(count: number, perArtist: number): IMusic.IMusicItem[] {
    const platforms = ["wy", "tx", "kw"];
    const songs: IMusic.IMusicItem[] = [];
    for (let artistIndex = 0; artistIndex < count; artistIndex += 1) {
        for (let songIndex = 0; songIndex < perArtist; songIndex += 1) {
            songs.push(
                song(
                    platforms[(artistIndex + songIndex) % platforms.length],
                    `a${artistIndex}-s${songIndex}`,
                    `歌手${artistIndex}`,
                ),
            );
        }
    }
    return songs;
}

/**
 * 统计「末尾连续相同值」的最大值。
 *
 * @param values 序列
 * @returns 最长连出
 */
function maxRun(values: string[]): number {
    let best = 0;
    let run = 0;
    for (let index = 0; index < values.length; index += 1) {
        run = index > 0 && values[index] === values[index - 1] ? run + 1 : 1;
        best = Math.max(best, run);
    }
    return best;
}

test("size 为 0 / 负数时返回空（不抛错）", () => {
    const pool = createPool(3, 3);
    assert.deepEqual(rankSongs(pool, { size: 0, artistWeightOf: () => 0.5 }), []);
    assert.deepEqual(rankSongs(pool, { size: -5, artistWeightOf: () => 0.5 }), []);
});

test("候选不够时只返回现有的（有几首给几首，不复制填充）", () => {
    const pool = [song("wy", "1", "甲"), song("wy", "2", "乙")];
    const result = rankSongs(pool, { size: 10, artistWeightOf: () => 0.5, random: createRandom(7) });
    assert.equal(result.length, 2);
    assert.equal(new Set(result.map((item) => item.id)).size, 2);
});

test("同一歌手最多连出 2 首（30 首 8 歌手，各平台都可选）", () => {
    const pool = createPool(8, 6);
    for (const seed of [1, 2, 3, 12345]) {
        const result = rankSongs(pool, {
            size: 30,
            artistWeightOf: () => 0.5,
            random: createRandom(seed),
        });
        const run = maxRun(result.map((item) => item.artist));
        assert.ok(run <= REC.MAX_CONSECUTIVE_ARTIST, `seed=${seed} 同歌手连出 ${run} 首`);
    }
});

test("同一平台最多连出 2 首（跨平台打散）", () => {
    const pool = createPool(10, 5);
    for (const seed of [11, 22, 33]) {
        const result = rankSongs(pool, {
            size: 30,
            artistWeightOf: () => 0.5,
            random: createRandom(seed),
        });
        const run = maxRun(result.map((item) => item.platform));
        assert.ok(run <= REC.MAX_CONSECUTIVE_PLATFORM, `seed=${seed} 同平台连出 ${run} 首`);
    }
});

test("池子里只有 1 个歌手时放宽约束也要填满（不能空着）", () => {
    const pool = Array.from({ length: 5 }, (_unused, index) => song("wy", `only-${index}`, "独苗"));
    const result = rankSongs(pool, { size: 5, artistWeightOf: () => 0.5, random: createRandom(3) });
    assert.equal(result.length, 5);
});

test("加权随机的偏向性：高权重歌手出现次数明显更多", () => {
    // 三个歌手各 20 首：权重 0.9 / 0.3 / 0.05
    const pool = [
        ...Array.from({ length: 20 }, (_unused, index) => song("wy", `heavy-${index}`, "红人")),
        ...Array.from({ length: 20 }, (_unused, index) => song("tx", `mid-${index}`, "中间")),
        ...Array.from({ length: 20 }, (_unused, index) => song("kw", `light-${index}`, "冷门")),
    ];
    const weightOf = (name: string): number => (name === "红人" ? 0.9 : name === "中间" ? 0.3 : 0.05);
    let heavyTotal = 0;
    let lightTotal = 0;
    let total = 0;
    for (const seed of [1, 2, 3]) {
        const result = rankSongs(pool, { size: 30, artistWeightOf: weightOf, random: createRandom(seed) });
        heavyTotal += result.filter((item) => item.artist === "红人").length;
        lightTotal += result.filter((item) => item.artist === "冷门").length;
        total += result.length;
    }
    // 连出约束把红人压在 ~2/3 上限，但仍应明显超过一半
    assert.ok(heavyTotal > total * 0.5, `红人只出现 ${heavyTotal}/${total} 次`);
    assert.ok(lightTotal < heavyTotal / 3, `冷门出现 ${lightTotal} 次，没有被压低`);
});

test("加权随机不是「每次同样的顺序」（随机性检查）", () => {
    const pool = createPool(8, 6);
    const weightOf = (): number => 0.5;
    const first = rankSongs(pool, { size: 20, artistWeightOf: weightOf, random: createRandom(1) });
    const second = rankSongs(pool, { size: 20, artistWeightOf: weightOf, random: createRandom(2) });
    assert.notDeepEqual(
        first.map((item) => item.id),
        second.map((item) => item.id),
    );
});

test("去重：platform + id 完全相同的只留一条", () => {
    const pooled = [song("wy", "1", "甲"), song("wy", "1", "甲"), song("wy", "2", "乙")];
    const result = rankSongs(pooled, { size: 10, artistWeightOf: () => 0.5, random: createRandom(5) });
    assert.equal(result.length, 2);
});

test("去重：同平台同曲（不同 id，如 (Live)/(Cover) 变体）只留一条", () => {
    const pooled = [
        song("tx", "aaa", "甲", "我要你"),
        song("tx", "bbb", "甲", "我要你 (Live)"),
        song("tx", "ccc", "乙", "别的歌"),
    ];
    const result = rankSongs(pooled, { size: 10, artistWeightOf: () => 0.5, random: createRandom(5) });
    // 两首「我要你」归一化后同名同歌手同平台 → 只留 1 首
    assert.equal(result.filter((item) => item.artist === "甲").length, 1);
    assert.equal(result.length, 2);
});

test("跨平台同曲**不**去重（不同音源可播性不同，留备用）", () => {
    const pooled = [song("wy", "1", "甲", "晴天"), song("tx", "2", "甲", "晴天")];
    const result = rankSongs(pooled, { size: 10, artistWeightOf: () => 0.5, random: createRandom(5) });
    assert.equal(result.length, 2);
});

test("缺 platform / id 的条目被丢弃（进队列也是废条目）", () => {
    const pooled = [
        song("", "1", "甲"),
        song("wy", "", "甲"),
        song("wy", "ok", "甲"),
    ];
    const result = rankSongs(pooled, { size: 10, artistWeightOf: () => 0.5, random: createRandom(5) });
    assert.equal(result.length, 1);
    assert.equal(result[0].id, "ok");
});

test("countByPlatform / countByArtist：统计口径", () => {
    const songs = [song("wy", "1", "甲/乙"), song("wy", "2", "甲"), song("tx", "3", "丙")];
    assert.deepEqual(countByPlatform(songs), { wy: 2, tx: 1 });
    const artists = countByArtist(songs);
    assert.equal(artists[0][0], "甲");
    assert.equal(artists[0][1], 2);
});

/**
 * @file renderer/core/home-feed/__tests__/account-daily.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/account-daily.test.ts`
 *
 * 只测 `allocateAccountDaily`（纯函数）。`loadAccountDaily` 是编排层，
 * 依赖真实平台与账号，放到启动验收里验。
 *
 * 重点覆盖「平台给不满配额」这条：日推固定 30 首，但冷启动账号、版权变动、
 * 凭证半失效都可能只回十几首 —— 不补位的话用户会看到「每日推荐 23 首」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { allocateAccountDaily } from "../account-daily";
import type { FeedPlatform } from "../platforms";

/** 造一批歌：`wy-0` / `wy-1` … */
function makeSongs(platform: FeedPlatform, count: number): IMusic.IMusicItem[] {
    return Array.from({ length: count }, (_, index) => ({
        platform,
        id: `${platform}-${index}`,
        title: `${platform} 第 ${index} 首`,
        artist: "测试",
    })) as IMusic.IMusicItem[];
}

test("1. 一家登录 → 30 首全部来自它", () => {
    const songs = allocateAccountDaily(
        [{ platform: "wy", count: 30 }],
        [{ platform: "wy", songs: makeSongs("wy", 30) }],
        30,
    );
    assert.equal(songs.length, 30);
    assert.ok(songs.every((song) => song.platform === "wy"));
});

test("2. 两家登录 → 各 15 首，且列表交替排开（不是 15 首连着同一家）", () => {
    const songs = allocateAccountDaily(
        [
            { platform: "wy", count: 15 },
            { platform: "tx", count: 15 },
        ],
        [
            { platform: "wy", songs: makeSongs("wy", 30) },
            { platform: "tx", songs: makeSongs("tx", 30) },
        ],
        30,
    );

    const wyCount = songs.filter((song) => song.platform === "wy").length;
    const txCount = songs.filter((song) => song.platform === "tx").length;
    assert.equal(wyCount, 15);
    assert.equal(txCount, 15);
    assert.equal(songs.length, 30);
    // 前两首必须来自不同平台
    assert.notEqual(songs[0].platform, songs[1].platform);
});

test("3. 三家登录 → 各 10 首", () => {
    const songs = allocateAccountDaily(
        [
            { platform: "wy", count: 10 },
            { platform: "tx", count: 10 },
            { platform: "kg", count: 10 },
        ],
        [
            { platform: "wy", songs: makeSongs("wy", 30) },
            { platform: "tx", songs: makeSongs("tx", 30) },
            { platform: "kg", songs: makeSongs("kg", 30) },
        ],
        30,
    );
    assert.equal(songs.length, 30);
    for (const platform of ["wy", "tx", "kg"] as FeedPlatform[]) {
        assert.equal(songs.filter((song) => song.platform === platform).length, 10);
    }
});

test("4. 某家给不满 → 缺口由别家的富余补上（卡片仍是 30 首）", () => {
    const songs = allocateAccountDaily(
        [
            { platform: "wy", count: 15 },
            { platform: "tx", count: 15 },
        ],
        [
            // wy 只回 8 首（配额 15），缺 7 首
            { platform: "wy", songs: makeSongs("wy", 8) },
            { platform: "tx", songs: makeSongs("tx", 30) },
        ],
        30,
    );

    assert.equal(songs.length, 30);
    assert.equal(songs.filter((song) => song.platform === "wy").length, 8);
    assert.equal(songs.filter((song) => song.platform === "tx").length, 22);
});

test("5. 所有平台加起来都不够 → 有多少给多少，绝不编数据", () => {
    const songs = allocateAccountDaily(
        [
            { platform: "wy", count: 15 },
            { platform: "tx", count: 15 },
        ],
        [
            { platform: "wy", songs: makeSongs("wy", 4) },
            { platform: "tx", songs: makeSongs("tx", 5) },
        ],
        30,
    );
    assert.equal(songs.length, 9);
});

test("6. 某家返回空（凭证过期）→ 另一家顶上，不整卡片空白", () => {
    const songs = allocateAccountDaily(
        [
            { platform: "wy", count: 15 },
            { platform: "tx", count: 15 },
        ],
        [
            { platform: "wy", songs: [] },
            { platform: "tx", songs: makeSongs("tx", 30) },
        ],
        30,
    );
    assert.equal(songs.length, 30);
    assert.ok(songs.every((song) => song.platform === "tx"));
});

test("7. 边界：无配额 / 空批次 / size=0 → 空数组，不崩", () => {
    assert.deepEqual(allocateAccountDaily([], [], 30), []);
    assert.deepEqual(
        allocateAccountDaily([{ platform: "wy", count: 30 }], [], 30),
        [],
    );
    assert.deepEqual(
        allocateAccountDaily([{ platform: "wy", count: 30 }], [{ platform: "wy", songs: makeSongs("wy", 5) }], 0),
        [],
    );
});

test("8. 结果里不出现重复 id（跨平台同一个 id 不会被误当重复）", () => {
    const songs = allocateAccountDaily(
        [
            { platform: "wy", count: 15 },
            { platform: "tx", count: 15 },
        ],
        [
            { platform: "wy", songs: makeSongs("wy", 30) },
            { platform: "tx", songs: makeSongs("tx", 30) },
        ],
        30,
    );
    const keys = songs.map((song) => `${song.platform}:${song.id}`);
    assert.equal(new Set(keys).size, keys.length);
});

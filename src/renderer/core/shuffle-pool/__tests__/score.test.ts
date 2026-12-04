/**
 * @file renderer/core/shuffle-pool/__tests__/score.test.ts
 * @description
 * 池内打分 / 出池的纯函数单测（**零 IO**）：正负权重求和、disliked 与 exclude 排除、
 * 随机抖动可注入、歌手上限 1 → 2 → 补满三段放宽。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/score.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { pickWithArtistCap, scorePoolSongs } from "../score";
import { songKeyOf } from "@renderer/core/recommend/keys";
import type { IPoolSongRow } from "../types";

/**
 * 造一首歌。
 *
 * @param id 歌曲 id
 * @param artist 歌手（原串，多歌手不拆）
 * @param platform 平台
 * @returns 歌曲
 */
function song(id: string, artist = "歌手A", platform = "wy"): IMusic.IMusicItem {
    return { platform, id, artist, title: `歌-${id}`, duration: 200 };
}

/**
 * 造一行池内数据。
 *
 * @param item 歌曲
 * @param tags 标签键
 * @param state 状态
 * @returns 行
 */
function row(
    item: IMusic.IMusicItem,
    tags: string[],
    state: "new" | "liked" | "disliked" = "new",
): IPoolSongRow {
    return {
        key: songKeyOf(item),
        song: item,
        tags,
        state,
        firstSeenAt: 0,
        updatedAt: 0,
    };
}

/** 无抖动的随机源（0.5 → 抖动系数为 0） */
const noJitter = () => 0.5;
/** 抖到最大值的随机源 */
const maxJitter = () => 1;
/** 抖到最小值的随机源 */
const minJitter = () => 0;

test("scorePoolSongs：score = Σ 标签权重（可为负）", () => {
    const weights = new Map([
        ["wy:华语", 1.8],
        ["wy:摇滚", 0.9],
        ["wy:说唱", -1.2],
    ]);
    const rows = [
        row(song("1"), ["wy:华语", "wy:摇滚"]),
        row(song("2"), ["wy:华语", "wy:说唱"]),
        row(song("3"), ["wy:未知标签"]), // 没有权重的标签按 0 计
    ];
    const out = scorePoolSongs(rows, weights, new Set(), noJitter);
    const byKey = new Map(out.map((item) => [songKeyOf(item.song), item.score]));
    assert.equal(byKey.get("wy|1"), 2.7);
    assert.ok(Math.abs((byKey.get("wy|2") as number) - 0.6) < 1e-9);
    assert.equal(byKey.get("wy|3"), 0);
    // 分数降序
    assert.deepEqual(
        out.map((item) => item.song.id),
        ["1", "2", "3"],
    );
});

test("scorePoolSongs：disliked 与 exclude 一律排除", () => {
    const rows = [
        row(song("1"), ["wy:华语"]),
        row(song("2"), ["wy:华语"], "disliked"),
        row(song("3"), ["wy:华语"]),
        row(song("4"), ["wy:华语"], "liked"),
    ];
    const out = scorePoolSongs(rows, new Map([["wy:华语", 1]]), new Set(["wy|3"]), noJitter);
    assert.deepEqual(
        out.map((item) => item.song.id).sort(),
        ["1", "4"],
    );
});

test("scorePoolSongs：脏数据（缺 id / 缺平台）不进候选", () => {
    const bad = { platform: "", id: "", artist: "", title: "" } as IMusic.IMusicItem;
    const out = scorePoolSongs([row(bad, ["wy:华语"])], new Map(), new Set(), noJitter);
    assert.equal(out.length, 0);
});

test("scorePoolSongs：抖动可注入，±5%（下限幅度 1）", () => {
    const rows = [row(song("1"), ["wy:华语"])];
    const weights = new Map([["wy:华语", 2]]);
    // base = 2 → span = 0.05 * 2 = 0.1
    assert.equal(scorePoolSongs(rows, weights, new Set(), noJitter)[0].score, 2);
    assert.ok(Math.abs(scorePoolSongs(rows, weights, new Set(), maxJitter)[0].score - 2.1) < 1e-9);
    assert.ok(Math.abs(scorePoolSongs(rows, weights, new Set(), minJitter)[0].score - 1.9) < 1e-9);

    // base = 0 → 幅度取下限 1，避免「全 0 权重」时抖动恒为 0（顺序退化成入库顺序）
    const zero = scorePoolSongs([row(song("9"), ["wy:无"])], new Map(), new Set(), maxJitter);
    assert.ok(Math.abs(zero[0].score - 0.05) < 1e-9);
});

test("scorePoolSongs：空输入返回空数组", () => {
    assert.deepEqual(scorePoolSongs([], new Map(), new Set(), noJitter), []);
});

test("pickWithArtistCap：先按每歌手 1 首取，不够再放宽", () => {
    const rows = [
        row(song("a1", "A"), ["wy:华语"]),
        row(song("a2", "A"), ["wy:华语"]),
        row(song("a3", "A"), ["wy:华语"]),
        row(song("b1", "B"), ["wy:华语"]),
    ];
    const scored = scorePoolSongs(rows, new Map([["wy:华语", 1]]), new Set(), noJitter);
    assert.deepEqual(
        scored.map((item) => item.song.id),
        ["a1", "a2", "a3", "b1"],
    );

    // limit 2：第一段（每歌手 1 首）就够 → A 只出 1 首
    assert.deepEqual(
        pickWithArtistCap(scored, 2).map((item) => item.id),
        ["a1", "b1"],
    );
    // limit 3：第二段放宽到 2 首
    assert.deepEqual(
        pickWithArtistCap(scored, 3).map((item) => item.id),
        ["a1", "b1", "a2"],
    );
    // limit 4：最后按顺序补满（不再管歌手）
    assert.deepEqual(
        pickWithArtistCap(scored, 4).map((item) => item.id),
        ["a1", "b1", "a2", "a3"],
    );
});

test("pickWithArtistCap：maxPerArtist=2 时第一段就是 2", () => {
    const rows = [
        row(song("a1", "A"), ["wy:华语"]),
        row(song("a2", "A"), ["wy:华语"]),
        row(song("a3", "A"), ["wy:华语"]),
    ];
    const scored = scorePoolSongs(rows, new Map([["wy:华语", 1]]), new Set(), noJitter);
    assert.deepEqual(
        pickWithArtistCap(scored, 2, 2).map((item) => item.id),
        ["a1", "a2"],
    );
});

test("pickWithArtistCap：多歌手原串不拆分（合唱算独立歌手）", () => {
    const rows = [
        row(song("1", "周杰伦/费玉清"), ["wy:华语"]),
        row(song("2", "周杰伦"), ["wy:华语"]),
    ];
    const scored = scorePoolSongs(rows, new Map([["wy:华语", 1]]), new Set(), noJitter);
    assert.equal(pickWithArtistCap(scored, 2).length, 2);
});

test("pickWithArtistCap：limit 0 / 非法 limit 返回空数组", () => {
    const scored = scorePoolSongs([row(song("1"), ["wy:华语"])], new Map(), new Set(), noJitter);
    assert.deepEqual(pickWithArtistCap(scored, 0), []);
    assert.deepEqual(pickWithArtistCap(scored, Number.NaN), []);
    assert.deepEqual(pickWithArtistCap([], 10), []);
});

test("pickWithArtistCap：候选不足时有多少给多少（不抛错、不死循环）", () => {
    const scored = scorePoolSongs(
        [row(song("1"), ["wy:华语"]), row(song("2"), ["wy:华语"])],
        new Map(),
        new Set(),
        noJitter,
    );
    assert.equal(pickWithArtistCap(scored, 10).length, 2);
});

/**
 * 造一批同分层的候选：高权重平台在前，便于验证平台上限。
 *
 * @param platform 平台
 * @param count 条数
 * @param prefix 歌手前缀（保证歌手不重复）
 * @returns 行
 */
function platformRows(platform: string, count: number, prefix: string): IPoolSongRow[] {
    const rows: IPoolSongRow[] = [];
    for (let index = 1; index <= count; index += 1) {
        rows.push(row(song(`${platform}-${index}`, `${prefix}${index}`, platform), [`${platform}:top`]));
    }
    return rows;
}

test("pickWithArtistCap：两个平台都够货时，单一平台不超过 60%", () => {
    const rows = [...platformRows("tx", 12, "T"), ...platformRows("wy", 12, "W")];
    const weights = new Map([
        ["tx:top", 2],
        ["wy:top", 1],
    ]);
    const scored = scorePoolSongs(rows, weights, new Set(), noJitter);
    const picked = pickWithArtistCap(scored, 10);
    const tx = picked.filter((item) => item.platform === "tx").length;
    const wy = picked.filter((item) => item.platform === "wy").length;

    assert.equal(picked.length, 10);
    // ceil(10 × 0.6) = 6
    assert.equal(tx, 6);
    assert.equal(wy, 4);
});

test("pickWithArtistCap：某个平台不够时优先补满，不死守平台上限", () => {
    const rows = [...platformRows("tx", 20, "T"), ...platformRows("wy", 3, "W")];
    const weights = new Map([
        ["tx:top", 2],
        ["wy:top", 1],
    ]);
    const scored = scorePoolSongs(rows, weights, new Set(), noJitter);
    const picked = pickWithArtistCap(scored, 10);

    assert.equal(picked.length, 10);
    assert.equal(picked.filter((item) => item.platform === "wy").length, 3);
    // 平台上限被放开，但歌手上限仍然生效
    assert.equal(picked.filter((item) => item.platform === "tx").length, 7);
});

test("pickWithArtistCap：maxPerPlatform 可显式覆盖默认比例", () => {
    const rows = [...platformRows("tx", 12, "T"), ...platformRows("wy", 12, "W")];
    const weights = new Map([
        ["tx:top", 2],
        ["wy:top", 1],
    ]);
    const scored = scorePoolSongs(rows, weights, new Set(), noJitter);
    // limit 6、平台上限 3：两个平台各有货，正好各出 3 首；不会因为 tx 分高就全给 tx
    const picked = pickWithArtistCap(scored, 6, 1, 3);

    assert.equal(picked.length, 6);
    assert.equal(picked.filter((item) => item.platform === "tx").length, 3);
    assert.equal(picked.filter((item) => item.platform === "wy").length, 3);
});

test("pickWithArtistCap：连出上限治「开头连着十几首同一平台」", () => {
    // 复现真机现场：tx 歌分数整体更高（粗粒度标签顶到 +2），批量占比 55% 没超 60%，
    // 但排在最前的全是 tx。占比上限一次都不会触发，只有连出上限能治。
    const rows = [...platformRows("tx", 10, "T"), ...platformRows("wy", 10, "W")];
    const weights = new Map([
        ["tx:top", 2],
        ["wy:top", 1],
    ]);
    const scored = scorePoolSongs(rows, weights, new Set(), noJitter);
    const picked = pickWithArtistCap(scored, 10);
    const platforms = picked.map((item) => item.platform);
    // 前 3 首不能是同平台（MAX_CONSECUTIVE_PLATFORM = 2）
    assert.notEqual(platforms[0] + platforms[1] + platforms[2], "txtxtx");
    // 整批里不存在 3 连
    for (let i = 2; i < platforms.length; i += 1) {
        const triple = platforms[i - 2] + platforms[i - 1] + platforms[i];
        assert.notEqual(triple, "txtxtx", `第 ${i - 1} 首出现 tx 三连`);
        assert.notEqual(triple, "wywywy", `第 ${i - 1} 首出现 wy 三连`);
    }
    assert.equal(picked.length, 10);
});

test("pickWithArtistCap：只有一家有货时连出上限自动放开（不会凑不满）", () => {
    const rows = platformRows("tx", 8, "T");
    const scored = scorePoolSongs(rows, new Map([["tx:top", 2]]), new Set(), noJitter);
    assert.equal(pickWithArtistCap(scored, 8).length, 8);
});

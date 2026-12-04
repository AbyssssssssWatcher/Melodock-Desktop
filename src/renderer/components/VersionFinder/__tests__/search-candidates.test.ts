/**
 * @file renderer/components/VersionFinder/__tests__/search-candidates.test.ts
 * @description
 * 「查找其它版本」候选搜索纯逻辑单测。
 *
 * 覆盖产品口径：
 * - 六个平台结果聚合 + 平台内去重 + 排除当前歌曲自身；
 * - 关键词先「歌名 + 第一位歌手」，回退「歌名」；
 * - 时长差 > 30s 的明显异常被过滤，缺时长的不当异常；
 * - 匹配级别（强 / 弱 / 未知）占位规则；
 * - 「能否试听」只认已启用且支持 musicUrl 的源。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IPlatformSearchResult, IRemoteSong } from "@shared/platform-adapter/main/types";

import {
    MAX_DURATION_DELTA_SECONDS,
    VERSION_FINDER_PLATFORMS,
    aggregateVersionCandidates,
    buildSearchKeywords,
    canPreviewPlatform,
    durationDeltaOf,
    isVersionMatchLevel,
    normalizeSongText,
    readUpstreamMatchLevel,
    resolveMatchLevel,
    splitArtists,
} from "../search-candidates";

/** 造平台歌曲 */
function song(platform: string, id: string, patch: Partial<IRemoteSong> = {}): IRemoteSong {
    return {
        platform: platform as IRemoteSong["platform"],
        id,
        title: patch.title ?? "同名歌曲",
        artist: patch.artist ?? "歌手A",
        duration: patch.duration ?? 200,
        album: patch.album,
        artwork: patch.artwork,
        ...patch,
    } as IRemoteSong;
}

/** 造一份平台搜索结果 */
function page(platform: string, songs: IRemoteSong[]): IPlatformSearchResult {
    return {
        platform: platform as IPlatformSearchResult["platform"],
        keyword: "kw",
        page: 1,
        pageSize: songs.length,
        total: songs.length,
        isEnd: true,
        songs,
    };
}

test("六平台常量与产品口径一致", () => {
    assert.deepEqual(VERSION_FINDER_PLATFORMS, ["wy", "tx", "kg", "kw", "qishui", "bodian"]);
});

test("buildSearchKeywords：精确版 = 歌名 + 第一位歌手，回退版 = 歌名", () => {
    const item: IMusic.IMusicItem = {
        platform: "wy",
        id: "1",
        title: "夜曲",
        artist: "周杰伦/方文山",
    };
    assert.deepEqual(buildSearchKeywords(item), { precise: "夜曲 周杰伦", fallback: "夜曲" });
});

test("buildSearchKeywords：没有歌手时两版相同；没有歌名时退回歌手", () => {
    assert.deepEqual(
        buildSearchKeywords({ platform: "wy", id: "1", title: "夜曲", artist: "" }),
        { precise: "夜曲", fallback: "夜曲" },
    );
    assert.deepEqual(
        buildSearchKeywords({ platform: "wy", id: "1", title: "", artist: "周杰伦" }),
        { precise: "周杰伦", fallback: "" },
    );
});

test("normalizeSongText：忽略括号里的版本后缀、标点与大小写", () => {
    assert.equal(normalizeSongText("Hello (Live)"), "hello");
    assert.equal(normalizeSongText("夜曲【伴奏】"), "夜曲");
    assert.equal(normalizeSongText(" A-B_C "), "abc");
});

test("splitArtists：拆分多歌手并归一化", () => {
    assert.deepEqual(splitArtists("周杰伦/方文山、杨瑞代"), ["周杰伦", "方文山", "杨瑞代"]);
    assert.deepEqual(splitArtists(""), []);
});

test("resolveMatchLevel：同名同歌手=强，同名异歌手=弱，异名=未知", () => {
    const original = song("wy", "1", { title: "夜曲", artist: "周杰伦" });
    assert.equal(resolveMatchLevel(original, song("tx", "2", { title: "夜曲", artist: "周杰伦" })), "strong");
    assert.equal(resolveMatchLevel(original, song("tx", "2", { title: "夜曲", artist: "某翻唱" })), "weak");
    assert.equal(
        resolveMatchLevel(original, song("tx", "2", { title: "夜曲 (Live)", artist: "周杰伦" })),
        "strong",
    );
    assert.equal(resolveMatchLevel(original, song("tx", "2", { title: "完全不同", artist: "周杰伦" })), "unknown");
});

test("durationDeltaOf：任一侧缺时长返回 null", () => {
    const left = song("wy", "1", { duration: 200 });
    assert.equal(durationDeltaOf(left, song("tx", "2", { duration: 230 })), 30);
    assert.equal(durationDeltaOf(left, song("tx", "2", { duration: 0 })), null);
    assert.equal(durationDeltaOf({ ...left, duration: undefined }, song("tx", "2")), null);
});

test("aggregateVersionCandidates：聚合六平台、去重、排除自身", () => {
    const original = song("wy", "1", { title: "夜曲", artist: "周杰伦", duration: 200 });
    const results = [
        page("wy", [song("wy", "1", { title: "夜曲" }), song("wy", "2", { title: "夜曲" })]),
        page("tx", [song("tx", "2", { title: "夜曲" }), song("tx", "2", { title: "夜曲" })]),
        page("kg", [song("kg", "3", { title: "夜曲" })]),
        page("kw", [song("kw", "4", { title: "夜曲" })]),
        page("qishui", [song("qishui", "5", { title: "夜曲" })]),
        page("bodian", [song("bodian", "6", { title: "夜曲" })]),
    ];

    const candidates = aggregateVersionCandidates(original, results);
    const keys = candidates.map((item) => `${item.platform}:${item.song.id}`);
    // 自身 wy:1 被排除；tx:2 重复只留一条
    assert.deepEqual(keys.sort(), ["bodian:6", "kg:3", "kw:4", "qishui:5", "tx:2", "wy:2"]);
    assert.equal(new Set(keys).size, keys.length);
});

test("aggregateVersionCandidates：时长差 > 30s 被过滤，缺时长保留", () => {
    const original = song("wy", "1", { duration: 200 });
    const results = [
        page("tx", [
            song("tx", "ok", { duration: 220 }),
            song("tx", "exact", { duration: 230 }),
            song("tx", "too-long", { duration: 231 }),
            song("tx", "missing", { duration: undefined }),
        ]),
    ];
    const candidates = aggregateVersionCandidates(original, results);
    const ids = candidates.map((item) => item.song.id);
    assert.deepEqual(ids.sort(), ["exact", "missing", "ok"]);
    assert.equal(MAX_DURATION_DELTA_SECONDS, 30);
});

test("aggregateVersionCandidates：按匹配级别 + 时长差排序", () => {
    const original = song("wy", "1", { title: "夜曲", artist: "周杰伦", duration: 200 });
    const results = [
        page("tx", [
            song("tx", "unknown", { title: "别的歌", artist: "别人", duration: 200 }),
            song("tx", "weak", { title: "夜曲", artist: "翻唱", duration: 210 }),
            song("tx", "strong-far", { title: "夜曲", artist: "周杰伦", duration: 225 }),
            song("tx", "strong-near", { title: "夜曲", artist: "周杰伦", duration: 201 }),
        ]),
    ];
    const ids = aggregateVersionCandidates(original, results).map((item) => item.song.id);
    assert.deepEqual(ids, ["strong-near", "strong-far", "weak", "unknown"]);
});

test("canPreviewPlatform：只认已启用且支持 musicUrl 的同平台源", () => {
    const source = (
        platform: string,
        enabled: boolean,
        actions: string[],
    ): ISource.IScriptSource => ({
        sourceId: `s::${platform}`,
        scriptId: "s",
        sourceKey: platform,
        displayName: platform,
        kind: "lx",
        actions,
        qualities: [],
        enabled,
        order: 0,
    });

    assert.equal(canPreviewPlatform("tx", [source("tx", true, ["musicUrl"])]), true);
    assert.equal(canPreviewPlatform("tx", [source("tx", false, ["musicUrl"])]), false);
    assert.equal(canPreviewPlatform("tx", [source("tx", true, ["lyric"])]), false);
    assert.equal(canPreviewPlatform("tx", [source("wy", true, ["musicUrl"])]), false);
    assert.equal(canPreviewPlatform("tx", []), false);
});

test("R3 匹配级别透传：候选自带合法 matchLevel 时优先使用，否则退回占位规则", () => {
    // 无上游字段 → 走本地占位（同名同歌手 = strong）
    const plain = song("tx", "1", { title: "夜曲", artist: "周杰伦" });
    assert.equal(readUpstreamMatchLevel(plain), null);

    // 上游给了合法值 → 原样透传
    const withLevel = { ...song("tx", "2"), matchLevel: "weak" } as IRemoteSong;
    assert.equal(readUpstreamMatchLevel(withLevel), "weak");

    // 非法值 → 视为没有，继续走占位
    const invalid = { ...song("tx", "3"), matchLevel: "perfect" } as unknown as IRemoteSong;
    assert.equal(readUpstreamMatchLevel(invalid), null);

    assert.equal(isVersionMatchLevel("strong"), true);
    assert.equal(isVersionMatchLevel("weak"), true);
    assert.equal(isVersionMatchLevel("unknown"), true);
    assert.equal(isVersionMatchLevel("perfect"), false);
    assert.equal(isVersionMatchLevel(undefined), false);

    // 聚合结果透传上游值（不再用占位规则覆盖）
    const original = song("wy", "9", { title: "夜曲", artist: "周杰伦", duration: 200 });
    const candidates = aggregateVersionCandidates(original, [
        page("tx", [withLevel as IRemoteSong]),
    ]);
    assert.equal(candidates[0].matchLevel, "weak");
});
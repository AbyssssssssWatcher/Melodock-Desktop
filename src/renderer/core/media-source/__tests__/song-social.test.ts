/**
 * @file 歌曲社交数据（收藏数 + 评论数）单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/song-social.test.ts`
 *
 * 这个模块解决的是「每首歌只能显示收藏数和评论数中的一个」：
 * 收藏数只有 QQ 音乐有、评论数要走各家的评论接口，所以必须跨平台找同一首歌。
 *
 * 三条必须锁住的语义：
 * ① 匹配判据（同名 + 歌手命中 + 时长接近）不能把别的版本配进来；
 * ② 源平台能直接查的能力不要额外搜索（省请求、也少一次风控风险）；
 * ③ 失败不缓存 —— 否则一次网络抖动会让这首歌 10 分钟内都缺一块数字。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    buildSearchKeyword,
    createSongSocialCache,
    normalizeSongTitle,
    pickSongMatch,
    resolveCommentSource,
    resolveSongSocial,
    songSocialKey,
    supportsComments,
    type ISongSocialDeps,
    type ISongSocialInput,
} from "../song-social";
import type {
    IRemoteCommentPage,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/**
 * 造一首歌。
 *
 * @param platform 平台
 * @param id 歌曲 id
 * @param title 歌名
 * @param artist 歌手
 * @param duration 时长（秒）
 * @returns 统一歌曲结构（只填本模块用到的字段）
 */
function makeSong(
    platform: SheetPlatform,
    id: string,
    title: string,
    artist: string,
    duration: number,
): IRemoteSong {
    return { platform, id, title, artist, duration } as IRemoteSong;
}

/** 造一页评论（只要 total） */
function makeCommentPage(total?: number): IRemoteCommentPage {
    return { comments: [], hasMore: false, ok: true, total };
}

/** 记录调用的假依赖 */
function createDeps(overrides: Partial<ISongSocialDeps> = {}) {
    const searches: Array<{ platform: SheetPlatform; keyword: string }> = [];
    const statsCalls: Array<{ platform: SheetPlatform; songId: string }> = [];
    const commentCalls: Array<{ platform: SheetPlatform; songId: string }> = [];

    const deps: ISongSocialDeps = {
        search: async (platform, keyword) => {
            searches.push({ platform, keyword });
            return [];
        },
        getSongStats: async (platform, songId) => {
            statsCalls.push({ platform, songId });
            return {};
        },
        getComments: async (platform, songId) => {
            commentCalls.push({ platform, songId });
            return makeCommentPage(undefined);
        },
        ...overrides,
    };

    return { deps, searches, statsCalls, commentCalls };
}

test("[M1] 歌名归一化：括号后缀 / 标点 / 大小写都不影响比较", () => {
    assert.equal(normalizeSongTitle("晴天 (Live)"), normalizeSongTitle("晴天"));
    assert.equal(normalizeSongTitle("Hello, World!"), "helloworld");
    assert.equal(normalizeSongTitle("晴天【伴奏】"), "晴天");
    assert.equal(normalizeSongTitle(""), "");
});

test("[M2] 匹配命中：同名 + 歌手相等 + 时长差在容差内", () => {
    const source = { title: "晴天", artist: "周杰伦", duration: 269 };
    const candidates = [
        makeSong("tx", "other", "晴天", "孙燕姿", 270),
        makeSong("tx", "hit", "晴天 (Live)", "周杰伦", 275),
    ];
    assert.equal(pickSongMatch(source, candidates)?.id, "hit");
});

test("[M3] 同名不同歌手不匹配", () => {
    const source = { title: "晴天", artist: "周杰伦", duration: 269 };
    const candidates = [makeSong("tx", "x", "晴天", "孙燕姿", 269)];
    assert.equal(pickSongMatch(source, candidates), undefined);
});

test("[M4] 时长差超过容差不匹配", () => {
    const source = { title: "晴天", artist: "周杰伦", duration: 269 };
    const candidates = [makeSong("tx", "x", "晴天", "周杰伦", 300)];
    assert.equal(pickSongMatch(source, candidates), undefined);
});

test("[M5] 歌手和时长都无法比较时拒绝匹配（只靠歌名太危险）", () => {
    const source = { title: "晴天", artist: "", duration: 0 };
    const candidates = [makeSong("tx", "x", "晴天", "", 0)];
    assert.equal(pickSongMatch(source, candidates), undefined);
});

test("[M6] 搜索关键词去括号、只取第一位歌手", () => {
    assert.equal(
        buildSearchKeyword({ title: "晴天 (Live)", artist: "周杰伦 / 方文山" }),
        "晴天 周杰伦",
    );
});

test("[M7] 源平台是 wy：评论直接查 wy，收藏去 tx 搜同曲", async () => {
    const wySong = { platform: "wy", id: "186016", title: "晴天", artist: "周杰伦", duration: 269 };
    const { deps, searches, statsCalls, commentCalls } = createDeps({
        search: async (platform, keyword) => {
            searches.push({ platform, keyword });
            return [makeSong("tx", "0039MnYb0qxYhV", "晴天", "周杰伦", 269)];
        },
        getComments: async (platform, songId) => {
            commentCalls.push({ platform, songId });
            return makeCommentPage(1969907);
        },
        getSongStats: async (platform, songId) => {
            statsCalls.push({ platform, songId });
            return { favoriteText: "5700w+" };
        },
    });

    const result = await resolveSongSocial(wySong, deps);

    assert.equal(result.commentCount, 1969907);
    assert.equal(result.favoriteText, "5700w+");
    // 评论没有跨平台搜索，收藏只搜了 tx
    assert.deepEqual(searches.map((item) => item.platform), ["tx"]);
    assert.deepEqual(commentCalls, [{ platform: "wy", songId: "186016" }]);
    assert.deepEqual(statsCalls, [{ platform: "tx", songId: "0039MnYb0qxYhV" }]);
});

test("[M8] 源平台是 tx：两边都直接查，不发搜索请求", async () => {
    const txSong = { platform: "tx", id: "0039MnYb0qxYhV", title: "晴天", artist: "周杰伦", duration: 269 };
    const { deps, searches, statsCalls, commentCalls } = createDeps({
        getComments: async (platform, songId) => {
            commentCalls.push({ platform, songId });
            return makeCommentPage(230665);
        },
        getSongStats: async (platform, songId) => {
            statsCalls.push({ platform, songId });
            return { favoriteText: "5700w+" };
        },
    });

    const result = await resolveSongSocial(txSong, deps);

    assert.equal(result.commentCount, 230665);
    assert.equal(result.favoriteText, "5700w+");
    assert.equal(searches.length, 0);
    assert.deepEqual(commentCalls, [{ platform: "tx", songId: "0039MnYb0qxYhV" }]);
    assert.deepEqual(statsCalls, [{ platform: "tx", songId: "0039MnYb0qxYhV" }]);
});

test("[M9] 源平台是 kg：评论和收藏都要跨平台搜索", async () => {
    const kgSong = { platform: "kg", id: "hash123", title: "晴天", artist: "周杰伦", duration: 269 };
    const searchedPlatforms: SheetPlatform[] = [];
    const { deps } = createDeps({
        search: async (platform) => {
            searchedPlatforms.push(platform);
            if (platform === "wy") {
                return [makeSong("wy", "186016", "晴天", "周杰伦", 269)];
            }
            if (platform === "tx") {
                return [makeSong("tx", "0039MnYb0qxYhV", "晴天", "周杰伦", 269)];
            }
            return [];
        },
        getComments: async (platform) => {
            if (platform === "wy") {
                return makeCommentPage(1969907);
            }
            return makeCommentPage(undefined);
        },
        getSongStats: async () => ({ favoriteText: "5700w+" }),
    });

    const result = await resolveSongSocial(kgSong, deps);

    assert.equal(result.commentCount, 1969907);
    assert.equal(result.favoriteText, "5700w+");
    assert.deepEqual(searchedPlatforms, ["wy", "tx"]);
});

test("[M10] 源平台评论请求失败时回退到其他平台", async () => {
    const wySong = { platform: "wy", id: "186016", title: "晴天", artist: "周杰伦", duration: 269 };
    const { deps } = createDeps({
        getComments: async (platform) => {
            if (platform === "wy") {
                return { comments: [], hasMore: false, ok: false };
            }
            return makeCommentPage(230665);
        },
        search: async (platform) =>
            platform === "tx" ? [makeSong("tx", "mid", "晴天", "周杰伦", 269)] : [],
        getSongStats: async () => ({}),
    });

    const result = await resolveSongSocial(wySong, deps);
    assert.equal(result.commentCount, 230665);
});

test("[M11] 缓存：并发只解析一次，TTL 内命中缓存", async () => {
    const wySong: ISongSocialInput = {
        platform: "wy",
        id: "186016",
        title: "晴天",
        artist: "周杰伦",
        duration: 269,
    };
    let commentCalls = 0;
    let time = 0;
    const cache = createSongSocialCache({
        ttlMs: 1000,
        now: () => time,
        search: async () => [makeSong("tx", "mid", "晴天", "周杰伦", 269)],
        getSongStats: async () => ({ favoriteText: "5700w+" }),
        getComments: async () => {
            commentCalls += 1;
            return makeCommentPage(100);
        },
    });

    const [first, second] = await Promise.all([cache.load(wySong), cache.load(wySong)]);
    assert.equal(first.commentCount, 100);
    assert.equal(second.commentCount, 100);
    assert.equal(commentCalls, 1);

    time = 500;
    const third = await cache.load(wySong);
    assert.equal(third.commentCount, 100);
    assert.equal(commentCalls, 1);

    time = 2000;
    await cache.load(wySong);
    assert.equal(commentCalls, 2);
});

test("[M12] 缓存：失败不落盘，下次重试（已拿到的另一半仍返回）", async () => {
    const wySong: ISongSocialInput = {
        platform: "wy",
        id: "186016",
        title: "晴天",
        artist: "周杰伦",
        duration: 269,
    };
    let statsCalls = 0;
    const cache = createSongSocialCache({
        search: async () => [makeSong("tx", "mid", "晴天", "周杰伦", 269)],
        getComments: async () => makeCommentPage(100),
        getSongStats: async () => {
            statsCalls += 1;
            // 第一次失败，第二次成功
            return statsCalls === 1 ? { failed: true } : { favoriteText: "5700w+" };
        },
    });

    const first = await cache.load(wySong);
    // 评论数仍然给用户，收藏数这次缺失
    assert.equal(first.commentCount, 100);
    assert.equal(first.favoriteText, undefined);

    const second = await cache.load(wySong);
    assert.equal(statsCalls, 2);
    assert.equal(second.favoriteText, "5700w+");
});

test("[M13] key 只认 platform:id；信息不全时不请求", async () => {
    assert.equal(songSocialKey({ platform: "wy", id: "1", title: "x" }), "wy:1");
    assert.equal(songSocialKey({ platform: "kg", id: "h", title: "x" }), "kg:h");
    assert.equal(songSocialKey({ platform: "", id: "1" }), "");

    const { deps, searches, commentCalls, statsCalls } = createDeps();
    const result = await resolveSongSocial({ platform: "wy", id: "" }, deps);
    assert.deepEqual(result, {});
    assert.equal(searches.length + commentCalls.length + statsCalls.length, 0);
});

test("[M14] 评论来源：源平台自带评论能力时零搜索，否则跨平台找同曲", async () => {
    assert.equal(supportsComments("wy"), true);
    assert.equal(supportsComments("tx"), true);
    assert.equal(supportsComments("kw"), true);
    assert.equal(supportsComments("kg"), false);
    assert.equal(supportsComments("qishui"), false);
    assert.equal(supportsComments(""), false);

    // 源平台是 wy：直接返回原 id，一次搜索都不发
    const direct = createDeps();
    const wyTarget = await resolveCommentSource(
        { platform: "wy", id: "186016", title: "晴天", artist: "周杰伦", duration: 269 },
        direct.deps,
    );
    assert.deepEqual(wyTarget, { platform: "wy", id: "186016" });
    assert.equal(direct.searches.length, 0);

    // 源平台是 kg：跨平台命中 wy
    const cross = createDeps({
        search: async (platform) =>
            platform === "wy" ? [makeSong("wy", "186016", "晴天", "周杰伦", 269)] : [],
    });
    const kgTarget = await resolveCommentSource(
        { platform: "kg", id: "hash", title: "晴天", artist: "周杰伦", duration: 269 },
        cross.deps,
    );
    assert.deepEqual(kgTarget, { platform: "wy", id: "186016" });
});

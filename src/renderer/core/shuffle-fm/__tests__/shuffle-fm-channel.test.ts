/**
 * @file renderer/core/shuffle-fm/__tests__/shuffle-fm-channel.test.ts
 * @description 「电台」无限播放卡的取歌通道单测：QQ 猜你喜欢 / QQ 私人 FM 续页 / 酷狗私人 FM / 波点 personal_fm。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-fm/__tests__/shuffle-fm-channel.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { fetchPlatformFmSongs, type IShuffleFmFetchDeps } from "../fetch";
import { getShuffleFmSource, setShuffleFmSource } from "../source";
import type { IRemoteSong } from "@shared/platform-adapter/main/types";

/** 造一首 QQ 数据面的歌 */
function qqSong(id: string): QqApi.IMeloSong {
    return { id, name: `歌${id}`, singer: "歌手", album: "专辑", cover: "https://x/y.jpg", duration: 200 } as QqApi.IMeloSong;
}

/** 造一首统一歌曲 */
function remoteSong(platform: "kg" | "qishui" | "bodian", id: string): IRemoteSong {
    return { platform, id, title: `歌${id}`, artist: "歌手" } as IRemoteSong;
}

test("setShuffleFmSource：保留 channel，非法 channel 忽略", () => {
    const source = setShuffleFmSource({ platform: "tx", channel: "guessYouLike" });
    assert.equal(source?.channel, "guessYouLike");
    assert.equal(getShuffleFmSource()?.channel, "guessYouLike");

    const fallback = setShuffleFmSource({ platform: "tx", channel: "nope" });
    assert.equal(fallback?.channel, undefined);
    setShuffleFmSource(null);
});

test("QQ 猜你喜欢通道：走 getGuessYouLike，不碰私人 FM", async () => {
    let guessCalls = 0;
    let fmCalls = 0;
    const deps: IShuffleFmFetchDeps = {
        getGuessYouLike: async () => {
            guessCalls += 1;
            return { items: [qqSong("1"), qqSong("2")], hasMore: false, nextOffset: 2 };
        },
        getQqPersonalFm: async () => {
            fmCalls += 1;
            return { items: [], hasMore: false, nextOffset: 0 };
        },
    };
    setShuffleFmSource({ platform: "tx", channel: "guessYouLike" });
    const out = await fetchPlatformFmSongs({ platform: "tx", channel: "guessYouLike" }, { limit: 10, deps });
    assert.equal(guessCalls, 1);
    assert.equal(fmCalls, 0);
    assert.deepEqual(
        out.map((song) => `${song.platform}:${song.id}`),
        ["tx:1", "tx:2"],
    );
    setShuffleFmSource(null);
});

test("QQ 私人 FM：每次续批页码自增（可续）", async () => {
    const pages: number[] = [];
    const deps: IShuffleFmFetchDeps = {
        getQqPersonalFm: async (page) => {
            pages.push(page);
            return { items: [qqSong(String(page))], hasMore: true, nextOffset: page * 10 };
        },
    };
    const source = setShuffleFmSource({ platform: "tx" })!;
    await fetchPlatformFmSongs(source, { limit: 10, deps });
    await fetchPlatformFmSongs(source, { limit: 10, deps });
    assert.deepEqual(pages, [1, 2], "第二次续批必须取第 2 页，不能永远第 1 页");
    setShuffleFmSource(null);
});

test("酷狗私人 FM：走平台 getPersonalFm（不再复用热歌榜）", async () => {
    let fmPlatform = "";
    const deps: IShuffleFmFetchDeps = {
        getPersonalFm: async (platform) => {
            fmPlatform = platform;
            return [remoteSong("kg", "k1")];
        },
    };
    const out = await fetchPlatformFmSongs({ platform: "kg" }, { limit: 10, deps });
    assert.equal(fmPlatform, "kg");
    assert.deepEqual(out.map((song) => song.id), ["k1"]);
});

test("波点「为你推荐」：走平台 getPersonalFm('bodian')（personal_fm 通道）", async () => {
    /**
     * 首页「为你推荐」卡（`core/home-feed/radio-cards.ts`）现在是 `shuffle` + `fm`，
     * 点下去必须落到波点自己的无限播放通道（`personal_fm`），而不是二级页。
     * 这条锁住「卡片 channel → 刷歌取歌通道」这条链，防止有人把 channel 写错。
     */
    let fmPlatform = "";
    const deps: IShuffleFmFetchDeps = {
        getPersonalFm: async (platform) => {
            fmPlatform = platform;
            return [remoteSong("bodian", "b1")];
        },
    };
    const out = await fetchPlatformFmSongs({ platform: "bodian", channel: "fm" }, { limit: 10, deps });
    assert.equal(fmPlatform, "bodian");
    assert.deepEqual(out.map((song) => song.id), ["b1"]);
});

test("猜你喜欢通道只对 tx 生效，其它平台回落 fm（不造假）", async () => {
    const deps: IShuffleFmFetchDeps = {
        getPersonalFm: async () => [remoteSong("qishui", "q1")],
        getGuessYouLike: async () => ({ items: [qqSong("x")], hasMore: false, nextOffset: 1 }),
    };
    const out = await fetchPlatformFmSongs(
        { platform: "qishui", channel: "guessYouLike" },
        { limit: 10, deps },
    );
    assert.deepEqual(out.map((song) => song.id), ["q1"]);
});
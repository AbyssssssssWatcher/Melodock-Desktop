/**
 * @file renderer/core/home-feed/__tests__/radio-covers.test.ts
 * @description 首页「无限播放卡」封面取数 + 缓存 / 平台隔离的单测（纯逻辑，无 Electron）。
 *
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/radio-covers.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    RADIO_COVER_FETCH_LIMIT,
    RADIO_COVER_FAILURE_TTL_MS,
    RADIO_COVER_SUCCESS_TTL_MS,
    clearRadioCoverCache,
    loadRadioCover,
    radioCoverKeyOf,
    readRadioCover,
    type IRadioCoverOptions,
} from "../radio-covers";
import type { IShuffleFmFetchOptions } from "@renderer/core/shuffle-fm/fetch";
import type { IShuffleFmSource } from "@renderer/core/shuffle-fm/source";

/** 造一首带封面的统一歌曲 */
function songWithCover(platform: string, id: string, artwork?: string): IMusic.IMusicItem {
    return { platform, id, title: `歌-${id}`, artwork } as unknown as IMusic.IMusicItem;
}

/** 记录调用参数并回固定结果的假取数器 */
function createFetcher(
    result: (source: IShuffleFmSource, options: IShuffleFmFetchOptions) => IMusic.IMusicItem[],
): {
    calls: Array<{ source: IShuffleFmSource; options: IShuffleFmFetchOptions }>;
    fetchFm: IRadioCoverOptions["fetchFm"];
} {
    const calls: Array<{ source: IShuffleFmSource; options: IShuffleFmFetchOptions }> = [];
    return {
        calls,
        fetchFm: async (source, options) => {
            calls.push({ source, options });
            return result(source, options);
        },
    };
}

test("radioCoverKeyOf：平台 + 通道才有效 key，非法值返回 null", () => {
    assert.equal(radioCoverKeyOf("wy", "fm"), "wy:fm");
    assert.equal(radioCoverKeyOf("tx", "guessYouLike"), "tx:guessYouLike");
    assert.equal(radioCoverKeyOf("", "fm"), null);
    assert.equal(radioCoverKeyOf("wy", "nope"), null);
    assert.equal(radioCoverKeyOf(undefined, "fm"), null);
});

test("平台隔离：wy 与 tx 各自取自己通道的封面，互不串图", async () => {
    clearRadioCoverCache();
    const wy = createFetcher(() => [songWithCover("wy", "w1", "https://cdn/wy.jpg")]);
    const tx = createFetcher(() => [songWithCover("tx", "t1", "https://cdn/tx.jpg")]);

    const wyCover = await loadRadioCover("wy", "fm", { fetchFm: wy.fetchFm });
    const txCover = await loadRadioCover("tx", "guessYouLike", { fetchFm: tx.fetchFm });

    assert.equal(wyCover, "https://cdn/wy.jpg");
    assert.equal(txCover, "https://cdn/tx.jpg");
    // 每个平台都用**自己的**平台/通道请求了一次
    assert.deepEqual(
        wy.calls.map((call) => [call.source.platform, call.source.channel]),
        [["wy", "fm"]],
    );
    assert.deepEqual(
        tx.calls.map((call) => [call.source.platform, call.source.channel]),
        [["tx", "guessYouLike"]],
    );
});

test("命中缓存：同一平台再次取不发请求；wy 缓存不会被 tx 覆盖", async () => {
    clearRadioCoverCache();
    const wy = createFetcher(() => [songWithCover("wy", "w1", "https://cdn/wy.jpg")]);
    const first = await loadRadioCover("wy", "fm", { fetchFm: wy.fetchFm });
    const second = await loadRadioCover("wy", "fm", { fetchFm: wy.fetchFm });

    assert.equal(first, "https://cdn/wy.jpg");
    assert.equal(second, "https://cdn/wy.jpg");
    assert.equal(wy.calls.length, 1, "第二次应命中缓存，不再取数");
});

test("成功缓存按 TTL 过期后会重新取数", async () => {
    clearRadioCoverCache();
    let clock = 1_000;
    let index = 0;
    const fetcher = createFetcher(() => {
        index += 1;
        return [songWithCover("wy", "w1", `https://cdn/wy-${index}.jpg`)];
    });
    const options: IRadioCoverOptions = { fetchFm: fetcher.fetchFm, now: () => clock };

    const first = await loadRadioCover("wy", "fm", options);
    assert.equal(first, "https://cdn/wy-1.jpg");

    // TTL 边界内：命中缓存
    clock = 1_000 + RADIO_COVER_SUCCESS_TTL_MS - 1;
    const cached = await loadRadioCover("wy", "fm", options);
    assert.equal(cached, "https://cdn/wy-1.jpg");
    assert.equal(fetcher.calls.length, 1);

    // 超过 TTL：重新取数
    clock = 1_000 + RADIO_COVER_SUCCESS_TTL_MS + 1;
    const refreshed = await loadRadioCover("wy", "fm", options);
    assert.equal(refreshed, "https://cdn/wy-2.jpg");
    assert.equal(fetcher.calls.length, 2);
});

test("取数失败 / 抛异常：返回 undefined 走渐变兜底，并在失败 TTL 内不重打", async () => {
    clearRadioCoverCache();
    let clock = 5_000;
    let calls = 0;
    const options: IRadioCoverOptions = {
        now: () => clock,
        fetchFm: async () => {
            calls += 1;
            throw new Error("network down");
        },
    };

    const first = await loadRadioCover("wy", "fm", options);
    assert.equal(first, undefined);

    clock = 5_000 + RADIO_COVER_FAILURE_TTL_MS - 1;
    const cachedFailure = await loadRadioCover("wy", "fm", options);
    assert.equal(cachedFailure, undefined);
    assert.equal(calls, 1, "失败结果在短 TTL 内应命中缓存，不重复请求");

    clock = 5_000 + RADIO_COVER_FAILURE_TTL_MS + 1;
    await loadRadioCover("wy", "fm", options);
    assert.equal(calls, 2, "失败缓存过期后应允许重试");
});

test("平台返回的歌曲都没有封面：返回 undefined（不拿别的平台/占位顶替）", async () => {
    clearRadioCoverCache();
    const fetcher = createFetcher(() => [
        songWithCover("wy", "a"),
        songWithCover("wy", "b"),
    ]);
    const cover = await loadRadioCover("wy", "fm", { fetchFm: fetcher.fetchFm });
    assert.equal(cover, undefined);
    assert.equal(fetcher.calls[0]?.options.limit, RADIO_COVER_FETCH_LIMIT);
});

test("多首里挑「第一首有封面的」：跳过无图条目", async () => {
    clearRadioCoverCache();
    const fetcher = createFetcher(() => [
        songWithCover("wy", "a"),
        songWithCover("wy", "b", "https://cdn/wy-b.jpg"),
        songWithCover("wy", "c", "https://cdn/wy-c.jpg"),
    ]);
    const cover = await loadRadioCover("wy", "fm", { fetchFm: fetcher.fetchFm });
    assert.equal(cover, "https://cdn/wy-b.jpg");
});

test("本地 file:// 封面走 melodock-file 归一，不把 file:// 直接塞给页面", async () => {
    clearRadioCoverCache();
    const fetcher = createFetcher(() => [
        songWithCover("wy", "w1", "file:///D:/covers/a.png"),
    ]);
    const cover = await loadRadioCover("wy", "fm", { fetchFm: fetcher.fetchFm });
    assert.equal(cover, `melodock-file://local/?p=${encodeURIComponent("D:/covers/a.png")}`);
});

test("并发合并：同 key 同时取只发一次请求", async () => {
    clearRadioCoverCache();
    let calls = 0;
    const options: IRadioCoverOptions = {
        fetchFm: async () => {
            calls += 1;
            return [songWithCover("tx", "t1", "https://cdn/tx.jpg")];
        },
    };
    const [a, b] = await Promise.all([
        loadRadioCover("tx", "guessYouLike", options),
        loadRadioCover("tx", "guessYouLike", options),
    ]);
    assert.equal(a, "https://cdn/tx.jpg");
    assert.equal(b, "https://cdn/tx.jpg");
    assert.equal(calls, 1, "并发请求应合并成一条");
});

test("clearRadioCoverCache：清空后重新取数，且 readRadioCover 从命中变未命中", async () => {
    clearRadioCoverCache();
    const fetcher = createFetcher(() => [songWithCover("wy", "w1", "https://cdn/wy.jpg")]);
    await loadRadioCover("wy", "fm", { fetchFm: fetcher.fetchFm });
    assert.deepEqual(readRadioCover("wy", "fm"), { hit: true, cover: "https://cdn/wy.jpg" });

    clearRadioCoverCache();
    assert.deepEqual(readRadioCover("wy", "fm"), { hit: false });
    await loadRadioCover("wy", "fm", { fetchFm: fetcher.fetchFm });
    assert.equal(fetcher.calls.length, 2);
});

test("force=true：忽略缓存强制重取（刷新场景）", async () => {
    clearRadioCoverCache();
    let index = 0;
    const options: IRadioCoverOptions = {
        fetchFm: async () => {
            index += 1;
            return [songWithCover("wy", "w", `https://cdn/wy-${index}.jpg`)];
        },
    };
    const first = await loadRadioCover("wy", "fm", options);
    const forced = await loadRadioCover("wy", "fm", { ...options, force: true });
    assert.equal(first, "https://cdn/wy-1.jpg");
    assert.equal(forced, "https://cdn/wy-2.jpg");
    assert.equal(index, 2);
});
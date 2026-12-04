/**
 * @file renderer/core/account-feed/__tests__/albums.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/account-feed/__tests__/albums.test.ts`
 *
 * 账号「收藏的专辑」聚合器的离线单测：轮转合并、单平台筛选、未登录、单家失败隔离、
 * tx 的 qq-api 映射。全部注入假依赖，不碰 Electron / 真网络。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    loadAccountAlbums,
    mergeAccountAlbumPages,
    type IAccountAlbumContribution,
    type IAccountAlbumsDeps,
} from "../index";
import type { IAccountAlbumPage } from "@shared/platform-adapter/main/types";

/** 造一页专辑数据 */
function albumPage(over: Partial<IAccountAlbumPage> = {}): IAccountAlbumPage {
    return {
        available: true,
        needLogin: false,
        items: [],
        ...over,
    };
}

/** 造一张专辑 */
function album(platform: string, id: string, title = `专辑 ${id}`) {
    return { platform: platform as never, id, title, artwork: `https://cdn/${platform}/${id}.jpg` };
}

/** 造依赖（默认三家都未登录） */
function deps(over: Partial<IAccountAlbumsDeps> = {}): IAccountAlbumsDeps {
    return {
        getAccounts: async () => [],
        getAdapterAlbums: async () => albumPage(),
        getQqAlbums: async () => null,
        ...over,
    };
}

/** 三家都登录的账号表 */
const allLoggedIn = async () => [
    { platform: "kg", status: "loggedIn" },
    { platform: "tx", status: "loggedIn" },
    { platform: "wy", status: "loggedIn" },
];

test("1. merge：多平台轮转（wy → tx → kg 循环），每项带 feedPlatform 角标", () => {
    const many = (platform: string) =>
        albumPage({ items: [album(platform, `${platform}-1`), album(platform, `${platform}-2`)] });
    const contributions: IAccountAlbumContribution[] = [
        { platform: "wy", page: many("wy") },
        { platform: "tx", page: many("tx") },
        { platform: "kg", page: many("kg") },
    ];
    const merged = mergeAccountAlbumPages(contributions, 6);
    assert.equal(merged.available, true);
    assert.equal(merged.needLogin, false);
    assert.deepEqual(
        merged.items.map((item) => item.feedPlatform),
        ["wy", "tx", "kg", "wy", "tx", "kg"],
    );
    assert.deepEqual(
        merged.items.map((item) => item.id),
        ["wy-1", "tx-1", "kg-1", "wy-2", "tx-2", "kg-2"],
    );
});

test("2. merge：limit 截断仍保持轮转（三家各 3 张、limit=4 → wy,tx,kg,wy）", () => {
    const many = (platform: string) =>
        albumPage({ items: [album(platform, "1"), album(platform, "2"), album(platform, "3")] });
    const merged = mergeAccountAlbumPages(
        [
            { platform: "wy", page: many("wy") },
            { platform: "tx", page: many("tx") },
            { platform: "kg", page: many("kg") },
        ],
        4,
    );
    assert.deepEqual(
        merged.items.map((item) => item.feedPlatform),
        ["wy", "tx", "kg", "wy"],
    );
});

test("3. merge：跳过 needLogin / available:false / 空页；同平台重复只留一条", () => {
    const merged = mergeAccountAlbumPages([
        { platform: "wy", page: albumPage({ available: false }) },
        { platform: "tx", page: albumPage({ needLogin: true }) },
        { platform: "kg", page: albumPage({ items: [album("kg", "k1"), album("kg", "k1")] }) },
    ]);
    assert.deepEqual(merged.items.map((item) => item.id), ["k1"]);

    // 全都没有数据时 needLogin 优先
    assert.equal(
        mergeAccountAlbumPages([{ platform: "wy", page: albumPage({ needLogin: true }) }]).needLogin,
        true,
    );
    assert.equal(
        mergeAccountAlbumPages([{ platform: "wy", page: albumPage({ available: false }) }]).available,
        false,
    );
});

test("4. loadAccountAlbums：无已登录账号 → needLogin:true，且一个源都不打", async () => {
    let calls = 0;
    const result = await loadAccountAlbums(
        { limit: 10 },
        deps({
            getAdapterAlbums: async () => {
                calls += 1;
                return albumPage();
            },
            getQqAlbums: async () => {
                calls += 1;
                return null;
            },
        }),
    );
    assert.equal(result.needLogin, true);
    assert.deepEqual(result.items, []);
    assert.equal(calls, 0);
});

test("5. loadAccountAlbums：三家登录 → 轮转合并，tx 走 qq-api 并映射成 IRemoteAlbumBrief", async () => {
    const asked: string[] = [];
    const result = await loadAccountAlbums(
        { limit: 10 },
        deps({
            getAccounts: allLoggedIn,
            getAdapterAlbums: async (platform) => {
                asked.push(`adapter:${platform}`);
                return albumPage({ items: [album(platform, `${platform}-a`), album(platform, `${platform}-b`)] });
            },
            getQqAlbums: async (limit) => {
                asked.push(`qq:${limit}`);
                return {
                    items: [
                        {
                            albumMid: "002KXgNZ3GkJHZ",
                            name: "我想回到",
                            cover: "https://y.qq.com/cover.jpg",
                            singer: "周杰伦",
                            publishTime: "2003-07-31",
                            trackCount: 10,
                        },
                    ],
                    hasMore: false,
                    nextOffset: 1,
                };
            },
        }),
    );
    // 平台顺序固定 wy → tx → kg，与账号数组顺序无关
    assert.deepEqual(asked, ["adapter:wy", "qq:10", "adapter:kg"]);
    assert.equal(result.available, true);
    assert.deepEqual(
        result.items.map((item) => item.feedPlatform),
        ["wy", "tx", "kg", "wy", "kg"],
    );
    const tx = result.items.find((item) => item.feedPlatform === "tx");
    assert.deepEqual(
        { id: tx?.id, title: tx?.title, artist: tx?.artist, artwork: tx?.artwork, songCount: tx?.songCount },
        {
            id: "002KXgNZ3GkJHZ",
            title: "我想回到",
            artist: "周杰伦",
            artwork: "https://y.qq.com/cover.jpg",
            songCount: 10,
        },
    );
});

test("6. loadAccountAlbums：传 platform 时只取那一家（其余平台一个请求都不发）", async () => {
    const asked: string[] = [];
    const result = await loadAccountAlbums(
        { platform: "kg", limit: 5 },
        deps({
            getAccounts: allLoggedIn,
            getAdapterAlbums: async (platform, limit) => {
                asked.push(`adapter:${platform}:${limit}`);
                return albumPage({ items: [album(platform, "only")] });
            },
            getQqAlbums: async () => {
                asked.push("qq");
                return null;
            },
        }),
    );
    assert.deepEqual(asked, ["adapter:kg:5"]);
    assert.deepEqual(result.items.map((item) => item.feedPlatform), ["kg"]);
    assert.equal(result.available, true);
});

test("7. loadAccountAlbums：某平台抛错 / 未登录不影响其它平台", async () => {
    const result = await loadAccountAlbums(
        { limit: 10 },
        deps({
            getAccounts: async () => [
                { platform: "wy", status: "loggedIn" },
                { platform: "kg", status: "loggedIn" },
            ],
            getAdapterAlbums: async (platform) => {
                if (platform === "wy") {
                    throw new Error("boom");
                }
                return albumPage({ items: [album("kg", "k1")] });
            },
        }),
    );
    assert.equal(result.available, true);
    assert.deepEqual(result.items.map((item) => item.id), ["k1"]);

    // tx 未登录（getQqAlbums 未调用）时不该出现在结果里
    const onlyWy = await loadAccountAlbums(
        {},
        deps({
            getAccounts: async () => [{ platform: "wy", status: "loggedIn" }],
            getAdapterAlbums: async (platform) => albumPage({ items: [album(platform, "w1")] }),
            getQqAlbums: async () => {
                throw new Error("不该被调用");
            },
        }),
    );
    assert.deepEqual(onlyWy.items.map((item) => item.feedPlatform), ["wy"]);
});

test("8. loadAccountAlbums：账号读取失败 → needLogin:true（不抛异常）", async () => {
    const result = await loadAccountAlbums(
        {},
        deps({
            getAccounts: async () => {
                throw new Error("bridge down");
            },
        }),
    );
    assert.deepEqual(result, { available: false, needLogin: true, items: [] });
});

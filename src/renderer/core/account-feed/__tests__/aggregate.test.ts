/**
 * @file renderer/core/account-feed/__tests__/aggregate.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/account-feed/__tests__/aggregate.test.ts`
 *
 * 聚合器的离线单测：跨平台合并、跳过 `available:false` / `needLogin`、`itemType`
 * 一致性、平台角标、未登录返回。全部注入假的依赖，不碰 Electron / 真网络。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    mergeAccountFeedPages,
    normalizeAccountFeedKind,
    normalizeAccountFeedLimit,
    qqPageToAccountFeed,
    loadAccountFeed,
    type IAccountFeedContribution,
    type IAccountFeedDeps,
} from "../index";
import type { IAccountFeedPage } from "@shared/platform-adapter/main/types";

/** 造一页账号数据 */
function page(
    over: Partial<IAccountFeedPage> = {},
): IAccountFeedPage {
    return {
        available: true,
        needLogin: false,
        itemType: "song",
        items: [],
        hasMore: false,
        ...over,
    };
}

/** 造一首歌 */
function song(platform: string, id: string) {
    return { platform: platform as never, id, title: `歌 ${id}`, artist: "歌手", duration: 100 };
}

/** 造一张歌单摘要 */
function sheet(platform: string, id: string) {
    return { platform: platform as never, id, title: `单 ${id}` };
}

/** 造一份依赖（默认三家都未登录） */
function deps(over: Partial<IAccountFeedDeps> = {}): IAccountFeedDeps {
    return {
        getAccounts: async () => [],
        getAdapterFeed: async () => page(),
        getQqPage: async () => null,
        ...over,
    };
}

test("1. normalize：kind 只认 5 个合法值，limit 钳到 1..100", () => {
    assert.equal(normalizeAccountFeedKind(" daily "), "daily");
    assert.equal(normalizeAccountFeedKind("featured"), "featured");
    assert.equal(normalizeAccountFeedKind("liked"), "liked");
    assert.equal(normalizeAccountFeedKind("playlists"), "playlists");
    assert.equal(normalizeAccountFeedKind("radio"), "radio");
    assert.equal(normalizeAccountFeedKind("unknown"), null);
    assert.equal(normalizeAccountFeedKind(null), null);
    assert.equal(normalizeAccountFeedLimit(-1), 30);
    assert.equal(normalizeAccountFeedLimit("12.9"), 12);
    assert.equal(normalizeAccountFeedLimit(1000), 100);
});

test("2. merge：跳过 unsupported / needLogin / 空页，只合有数据的平台", () => {
    const contributions: IAccountFeedContribution[] = [
        { platform: "wy", page: page({ available: false }) },
        { platform: "tx", page: page({ needLogin: true }) },
        { platform: "kg", page: page({ items: [song("kg", "k1")] }) },
    ];
    const merged = mergeAccountFeedPages(contributions);
    assert.equal(merged.available, true);
    assert.equal(merged.needLogin, false);
    assert.equal(merged.itemType, "song");
    assert.deepEqual(
        merged.items.map((item) => [item.feedPlatform, item.id]),
        [["kg", "k1"]],
    );
});

test("3. merge：跨平台按序轮转合并 + 平台角标 + 去重", () => {
    const merged = mergeAccountFeedPages([
        { platform: "wy", page: page({ items: [song("wy", "w1"), song("wy", "w2")] }) },
        { platform: "kg", page: page({ items: [song("kg", "k1"), song("kg", "k1")] }) },
    ]);
    /**
     * 顺序从 `wy, wy, kg` 改成 `wy, kg, wy`：聚合器现在是**轮转**合并（每轮每平台各 1 条）。
     * 拼接式合并会让排在前面的平台独占配额 —— 首页卡片传 `limit=10` 时 wy 一家就把
     * 10 条占满，tx / kg 完全看不见（用户反馈「首页全是网易云的」就是这条）。
     * 轮转后第一个平台仍然排第一，但第二家不会再被挤到队尾。
     * 去重断言保持不变：同平台的重复 `k1` 只留一条。
     */
    assert.deepEqual(
        merged.items.map((item) => item.feedPlatform),
        ["wy", "kg", "wy"],
    );
    assert.deepEqual(merged.items.map((item) => item.id), ["w1", "k1", "w2"]);
    assert.equal(merged.items[1]?.platform, "kg", "缺 platform 时按来源补齐");
    assert.equal(merged.items[1]?.id, "k1", "同平台的重复条目只保留第一条");
});

test("4. merge：itemType 以首个有数据的平台为准，混类型页整份跳过", () => {
    const merged = mergeAccountFeedPages([
        { platform: "wy", page: page({ itemType: "sheet", items: [sheet("wy", "s1")] }) },
        { platform: "kg", page: page({ itemType: "song", items: [song("kg", "k1")] }) },
    ]);
    assert.equal(merged.itemType, "sheet");
    assert.deepEqual(merged.items.map((item) => item.id), ["s1"]);
});

test("4b. merge 轮转：三家各 10 条 + limit=10 → 每家 3~4 条，顺序 wy,tx,kg 循环", () => {
    const many = (platform: string) =>
        page({ items: Array.from({ length: 10 }, (_, index) => song(platform, `${platform}-${index}`)) });
    const merged = mergeAccountFeedPages(
        [
            { platform: "wy", page: many("wy") },
            { platform: "tx", page: many("tx") },
            { platform: "kg", page: many("kg") },
        ],
        10,
        "daily",
    );
    assert.equal(merged.items.length, 10);
    assert.deepEqual(
        merged.items.map((item) => item.feedPlatform),
        ["wy", "tx", "kg", "wy", "tx", "kg", "wy", "tx", "kg", "wy"],
    );
    const counts = merged.items.reduce<Record<string, number>>((acc, item) => {
        acc[item.feedPlatform] = (acc[item.feedPlatform] ?? 0) + 1;
        return acc;
    }, {});
    // 每家都要有 ≥3 条：这正是「不再被第一家独占」的判据
    assert.deepEqual(counts, { wy: 4, tx: 3, kg: 3 });
    assert.ok(
        Object.values(counts).every((count) => count >= 3),
        "三家都必须出现在前 10 条里",
    );
});

test("5. merge：hasMore 只在真被截断时为 true", () => {
    const contributions: IAccountFeedContribution[] = [
        { platform: "wy", page: page({ items: [song("wy", "1"), song("wy", "2")], hasMore: true }) },
    ];
    assert.equal(mergeAccountFeedPages(contributions, 10).hasMore, false);
    assert.equal(mergeAccountFeedPages(contributions, 1).hasMore, true);
});

test("6. merge：全部跳过时 needLogin 优先，否则 available:false", () => {
    assert.equal(
        mergeAccountFeedPages([{ platform: "wy", page: page({ needLogin: true }) }]).needLogin,
        true,
    );
    assert.equal(
        mergeAccountFeedPages([{ platform: "wy", page: page({ available: false }) }]).available,
        false,
    );
});

test("7. loadAccountFeed：无已登录账号 → needLogin:true，且一个源都不打", async () => {
    let calls = 0;
    const result = await loadAccountFeed(
        { kind: "daily" },
        deps({
            getAdapterFeed: async () => {
                calls += 1;
                return page();
            },
        }),
    );
    assert.equal(result.needLogin, true);
    assert.deepEqual(result.items, []);
    assert.equal(calls, 0);
});

test("8. loadAccountFeed：已登录 wy/tx/kg 三家，按序调用并合并", async () => {
    const asked: string[] = [];
    const result = await loadAccountFeed(
        { kind: "featured", limit: 5 },
        deps({
            getAccounts: async () => [
                { platform: "kg", status: "loggedIn" },
                { platform: "tx", status: "loggedIn" },
                { platform: "wy", status: "loggedIn" },
            ],
            getAdapterFeed: async (platform, kind, limit) => {
                asked.push(`${platform}:${kind}:${limit}`);
                return page({ itemType: "sheet", items: [sheet(platform, `${platform}-1`)] });
            },
            getQqPage: async (kind, limit) => {
                asked.push(`tx:${kind}:${limit}`);
                return {
                    items: [{ id: "tx-1", name: "推荐歌单", songCount: 3 }],
                    hasMore: false,
                    nextOffset: 1,
                };
            },
        }),
    );
    // 固定顺序 wy → tx → kg，与账号数组的顺序无关。
    // tx 的 featured 拿的是**池子**条数（要满上游上限 60），不是展示条数：QQ 上游
    // `/recommend/playlists` 只有 limit、没有 offset（`page > 1` 回空页），「换一批」只能靠
    // 「满额取一批 + 本地轮转」，窗口由聚合器按调用方的 limit 切。
    // 详见 `featured-page.test.ts` 与 `renderer/utils/rotate-window.ts`。
    assert.deepEqual(asked, ["wy:featured:5", "tx:featured:60", "kg:featured:5"]);
    assert.equal(result.itemType, "sheet");
    assert.deepEqual(result.items.map((item) => item.feedPlatform), ["wy", "tx", "kg"]);
    assert.equal(result.items[1]?.id, "tx-1", "tx 的 qq-api 歌单被正确映射");

    // 只有 featured 放大 tx 的取数条数：其它分类仍是展示条数（不给不支持分页的接口乱传）
    const dailyAsked: string[] = [];
    await loadAccountFeed(
        { kind: "daily", limit: 5 },
        deps({
            getAccounts: async () => [{ platform: "tx", status: "loggedIn" }],
            getQqPage: async (kind, limit) => {
                dailyAsked.push(`tx:${kind}:${limit}`);
                return {
                    items: [{ id: "tx-s1", name: "歌", singer: "周杰伦" }],
                    hasMore: false,
                    nextOffset: 1,
                };
            },
        }),
    );
    assert.deepEqual(dailyAsked, ["tx:daily:5"], "非 featured 分类不放大 tx 的取数条数");
});

test("9. loadAccountFeed：单个平台抛异常不影响其它平台", async () => {
    const result = await loadAccountFeed(
        { kind: "daily" },
        deps({
            getAccounts: async () => [
                { platform: "wy", status: "loggedIn" },
                { platform: "kg", status: "loggedIn" },
            ],
            getAdapterFeed: async (platform) => {
                if (platform === "wy") {
                    throw new Error("boom");
                }
                return page({ items: [song("kg", "ok")] });
            },
        }),
    );
    assert.equal(result.available, true);
    assert.deepEqual(result.items.map((item) => item.id), ["ok"]);
});

test("10. qqPageToAccountFeed：needLogin > error > 空列表，歌曲/歌单按 kind 映射", () => {
    assert.equal(qqPageToAccountFeed("daily", { items: [], hasMore: false, nextOffset: 0, needLogin: true }).needLogin, true);
    assert.equal(qqPageToAccountFeed("daily", { items: [], hasMore: false, nextOffset: 0, error: "boom" }).available, false);

    const songs = qqPageToAccountFeed("daily", {
        items: [{ id: "mid-1", name: "歌", singer: "周杰伦", duration: 200, cover: "https://x", platform: "tx" }],
        hasMore: false,
        nextOffset: 1,
    });
    assert.equal(songs.itemType, "song");
    assert.equal((songs.items[0] as { title?: string }).title, "歌");

    const sheets = qqPageToAccountFeed("playlists", {
        items: [{ id: "pl-1", name: "单", songCount: 5 }],
        hasMore: true,
        nextOffset: 1,
    });
    assert.equal(sheets.itemType, "sheet");
    assert.equal((sheets.items[0] as { id?: string }).id, "pl-1");
    assert.equal(sheets.hasMore, true);
});

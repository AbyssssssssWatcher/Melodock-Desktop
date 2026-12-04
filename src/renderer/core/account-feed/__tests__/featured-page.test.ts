/**
 * @file renderer/core/account-feed/__tests__/featured-page.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/account-feed/__tests__/featured-page.test.ts`
 *
 * `featured`（推荐歌单）的**换一批**口径单测 —— 钉住 qa 复验时发现的那个阻断：
 * QQ 的上游 `/recommend/playlists` **只有 limit、没有 offset**，`page > 1` 直接回空页
 * （`main/qq-api/data.ts` 的 `getRecommendPlaylists`）。如果聚合器把页码原样透传给 tx，
 * 按下「换一批」会让 QQ 的推荐歌单**整栏消失**（`available:false`），比「没变化」更糟。
 *
 * 所以这里的约定是：
 * - tx：**永远只问第 1 页**（`page` 恒 1，不管 request.page 多大），`limit` 要满上游上限
 *   （60），再按 `rotateRound` 在本地切窗口（窗口 = 调用方的 `limit`）；
 * - wy / kg：页码透传（它们上游认 `offset` / 页码）；
 * - 其它分类（daily / liked / playlists / radio）：一律钉在第 1 页、limit 不放大。
 *
 * 注入依赖，不碰 Electron / 真网络。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    loadAccountFeed,
    normalizeAccountFeedRotateRound,
    type IAccountFeedDeps,
} from "../index";
import type { AccountFeedKind, IAccountFeedPage } from "@shared/platform-adapter/main/types";

/** 一把歌单池（默认 60 张，模拟 tx 上游的 limit 上限） */
function pool(size = 60): Array<{ id: string; name: string; songCount: number }> {
    return Array.from({ length: size }, (_, index) => ({
        id: `tx-${String(index).padStart(2, "0")}`,
        name: `单 ${index}`,
        songCount: 10,
    }));
}

/** 造一页歌单（wy / kg 的适配器口径） */
function sheetPage(ids: readonly string[], over: Partial<IAccountFeedPage> = {}): IAccountFeedPage {
    return {
        available: true,
        needLogin: false,
        itemType: "sheet",
        items: ids.map((id) => ({ platform: "wy" as never, id, title: `单 ${id}` })),
        hasMore: false,
        ...over,
    };
}

/** 一次 qq-api 调用的记录 */
interface IQqCall {
    kind: AccountFeedKind;
    limit: number;
    page?: number;
}

/**
 * 造一份**模仿真实 qq-api 行为**的依赖。
 *
 * `page > 1` 时**直接抛错**而不是回空页：真实实现回空页，这里用抛错当"警报"——
 * 只要聚合器还在给 tx 传页码，用例立刻红，比"静默少一栏"更容易被发现。
 */
function fakeDeps(options: {
    /** 已登录平台 */
    accounts?: string[];
    /** tx 歌单池 */
    txPool?: Array<{ id: string; name: string; songCount: number }>;
    /** wy / kg 的歌单 id */
    adapterIds?: string[];
} = {}): {
    deps: IAccountFeedDeps;
    qqCalls: IQqCall[];
    adapterCalls: Array<{ platform: string; kind: AccountFeedKind; limit: number; page?: number }>;
} {
    const accounts = options.accounts ?? ["tx"];
    const txPool = options.txPool ?? pool();
    const adapterIds = options.adapterIds ?? ["wy-1", "wy-2", "wy-3"];
    const qqCalls: IQqCall[] = [];
    const adapterCalls: Array<{ platform: string; kind: AccountFeedKind; limit: number; page?: number }> = [];

    const deps: IAccountFeedDeps = {
        getAccounts: async () => accounts.map((platform) => ({ platform, status: "loggedIn" })),
        getAdapterFeed: async (platform, kind, limit, page) => {
            adapterCalls.push({ platform, kind, limit, page });
            return sheetPage(adapterIds, { itemType: kind === "featured" || kind === "playlists" ? "sheet" : "song" });
        },
        getQqPage: async (kind, limit, page) => {
            qqCalls.push({ kind, limit, page });
            if (Number.isFinite(page) && Number(page) > 1) {
                throw new Error(`tx 上游不支持第 ${page} 页（/recommend/playlists 没有 offset）`);
            }
            if (kind !== "featured") {
                return { items: [], hasMore: false, nextOffset: 0 };
            }
            return { items: txPool.slice(0, limit), hasMore: false, nextOffset: limit };
        },
    };
    return { deps, qqCalls, adapterCalls };
}

/** 取结果里的 tx 歌单 id 序列 */
function txIds(items: readonly unknown[]): string[] {
    return items
        .filter((item) => (item as { platform?: string }).platform === "tx")
        .map((item) => String((item as { id?: string }).id ?? ""));
}

test("1. tx featured 第 1 批：只问第 1 页、limit 要满 60，结果 = 前 limit 条（与改造前一致）", async () => {
    const { deps, qqCalls } = fakeDeps();
    const page = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, page: 1, rotateRound: 0 }, deps);

    assert.equal(page.available, true);
    assert.equal(page.itemType, "sheet");
    assert.equal(page.items.length, 20);
    assert.deepEqual(txIds(page.items), pool(20).map((item) => item.id));
    assert.deepEqual(qqCalls, [{ kind: "featured", limit: 60, page: 1 }], "tx：第 1 页 + 满额 60 条");
});

test("2. tx featured：request.page 再大，也只问第 1 页（不消失、不报错）", async () => {
    for (const requestedPage of [2, 3, 9, 100]) {
        const { deps, qqCalls } = fakeDeps();
        const page = await loadAccountFeed(
            { platform: "tx", kind: "featured", limit: 20, page: requestedPage, rotateRound: requestedPage - 1 },
            deps,
        );
        assert.equal(page.available, true, `page=${requestedPage} 不能变成 available:false`);
        assert.equal(page.items.length, 20, `page=${requestedPage} 条数不变`);
        assert.deepEqual(
            qqCalls.map((call) => call.page),
            [1],
            `page=${requestedPage} 时上游仍只被问第 1 页`,
        );
    }
});

test("3. tx featured：rotateRound 生效时窗口随轮次移动（窗口 = 调用方 limit，不是 60）", async () => {
    const { deps } = fakeDeps();

    const round0 = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound: 0 }, deps);
    const round1 = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound: 1 }, deps);
    const round2 = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound: 2 }, deps);

    assert.deepEqual(txIds(round0.items), pool(60).slice(0, 20).map((item) => item.id));
    assert.deepEqual(txIds(round1.items), pool(60).slice(20, 40).map((item) => item.id));
    assert.deepEqual(txIds(round2.items), pool(60).slice(40, 60).map((item) => item.id));

    for (const page of [round0, round1, round2]) {
        assert.equal(page.items.length, 20, "窗口大小 = 调用方 limit");
        assert.equal(page.available, true);
    }
});

test("4. tx featured：rotateRound 缺省 / 非法 = 不轮转（与改造前逐字一致）", async () => {
    const { deps } = fakeDeps();
    const expected = pool(20).map((item) => item.id);
    const cases: Array<number | undefined> = [undefined, 0, -3, Number.NaN];
    for (const rotateRound of cases) {
        const page = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound }, deps);
        assert.deepEqual(txIds(page.items), expected, `rotateRound=${String(rotateRound)} 不应轮转`);
    }
});

test("5. tx featured：池子转完一轮后循环（第 3 批回到第 1 批），永远不空", async () => {
    const { deps } = fakeDeps();
    const first = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound: 0 }, deps);
    const third = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound: 3 }, deps);
    assert.deepEqual(txIds(third.items), txIds(first.items));
    assert.equal(third.available, true);
});

test("6. 三平台 featured + 第 2 批：QQ 不能从推荐歌单栏消失", async () => {
    const { deps } = fakeDeps({ accounts: ["wy", "tx", "kg"] });
    const first = await loadAccountFeed({ kind: "featured", limit: 20, page: 1, rotateRound: 0 }, deps);
    const second = await loadAccountFeed({ kind: "featured", limit: 20, page: 2, rotateRound: 1 }, deps);

    assert.equal(second.available, true);
    assert.ok(txIds(second.items).length > 0, "第 2 批里必须还有 QQ 的歌单");
    assert.equal(second.items.length, 20);
    assert.deepEqual(
        [...new Set(second.items.map((item) => item.feedPlatform))].sort(),
        ["kg", "tx", "wy"],
        "三家都要在结果里（换一批不能把 QQ 挤掉）",
    );
    assert.notDeepEqual(
        second.items.map((item) => item.id),
        first.items.map((item) => item.id),
        "换一批要有变化",
    );
    // tx 的窗口确实动了：第 2 批的 tx 歌单来自池子第二段
    assert.ok(
        txIds(second.items).every((id) => pool(60).slice(20, 40).some((item) => item.id === id)),
        "第 2 批的 tx 内容来自池子第二段",
    );
});

test("7. wy / kg 的 featured 透传页码（它们上游认分页）", async () => {
    const { deps, adapterCalls } = fakeDeps({ accounts: ["wy", "kg"] });
    await loadAccountFeed({ kind: "featured", limit: 20, page: 3, rotateRound: 2 }, deps);
    assert.deepEqual(
        adapterCalls.map((call) => [call.platform, call.page, call.limit]),
        [["wy", 3, 20], ["kg", 3, 20]],
        "页码必须透传到适配器；条数不放大",
    );
});

test("8. 非 featured 分类一律钉在第 1 页、limit 不放大、不轮转", async () => {
    for (const kind of ["daily", "liked", "playlists", "radio"] as const) {
        const { deps, qqCalls, adapterCalls } = fakeDeps({ accounts: ["wy", "tx", "kg"] });
        await loadAccountFeed({ kind, limit: 20, page: 5, rotateRound: 4 }, deps);
        assert.deepEqual(qqCalls.map((call) => [call.page, call.limit]), [[1, 20]], `${kind}: tx 固定第 1 页`);
        assert.deepEqual(
            adapterCalls.map((call) => [call.page, call.limit]),
            [[1, 20], [1, 20]],
            `${kind}: wy / kg 固定第 1 页`,
        );
    }
});

test("9. tx 池子不够大（<= limit）时：rotateRound 也不改变内容，但绝不空栏", async () => {
    const { deps } = fakeDeps({ txPool: pool(20) });
    const first = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound: 0 }, deps);
    const second = await loadAccountFeed({ platform: "tx", kind: "featured", limit: 20, rotateRound: 1 }, deps);
    assert.deepEqual(txIds(second.items), txIds(first.items), "上游只回 20 条时窗口挪不动");
    assert.equal(second.available, true, "不能因为转不动就变成空栏");
    assert.equal(second.items.length, 20);
});

test("10. normalizeAccountFeedRotateRound：只认正整数，其余回 0", () => {
    assert.equal(normalizeAccountFeedRotateRound(undefined), 0);
    assert.equal(normalizeAccountFeedRotateRound(null), 0);
    assert.equal(normalizeAccountFeedRotateRound("3"), 3);
    assert.equal(normalizeAccountFeedRotateRound(2.9), 2);
    assert.equal(normalizeAccountFeedRotateRound(0), 0);
    assert.equal(normalizeAccountFeedRotateRound(-5), 0);
    assert.equal(normalizeAccountFeedRotateRound(Number.NaN), 0);
    assert.equal(normalizeAccountFeedRotateRound(Number.POSITIVE_INFINITY), 0);
});

test("11. 走**真实默认依赖**时，bridge.getRecommendPlaylists 收到的 page 恒为 1", async () => {
    // 只覆盖 getAccounts，其余走 createDefaultDeps() —— 也就是会真的去戳
    // `window["@main/qq-api"]`。用假桥记录上游真正收到的参数。
    const calls: Array<{ page?: number; limit?: number }> = [];
    const globalWithWindow = globalThis as { window?: unknown };
    const previousWindow = globalWithWindow.window;
    globalWithWindow.window = {
        "@main/qq-api": {
            getRecommendPlaylists: async (page?: number, limit?: number) => {
                calls.push({ page, limit });
                const size = Number.isFinite(limit) ? Number(limit) : 25;
                return { items: pool(size).slice(0, size), hasMore: false, nextOffset: size };
            },
        },
    };
    try {
        for (const requestedPage of [1, 2, 7]) {
            const page = await loadAccountFeed(
                {
                    platform: "tx",
                    kind: "featured",
                    limit: 20,
                    page: requestedPage,
                    rotateRound: requestedPage - 1,
                },
                { getAccounts: async () => [{ platform: "tx", status: "loggedIn" }] },
            );
            assert.equal(page.available, true, `page=${requestedPage} 时 QQ 这一栏不能空`);
            assert.equal(page.items.length, 20);
        }
    } finally {
        globalWithWindow.window = previousWindow;
    }
    assert.deepEqual(
        calls,
        [{ page: 1, limit: 60 }, { page: 1, limit: 60 }, { page: 1, limit: 60 }],
        "上游永远只被问第 1 页，且要满 60 条池子",
    );
});

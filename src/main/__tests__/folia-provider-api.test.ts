/**
 * @file main/__tests__/folia-provider-api.test.ts
 * @description
 * `/melo/provider/*` 协议骨架的离线单测。
 *
 * 守两件事：
 * 1. **空形状必须和 action 对得上** —— Folia 对分页接口要 `{items,…}`、对列表接口要数组、
 *    对探索页要 `{sections:[]}`；给错形状它会把整页当失败，而不是「还没有内容」。
 * 2. **数据源的答案优先** —— 有数据就原样返回，只有 `null` / `undefined` 才落空实现。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-provider-api.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { testLogs } from "./helpers/inMemoryLogger";

import {
    EMPTY_PROVIDER_SOURCE,
    emptyAccountFeedPayload,
    emptyPage,
    emptyProviderPayload,
    requestManualPlatformRefresh,
    resetManualRefreshClock,
    resolveProviderPayload,
    type IFoliaProviderSource,
} from "../folia/provider-api";

test("emptyPage：items 为空、hasMore 为 false、nextOffset 原样回传", () => {
    assert.deepEqual(emptyPage(0), { items: [], hasMore: false, nextOffset: 0 });
    assert.deepEqual(emptyPage(120), { items: [], hasMore: false, nextOffset: 120 });
});

test("emptyProviderPayload：分页 / 列表 / 探索 / 单曲各自给对的形状", () => {
    for (const action of ["playlists", "albums", "playlistTracks", "albumTracks", "local"]) {
        const payload = emptyProviderPayload(action, { offset: "40" }) as {
            items: unknown[];
            hasMore: boolean;
            nextOffset: number;
        };
        assert.deepEqual(payload.items, []);
        assert.equal(payload.hasMore, false);
        // offset 要回传，否则 Folia 会一直请求第一页
        assert.equal(payload.nextOffset, 40);
    }

    for (const action of ["daily", "personalFm", "recommendedPlaylists"]) {
        assert.deepEqual(emptyProviderPayload(action), []);
    }

    assert.deepEqual(emptyProviderPayload("explore"), { sections: [] });
    for (const action of ["song", "audioSource", "lyrics"]) {
        assert.equal(emptyProviderPayload(action), null);
    }
    // 不认识的 action 也不能抛错
    assert.equal(emptyProviderPayload("unknown-action"), null);
});

test("resolveProviderPayload：数据源有答案就用它，null / undefined 才落空实现", async () => {
    // 空数据源 → 空结构
    const empty = await resolveProviderPayload(EMPTY_PROVIDER_SOURCE, "playlists", { offset: 10 });
    assert.deepEqual(empty, { items: [], hasMore: false, nextOffset: 10 });

    const source: IFoliaProviderSource = {
        async request(action, params) {
            if (action === "playlists") {
                return { items: [{ id: "pl:1", name: "收藏" }], hasMore: false, nextOffset: 0 };
            }
            if (action === "daily") {
                return [];
            }
            if (action === "explore") {
                return null;
            }
            // undefined 也要落空实现
            return undefined;
        },
    };

    assert.deepEqual(await resolveProviderPayload(source, "playlists", {}), {
        items: [{ id: "pl:1", name: "收藏" }],
        hasMore: false,
        nextOffset: 0,
    });
    // 数据源主动给空数组 → 用它的（而不是覆盖成空对象）
    assert.deepEqual(await resolveProviderPayload(source, "daily", {}), []);
    // null → 空结构
    assert.deepEqual(await resolveProviderPayload(source, "explore", {}), { sections: [] });
    // undefined → 空结构
    assert.deepEqual(await resolveProviderPayload(source, "albums", { offset: 20 }), {
        items: [],
        hasMore: false,
        nextOffset: 20,
    });
});
// ---------------------------------------------------------------------------
// 第 4 条需求：歌单 / 专辑是「账号 + 本地」合并，不是二选一
// ---------------------------------------------------------------------------

/** 造一页分页响应 */
const pageOf = (items: unknown[]) => ({ items, hasMore: false, nextOffset: items.length });

/** 按 action 回答的假数据源 */
const sourceOf = (byAction: Record<string, unknown>): IFoliaProviderSource => ({
    async request(action) {
        return byAction[action] ?? null;
    },
});

test("playlists 合并：账号在前、本地在后，同名冲突保留本地那份", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const local = sourceOf({
        playlists: pageOf([
            { id: "sheet:favorite", name: "我喜欢" },
            { id: "sheet:local-1", name: "三平台聚合" },
            { id: "sheet:sub-1", name: "YOASOBI" },
        ]),
    });
    const account = sourceOf({
        playlists: pageOf([
            { id: "tx::playlist::8768409528", name: "我喜欢" },
            { id: "tx::playlist::9805059187", name: "压力释放" },
        ]),
    });
    const wrappedLocal: IFoliaProviderSource = {
        async request(action, params) {
            asked.push(params);
            return local.request(action, params);
        },
    };

    const merged = (await resolveProviderPayload(
        wrappedLocal,
        "playlists",
        { offset: 0, limit: 10 },
        account,
    )) as { items: Array<{ id: string; name: string }>; hasMore: boolean; nextOffset: number };

    // 账号的歌单在前，本地四类在后；「我喜欢」只出现一次，且留下的是本地那份
    assert.deepEqual(
        merged.items.map((item) => item.id),
        ["tx::playlist::9805059187", "sheet:favorite", "sheet:local-1", "sheet:sub-1"],
    );
    // 合并前两边都要把「请求窗口之前」的全拿到，offset 才能跨来源连续
    assert.deepEqual(asked[0], { offset: 0, limit: 10 });
    assert.equal(merged.hasMore, false);
    assert.equal(merged.nextOffset, 4);
});

test("playlists 合并：offset / limit 在合并结果上连续切片", async () => {
    const local = sourceOf({
        playlists: pageOf([
            { id: "sheet:favorite", name: "我喜欢" },
            { id: "sheet:local-1", name: "三平台聚合" },
        ]),
    });
    const account = sourceOf({
        playlists: pageOf([
            { id: "tx::playlist::1", name: "压力释放" },
            { id: "tx::playlist::2", name: "蒸汽波" },
        ]),
    });

    const first = (await resolveProviderPayload(local, "playlists", { offset: 0, limit: 2 }, account)) as {
        items: Array<{ id: string }>;
        hasMore: boolean;
        nextOffset: number;
    };
    assert.deepEqual(first.items.map((item) => item.id), ["tx::playlist::1", "tx::playlist::2"]);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 2);

    const second = (await resolveProviderPayload(local, "playlists", { offset: 2, limit: 2 }, account)) as {
        items: Array<{ id: string }>;
        hasMore: boolean;
        nextOffset: number;
    };
    assert.deepEqual(second.items.map((item) => item.id), ["sheet:favorite", "sheet:local-1"]);
    assert.equal(second.hasMore, false);
    assert.equal(second.nextOffset, 4);
});

test("albums 合并：MD 没有收藏专辑时只出账号那份（不报错、不塞占位）", async () => {
    const local = EMPTY_PROVIDER_SOURCE;
    const account = sourceOf({
        albums: pageOf([{ id: "tx::album::002KXgNZ3GkJHZ", name: "我想回到" }]),
    });
    const merged = (await resolveProviderPayload(local, "albums", { offset: 0, limit: 10 }, account)) as {
        items: Array<{ id: string }>;
        hasMore: boolean;
    };
    assert.deepEqual(merged.items.map((item) => item.id), ["tx::album::002KXgNZ3GkJHZ"]);
    assert.equal(merged.hasMore, false);
});

test("合并时单侧抛错不影响另一侧（账号挂了也还能看到本地歌单）", async () => {
    const local = sourceOf({ playlists: pageOf([{ id: "sheet:favorite", name: "我喜欢" }]) });
    const brokenAccount: IFoliaProviderSource = {
        async request() {
            throw new Error("qq-api 子进程挂了");
        },
    };
    const merged = (await resolveProviderPayload(local, "playlists", { offset: 0, limit: 10 }, brokenAccount)) as {
        items: Array<{ id: string }>;
    };
    assert.deepEqual(merged.items.map((item) => item.id), ["sheet:favorite"]);
});

test("playlists 合并：本地两张同名（favorite + 订阅的同名歌单）只留 favorite 那张", async () => {
    // 真机数据：MD 的 `favorite`（我喜欢，587 首，跨平台）与「订阅的 QQ 我喜欢」（253 首）
    // 同名；账号侧还有一张「我喜欢」。合并后只应该出现一张，且是 favorite。
    const local = sourceOf({
        playlists: pageOf([
            { id: "sheet:favorite", name: "我喜欢" },
            { id: "sheet:subscribed-qq", name: "我喜欢" },
        ]),
    });
    const account = sourceOf({ playlists: pageOf([{ id: "tx::playlist::8768409528", name: "我喜欢" }]) });

    const merged = (await resolveProviderPayload(local, "playlists", { offset: 0, limit: 10 }, account)) as {
        items: Array<{ id: string; name: string }>;
    };
    assert.deepEqual(merged.items.map((item) => item.id), ["sheet:favorite"]);
});

// ---------------------------------------------------------------------------
// 第 5 条需求：搜索 / 歌手走 MD（新增 `search` / `artist` action）
// ---------------------------------------------------------------------------

test("emptyProviderPayload：search 给分页，artist 按 part 给分页或 null", () => {
    for (const offset of [0, 40]) {
        const page = emptyProviderPayload("search", { offset: String(offset) }) as {
            items: unknown[];
            hasMore: boolean;
            nextOffset: number;
        };
        assert.deepEqual(page.items, []);
        assert.equal(page.hasMore, false);
        assert.equal(page.nextOffset, offset);
    }
    // 歌手详情：没有数据时是 null（Folia 的 getArtistDetail 接受 null）
    assert.equal(emptyProviderPayload("artist", { id: "artist:tx:id:1" }), null);
    // 歌手的歌曲 / 专辑是分页接口：必须给分页形状
    for (const part of ["songs", "albums"]) {
        const page = emptyProviderPayload("artist", { part, offset: "50" }) as {
            items: unknown[];
            nextOffset: number;
        };
        assert.deepEqual(page.items, []);
        assert.equal(page.nextOffset, 50);
    }
});

test("resolveProviderPayload：search / artist 走渲染层数据源（没有被合并语义吞掉）", async () => {
    const asked: Array<{ action: string; params: Record<string, unknown> }> = [];
    const source: IFoliaProviderSource = {
        async request(action, params) {
            asked.push({ action, params });
            if (action === "search") {
                return pageOf([{ id: "tx::001", name: "稻香" }]);
            }
            if (action === "artist") {
                return params.part === "songs" ? pageOf([{ id: "wy::2", name: "晴天" }]) : { id: "artist:auto:name:x", name: "周杰伦" };
            }
            return null;
        },
    };
    const account = sourceOf({});

    const search = (await resolveProviderPayload(source, "search", { query: "周杰伦", kind: "song" }, account)) as {
        items: Array<{ name: string }>;
    };
    assert.deepEqual(search.items.map((item) => item.name), ["稻香"]);

    const detail = (await resolveProviderPayload(source, "artist", { id: "artist:auto:name:x" }, account)) as {
        name: string;
    };
    assert.equal(detail.name, "周杰伦");

    const songs = (await resolveProviderPayload(
        source,
        "artist",
        { id: "artist:auto:name:x", part: "songs" },
        account,
    )) as { items: Array<{ name: string }> };
    assert.deepEqual(songs.items.map((item) => item.name), ["晴天"]);

    // 三个调用都落到渲染层；`search` / `artist` 不在合并 action 名单里
    assert.deepEqual(asked.map((entry) => entry.action), ["search", "artist", "artist"]);
});

// ---------------------------------------------------------------------------
// accountFeed：账号源（渲染层聚合器）是唯一数据源，不走 QQ primary 二选一
// ---------------------------------------------------------------------------

test("accountFeed：空形状带齐 available/needLogin/itemType，不依赖 offset", () => {
    assert.deepEqual(emptyProviderPayload("accountFeed"), emptyAccountFeedPayload());
    assert.deepEqual(emptyAccountFeedPayload(), {
        available: false,
        needLogin: false,
        itemType: "song",
        items: [],
        hasMore: false,
    });
});

test("accountFeed：汇流点绕过 primary，直接取聚合器结果；null 时落空形状", async () => {
    const account = sourceOf({ accountFeed: { available: true, needLogin: false, itemType: "song", items: [{ id: "wy::1" }], hasMore: false } });
    const primary = sourceOf({ accountFeed: { items: [{ id: "tx::wrong" }] } });
    const asked: string[] = [];
    const wrapped: IFoliaProviderSource = {
        async request(action, params) {
            asked.push(action);
            return account.request(action, params);
        },
    };

    const page = (await resolveProviderPayload(wrapped, "accountFeed", { kind: "radio" }, primary)) as {
        items: Array<{ id: string }>;
    };
    assert.deepEqual(page.items, [{ id: "wy::1" }]);
    assert.deepEqual(asked, ["accountFeed"], "账号源必须被问到");

    const empty = (await resolveProviderPayload(EMPTY_PROVIDER_SOURCE, "accountFeed", {}, null)) as {
        available: boolean;
    };
    assert.equal(empty.available, false);
});

test("accountFeed：渲染层抛异常 → 空形状（不向 HTTP 层冒 500）", async () => {
    const broken: IFoliaProviderSource = {
        async request() {
            throw new Error("renderer boom");
        },
    };
    const page = await resolveProviderPayload(broken, "accountFeed", { kind: "daily" }, null);
    assert.deepEqual(page, emptyAccountFeedPayload());
});

// ---------------------------------------------------------------------------
// T03：5 分类汇流进 Folia 的三个分页 —— 探索页渲染层独占、推荐歌单账号优先
// ---------------------------------------------------------------------------

test("explore：渲染层独占，QQ primary 的榜单不再与它抢同一页", async () => {
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            if (action === "explore") {
                return { sections: [{ id: "radio", title: "私人 FM", items: [{ kind: "song", song: { id: "wy::1" } }] }] };
            }
            return null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return { sections: [{ id: "toplists", title: "排行榜", items: [] }] };
        },
    };

    const page = (await resolveProviderPayload(renderer, "explore", {}, primary)) as {
        sections: Array<{ id: string }>;
    };
    assert.deepEqual(page.sections.map((section) => section.id), ["radio"]);
    assert.deepEqual(asked, ["renderer:explore"], "QQ primary 不该被问到（否则会出现两栏推荐歌单）");
});

test("explore：渲染层给不出东西时落空结构（不是 null、不是报错）", async () => {
    const broken: IFoliaProviderSource = {
        async request() {
            throw new Error("渲染层桥挂了");
        },
    };
    assert.deepEqual(await resolveProviderPayload(broken, "explore", {}, sourceOf({})), { sections: [] });
});

test("recommendedPlaylists：账号源有内容就用它（跨平台 featured），不问 QQ primary", async () => {
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return action === "recommendedPlaylists" ? [{ id: "playlist:wy:1", name: "私人雷达" }] : null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return [{ id: "tx::playlist::1", name: "QQ 推荐" }];
        },
    };

    const list = (await resolveProviderPayload(renderer, "recommendedPlaylists", { limit: 20 }, primary)) as Array<{
        id: string;
    }>;
    assert.deepEqual(list.map((item) => item.id), ["playlist:wy:1"]);
    assert.deepEqual(asked, ["renderer:recommendedPlaylists"]);
});

test("recommendedPlaylists：账号源为空（未登录 / 不支持）时回落 QQ primary，不把 QQ 的推荐吞掉", async () => {
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return action === "recommendedPlaylists" ? [] : null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return [{ id: "tx::playlist::1", name: "QQ 推荐" }];
        },
    };

    const list = (await resolveProviderPayload(renderer, "recommendedPlaylists", {}, primary)) as Array<{ id: string }>;
    assert.deepEqual(list.map((item) => item.id), ["tx::playlist::1"]);
    assert.deepEqual(asked, ["renderer:recommendedPlaylists", "primary:recommendedPlaylists"]);
});

test("recommendedPlaylists：两边都没内容时落空数组（推荐页照常显示日推）", async () => {
    const list = await resolveProviderPayload(EMPTY_PROVIDER_SOURCE, "recommendedPlaylists", {}, null);
    assert.deepEqual(list, []);
});

test("daily：MD 跨平台日推（渲染层）优先，不再被 QQ primary 的 30 首截断", async () => {
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return action === "daily" ? [{ id: "sheet:daily/song/wy::1", name: "日推一" }] : null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return [{ id: "tx::9", name: "QQ 日推" }];
        },
    };

    const list = (await resolveProviderPayload(renderer, "daily", { limit: 100 }, primary)) as Array<{
        id: string;
    }>;
    assert.deepEqual(list.map((item) => item.id), ["sheet:daily/song/wy::1"]);
    assert.deepEqual(asked, ["renderer:daily"]);
});

test("daily：账号源为空（未登录 / 聚合器不可用）时回落 QQ primary", async () => {
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return action === "daily" ? [] : null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return [{ id: "tx::9", name: "QQ 日推" }];
        },
    };

    const list = (await resolveProviderPayload(renderer, "daily", {}, primary)) as Array<{ id: string }>;
    assert.deepEqual(list.map((item) => item.id), ["tx::9"]);
    assert.deepEqual(asked, ["renderer:daily", "primary:daily"]);
});

test("personalFm：与首页「电台」同源的渲染层结果优先于 QQ 的单平台电台", async () => {
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return action === "personalFm" ? [{ id: "wy::2", name: "电台一" }] : null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return [{ id: "tx::8", name: "QQ FM" }];
        },
    };

    const list = (await resolveProviderPayload(renderer, "personalFm", { limit: 50 }, primary)) as Array<{
        id: string;
    }>;
    assert.deepEqual(list.map((item) => item.id), ["wy::2"]);
    assert.deepEqual(asked, ["renderer:personalFm"]);
});

test("personalFm：渲染层为空时回落 QQ primary（未登录 / 电台无数据不能整页空）", async () => {
    const list = (await resolveProviderPayload(
        EMPTY_PROVIDER_SOURCE,
        "personalFm",
        {},
        sourceOf({ personalFm: [{ id: "tx::8", name: "QQ FM" }] }),
    )) as Array<{ id: string }>;
    assert.deepEqual(list.map((item) => item.id), ["tx::8"]);
});

// ---------------------------------------------------------------------------
// 账号收藏专辑（accountAlbums）+ 手动刷新（refresh）
// ---------------------------------------------------------------------------

test("accountAlbums：与 accountFeed 同源 —— 绕过 primary，直接问渲染层聚合器", async () => {
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return action === "accountAlbums"
                ? { available: true, needLogin: false, items: [{ id: "album:wy:1", name: "叶惠美" }] }
                : null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return { available: false, needLogin: false, items: [] };
        },
    };

    const page = (await resolveProviderPayload(renderer, "accountAlbums", { limit: 10 }, primary)) as {
        items: Array<{ id: string }>;
    };
    assert.deepEqual(page.items.map((item) => item.id), ["album:wy:1"]);
    assert.deepEqual(asked, ["renderer:accountAlbums"], "QQ primary 不该被问到");
});

test("accountAlbums：渲染层抛异常 → 空形状（不向 HTTP 层冒 500）", async () => {
    const broken: IFoliaProviderSource = {
        async request() {
            throw new Error("renderer boom");
        },
    };
    assert.deepEqual(await resolveProviderPayload(broken, "accountAlbums", {}, null), {
        available: false,
        needLogin: false,
        items: [],
    });
    assert.deepEqual(emptyProviderPayload("accountAlbums"), {
        available: false,
        needLogin: false,
        items: [],
    });
});

test("refresh：60 秒内重复调用被节流，且一个平台请求都不发", async () => {
    // 计时器是模块级状态，跨用例共享 —— 先复位（生产代码任何地方都不该调它）
    resetManualRefreshClock();
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return null;
        },
    };

    const first = (await resolveProviderPayload(renderer, "refresh", {}, primary)) as {
        ok: boolean;
        throttled: boolean;
        retryAfterMs: number;
    };
    assert.equal(first.ok, true);
    assert.equal(first.throttled, false);
    assert.equal(first.retryAfterMs, 0);

    const second = (await resolveProviderPayload(renderer, "refresh", {}, primary)) as {
        ok: boolean;
        throttled: boolean;
        retryAfterMs: number;
    };
    assert.equal(second.ok, false);
    assert.equal(second.throttled, true);
    assert.ok(second.retryAfterMs > 0 && second.retryAfterMs <= 60_000);
    assert.deepEqual(asked, [], "刷新只做记账，不许打任何上游");
});

test("refresh：HTTP 与 IPC manual-refresh 共用同一份 60 秒记账", async () => {
    resetManualRefreshClock();
    const asked: string[] = [];
    const renderer: IFoliaProviderSource = {
        async request(action) {
            asked.push(`renderer:${action}`);
            return null;
        },
    };
    const primary: IFoliaProviderSource = {
        async request(action) {
            asked.push(`primary:${action}`);
            return null;
        },
    };

    // 1) F 资料库的刷新按钮：HTTP `POST /melo/provider/refresh` 走这条 action
    const viaHttp = (await resolveProviderPayload(renderer, "refresh", {}, primary)) as {
        ok: boolean;
        throttled: boolean;
        retryAfterMs: number;
    };
    assert.equal(viaHttp.ok, true, "第一次刷新应被受理");

    // 2) MD 首页的刷新按钮（IPC `@main/folia/manual-refresh` 的 handler 就是这一行）：
    //    立刻再刷一次 —— 必须被同一份记账拦住
    const viaIpc = requestManualPlatformRefresh();
    assert.equal(viaIpc.ok, false, "HTTP 刚刷过，IPC 不该再受理一次");
    assert.equal(viaIpc.throttled, true);
    assert.ok(viaIpc.retryAfterMs > 0 && viaIpc.retryAfterMs <= 60_000);

    // 3) 反方向同样成立：先走 IPC，随后的 HTTP 也必须被节流
    resetManualRefreshClock();
    const ipcFirst = requestManualPlatformRefresh();
    assert.equal(ipcFirst.ok, true, "复位后 IPC 首次应被受理");
    const httpAfterIpc = (await resolveProviderPayload(renderer, "refresh", {}, primary)) as {
        ok: boolean;
        throttled: boolean;
    };
    assert.equal(httpAfterIpc.ok, false, "IPC 刚受理过，HTTP 应被同一份记账拦住");
    assert.equal(httpAfterIpc.throttled, true);

    assert.deepEqual(asked, [], "记账全程不许打任何上游");
    resetManualRefreshClock();
});

/**
 * 本地曲库（`local`）：**「读失败」与「确实没有歌」必须是两种应答**。
 *
 * 回归背景：用户报「F 本地页始终空态」。当时渲染层没应答（IPC 超时）会被回落成
 * 形状合法的空页，Folia 于是显示「无本地歌曲」—— 一次失败被伪装成「你没有歌」，
 * 既没有重试入口，也没法和真·空库区分。现在：
 * - 渲染层答了（哪怕 `items` 是空数组）→ 原样返回，界面说「无本地歌曲」；
 * - 渲染层没答 → 错误应答（HTTP 层据此回 503），界面说「读取失败，可重试」。
 */
test("local：渲染层答了空页就原样返回（真·空库）", async () => {
    const renderer = sourceOf({ local: emptyPage(0) });
    const payload = (await resolveProviderPayload(renderer, "local", { offset: 0, limit: 200 })) as {
        items: unknown[];
        hasMore: boolean;
        error?: string;
    };
    assert.deepEqual(payload.items, []);
    assert.equal(payload.hasMore, false);
    assert.equal(payload.error, undefined, "空答案里不许出现错误码");
});

test("local：渲染层没应答 → 错误应答（不是空页）", async () => {
    // EMPTY_PROVIDER_SOURCE 的 request 恒为 null，等价于「桥超时 / 无主窗口」
    const payload = (await resolveProviderPayload(EMPTY_PROVIDER_SOURCE, "local", {})) as {
        error?: string;
        retryable?: boolean;
        items?: unknown[];
    };
    assert.equal(payload.error, "renderer-unavailable");
    assert.equal(payload.retryable, true);
    assert.equal(payload.items, undefined, "不许把失败伪装成带空 items 的分页");
});

test("explore 保持原样：没应答落空结构（不报错，一栏都没有也算正常）", async () => {
    assert.deepEqual(
        await resolveProviderPayload(EMPTY_PROVIDER_SOURCE, "explore", {}),
        { sections: [] },
    );
});

/**
 * 单测日志只进内存 stub，不写真机 main.log。
 *
 * 前几轮 `Error renderer boom` / `qq-api 子进程挂了` / `provider refresh ...`
 * 这些假数据被当成真机证据，就是因为它们经真实文件 logger 落到了
 * `%APPDATA%/MeloDock/logs/main.log`。这里断言它们现在只留在内存数组里。
 */
test("provider 假日志只被内存 stub 收集，不写真机 main.log", () => {
    assert.ok(
        testLogs.infos.some(entry => entry.message.includes("[folia] provider")),
        "provider 信息日志应被内存 stub 收集",
    );
    assert.ok(
        testLogs.errors.some(entry => String(entry.error ?? "").includes("renderer boom")),
        "渲染层假异常应留在内存里",
    );
    assert.ok(
        testLogs.errors.some(entry => String(entry.error ?? "").includes("qq-api 子进程挂了")),
        "账号源假异常应留在内存里",
    );
});

// ---------------------------------------------------------------------------
// B1：/melo/provider/accounts（已登录平台清单 + 头像）
// ---------------------------------------------------------------------------

test("emptyProviderPayload：accounts 的空形状是 { accounts: [] }（不编造平台）", () => {
    assert.deepEqual(emptyProviderPayload("accounts"), { accounts: [] });
});

test("resolveProviderPayload：accounts 只问渲染层，绕过 QQ primary", async () => {
    let primaryAsked = 0;
    const primary: IFoliaProviderSource = {
        async request() {
            primaryAsked += 1;
            return { accounts: [{ platform: "tx", name: "不该出现" }] };
        },
    };
    const accountList: { accounts: Array<{ platform: string; name: string; avatarUrl: string | null }> } =
        { accounts: [{ platform: "wy", name: "网易云音乐", avatarUrl: null }] };
    const payload = await resolveProviderPayload(sourceOf({ accounts: accountList }), "accounts", {}, primary);
    assert.deepEqual(payload, accountList);
    assert.equal(primaryAsked, 0, "QQ 数据源没有登录态口径，不该被问");
});

test("resolveProviderPayload：accounts 读不到 / 形状不对都回空清单", async () => {
    assert.deepEqual(await resolveProviderPayload(EMPTY_PROVIDER_SOURCE, "accounts", {}), { accounts: [] });
    const broken: IFoliaProviderSource = {
        async request() {
            throw new Error("renderer boom");
        },
    };
    assert.deepEqual(await resolveProviderPayload(broken, "accounts", {}), { accounts: [] });
    const malformed: IFoliaProviderSource = {
        async request() {
            return { accounts: "oops" };
        },
    };
    assert.deepEqual(await resolveProviderPayload(malformed, "accounts", {}), { accounts: [] });
});

test("B1：空 platform 时 A1 的取数链路逐字符不变（QQ primary 照常被问）", async () => {
    const asked: Array<{ action: string; platform: string }> = [];
    const primary: IFoliaProviderSource = {
        async request(action, params) {
            asked.push({ action, platform: String(params.platform ?? "") });
            return pageOf([{ id: "tx::1", name: "QQ 歌单" }]);
        },
    };
    const source = sourceOf({ playlists: pageOf([{ id: "sheet:1", name: "本地" }]) });
    const merged = await resolveProviderPayload(source, "playlists", { offset: 0, limit: 10 }, primary);
    assert.ok(Array.isArray((merged as { items: unknown[] }).items));
    assert.deepEqual(asked, [{ action: "playlists", platform: "" }]);
});

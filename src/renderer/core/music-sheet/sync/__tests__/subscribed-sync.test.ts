/**
 * @file 订阅歌单单次同步单测（`syncSubscribedSheet`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/subscribed-sync.test.ts`
 *
 * ## 这组测试要守住的三条硬约束
 * 1. **空结果绝不能清空歌单**：`allowEmpty` 恒为 `false`，`emptyBlocked` 要落成
 *    `empty` + `emptyResult`；
 * 2. **失败不能写 `syncedAt`**：`lastSyncedAt` 的语义是「最近一次**成功**同步」；
 * 3. **成功不重复写状态**：内容与状态由 `upsertSubscribedSheet` 一次事务写掉。
 *
 * ## feed 订阅为什么要单独测
 * `melodock://feed/daily/wy,tx/30` 这一支完全不走 `parseSheet`，
 * 而且必须 `bypassCache: true`——漏了这个参数，「每分钟同步」会退化成十分钟一次，
 * 而且**不会报错**，只能在真实环境里盯着歌单看半天。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildFeedSourceUrl,
    classifySyncError,
    FEED_SOURCE_PREFIX,
    parseFeedSourceUrl,
    parseToplistSourceUrl,
    syncSubscribedSheet,
    TOPLIST_SOURCE_PREFIX,
    type ISubscribedSyncDeps,
    type ISubscribedSyncSheetLike,
} from "../subscribed-sync";
import { buildToplistSourceUrl } from "../../save-as";
import type {
    IReplaceSheetMusicListResult,
    ISheetSyncStatePatch,
} from "../../backend/write-service";

/** 固定的「现在」 */
const NOW = 1_700_000_000_000;

/** 一次成功的差集写入结果（2 首，比原来多变少） */
const OK_REPLACE: IReplaceSheetMusicListResult = {
    ok: true,
    changed: true,
    orderChanged: false,
    added: 2,
    removed: 1,
    kept: 0,
    deduped: 0,
    total: 2,
};

/** `upsertSubscribedSheet` 入参形状（测试里断言用） */
interface IUpsertPayload {
    sourceUrl?: string;
    sourcePlatform?: string;
    sourceListId?: string;
    title?: string;
    songCount?: number;
    musicList?: IMusic.IMusicItem[];
    allowEmpty?: boolean;
    syncedAt?: number;
    shrinkGuard?: { threshold: number };
}

/** 造一首歌 */
function song(id: string, platform = "wy"): IMusic.IMusicItem {
    return {
        platform,
        id,
        title: `歌曲 ${id}`,
        artist: "测试歌手",
        album: "测试专辑",
        duration: 200,
    } as IMusic.IMusicItem;
}

/** 造一个订阅歌单 */
function makeSheet(overrides: Partial<ISubscribedSyncSheetLike> = {}): ISubscribedSyncSheetLike {
    return {
        id: "sheet-1",
        type: "subscribed",
        sourceUrl: "https://music.163.com/playlist?id=123",
        sourcePlatform: "wy",
        sourceListId: "123",
        title: "我的订阅",
        ...overrides,
    };
}

/** 测试夹具：记录所有依赖调用 */
function createHarness(overrides: Partial<ISubscribedSyncDeps> = {}) {
    const parsedUrls: string[] = [];
    const loadFeedCalls: Array<{
        kind: string;
        size: number;
        opts: { platforms: string[]; bypassCache: true };
    }> = [];
    const upsertCalls: IUpsertPayload[] = [];
    const syncStateCalls: Array<{ sheetId: string; patch: ISheetSyncStatePatch }> = [];

    const deps: ISubscribedSyncDeps = {
        parseSheet: async (url: string) => {
            parsedUrls.push(url);
            return {
                kind: "sheet",
                sheet: {
                    platform: "wy",
                    id: "123",
                    title: "远端歌单名",
                    artwork: "https://example.com/cover.jpg",
                    description: "远端描述",
                    songCount: 2,
                    songs: [song("1"), song("2")],
                },
            };
        },
        loadFeed: async (kind, size, opts) => {
            loadFeedCalls.push({ kind, size, opts });
            return { songs: [song("f1"), song("f2"), song("f3")] };
        },
        upsertSubscribedSheet: async (input) => {
            upsertCalls.push(input as IUpsertPayload);
            return { sheetId: "sheet-1", created: false, replace: OK_REPLACE };
        },
        updateSyncState: async (sheetId, patch) => {
            syncStateCalls.push({ sheetId, patch });
            return true;
        },
        now: () => NOW,
        ...overrides,
    };

    return { deps, parsedUrls, loadFeedCalls, upsertCalls, syncStateCalls };
}

test("非订阅歌单直接跳过，不解析也不写状态", async () => {
    const harness = createHarness();

    for (const type of ["local", "favorite", "aggregate"] as const) {
        const outcome = await syncSubscribedSheet(makeSheet({ type }), harness.deps);
        assert.equal(outcome.kind, "skipped");
        assert.equal(outcome.reason, "notSubscribed");
    }

    assert.equal(harness.parsedUrls.length, 0);
    assert.equal(harness.upsertCalls.length, 0);
    assert.equal(harness.syncStateCalls.length, 0);
});

test("订阅歌单缺 sourceUrl 时跳过（历史脏数据不能去打空请求）", async () => {
    const harness = createHarness();
    const outcome = await syncSubscribedSheet(
        makeSheet({ sourceUrl: "   " }),
        harness.deps,
    );

    assert.equal(outcome.kind, "skipped");
    assert.equal(harness.parsedUrls.length, 0);
});

test("链接被解析成单曲时落 parseFailed，且不带 syncedAt", async () => {
    const harness = createHarness({
        parseSheet: async () => ({ kind: "song", song: song("1") }),
    });

    const outcome = await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.errorKind, "parseFailed");
    assert.equal(harness.upsertCalls.length, 0);

    const patch = harness.syncStateCalls[0];
    assert.equal(patch.sheetId, "sheet-1");
    assert.equal(patch.patch.status, "failed");
    assert.equal(patch.patch.errorKind, "parseFailed");
    assert.equal(
        "syncedAt" in patch.patch,
        false,
        "失败时绝不能写 syncedAt：lastSyncedAt 的语义是「最近一次成功同步」",
    );
});

test("同步成功：allowEmpty 恒为 false、带 syncedAt，且不再重复写状态", async () => {
    const harness = createHarness();

    const outcome = await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(outcome.kind, "ok");
    assert.equal(outcome.total, 2);
    assert.equal(outcome.added, 2);
    assert.equal(outcome.removed, 1);
    assert.equal(outcome.changed, true);

    const payload = harness.upsertCalls[0];
    assert.equal(payload.allowEmpty, false);
    assert.equal(payload.syncedAt, NOW);
    assert.deepEqual(
        (payload.musicList ?? []).map((item) => item.id),
        ["1", "2"],
    );

    assert.equal(
        harness.syncStateCalls.length,
        0,
        "成功路径的状态由 replaceSheetMusicList 的 syncState 一并写入，不能重复写",
    );
});

test("远端解析出空数组时走 emptyBlocked：结果 empty + emptyResult，内容不清空", async () => {
    const harness = createHarness({
        upsertSubscribedSheet: async (input) => {
            harness.upsertCalls.push(input as IUpsertPayload);
            return {
                sheetId: "sheet-1",
                created: false,
                replace: {
                    ok: false,
                    reason: "emptyBlocked",
                    changed: false,
                    orderChanged: false,
                    added: 0,
                    removed: 0,
                    kept: 5,
                    deduped: 0,
                    total: 5,
                },
            };
        },
    });

    const outcome = await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(outcome.kind, "empty");
    assert.equal(outcome.errorKind, "emptyResult");
    // 空结果保护的关键：上游确实是被要求「不许清空」的
    assert.equal(harness.upsertCalls[0].allowEmpty, false);

    const patch = harness.syncStateCalls[0].patch;
    assert.equal(patch.status, "failed");
    assert.equal(patch.errorKind, "emptyResult");
    assert.equal("syncedAt" in patch, false);
});

test("WJ-2003（需要登录）分类成 authFailed，文案给建议不给堆栈", async () => {
    const harness = createHarness({
        parseSheet: async () => {
            throw Object.assign(new Error("WJ-2003 需要登录"), { code: "WJ-2003" });
        },
    });

    const outcome = await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(outcome.kind, "authFailed");
    assert.equal(outcome.errorKind, "authFailed");
    assert.match(outcome.error ?? "", /登录/);
    assert.doesNotMatch(outcome.error ?? "", /at \w+ \(/, "错误文案不能包含堆栈");

    const patch = harness.syncStateCalls[0].patch;
    assert.equal(patch.errorKind, "authFailed");
    assert.equal("syncedAt" in patch, false);
});

test("429 限流文案分类成 rateLimited", async () => {
    const harness = createHarness({
        parseSheet: async () => {
            throw new Error("HTTP 429 too many requests");
        },
    });

    const outcome = await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(outcome.kind, "rateLimited");
    assert.equal(outcome.errorKind, "rateLimited");
    assert.equal(harness.syncStateCalls[0].patch.errorKind, "rateLimited");
});

test("未知异常分类成 failed/unknown（网络抖动不该被说成登录问题）", async () => {
    const harness = createHarness({
        parseSheet: async () => {
            throw new Error("ECONNRESET");
        },
    });

    const outcome = await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.errorKind, "unknown");
});

test("feed 订阅：解析 melodock:// URL 并绕过缓存取歌", async () => {
    const harness = createHarness();
    const outcome = await syncSubscribedSheet(
        makeSheet({
            sourceUrl: `${FEED_SOURCE_PREFIX}daily/wy,tx/30`,
            sourcePlatform: "wy",
            sourceListId: "feed:daily",
        }),
        harness.deps,
    );

    assert.equal(outcome.kind, "ok");
    assert.equal(harness.parsedUrls.length, 0, "feed 订阅不该走 parseSheet");

    const call = harness.loadFeedCalls[0];
    assert.equal(call.kind, "daily");
    assert.equal(call.size, 30);
    assert.deepEqual(call.opts.platforms, ["wy", "tx"]);
    assert.equal(call.opts.bypassCache, true, "不绕过 10 分钟缓存，「每分钟同步」形同虚设");

    const payload = harness.upsertCalls[0];
    assert.equal(payload.allowEmpty, false);
    assert.equal(payload.songCount, 3);
    assert.equal(payload.title, "我的订阅");
    assert.deepEqual(
        (payload.musicList ?? []).map((item) => item.id),
        ["f1", "f2", "f3"],
    );
});

test("非法 feed URL 直接落 parseFailed，不发任何请求", async () => {
    const brokenUrls = [
        `${FEED_SOURCE_PREFIX}daily/xx/30`, // 平台不支持 feed
        `${FEED_SOURCE_PREFIX}weekly/wy/30`, // 栏目不存在
        `${FEED_SOURCE_PREFIX}hot/wy/999`, // 条数越界
        `${FEED_SOURCE_PREFIX}hot/wy`, // 段数不足
        `${FEED_SOURCE_PREFIX}hot//30`, // 平台为空
    ];

    for (const url of brokenUrls) {
        const harness = createHarness();
        const outcome = await syncSubscribedSheet(makeSheet({ sourceUrl: url }), harness.deps);

        assert.equal(outcome.kind, "failed", url);
        assert.equal(outcome.errorKind, "parseFailed", url);
        assert.equal(harness.loadFeedCalls.length, 0, url);
        assert.equal(harness.upsertCalls.length, 0, url);
        assert.equal(harness.syncStateCalls[0].patch.errorKind, "parseFailed", url);
    }
});

test("parseFeedSourceUrl / buildFeedSourceUrl 往返一致", () => {
    const url = buildFeedSourceUrl({ kind: "hot", platforms: ["wy", "tx", "wy"], size: 60 });
    assert.equal(url, `${FEED_SOURCE_PREFIX}hot/wy,tx/60`);
    assert.deepEqual(parseFeedSourceUrl(url), {
        kind: "hot",
        platforms: ["wy", "tx"],
        size: 60,
    });

    // 非 feed 地址 / 空值一律 null
    assert.equal(parseFeedSourceUrl("https://music.163.com/playlist?id=1"), null);
    assert.equal(parseFeedSourceUrl(""), null);

    // 参数非法时**构建阶段**就抛错，避免存进库里变成永不成功的订阅
    assert.throws(() => buildFeedSourceUrl({ kind: "weekly", platforms: ["wy"], size: 30 }));
    assert.throws(() => buildFeedSourceUrl({ kind: "hot", platforms: ["xx"], size: 30 }));
});

test("classifySyncError 错误码优先于文案（429 里带 login 字样也不能误判）", () => {
    assert.equal(
        classifySyncError(Object.assign(new Error("failed"), { code: "WJ-2003" })).kind,
        "authFailed",
    );
    assert.equal(classifySyncError(new Error("403 Forbidden")).kind, "authFailed");
    assert.equal(classifySyncError(new Error("请先登录")).kind, "authFailed");
    assert.equal(classifySyncError(new Error("请求太频繁，请稍后")).kind, "rateLimited");
    assert.equal(classifySyncError(new Error("boom")).kind, "unknown");
    assert.equal(classifySyncError(undefined).kind, "unknown");
});

/**************************** 榜单订阅（melodock://toplist/） ****************
 *
 * 为什么要单独测这一支：榜单订阅是「每分钟重新拉榜单」的唯一入口，
 * 它和 feed 分支长得像，但**参数来源完全不同**（平台 + 榜单 id 来自 URL 解析），
 * 一旦解析错位就会拿着错误的 id 去请求，落库时还把内容写进一张不相干的歌单。
 */

test("榜单订阅：解析 melodock://toplist/ 并拉全量写回（不写 syncedAt 之外的额外状态）", async () => {
    const toplistCalls: Array<{ platform: string; id: string }> = [];
    const harness = createHarness({
        fetchToplistSongs: async (input) => {
            toplistCalls.push(input);
            return [song("t1"), song("t2"), song("t3")];
        },
    });

    const sourceUrl = buildToplistSourceUrl("wy", "3778678");
    const outcome = await syncSubscribedSheet(
        makeSheet({
            sourceUrl,
            sourcePlatform: "wy",
            sourceListId: "toplist:wy:3778678",
            title: "飙升榜",
        }),
        harness.deps,
    );

    assert.equal(outcome.kind, "ok");
    assert.equal(harness.parsedUrls.length, 0, "榜单订阅不该走 parseSheet");
    assert.deepEqual(toplistCalls, [{ platform: "wy", id: "3778678" }]);

    const payload = harness.upsertCalls[0];
    assert.equal(payload.sourceUrl, sourceUrl);
    assert.equal(payload.sourceListId, "toplist:wy:3778678");
    assert.equal(payload.title, "飙升榜", "标题沿用歌单自己的（榜单标题不该被同步改写）");
    assert.equal(payload.songCount, 3);
    assert.equal(payload.syncedAt, NOW);
    assert.deepEqual(
        (payload.musicList ?? []).map((item) => item.id),
        ["t1", "t2", "t3"],
    );
    assert.equal(harness.syncStateCalls.length, 0);
});

test("非法榜单 URL 直接落 parseFailed，不发任何请求", async () => {
    const brokenUrls = [
        `${TOPLIST_SOURCE_PREFIX}wy`, // 段数不足
        `${TOPLIST_SOURCE_PREFIX}/3778678`, // 平台为空
        `${TOPLIST_SOURCE_PREFIX}wy/`, // id 为空
        `${TOPLIST_SOURCE_PREFIX}wy/1/2`, // 段数过多
        `${TOPLIST_SOURCE_PREFIX}wy/%zz`, // 非法转义序列
    ];

    for (const url of brokenUrls) {
        const harness = createHarness({
            fetchToplistSongs: async () => {
                throw new Error("非法地址不该走到拉取");
            },
        });
        const outcome = await syncSubscribedSheet(makeSheet({ sourceUrl: url }), harness.deps);

        assert.equal(outcome.kind, "failed", url);
        assert.equal(outcome.errorKind, "parseFailed", url);
        assert.equal(harness.upsertCalls.length, 0, url);
        assert.equal(harness.parsedUrls.length, 0, url);
        assert.equal(harness.syncStateCalls[0].patch.errorKind, "parseFailed", url);
        assert.equal("syncedAt" in harness.syncStateCalls[0].patch, false, url);
    }
});

test("榜单订阅：拉取依赖缺失时落 failed/unknown 并说明「榜单同步未配置」", async () => {
    const harness = createHarness();

    const outcome = await syncSubscribedSheet(
        makeSheet({ sourceUrl: buildToplistSourceUrl("tx", "26") }),
        harness.deps,
    );

    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.errorKind, "unknown");
    assert.match(outcome.error ?? "", /榜单同步未配置/);
    assert.equal(harness.upsertCalls.length, 0, "没拉到内容不能去动歌单");
    assert.equal(harness.syncStateCalls[0].patch.errorKind, "unknown");
});

test("榜单订阅：拉到空数组时走 emptyBlocked（empty/emptyResult），且不推进 lastSyncedAt", async () => {
    const harness = createHarness({
        fetchToplistSongs: async () => [],
        upsertSubscribedSheet: async (input) => {
            harness.upsertCalls.push(input as IUpsertPayload);
            return {
                sheetId: "sheet-1",
                created: false,
                replace: {
                    ok: false,
                    reason: "emptyBlocked",
                    changed: false,
                    orderChanged: false,
                    added: 0,
                    removed: 0,
                    kept: 12,
                    deduped: 0,
                    total: 12,
                },
            };
        },
    });

    const outcome = await syncSubscribedSheet(
        makeSheet({ sourceUrl: buildToplistSourceUrl("wy", "3778678") }),
        harness.deps,
    );

    assert.equal(outcome.kind, "empty");
    assert.equal(outcome.errorKind, "emptyResult");
    assert.equal(harness.upsertCalls[0].allowEmpty, false, "空结果绝不能清空已有榜单内容");

    const patch = harness.syncStateCalls[0].patch;
    assert.equal(patch.status, "failed");
    assert.equal(patch.errorKind, "emptyResult");
    assert.equal(
        "syncedAt" in patch,
        false,
        "失败时绝不能写 syncedAt：lastSyncedAt 只记「最近一次成功同步」",
    );
});

test("榜单订阅：拉取抛错时按错误类型分类（不吞成 ok）", async () => {
    const harness = createHarness({
        fetchToplistSongs: async () => {
            throw new Error("HTTP 429 too many requests");
        },
    });

    const outcome = await syncSubscribedSheet(
        makeSheet({ sourceUrl: buildToplistSourceUrl("wy", "3778678") }),
        harness.deps,
    );

    assert.equal(outcome.kind, "rateLimited");
    assert.equal(outcome.errorKind, "rateLimited");
    assert.equal(harness.upsertCalls.length, 0);
});

test("parseToplistSourceUrl / buildToplistSourceUrl 往返一致", () => {
    const url = buildToplistSourceUrl("wy", "3778678");
    assert.equal(url, `${TOPLIST_SOURCE_PREFIX}wy/3778678`);
    assert.deepEqual(parseToplistSourceUrl(url), { platform: "wy", id: "3778678" });

    // 带 `/` 的 id：解码后必须还原成一个整体
    const encoded = buildToplistSourceUrl("tx", "a/b");
    assert.deepEqual(parseToplistSourceUrl(encoded), { platform: "tx", id: "a/b" });
});

test("parseToplistSourceUrl：非榜单地址 / 脏地址一律 null", () => {
    assert.equal(parseToplistSourceUrl("https://music.163.com/playlist?id=1"), null);
    assert.equal(parseToplistSourceUrl(""), null);
    assert.equal(parseToplistSourceUrl(`${FEED_SOURCE_PREFIX}daily/wy,tx/30`), null);
    assert.equal(parseToplistSourceUrl(`${TOPLIST_SOURCE_PREFIX}wy`), null);
    assert.equal(parseToplistSourceUrl(`${TOPLIST_SOURCE_PREFIX}wy/`), null);
    assert.equal(parseToplistSourceUrl(`${TOPLIST_SOURCE_PREFIX}wy/%zz`), null);
    // 大小写不敏感（历史数据里用户可能贴成 MELODOCK://）
    assert.deepEqual(parseToplistSourceUrl("MELODOCK://toplist/wy/1"), {
        platform: "wy",
        id: "1",
    });
});

/* ------------------------------------------------------------------ *
 * 平台一致性守卫（历史脏行的止损）
 *
 * 订阅时把平台记错了（QQ 歌单被标成网易云订阅）→ 这条订阅会**每分钟**
 * 把另一个平台的曲目写进用户歌单。UI 侧已在订阅入口拦住新数据，
 * 但库里已存在的脏行还会继续同步，所以同步时必须再守一道：
 * **不写内容、只落失败态**，等用户重新订阅。
 * ------------------------------------------------------------------ */

test("平台不符：不写内容、只落 failed/parseFailed，且 patch 里没有 syncedAt", async () => {
    const harness = createHarness({
        parseSheet: async () => ({
            kind: "sheet",
            // 订阅记的是 tx，链接却解析成 wy
            sheet: { platform: "wy", id: "123", title: "远端歌单名", songCount: 2, songs: [song("1")] },
        }),
    });

    const outcome = await syncSubscribedSheet(
        makeSheet({ sourcePlatform: "tx", sourceListId: "123" }),
        harness.deps,
    );

    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.errorKind, "parseFailed");
    assert.match(outcome.error ?? "", /不符/);
    assert.match(outcome.error ?? "", /网易云/);
    assert.match(outcome.error ?? "", /QQ音乐/);
    assert.match(outcome.error ?? "", /已保留原内容/);

    assert.equal(harness.upsertCalls.length, 0, "平台不符绝不能写内容");

    assert.equal(harness.syncStateCalls.length, 1);
    const patch = harness.syncStateCalls[0].patch;
    assert.equal(patch.status, "failed");
    assert.equal(patch.errorKind, "parseFailed");
    assert.equal(
        "syncedAt" in patch,
        false,
        "失败态不推进 lastSyncedAt：它的语义是「最近一次成功同步」",
    );
});

test("订阅没写 sourcePlatform（老数据）时放行，并按远端平台正常写回", async () => {
    const harness = createHarness();

    const outcome = await syncSubscribedSheet(
        makeSheet({ sourcePlatform: undefined }),
        harness.deps,
    );

    assert.equal(outcome.kind, "ok");
    assert.equal(harness.upsertCalls.length, 1);
    assert.equal(harness.upsertCalls[0].sourcePlatform, "wy");
});

test("解析结果没给 platform 时放行，用订阅里记的平台写回", async () => {
    const harness = createHarness({
        parseSheet: async () => ({
            kind: "sheet",
            // 适配器没给平台（脏解析结果）：不能因此把订阅全部停摆
            sheet: { id: "123", title: "远端歌单名", songCount: 1, songs: [song("1")] },
        }),
    });

    const outcome = await syncSubscribedSheet(
        makeSheet({ sourcePlatform: "wy", sourceListId: "123" }),
        harness.deps,
    );

    assert.equal(outcome.kind, "ok");
    assert.equal(harness.upsertCalls.length, 1);
    assert.equal(harness.upsertCalls[0].sourcePlatform, "wy");
    assert.equal(harness.syncStateCalls.length, 0);
});

test("平台相同（含首尾空白差异）时放行", async () => {
    const harness = createHarness({
        parseSheet: async () => ({
            kind: "sheet",
            sheet: { platform: "wy", id: "123", title: "远端歌单名", songCount: 1, songs: [song("1")] },
        }),
    });

    const outcome = await syncSubscribedSheet(
        makeSheet({ sourcePlatform: " wy " as OnlinePlatform }),
        harness.deps,
    );

    assert.equal(outcome.kind, "ok");
    assert.equal(harness.upsertCalls.length, 1);
});

test("减少保护命中：upsert 返回 shrinkBlocked → confirmDecrease，且不写状态 / 不写 syncedAt", async () => {
    const harness = createHarness({
        readShrinkThreshold: () => 5,
        upsertSubscribedSheet: async (input) => {
            harness.upsertCalls.push(input as IUpsertPayload);
            return {
                sheetId: "sheet-1",
                created: false,
                replace: {
                    ok: false,
                    reason: "shrinkBlocked",
                    changed: false,
                    orderChanged: false,
                    added: 0,
                    removed: 3,
                    kept: 10,
                    deduped: 0,
                    total: 10,
                    localCount: 10,
                    remoteCount: 7,
                    removedItems: [
                        { platform: "wy", id: "old-1", title: "旧歌 1" },
                        { platform: "wy", id: "old-2", title: "旧歌 2" },
                        { platform: "wy", id: "old-3", title: "旧歌 3" },
                    ],
                },
            };
        },
    });

    const outcome = await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(outcome.kind, "confirmDecrease");
    assert.equal(outcome.sheetId, "sheet-1");
    assert.equal(outcome.removed, 3);
    assert.equal(outcome.localCount, 10);
    assert.equal(outcome.remoteCount, 7);
    assert.equal(outcome.removedItems?.length, 3);

    assert.equal(
        harness.syncStateCalls.length,
        0,
        "减少保护不是失败：不能写 failed / empty 状态",
    );
    assert.equal(harness.upsertCalls.length, 1);
    assert.equal(harness.upsertCalls[0].allowEmpty, false);
    assert.deepEqual(harness.upsertCalls[0].shrinkGuard, { threshold: 5 });
});

test("未注入 readShrinkThreshold 时不启用减少保护（旧调用方行为不变）", async () => {
    const harness = createHarness();
    await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.equal(harness.upsertCalls.length, 1);
    assert.equal(
        harness.upsertCalls[0].shrinkGuard,
        undefined,
        "缺省阈值读取器时不能偷偷加保护，否则历史调用方会被拦",
    );
});

test("阈值 <= 0：仍把 guard 透传给写入层（由 evaluateSyncShrink 解释为关闭）", async () => {
    const harness = createHarness({ readShrinkThreshold: () => 0 });
    await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.deepEqual(harness.upsertCalls[0].shrinkGuard, { threshold: 0 });
});

test("阈值读取抛错：回退默认 5（保护仍生效）", async () => {
    const harness = createHarness({
        readShrinkThreshold: () => {
            throw new Error("config unavailable");
        },
    });
    await syncSubscribedSheet(makeSheet(), harness.deps);

    assert.deepEqual(harness.upsertCalls[0].shrinkGuard, { threshold: 5 });
});

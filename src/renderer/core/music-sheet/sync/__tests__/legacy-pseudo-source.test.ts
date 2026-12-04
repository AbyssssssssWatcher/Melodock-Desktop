/**
 * @file 历史伪协议订阅的「调度层跳过」单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/sync/__tests__/legacy-pseudo-source.test.ts`
 *
 * ## 背景
 * 产品裁决（2026-11-08）：每日推荐 / 热歌 / 新歌 / 排行榜属于周期性内容，**只能收藏为快照**、
 * 不再提供订阅入口。于是 `melodock://feed/...` 与 `melodock://toplist/...` 两类订阅：
 * - 不会再有新增（UI 入口已移除），库里只可能残留这一轮自测产生的旧行；
 * - 但如果继续按分钟同步，它们会**真的发网络请求**：feed 每平台 1 个请求/分钟，
 *   榜单每次从第 1 页重翻（最多 `TOP_LIST_DEFAULT_MAX_PAGES = 10` 个），且都绕过缓存，
 *   而内容变化极慢 —— 纯属白烧。
 *
 * 所以调度层（`sync/index.ts` 的 `syncOneSheet`）在**发请求之前**就返回
 * `{ kind: "skipped", reason: "legacyPseudoSource" }`：不发请求、不动退避、不写同步状态。
 *
 * ## ⚠️ 为什么这组用例要「复刻」守卫
 * `sync/index.ts` 顶层 import 了 `AppConfig`（读 `window`）与 `MusicSheet`（Dexie），
 * Node 里根本加载不了。所以下面用一个 4 行的 `runScheduledSync` **镜像**它的判定顺序：
 * 先判伪协议，再交给 `syncSubscribedSheet`。
 * 真实判定函数 `isLegacyPseudoSourceUrl` 是**真代码**（不是复刻），
 * 这样至少能锁住「哪些地址算历史伪协议」；镜像部分改动时请同步本文件
 * （`sync/index.ts` 的守卫处也有反向提示）。
 *
 * 能力与策略的分层：`syncSubscribedSheet` 仍然**能**同步这两类地址（打开历史歌单时的
 * 即时刷新、以及既有 23 条用例都依赖它），被停用的是「每分钟轮询」这条策略。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    isLegacyPseudoSourceUrl,
    parseFeedSourceUrl,
    parseToplistSourceUrl,
    syncSubscribedSheet,
    type ISubscribedSyncDeps,
    type ISubscribedSyncSheetLike,
    type ISheetSyncOutcome,
} from "../subscribed-sync";
import type {
    IReplaceSheetMusicListResult,
    ISheetSyncStatePatch,
} from "../../backend/write-service";

/** 一次成功的差集写入结果 */
const OK_REPLACE: IReplaceSheetMusicListResult = {
    ok: true,
    changed: true,
    orderChanged: false,
    added: 1,
    removed: 0,
    kept: 0,
    deduped: 0,
    total: 1,
};

/** 造一首歌 */
function song(id: string): IMusic.IMusicItem {
    return {
        platform: "wy",
        id,
        title: `歌曲 ${id}`,
        artist: "测试歌手",
        album: "测试专辑",
        duration: 200,
    } as IMusic.IMusicItem;
}

/** 计数依赖：断言「一个请求都没发」 */
function createDeps() {
    const loadFeedCalls: string[] = [];
    const toplistCalls: string[] = [];
    const parsedUrls: string[] = [];
    const upsertCalls: unknown[] = [];
    const syncStateCalls: Array<{ sheetId: string; patch: ISheetSyncStatePatch }> = [];

    const deps: ISubscribedSyncDeps = {
        parseSheet: async (url: string) => {
            parsedUrls.push(url);
            return {
                kind: "sheet",
                sheet: {
                    platform: "wy",
                    id: "1",
                    title: "真实歌单",
                    songCount: 1,
                    songs: [song("1")],
                },
            };
        },
        loadFeed: async (kind) => {
            loadFeedCalls.push(kind);
            return { songs: [song("f1")] };
        },
        fetchToplistSongs: async (input) => {
            toplistCalls.push(`${input.platform}/${input.id}`);
            return [song("t1")];
        },
        upsertSubscribedSheet: async (input) => {
            upsertCalls.push(input);
            return { sheetId: "sheet-1", created: false, replace: OK_REPLACE };
        },
        updateSyncState: async (sheetId, patch) => {
            syncStateCalls.push({ sheetId, patch });
            return true;
        },
        now: () => 1_700_000_000_000,
    };

    return { deps, loadFeedCalls, toplistCalls, parsedUrls, upsertCalls, syncStateCalls };
}

/**
 * **镜像** `sync/index.ts` 里 `syncOneSheet` 的判定顺序（见文件头说明）。
 *
 * @param sheet 歌单
 * @param deps 依赖
 */
async function runScheduledSync(
    sheet: ISubscribedSyncSheetLike,
    deps: ISubscribedSyncDeps,
): Promise<ISheetSyncOutcome> {
    if (sheet.type === "subscribed" && isLegacyPseudoSourceUrl(sheet.sourceUrl)) {
        return { kind: "skipped", sheetId: sheet.id, reason: "legacyPseudoSource" };
    }
    return syncSubscribedSheet(sheet, deps);
}

test("旧 feed 订阅：调度层直接跳过，loadFeed 一次都没被调用", async () => {
    const harness = createDeps();
    const sheet: ISubscribedSyncSheetLike = {
        id: "sheet-feed",
        type: "subscribed",
        sourceUrl: "melodock://feed/daily/wy,tx/30",
        sourcePlatform: "wy",
        sourceListId: "feed:daily",
        title: "旧每日推荐订阅",
    };

    const outcome = await runScheduledSync(sheet, harness.deps);

    assert.equal(outcome.kind, "skipped");
    assert.equal(outcome.reason, "legacyPseudoSource");
    assert.equal(harness.loadFeedCalls.length, 0, "不能每分钟白打 getFeed");
    assert.equal(harness.parsedUrls.length, 0);
    assert.equal(harness.upsertCalls.length, 0);
    assert.equal(
        harness.syncStateCalls.length,
        0,
        "跳过不是失败：不能写 syncStatus / syncError，也不推进 lastSyncedAt",
    );

    // 能力没被削弱：地址仍然解析得出来（打开历史歌单时的即时刷新还靠它）
    assert.notEqual(parseFeedSourceUrl(sheet.sourceUrl ?? ""), null);
});

test("旧榜单订阅：调度层直接跳过，fetchToplistSongs 一次都没被调用", async () => {
    const harness = createDeps();
    const sheet: ISubscribedSyncSheetLike = {
        id: "sheet-toplist",
        type: "subscribed",
        sourceUrl: "melodock://toplist/wy/123",
        sourcePlatform: "wy",
        sourceListId: "toplist:123",
        title: "旧排行榜订阅",
    };

    const outcome = await runScheduledSync(sheet, harness.deps);

    assert.equal(outcome.kind, "skipped");
    assert.equal(outcome.reason, "legacyPseudoSource");
    assert.equal(
        harness.toplistCalls.length,
        0,
        "榜单每次要从第 1 页重翻，一分钟最多 10 个请求，绝不能继续打",
    );
    assert.equal(harness.upsertCalls.length, 0);
    assert.equal(harness.syncStateCalls.length, 0);

    assert.notEqual(parseToplistSourceUrl(sheet.sourceUrl ?? ""), null);
});

test("反向用例：真实平台歌单照常 parseSheet + 写回（守卫不是「所有订阅都跳过」）", async () => {
    const harness = createDeps();
    const sheet: ISubscribedSyncSheetLike = {
        id: "sheet-real",
        type: "subscribed",
        sourceUrl: "https://music.163.com/playlist?id=1",
        sourcePlatform: "wy",
        sourceListId: "1",
        title: "真实订阅",
    };

    const outcome = await runScheduledSync(sheet, harness.deps);

    assert.equal(outcome.kind, "ok");
    assert.equal(isLegacyPseudoSourceUrl(sheet.sourceUrl), false);
    assert.deepEqual(harness.parsedUrls, [sheet.sourceUrl]);
    assert.equal(harness.upsertCalls.length, 1, "真实订阅必须照常写入");
    assert.equal(harness.loadFeedCalls.length, 0);
    assert.equal(harness.toplistCalls.length, 0);
});

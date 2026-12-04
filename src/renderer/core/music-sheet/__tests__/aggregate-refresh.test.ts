/**
 * @file 聚合订阅「按源重算」单测（`refreshAggregateSheet`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/aggregate-refresh.test.ts`
 *
 * ## 这组测试要守住什么
 * 「聚合订阅」有两个特别容易错的地方：
 * 1. **口径必须与「新建聚合」完全一致**（同一个 `mergeAggregateMusicList` +
 *    `AGGREGATE_PREFER_PLATFORMS`）。不一致的表现是「刚建好 512 首，一分钟后变 777 首」，
 *    用户根本没法判断哪个是对的；
 * 2. **来源找不到 ≠ 来源为空**。前者只是「这次没读到」，绝不能把聚合内容清空；
 *    后者才是真的该空（`allowEmpty: true`）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { refreshAggregateSheet, type IAggregateRefreshDeps } from "../aggregate-refresh";
import {
    AGGREGATE_PREFER_PLATFORMS,
    mergeAggregateMusicList,
} from "../aggregate-dedupe";
import { flattenSheetSongs, type ISheetSongsGroup } from "../aggregate-hydrate";
import type { IReplaceSheetMusicListResult } from "../backend/write-service";

/** 固定「现在」 */
const NOW = 1_700_000_000_000;

/** 造一首完整曲目 */
function song(
    platform: string,
    id: string,
    title: string,
    options: Partial<{ artist: string; album: string; duration: number }> = {},
): IMusic.IMusicItem {
    return {
        platform,
        id,
        title,
        artist: options.artist ?? "同一歌手",
        album: options.album ?? "同一专辑",
        duration: options.duration ?? 200,
    } as IMusic.IMusicItem;
}

/** 造一个订阅歌单 */
function subscribedSheet(id: string, platform: OnlinePlatform, listId: string) {
    return {
        id,
        title: `订阅 ${id}`,
        platform: "本地",
        type: "subscribed",
        sourcePlatform: platform,
        sourceListId: listId,
    } as IMusic.IDBMusicSheetItem;
}

/** 造一个聚合订阅歌单 */
function aggregateSheet(
    id: string,
    sources: Array<{ source: OnlinePlatform; sourceListId: string }>,
) {
    return {
        id,
        title: `聚合 ${id}`,
        platform: "本地",
        type: "aggregate",
        aggregateMode: "subscribe",
        aggregateSources: sources.map((item) => ({ ...item, name: `来源 ${item.sourceListId}` })),
    } as IMusic.IDBMusicSheetItem;
}

/** 测试夹具 */
function createHarness(input: {
    sheets: IMusic.IDBMusicSheetItem[];
    groups: ISheetSongsGroup[];
}) {
    const replaceCalls: Array<{ sheetId: string; list: IMusic.IMusicItem[]; options: any }> = [];
    const metaCalls: Array<{ sheetId: string; patch: any }> = [];
    let groups = input.groups;

    const deps: IAggregateRefreshDeps = {
        getAllSheets: () => input.sheets,
        getSheetSongsForMerge: async () => groups,
        replaceSheetMusicList: async (sheetId, list, options) => {
            replaceCalls.push({ sheetId, list, options });
            return {
                ok: true,
                changed: true,
                orderChanged: false,
                added: list.length,
                removed: 0,
                kept: 0,
                deduped: 0,
                total: list.length,
            } satisfies IReplaceSheetMusicListResult;
        },
        updateAggregateMeta: async (sheetId, patch) => {
            metaCalls.push({ sheetId, patch });
            return true;
        },
        now: () => NOW,
    };

    return {
        deps,
        replaceCalls,
        metaCalls,
        setGroups(next: ISheetSongsGroup[]): void {
            groups = next;
        },
    };
}

test("不是「聚合订阅」时直接拒绝（快照聚合/普通歌单不该被自动重算）", async () => {
    const snapshot = {
        ...aggregateSheet("agg", []),
        aggregateMode: "snapshot" as const,
    };
    const harness = createHarness({ sheets: [snapshot], groups: [] });

    assert.deepEqual(await refreshAggregateSheet("agg", harness.deps), {
        ok: false,
        total: 0,
        reason: "notAggregateSubscribe",
    });
    assert.equal(harness.replaceCalls.length, 0);
    assert.equal(harness.metaCalls.length, 0);

    const missing = createHarness({ sheets: [], groups: [] });
    assert.equal((await refreshAggregateSheet("nope", missing.deps)).reason, "notAggregateSubscribe");
});

test("合并口径与「新建聚合」完全一致（同输入必得同条数、同代表项）", async () => {
    const sourceA = subscribedSheet("sub-a", "wy", "100");
    const sourceB = subscribedSheet("sub-b", "tx", "200");
    const aggregate = aggregateSheet("agg-1", [
        { source: "wy", sourceListId: "100" },
        { source: "tx", sourceListId: "200" },
    ]);

    // wy 有 A/B，tx 有 A/C：A 是跨平台同一首歌
    const groups: ISheetSongsGroup[] = [
        {
            sheetId: "sub-a",
            songs: [song("wy", "1", "同一首歌"), song("wy", "2", "另一首歌")],
            hydratedCount: 2,
            albumMissingCount: 0,
        },
        {
            sheetId: "sub-b",
            songs: [song("tx", "9", "同一首歌"), song("tx", "3", "第三首歌")],
            hydratedCount: 2,
            albumMissingCount: 0,
        },
    ];

    // 「新建聚合」那条路径算出来的结果
    const expected = mergeAggregateMusicList(flattenSheetSongs(groups), {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    const harness = createHarness({ sheets: [sourceA, sourceB, aggregate], groups });
    const result = await refreshAggregateSheet("agg-1", harness.deps);

    assert.equal(result.ok, true);
    assert.equal(result.total, expected.musicList.length);
    assert.equal(result.total, 3, "同一首歌跨平台只留一条");

    const written = harness.replaceCalls[0];
    assert.equal(written.sheetId, "agg-1");
    assert.deepEqual(
        written.list.map((item) => `${item.platform}:${item.id}`),
        ["wy:1", "wy:2", "tx:3"],
        "代表项按 AGGREGATE_PREFER_PLATFORMS 保留（wy 优先），顺序为身份首次出现顺序",
    );

    // 空是合法的：来源歌单可能真被清空了
    assert.equal(written.options.allowEmpty, true);
    assert.deepEqual(written.options.syncState, { status: "ok", syncedAt: NOW });

    // 来源的 lastFetchedAt 被刷新
    const metaPatch = harness.metaCalls[0].patch;
    assert.equal(metaPatch.aggregateSources.length, 2);
    assert.deepEqual(
        metaPatch.aggregateSources.map((item: any) => item.lastFetchedAt),
        [NOW, NOW],
    );
    assert.deepEqual(metaPatch.aggregateFailedSources, []);
});

test("来源歌单找不到时：记失败来源，但绝不清空聚合内容", async () => {
    const sourceA = subscribedSheet("sub-a", "wy", "100");
    const aggregate = aggregateSheet("agg-1", [
        { source: "wy", sourceListId: "100" },
        { source: "tx", sourceListId: "已经取消订阅" },
    ]);
    const groups: ISheetSongsGroup[] = [
        {
            sheetId: "sub-a",
            songs: [song("wy", "1", "剩下的歌")],
            hydratedCount: 1,
            albumMissingCount: 0,
        },
    ];
    const harness = createHarness({ sheets: [sourceA, aggregate], groups });

    const result = await refreshAggregateSheet("agg-1", harness.deps);

    assert.equal(result.ok, true);
    assert.equal(result.total, 1);
    const failed = harness.metaCalls[0].patch.aggregateFailedSources;
    assert.equal(failed.length, 1);
    assert.equal(failed[0].sourceListId, "已经取消订阅");
    assert.equal(failed[0].failedAt, NOW);
});

test("一个来源都找不到时不写内容（只是这次没读到，不是聚合该空了）", async () => {
    const aggregate = aggregateSheet("agg-1", [{ source: "wy", sourceListId: "100" }]);
    const harness = createHarness({ sheets: [aggregate], groups: [] });

    const result = await refreshAggregateSheet("agg-1", harness.deps);

    assert.equal(result.ok, false);
    assert.equal(result.reason, "noSourceSheets");
    assert.equal(harness.replaceCalls.length, 0, "不能因为找不到来源就把聚合清空");
    assert.equal(harness.metaCalls[0].patch.aggregateFailedSources.length, 1);
});

test("来源歌单还在但一首歌都没有时，聚合可以真的变空", async () => {
    const sourceA = subscribedSheet("sub-a", "wy", "100");
    const aggregate = aggregateSheet("agg-1", [{ source: "wy", sourceListId: "100" }]);
    const harness = createHarness({
        sheets: [sourceA, aggregate],
        groups: [
            { sheetId: "sub-a", songs: [], hydratedCount: 0, albumMissingCount: 0 },
        ],
    });

    const result = await refreshAggregateSheet("agg-1", harness.deps);

    assert.equal(result.ok, true);
    assert.equal(result.total, 0);
    assert.equal(harness.replaceCalls[0].options.allowEmpty, true);
    assert.deepEqual(harness.replaceCalls[0].list, []);
});

test("水合失败的分组记进失败来源（歌单在找到之后被删掉）", async () => {
    const sourceA = subscribedSheet("sub-a", "wy", "100");
    const aggregate = aggregateSheet("agg-1", [{ source: "wy", sourceListId: "100" }]);
    const harness = createHarness({
        sheets: [sourceA, aggregate],
        groups: [
            {
                sheetId: "sub-a",
                songs: [],
                hydratedCount: 0,
                albumMissingCount: 0,
                error: "歌单不存在或已被删除",
            },
        ],
    });

    await refreshAggregateSheet("agg-1", harness.deps);

    const failed = harness.metaCalls[0].patch.aggregateFailedSources;
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reason, "歌单不存在或已被删除");
});

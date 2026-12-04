/**
 * @file 聚合曲目水合编排单测（`collectSheetSongs` / `flattenSheetSongs`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/aggregate-hydrate.test.ts`
 *
 * ## 为什么这组测试要存在
 * 用户报的「三个歌单 777 首，聚合后还是 777 首」根因是**聚合的输入是空壳**：
 * 库里 `musicList` 只存 `{platform, id}`，完整元信息在 `musicStore`。
 * `song-identity.test.ts` 的输入全是完整对象，**测不到这个接缝**。
 *
 * ## 为什么不直接测 `backend.getSheetSongsForMerge`
 * `backend/index.ts` import 了 `default-sheet` → `@/shared/i18n/renderer` → 依赖 `window`，
 * Node 里加载不了（项目也没装 `fake-indexeddb`）。所以水合编排被拆到
 * `aggregate-hydrate.ts`（纯函数 + 依赖注入），这里注入假 loader 覆盖真实 Dexie 测不到的路径；
 * 「loader 内部到底怎么 `bulkGet`」由 `getSheetItemDetail` 的既有生产路径保证。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    collectSheetSongs,
    collectSheetSongsIssues,
    flattenSheetSongs,
    isAlbumMissing,
    isHydratedSong,
    MISSING_SHEET_MESSAGE,
    normalizeSheetIds,
    type SheetSongsLoader,
} from "../aggregate-hydrate";
import {
    AGGREGATE_PREFER_PLATFORMS,
    mergeAggregateMusicList,
} from "../aggregate-dedupe";

/** 造一首完整曲目（`musicStore` 行的形态） */
function fullSong(
    platform: string,
    id: string,
    overrides: Partial<{ title: string; artist: string; album: string; duration: number }> = {},
): IMusic.IMusicItem {
    return {
        platform,
        id,
        title: overrides.title ?? `歌 ${id}`,
        artist: overrides.artist ?? "歌手",
        album: overrides.album ?? "专辑",
        duration: overrides.duration ?? 200,
    } as IMusic.IMusicItem;
}

/** 造 thin ref（库里 `musicList` 的真实形态） */
function thinRef(platform: string, id: string) {
    return { platform, id } as IMusic.IMusicItem;
}

/** 造一个「歌单 id → 完整曲目」的假 loader */
function makeLoader(
    table: Record<string, IMusic.IMusicItem[]>,
    calls?: string[],
): SheetSongsLoader {
    return async (sheetId) => {
        calls?.push(sheetId);
        const songs = table[sheetId];
        if (songs === undefined) {
            throw new Error(`歌单不存在：${sheetId}`);
        }
        return songs;
    };
}

// ──────────────────────────────────────────────────────────────────────────
// 1. normalizeSheetIds
// ──────────────────────────────────────────────────────────────────────────

test("normalizeSheetIds：去重 + trim + 丢空 + 保留首次出现顺序", () => {
    assert.deepEqual(
        normalizeSheetIds(["b", " a ", "b", "", "   ", "a", "c"]),
        ["b", "a", "c"],
    );
    assert.deepEqual(normalizeSheetIds([]), []);
    assert.deepEqual(normalizeSheetIds(["  "]), []);
});

test("normalizeSheetIds：运行时脏值（非字符串/undefined）不炸", () => {
    const dirty = ["a", undefined, 42, null, "b"] as unknown as string[];
    assert.deepEqual(normalizeSheetIds(dirty), ["a", "b"]);
});

// ──────────────────────────────────────────────────────────────────────────
// 2. isHydratedSong —— 「非空 title」是水合成功的判据
// ──────────────────────────────────────────────────────────────────────────

test("isHydratedSong：有非空 title 才算水合成功", () => {
    assert.equal(isHydratedSong(fullSong("wy", "1")), true);
    assert.equal(isHydratedSong(thinRef("wy", "1")), false, "thin ref 没有 title");
    assert.equal(
        isHydratedSong({ platform: "wy", id: "1", title: "   " } as IMusic.IMusicItem),
        false,
        "纯空白 title 等同于没有",
    );
    assert.equal(isHydratedSong({ platform: "wy", id: "1" } as IMusic.IMusicItem), false);
    assert.equal(isHydratedSong(null), false);
    assert.equal(isHydratedSong(undefined), false);
});

// ──────────────────────────────────────────────────────────────────────────
// 3. collectSheetSongs：分组 / 保序 / 失败隔离
// ──────────────────────────────────────────────────────────────────────────

test("collectSheetSongs：按歌单分组返回完整曲目，且每条 title 非空", async () => {
    const groups = await collectSheetSongs(
        ["sheet-wy", "sheet-tx"],
        makeLoader({
            "sheet-wy": [fullSong("wy", "1"), fullSong("wy", "2")],
            "sheet-tx": [fullSong("tx", "9")],
        }),
    );

    assert.equal(groups.length, 2);
    assert.equal(groups[0].sheetId, "sheet-wy");
    assert.equal(groups[0].songs.length, 2);
    assert.equal(groups[1].sheetId, "sheet-tx");
    assert.equal(groups[1].songs.length, 1);

    const all = flattenSheetSongs(groups);
    assert.equal(all.length, 3);
    assert.ok(
        all.every((song) => typeof song.title === "string" && song.title.trim().length > 0),
        "水合后的每一条都必须有非空 title",
    );
    assert.ok(
        all.every((song) => Boolean(song.album) && typeof song.duration === "number"),
        "专辑与时长也必须在（丢专辑会让合并数从 582 掉到 665）",
    );
    assert.equal(groups[0].hydratedCount, 2);
    assert.equal(groups[1].hydratedCount, 1);
});

test("collectSheetSongs：歌单 id 重复时只加载一次", async () => {
    const calls: string[] = [];
    await collectSheetSongs(
        ["sheet-wy", " sheet-wy ", "sheet-wy"],
        makeLoader({ "sheet-wy": [fullSong("wy", "1")] }, calls),
    );
    assert.deepEqual(calls, ["sheet-wy"]);
});

test("collectSheetSongs：空歌单 → songs=[] 且不算失败", async () => {
    const groups = await collectSheetSongs(
        ["empty"],
        makeLoader({ empty: [] }),
    );
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].songs, []);
    assert.equal(groups[0].hydratedCount, 0);
    assert.equal(groups[0].error, undefined);
});

test("collectSheetSongs：单张失败不拖累其它张，并回调错误", async () => {
    const errored: Array<{ sheetId: string; message: string }> = [];
    const groups = await collectSheetSongs(
        ["a", "boom", "c"],
        makeLoader({
            a: [fullSong("wy", "1")],
            c: [fullSong("kg", "3")],
        }),
        (sheetId, error) => errored.push({ sheetId, message: error.message }),
    );

    assert.equal(groups.length, 3, "失败的那张也要有分组（便于上报）");
    assert.equal(groups[0].songs.length, 1);
    assert.equal(groups[1].sheetId, "boom");
    assert.deepEqual(groups[1].songs, [], "失败的那张曲目为空");
    assert.match(groups[1].error ?? "", /歌单不存在/);
    assert.equal(groups[2].songs.length, 1, "后面的歌单照常返回");

    assert.equal(errored.length, 1);
    assert.equal(errored[0].sheetId, "boom");
});

test("collectSheetSongs：loader 返回的 undefined 空洞被剔除（bulkGet 回收行）", async () => {
    const groups = await collectSheetSongs(
        ["a"],
        async () => [
            fullSong("wy", "1"),
            undefined as unknown as IMusic.IMusicItem,
            null as unknown as IMusic.IMusicItem,
            fullSong("wy", "2"),
        ],
    );
    assert.equal(groups[0].songs.length, 2);
    assert.equal(groups[0].hydratedCount, 2);
});

test("collectSheetSongs：loader 返回 thin refs → hydratedCount=0（水合守卫能识别）", async () => {
    // 反例：万一以后有人把 musicList 原样当 loader 输出，这里会立刻暴露。
    const groups = await collectSheetSongs(
        ["a"],
        async () => [thinRef("wy", "1"), thinRef("wy", "2")],
    );
    assert.equal(groups[0].songs.length, 2, "不静默丢弃（去重层会把它们当空身份保留）");
    assert.equal(groups[0].hydratedCount, 0);
});

// ──────────────────────────────────────────────────────────────────────────
// 3b. 缺专辑诊断（hydrated 抓不到的盲区）
// ──────────────────────────────────────────────────────────────────────────

test("isAlbumMissing：album 不存在 / 纯空白都算缺专辑", () => {
    assert.equal(isAlbumMissing(fullSong("wy", "1")), false);
    assert.equal(isAlbumMissing({ platform: "wy", id: "1", title: "歌" } as IMusic.IMusicItem), true);
    assert.equal(
        isAlbumMissing({ platform: "wy", id: "1", title: "歌", album: "  " } as IMusic.IMusicItem),
        true,
    );
    assert.equal(isAlbumMissing(null), true);
});

test("缺专辑：hydrated 仍为 true（盲区确实存在），由 albumMissingCount 单独暴露", async () => {
    // 这是 verify-aggregate-3 实测的 665 场景：曲目有歌名/歌手但没专辑。
    const groups = await collectSheetSongs(
        ["a"],
        async () => [
            { platform: "wy", id: "1", title: "晴天", artist: "周杰伦", duration: 269 } as IMusic.IMusicItem,
            { platform: "tx", id: "2", title: "晴天", artist: "周杰伦", duration: 269 } as IMusic.IMusicItem,
        ],
    );

    assert.equal(groups[0].hydratedCount, 2, "有 title → 算水合成功");
    assert.equal(groups[0].albumMissingCount, 2, "但专辑全缺，必须被单独统计");

    const result = mergeAggregateMusicList(flattenSheetSongs(groups));
    assert.equal(result.hydrated, true, "盲区：hydrated 抓不到缺专辑");
    assert.equal(result.unmergeable, 0);
    assert.equal(result.musicList.length, 1, "时长也相同 → 仍能合并（退化为时长兜底键）");
});

test("缺专辑：专辑全在时 albumMissingCount=0；部分缺时只数缺的那些", async () => {
    const all = await collectSheetSongs(
        ["a"],
        async () => [fullSong("wy", "1", { album: "E" }), fullSong("wy", "2", { album: "F" })],
    );
    assert.equal(all[0].albumMissingCount, 0);

    const partial = await collectSheetSongs(
        ["a"],
        async () => [
            fullSong("wy", "1", { album: "E" }),
            { platform: "wy", id: "2", title: "歌 2", artist: "歌手" } as IMusic.IMusicItem,
        ],
    );
    assert.equal(partial[0].albumMissingCount, 1);
    assert.equal(partial[0].hydratedCount, 2);
});

// ──────────────────────────────────────────────────────────────────────────
// 4. 端到端：水合 → 拼接 → 无界口径合并
// ──────────────────────────────────────────────────────────────────────────

test("端到端：两张歌单有 3 首跨平台同曲 → 合并成 1 首且来自 wy", async () => {
    // 同一首歌在三处出现：wy 歌单两条（同曲不同 id）+ tx 歌单一条
    const cover = { title: "晴天", artist: "周杰伦", album: "叶惠美", duration: 269 };
    const groups = await collectSheetSongs(
        ["sheet-wy", "sheet-tx"],
        makeLoader({
            "sheet-wy": [
                fullSong("wy", "wy-1", cover),
                fullSong("wy", "wy-2", cover),
                fullSong("wy", "wy-unique", { title: "夜曲", album: "十一月的萧邦" }),
            ],
            "sheet-tx": [fullSong("tx", "tx-1", cover)],
        }),
    );

    const result = mergeAggregateMusicList(flattenSheetSongs(groups), {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    assert.equal(result.total, 4, "输入 4 条");
    assert.equal(result.musicList.length, 2, "合并成 2 首（晴天 + 夜曲）");
    assert.equal(result.merged, 2);
    assert.equal(result.unmergeable, 0, "水合成功后不该有空身份");
    assert.equal(result.hydrated, true);

    const qingtian = result.musicList.find((song) => song.title === "晴天");
    assert.equal(qingtian?.platform, "wy", "同曲取代表项时优先 wy");
});

test("端到端：空壳输入（每个歌单都返回 thin refs）→ hydrated=false，去重等于没做", async () => {
    const groups = await collectSheetSongs(
        ["a", "b"],
        async (sheetId) => [thinRef("wy", `${sheetId}-1`), thinRef("tx", `${sheetId}-2`)],
    );

    const result = mergeAggregateMusicList(flattenSheetSongs(groups), {
        preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
    });

    assert.equal(result.total, 4);
    assert.equal(result.musicList.length, 4, "空身份不合并");
    assert.equal(result.hydrated, false, "必须报未水合（调用方据此打日志）");
});

test("flattenSheetSongs：保持各歌单顺序（wy 全部在 tx 之前）", async () => {
    const groups = await collectSheetSongs(
        ["sheet-wy", "sheet-tx"],
        makeLoader({
            "sheet-wy": [fullSong("wy", "1"), fullSong("wy", "2")],
            "sheet-tx": [fullSong("tx", "3")],
        }),
    );

    assert.deepEqual(
        flattenSheetSongs(groups).map((song) => `${song.platform}:${song.id}`),
        ["wy:1", "wy:2", "tx:3"],
    );
});

test("flattenSheetSongs：空数组 / undefined 输入不炸", () => {
    assert.deepEqual(flattenSheetSongs([]), []);
    assert.deepEqual(
        flattenSheetSongs(undefined as unknown as []),
        [],
    );
    assert.deepEqual(
        flattenSheetSongs([{ sheetId: "a", songs: [], hydratedCount: 0, albumMissingCount: 0 }]),
        [],
    );
});

// ──────────────────────────────────────────────────────────────────────────
// 8. 来源丢失（不能静默少数据）
// ──────────────────────────────────────────────────────────────────────────

test("⚠️ 歌单已删除 → 该组带 error（不能返回空数组冒充空歌单）", async () => {
    // 弹窗打开期间用户取消订阅了某个来源：聚合会少掉整张歌单，
    // 若不区分「空歌单」与「歌单被删」，用户只会看到数量变小、无法判断原因。
    const groups = await collectSheetSongs(
        ["alive", "deleted"],
        async (sheetId) => {
            if (sheetId === "deleted") {
                throw new Error(MISSING_SHEET_MESSAGE);
            }
            return [fullSong("wy", "1")];
        },
    );

    const issues = collectSheetSongsIssues(groups);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].sheetId, "deleted");
    assert.match(issues[0].error, /已被删除/);
    assert.equal(groups[0].error, undefined, "正常那张不能被标记");
});

test("空歌单 ≠ 丢失歌单：空歌单不产生 issue", async () => {
    const groups = await collectSheetSongs(["empty"], async () => []);
    assert.deepEqual(groups[0].songs, []);
    assert.deepEqual(collectSheetSongsIssues(groups), [], "空歌单不是失败");
});

test("collectSheetSongsIssues：全部成功 → 空数组；undefined 输入不炸", () => {
    assert.deepEqual(collectSheetSongsIssues([]), []);
    assert.deepEqual(collectSheetSongsIssues(undefined as unknown as []), []);
    assert.deepEqual(
        collectSheetSongsIssues([
            { sheetId: "a", songs: [], hydratedCount: 0, albumMissingCount: 0 },
        ]),
        [],
    );
});

test("collectSheetSongsIssues：多张失败按入参顺序返回", async () => {
    const groups = await collectSheetSongs(
        ["a", "b", "c"],
        async (sheetId) => {
            if (sheetId === "b" || sheetId === "c") {
                throw new Error(MISSING_SHEET_MESSAGE);
            }
            return [fullSong("wy", "1")];
        },
    );
    const issues = collectSheetSongsIssues(groups);
    assert.deepEqual(
        issues.map((item) => item.sheetId),
        ["b", "c"],
    );
});

test("thin refs 的第二个特征：albumMissingCount === songs.length", async () => {
    // 与 hydratedCount=0 一起，thin refs 场景可从两个维度被识别。
    const groups = await collectSheetSongs(
        ["a"],
        async () => [thinRef("wy", "1"), thinRef("wy", "2")],
    );
    assert.equal(groups[0].hydratedCount, 0);
    assert.equal(groups[0].albumMissingCount, groups[0].songs.length);
});

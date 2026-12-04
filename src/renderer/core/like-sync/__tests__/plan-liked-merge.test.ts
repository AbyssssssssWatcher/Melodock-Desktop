/**
 * @file __tests__/plan-liked-merge.test.ts
 * @description
 * 「平台『我喜欢』→ 本地『我喜欢』」合并计划（纯函数）的单测。
 *
 * ## 每条用例守的是哪一类事故
 *
 * 1. **只加不删**：`toAdd` 之外没有任何「要删」的输出 —— 这里没有直接断言，
 *    但所有「已存在」都进 `existing`（跳过），不会有别的分支把条目丢掉；
 * 2. **同一首歌每平台只留一条**：同平台同名同歌手（不同 id）→ 第二条**不再新增**；
 * 3. **跨平台重复只标记不删**：wy + tx 同一首歌 → 两条都新增，但第二条被标 `duplicates`；
 * 4. **一家失败不影响别家**：`needLogin` / `!available` / 抛异常 三种失败各自归类；
 * 5. **空结果与脏数据**：空数组 / 无身份条目 / 分页重叠 → 不 panic、不误判。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/plan-liked-merge.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { getNormKey } from "@shared/platform-adapter/main/normalize";

import {
    likedEntryKey,
    likedSongIdentityKey,
    markDuplicateEntries,
    planLikedMerge,
    type ILikedMergePlatformResult,
    type ILikedMergeSongLike,
} from "../plan-liked-merge";

/**
 * 造一首歌。
 *
 * @param platform 平台
 * @param id 平台内 id
 * @param title 歌名
 * @param artist 歌手
 * @returns 歌曲条目
 */
function song(platform: string, id: string, title: string, artist = "周杰伦"): ILikedMergeSongLike {
    return { platform, id, title, artist, album: "专辑" };
}

/**
 * 造一个成功拉取结果。
 *
 * @param platform 平台
 * @param songs 歌曲
 * @param options `whole`（默认 true）/ `total`
 * @returns 平台结果
 */
function ok(
    platform: string,
    songs: ILikedMergeSongLike[],
    options: { whole?: boolean; total?: number } = {},
): ILikedMergePlatformResult {
    return {
        platform,
        available: true,
        needLogin: false,
        whole: options.whole !== false,
        ...(typeof options.total === "number" ? { total: options.total } : {}),
        songs,
    };
}

/* ------------------------------------------------------------------ */
/* 1. 全新平台：本地为空 → 全量新增                                      */
/* ------------------------------------------------------------------ */

test("[plan] 全新平台全量新增：本地为空 → 全部进 toAdd，顺序 = 平台顺序 × 平台内顺序", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [ok("wy", [song("wy", "1", "晴天"), song("wy", "2", "稻香")]), ok("tx", [song("tx", "a", "夜曲")])],
    });

    assert.deepEqual(
        plan.toAdd.map((item) => likedEntryKey(item)),
        ["wy:1", "wy:2", "tx:a"],
    );
    assert.deepEqual(plan.existing, []);
    assert.deepEqual(plan.duplicates, []);
    assert.deepEqual(plan.failedPlatforms, []);
    assert.deepEqual(plan.partialPlatforms, []);
});

/* ------------------------------------------------------------------ */
/* 2. 部分重复                                                          */
/* ------------------------------------------------------------------ */

test("[plan] 部分重复：本地已有 1 首，平台 3 首 → 新增 2、跳过 1", () => {
    const plan = planLikedMerge({
        local: [song("wy", "1", "晴天")],
        platforms: [ok("wy", [song("wy", "1", "晴天"), song("wy", "2", "稻香"), song("wy", "3", "七里香")])],
    });

    assert.deepEqual(
        plan.toAdd.map((item) => item.id),
        ["2", "3"],
    );
    assert.deepEqual(
        plan.existing.map((item) => item.id),
        ["1"],
    );
    assert.deepEqual(plan.duplicates, []);
});

/* ------------------------------------------------------------------ */
/* 3. 全部已存在                                                        */
/* ------------------------------------------------------------------ */

test("[plan] 全部已存在：toAdd 为空、existing 全量", () => {
    const local = [song("wy", "1", "晴天"), song("tx", "a", "夜曲")];
    const plan = planLikedMerge({
        local,
        platforms: [ok("wy", [song("wy", "1", "晴天")]), ok("tx", [song("tx", "a", "夜曲")])],
    });

    assert.equal(plan.toAdd.length, 0);
    assert.deepEqual(
        plan.existing.map((item) => likedEntryKey(item)),
        ["wy:1", "tx:a"],
    );
});

/* ------------------------------------------------------------------ */
/* 4. 单家失败不影响别家                                                */
/* ------------------------------------------------------------------ */

test("[plan] 某平台未登录：只记 failedPlatforms，别家照常新增", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [
            { platform: "wy", available: true, needLogin: true, whole: false, songs: [] },
            ok("tx", [song("tx", "a", "夜曲")]),
        ],
    });

    assert.deepEqual(plan.failedPlatforms, [{ platform: "wy", reason: "not_logged_in" }]);
    assert.deepEqual(
        plan.toAdd.map((item) => item.id),
        ["a"],
    );
});

test("[plan] 某平台不支持（available:false）→ unsupported，且它的 songs 一条都不进计划", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [
            {
                platform: "qishui",
                available: false,
                needLogin: false,
                whole: false,
                // 防御：适配器违约时可能带着 songs 回来，这里也必须丢掉
                songs: [song("qishui", "9", "不该出现")],
            },
            ok("kg", [song("kg", "h1", "海阔天空", "Beyond")]),
        ],
    });

    assert.deepEqual(plan.failedPlatforms, [{ platform: "qishui", reason: "unsupported" }]);
    assert.deepEqual(
        plan.toAdd.map((item) => item.title),
        ["海阔天空"],
    );
});

test("[plan] 某平台拉取抛异常（error）→ failed + detail，别家不受影响", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [
            {
                platform: "bodian",
                available: false,
                needLogin: false,
                whole: false,
                error: "bridge timeout",
                songs: [],
            },
            ok("wy", [song("wy", "1", "晴天")]),
        ],
    });

    assert.deepEqual(plan.failedPlatforms, [
        { platform: "bodian", reason: "failed", detail: "bridge timeout" },
    ]);
    assert.equal(plan.toAdd.length, 1);
});

/* ------------------------------------------------------------------ */
/* 5. 空结果                                                            */
/* ------------------------------------------------------------------ */

test("[plan] 空结果：所有平台都读到空 → 四类全空（不是「全部失败」）", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [ok("wy", []), ok("tx", [])],
    });

    assert.deepEqual(plan, {
        toAdd: [],
        existing: [],
        duplicates: [],
        failedPlatforms: [],
        partialPlatforms: [],
    });
});

test("[plan] 入参为 undefined / null 也不抛异常", () => {
    const plan = planLikedMerge(
        {} as unknown as Parameters<typeof planLikedMerge>[0],
    );
    assert.deepEqual(plan.toAdd, []);
    assert.deepEqual(plan.failedPlatforms, []);
});

/* ------------------------------------------------------------------ */
/* 6. 跨平台同曲判重 / 不同曲不误判                                      */
/* ------------------------------------------------------------------ */

test("[plan] 跨平台同曲被判重复：wy + tx 同一首歌 → 两条都新增，第 2 条被标记", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [
            // 括号注记（Live）由 `getNormKey` 归一掉，与下面那条是同一首歌
            ok("wy", [song("wy", "1", "晴天 (Live)")]),
            ok("tx", [song("tx", "a", "晴天")]),
        ],
    });

    assert.equal(plan.toAdd.length, 2, "跨平台的两条都要新增（每个平台留它自己那条）");
    assert.equal(plan.duplicates.length, 1, "只标记第 2 条");
    assert.equal(likedEntryKey(plan.duplicates[0].song), "tx:a");
    assert.equal(plan.duplicates[0].copies, 2);
    assert.equal(plan.duplicates[0].identityKey, getNormKey("晴天", "周杰伦"));
});

test("[plan] 全角 / 大小写不同的同名同歌手也判为重复", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [ok("wy", [song("wy", "1", "ＳＵＮＮＹ")]), ok("tx", [song("tx", "a", "sunny")])],
    });

    assert.equal(plan.duplicates.length, 1);
    assert.equal(likedEntryKey(plan.duplicates[0].song), "tx:a");
});

test("[plan] 不同曲不误判：歌名或歌手不同 → 没有重复标记", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [
            ok("wy", [song("wy", "1", "晴天", "周杰伦")]),
            ok("tx", [song("tx", "a", "晴天", "张学友")]),
            ok("kg", [song("kg", "h1", "七里香", "周杰伦")]),
        ],
    });

    assert.equal(plan.toAdd.length, 3);
    assert.equal(plan.duplicates.length, 0, "同名不同歌手 / 同歌手不同歌名都不是同一首歌");
});

/* ------------------------------------------------------------------ */
/* 7. 「同一首歌每平台只留一条」                                        */
/* ------------------------------------------------------------------ */

test("[plan] 同一平台同名同歌手不同 id → 第二条进 existing（每平台只留一条）", () => {
    const plan = planLikedMerge({
        local: [song("wy", "1", "晴天")],
        platforms: [ok("wy", [song("wy", "2", "晴天")])],
    });

    assert.deepEqual(plan.toAdd, [], "同一平台同一首歌不再新增第二条");
    assert.deepEqual(
        plan.existing.map((item) => item.id),
        ["2"],
    );
    assert.equal(plan.duplicates.length, 0, "被跳过的新条目不该再出现在重复清单里");
});

test("[plan] 平台分页重叠：同一 platform:id 返回两次 → 只算一次，且不产生重复标记", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [ok("wy", [song("wy", "1", "晴天"), song("wy", "1", "晴天")])],
    });

    assert.equal(plan.toAdd.length, 1);
    assert.equal(plan.existing.length, 0, "同一行重复返回不是「已存在」，是脏输入");
    assert.equal(plan.duplicates.length, 0);
});

/* ------------------------------------------------------------------ */
/* 8. 无身份 / 部分读取                                                  */
/* ------------------------------------------------------------------ */

test("[plan] 无身份条目（歌名归一后为空）不参与判重", () => {
    const blanks: ILikedMergeSongLike[] = [
        { platform: "wy", id: "x1", title: "", artist: "" },
        { platform: "tx", id: "x2", title: "  ", artist: "" },
        // 整串都是括号的「歌名」会被归一成空串 —— 此时歌手有值也不算身份，
        // 否则「同一个歌手的所有这类歌」会被判成同一首（凭空判重）
        { platform: "kg", id: "x3", title: "【Live】", artist: "周杰伦" },
        { platform: "kg", id: "x4", title: "(Instrumental)", artist: "周杰伦" },
    ];
    const plan = planLikedMerge({ local: blanks, platforms: [] });

    assert.equal(plan.duplicates.length, 0, "两条都「什么都不知道」，不能判成重复");
    assert.equal(likedSongIdentityKey(blanks[0]), "");
    assert.equal(likedSongIdentityKey(blanks[2]), "");
    assert.equal(likedSongIdentityKey(blanks[3]), "");
});

test("[plan] whole:false → partialPlatforms 记 got/total，但条目照常合并", () => {
    const plan = planLikedMerge({
        local: [],
        platforms: [ok("kg", [song("kg", "h1", "海阔天空", "Beyond")], { whole: false, total: 1200 })],
    });

    assert.deepEqual(plan.partialPlatforms, [{ platform: "kg", got: 1, total: 1200 }]);
    assert.equal(plan.toAdd.length, 1);
    assert.deepEqual(plan.failedPlatforms, [], "部分读取不是失败");
});

/* ------------------------------------------------------------------ */
/* 9. 纯函数 / 标记函数                                                  */
/* ------------------------------------------------------------------ */

test("[plan] 无副作用：不修改入参数组与条目", () => {
    const local = [song("wy", "1", "晴天")];
    const incoming = [song("wy", "2", "稻香")];
    const localSnapshot = JSON.stringify(local);
    const incomingSnapshot = JSON.stringify(incoming);

    planLikedMerge({ local, platforms: [ok("wy", incoming)] });

    assert.equal(JSON.stringify(local), localSnapshot);
    assert.equal(JSON.stringify(incoming), incomingSnapshot);
    assert.equal(local.length, 1);
});

test("[markDuplicateEntries] 第 1 条保留、其余标记，引用不变，按入参顺序输出", () => {
    const first = song("wy", "1", "晴天");
    const second = song("tx", "a", "晴天");
    const third = song("kg", "h1", "晴天");
    const other = song("wy", "9", "稻香");

    const marked = markDuplicateEntries([first, other, second, third]);

    assert.deepEqual(
        marked.map((entry) => entry.key),
        ["tx:a", "kg:h1"],
    );
    assert.equal(marked[0].song, second, "返回的是入参里的同一个对象引用");
    assert.equal(marked[0].copies, 3);
    assert.equal(marked[0].identityKey, getNormKey("晴天", "周杰伦"));
});

test("[markDuplicateEntries] 全空 / 单条 → 没有标记", () => {
    assert.deepEqual(markDuplicateEntries([]), []);
    assert.deepEqual(markDuplicateEntries([song("wy", "1", "晴天")]), []);
    assert.deepEqual(markDuplicateEntries(null), []);
});
/**
 * @file __tests__/group-liked-duplicates.test.ts
 * @description
 * 「清理重复项」弹窗的分组纯函数（`groupLikedDuplicates`）单测。
 *
 * ## 每条用例守的是哪一类事故
 *
 * 1. **同一首歌跨 2 个平台 → 2 行**：不能只列「多出来的那条」，否则用户永远删不掉先出现那条；
 * 2. **跨 3 个平台 → 3 行**：行数 = 条目数，不做任何「每平台只留一行」的二次合并；
 * 3. **不同歌不合并**：分组键必须真的区分歌名 / 歌手；
 * 4. **空 / 脏输入 → 空数组**：弹窗走空态，不能崩；
 * 5. **与 `markDuplicateEntries` 口径一致**：角标计数与弹窗行数对不上，
 *    用户就会照着「3 首重复」去找只含 2 行的清单；
 * 6. **无身份条目不参与**：歌名归一后为空（`(Live)` / `【晴天】`）时不能凭空判成同一首歌。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/group-liked-duplicates.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { markDuplicateEntries } from "../plan-liked-merge";
import {
    countLikedDuplicates,
    groupLikedDuplicates,
    type ILikedDuplicateGroup,
} from "../group-liked-duplicates";

/**
 * 造一首歌。
 *
 * @param platform 平台 key
 * @param id 平台内 id
 * @param title 歌名
 * @param artist 歌手
 * @returns 条目
 */
function song(platform: string, id: string, title: string, artist = "周杰伦") {
    return { platform, id, title, artist, album: "专辑" };
}

/**
 * 把分组简化成 `平台:行数` 的字符串，便于断言。
 *
 * @param groups 分组
 * @returns 摘要
 */
function signature(groups: ILikedDuplicateGroup[]): string[] {
    return groups.map((group) => `${group.identityKey}=${group.rows.length}`);
}

/* ------------------------------------------------------------------ */
/* 1. 同曲 2 平台 → 1 组 2 行                                           */
/* ------------------------------------------------------------------ */

test("[group] 同一首歌在 2 个平台 → 1 组 2 行（保留行也在清单里）", () => {
    const groups = groupLikedDuplicates([
        song("wy", "1", "晴天"),
        song("tx", "a", "晴天"),
        song("wy", "2", "稻香"),
    ]);

    assert.equal(groups.length, 1);
    assert.equal(groups[0].rows.length, 2);
    assert.deepEqual(groups[0].platforms, ["wy", "tx"]);
    // 顺序 = 入参顺序：先 wy 后 tx
    assert.deepEqual(
        groups[0].rows.map((row) => row.key),
        ["wy:1", "tx:a"],
    );
    // 组标题取第一条的原始歌名 / 歌手
    assert.equal(groups[0].title, "晴天");
    assert.equal(groups[0].artist, "周杰伦");
    // 「多余条数」= 行数 - 1
    assert.equal(countLikedDuplicates(groups), 1);
});

/* ------------------------------------------------------------------ */
/* 2. 同曲 3 平台 → 1 组 3 行                                           */
/* ------------------------------------------------------------------ */

test("[group] 同一首歌在 3 个平台 → 1 组 3 行（不去重成 2 行）", () => {
    const items = [
        song("wy", "1", "夜曲"),
        song("tx", "b", "夜曲"),
        song("kg", "9", "夜曲"),
        song("bodian", "x", "无关歌曲"),
    ];
    const groups = groupLikedDuplicates(items);

    assert.equal(groups.length, 1);
    assert.equal(groups[0].rows.length, 3);
    assert.deepEqual(groups[0].platforms, ["wy", "tx", "kg"]);
    assert.deepEqual(
        groups[0].rows.map((row) => row.key),
        ["wy:1", "tx:b", "kg:9"],
    );
    assert.equal(countLikedDuplicates(groups), 2);
});

/* ------------------------------------------------------------------ */
/* 3. 不同曲不合并                                                      */
/* ------------------------------------------------------------------ */

test("[group] 不同歌 / 同名不同歌手 → 不分组", () => {
    const groups = groupLikedDuplicates([
        song("wy", "1", "晴天", "周杰伦"),
        song("tx", "a", "晴天", "别人翻唱"),
        song("wy", "2", "稻香", "周杰伦"),
        song("tx", "b", "七里香", "周杰伦"),
    ]);

    assert.deepEqual(groups, []);
    assert.equal(countLikedDuplicates(groups), 0);
});

/* ------------------------------------------------------------------ */
/* 4. 空 / 脏输入 → 空数组                                               */
/* ------------------------------------------------------------------ */

test("[group] 空数组 / null / undefined / 全脏值 → 空数组（弹窗走空态）", () => {
    assert.deepEqual(groupLikedDuplicates([]), []);
    assert.deepEqual(groupLikedDuplicates(null), []);
    assert.deepEqual(groupLikedDuplicates(undefined), []);
    assert.deepEqual(
        groupLikedDuplicates([null as never, undefined as never, 0 as never]),
        [],
    );
    assert.equal(countLikedDuplicates([]), 0);
    assert.equal(countLikedDuplicates(null), 0);
});

/* ------------------------------------------------------------------ */
/* 5. 与 markDuplicateEntries 口径一致（最容易被改坏的契约）             */
/* ------------------------------------------------------------------ */

test("[group] 计数与分组键和 markDuplicateEntries 完全一致", () => {
    const items = [
        song("wy", "1", "晴天"),
        song("wy", "1b", "晴天"), // 同平台两条同曲（单曲版 / 专辑版）
        song("tx", "a", "晴天"),
        song("kg", "k", "晴 天 (Live)"), // 归一后与「晴天」同曲
        song("wy", "2", "稻香"),
        song("tx", "b", "七里香", "周杰伦"),
        song("tx", "c", "七里香", "周杰伦"), // 跨平台外的同平台重复
    ];
    const groups = groupLikedDuplicates(items);
    const marked = markDuplicateEntries(items);

    // 计数一致：「x 首可能重复」与弹窗里的多余条数必须是同一个数
    assert.equal(countLikedDuplicates(groups), marked.length);
    // 分组集合一致：被标记过的每一个身份键，必须能在分组里找到
    const groupKeys = new Set(groups.map((group) => group.identityKey));
    for (const entry of marked) {
        assert.equal(groupKeys.has(entry.identityKey), true);
    }
    // 每个被标记的条目都在对应分组的行里（引用一致）
    for (const entry of marked) {
        const group = groups.find((item) => item.identityKey === entry.identityKey);
        assert.ok(group);
        assert.equal(group!.rows.some((row) => row.song === entry.song), true);
    }
});

test("[group] 同平台两条同一首歌 → 2 行（同一首歌每平台只留一条的清理入口）", () => {
    const groups = groupLikedDuplicates([
        song("wy", "1", "晴天"),
        song("wy", "1b", "晴天"),
    ]);

    assert.equal(groups.length, 1);
    assert.equal(groups[0].rows.length, 2);
    assert.deepEqual(groups[0].platforms, ["wy"]);
});

/* ------------------------------------------------------------------ */
/* 6. 无身份条目不参与分组                                               */
/* ------------------------------------------------------------------ */

test("[group] 歌名归一后为空（纯括号 / 纯噪音词）→ 不参与分组，不凭空判重", () => {
    const groups = groupLikedDuplicates([
        song("wy", "1", "(Live)"),
        song("tx", "a", "(Live)"),
        song("kg", "k", "【晴天】"),
        song("qishui", "q", "【晴天】"),
    ]);

    assert.deepEqual(groups, []);
    // 与 markDuplicateEntries 同样一条都不标
    assert.equal(markDuplicateEntries([
        song("wy", "1", "(Live)"),
        song("tx", "a", "(Live)"),
    ]).length, 0);
});

/* ------------------------------------------------------------------ */
/* 7. 组间顺序 = 首次出现顺序                                            */
/* ------------------------------------------------------------------ */

test("[group] 多组时组间顺序 = 首次出现顺序，组内顺序 = 入参顺序", () => {
    const groups = groupLikedDuplicates([
        song("wy", "1", "晴天"),
        song("wy", "2", "稻香"),
        song("tx", "a", "晴天"),
        song("tx", "b", "稻香"),
        song("kg", "k", "晴天"),
    ]);

    assert.deepEqual(
        groups.map((group) => `${group.title}:${group.rows.length}`),
        ["晴天:3", "稻香:2"],
    );
    assert.deepEqual(signature(groups), ["晴天|周杰伦=3", "稻香|周杰伦=2"]);
});
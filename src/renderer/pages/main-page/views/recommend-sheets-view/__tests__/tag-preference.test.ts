/**
 * @file 歌单漫游：默认分类的挑选规则
 * @description
 * 这里锁的是一个**平台数据侧的事实**：分类里存在「点了什么都没有」的标签，
 * 而且它可能正好排在第一组第一项（酷我「专区 → 经典老歌专区」total=0）。
 * 如果默认落在它上面，用户一进页面就是空列表，会以为功能坏了。
 *
 * 所以默认分类必须按**名字偏好**挑（`DEFAULT_TAG_NAMES`），而不是「第一个组第一个标签」。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { flattenTagIds, pickDefaultTagId } from "../tag-preference";

/** 造一组贴近酷我真实结构的分类（第一组第一个标签是空分类） */
const groups = [
    {
        id: "zone",
        name: "专区",
        tags: [
            { id: "211", name: "经典老歌专区" },
            { id: "13", name: "轻音乐" },
        ],
    },
    {
        id: "genre",
        name: "曲风流派",
        tags: [
            { id: "393", name: "流行" },
            { id: "127", name: "古风" },
        ],
    },
    {
        id: "lang",
        name: "语言",
        tags: [{ id: "37", name: "华语" }],
    },
];

test("1. 酷我：命中名字偏好「流行」，不会落到第一组的空标签上", () => {
    assert.equal(pickDefaultTagId(groups), "393");
});

test("2. 没有「流行」时按偏好顺序退到「华语」", () => {
    assert.equal(pickDefaultTagId([groups[0], groups[2]]), "37");
});

test("3. 网易云：偏好第一个是「全部」，命中即返回", () => {
    const wyGroups = [
        { id: "all", name: "全部", tags: [{ id: "全部", name: "全部" }] },
        ...groups,
    ];
    assert.equal(pickDefaultTagId(wyGroups), "全部");
});

test("4. 酷狗：只有一个伪标签「推荐歌单」，靠「推荐」这个词命中", () => {
    // 注意 "推荐歌单" 与偏好里的 "推荐" 不是严格相等 —— 这条用例用来锁「命中不了就回落第一个」
    const kgGroups = [
        { id: "recommend", name: "推荐", tags: [{ id: "recommend", name: "推荐歌单" }] },
    ];
    assert.equal(pickDefaultTagId(kgGroups), "recommend");
});

test("5. 一个偏好都没命中时回落到第一个标签（不是返回空串）", () => {
    assert.equal(
        pickDefaultTagId([{ id: "x", name: "其它", tags: [{ id: "9", name: "冷门" }] }]),
        "9",
    );
});

test("6. 完全没有标签时返回空串（调用方据此显示「暂无分类」）", () => {
    assert.equal(pickDefaultTagId([]), "");
    assert.equal(pickDefaultTagId([{ id: "x", name: "空组", tags: [] }]), "");
});

test("7. 扁平化保持「界面阅读顺序」，用于首屏跳过空分类", () => {
    assert.deepEqual(flattenTagIds(groups), ["211", "13", "393", "127", "37"]);
});

test("8. 扁平化按 id 去重（同一标签出现在多个分组只试一次）", () => {
    const duplicated = [
        { id: "a", name: "A", tags: [{ id: "1", name: "同名" }] },
        { id: "b", name: "B", tags: [{ id: "1", name: "同名" }, { id: "2", name: "另一个" }] },
    ];
    assert.deepEqual(flattenTagIds(duplicated), ["1", "2"]);
});

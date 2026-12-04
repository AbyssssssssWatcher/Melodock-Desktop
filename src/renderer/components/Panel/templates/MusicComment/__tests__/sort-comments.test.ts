/**
 * @file 评论页内排序单测
 * @description
 * 运行：`npx tsx --test src/renderer/components/Panel/templates/MusicComment/__tests__/sort-comments.test.ts`
 *
 * 网易云 / 酷我的评论接口没有排序参数（实测 `sortType` 被忽略），
 * 所以「最热 / 最新」的排序语义必须由这层保证 —— 否则切换按钮是装饰。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { sortComments } from "../sort-comments";
import type { IRemoteComment } from "@shared/platform-adapter/main/types";

/**
 * 造一条评论。
 *
 * @param id 评论 id
 * @param like 点赞数
 * @param createAt 时间戳（秒）
 * @returns 评论
 */
function makeComment(id: string, like?: number, createAt?: number): IRemoteComment {
    return { id, nickName: id, comment: id, like, createAt };
}

test("[C1] hot：按点赞降序，缺 like 视为 0", () => {
    const list = [
        makeComment("a", 10),
        makeComment("b", undefined),
        makeComment("c", 99),
    ];
    assert.deepEqual(
        sortComments(list, "hot").map((item) => item.id),
        ["c", "a", "b"],
    );
});

test("[C2] time：按时间降序，缺 createAt 视为最旧", () => {
    const list = [
        makeComment("a", 100, 1000),
        makeComment("b", 1, 3000),
        makeComment("c", 5, undefined),
    ];
    assert.deepEqual(
        sortComments(list, "time").map((item) => item.id),
        ["b", "a", "c"],
    );
});

test("[C3] 不修改入参（state 里的旧数组不能被就地改序）", () => {
    const list = [makeComment("a", 1), makeComment("b", 9)];
    const sorted = sortComments(list, "hot");
    assert.deepEqual(list.map((item) => item.id), ["a", "b"]);
    assert.deepEqual(sorted.map((item) => item.id), ["b", "a"]);
});

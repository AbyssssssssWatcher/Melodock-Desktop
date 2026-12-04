/**
 * @file renderer/core/radio-list/__tests__/explore-categories.test.ts
 * @description
 * 汽水「探索」分类与下滑追加的纯逻辑单测。
 *
 * 运行：`npx tsx --test src/renderer/core/radio-list/__tests__/explore-categories.test.ts`
 *
 * 守住三件事：
 * 1. 分类数 = 接口真实可用的维度数（默认流 + `preference` 的 fresh / familiar，
 *    共 3 个；**不补假 tab**）；
 * 2. `feed{queue:'explore'}` 没有 offset，下滑追加按 `platform:id` 去重；
 * 3. 空批 / 全重复 / 达到上限都判「到底」，页面不会无限打请求。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteSong } from "@shared/platform-adapter/main/types";
import {
    EXPLORE_MAX_SONGS,
    EXPLORE_PAGE_SIZE,
    QISHUI_EXPLORE_CATEGORIES,
    appendExploreSongs,
    exploreSongIdentity,
    findExploreCategory,
} from "../explore-categories";

/** 造一首统一歌曲结构（只有去重关心的字段） */
function song(id: string, platform = "qishui"): IRemoteSong {
    return {
        platform,
        id,
        title: `歌${id}`,
        artist: "测试歌手",
        duration: 200,
    } as unknown as IRemoteSong;
}

test("[explore] 分类来自真实参数：默认流 + preference 的 fresh / familiar，共 3 个", () => {
    assert.equal(QISHUI_EXPLORE_CATEGORIES.length, 3, "只有接口能兑现的分类，不补假 tab");
    assert.deepEqual(
        QISHUI_EXPLORE_CATEGORIES.map((item) => [item.key, item.preference]),
        [
            ["default", null],
            ["fresh", "fresh"],
            ["familiar", "familiar"],
        ],
        "key → feed_preference.preference_mode 的映射（null = 不传，走默认流）",
    );
    assert.equal(EXPLORE_PAGE_SIZE, 20);
});

test("[explore] 未知分类 key 回落到默认分类（不产生空状态）", () => {
    assert.equal(findExploreCategory("fresh").key, "fresh");
    assert.equal(findExploreCategory("familiar").preference, "familiar");
    assert.equal(findExploreCategory("不存在").key, "default");
    assert.equal(findExploreCategory(null).key, "default");
    assert.equal(findExploreCategory(undefined).preference, null);
});

test("[explore] 下滑追加：跨批次按 platform:id 去重，只统计真正新增", () => {
    const first = [song("1"), song("2")];
    const second = [song("2"), song("3"), song("1"), song("4")];
    const result = appendExploreSongs(first, second);

    assert.deepEqual(
        result.songs.map((item) => item.id),
        ["1", "2", "3", "4"],
        "重复的 2 / 1 不重复进列表，顺序保持「先到先得」",
    );
    assert.equal(result.added, 2);
    assert.equal(result.exhausted, false);
    assert.notEqual(result.songs, first, "返回新引用（React 状态更新依赖引用变化）");
});

test("[explore] 同 id 不同平台不算重复", () => {
    const result = appendExploreSongs([song("1", "qishui")], [song("1", "wy")]);
    assert.equal(result.added, 1);
    assert.deepEqual(result.songs.map(exploreSongIdentity), ["qishui:1", "wy:1"]);
});

test("[explore] 到底判定：空批 / 全重复 / 达到上限", () => {
    assert.deepEqual(appendExploreSongs([], []), { songs: [], added: 0, exhausted: true }, "空批 = 到底");
    assert.equal(appendExploreSongs([], null).exhausted, true, "拿不到批（null）= 到底，不空转");

    const repeated = appendExploreSongs([song("1")], [song("1")]);
    assert.equal(repeated.added, 0);
    assert.equal(repeated.exhausted, true, "整批都是重复 = 流在原地打转，停止请求");

    const capped = appendExploreSongs([song("1"), song("2")], [song("3"), song("4")], 3);
    assert.deepEqual(capped.songs.map((item) => item.id), ["1", "2", "3"]);
    assert.equal(capped.added, 1);
    assert.equal(capped.exhausted, true, "达到上限即停（页面不因无限流撑爆 DOM）");
    assert.equal(EXPLORE_MAX_SONGS, 300);
});

test("[explore] 脏数据不占位（缺 platform / 缺 id 的条目不会被当成同一首）", () => {
    const result = appendExploreSongs([], [{ title: "无 id" } as unknown as IRemoteSong, song("7")]);
    assert.deepEqual(result.songs.map((item) => item.id), ["7"]);
    assert.equal(result.added, 1, "缺 id 的条目丢弃，不与其他缺 id 条目合并成一堆空格");
});
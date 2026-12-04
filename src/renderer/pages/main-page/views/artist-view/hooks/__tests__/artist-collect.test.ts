/**
 * @file artist-view · 收藏口径与多选单测
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/artist-view/hooks/__tests__/artist-collect.test.ts`
 *
 * 收藏的落库动作（建歌单 / 加歌 / 失败提示 / 弹层关闭）都在公共弹层
 * `AddMusicToSheet` 里，不在这一页 —— 所以这里只测页面**交出哪几首歌**：
 *
 * 1. 口径：只收当前分区里已经加载出来的那些；
 * 2. 去重：`platform:id`，与 `MusicList` 的多选 key 完全一致；
 * 3. 多选：按列表顺序取，不按点击顺序（否则歌单里的顺序是反的）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteSong } from "@shared/platform-adapter/main/types";
import { RequestStateCode } from "@/common/constant";
import {
    collectableSongs,
    pickSelectedSongs,
    resolveSectionSongs,
} from "../artist-collect";
import type { IArtistSectionView } from "../artist-sections";

/**
 * 造一首歌。
 *
 * @param id 歌曲 id
 * @param platform 平台
 * @returns 最小可用的 `IRemoteSong`
 */
function song(id: string, platform: "tx" | "kw" = "tx"): IRemoteSong {
    return {
        platform,
        id,
        title: `歌曲 ${id}`,
        artist: "周杰伦",
        duration: 200,
    } as IRemoteSong;
}

/**
 * 造一个视图模型（只填本文件用到的字段）。
 *
 * @param hotSongs 热门分区的歌
 * @param allSongs 全部歌曲分区的歌
 * @returns 视图模型
 */
function view(hotSongs: IRemoteSong[], allSongs: IRemoteSong[]): IArtistSectionView {
    return {
        detail: null,
        hot: { songs: hotSongs, state: RequestStateCode.FINISHED },
        all: { songs: allSongs, state: RequestStateCode.FINISHED, hasMore: false },
        albums: { list: [], state: RequestStateCode.FINISHED },
    };
}

test("收藏口径：只收当前分区里已加载的歌", () => {
    const target = view([song("t1"), song("t2")], [song("t1"), song("t2"), song("t3")]);

    assert.deepEqual(
        resolveSectionSongs(target, "hot").map((item) => item.id),
        ["t1", "t2"],
    );
    assert.deepEqual(
        resolveSectionSongs(target, "all").map((item) => item.id),
        ["t1", "t2", "t3"],
    );
    // 专辑分区没有歌曲列表 —— 页面会把收藏按钮禁掉，不能偷偷换一份歌去收
    assert.deepEqual(resolveSectionSongs(target, "albums"), []);
});

test("收藏口径：按 platform:id 去重，没有 id 的条目直接丢", () => {
    const list = collectableSongs([
        song("t1"),
        song("t1"),
        song("t1", "kw"),
        { ...song("t2"), id: "" },
        null as unknown as IRemoteSong,
    ]);

    assert.deepEqual(
        list.map((item) => `${item.platform}:${item.id}`),
        ["tx:t1", "kw:t1"],
        "同 id 不同平台是两首歌；空 id 进库之后删不掉，必须拦掉",
    );
});

test("收藏口径：空输入 / null 不会炸，返回空数组", () => {
    assert.deepEqual(collectableSongs([]), []);
    assert.deepEqual(collectableSongs(null), []);
    assert.deepEqual(collectableSongs(undefined), []);
    assert.deepEqual(pickSelectedSongs([], new Set()), []);
    assert.deepEqual(pickSelectedSongs(null, new Set(["tx:t1"])), []);
});

test("多选：按列表顺序取歌，不按点击顺序", () => {
    const songs = [song("t1"), song("t2"), song("t3"), song("t4")];
    // 用户先点了第 3 行，再点第 1 行
    const selected = new Set(["tx:t3", "tx:t1"]);

    assert.deepEqual(
        pickSelectedSongs(songs, selected).map((item) => item.id),
        ["t1", "t3"],
        "歌单里的顺序应与列表一致",
    );
    assert.deepEqual(pickSelectedSongs(songs, new Set()), []);
    // 选中的 key 里有当前列表没有的（翻页前选的）→ 只取交集
    assert.equal(pickSelectedSongs(songs, new Set(["tx:t9"])).length, 0);
});

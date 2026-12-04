/**
 * @file 专辑页「批量管理」选中逻辑单测（纯离线）
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/album-view/hooks/__tests__/album-actions.test.ts`
 * （`npm test` 会串行跑全仓的 `*.test.ts`，这里不用单独记）
 *
 * 覆盖的三个点，都是「在真机上看不出来但一定会坑用户」的：
 * 1. **选中 key 口径**：必须和 `MusicList` 的 `platform:id` 一致，否则全选点了没反应；
 * 2. **选中歌曲的顺序**：必须是专辑曲序，而不是用户乱点的顺序；
 * 3. **全选/取消全选**：空列表、残留 key、部分选中三种边界都要对。
 *
 * 「收藏」的落库口径已交给 `AddMusicToSheet` 弹层，页面侧没有可测的纯逻辑
 * （曾经测过歌单重名推导与确认文案，收藏改弹层后那些函数已删除，用例同步删除）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildSelectionKeys,
    getSongSelectionKey,
    isAllSelected,
    resolveSelectedSongs,
    toggleSelectAll,
} from "../album-actions";

/**
 * 造一首歌。
 *
 * @param id 歌曲 id
 * @param patch 需要覆盖的字段
 * @returns 歌曲对象
 */
function makeSong(
    id: string,
    patch: Partial<IMusic.IMusicItem> = {},
): IMusic.IMusicItem {
    return {
        platform: "wy",
        id,
        title: `歌名-${id}`,
        artist: "周杰伦",
        album: "叶惠美",
        ...patch,
    };
}

/** 一张三首歌的专辑（顺序就是曲序，测试里反复用它） */
const albumSongs: IMusic.IMusicItem[] = [
    makeSong("185809"),
    makeSong("185811"),
    makeSong("185813"),
];

test("getSongSelectionKey: 口径是 platform:id，与 MusicList 保持一致", () => {
    assert.equal(getSongSelectionKey(makeSong("185809")), "wy:185809");
    assert.equal(
        getSongSelectionKey(makeSong("9", { platform: "tx" })),
        "tx:9",
    );
    // 同一首歌在不同平台必须是两个不同的 key（否则跨平台专辑会互相串选）
    assert.notEqual(
        getSongSelectionKey(makeSong("1", { platform: "wy" })),
        getSongSelectionKey(makeSong("1", { platform: "tx" })),
    );
});

test("buildSelectionKeys: 全选 = 全部 key，残缺行被跳过", () => {
    const keys = buildSelectionKeys([
        makeSong("1"),
        // 早期导入 / 本地音乐可能有没有 platform 的脏数据
        { title: "无身份", artist: "未知" } as IMusic.IMusicItem,
        makeSong("2", { platform: "tx" }),
    ]);

    assert.deepEqual(Array.from(keys).sort(), ["tx:2", "wy:1"]);
    assert.equal(buildSelectionKeys([]).size, 0);
});

test("resolveSelectedSongs: 按专辑曲序返回，而不是用户点击顺序", () => {
    // 先点第 3 首，再点第 1 首
    const selectedKeys = new Set(["wy:185813", "wy:185809"]);
    const result = resolveSelectedSongs(albumSongs, selectedKeys);

    assert.deepEqual(
        result.map((song) => song.id),
        ["185809", "185813"],
    );
});

test("resolveSelectedSongs: 空选中 / 残留 key 都不会崩", () => {
    assert.deepEqual(resolveSelectedSongs(albumSongs, new Set()), []);
    // 选中集合里混进了不属于这张专辑的 key：只认本专辑的
    assert.deepEqual(
        resolveSelectedSongs(albumSongs, new Set(["wy:999999"])),
        [],
    );
});

test("isAllSelected / toggleSelectAll: 空列表恒 false，全选后再切回空", () => {
    assert.equal(isAllSelected([], new Set()), false);

    const firstClick = toggleSelectAll(albumSongs, new Set());
    assert.equal(firstClick.size, 3);
    assert.equal(isAllSelected(albumSongs, firstClick), true);

    // 已经全选，再点就是取消全选
    const secondClick = toggleSelectAll(albumSongs, firstClick);
    assert.equal(secondClick.size, 0);

    // 只选了一部分：再点是补齐，不是清空
    const partial = new Set(["wy:185809"]);
    assert.equal(isAllSelected(albumSongs, partial), false);
    assert.equal(toggleSelectAll(albumSongs, partial).size, 3);
});

test("isAllSelected: 选中集合里多出别的 key 不影响全选判定", () => {
    const keys = new Set(["wy:185809", "wy:185811", "wy:185813", "tx:abc"]);
    assert.equal(isAllSelected(albumSongs, keys), true);
});

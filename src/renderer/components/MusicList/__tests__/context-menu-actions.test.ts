/**
 * @file components/MusicList/__tests__/context-menu-actions.test.ts
 * @description 歌曲右键菜单「复制歌曲名 / 作者 / 专辑」纯推导单测。
 * 运行：`npx tsx --test src/renderer/components/MusicList/__tests__/context-menu-actions.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    ALBUM_DETAIL_PLATFORMS,
    resolveAlbumMenuTarget,
    resolveSongCopyTitle,
} from "../context-menu-actions";

test("复制歌曲名：去掉首尾空白", () => {
    assert.equal(resolveSongCopyTitle({ title: "  晴天  " }), "晴天");
});

test("复制歌曲名：缺 title / 空 title → 空串", () => {
    assert.equal(resolveSongCopyTitle({}), "");
    assert.equal(resolveSongCopyTitle({ title: "   " }), "");
    assert.equal(resolveSongCopyTitle(null), "");
    assert.equal(resolveSongCopyTitle(undefined), "");
});

test("专辑目标：有 albumId 且平台可打开详情页 → 可跳转", () => {
    const target = resolveAlbumMenuTarget({
        platform: "wy",
        album: "叶惠美",
        albumId: "12345",
        artwork: "https://example.com/a.jpg",
    });
    assert.deepEqual(target, {
        platform: "wy",
        id: "12345",
        title: "叶惠美",
        artwork: "https://example.com/a.jpg",
    });
});

test("专辑目标：缺 albumId → null（不跳空页）", () => {
    assert.equal(resolveAlbumMenuTarget({ platform: "wy", album: "x" }), null);
    assert.equal(
        resolveAlbumMenuTarget({ platform: "wy", album: "x", albumId: "   " }),
        null,
    );
});

test("专辑目标：平台没有 getAlbumDetail（kg）→ null", () => {
    assert.equal(
        resolveAlbumMenuTarget({ platform: "kg", album: "x", albumId: "1" }),
        null,
    );
    assert.equal(
        resolveAlbumMenuTarget({ platform: "nope", album: "x", albumId: "1" }),
        null,
    );
});

test("专辑目标：ALBUM_DETAIL_PLATFORMS 只含 wy / tx / kw", () => {
    assert.deepEqual([...ALBUM_DETAIL_PLATFORMS], ["wy", "tx", "kw"]);
});

test("专辑目标：可注入自定义允许平台集合", () => {
    const target = resolveAlbumMenuTarget(
        { platform: "kg", album: "x", albumId: "1" },
        ["kg"],
    );
    assert.equal(target?.platform, "kg");
});

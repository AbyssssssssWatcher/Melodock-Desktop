/**
 * @file account-albums-view/__tests__/album-groups.test.ts
 * @description 「专辑」页按平台分组、过滤空组、本地组排序的纯函数单测。
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/account-albums-view/__tests__/album-groups.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteAlbumBrief } from "@shared/platform-adapter/main/types";
import type { ILocalAlbumGroup } from "@renderer/core/home-feed/md-library";
import { buildAlbumGroups, hasVisibleAlbumGroups } from "../album-groups";

/** 造一张在线专辑摘要 */
function album(platform: string, id: string): IRemoteAlbumBrief {
    return { platform, id, title: `${platform}-${id}` } as IRemoteAlbumBrief;
}

/** 造一个本地专辑分组 */
function localAlbum(key: string): ILocalAlbumGroup {
    return { key, title: key, artist: "歌手", songCount: 3 };
}

test("空平台组被整组隐藏", () => {
    const groups = buildAlbumGroups({
        platforms: ["wy", "tx", "kg"],
        albumsByPlatform: {
            wy: [album("wy", "1")],
            tx: [], // 空 → 隐藏
            // kg 缺失 → 隐藏
        },
        localAlbums: [],
    });
    assert.deepEqual(
        groups.map((g) => (g.kind === "platform" ? g.platform : "local")),
        ["wy"],
    );
});

test("保持传入平台顺序，且只有非空组出现", () => {
    const groups = buildAlbumGroups({
        platforms: ["wy", "tx", "kg"],
        albumsByPlatform: {
            kg: [album("kg", "k1")],
            wy: [album("wy", "w1")],
            tx: [album("tx", "t1")],
        },
        localAlbums: [],
    });
    assert.deepEqual(
        groups.map((g) => (g.kind === "platform" ? g.platform : "local")),
        ["wy", "tx", "kg"],
    );
});

test("本地组仅在有本地专辑时出现，且排在最后", () => {
    const withLocal = buildAlbumGroups({
        platforms: ["wy"],
        albumsByPlatform: { wy: [album("wy", "1")] },
        localAlbums: [localAlbum("a"), localAlbum("b")],
    });
    assert.equal(withLocal.length, 2);
    assert.equal(withLocal[1].kind, "local");
    assert.equal(withLocal[1].items.length, 2);

    const withoutLocal = buildAlbumGroups({
        platforms: ["wy"],
        albumsByPlatform: { wy: [album("wy", "1")] },
        localAlbums: [],
    });
    assert.equal(withoutLocal.some((g) => g.kind === "local"), false);
});

test("纯本地（未登录任何平台）也只出本地一组", () => {
    const groups = buildAlbumGroups({
        platforms: [],
        albumsByPlatform: {},
        localAlbums: [localAlbum("only")],
    });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].kind, "local");
});

test("全部为空 → 空数组（页面走空态）", () => {
    const groups = buildAlbumGroups({
        platforms: ["wy", "tx"],
        albumsByPlatform: { wy: [], tx: [] },
        localAlbums: [],
    });
    assert.deepEqual(groups, []);
    assert.equal(hasVisibleAlbumGroups(groups), false);
    assert.equal(hasVisibleAlbumGroups([{ kind: "local", items: [localAlbum("x")] }]), true);
});

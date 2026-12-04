/**
 * @file 白名单是这条链路上唯一的越权防线
 * @description
 * 运行：`npx tsx --test src/main/remote-api/__tests__/allowlist.test.ts`
 *
 * 这里锁四件事：
 * 1. 白名单**精确匹配**（不做前缀 / 大小写归一），`like_song_x` 不能被当成 `like_song`；
 * 2. 三张表**冻结**（运行期改不动，防止某处 `push` 悄悄扩容）；
 * 3. 酷狗的「白名单 ↔ module 表」**同集合**（放行了却没有 module = 必然失败）；
 * 4. 需要登录的操作必须都在白名单里（否则 `auth-required` 永远走不到）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    BODIAN_ALLOWED_OPERATIONS,
    KUGOU_ALLOWED_OPERATIONS,
    QISHUI_ALLOWED_OPERATIONS,
    REMOTE_ALLOWED_OPERATIONS,
    REMOTE_AUTH_REQUIRED_OPERATIONS,
    isAuthRequiredOperation,
    isOperationAllowed,
} from "../allowlist";
import { KUGOU_OPERATION_MODULES } from "../kugou-bridge";

test("[allowlist] 三家白名单都是冻结数组，运行期改不动", () => {
    assert.equal(Object.isFrozen(QISHUI_ALLOWED_OPERATIONS), true);
    assert.equal(Object.isFrozen(BODIAN_ALLOWED_OPERATIONS), true);
    assert.equal(Object.isFrozen(KUGOU_ALLOWED_OPERATIONS), true);
    assert.equal(Object.isFrozen(REMOTE_ALLOWED_OPERATIONS), true);
});

test("[allowlist] 操作名必须精确匹配：前缀 / 大小写 / 空串一律拒绝", () => {
    assert.equal(isOperationAllowed("qishui", "like_song"), true);
    // 前缀匹配会让未来新增的写操作自动放行 —— 这是最危险的回归
    assert.equal(isOperationAllowed("qishui", "like_song_extra"), false);
    assert.equal(isOperationAllowed("qishui", "like_son"), false);
    assert.equal(isOperationAllowed("qishui", "LIKE_SONG"), false);
    assert.equal(isOperationAllowed("qishui", ""), false);
    assert.equal(isOperationAllowed("qishui", " liked_songs"), false);
});

test("[allowlist] 1.2.0 放行的推荐 / 专辑操作确实在表里（两家各自映射）", () => {
    // 汽水：场景目录 + 歌曲流（推荐 / 探索 / 电台）
    assert.equal(isOperationAllowed("qishui", "feed_modes"), true);
    assert.equal(isOperationAllowed("qishui", "feed"), true);
    // 波点：推荐 + 私人 FM + 专属歌单两步 + 专辑
    for (const operation of [
        "recommendations",
        "home_module",
        "ai_playlist_detail",
        "personal_fm",
        "user_albums",
        "album_detail",
        "album_tracks",
        "artist_albums",
    ]) {
        assert.equal(isOperationAllowed("bodian", operation), true, `波点应放行 ${operation}`);
    }
});

test("[allowlist] 刻意不放行的操作确实被挡住（取址 / 歌词 / 搜索歌单 / 写歌单）", () => {
    // A1 取数链路自己负责取址与歌词，桥不得开第二条路
    assert.equal(isOperationAllowed("qishui", "audio"), false);
    assert.equal(isOperationAllowed("qishui", "lyrics"), false);
    assert.equal(isOperationAllowed("bodian", "audio"), false);
    assert.equal(isOperationAllowed("bodian", "lyrics"), false);
    // 搜索 UI 不做汽水 / 波点：`search_playlists` 不放行（放了也没有调用方）
    assert.equal(isOperationAllowed("qishui", "search_playlists"), false, "搜索歌单不放行");
    // 汽水本轮不做歌单编辑
    assert.equal(isOperationAllowed("qishui", "playlist_add_tracks"), false);
    // 酷狗只放行 8 个，其余 140+ 个一律不放
    assert.equal(isOperationAllowed("kugou", "audio"), false);
    assert.equal(isOperationAllowed("kugou", "song_url"), false);
    assert.equal(isOperationAllowed("kugou", "lyric"), false);
    assert.equal(isOperationAllowed("kugou", "user_cloud"), false);
    assert.equal(isOperationAllowed("kugou", "everyday_recommend"), false);
});

test("[allowlist] 白名单里有、module 表里没有 = 必然失败，所以两张表必须同集合", () => {
    const modules = new Set(Object.keys(KUGOU_OPERATION_MODULES));
    for (const operation of KUGOU_ALLOWED_OPERATIONS) {
        assert.equal(
            modules.has(operation),
            true,
            `酷狗白名单放行了 ${operation}，但 KUGOU_OPERATION_MODULES 里没有它`,
        );
    }
    for (const operation of modules) {
        assert.equal(
            (KUGOU_ALLOWED_OPERATIONS as readonly string[]).includes(operation),
            true,
            `KUGOU_OPERATION_MODULES 里有 ${operation}，但白名单没放行（等价于死代码）`,
        );
    }
});

test("[allowlist] 需要登录的操作必须都在白名单里，否则 auth-required 永远走不到", () => {
    for (const platform of ["qishui", "bodian", "kugou"] as const) {
        for (const operation of REMOTE_AUTH_REQUIRED_OPERATIONS[platform]) {
            assert.equal(
                isOperationAllowed(platform, operation),
                true,
                `${platform} 的 ${operation} 要求登录，但不在白名单里`,
            );
        }
    }
});

test("[allowlist] 登录类操作不能被标成「需要登录」（未登录时也要能调用）", () => {
    for (const operation of ["login_status", "logout", "login_qr_key", "login_qr_create", "login_qr_check"]) {
        assert.equal(isAuthRequiredOperation("qishui", operation), false);
        assert.equal(isAuthRequiredOperation("bodian", operation), false);
    }
    assert.equal(isAuthRequiredOperation("qishui", "liked_songs"), true);
    assert.equal(isAuthRequiredOperation("bodian", "liked_songs"), true);
    // 1.2.0：波点「收藏的专辑」要登录；专辑详情 / 曲目 / 歌手专辑免登录，不能被误拦
    assert.equal(isAuthRequiredOperation("bodian", "user_albums"), true);
    assert.equal(isAuthRequiredOperation("bodian", "album_detail"), false);
    assert.equal(isAuthRequiredOperation("bodian", "album_tracks"), false);
    assert.equal(isAuthRequiredOperation("bodian", "artist_albums"), false);
    // 酷狗的设备注册是所有请求的前置，不能在未登录时被拦
    assert.equal(isAuthRequiredOperation("kugou", "register_dev"), false);
});

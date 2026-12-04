/**
 * @file __tests__/fallback-mirror.test.ts
 * @description
 * T05 mirror 记忆的单测：**键名 / 结构 / TTL / 上限 / 脏数据**。
 *
 * 记忆是「优化」不是「正确性」：它记错了最多让兜底多试一家，
 * 但**绝不能**抛异常、也绝不能把脏数据一路带回编排层。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/fallback-mirror.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    LIKE_FALLBACK_MIRROR_MAX_ENTRIES,
    LIKE_FALLBACK_MIRROR_STORAGE_KEY,
    LIKE_FALLBACK_MIRROR_TTL_MS,
    createLikeFallbackMirror,
    createLocalStorageMirrorBackend,
    createMemoryMirrorBackend,
} from "../fallback-mirror";

test("[mirror] 存储键带版本号（改结构必须升版本，不能复用 v1）", () => {
    assert.equal(LIKE_FALLBACK_MIRROR_STORAGE_KEY, "melodock.like-sync.fallback-mirror.v1");
    assert.ok(LIKE_FALLBACK_MIRROR_STORAGE_KEY.endsWith(".v1"));
    assert.ok(LIKE_FALLBACK_MIRROR_TTL_MS > 0);
});

test("[mirror] 写入 → 落盘结构可读 → 重新加载后仍然命中（模拟重启）", () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend, { now: () => 1_000 });

    mirror.remember({ songKey: "qishui:777", platform: "tx", songId: "0038W0WD0TlByu" });

    // 落盘是 JSON 对象：key = 歌曲自身 `platform:id`，value = 落地平台 + 那边的 id
    const raw = backend.raw();
    assert.ok(raw, "remember 之后必须落盘");
    const parsed = JSON.parse(raw as string);
    assert.deepEqual(parsed["qishui:777"], {
        platform: "tx",
        songId: "0038W0WD0TlByu",
        updatedAt: 1_000,
    });

    // 换一份实例（= 应用重启）也能读到
    const reloaded = createLikeFallbackMirror(backend, { now: () => 2_000 });
    assert.deepEqual(reloaded.get("qishui:777"), {
        platform: "tx",
        songId: "0038W0WD0TlByu",
        updatedAt: 1_000,
    });
});

test("[mirror] 过期（超过 TTL）→ 不再命中，并且顺手清掉", () => {
    const backend = createMemoryMirrorBackend();
    const clock = { value: 0 };
    const mirror = createLikeFallbackMirror(backend, { now: () => clock.value, ttlMs: 1_000 });

    mirror.remember({ songKey: "wy:1", platform: "tx", songId: "mid-1" });
    clock.value = 1_001;

    assert.equal(mirror.get("wy:1"), null, "过期记忆不能再用");
    assert.equal(mirror.size(), 0, "过期项要顺手删掉（否则表会越滚越大）");
    assert.deepEqual(JSON.parse(backend.raw() as string), {});
});

test("[mirror] forget：立即失效并落盘", () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend, { now: () => 10 });
    mirror.remember({ songKey: "wy:2", platform: "tx", songId: "mid-2" });
    mirror.forget("wy:2");
    assert.equal(mirror.get("wy:2"), null);
    assert.deepEqual(JSON.parse(backend.raw() as string), {});
    // 忘掉不存在 / 空 key 不抛
    assert.doesNotThrow(() => mirror.forget(""));
    assert.doesNotThrow(() => mirror.forget("wy:404"));
});

test("[mirror] 超出上限：按 updatedAt 淘汰最旧的（保留最近的 N 条）", () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend, {
        maxEntries: 3,
        now: () => 0,
    });
    for (let index = 0; index < 5; index += 1) {
        mirror.remember({
            songKey: `wy:${index}`,
            platform: "tx",
            songId: `mid-${index}`,
            updatedAt: index + 1,
        });
    }
    assert.equal(mirror.size(), 3, `上限必须是 ${LIKE_FALLBACK_MIRROR_MAX_ENTRIES} 级别的小表`);
    assert.equal(mirror.get("wy:0"), null, "最旧的被淘汰");
    assert.equal(mirror.get("wy:1"), null, "次旧的被淘汰");
    assert.ok(mirror.get("wy:4"), "最新的必须还在");
});

test("[mirror] 脏数据：JSON 坏 / 结构不对 / 平台不认识 → 当作没有记忆，不抛", () => {
    const broken = createMemoryMirrorBackend();
    broken.write("{ this is not json");
    const mirror = createLikeFallbackMirror(broken);
    assert.equal(mirror.get("wy:1"), null);
    assert.equal(mirror.size(), 0);

    const wrongShape = createMemoryMirrorBackend();
    wrongShape.write(JSON.stringify(["not", "an", "object"]));
    assert.equal(createLikeFallbackMirror(wrongShape).size(), 0);

    const unknownPlatform = createMemoryMirrorBackend();
    unknownPlatform.write(
        JSON.stringify({ "wy:1": { platform: "kw", songId: "x", updatedAt: Date.now() } }),
    );
    const mirror2 = createLikeFallbackMirror(unknownPlatform);
    assert.equal(mirror2.size(), 0, "不在兜底名单的平台不允许留在记忆里");
});

test("[mirror] 写入脏值：缺 songId / 平台非法 → 不记（宁可下次多试一次）", () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend);
    mirror.remember({ songKey: "wy:3", platform: "kw" as never, songId: "x" });
    mirror.remember({ songKey: "wy:3", platform: "tx", songId: "   " });
    mirror.remember({ songKey: "", platform: "tx", songId: "x" });
    assert.equal(mirror.size(), 0);
});

test("[mirror] localStorage 后端在 node 里（没有 window）不抛、读不到、写不进去", () => {
    const backend = createLocalStorageMirrorBackend();
    assert.equal(backend.read(), null);
    assert.doesNotThrow(() => backend.write("{}"));
    const mirror = createLikeFallbackMirror(backend);
    assert.doesNotThrow(() => mirror.remember({ songKey: "wy:4", platform: "tx", songId: "m" }));
    assert.equal(mirror.get("wy:4")?.platform, "tx", "本次会话内内存里仍然有效");
});
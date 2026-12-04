/**
 * @file 实际播放来源单测（评论 / 收藏数的数据源）
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/actual-source.test.ts`
 *
 * 这里卡的是**最容易被忽略、后果最明显**的一件事：
 * 切歌瞬间 `currentResolveMetaStore` 里还是**上一首**的 meta。
 * 不校验归属的话，播放条刚切到 B 歌，评论面板会去拉 A 歌的评论、
 * 收藏数会显示 A 歌的数字，用户看到的就是「数据错位」。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { pickActualSongSource } from "../actual-source";
import { clearResolveMeta, currentResolveMetaStore, setResolveMeta } from "../store";
import type { IResolveMeta } from "../store";

/** 造一份 meta（默认同平台取址成功） */
function makeMeta(overrides: Partial<IResolveMeta> = {}): IResolveMeta {
    return {
        songPlatform: "wy",
        songId: "100",
        actualPlatform: "wy",
        actualId: "100",
        sourceId: "src::wy",
        nativeQuality: "320k",
        crossPlatform: false,
        ...overrides,
    };
}

test("[A1] 同平台取址：用 meta 的 actualPlatform / actualId", () => {
    const source = pickActualSongSource({ platform: "wy", id: "100" }, makeMeta());
    assert.equal(source.platform, "wy");
    assert.equal(source.id, "100");
    assert.equal(source.fromResolveMeta, true);
});

test("[A2] 跨平台兜底：必须问**实际平台**和它上面的 id（不是歌单来源平台）", () => {
    const source = pickActualSongSource(
        { platform: "tx", id: "m1" },
        makeMeta({ songPlatform: "tx", songId: "m1", actualPlatform: "wy", actualId: "999", crossPlatform: true }),
    );
    assert.equal(source.platform, "wy", "收藏数只有 QQ 音乐有，但评论要问真正在播的平台");
    assert.equal(source.id, "999");
    assert.equal(source.fromResolveMeta, true);
});

test("[A3] 切歌瞬间：meta 还是上一首的（同平台不同 id）→ 退回歌曲自身", () => {
    // 上一首 wy/100 的 meta 还在 store 里，当前已经是 wy/200
    const source = pickActualSongSource({ platform: "wy", id: "200" }, makeMeta());
    assert.equal(source.id, "200", "绝不能拿上一首的 id 去拉评论");
    assert.equal(source.platform, "wy");
    assert.equal(source.fromResolveMeta, false);
});

test("[A4] meta 属于别的平台 → 退回歌曲自身", () => {
    const source = pickActualSongSource(
        { platform: "kw", id: "8888" },
        makeMeta({ songPlatform: "wy", songId: "8888" }),
    );
    assert.equal(source.platform, "kw");
    assert.equal(source.id, "8888");
    assert.equal(source.fromResolveMeta, false);
});

test("[A5] meta 为 null（还没取址 / 本地音乐 / 取址失败）→ 退回歌曲自身", () => {
    const source = pickActualSongSource({ platform: "tx", id: "m9" }, null);
    assert.equal(source.platform, "tx");
    assert.equal(source.id, "m9");
    assert.equal(source.fromResolveMeta, false);
});

test("[A6] meta 缺 actualId → 退回歌曲自身（不能拿原 id 去问别的平台）", () => {
    const source = pickActualSongSource(
        { platform: "tx", id: "m1" },
        makeMeta({ songPlatform: "tx", songId: "m1", actualPlatform: "wy", actualId: "" }),
    );
    assert.equal(source.platform, "tx");
    assert.equal(source.fromResolveMeta, false);
});

test("[A7] 歌曲信息不全（没有 id）→ 返回空来源，调用方据此判「不可查询」", () => {
    const source = pickActualSongSource({ platform: "wy" }, makeMeta());
    assert.equal(source.id, "");
    assert.equal(source.fromResolveMeta, false);
    assert.equal(pickActualSongSource(null, makeMeta()).platform, "");
});

test("[A8] setResolveMeta 必须记录 songId（归属校验的唯一依据）", () => {
    clearResolveMeta();
    setResolveMeta({ platform: "wy", id: "100" }, { actualPlatform: "wy", actualId: "100", sourceId: "s", nativeQuality: "320k" });
    const meta = currentResolveMetaStore.getValue();
    assert.equal(meta?.songId, "100");

    // 换歌：songId 必须跟着换，否则 A3 的校验永远通过
    setResolveMeta({ platform: "wy", id: "200" }, { actualPlatform: "wy", actualId: "200", sourceId: "s", nativeQuality: "320k" });
    assert.equal(currentResolveMetaStore.getValue()?.songId, "200");
    clearResolveMeta();
});

test("[A9] setResolveMeta 未回传 actualId 时按同平台处理（actualId 回落为原曲 id）", () => {
    clearResolveMeta();
    setResolveMeta({ platform: "wy", id: "100" }, { actualPlatform: "wy", sourceId: "s", nativeQuality: "flac" });
    const meta = currentResolveMetaStore.getValue();
    assert.equal(meta?.actualId, "100");
    const source = pickActualSongSource({ platform: "wy", id: "100" }, meta);
    assert.equal(source.id, "100");
    assert.equal(source.fromResolveMeta, true);
    clearResolveMeta();
});

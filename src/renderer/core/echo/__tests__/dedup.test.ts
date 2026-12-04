/**
 * @file 回响「同一段播放」去重纯函数单测（离线，不碰 Dexie）
 * @description
 * 运行：`node node_modules/tsx/dist/cli.mjs --test src/renderer/core/echo/__tests__/dedup.test.ts`
 *
 * 回归背景：早期 recorder 一次播放写出 3 条重复行，用户库里已存在脏数据。
 * 去重必须只合并「同一段播放」，不能把两首不同的歌或同一首歌的真实两次播放吞掉。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { dedupPlayEvents, playSegmentKey } from "../dedup";

/** 造一条播放事件（字段与 IEcho.IPlayEvent 对齐） */
function makeEvent(overrides: Partial<IEcho.IPlayEvent> = {}): IEcho.IPlayEvent {
    return {
        id: "e-base",
        platform: "wy",
        musicId: "song-a",
        title: "歌 A",
        artist: "歌手",
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_040_000,
        playedSec: 40,
        duration: 200,
        completed: false,
        skipped: false,
        context: "sheet",
        contextId: "s1",
        hour: 8,
        sessionId: "session-1",
        ...overrides,
    };
}

test("[dedup] 3 条重复行（仅 id 不同）→ 保留首次出现的 1 条", () => {
    const rows = [
        makeEvent({ id: "e-1" }),
        makeEvent({ id: "e-2", endedAt: 1_700_000_040_003, sessionId: "session-1" }),
        makeEvent({ id: "e-3", endedAt: 1_700_000_040_007, sessionId: "session-2" }),
    ];

    const out = dedupPlayEvents(rows);

    assert.equal(out.length, 1, "同一段播放的 3 条重复行应合并成 1 条");
    assert.equal(out[0].id, "e-1", "保留首次出现的那条");
    assert.equal(out[0].playedSec, 40);
    // 非破坏性：不改写、不删除输入
    assert.equal(rows.length, 3);
    assert.equal(rows[0].id, "e-1");
});

test("[dedup] 同一首歌真实两次播放（startedAt 不同）→ 仍是 2 条", () => {
    const rows = [
        makeEvent({ id: "p-1", startedAt: 1_700_000_000_000, endedAt: 1_700_000_040_000 }),
        makeEvent({ id: "p-2", startedAt: 1_700_000_300_000, endedAt: 1_700_000_340_000 }),
    ];

    const out = dedupPlayEvents(rows);

    assert.equal(out.length, 2, "真实两次播放不能被误合并");
    assert.deepEqual(out.map((event) => event.id), ["p-1", "p-2"]);
});

test("[dedup] 不误合并：不同歌曲 / 同 startedAt 但 playedSec 不同", () => {
    const rows = [
        makeEvent({ id: "a", musicId: "song-a" }),
        makeEvent({ id: "b", musicId: "song-b" }),
        makeEvent({ id: "c", musicId: "song-a", playedSec: 12 }),
        makeEvent({ id: "d", musicId: "song-a", platform: "tx" }),
        // 与 a 完全同段（重复行）
        makeEvent({ id: "e", musicId: "song-a", endedAt: 1_700_000_040_001 }),
    ];

    const out = dedupPlayEvents(rows);

    assert.equal(out.length, 4, "只有最后一条是重复行");
    assert.deepEqual(out.map((event) => event.id), ["a", "b", "c", "d"]);
});

test("[dedup] 空数组 / 判据键稳定", () => {
    assert.deepEqual(dedupPlayEvents([]), []);
    assert.equal(
        playSegmentKey(makeEvent({ id: "x" })),
        playSegmentKey(makeEvent({ id: "y" })),
        "id 不参与判据",
    );
    assert.notEqual(
        playSegmentKey(makeEvent({ startedAt: 1_700_000_000_000 })),
        playSegmentKey(makeEvent({ startedAt: 1_700_000_000_001 })),
        "startedAt 参与判据",
    );
});

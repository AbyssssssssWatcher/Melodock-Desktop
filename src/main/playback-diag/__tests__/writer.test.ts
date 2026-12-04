/**
 * @file main/playback-diag/__tests__/writer.test.ts
 * @description
 * 播放诊断日志落盘器（PlaybackDiagWriter）的核心行为单测：
 * ① 开关关闭不落盘；② 写失败不抛、只警告一次；③ 批量（不是每条一写）且 record 非阻塞；
 * ④ 跨天分文件。
 *
 * 运行：`npx tsx --test src/main/playback-diag/__tests__/writer.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { PlaybackDiagWriter, type IPlaybackDiagWriterDeps } from "../core";

/** 构造一个带记录能力的 writer 依赖 */
function makeDeps(overrides: Partial<IPlaybackDiagWriterDeps> = {}): {
    deps: IPlaybackDiagWriterDeps;
    appended: Array<{ file: string; data: string }>;
    warnings: unknown[];
} {
    const appended: Array<{ file: string; data: string }> = [];
    const warnings: unknown[] = [];
    const deps: IPlaybackDiagWriterDeps = {
        sessionId: "session-test",
        getDir: () => "/virtual/logs",
        isEnabled: () => true,
        appendFile: async (file, data) => {
            appended.push({ file, data });
        },
        mkdir: async () => undefined,
        readDir: async () => [],
        unlink: async () => undefined,
        warn: (message, error) => {
            warnings.push({ message, error });
        },
        now: () => new Date(2026, 11, 3, 10, 0, 0).getTime(),
        // 不真的起定时器：测试里手动 flush
        setTimer: () => 1,
        clearTimer: () => undefined,
        ...overrides,
    };
    return { deps, appended, warnings };
}

test("开关关闭时不落盘（record 不入队、flush 不写）", async () => {
    const { deps, appended } = makeDeps({ isEnabled: () => false });
    const writer = new PlaybackDiagWriter(deps);
    writer.record({ event: "play_click" });
    assert.equal(writer.pendingCount(), 0);
    await writer.flush();
    assert.equal(appended.length, 0);
});

test("record 非阻塞：只入队，flush 前不写盘；一次 flush 批量写多行", async () => {
    const { deps, appended } = makeDeps();
    const writer = new PlaybackDiagWriter(deps);
    writer.record({ event: "play_click", songKey: "wy:1" });
    writer.record({ event: "pause", songKey: "wy:1" });
    // 同步返回后：已入队但尚未写盘
    assert.equal(writer.pendingCount(), 2);
    assert.equal(appended.length, 0);
    await writer.flush();
    // 批量：两次 record 合并成一次 appendFile，写到一个当天文件
    assert.equal(appended.length, 1);
    assert.match(appended[0].file.replace(/\\/g, "/"), /\/virtual\/logs\/playback-2026-12-03\.jsonl$/);
    const lines = appended[0].data.trim().split("\n");
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]);
    assert.equal(first.event, "play_click");
    assert.equal(first.sessionId, "session-test");
    assert.equal(first.songKey, "wy:1");
    assert.equal(writer.pendingCount(), 0);
});

test("写失败不抛异常，且只警告一次", async () => {
    let appendCalls = 0;
    const { deps, warnings } = makeDeps({
        appendFile: async () => {
            appendCalls += 1;
            throw new Error("disk full");
        },
    });
    const writer = new PlaybackDiagWriter(deps);
    writer.record({ event: "play_click" });
    writer.record({ event: "pause" });
    // flush 不应 reject
    await writer.flush();
    assert.equal(appendCalls, 1);
    assert.equal(warnings.length, 1);

    // 再失败一次也不再累积警告（只警告一次）
    writer.record({ event: "seek" });
    await writer.flush();
    assert.equal(warnings.length, 1);
});

test("跨天事件分文件落盘", async () => {
    const { deps, appended } = makeDeps();
    const writer = new PlaybackDiagWriter(deps);
    writer.record({ event: "a", ts: new Date(2026, 11, 2, 23, 59, 0).getTime() });
    writer.record({ event: "b", ts: new Date(2026, 11, 3, 0, 1, 0).getTime() });
    await writer.flush();
    assert.equal(appended.length, 2);
    const files = appended.map((item) => item.file.replace(/\\/g, "/")).sort();
    assert.ok(files.some((file) => file.endsWith("playback-2026-12-02.jsonl")));
    assert.ok(files.some((file) => file.endsWith("playback-2026-12-03.jsonl")));
});

test("prune 只删过期 playback 文件", async () => {
    const unlinked: string[] = [];
    const now = new Date(2026, 11, 3, 12, 0, 0).getTime();
    const { deps } = makeDeps({
        now: () => now,
        readDir: async () => [
            "playback-2026-12-03.jsonl",
            "playback-2026-11-26.jsonl",
            "main.log",
        ],
        unlink: async (filePath) => {
            unlinked.push(filePath.replace(/\\/g, "/"));
        },
    });
    const writer = new PlaybackDiagWriter(deps);
    await writer.prune();
    assert.equal(unlinked.length, 1);
    assert.ok(unlinked[0].endsWith("playback-2026-11-26.jsonl"));
});

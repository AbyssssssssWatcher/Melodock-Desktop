/**
 * @file 运行日志纯逻辑单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/diagnostics/__tests__/run-log-core.test.ts`
 *
 * 这份日志会被用户复制给开发者 / AI 分析，所以格式必须稳定、信息必须完整：
 * 时间、分类、状态、耗时、歌曲、明细一个都不能丢。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    appendRunLogEntry,
    formatRunLogEntries,
    formatRunLogTime,
    formatSongLabel,
    type IRunLogEntry,
} from "../run-log-core";

/** 造一条日志 */
function entry(overrides: Partial<IRunLogEntry> = {}): IRunLogEntry {
    return {
        id: 1,
        at: new Date(2026, 10, 15, 19, 41, 2, 123).getTime(),
        category: "resolve",
        status: "fail",
        title: "取址失败 wy/320k · 某音源",
        detail: "音源 10000ms 内未返回播放地址",
        song: "港 - 小阿橙 (qishui:1)",
        durationMs: 10000,
        ...overrides,
    };
}

test("[R1] 追加日志：超出上限时丢最旧的", () => {
    let list: IRunLogEntry[] = [];
    for (let index = 0; index < 5; index += 1) {
        list = appendRunLogEntry(list, entry({ id: index }), 3);
    }
    assert.deepEqual(list.map((item) => item.id), [2, 3, 4]);
});

test("[R2] 时间格式：HH:mm:ss.SSS", () => {
    const at = new Date(2026, 10, 15, 9, 5, 7, 42).getTime();
    assert.equal(formatRunLogTime(at), "09:05:07.042");
});

test("[R3] 导出文本包含表头与每条的关键字段", () => {
    const text = formatRunLogEntries([entry()], new Date(2026, 10, 15, 20, 0, 0).getTime());
    assert.equal(text.includes("MeloDock 运行日志"), true);
    assert.equal(text.includes("条目数：1"), true);
    assert.equal(text.includes("[19:41:02.123]"), true);
    assert.equal(text.includes("[resolve]"), true);
    assert.equal(text.includes("[FAIL]"), true);
    assert.equal(text.includes("(10000ms)"), true);
    assert.equal(text.includes("取址失败 wy/320k"), true);
    assert.equal(text.includes("港 - 小阿橙"), true);
    assert.equal(text.includes("未返回播放地址"), true);
});

test("[R4] 明细里的换行压成空格（一条日志必须占一行，便于复制）", () => {
    const text = formatRunLogEntries([
        entry({ detail: "第一行\n第二行\r\n第三行" }),
    ]);
    const body = text.split("\n").filter((line) => line.includes("第一行"));
    assert.equal(body.length, 1);
    assert.equal(body[0].includes("第二行"), true);
    assert.equal(body[0].includes("第三行"), true);
});

test("[R5] 歌曲标签：缺字段时尽量省略", () => {
    assert.equal(
        formatSongLabel({ title: "港", artist: "小阿橙", platform: "qishui", id: "1" }),
        "港 - 小阿橙 (qishui:1)",
    );
    assert.equal(formatSongLabel({ title: "港" }), "港");
    assert.equal(formatSongLabel({}), "未知歌曲");
});

test("[R6] 空日志也能导出（表头 + 0 条）", () => {
    const text = formatRunLogEntries([]);
    assert.equal(text.includes("条目数：0"), true);
});

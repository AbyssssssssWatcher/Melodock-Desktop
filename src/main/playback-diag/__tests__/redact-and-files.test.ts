/**
 * @file main/playback-diag/__tests__/redact-and-files.test.ts
 * @description
 * 播放诊断日志的**脱敏**与**按天文件名 / 轮转**单测。
 *
 * 运行：`npx tsx --test src/main/playback-diag/__tests__/redact-and-files.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { redactData, redactUrl, shortenText, shortHash } from "../redact";
import {
    formatDateKey,
    parsePlaybackFileDate,
    playbackFileName,
    selectExpiredFiles,
    startOfLocalDay,
} from "../core";

test("redactUrl：http(s) 只保留 scheme//host/path，丢弃 query / userinfo / hash", () => {
    const result = redactUrl("https://user:pass@music.example.com/api/song/123?token=abc&x=1#frag");
    assert.equal(result, "https://music.example.com/api/song/123");
    // 不含任何敏感参数 / 凭据
    assert.ok(!result.includes("token"));
    assert.ok(!result.includes("user"));
    assert.ok(!result.includes("abc"));
});

test("redactUrl：自定义协议退化为 scheme[hash]，不回显路径与参数", () => {
    const cacheUrl = "melodock-cache://local/wy%3A123%3Asuper";
    const redacted = redactUrl(cacheUrl);
    assert.match(redacted, /^melodock-cache:\[[0-9a-f]{8}\]$/);
    // 同一个地址稳定得到同一个 hash
    assert.equal(redacted, redactUrl(cacheUrl));
    assert.ok(!redacted.includes("wy%3A123"));
    // file / blob / data 同理
    assert.match(redactUrl("file:///C:/Users/a/Music/x.mp3?k=v"), /^file:\[[0-9a-f]{8}\]$/);
});

test("shortenText：字符串里夹带的 http URL 也会被脱敏", () => {
    const text = shortenText("加载失败 https://cdn.example.com/a/b?sign=SECRET 请重试");
    assert.ok(!text.includes("sign=SECRET"));
    assert.ok(text.includes("https://cdn.example.com/a/b"));
});

test("redactData：敏感字段打码、URL 字段脱敏、普通字段保留", () => {
    const output = redactData({
        url: "https://x.example.com/stream?token=zzz",
        cookie: "MUSIC_U=abcdef",
        authorization: "Bearer abc",
        title: "晴天",
        nested: {
            src: "https://cdn.example.com/m.m4a?a=1",
            csrf: "abc123",
            bitrate: 320000,
        },
        list: [
            { url: "https://a.example.com/1?b=2" },
            { url: "https://a.example.com/2?b=3" },
        ],
    });
    assert.equal(output.url, "https://x.example.com/stream");
    assert.equal(output.cookie, "[redacted]");
    assert.equal(output.authorization, "[redacted]");
    assert.equal(output.title, "晴天");
    const nested = output.nested as Record<string, unknown>;
    assert.equal(nested.src, "https://cdn.example.com/m.m4a");
    assert.equal(nested.csrf, "[redacted]");
    assert.equal(nested.bitrate, 320000);
    const list = output.list as Array<Record<string, unknown>>;
    assert.equal(list.length, 2);
    assert.equal(list[0].url, "https://a.example.com/1");
});

test("shortHash 稳定且 8 位", () => {
    assert.equal(shortHash("abc"), shortHash("abc"));
    assert.match(shortHash("abc"), /^[0-9a-f]{8}$/);
    assert.notEqual(shortHash("abc"), shortHash("abd"));
});

test("按天文件名：本地时区 YYYY-MM-DD", () => {
    const ts = new Date(2026, 11, 3, 10, 30, 0).getTime();
    assert.equal(formatDateKey(ts), "2026-12-03");
    assert.equal(playbackFileName(ts), "playback-2026-12-03.jsonl");
    // 解析回来的就是当天零点
    assert.equal(parsePlaybackFileDate("playback-2026-12-03.jsonl"), startOfLocalDay(ts));
    // 不匹配的文件名返回 null
    assert.equal(parsePlaybackFileDate("main.log"), null);
    assert.equal(parsePlaybackFileDate("playback-2026-13-40.jsonl"), null);
});

test("轮转：保留最近 7 天，更早的进删除名单；非 playback 文件不动", () => {
    const now = new Date(2026, 11, 3, 12, 0, 0).getTime();
    const names = [
        "playback-2026-12-03.jsonl", // 今天
        "playback-2026-12-02.jsonl",
        "playback-2026-11-28.jsonl",
        "playback-2026-11-27.jsonl", // 第 7 天，保留
        "playback-2026-11-26.jsonl", // 第 8 天，删
        "playback-2026-01-01.jsonl", // 很旧，删
        "main.log", // 非本模块，不碰
        "playback-bad.jsonl", // 非法名，不碰
    ];
    const expired = selectExpiredFiles(names, now, 7);
    assert.deepEqual(expired.sort(), ["playback-2026-01-01.jsonl", "playback-2026-11-26.jsonl"]);
});

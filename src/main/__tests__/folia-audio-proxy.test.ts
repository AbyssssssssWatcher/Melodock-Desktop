/**
 * @file main/__tests__/folia-audio-proxy.test.ts
 * @description
 * 音频代理的 Content-Type 判定单测。
 *
 * 守一件事：代理地址 `/melo/audio/<id>` 没有扩展名，Chromium 的 `<audio>` 只能靠
 * `Content-Type` 决定能不能解码。上游回 `application/octet-stream` / `text/plain`
 * 时必须按真实地址后缀兜底，否则症状是「代理 200 且有字节，但 Folia 里点了没声音」。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-audio-proxy.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { AUDIO_MIME_TYPES, audioContentTypeOf } from "../folia/audio-proxy";

test("audioContentTypeOf：上游已是 audio/* 时原样透传（含参数）", () => {
    assert.equal(
        audioContentTypeOf("audio/mpeg; charset=binary", "https://cdn.example.com/a.mp3"),
        "audio/mpeg; charset=binary",
    );
    assert.equal(
        audioContentTypeOf("AUDIO/FLAC", "https://cdn.example.com/a.flac"),
        "AUDIO/FLAC",
    );
});

test("audioContentTypeOf：上游是 video/* 也透传（m4a 常被当成 video/mp4）", () => {
    assert.equal(
        audioContentTypeOf("video/mp4", "https://cdn.example.com/a.m4a"),
        "video/mp4",
    );
});

test("audioContentTypeOf：octet-stream / text/plain 按地址后缀兜底", () => {
    assert.equal(
        audioContentTypeOf("application/octet-stream", "https://cdn.example.com/path/track.flac?key=abc"),
        "audio/flac",
    );
    assert.equal(
        audioContentTypeOf("text/plain", "https://cdn.example.com/path/track.m4a"),
        "audio/mp4",
    );
    assert.equal(
        audioContentTypeOf(null, "https://cdn.example.com/path/track.ogg"),
        "audio/ogg",
    );
    assert.equal(
        audioContentTypeOf(null, "https://cdn.example.com/path/track.AAC"),
        "audio/aac",
    );
});

test("audioContentTypeOf：拿不到后缀、或后缀不认识时回落 audio/mpeg", () => {
    assert.equal(audioContentTypeOf(null, "https://cdn.example.com/stream"), "audio/mpeg");
    // 点在后缀位置但不是音频后缀
    assert.equal(audioContentTypeOf("text/html", "https://cdn.example.com/a.txt"), "audio/mpeg");
});

test("audioContentTypeOf：地址畸形不抛错（否则会盖掉真正的失败原因）", () => {
    assert.equal(audioContentTypeOf("text/plain", "not a url"), "audio/mpeg");
    assert.equal(audioContentTypeOf("text/plain", ""), "audio/mpeg");
});

test("AUDIO_MIME_TYPES：覆盖常见无损 / 有损后缀", () => {
    for (const ext of [".mp3", ".m4a", ".flac", ".ogg", ".wav", ".aac"]) {
        assert.ok(AUDIO_MIME_TYPES[ext], `缺少 ${ext} 的映射`);
        assert.match(AUDIO_MIME_TYPES[ext], /^audio\//, `${ext} 必须落在 audio/*`);
    }
});
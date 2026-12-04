/**
 * @file 流探测单测（T07 验收 14）
 * @description
 * 运行：`npx tsx --test src/shared/media-probe/main/__tests__/probe.test.ts`
 *
 * 核心是那个**假成功反例**：HelloWorld 音源的 tx 分支返回的地址 `HEAD` 200 + `audio/mpeg`，
 * 但 `GET + Range` 是 404。只信 HEAD / 只信 URL 非空，就会把这种地址交给播放器，
 * 用户看到的是"按了播放没反应"。所以本文件里没有任何 HEAD。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { probeMediaUrl, isPlayableContentType, clearProbeCache, type IProbeTransport } from "../index";

/** 造一个固定返回的传输层 */
function transportOf(raw: {
    status: number;
    contentType: string;
    contentLength?: number;
    readBytes: number;
    timedOut?: boolean;
    error?: string;
}): IProbeTransport {
    return {
        fetchRange: async () => ({ timedOut: false, ...raw }),
    };
}

test("[14] 206 + content-length 2048 → ok", async () => {
    const result = await probeMediaUrl("https://cdn.example/a.mp3", {
        transport: transportOf({ status: 206, contentType: "audio/mpeg", contentLength: 2048, readBytes: 2 }),
        skipCache: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.verdict, "ok");
    assert.equal(typeof result.verifiedAt, "number");
});

test("[14] 200 + 实读到字节（CDN 忽略 Range）→ ok", async () => {
    const result = await probeMediaUrl("https://cdn.example/b.mp3", {
        transport: transportOf({ status: 200, contentType: "audio/mpeg", readBytes: 2 }),
        skipCache: true,
    });
    assert.equal(result.ok, true);
});

test("[14] 200 + content-length 0 + 零字节 → emptyBody", async () => {
    const result = await probeMediaUrl("https://cdn.example/c.mp3", {
        transport: transportOf({ status: 200, contentType: "audio/mpeg", contentLength: 0, readBytes: 0 }),
        skipCache: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, "emptyBody");
});

test("[14] 404 → badStatus（**HelloWorld 的假成功地址就是这个**）", async () => {
    const result = await probeMediaUrl("https://cdn.example/d.mp3", {
        transport: transportOf({ status: 404, contentType: "text/plain", readBytes: 0 }),
        skipCache: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, "badStatus");
});

test("[14] 超时 → timeout（调用方据此记 WJ-1012）", async () => {
    const result = await probeMediaUrl("https://cdn.example/e.mp3", {
        transport: { fetchRange: async () => ({ status: 0, contentType: "", readBytes: 0, timedOut: true }) },
        skipCache: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, "timeout");
});

test("[14] 非 audio content-type → badContentType", async () => {
    const result = await probeMediaUrl("https://cdn.example/f.mp3", {
        transport: transportOf({ status: 200, contentType: "text/html", contentLength: 100, readBytes: 2 }),
        skipCache: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, "badContentType");
});

test("[14] 网络错误 → network", async () => {
    const result = await probeMediaUrl("https://cdn.example/g.mp3", {
        transport: {
            fetchRange: async () => ({ status: 0, contentType: "", readBytes: 0, timedOut: false, error: "ECONNRESET" }),
        },
        skipCache: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, "network");
});

test("[14] content-type 白名单：audio/* 与 octet-stream 放行，其它拒绝", () => {
    assert.equal(isPlayableContentType("audio/mpeg"), true);
    assert.equal(isPlayableContentType("audio/mp4; codecs=mp4a"), true);
    assert.equal(isPlayableContentType("application/octet-stream"), true);
    assert.equal(isPlayableContentType("text/html"), false);
    assert.equal(isPlayableContentType("application/json"), false);
});

test("[14] 实现里不许出现 HEAD（只看代码行，注释里说明是允许的）", () => {
    const file = path.join(process.cwd(), "src/shared/media-probe/main/index.ts");
    const source = fs.readFileSync(file, "utf-8");
    const codeLines = source.split(/\r?\n/).filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
    const offending = codeLines.filter((line) => /["']HEAD["']/.test(line));
    assert.deepEqual(offending, [], `代码行里出现了 HEAD：${offending[0] ?? ""}`);
    // 同时确认用的是 GET + Range
    assert.match(source, /method:\s*"GET"/);
    assert.match(source, /Range/);
});

test("[14] 探测缓存：同 URL 第二次 fromCache=true 且复用 verifiedAt", async () => {
    clearProbeCache();
    let calls = 0;
    const transport: IProbeTransport = {
        fetchRange: async () => {
            calls += 1;
            return { status: 206, contentType: "audio/mpeg", contentLength: 4096, readBytes: 2, timedOut: false };
        },
    };
    const first = await probeMediaUrl("https://cdn.example/cache.mp3", { transport });
    const second = await probeMediaUrl("https://cdn.example/cache.mp3", { transport });
    assert.equal(calls, 1, "第二次应命中缓存，不再发请求");
    assert.equal(first.fromCache, false);
    assert.equal(second.fromCache, true);
    assert.equal(second.verifiedAt, first.verifiedAt, "缓存命中应复用旧的 verifiedAt");
});

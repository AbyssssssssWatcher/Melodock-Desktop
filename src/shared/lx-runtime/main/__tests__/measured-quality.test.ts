/**
 * @file lx-runtime/main/__tests__/measured-quality.test.ts
 * @description
 * 音质标识失真修复：用实测参数反推真实原生档位。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/measured-quality.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { inferNativeQualityFromMeasured } from "../measured-quality";

test("[实测档位] 无损：16/44.1 → flac，24/48 → flac24bit，>48k → hires", () => {
    assert.equal(
        inferNativeQualityFromMeasured({ codec: "flac", lossless: true, sampleRate: 44_100, bitDepth: 16 }),
        "flac",
    );
    assert.equal(
        inferNativeQualityFromMeasured({ codec: "flac", lossless: true, sampleRate: 48_000, bitDepth: 24 }),
        "flac24bit",
    );
    assert.equal(
        inferNativeQualityFromMeasured({ codec: "flac", lossless: true, sampleRate: 96_000, bitDepth: 24 }),
        "hires",
    );
    // lossless 字段缺失时按 codec 判断（缓存 format 可能只有 codec）
    assert.equal(inferNativeQualityFromMeasured({ codec: "ALAC", sampleRate: 44_100 }), "flac");
});

test("[实测档位] 有损：按码率落到 320k / 192k / 128k，绝不返回 master", () => {
    assert.equal(inferNativeQualityFromMeasured({ codec: "mp3", lossless: false, bitrate: 320 }), "320k");
    assert.equal(inferNativeQualityFromMeasured({ codec: "mp3", lossless: false, bitrate: 192 }), "192k");
    assert.equal(inferNativeQualityFromMeasured({ codec: "mp3", lossless: false, bitrate: 128 }), "128k");
    assert.notEqual(
        inferNativeQualityFromMeasured({ codec: "mp3", lossless: false, bitrate: 128 }),
        "master",
    );
});

test("[实测档位] 码率缺失：用 字节数 ÷ 时长 估算；算不出就不填", () => {
    // 3.5MB / 200s ≈ 140kbps → 128k
    assert.equal(
        inferNativeQualityFromMeasured(
            { codec: "mp3", lossless: false, duration: 200 },
            3_500_000,
        ),
        "128k",
    );
    assert.equal(inferNativeQualityFromMeasured({ codec: "mp3", lossless: false }), undefined);
    assert.equal(inferNativeQualityFromMeasured(undefined), undefined);
    assert.equal(inferNativeQualityFromMeasured({ codec: "mp3", bitrate: 64 }), undefined);
});

test("[实测档位] 结果集合永远不包含 master/jymaster（没有实测就不冒充）", () => {
    const samples = [
        { codec: "flac", lossless: true, sampleRate: 44_100, bitDepth: 16 },
        { codec: "flac", lossless: true, sampleRate: 192_000, bitDepth: 24 },
        { codec: "mp3", lossless: false, bitrate: 128 },
        { codec: "aac", lossless: false, bitrate: 256 },
    ];
    for (const sample of samples) {
        const key = inferNativeQualityFromMeasured(sample);
        assert.notEqual(key, "master");
        assert.notEqual(key, "jymaster");
    }
});
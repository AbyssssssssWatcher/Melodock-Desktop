/**
 * @file media-cache/__tests__/cached-measured.test.ts
 * @description
 * R8 缓存参数补录：
 * ① 写入时已知的 size / format 能被读回；
 * ② 旧索引缺 `measuredBytes` 时回落到 `size`，仍能命中且不崩；
 * ③ 缺失 / 非法值不填，**绝不造假**。
 *
 * 运行：`npx tsx --test src/shared/media-cache/__tests__/cached-measured.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { cacheMeasuredFieldsOf } from "../format";

test("[cache-size-1] 写入→读回：measuredBytes 与 format 原样带回", () => {
    // 形态与 saveToCache 落盘的索引条目一致
    const written = {
        file: "tx_m1_high.flac",
        size: 12_345_678,
        measuredBytes: 12_345_678,
        at: 1,
        format: {
            codec: "flac",
            bitrate: 900,
            sampleRate: 44_100,
            bitDepth: 16,
            lossless: true,
        },
    };

    const read = cacheMeasuredFieldsOf(written);
    assert.equal(read.measuredBytes, 12_345_678, "size 必须能被读到");
    assert.deepEqual(read.format, written.format, "format（含码率/采样率）必须原样带回");
});

test("[cache-size-2] 旧索引缺 measuredBytes：回落到 size，不崩、不影响命中", () => {
    // 旧版索引只写了 size
    const legacy = { size: 8_888_888, at: 1, format: { codec: "mp3" } };
    const read = cacheMeasuredFieldsOf(legacy);
    assert.equal(read.measuredBytes, 8_888_888, "旧索引必须用 size 回落");
    assert.deepEqual(read.format, { codec: "mp3" });

    // 连 size 都没有（更老的脏条目）：不抛错、不填值
    assert.deepEqual(cacheMeasuredFieldsOf({}), {});
    assert.deepEqual(cacheMeasuredFieldsOf(null), {});
    assert.deepEqual(cacheMeasuredFieldsOf(undefined), {});
});

test("[cache-size-3] 缺失/非法值不填，绝不造假", () => {
    const bad = cacheMeasuredFieldsOf({
        size: Number.NaN,
        measuredBytes: -1,
        format: ["not", "object"],
    });
    assert.deepEqual(bad, {}, "NaN / 负数 / 数组都不该被当成有效参数");

    const onlyFormat = cacheMeasuredFieldsOf({ format: { codec: "ogg" } });
    assert.equal(onlyFormat.measuredBytes, undefined, "没有字节数就不填");
    assert.deepEqual(onlyFormat.format, { codec: "ogg" });
});
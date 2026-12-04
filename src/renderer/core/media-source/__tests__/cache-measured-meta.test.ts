/**
 * @file renderer/core/media-source/__tests__/cache-measured-meta.test.ts
 * @description
 * R8 缓存参数补录（渲染层）：
 * ① 缓存命中时 `measuredBytes` 要写进 resolve meta 并随结果返回；
 * ② 旧索引没有 size / measuredBytes 时**不填**，绝不造假；
 * ③ 缓存命中仍返回用户四档（E27 不回归）。
 *
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/cache-measured-meta.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createMediaSourceService, type IMediaSourceDeps } from "../index";
import type { ICachedMedia } from "@shared/media-cache/renderer";

function song(): IMusic.IMusicItem {
    return {
        platform: "tx",
        id: "m1",
        title: "测试歌",
        artist: "测试歌手",
    } as IMusic.IMusicItem;
}

function harness(cacheHit: ICachedMedia): {
    deps: IMediaSourceDeps;
    metaCalls: Array<{ nativeQuality?: string; measured?: unknown; measuredBytes?: number }>;
} {
    const metaCalls: Array<{ nativeQuality?: string; measured?: unknown; measuredBytes?: number }> = [];
    const deps: IMediaSourceDeps = {
        resolveMusicUrl: async () => {
            throw new Error("缓存命中时不该走网络取址");
        },
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false, verifiedAt: 1 }),
        hasUsableMusicSource: async () => true,
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "本地" }],
            getMediaSource: async () => null,
        },
        recordFailure: async () => undefined,
        failures: {
            markResolved: async () => undefined,
            bumpRetryCount: async () => undefined,
            clear: async () => undefined,
        },
        retryHooks: {
            clearResolveCache: async () => undefined,
            resetBreaker: async () => undefined,
        },
        toastWarn: () => undefined,
        meta: {
            set: (_item, result) => {
                metaCalls.push({
                    nativeQuality: result.nativeQuality,
                    measured: result.measured,
                    measuredBytes: result.measuredBytes,
                });
            },
            clear: () => undefined,
        },
        getWhenQualityMissing: () => "lower",
        getCrossSourceQuality: () => false,
        getDefaultQuality: () => "standard",
        isMediaCacheAvailable: () => true,
        lookupMediaCache: async () => cacheHit,
        isLocalPlatform: (platform) => platform === "本地",
        logger: { logError: () => undefined },
    };
    return { deps, metaCalls };
}

test("[cache-size-meta] 命中带 measuredBytes：meta 与结果都带，format 原样", async () => {
    const format = { codec: "flac", bitrate: 900, sampleRate: 44_100 };
    const { deps, metaCalls } = harness({
        url: "melodock-cache://local/tx:m1:high",
        format,
        measuredBytes: 12_345,
        native: "flac",
        sourceId: "s1::tx",
    });
    const service = createMediaSourceService(deps);

    const result = await service.fetch(song(), "high");

    assert.equal(result.quality, "high", "缓存命中仍返回用户四档（E27）");
    assert.equal(result.measuredBytes, 12_345, "结果必须带 measuredBytes");
    assert.deepEqual(result.measured, format, "format（码率/采样率）必须原样带回");
    assert.equal(metaCalls.length, 1);
    assert.equal(metaCalls[0].measuredBytes, 12_345, "resolve meta 必须带 measuredBytes");
});

test("[cache-size-meta] 旧缓存缺 measuredBytes：不填、不造假、仍命中", async () => {
    const { deps, metaCalls } = harness({
        url: "melodock-cache://local/tx:m1:high",
        format: { codec: "mp3" },
    });
    const service = createMediaSourceService(deps);

    const result = await service.fetch(song(), "high");

    assert.equal(result.mediaSource?.url, "melodock-cache://local/tx:m1:high", "旧条目仍必须命中");
    assert.equal(result.measuredBytes, undefined, "缺失就不填，不能补 0 或估算");
    assert.equal(metaCalls[0].measuredBytes, undefined);
    assert.deepEqual(result.measured, { codec: "mp3" });
});

test("[实测档位] 缓存命中用索引实测反推档位（不是旧 native）", async () => {
    const { deps, metaCalls } = harness({
        url: "melodock-cache://local/tx:m1:high",
        // 旧索引脏值：native 被历史写成 master，但实测是 128k mp3
        native: "master",
        format: { codec: "mp3", lossless: false, bitrate: 128 },
        measuredBytes: 3_500_000,
    });
    const service = createMediaSourceService(deps);

    const result = await service.fetch(song(), "high");

    assert.equal(result.mediaSource?.url, "melodock-cache://local/tx:m1:high");
    assert.equal(metaCalls[0].nativeQuality, "128k", "必须用 format 反推，旧 native=master 不能展示");
    assert.notEqual(metaCalls[0].nativeQuality, "master");
});

test("[实测档位] 缓存只有 codec 无码率：不填 native（显示未知）", async () => {
    const { deps, metaCalls } = harness({
        url: "melodock-cache://local/tx:m1:high",
        format: { codec: "mp3" },
    });
    const service = createMediaSourceService(deps);

    await service.fetch(song(), "high");
    assert.equal(metaCalls[0].nativeQuality, undefined, "推不出就不填，不能回落四档/请求档");
});
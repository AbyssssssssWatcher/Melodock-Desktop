/**
 * @file renderer/core/media-source/__tests__/retry-skip-playback-cache.test.ts
 * @description
 * R1-1 / R1-4 的取址侧回归：
 * 1. 缓存命中时返回的 `quality` 必须是**用户四档**，不能是缓存里记的原生档位（E27）；
 * 2. 历史缓存键双读：新键读不到再按默认档位键读（不清空缓存）；
 * 3. `retryFailure` 必须带 `skipPlaybackCache`：否则「缓存坏了 → 重试」仍命中坏文件，
 *    用户点了重试等于没试。
 *
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/retry-skip-playback-cache.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createMediaSourceService, type IMediaSourceDeps } from "../index";
import type { ICachedMedia } from "@shared/media-cache/renderer";

/** 造歌曲 */
function song(): IMusic.IMusicItem {
    return {
        platform: "tx",
        id: "m1",
        title: "测试歌",
        artist: "测试歌手",
    } as IMusic.IMusicItem;
}

/**
 * 造依赖。
 *
 * @param cache 缓存桩：键 → 命中内容（未命中返回 null）
 * @param fallbackQuality `playMusic.defaultQuality`
 * @returns 带观测数组的依赖
 */
function harness(
    cache: Record<string, ICachedMedia>,
    fallbackQuality: IMusic.IQualityKey = "standard",
): {
    deps: IMediaSourceDeps;
    lookups: string[];
    resolveCalls: { count: number };
} {
    const lookups: string[] = [];
    const resolveCalls = { count: 0 };
    const deps: IMediaSourceDeps = {
        resolveMusicUrl: async () => {
            resolveCalls.count += 1;
            return {
                ok: true,
                url: "https://cdn.example/song.flac",
                nativeQuality: "flac",
                sourceId: "s1::tx",
                sourceKey: "tx",
                scriptId: "s1",
                scriptName: "s1",
                actualPlatform: "tx",
                actualId: "m1",
                verifiedAt: 1,
                fromCache: false,
            };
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
            set: () => undefined,
            clear: () => undefined,
        },
        getWhenQualityMissing: () => "lower",
        getCrossSourceQuality: () => false,
        getDefaultQuality: () => fallbackQuality,
        isMediaCacheAvailable: () => true,
        lookupMediaCache: async (key) => {
            lookups.push(key);
            return cache[key] ?? null;
        },
        isLocalPlatform: (platform) => platform === "本地",
        logger: { logError: () => undefined },
    };
    return { deps, lookups, resolveCalls };
}

test("[R1-4] retryFailure 带 skipPlaybackCache：不再命中坏缓存、真去取址", async () => {
    // 缓存桩返回一条「坏缓存」（真实场景是文件损坏/半截，共用同一个 URL）
    const { deps, lookups, resolveCalls } = harness({
        "tx:m1:high": { url: "melodock-cache://local/broken" },
    });
    const service = createMediaSourceService(deps);

    const outcome = await service.retryFailure(song(), "high");

    assert.equal(outcome.ok, true);
    assert.equal(lookups.length, 0, "重试不应再查播放缓存（必须跳过坏缓存）");
    assert.equal(resolveCalls.count, 1, "重试必须真的重新取址一次");
    if (outcome.ok) {
        assert.equal(outcome.mediaSource?.url, "https://cdn.example/song.flac");
    }
});

test("[E27] 缓存命中返回用户档位（不是缓存里的原生档位）", async () => {
    const { deps } = harness({
        "tx:m1:high": { url: "melodock-cache://local/hit", native: "flac" },
    });
    const service = createMediaSourceService(deps);

    const result = await service.fetch(song(), "high");
    assert.equal(result.quality, "high", "currentQuality 必须是四档，不能写原生 flac");
    assert.equal(result.mediaSource?.url, "melodock-cache://local/hit");
});

test("[E27] 历史缓存双读：新键 miss 后按默认档位键命中", async () => {
    const { deps, lookups } = harness({
        // 旧版本把当前档位污染成原生档位时留下的键
        "tx:m1:standard": { url: "melodock-cache://local/legacy", native: "320k" },
    });
    const service = createMediaSourceService(deps);

    const result = await service.fetch(song(), "high");

    assert.deepEqual(lookups, ["tx:m1:high", "tx:m1:standard"], "必须先新键、再默认档位键");
    assert.equal(result.mediaSource?.url, "melodock-cache://local/legacy");
    assert.equal(result.quality, "high", "旧键命中也要返回当前用户档位");
});
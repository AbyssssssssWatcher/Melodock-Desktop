/**
 * @file common/__tests__/quality-guard.test.ts
 * @description
 * R1-1（E27）：`currentQuality` 只能是用户四档。
 *
 * 这里验证的是**纯判据**（生产写入点 `track-player.setup` / `setCurrentQuality`
 * 与 `media-source` 的缓存读都调用同一份）：
 * - 原生档位脏值必须回落四档；
 * - 回落后的值必须能构建出非空的取址阶梯（否则「修好了语义、取址却全空」更糟）；
 * - 历史缓存键双读顺序：新键 → 默认档位键，且去重。
 *
 * 运行：`npx tsx --test src/common/__tests__/quality-guard.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { USER_QUALITY_TIERS, isUserQuality, sanitizeUserQuality, resolvePlaybackQuality } from "../quality-guard";
import { CACHE_RETRY_COOLDOWN_MS, shouldRetryCacheFailure } from "../cache-retry-guard";
import { buildSourceLadder } from "@shared/lx-runtime/main/quality-map";
import { mediaCacheKeyCandidates } from "@/renderer/core/media-source/cache-key";

test("[E27] 原生档位脏值 flac → 回落默认档位，且取址阶梯不为空", () => {
    // 模拟持久化里是脚本原生档位（历史 bug 的现场值）
    const dirty = "flac";
    assert.equal(isUserQuality(dirty), false);

    const sanitized = sanitizeUserQuality(dirty, "high");
    assert.equal(sanitized, "high");
    assert.ok((USER_QUALITY_TIERS as readonly string[]).includes(sanitized));

    // 关键回归判据：回落后的四档仍能构建非空阶梯（不是把值改成 undefined 就完事）
    const ladder = buildSourceLadder(["128k", "320k", "flac"], { quality: sanitized });
    assert.ok(ladder.length > 0, "回落档位必须能构建非空取址阶梯");
});

test("[E27] 四档原样保留；非法 fallback 再兜底 standard", () => {
    for (const tier of USER_QUALITY_TIERS) {
        assert.equal(sanitizeUserQuality(tier, "low"), tier);
    }
    // fallback 本身也被污染时不能再把脏值传下去
    assert.equal(sanitizeUserQuality("master", "flac"), "standard");
    assert.equal(sanitizeUserQuality(undefined, undefined), "standard");
    assert.equal(sanitizeUserQuality("", "standard"), "standard");
});

test("[E27] 历史缓存键双读：新键 → 默认档位键，去重", () => {
    assert.deepEqual(mediaCacheKeyCandidates("tx", "m1", "high", "standard"), [
        "tx:m1:high",
        "tx:m1:standard",
    ]);
    // 两键相同（默认档位 == 当前档位）时不重复读
    assert.deepEqual(mediaCacheKeyCandidates("tx", "m1", "high", "high"), ["tx:m1:high"]);
    // 没有默认档位信息时只读新键（精简装配 / 单测）
    assert.deepEqual(mediaCacheKeyCandidates("tx", "m1", "high", undefined), ["tx:m1:high"]);
});

test("[R1-4] 坏缓存自动重取 30s 冷却，且从未重取过时允许", () => {
    const now = 1_000_000;
    assert.equal(shouldRetryCacheFailure(undefined, now), true);
    assert.equal(shouldRetryCacheFailure(now - 1_000, now), false, "冷却内不应重复自动重取");
    assert.equal(
        shouldRetryCacheFailure(now - CACHE_RETRY_COOLDOWN_MS, now),
        true,
        "冷却到时后应允许再试",
    );
    assert.equal(shouldRetryCacheFailure(now - CACHE_RETRY_COOLDOWN_MS - 1, now), true);
});

/**
 * 生产写入点的静态契约（**防「纯函数写好了、调用点没接」的假绿**）。
 *
 * 本仓库已有同类架构守卫（`platformNamePlaces` 按文件计数），这里只断言两条
 * 关键调用不是旧实现：
 * - `setup` 读持久化必须经过 `sanitizeUserQuality`；
 * - `setCurrentQuality` 必须写清洗后的值，而不是原样落 `quality`。
 * 若有人回退这两处，纯函数测试仍绿，但本用例会红。
 */
test("[E27] 生产写入点确实接了清洗（静态契约）", () => {
    const file = path.resolve(process.cwd(), "src/renderer/core/track-player/index.ts");
    const source = fs.readFileSync(file, "utf-8");

    assert.match(source, /sanitizeUserQuality\(rawPersistedQuality/, "setup 必须清洗持久化档位");
    assert.match(source, /setUserPreference\("currentQuality", safeQuality\)/, "setCurrentQuality 必须写清洗值");
    assert.doesNotMatch(
        source,
        /setUserPreference\("currentQuality", quality\)/,
        "不允许再把原始 quality 直接持久化",
    );
    assert.match(source, /shouldRetryCacheFailure\(lastRetryAt/, "坏缓存重取必须走 30s 冷却判据");
    assert.doesNotMatch(source, /cacheRetriedKey/, "不允许回退到「会话内永久粘住」的实现");
});

test("[R4-4] 下一首延续当前用户档位（不是回落 defaultQuality）", () => {
    // 自动播放：没传显式档位 → 用当前生效档位
    assert.equal(resolvePlaybackQuality(undefined, "high", "standard"), "high");
    // 手动切档：显式档位优先
    assert.equal(resolvePlaybackQuality("super", "high", "standard"), "super");
    // 没有当前档位（启动早期）→ 配置默认
    assert.equal(resolvePlaybackQuality(undefined, undefined, "high"), "high");
    // 非法值一律回落合法四档
    assert.equal(resolvePlaybackQuality("flac", "master", "standard"), "standard");
});

test("[R4-4] 生产取址确实走 resolvePlaybackQuality（静态契约）", () => {
    const file = path.resolve(process.cwd(), "src/renderer/core/track-player/index.ts");
    const source = fs.readFileSync(file, "utf-8");
    assert.match(source, /resolvePlaybackQuality\(/, "fetchMediaSource 必须用切档延续判据");
    assert.doesNotMatch(
        source,
        /quality \?\? defaultQuality/,
        "不允许回退到「没传档位就用默认档位」的旧实现",
    );
});
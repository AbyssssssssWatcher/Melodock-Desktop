/**
 * @file __tests__/fallback-sync.test.ts
 * @description
 * T05 兜底编排（`runLikeFallbackSync`）的纯单测：**顺序 / 跳过 / mirror / 只写一次**。
 *
 * 这里不碰 `like-sync/index.ts`（那层的「串行 + 代际 + 提示一次」由
 * `fallback-integration.test.ts` 覆盖），只测编排本身：
 * 1. 自身平台 `unsupported` → 落到下一顺位并成功（验收 ①）；
 * 2. 匹配失败（三条件不满足）→ **不许**给该平台写♥️（验收 ⑦）；
 * 3. 全失败 → 一条合并结果（提示次数由调用方保证，验收 ③ 的编排侧）；
 * 4. mirror 命中时优先于 `LIKE_FALLBACK_ORDER`（验收 ④）；
 * 5. mirror 指向已登出平台 → 失效并回落到正常顺序（验收 ⑤）。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/fallback-sync.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { ISetSongLikedResult } from "@shared/platform-adapter/main/types";

import { runLikeFallbackSync, type ILikeFallbackMatchOutcome } from "../fallback-sync";
import { createLikeFallbackMirror, createMemoryMirrorBackend } from "../fallback-mirror";
import type { LikeFallbackPlatform } from "../fallback-order";

/** 一次写调用（断言用） */
interface IWriteCall {
    platform: LikeFallbackPlatform;
    songId: string;
    isSource: boolean;
}

/**
 * 造写桩。
 *
 * @param handler 平台 → 结果（默认成功）
 * @returns 写函数 + 调用记录
 */
function makeWrite(
    handler: (platform: LikeFallbackPlatform, songId: string) => ISetSongLikedResult = () => ({
        ok: true,
        reason: "ok",
    }),
): { write: (platform: LikeFallbackPlatform, songId: string, isSource: boolean) => Promise<ISetSongLikedResult>; calls: IWriteCall[] } {
    const calls: IWriteCall[] = [];
    return {
        calls,
        write: async (platform, songId, isSource) => {
            calls.push({ platform, songId, isSource });
            return handler(platform, songId);
        },
    };
}

/**
 * 造匹配桩：按平台返回固定 id（`null` = 匹配不到）。
 *
 * @param map 平台 → id / null（未列出的平台返回 null）
 * @returns 匹配函数 + 调用记录
 */
function makeMatch(map: Partial<Record<LikeFallbackPlatform, string | null>>): {
    matchToPlatform: (platform: LikeFallbackPlatform) => Promise<ILikeFallbackMatchOutcome>;
    calls: LikeFallbackPlatform[];
} {
    const calls: LikeFallbackPlatform[] = [];
    return {
        calls,
        matchToPlatform: async (platform) => {
            calls.push(platform);
            const id = map[platform];
            return id ? { matchedId: id } : { matchedId: null, reason: "歌名/歌手/时长不满足" };
        },
    };
}

/** 所有平台都能匹配到 `跨平台-<平台>` 的匹配桩 */
function matchAll(): ReturnType<typeof makeMatch> {
    return makeMatch({
        tx: "tx-matched",
        wy: "wy-matched",
        kg: "kg-matched",
        qishui: "qishui-matched",
        bodian: "bodian-matched",
    });
}

test("[fallback] 自身平台 unsupported → 落到下一顺位（tx）并成功，且**只写一次**", async () => {
    const { write, calls } = makeWrite((platform) =>
        platform === "wy"
            ? { ok: false, reason: "unsupported", detail: "kg-write-unverified" }
            : { ok: true, reason: "ok" },
    );
    const matcher = matchAll();
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend, { now: () => 1_000 });

    const outcome = await runLikeFallbackSync({
        songKey: "wy:100",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "100",
        // 自身平台不需要匹配；跨平台一律命中
        matchToPlatform: matcher.matchToPlatform,
        write,
        mirror,
    });

    assert.equal(outcome.exhausted, false);
    assert.equal(outcome.result.ok, true);
    assert.equal(outcome.platform, "tx", "自身平台失败后应落到兜底顺序第一位（tx）");
    assert.deepEqual(
        calls.map((call) => call.platform),
        ["wy", "tx"],
        "自身平台先试，成功后立刻停（不许再写 kg / qishui / bodian）",
    );
    assert.deepEqual(calls[1], { platform: "tx", songId: "tx-matched", isSource: false });
    assert.deepEqual(matcher.calls, ["tx"], "只有跨平台那次才需要匹配");

    // 记忆：记住了「这首歌上次落地在 tx」，下次优先它
    assert.deepEqual(mirror.get("wy:100"), {
        platform: "tx",
        songId: "tx-matched",
        updatedAt: 1_000,
    });
});

test("[fallback] 匹配失败（三条件不满足）→ **不许**给该平台写♥️，继续下一家", async () => {
    const { write, calls } = makeWrite((platform) =>
        platform === "wy"
            ? { ok: false, reason: "failed", detail: "500" }
            : { ok: true, reason: "ok" },
    );
    // tx / kg 都匹配不到（歌名或时长不满足），只有 wy 之后的 qishui 命中
    const matcher = makeMatch({ tx: null, kg: null, qishui: "qishui-matched" });
    const mirror = createLikeFallbackMirror(createMemoryMirrorBackend());

    const outcome = await runLikeFallbackSync({
        songKey: "wy:200",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "200",
        matchToPlatform: matcher.matchToPlatform,
        write,
        mirror,
    });

    assert.deepEqual(
        calls.map((call) => call.platform),
        ["wy", "qishui"],
        "tx / kg 匹配不到 → 一个写请求都不发（给错的歌点♥️是历史事故）",
    );
    assert.equal(outcome.result.ok, true);
    assert.equal(outcome.platform, "qishui");
    assert.deepEqual(
        outcome.attempts.map((attempt) => [attempt.platform, attempt.outcome]),
        [
            ["wy", "failed"],
            ["tx", "no_match"],
            ["kg", "no_match"],
            ["qishui", "ok"],
        ],
    );
});

test("[fallback] 全部失败 → 一条合并结果（attempts 覆盖五家，结果带 exhausted 标记）", async () => {
    const { write, calls } = makeWrite((platform) => {
        if (platform === "wy") {
            return { ok: false, reason: "not_logged_in", detail: "no-cookie" };
        }
        return { ok: false, reason: "not_logged_in", detail: "no-cookie" };
    });
    const matcher = matchAll();

    const outcome = await runLikeFallbackSync({
        songKey: "wy:300",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "300",
        matchToPlatform: matcher.matchToPlatform,
        write,
    });

    assert.equal(outcome.exhausted, true);
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.result.reason, "not_logged_in", "全部未登录 → 归因未登录");
    assert.match(outcome.result.detail ?? "", /^fallback_exhausted:/);
    assert.deepEqual(
        calls.map((call) => call.platform),
        ["wy", "tx", "kg", "qishui", "bodian"],
        "五家都要试（未登录平台同样参与兜底，产品决策 ②）",
    );
    assert.equal(outcome.platform, "bodian", "全失败时 = 最后一个尝试的平台");
});

test("[fallback] mirror 命中时优先于 LIKE_FALLBACK_ORDER（自身平台之后立刻试它）", async () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend, { now: () => 500 });
    mirror.remember({ songKey: "wy:400", platform: "kg", songId: "kg-hash-400" });

    const { write, calls } = makeWrite((platform) =>
        platform === "wy" ? { ok: false, reason: "failed" } : { ok: true, reason: "ok" },
    );
    const matcher = matchAll();

    const outcome = await runLikeFallbackSync({
        songKey: "wy:400",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "400",
        matchToPlatform: matcher.matchToPlatform,
        write,
        mirror,
    });

    assert.deepEqual(
        calls.map((call) => call.platform),
        ["wy", "kg"],
        "mirror=kg 必须排在 tx 前面（验收 ④）",
    );
    assert.equal(outcome.platform, "kg");
});

test("[fallback] mirror 指向已登出平台 → 不发请求直接失效，回落到正常顺序（验收 ⑤）", async () => {
    const backend = createMemoryMirrorBackend();
    let clock = 1_000;
    const mirror = createLikeFallbackMirror(backend, { now: () => clock });
    mirror.remember({ songKey: "wy:500", platform: "kg", songId: "kg-hash-500" });

    const { write, calls } = makeWrite((platform) =>
        platform === "wy" ? { ok: false, reason: "failed" } : { ok: true, reason: "ok" },
    );
    const matcher = matchAll();
    /** kg 已登出（探到 false），其它平台可用 */
    const probed: LikeFallbackPlatform[] = [];

    const outcome = await runLikeFallbackSync({
        songKey: "wy:500",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "500",
        matchToPlatform: matcher.matchToPlatform,
        write,
        mirror,
        isPlatformUsable: (platform) => {
            probed.push(platform);
            return platform !== "kg";
        },
    });

    assert.deepEqual(probed, ["kg"], "只探记忆里那一家");
    assert.equal(outcome.mirrorInvalidated, true, "记忆必须当场失效");
    assert.deepEqual(
        mirror.get("wy:500"),
        { platform: "tx", songId: "tx-matched", updatedAt: 1_000 },
        "kg 的旧记忆被丢掉，只留这次真正落地的 tx（新记忆只记成功那家）",
    );
    assert.deepEqual(
        calls.map((call) => call.platform),
        ["wy", "tx"],
        "失效后回到正常顺序（wy → tx），不许再试 kg",
    );
});

test("[fallback] 记忆里那家写请求回 not_logged_in → 当场失效（下次不再白试）", async () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend, { now: () => 900 });
    mirror.remember({ songKey: "wy:600", platform: "kg", songId: "kg-600" });

    const { write } = makeWrite((platform) => {
        if (platform === "wy") {
            return { ok: false, reason: "failed" };
        }
        if (platform === "kg") {
            return { ok: false, reason: "not_logged_in" };
        }
        return { ok: true, reason: "ok" };
    });

    const outcome = await runLikeFallbackSync({
        songKey: "wy:600",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "600",
        matchToPlatform: matchAll().matchToPlatform,
        write,
        mirror,
    });

    assert.equal(outcome.mirrorInvalidated, true);
    assert.deepEqual(
        mirror.get("wy:600"),
        { platform: "tx", songId: "tx-matched", updatedAt: 900 },
        "记忆里那家（kg）失效了；这次真正落地的 tx 成为新记忆",
    );
    assert.equal(outcome.platform, "tx");
});

test("[fallback] 没有匹配能力（matcher 缺失）→ 跨平台全 skipped，只写自身平台", async () => {
    const { write, calls } = makeWrite(() => ({ ok: false, reason: "unsupported" }));

    const outcome = await runLikeFallbackSync({
        songKey: "wy:700",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "700",
        write,
    });

    assert.deepEqual(calls.map((call) => call.platform), ["wy"]);
    assert.equal(outcome.exhausted, true);
    assert.equal(
        outcome.attempts.filter((attempt) => attempt.outcome === "skipped").length,
        4,
        "其余四家都必须明确记为 skipped:no_matcher",
    );
});

test("[fallback] crossTargets 可选参数：只在给定平台里兜底（自身平台不受限）", async () => {
    const { write, calls } = makeWrite((platform) => {
        if (platform === "wy") {
            return { ok: false, reason: "unsupported" };
        }
        return { ok: false, reason: "not_logged_in" };
    });

    const outcome = await runLikeFallbackSync({
        songKey: "wy:1200",
        liked: true,
        sourcePlatform: "wy",
        sourceSongId: "1200",
        crossTargets: ["kg"],
        matchToPlatform: matchAll().matchToPlatform,
        write,
    });

    assert.deepEqual(calls.map((call) => call.platform), ["wy", "kg"], "只试 kg，不许试 tx / qishui / bodian");
    assert.equal(outcome.exhausted, true);
});

test("[fallback] 取消收藏成功在记忆那家 → 记忆失效；成功在别家 → 记忆保留", async () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend, { now: () => 1_200 });
    mirror.remember({ songKey: "qishui:800", platform: "tx", songId: "tx-800" });

    // 取消收藏：自身平台（qishui）成功
    const first = makeWrite(() => ({ ok: true, reason: "ok" }));
    await runLikeFallbackSync({
        songKey: "qishui:800",
        liked: false,
        sourcePlatform: "qishui",
        sourceSongId: "800",
        matchToPlatform: matchAll().matchToPlatform,
        write: first.write,
        mirror,
    });
    assert.deepEqual(
        mirror.get("qishui:800"),
        { platform: "tx", songId: "tx-800", updatedAt: 1_200 },
        "取消收藏只落了自身平台，记忆（tx）还有效，不该被清",
    );

    // 取消收藏：自身平台失败 → 落到记忆那家（tx）成功 → 记忆失效
    const second = makeWrite((platform) =>
        platform === "qishui" ? { ok: false, reason: "not_logged_in" } : { ok: true, reason: "ok" },
    );
    const outcome = await runLikeFallbackSync({
        songKey: "qishui:800",
        liked: false,
        sourcePlatform: "qishui",
        sourceSongId: "800",
        matchToPlatform: matchAll().matchToPlatform,
        write: second.write,
        mirror,
    });
    assert.deepEqual(second.calls.map((call) => call.platform), ["qishui", "tx"]);
    assert.equal(outcome.platform, "tx");
    assert.equal(mirror.get("qishui:800"), null, "记忆那家已被取消收藏 → 记忆必须清掉");
});
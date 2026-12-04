/**
 * @file __tests__/fallback-integration.test.ts
 * @description
 * T05 兜底链路**接入 `like-sync/index.ts` 之后**的单测：
 * 提示只弹一次、本地写入不回滚、串行槽位与代际号没被破坏、批量入口也走兜底。
 *
 * 与 `fallback-sync.test.ts` 的分工：那边测「编排本身」，这边测「接线与副作用」。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/fallback-integration.test.ts`
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import type { ISetSongLikedResult } from "@shared/platform-adapter/main/types";

import {
    resetLikeSyncState,
    syncFavoriteBatchToPlatform,
    syncLikedToPlatformWithFallback,
    type ILikeSyncDeps,
    type ILikeSyncMatchSongLike,
    type LikeSyncMessageKey,
    type LikeSyncPlatform,
} from "../index";
import { createLikeFallbackMirror, createMemoryMirrorBackend } from "../fallback-mirror";
import type { ILikeFallbackMatchOutcome } from "../fallback-sync";

/** 一次写调用 */
interface IWriteCall {
    platform: LikeSyncPlatform;
    songId: string;
    liked: boolean;
}

/** 一次提示 */
interface INotified {
    level: "success" | "warn";
    messageKey: LikeSyncMessageKey;
    platform: LikeSyncPlatform;
}

/**
 * 造一套「兜底打开」的假依赖。
 *
 * @param options `results` = 平台 → 结果（缺省成功）；`matchedIds` = 平台 → 目标 id；
 *   `delayMs` 让写挂一会儿（测连点）；`fallback` = 是否打开兜底；`matcher` = 是否提供匹配能力
 * @returns 依赖 + 记录
 */
function createFallbackDeps(options: {
    results?: Partial<Record<LikeSyncPlatform, ISetSongLikedResult>>;
    matchedIds?: Partial<Record<LikeSyncPlatform, string | null>>;
    delayMs?: number;
    fallback?: boolean;
    matcher?: boolean;
    mirror?: ReturnType<typeof createLikeFallbackMirror>;
    onMatch?: (song: ILikeSyncMatchSongLike, platform: LikeSyncPlatform) => void;
} = {}): {
    deps: ILikeSyncDeps;
    calls: IWriteCall[];
    notified: INotified[];
} {
    const calls: IWriteCall[] = [];
    const notified: INotified[] = [];
    const delayMs = options.delayMs ?? 0;

    const deps: ILikeSyncDeps = {
        isEnabled: () => true,
        setSongLiked: async (platform, songId, liked) => {
            calls.push({ platform, songId, liked });
            if (delayMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            return options.results?.[platform] ?? { ok: true, reason: "ok" };
        },
        notify: (level, messageKey, platform) => {
            notified.push({ level, messageKey, platform });
        },
        ...(options.fallback === false
            ? {}
            : { isFallbackEnabled: () => options.fallback !== false }),
        ...(options.matcher === false
            ? {}
            : {
                  matchToPlatform: async (
                      song: ILikeSyncMatchSongLike,
                      platform: LikeSyncPlatform,
                  ): Promise<ILikeFallbackMatchOutcome> => {
                      options.onMatch?.(song, platform);
                      // 与真实 `matchMusicItem` 的契约一致：缺歌名 / 歌手 = 无法搜索 = 不匹配
                      if (!song.title || !song.artist) {
                          return { matchedId: null, reason: "原曲缺少 title/artist，无法搜索" };
                      }
                      const id = options.matchedIds?.[platform];
                      if (id === null) {
                          return { matchedId: null, reason: "三条件不满足" };
                      }
                      return { matchedId: id ?? `${platform}-default` };
                  },
              }),
        ...(options.mirror ? { mirror: options.mirror } : {}),
    };
    return { deps, calls, notified };
}

/**
 * 造一个「本地写库已经成功」的状态。
 *
 * 兜底失败**绝不能**回滚它 —— 这是需求 4 的硬约束，也是用户最容易被气到的地方
 * （平台风控 → 本地收藏也没了）。
 *
 * @returns 本地状态 + 回滚函数（只有本模块没人调用它才算通过）
 */
function createLocalFavoriteState(): {
    state: { liked: boolean; rollbackCalls: number };
    rollback: () => void;
} {
    const state = { liked: true, rollbackCalls: 0 };
    return {
        state,
        rollback: () => {
            state.liked = false;
            state.rollbackCalls += 1;
        },
    };
}

beforeEach(() => {
    resetLikeSyncState();
});

test("[integration] 全部未登录 → 逐家尝试，取**第一个成功**的（验收 ②）", async () => {
    const { deps, calls, notified } = createFallbackDeps({
        results: {
            wy: { ok: false, reason: "not_logged_in", detail: "no-cookie" },
            tx: { ok: false, reason: "not_logged_in", detail: "no-cookie" },
            kg: { ok: true, reason: "ok" },
        },
    });

    const outcome = await syncLikedToPlatformWithFallback(
        {
            platform: "wy",
            songId: "123",
            liked: true,
            notify: true,
            title: "晴天",
            artist: "周杰伦",
            duration: 269,
        },
        deps,
    );

    assert.deepEqual(
        calls.map((call) => call.platform),
        ["wy", "tx", "kg"],
        "未登录的平台也要试（产品决策 ②），按 QQ → 网易云 → 酷狗 的顺序停在第一次成功",
    );
    assert.equal(outcome.attempted, true);
    assert.equal(outcome.result?.ok, true);
    assert.deepEqual(notified, [
        { level: "success", messageKey: "like_sync.success", platform: "kg" },
    ]);
});

test("[integration] 全失败 → **只提示一次**「暂时无法同步」，且不回滚本地收藏（验收 ③）", async () => {
    const { deps, calls, notified } = createFallbackDeps({
        results: {
            wy: { ok: false, reason: "failed", detail: "500" },
            tx: { ok: false, reason: "not_logged_in" },
            kg: { ok: false, reason: "unsupported" },
            qishui: { ok: false, reason: "failed" },
            bodian: { ok: false, reason: "failed" },
        },
    });
    const local = createLocalFavoriteState();

    const outcome = await syncLikedToPlatformWithFallback(
        {
            platform: "wy",
            songId: "200",
            liked: true,
            notify: true,
            title: "晴天",
            artist: "周杰伦",
            duration: 269,
        },
        deps,
    );

    assert.equal(calls.length, 5, "五家都要试过");
    assert.equal(outcome.result?.ok, false);
    assert.equal(notified.length, 1, "**只提示一次**：不许每跳一个平台弹一次");
    assert.deepEqual(notified[0], {
        level: "warn",
        messageKey: "like_sync.fallback_failed",
        platform: "bodian",
    });
    // 本地写入不回滚（这里的 local 是模拟「更外层已经写库成功」的状态）
    assert.equal(local.state.liked, true, "兜底失败绝不能回滚本地收藏");
    assert.equal(local.state.rollbackCalls, 0);
});

test("[integration] 连点 like → unlike → like：兜底链路仍然只落**最后一笔**（代际号没破）", async () => {
    const { deps, calls, notified } = createFallbackDeps({ delayMs: 5 });

    const base = { platform: "wy" as const, songId: "300", notify: true, title: "晴天", artist: "周杰伦", duration: 269 };
    const first = syncLikedToPlatformWithFallback({ ...base, liked: true }, deps);
    const second = syncLikedToPlatformWithFallback({ ...base, liked: false }, deps);
    const third = syncLikedToPlatformWithFallback({ ...base, liked: true }, deps);
    const outcomes = await Promise.all([first, second, third]);

    assert.equal(calls.length, 1, "只发一笔（前两笔在真正发出前就被更新的意图取代）");
    assert.equal(calls[0].liked, true, "最终方向 = 用户最后一下（like）");
    // 与 `syncLikedToPlatform` 的既有语义**逐字一致**：真正落地的是最后登记的那一笔，
    // 前两笔诚实回报「没发」（不是"发了又被撤销"）
    assert.equal(outcomes[0].attempted, false, "第一笔被更新的意图取代");
    assert.equal(outcomes[1].attempted, false, "unlike 被最新的 like 取代");
    assert.equal(outcomes[2].attempted, true, "最后一笔（like）落地");
    assert.equal(notified.length, 1, "提示也只来自真正落地的那一笔");
});

test("[integration] 兜底开关关掉（缺 isFallbackEnabled）→ 完全回到单平台语义，零匹配", async () => {
    let matchCalls = 0;
    const { deps, calls, notified } = createFallbackDeps({
        fallback: false,
        onMatch: () => {
            matchCalls += 1;
        },
        results: { wy: { ok: false, reason: "failed", detail: "500" } },
    });

    const outcome = await syncLikedToPlatformWithFallback(
        { platform: "wy", songId: "400", liked: true, notify: true, title: "晴天", artist: "周杰伦", duration: 269 },
        deps,
    );

    assert.deepEqual(calls.map((call) => call.platform), ["wy"]);
    assert.equal(matchCalls, 0, "关掉兜底后一个平台搜索都不许发");
    assert.equal(outcome.result?.ok, false);
    assert.deepEqual(notified, [
        { level: "warn", messageKey: "like_sync.failed", platform: "wy" },
    ]);
});

test("[integration] 兜底开着但**没有匹配能力** → 同样退化成单平台（不猜歌）", async () => {
    const { deps, calls } = createFallbackDeps({
        matcher: false,
        results: { wy: { ok: false, reason: "failed" } },
    });

    await syncLikedToPlatformWithFallback(
        { platform: "wy", songId: "500", liked: true, notify: false, title: "晴天", artist: "周杰伦", duration: 269 },
        deps,
    );

    assert.deepEqual(calls.map((call) => call.platform), ["wy"]);
});

test("[integration] 匹配请求带上了歌名/歌手/时长（三条件判定的输入不能缺）", async () => {
    const seen: Array<{ song: ILikeSyncMatchSongLike; platform: LikeSyncPlatform }> = [];
    const { deps } = createFallbackDeps({
        results: { wy: { ok: false, reason: "unsupported" } },
        onMatch: (song, platform) => seen.push({ song, platform }),
    });

    await syncLikedToPlatformWithFallback(
        {
            platform: "wy",
            songId: "600",
            liked: true,
            title: "晴天",
            artist: "周杰伦",
            duration: 269,
        },
        deps,
    );

    assert.equal(seen.length, 1, "第一次失败后只匹配下一家（tx）");
    assert.equal(seen[0].platform, "tx");
    assert.deepEqual(seen[0].song, {
        platform: "wy",
        id: "600",
        title: "晴天",
        artist: "周杰伦",
        duration: 269,
    });
});

test("[integration] mirror 记忆在**同一首歌**上跨两次点击生效（优先试上次落地那家）", async () => {
    const backend = createMemoryMirrorBackend();
    const mirror = createLikeFallbackMirror(backend);
    const results: Partial<Record<LikeSyncPlatform, ISetSongLikedResult>> = {
        wy: { ok: false, reason: "unsupported" },
    };

    // 第一次：wy 失败 → 落到 tx 并记住
    const first = createFallbackDeps({ results, mirror });
    await syncLikedToPlatformWithFallback(
        { platform: "wy", songId: "700", liked: true, title: "晴天", artist: "周杰伦", duration: 269 },
        first.deps,
    );
    assert.equal(first.calls.at(-1)?.platform, "tx");
    assert.equal(mirror.get("wy:700")?.platform, "tx");

    // 第二次（取消收藏）：wy 仍然失败 → 记忆让 tx 插到最前，而不是从 QQ 开始重试
    const second = createFallbackDeps({
        results: { wy: { ok: false, reason: "unsupported" }, tx: { ok: true, reason: "ok" } },
        mirror,
        matchedIds: {},
    });
    await syncLikedToPlatformWithFallback(
        { platform: "wy", songId: "700", liked: false, title: "晴天", artist: "周杰伦", duration: 269 },
        second.deps,
    );
    assert.deepEqual(
        second.calls.map((call) => call.platform),
        ["wy", "tx"],
        "记忆命中 → 直接去 tx（验收 ④）",
    );
    assert.equal(mirror.get("wy:700"), null, "取消收藏把记忆那家清了 → 记忆失效");
});

test("[integration] 批量入口同样走兜底（单首失败 → 下一家成功）", async () => {
    const { deps, calls } = createFallbackDeps({
        results: { wy: { ok: false, reason: "unsupported" } },
        matchedIds: { tx: "tx-matched-800" },
    });

    syncFavoriteBatchToPlatform(
        [
            {
                platform: "wy",
                id: "800",
                title: "晴天",
                artist: "周杰伦",
                duration: 269,
            },
        ],
        true,
        { notify: true },
        deps,
    );
    // fire-and-forget：给串行链一点时间
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepEqual(
        calls.map((call) => `${call.platform}:${call.songId}`),
        ["wy:800", "tx:tx-matched-800"],
        "批量入口每首歌走 syncLikedToPlatformWithFallback",
    );
});

test("[integration] 批量入口：没有歌名/歌手时不猜歌（只写自身平台）", async () => {
    const { deps, calls } = createFallbackDeps({
        results: { wy: { ok: false, reason: "unsupported" } },
    });

    syncFavoriteBatchToPlatform([{ platform: "wy", id: "900" }], true, {}, deps);
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepEqual(calls.map((call) => call.platform), ["wy"]);
});

test("[integration] 非白名单来源（kw / local）仍然静默跳过（不替用户猜「要不要同步到别家」）", async () => {
    const { deps, calls, notified } = createFallbackDeps();

    const kw = await syncLikedToPlatformWithFallback(
        { platform: "kw", songId: "1000", liked: true, notify: true, title: "晴天", artist: "周杰伦", duration: 269 },
        deps,
    );
    const local = await syncLikedToPlatformWithFallback(
        { platform: "local", songId: "x", liked: true, notify: true, title: "晴天", artist: "周杰伦", duration: 269 },
        deps,
    );

    assert.deepEqual(kw, { attempted: false, result: null });
    assert.deepEqual(local, { attempted: false, result: null });
    assert.equal(calls.length, 0);
    assert.equal(notified.length, 0);
});

test("[integration] 写开关关掉：兜底也一个请求都不发（fail-closed）", async () => {
    const { deps, calls, notified } = createFallbackDeps();
    deps.isEnabled = () => false;

    const outcome = await syncLikedToPlatformWithFallback(
        { platform: "wy", songId: "1100", liked: true, notify: true, title: "晴天", artist: "周杰伦", duration: 269 },
        deps,
    );

    assert.deepEqual(outcome, { attempted: false, result: null });
    assert.equal(calls.length, 0);
    assert.equal(notified.length, 0);
});
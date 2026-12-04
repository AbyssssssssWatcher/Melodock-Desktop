/**
 * @file __tests__/like-sync.test.ts
 * @description
 * 「点♥️ → 同步到平台账号」渲染层编排的单测（**不 mock 网络，mock 到桥这一层**）。
 *
 * 覆盖 5 条硬需求：
 * 1. 开关关闭 → **零调用**（一个写请求都不发，也不读凭证）；
 * 2. 平台不在 `wy` / `tx` / `kg` → **跳过**（不提示、不报错）；
 * 3. 连点 → **只发一次**（同一 `platform:id` 相同方向合并）；
 * 4. 失败 → 结果如实返回，**绝不抛异常**（调用点才能 fire-and-forget，本地收藏也不会回滚）；
 * 5. 提示只在 `notify: true` 时出现，且四种结果各有各的文案。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/like-sync.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    LIKE_SYNC_PLATFORMS,
    MAX_PLATFORM_SYNC_BATCH,
    MAX_PLATFORM_UNSYNC_BATCH,
    resetLikeSyncState,
    syncFavoriteBatchToPlatform,
    syncLikedToPlatform,
    type ILikeSyncDeps,
    type LikeSyncMessageKey,
    type LikeSyncPlatform,
} from "../index";
import type { ISetSongLikedResult } from "@shared/platform-adapter/main/types";

/** 一次 `setSongLiked` 调用 */
interface ICall {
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
 * 造一组可观测的假依赖。
 *
 * @param options `enabled` 开关；`result` 桥返回；`delayMs` 让请求挂一会儿（测连点合并）
 * @returns 依赖 + 记录
 */
function createDeps(options: {
    enabled?: boolean;
    result?: ISetSongLikedResult;
    delayMs?: number;
} = {}): { deps: ILikeSyncDeps; calls: ICall[]; notified: INotified[] } {
    const calls: ICall[] = [];
    const notified: INotified[] = [];
    const result: ISetSongLikedResult = options.result ?? { ok: true, reason: "ok" };
    const delayMs = options.delayMs ?? 0;

    const deps: ILikeSyncDeps = {
        isEnabled: () => options.enabled !== false,
        setSongLiked: async (platform, songId, liked) => {
            calls.push({ platform, songId, liked });
            if (delayMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            return result;
        },
        notify: (level, messageKey, platform) => {
            notified.push({ level, messageKey, platform });
        },
    };
    return { deps, calls, notified };
}

test("[like-sync] 开关关闭：零调用（连 isEnabled 之后什么都不做）", async () => {
    resetLikeSyncState();
    const { deps, calls, notified } = createDeps({ enabled: false });

    const outcome = await syncLikedToPlatform(
        { platform: "wy", songId: "123", liked: true, notify: true },
        deps,
    );

    assert.deepEqual(outcome, { attempted: false, result: null });
    assert.equal(calls.length, 0, "关掉开关后不能有任何写请求");
    assert.equal(notified.length, 0);
});

test("[like-sync] 读开关抛异常：按「关闭」处理（fail-closed），且**不抛出去**", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();
    /**
     * 回归用例（QA 发现的真实缺陷）：`deps.isEnabled()` 原先在 try 之外调用，
     * 默认实现要 require `@shared/app-config/renderer` 再读配置 —— 配置损坏 / 模块
     * 未就绪时它一抛，本函数就 reject，而所有调用点都是 `void sync...()`，
     * 于是变成一条没人接的 unhandled rejection。
     */
    deps.isEnabled = () => {
        throw new Error("app-config 未就绪");
    };

    const outcome = await syncLikedToPlatform(
        { platform: "wy", songId: "456", liked: true, notify: true },
        deps,
    );

    assert.deepEqual(outcome, { attempted: false, result: null });
    assert.equal(calls.length, 0, "读不到用户意图时不能替用户授权写");
});

test("[like-sync] 弹提示抛异常：同步结果照常返回（提示失败不影响收藏）", async () => {
    resetLikeSyncState();
    const { deps } = createDeps();
    deps.notify = () => {
        throw new Error("toast 未挂载");
    };

    const outcome = await syncLikedToPlatform(
        { platform: "wy", songId: "789", liked: true, notify: true },
        deps,
    );

    assert.equal(outcome.attempted, true);
    assert.equal(outcome.result?.ok, true);
});

test("[like-sync] 平台不在白名单（kw/local/空/B站）：静默跳过（不提示、不报错）", async () => {
    resetLikeSyncState();
    // 1.2.0：`qishui` / `bodian` 已有写实现，从「跳过」名单移到白名单
    for (const platform of ["kw", "local", "", "bilibili"]) {
        const { deps, calls, notified } = createDeps();
        const outcome = await syncLikedToPlatform(
            { platform, songId: "123", liked: true, notify: true },
            deps,
        );
        assert.deepEqual(outcome, { attempted: false, result: null }, `${platform} 应跳过`);
        assert.equal(calls.length, 0);
        assert.equal(notified.length, 0);
    }
});

test("[like-sync] 白名单恰好是 wy/tx/kg/qishui/bodian", () => {
    // 1.2.0：汽水 / 波点的 `setSongLiked` 已实现，白名单同步扩到五家。
    // `kw` 仍然没有写端点，**不许**加进来（加了只会让用户看到一次注定失败的写）。
    assert.deepEqual([...LIKE_SYNC_PLATFORMS], ["wy", "tx", "kg", "qishui", "bodian"]);
});

test("[like-sync] 空歌曲 id：跳过（脏数据不打扰用户）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();
    const outcome = await syncLikedToPlatform({ platform: "wy", songId: "  ", liked: true }, deps);
    assert.deepEqual(outcome, { attempted: false, result: null });
    assert.equal(calls.length, 0);
});

test("[like-sync] 平台大小写 / 空白要归一（' WY ' 也算 wy）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();
    await syncLikedToPlatform({ platform: " WY ", songId: "42", liked: true }, deps);
    assert.deepEqual(calls, [{ platform: "wy", songId: "42", liked: true }]);
});

test("[like-sync] 取消喜欢 → liked: false（双向同步）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();
    await syncLikedToPlatform({ platform: "tx", songId: "0039MnYb0qxYhV", liked: false }, deps);
    assert.deepEqual(calls, [{ platform: "tx", songId: "0039MnYb0qxYhV", liked: false }]);
});

test("[like-sync] 连点（同一首、同方向）：只发一次；被取代的那几次如实回报「没发」", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps({ delayMs: 20 });

    const [first, second, third] = await Promise.all([
        syncLikedToPlatform({ platform: "wy", songId: "999", liked: true }, deps),
        syncLikedToPlatform({ platform: "wy", songId: "999", liked: true }, deps),
        syncLikedToPlatform({ platform: "wy", songId: "999", liked: true }, deps),
    ]);

    assert.equal(calls.length, 1, "三连点只能产生一次写请求");
    // 「最新意图胜出」：真正发出去的是最后一次登记的那笔
    assert.equal(third.result?.ok, true);
    // 被更新的意图取代：都没有替它们发请求，`attempted` 必须诚实为 false
    assert.equal(first.attempted, false);
    assert.equal(second.attempted, false);
});

test("[like-sync] 连点后请求已结束：再点会重新发（不永久去重）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();

    await syncLikedToPlatform({ platform: "wy", songId: "1000", liked: true }, deps);
    await syncLikedToPlatform({ platform: "wy", songId: "1000", liked: true }, deps);

    assert.equal(calls.length, 2, "第一笔结束后就不该再合并（否则用户取消后再收藏永远写不进去）");
});

test("[like-sync] 同一突发窗口内反方向连点（like→unlike）：只落**最后**那一下（unlike）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps({ delayMs: 15 });

    /**
     * 为什么只落一笔是对的：写接口传的是**绝对目标状态**（`like: true/false`），
     * 不是「切换」。所以只要最后一笔落地，平台状态就与「用户最后一次意图」一致，
     * 中间那些点击没有信息量（少一次请求 = 少一分风控暴露）。
     */
    await Promise.all([
        syncLikedToPlatform({ platform: "tx", songId: "mid1", liked: true }, deps),
        syncLikedToPlatform({ platform: "tx", songId: "mid1", liked: false }, deps),
    ]);

    assert.deepEqual(calls, [{ platform: "tx", songId: "mid1", liked: false }]);
});

test("[like-sync] 奇数连点 like→unlike→like：平台最终落地 = **用户最后一次意图**（like）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps({ delayMs: 20 });

    /**
     * 回归用例（QA 发现的真实缺陷）：
     * 旧实现「同方向合并」会把第 3 次 like 合进第 1 笔，而第 2 笔 unlike 照样落地，
     * 于是「平台 = 未收藏 / 本地 = 已收藏」—— 用户最后那一下被吃掉。
     */
    await Promise.all([
        syncLikedToPlatform({ platform: "wy", songId: "odd-1", liked: true }, deps),
        syncLikedToPlatform({ platform: "wy", songId: "odd-1", liked: false }, deps),
        syncLikedToPlatform({ platform: "wy", songId: "odd-1", liked: true }, deps),
    ]);
    // 让串行链彻底排空
    await new Promise((resolve) => setTimeout(resolve, 80));

    const lastCall = calls.at(-1);
    assert.equal(lastCall?.liked, true, "最后落地的一笔必须是最后一次点击的方向");
    assert.equal(
        calls.filter((call) => call.liked === false).length,
        0,
        "中间那次 unlike 应被「更新的意图」作废，一次都不该发",
    );
});

test("[like-sync] 慢请求下的 5 次连点：只落一笔，方向 = 最后一次", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps({ delayMs: 30 });

    await Promise.all(
        [true, false, true, false, true].map((liked) =>
            syncLikedToPlatform({ platform: "tx", songId: "odd-2", liked }, deps),
        ),
    );
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.equal(calls.length, 1, "5 连点只该落一笔（第 1 笔立刻发，其余全被最新意图取代）");
    assert.equal(calls[0].liked, true);
});

test("[like-sync] 失败：如实返回，不抛异常，也不谎报成功", async () => {
    resetLikeSyncState();
    const { deps } = createDeps({ result: { ok: false, reason: "failed", detail: "code=403" } });

    const outcome = await syncLikedToPlatform(
        { platform: "wy", songId: "555", liked: true },
        deps,
    );

    assert.deepEqual(outcome, {
        attempted: true,
        result: { ok: false, reason: "failed", detail: "code=403" },
    });
});

test("[like-sync] 桥抛异常：收敛成 failed（fire-and-forget 不会变成 unhandled rejection）", async () => {
    resetLikeSyncState();
    const calls: ICall[] = [];
    const deps: ILikeSyncDeps = {
        isEnabled: () => true,
        setSongLiked: async (platform, songId, liked) => {
            calls.push({ platform, songId, liked });
            throw new Error("preload 未加载");
        },
        notify: () => undefined,
    };

    const outcome = await syncLikedToPlatform(
        { platform: "tx", songId: "mid2", liked: true },
        deps,
    );

    assert.deepEqual(outcome, {
        attempted: true,
        result: { ok: false, reason: "failed", detail: "bridge_error" },
    });
    assert.equal(calls.length, 1);
});

test("[like-sync] 桥返回脏结构：按 failed 处理", async () => {
    resetLikeSyncState();
    const deps: ILikeSyncDeps = {
        isEnabled: () => true,
        setSongLiked: async () => ({ nonsense: true }) as unknown as ISetSongLikedResult,
        notify: () => undefined,
    };
    const outcome = await syncLikedToPlatform(
        { platform: "wy", songId: "556", liked: true },
        deps,
    );
    assert.deepEqual(outcome.result, { ok: false, reason: "failed", detail: "invalid_result" });
});

test("[like-sync] 提示：notify=false 一条都不弹；notify=true 按结果分流", async () => {
    resetLikeSyncState();

    // 自动同步（notify 未给）：静默
    const silent = createDeps();
    await syncLikedToPlatform({ platform: "wy", songId: "1", liked: true }, silent.deps);
    assert.equal(silent.notified.length, 0);

    const cases: Array<{ result: ISetSongLikedResult; expected: INotified }> = [
        {
            result: { ok: true, reason: "ok" },
            expected: { level: "success", messageKey: "like_sync.success", platform: "wy" },
        },
        {
            result: { ok: false, reason: "not_logged_in" },
            expected: { level: "warn", messageKey: "like_sync.not_logged_in", platform: "wy" },
        },
        {
            result: { ok: false, reason: "unsupported" },
            expected: { level: "warn", messageKey: "like_sync.unsupported", platform: "kg" },
        },
        {
            result: { ok: false, reason: "failed" },
            expected: { level: "warn", messageKey: "like_sync.failed", platform: "wy" },
        },
    ];

    for (const [index, item] of cases.entries()) {
        resetLikeSyncState();
        const platform = item.result.reason === "unsupported" ? "kg" : "wy";
        const { deps, notified } = createDeps({ result: item.result });
        await syncLikedToPlatform(
            { platform, songId: `notify-${index}`, liked: true, notify: true },
            deps,
        );
        const expected = { ...item.expected, platform };
        assert.deepEqual(notified, [expected]);
    }
});

test("[like-sync] 连点合并时只提示一次（不刷屏）", async () => {
    resetLikeSyncState();
    const { deps, notified } = createDeps({ delayMs: 15 });

    await Promise.all([
        syncLikedToPlatform({ platform: "wy", songId: "777", liked: true, notify: true }, deps),
        syncLikedToPlatform({ platform: "wy", songId: "777", liked: true, notify: true }, deps),
    ]);

    assert.equal(notified.length, 1);
});

// ---------------------------------------------------------------------------
// 批量入口（收藏 / 取消收藏的落库点直接调它）
// ---------------------------------------------------------------------------

test("[like-sync:batch] 跨平台批量：每首歌各写自己的平台，非 wy/tx/kg 的不写", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();

    syncFavoriteBatchToPlatform(
        [
            { platform: "wy", id: "101" },
            { platform: "tx", id: "mid-102" },
            { platform: "kw", id: "103" },
            { platform: "local", id: "104" },
            { platform: "wy", id: "" },
        ],
        true,
        { notify: false },
        deps,
    );
    // fire-and-forget：等一轮微任务让假桥被调用
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(calls, [
        { platform: "wy", songId: "101", liked: true },
        { platform: "tx", songId: "mid-102", liked: true },
    ]);
});

test("[like-sync:batch] 同步失败**不回滚、不抛**（本地收藏已经在写库那步成功了）", async () => {
    resetLikeSyncState();
    const { deps, calls, notified } = createDeps({
        result: { ok: false, reason: "failed", detail: "code=403" },
    });

    // 不能抛（抛了会把「平台风控」变成「收藏失败」，进而误导用户再点一次）
    assert.doesNotThrow(() => {
        syncFavoriteBatchToPlatform([{ platform: "wy", id: "201" }], true, { notify: true }, deps);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(calls.length, 1);
    // 失败只提示一句人话，且没有任何「撤销收藏」的动作
    assert.deepEqual(notified, [
        { level: "warn", messageKey: "like_sync.failed", platform: "wy" },
    ]);
});

test("[like-sync:batch] 开关关闭：批量入口同样零请求", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps({ enabled: false });

    syncFavoriteBatchToPlatform(
        [
            { platform: "wy", id: "301" },
            { platform: "tx", id: "mid-302" },
        ],
        false,
        { notify: true },
        deps,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// 闸的方向隔离（验收矩阵 4 行，缺一不可）
//
// | # | 入参                  | 期望      | 防的是什么                        |
// |---|-----------------------|-----------|-----------------------------------|
// | 1 | liked:true,  20 首    | 20 请求   | 加收藏方向没被放宽                |
// | 2 | liked:true,  21 首    | 0 请求    | 加收藏闸仍是 20（风控面）         |
// | 3 | liked:false, 21 首    | 21 请求   | **确实按方向拆了**（不是把 20 改 200） |
// | 4 | liked:false, 201 首   | 0 请求    | 边界：`>` 写成 `>=` 只在这里暴露  |
// ---------------------------------------------------------------------------

/**
 * 造 count 首同平台的歌。
 *
 * @param count 条数
 * @returns 歌曲数组
 */
function makeSongs(count: number): Array<{ platform: string; id: string }> {
    return Array.from({ length: count }, (_, index) => ({
        platform: "wy",
        id: String(10_000 + index),
    }));
}

/**
 * 等 fire-and-forget 的串行链跑完（本文件的假桥都是同步返回，微任务级别即可）。
 *
 * @param ms 等待毫秒（默认 120，足够 200 次微任务迭代）
 */
async function waitIdle(ms = 120): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

test("[like-sync:batch] 矩阵①：liked=true + 20 首 → 20 请求（加收藏方向没被放宽）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();

    syncFavoriteBatchToPlatform(makeSongs(MAX_PLATFORM_SYNC_BATCH), true, {}, deps);
    await waitIdle();

    assert.equal(MAX_PLATFORM_SYNC_BATCH, 20, "加收藏上限必须仍是 20");
    assert.equal(calls.length, MAX_PLATFORM_SYNC_BATCH);
    assert.ok(calls.every((call) => call.liked === true));
});

test("[like-sync:batch] 矩阵②：liked=true + 21 首 → **0 请求**（批量恢复 / 整单导入不碰平台）", async () => {
    resetLikeSyncState();
    const { deps, calls, notified } = createDeps();

    syncFavoriteBatchToPlatform(makeSongs(MAX_PLATFORM_SYNC_BATCH + 1), true, { notify: false }, deps);
    await waitIdle();

    assert.equal(
        calls.length,
        0,
        "5000 首备份恢复不能变成 5000 个并发写（防风控 / 封号）",
    );
    assert.equal(notified.length, 0);
});

test("[like-sync:batch] 矩阵③：liked=false + 21 首 → **21 请求**（闸按方向拆了）", async () => {
    resetLikeSyncState();
    const { deps, calls, notified } = createDeps();

    const count = MAX_PLATFORM_SYNC_BATCH + 1;
    syncFavoriteBatchToPlatform(makeSongs(count), false, { notify: false }, deps);
    await waitIdle();

    // 只把 MAX 改成 200 也能让这条过，所以矩阵②必须同时在（两条是一对）
    assert.equal(calls.length, count, "取消方向上限是 200，21 首必须全部落地");
    assert.ok(calls.every((call) => call.liked === false));
    assert.equal(notified.length, 0, "批量移除必须静默（不传 notify）");
});

test("[like-sync:batch] 矩阵④：liked=false + 201 首 → 0 请求（`>` 写成 `>=` 只在这里暴露）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();

    syncFavoriteBatchToPlatform(makeSongs(MAX_PLATFORM_UNSYNC_BATCH + 1), false, {}, deps);
    await waitIdle();

    assert.equal(MAX_PLATFORM_UNSYNC_BATCH, 200, "取消方向上限必须是 200");
    assert.equal(calls.length, 0, "刚好 200 要发，201 必须整批跳过");
});

test("[like-sync:batch] 矩阵④的边界对照组：liked=false + 200 首（恰好等于上限）→ 要发请求", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();

    syncFavoriteBatchToPlatform(makeSongs(MAX_PLATFORM_UNSYNC_BATCH), false, {}, deps);
    await waitIdle(300);

    assert.equal(calls.length, MAX_PLATFORM_UNSYNC_BATCH, "200 首是允许的上限（`>` 才跳过）");
});

test("[like-sync:batch] 恰好等于上限（20 首）：全部同步，且**串行**执行不并发", async () => {
    resetLikeSyncState();
    const calls: ICall[] = [];
    let active = 0;
    let maxActive = 0;
    const deps: ILikeSyncDeps = {
        isEnabled: () => true,
        setSongLiked: async (platform, songId, liked) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            calls.push({ platform, songId, liked });
            await new Promise((resolve) => setTimeout(resolve, 0));
            active -= 1;
            return { ok: true, reason: "ok" };
        },
        notify: () => undefined,
    };

    const songs = Array.from({ length: MAX_PLATFORM_SYNC_BATCH }, (_, index) => ({
        platform: "tx" as const,
        id: `mid-${index}`,
    }));
    syncFavoriteBatchToPlatform(songs, true, { notify: false }, deps);
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(calls.length, MAX_PLATFORM_SYNC_BATCH);
    assert.equal(maxActive, 1, "并发度必须是 1（串行），不能同时打平台");
    assert.deepEqual(
        calls.map((call) => call.songId),
        songs.map((song) => song.id),
        "顺序必须与传入顺序一致",
    );
});

/* ---------------------------------------------------------------------------
 * 五平台同步覆盖（新增需求：wy / tx / qishui / kg / bodian 五家都要能写）
 * ------------------------------------------------------------------------- */

test("[like-sync] 白名单恰好覆盖五家（wy/tx/qishui/kg/bodian）", () => {
    assert.deepEqual(
        [...LIKE_SYNC_PLATFORMS].sort(),
        ["bodian", "kg", "qishui", "tx", "wy"],
        "能写「我喜欢」的平台必须是这五家（本轮需求：QQ 等五家都要同步）",
    );
});

test("[like-sync] 五个平台各自都能发出写请求（含 QQ，回归「QQ 从未同步」）", async () => {
    for (const platform of LIKE_SYNC_PLATFORMS) {
        resetLikeSyncState();
        const { deps, calls } = createDeps();
        const outcome = await syncLikedToPlatform(
            { platform, songId: `${platform}-id`, liked: true },
            deps,
        );
        assert.equal(outcome.attempted, true, `${platform} 必须尝试写`);
        assert.equal(calls.length, 1, `${platform} 必须真的调用一次 setSongLiked`);
        assert.equal(calls[0].platform, platform);
    }
});

test("[like-sync:batch] 一次批量收藏覆盖五家：每家的歌都各写各的平台（含 QQ）", async () => {
    resetLikeSyncState();
    const { deps, calls } = createDeps();

    const songs = LIKE_SYNC_PLATFORMS.map((platform) => ({
        platform,
        id: `${platform}-song`,
    }));
    syncFavoriteBatchToPlatform(songs, true, { notify: false }, deps);
    await waitIdle();

    assert.equal(calls.length, LIKE_SYNC_PLATFORMS.length, "五家的歌每首都要发一次");
    assert.deepEqual(
        [...new Set(calls.map((call) => call.platform))].sort(),
        [...LIKE_SYNC_PLATFORMS].sort(),
        "五家平台必须全部被覆盖（不能漏 QQ）",
    );
});

test("[like-sync:batch] tx 成功路径：真实调用 setSongLiked('tx', mid, true) 并如实返回成功", async () => {
    resetLikeSyncState();
    const calls: ICall[] = [];
    const deps: ILikeSyncDeps = {
        isEnabled: () => true,
        setSongLiked: async (platform, songId, liked) => {
            calls.push({ platform, songId, liked });
            return { ok: true, reason: "ok" };
        },
        notify: () => undefined,
    };

    syncFavoriteBatchToPlatform(
        [{ platform: "tx", id: "0039MnYb0qxYhV" }],
        true,
        { notify: false },
        deps,
    );
    await waitIdle();

    assert.deepEqual(
        calls,
        [{ platform: "tx", songId: "0039MnYb0qxYhV", liked: true }],
        "tx 成功路径必须真的把 {tx, mid, true} 交给 setSongLiked（不是跳过 / 静默）",
    );
});

test("[like-sync:batch] 单平台失败不影响其它平台：两家都尝试，成功的那家照常落", async () => {
    resetLikeSyncState();
    const calls: ICall[] = [];
    const deps: ILikeSyncDeps = {
        isEnabled: () => true,
        setSongLiked: async (platform, songId, liked) => {
            calls.push({ platform, songId, liked });
            // wy 失败、tx 成功 —— 失败只属于 wy，不能连累 tx
            return platform === "tx"
                ? { ok: true, reason: "ok" }
                : { ok: false, reason: "failed", detail: "boom" };
        },
        notify: () => undefined,
    };

    syncFavoriteBatchToPlatform(
        [
            { platform: "wy", id: "w1" },
            { platform: "tx", id: "t1" },
        ],
        true,
        { notify: false },
        deps,
    );
    await waitIdle();

    assert.deepEqual(
        calls.map((call) => call.platform),
        ["wy", "tx"],
        "wy 失败后仍必须继续尝试 tx（单平台失败不得中止后续平台）",
    );
});


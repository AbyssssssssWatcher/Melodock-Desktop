/**
 * @file 歌词来源优先级单测
 * @description
 * 运行：`npx tsx --test src/renderer/core/track-player/__tests__/lyric-source.test.ts`
 *
 * 约束：
 * ① 汽水 / 酷狗的歌**不能**只问自己（那些平台没有内置歌词）；
 * ② 实际播放平台优先（跨平台兜底后它才是歌真正在哪）；
 * ③ 同平台同 id 不重复请求。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    BUILTIN_LYRIC_PLATFORMS,
    LOCAL_LYRIC_ONLINE_TIMEOUT_MS,
    LYRIC_RESOLVE_WAIT_TIMEOUT_MS,
    buildDirectLyricTargets,
    buildLocalOnlineLyricPlan,
    buildLyricAttemptPlan,
    getLyricPlatformOrder,
    isBuiltinLyricPlatform,
    isLocalLyricPlatform,
    resolveLocalLyricOrigin,
    shouldGiveUpResolveWait,
    shouldWaitForResolve,
    LOCAL_LYRIC_PLATFORM,
    setCurrentLyricSongKey,
    getCurrentLyricSongKey,
    isCurrentLyricSong,
} from "../lyric-source";

test("[S1] 内置歌词只支持 wy / tx", () => {
    assert.deepEqual([...BUILTIN_LYRIC_PLATFORMS], ["wy", "tx"]);
    assert.equal(isBuiltinLyricPlatform("wy"), true);
    assert.equal(isBuiltinLyricPlatform("tx"), true);
    assert.equal(isBuiltinLyricPlatform("qishui"), false);
    assert.equal(isBuiltinLyricPlatform("kg"), false);
    assert.equal(isBuiltinLyricPlatform(""), false);
});

test("[S2] 汽水歌、取址未完成：没有可直接试的来源（调用方会等取址）", () => {
    const targets = buildDirectLyricTargets({
        songPlatform: "qishui",
        songId: "7673511948378884159",
        actualPlatform: "qishui",
        actualId: "7673511948378884159",
    });
    assert.deepEqual(targets, []);
});

test("[S3] 汽水歌跨平台兜底到 wy：直接用 wy 的 id（零搜索）", () => {
    const targets = buildDirectLyricTargets({
        songPlatform: "qishui",
        songId: "7673511948378884159",
        actualPlatform: "wy",
        actualId: "3435921342",
    });
    assert.deepEqual(targets, [{ platform: "wy", id: "3435921342" }]);
});

test("[S4] 同平台播放：去重后只留一个（实际播放 = 歌曲自身）", () => {
    const targets = buildDirectLyricTargets({
        songPlatform: "wy",
        songId: "100",
        actualPlatform: "wy",
        actualId: "100",
    });
    assert.deepEqual(targets, [{ platform: "wy", id: "100" }]);
});

test("[S5] 跨平台播放（歌单是 tx、实际播 wy）：两个都列出来，wy 优先", () => {
    const targets = buildDirectLyricTargets({
        songPlatform: "tx",
        songId: "mid1",
        actualPlatform: "wy",
        actualId: "100",
    });
    assert.deepEqual(
        targets.map((item) => `${item.platform}:${item.id}`),
        ["wy:100", "tx:mid1"],
    );
});

test("[S6] 实际播放平台是不支持歌词的平台时，回落到歌曲自身平台", () => {
    const targets = buildDirectLyricTargets({
        songPlatform: "tx",
        songId: "mid1",
        actualPlatform: "kg",
        actualId: "hash",
    });
    assert.deepEqual(targets, [{ platform: "tx", id: "mid1" }]);
});

test("[S7] 普通歌曲：直接来源在前，未试过的平台按 wy → tx 搜索", () => {
    assert.deepEqual(getLyricPlatformOrder("kg"), ["wy", "tx"]);
    const plan = buildLyricAttemptPlan({
        songPlatform: "kg",
        songId: "hash",
        actualPlatform: "wy",
        actualId: "100",
    });
    assert.deepEqual(plan, [{ platform: "wy", id: "100" }, { platform: "tx" }]);
});

test("[S8] 汽水歌：取址落在网易云也要先去 QQ 找", () => {
    assert.deepEqual(getLyricPlatformOrder("qishui"), ["tx", "wy"]);
    const plan = buildLyricAttemptPlan({
        songPlatform: "qishui",
        songId: "q1",
        actualPlatform: "wy",
        actualId: "100",
    });
    // QQ 只有现成的 wy id → 先搜 QQ；失败再直接取现成的 wy id
    assert.deepEqual(plan, [{ platform: "tx" }, { platform: "wy", id: "100" }]);
});

test("[S9] 汽水歌：取址落在 QQ 时直接取，零搜索", () => {
    const plan = buildLyricAttemptPlan({
        songPlatform: "qishui",
        songId: "q1",
        actualPlatform: "tx",
        actualId: "mid1",
    });
    assert.deepEqual(plan, [{ platform: "tx", id: "mid1" }, { platform: "wy" }]);
});

test("[S10] 汽水歌取址未完成：计划里两个平台都要搜索（调用方会先等取址）", () => {
    const plan = buildLyricAttemptPlan({
        songPlatform: "qishui",
        songId: "q1",
        actualPlatform: "qishui",
        actualId: "q1",
    });
    assert.deepEqual(plan, [{ platform: "tx" }, { platform: "wy" }]);
});

test("[S11] 本地歌：取词前不等取址（歌词在文件里，直接读）", () => {
    assert.equal(LOCAL_LYRIC_PLATFORM, "本地");
    assert.equal(isLocalLyricPlatform("本地"), true);
    assert.equal(isLocalLyricPlatform("wy"), false);
    assert.equal(isLocalLyricPlatform(""), false);
    // 关键回归：本地歌 fromResolveMeta 永远是 false，也必须放行
    assert.equal(
        shouldWaitForResolve({ songPlatform: "本地", fromResolveMeta: false }),
        false,
    );
    assert.equal(
        shouldWaitForResolve({ songPlatform: "本地", fromResolveMeta: true }),
        false,
    );
});

test("[S12] 汽水 / 酷狗取址未完成时仍旧先等；wy / tx 与取址完成后都不等", () => {
    assert.equal(
        shouldWaitForResolve({ songPlatform: "qishui", fromResolveMeta: false }),
        true,
    );
    assert.equal(
        shouldWaitForResolve({ songPlatform: "kg", fromResolveMeta: false }),
        true,
    );
    assert.equal(
        shouldWaitForResolve({ songPlatform: "qishui", fromResolveMeta: true }),
        false,
    );
    assert.equal(
        shouldWaitForResolve({ songPlatform: "wy", fromResolveMeta: false }),
        false,
    );
    assert.equal(
        shouldWaitForResolve({ songPlatform: "tx", fromResolveMeta: false }),
        false,
    );
});

test("[S13] .mdc 的 $$cacheKey 反解成原平台原 id，直取在前、另一平台搜索在后", () => {
    const origin = resolveLocalLyricOrigin({ cacheKey: "wy:29764473:super" });
    assert.deepEqual(origin, { platform: "wy", id: "29764473" });

    const plan = buildLocalOnlineLyricPlan({
        cacheKey: "wy:29764473:super",
        songPlatform: "本地",
    });
    // 直取原平台（零搜索）→ 没命中才去另一家搜索；不在 wy 上重复搜索
    assert.deepEqual(plan, [{ platform: "wy", id: "29764473" }, { platform: "tx" }]);
});

test("[S14] 裸文件（无 $$cacheKey）：两个平台都按元数据搜索", () => {
    const plan = buildLocalOnlineLyricPlan({ songPlatform: "本地" });
    assert.deepEqual(plan, [{ platform: "wy" }, { platform: "tx" }]);
    assert.equal(resolveLocalLyricOrigin({}), undefined);
});

test("[S15] $$cacheKey 的原平台没有内置歌词接口 / 格式解不出：不直取，退回搜索", () => {
    // 酷狗缓存：没有内置歌词接口，直取一定空 → 当作没有身份
    assert.equal(resolveLocalLyricOrigin({ cacheKey: "kg:abc123:super" }), undefined);
    assert.deepEqual(buildLocalOnlineLyricPlan({ cacheKey: "kg:abc123:super" }), [
        { platform: "wy" },
        { platform: "tx" },
    ]);

    // 缺档位段 / 空 id 的坏键（splitCacheKey 解不出两段）
    for (const cacheKey of ["", "wy", "wy:29764473", "wy::super"]) {
        assert.equal(resolveLocalLyricOrigin({ cacheKey }), undefined, cacheKey);
    }
});

test("[S16] sidecar 回填的 $$originPlatform / $$originId 同样能零搜索直取", () => {
    const origin = resolveLocalLyricOrigin({ originPlatform: "tx", originId: "0038W0WD0TlByu" });
    assert.deepEqual(origin, { platform: "tx", id: "0038W0WD0TlByu" });
    // $$cacheKey 优先（它是精确键），sidecar 是兜底
    assert.deepEqual(
        resolveLocalLyricOrigin({
            cacheKey: "wy:100:high",
            originPlatform: "tx",
            originId: "mid1",
        }),
        { platform: "wy", id: "100" },
    );
    // 非内置平台的 sidecar 不直取
    assert.equal(
        resolveLocalLyricOrigin({ originPlatform: "kg", originId: "hash" }),
        undefined,
    );
});

test("[S17] 在线回落的时间上限落在 3~5 秒（不让本地歌卡在加载中）", () => {
    assert.equal(LOCAL_LYRIC_ONLINE_TIMEOUT_MS >= 3000, true);
    assert.equal(LOCAL_LYRIC_ONLINE_TIMEOUT_MS <= 5000, true);
});

/**
 * 「等取址完成」必须有上限。
 *
 * 取址全失败时 `currentResolveMetaStore` 永远不会写值，等待守卫 + meta 变化回调
 * 两条路都断 → 歌词一次都不试（真机现象：歌放不出、歌词也没有）。
 * 这里把「超时就放弃等待」这条判定钉死，防止后人把上限改成无穷或被误删。
 */
test("[S18] 等取址的上限是有限值且收到 1500ms（R7：2.5s→1.5s）", () => {
    assert.equal(Number.isFinite(LYRIC_RESOLVE_WAIT_TIMEOUT_MS), true);
    assert.equal(LYRIC_RESOLVE_WAIT_TIMEOUT_MS > 0, true);
    // R7 明确要求 1500ms；收紧上限断言（原来只断言 <=5000，属放宽，现钉死真实值）
    assert.equal(LYRIC_RESOLVE_WAIT_TIMEOUT_MS, 1500);
    assert.equal(LYRIC_RESOLVE_WAIT_TIMEOUT_MS <= 2000, true);
});

test("[S19] 取址等待未超时 → 继续等；超时 → 放弃等待改走跨平台搜索", () => {
    assert.equal(shouldGiveUpResolveWait({ waitedMs: 0 }), false);
    assert.equal(shouldGiveUpResolveWait({ waitedMs: LYRIC_RESOLVE_WAIT_TIMEOUT_MS - 1 }), false);
    assert.equal(shouldGiveUpResolveWait({ waitedMs: LYRIC_RESOLVE_WAIT_TIMEOUT_MS }), true);
    assert.equal(shouldGiveUpResolveWait({ waitedMs: LYRIC_RESOLVE_WAIT_TIMEOUT_MS + 9000 }), true);
});

test("[S20] 取址等待判定：脏值不提前放行（NaN / 负数 → 继续等），上限可被调用方覆盖", () => {
    assert.equal(shouldGiveUpResolveWait({ waitedMs: Number.NaN }), false);
    assert.equal(shouldGiveUpResolveWait({ waitedMs: -1 }), false);
    // 上限置 0 = 立刻不等待（单测 / 特殊场景）
    assert.equal(shouldGiveUpResolveWait({ waitedMs: 0, timeoutMs: 0 }), true);
    // 自定义上限生效
    assert.equal(shouldGiveUpResolveWait({ waitedMs: 1200, timeoutMs: 1000 }), true);
    assert.equal(shouldGiveUpResolveWait({ waitedMs: 800, timeoutMs: 1000 }), false);
    // 非法的自定义上限（NaN）回落到默认值
    assert.equal(shouldGiveUpResolveWait({ waitedMs: 100, timeoutMs: Number.NaN }), false);
});

/**
 * 外部平台（汽水 / 波点 / 酷狗）取址没完成时的歌词计划：**必须是跨平台搜索**，
 * 也就是「搜 wy / 搜 tx」，而不是空计划 —— 空计划等于永远没有歌词。
 */
test("[S21] 汽水 / 酷狗取址未完成时，计划里仍有可执行的跨平台搜索", () => {
    for (const platform of ["qishui", "bodian", "kg"]) {
        const plan = buildLyricAttemptPlan({
            songPlatform: platform,
            songId: "id-1",
            actualPlatform: platform,
            actualId: "id-1",
        });
        assert.equal(plan.length >= 2, true, `${platform} 的歌词计划太短：${JSON.stringify(plan)}`);
        // 全部走「先搜索」（不带 id），否则会把外部平台的 id 当成 wy/tx 的 id 去问，必然空
        for (const attempt of plan) {
            assert.equal(attempt.id, undefined, `${platform} 不该把外部 id 当内置 id 用`);
            assert.equal(isBuiltinLyricPlatform(attempt.platform), true);
        }
    }
    // 汽水固定「先 QQ 后网易」（用户实测 QQ 侧词更全）
    assert.deepEqual(
        buildLyricAttemptPlan({ songPlatform: "qishui", songId: "1", actualPlatform: "qishui", actualId: "1" }),
        [{ platform: "tx" }, { platform: "wy" }],
    );
});

/**
 * 当前曲歌词登记表（R7）：`social-search` 的歌词通道据此判定优先级。
 *
 * 关键不变量：**未登记时一律视为当前曲（高优先）** —— 否则任何降级路径都会把
 * 当前曲误判成预加载、压低优先级，反而制造「切歌不出词」。
 */
test("[S22] 当前曲登记：未登记视为当前曲；登记后按 platform:id 精确匹配", () => {
    // 清空 → 未登记，一切按当前曲（高优先）
    setCurrentLyricSongKey("");
    assert.equal(getCurrentLyricSongKey(), "");
    assert.equal(isCurrentLyricSong("wy", "100"), true, "未登记时不能把任何歌判成预加载");
    assert.equal(isCurrentLyricSong("qishui", "x"), true);

    // 登记当前曲 wy:100
    setCurrentLyricSongKey("wy:100");
    assert.equal(getCurrentLyricSongKey(), "wy:100");
    assert.equal(isCurrentLyricSong("wy", "100"), true, "当前曲命中");
    assert.equal(isCurrentLyricSong("wy", "200"), false, "同平台不同 id → 预加载");
    assert.equal(isCurrentLyricSong("tx", "100"), false, "同 id 不同平台 → 预加载");
    assert.equal(isCurrentLyricSong("qishui", "x"), false, "其它歌 → 预加载");

    // 清理，避免影响同文件后续 / 其它用例
    setCurrentLyricSongKey("");
});


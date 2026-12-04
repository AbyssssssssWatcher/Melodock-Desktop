/**
 * @file 跨平台匹配缓存单测（D8：同名不同版本不许串 id）
 * @description
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/cross-match.test.ts`
 *
 * ## 这一组守的是什么
 * 匹配缓存 key 只有 `歌名|主歌手`（`getNormKey`），**不含时长**。
 * 于是「同名单曲」的录音室版（200s）与现场版（260s）撞同一个 key ——
 * 如果命中缓存时不再按级别阈值校验时长，24h 内这两个版本会**静默**共用一个目标 id。
 *
 * 静默是这里最坏的属性：播错版本用户多半听不出来，
 * 听出来了也不会想到「是缓存串了」，只会觉得「这播放器乱放歌」。
 *
 * 本文件测的是**纯函数**（`matchMusicItem` + 注入的 search 桩），不碰适配器、不碰网络。
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
    clearCrossMatchCache,
    crossMatchCacheSize,
    matchMusicItem,
    WJ_ERROR_NO_CROSS_MATCH,
    type ICrossMatchDeps,
} from "../cross-match";

/**
 * 造一个记录调用次数的 search 桩（只认一首「同名单曲 / 歌手B」）。
 *
 * 候选恒返回同一首（无论关键词），用于验证「多组合回退」下的调用次数与缓存行为。
 */
function makeSearchStub(
    targetId: string,
    duration: number,
): { search: NonNullable<ICrossMatchDeps["search"]>; calls: { count: number; keywords: string[] } } {
    const calls = { count: 0, keywords: [] as string[] };
    return {
        search: async (_platform, keyword, _limit) => {
            calls.count += 1;
            calls.keywords.push(keyword);
            return [{ id: targetId, title: "同名单曲", artist: "歌手B", duration }];
        },
        calls,
    };
}

beforeEach(() => {
    clearCrossMatchCache();
});

// ---------------------------------------------------------------------------
// D8：同名不同版本不许串 id
// ---------------------------------------------------------------------------

test("[D8] 缓存 key 不含时长：第二次 260s 的原曲**不得**复用 200s 的命中（必须重新搜）", async () => {
    const stub = makeSearchStub("w200", 200);
    const deps: ICrossMatchDeps = { search: stub.search };
    const warnings: string[] = [];
    deps.onWarn = (message) => warnings.push(message);

    // 第一次：200s 的原曲，命中候选里的 200s 版本（第 ① 组合即命中）
    const first = await matchMusicItem(
        { platform: "qishui", id: "q-200", title: "同名单曲", artist: "歌手B", duration: 200 },
        "wy",
        deps,
    );
    assert.deepEqual(first.matched, { platform: "wy", id: "w200" });
    assert.equal(first.fromCache, false);
    assert.equal(stub.calls.count, 1);
    assert.equal(crossMatchCacheSize(), 1);

    // 第二次：同歌名同主歌手、但时长差 60s（现场版 / 重制版）——强/弱阈值都不满足
    const second = await matchMusicItem(
        { platform: "qishui", id: "q-260", title: "同名单曲", artist: "歌手B", duration: 260 },
        "wy",
        deps,
    );

    // ★ 核心断言 1：不许返回缓存的 w200
    assert.equal(second.matched, null, "同名不同时长被缓存串成同一个 id 了");
    assert.equal(second.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.equal(second.fromCache, false, "不该走缓存短路");
    // ★ 核心断言 2：确实重新搜过（多组合回退：① 与 ④ 都试）
    assert.equal(stub.calls.count, 3, "缓存校验不过后应重新搜索（① 与 ④ 两个组合）");
    assert.deepEqual(stub.calls.keywords, ["同名单曲 歌手B", "同名单曲 歌手B", "同名单曲"]);
    assert.ok(
        warnings.some((line) => line.includes("匹配缓存")),
        `应有一条缓存版本不符的告警，实际：${warnings.join(" | ")}`,
    );
    // 缓存项**不删**：它对 200s 那个版本仍然是对的
    assert.equal(crossMatchCacheSize(), 1, "校验不过时不该删掉缓存项");
});

test("[D8] 缓存校验不过后，同版本再来一次仍然复用原缓存（缓存没被破坏）", async () => {
    const stub = makeSearchStub("w200", 200);
    const deps: ICrossMatchDeps = { search: stub.search };

    await matchMusicItem(
        { platform: "qishui", id: "q-200", title: "同名单曲", artist: "歌手B", duration: 200 },
        "wy",
        deps,
    );
    // 插一个不同版本（不命中，且不删缓存）
    await matchMusicItem(
        { platform: "qishui", id: "q-260", title: "同名单曲", artist: "歌手B", duration: 260 },
        "wy",
        deps,
    );
    const backTo200 = await matchMusicItem(
        { platform: "qishui", id: "q-200b", title: "同名单曲", artist: "歌手B", duration: 200 },
        "wy",
        deps,
    );

    assert.deepEqual(backTo200.matched, { platform: "wy", id: "w200" });
    assert.equal(backTo200.fromCache, true, "同版本应命中缓存");
    // 200s 第一次搜 1 次 + 260s 搜 2 次（①④）+ 第三次命中缓存 = 3
    assert.equal(stub.calls.count, 3);
});

// ---------------------------------------------------------------------------
// 时长缺失不能因为这次修复被挡掉
// ---------------------------------------------------------------------------

test("[缺失] 缓存项与本次 item 的时长都缺失 → 仍然命中缓存（严格同名不否决）", async () => {
    const stub = makeSearchStub("w-no-duration", 0);
    const deps: ICrossMatchDeps = { search: stub.search };

    const first = await matchMusicItem(
        { platform: "qishui", id: "q1", title: "同名单曲", artist: "歌手B" },
        "wy",
        deps,
    );
    assert.deepEqual(first.matched, { platform: "wy", id: "w-no-duration" });

    const second = await matchMusicItem(
        { platform: "qishui", id: "q2", title: "同名单曲", artist: "歌手B" },
        "wy",
        deps,
    );
    assert.deepEqual(second.matched, { platform: "wy", id: "w-no-duration" });
    assert.equal(second.fromCache, true, "严格同名时双方时长都缺失仍命中");
    assert.equal(stub.calls.count, 1, "第二次不该重新搜");
});

test("[缺失] 只有本次 item 缺时长 → 仍然命中缓存（无从比较，不否决）", async () => {
    const stub = makeSearchStub("w200", 200);
    const deps: ICrossMatchDeps = { search: stub.search };

    await matchMusicItem(
        { platform: "qishui", id: "q1", title: "同名单曲", artist: "歌手B", duration: 200 },
        "wy",
        deps,
    );
    const second = await matchMusicItem(
        { platform: "qishui", id: "q2", title: "同名单曲", artist: "歌手B" },
        "wy",
        deps,
    );

    assert.deepEqual(second.matched, { platform: "wy", id: "w200" });
    assert.equal(second.fromCache, true);
    assert.equal(stub.calls.count, 1);
});

// ---------------------------------------------------------------------------
// 边界：强匹配 5s 容差内仍可复用缓存
// ---------------------------------------------------------------------------

test("[边界] 时长差 4s（≤5s 强匹配容差）→ 仍命中缓存", async () => {
    const stub = makeSearchStub("w200", 200);
    const deps: ICrossMatchDeps = { search: stub.search };

    await matchMusicItem(
        { platform: "qishui", id: "q1", title: "同名单曲", artist: "歌手B", duration: 200 },
        "wy",
        deps,
    );
    const second = await matchMusicItem(
        { platform: "qishui", id: "q2", title: "同名单曲", artist: "歌手B", duration: 204 },
        "wy",
        deps,
    );

    assert.deepEqual(second.matched, { platform: "wy", id: "w200" });
    assert.equal(second.fromCache, true);
    assert.equal(stub.calls.count, 1);
});

test("[边界] 时长差 6s（>5s）→ 不命中缓存，重新搜", async () => {
    const stub = makeSearchStub("w200", 200);
    const deps: ICrossMatchDeps = { search: stub.search };

    await matchMusicItem(
        { platform: "qishui", id: "q1", title: "同名单曲", artist: "歌手B", duration: 200 },
        "wy",
        deps,
    );
    const second = await matchMusicItem(
        { platform: "qishui", id: "q2", title: "同名单曲", artist: "歌手B", duration: 206 },
        "wy",
        deps,
    );

    assert.equal(second.matched, null);
    assert.equal(second.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.equal(stub.calls.count, 3, "第一次 1 次 + 第二次 2 个组合");
});

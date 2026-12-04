/**
 * @file __tests__/cross-match-targets.test.ts
 * @description
 * R3 三级匹配的目标平台 / 严格时长护栏。
 *
 * 守的是：
 * 1. 目标列表六家（W4 起含 `mg`）、`wy/tx` **不在**「严格时长」名单里（历史语义不许被改严）；
 * 2. 强匹配阈值 5s / 弱匹配阈值 3s 被常量锁定；
 * 3. `kg / qishui / bodian / mg`：双方时长都已知 + 三条件全中才算命中；候选缺时长 / 原曲缺时长要拒绝；
 * 4. 弱匹配**不要求歌手相等**（真名/艺名），但版本词、时长、专辑仍是硬门槛；
 * 5. 老平台（`wy`）「双方时长都缺失仍然命中」的历史语义原样保留。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/cross-match-targets.test.ts`
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
    CROSS_MATCH_TARGETS,
    STRICT_DURATION_TARGETS,
    STRONG_DURATION_TOLERANCE_SEC,
    WEAK_DURATION_TOLERANCE_SEC,
    clearCrossMatchCache,
    matchMusicItem,
    classifyMatch,
    WJ_ERROR_NO_CROSS_MATCH,
    type ICrossMatchDeps,
} from "../cross-match";

/**
 * 造搜索桩（记录被搜了几次）。
 *
 * @param candidates 候选列表
 * @returns `search` + `calls()`
 */
function makeSearch(
    candidates: Array<{ id: string; title: string; artist: string; duration?: number; album?: string }>,
): { search: NonNullable<ICrossMatchDeps["search"]>; calls: () => number } {
    const state = { calls: 0 };
    return {
        calls: () => state.calls,
        search: async () => {
            state.calls += 1;
            return candidates;
        },
    };
}

beforeEach(() => {
    clearCrossMatchCache();
});

test("[targets] 目标平台扩到六家；严格时长名单 = 后接入的四家（含咪咕）", () => {
    assert.deepEqual([...CROSS_MATCH_TARGETS], ["wy", "tx", "kg", "qishui", "bodian", "mg"]);
    assert.deepEqual([...STRICT_DURATION_TARGETS], ["kg", "qishui", "bodian", "mg"]);
    assert.ok(!STRICT_DURATION_TARGETS.includes("wy"), "wy 的「时长缺失不否决」语义必须保留");
    assert.ok(!STRICT_DURATION_TARGETS.includes("tx"), "tx 同上");
});

test("[targets] 三级匹配阈值常量（强 5s / 弱 3s）", () => {
    assert.equal(STRONG_DURATION_TOLERANCE_SEC, 5);
    assert.equal(WEAK_DURATION_TOLERANCE_SEC, 3);
});

test("[targets][W4] 咪咕 mg 已进匹配目标（搜索适配器已接入），池扩充不得连带放宽阈值", () => {
    assert.equal(CROSS_MATCH_TARGETS.includes("mg"), true, "mg 已有 platform-adapter 搜索适配器，可作跨平台目标");
    assert.equal(STRICT_DURATION_TARGETS.includes("mg"), true, "mg 时长来自二级专辑接口，缺时长必须拒绝");
    // 汽水与咪咕必须同时存在（两家都是 W4 之前/本轮接入的目标）
    assert.equal(CROSS_MATCH_TARGETS.includes("qishui"), true);
    // 池扩充后阈值仍被锁死（证明本轮没有借机放宽）
    assert.equal(STRONG_DURATION_TOLERANCE_SEC, 5);
    assert.equal(WEAK_DURATION_TOLERANCE_SEC, 3);
});

test("[强:mg] 双方时长都已知 + 歌名歌手全中 → 强匹配", async () => {
    const stub = makeSearch([{ id: "mg-1", title: "晴天", artist: "周杰伦", duration: 270 }]);
    const result = await matchMusicItem(
        { platform: "wy", id: "1", title: "晴天", artist: "周杰伦", duration: 268 },
        "mg",
        { search: stub.search },
    );
    assert.deepEqual(result.matched, { platform: "mg", id: "mg-1" });
    assert.equal(result.matchLevel, "strong");
    assert.equal(stub.calls(), 1);
});

test("[严格时长:mg] 候选缺时长（专辑接口没补上）→ 不算命中", async () => {
    const stub = makeSearch([{ id: "mg-2", title: "晴天", artist: "周杰伦" }]);
    const result = await matchMusicItem(
        { platform: "wy", id: "2", title: "晴天", artist: "周杰伦", duration: 269 },
        "mg",
        { search: stub.search },
    );
    assert.equal(result.matched, null, "mg 缺时长的候选不能定案");
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.match(result.message, /缺时长/);
});

test("[强:kg] 双方时长都已知 + 歌名歌手全中 → 强匹配", async () => {
    const stub = makeSearch([{ id: "kg-hash-1", title: "晴天", artist: "周杰伦", duration: 269 }]);
    const result = await matchMusicItem(
        { platform: "wy", id: "1", title: "晴天", artist: "周杰伦", duration: 268 },
        "kg",
        { search: stub.search },
    );
    assert.deepEqual(result.matched, { platform: "kg", id: "kg-hash-1" });
    assert.equal(result.matchLevel, "strong");
    assert.equal(stub.calls(), 1);
});

test("[强:kg] 候选**缺时长** → 不算命中（不许只比歌名 + 歌手）", async () => {
    const stub = makeSearch([{ id: "kg-hash-2", title: "晴天", artist: "周杰伦" }]);
    const result = await matchMusicItem(
        { platform: "wy", id: "2", title: "晴天", artist: "周杰伦", duration: 269 },
        "kg",
        { search: stub.search },
    );
    assert.equal(result.matched, null, "缺时长的候选不能定案");
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.match(result.message, /缺时长/);
});

test("[严格时长:kg] 原曲**缺时长** → 强/弱仍拒绝（F1 起允许搜索，给 album 留机会）", async () => {
    const stub = makeSearch([{ id: "kg-hash-3", title: "晴天", artist: "周杰伦", duration: 269 }]);
    const result = await matchMusicItem(
        { platform: "wy", id: "3", title: "晴天", artist: "周杰伦" },
        "kg",
        { search: stub.search },
    );
    assert.equal(result.matched, null, "缺时长不能只靠歌名 + 歌手定案");
    assert.ok(stub.calls() > 0, "不再提前短路（否则同专辑兜底会被一起拦掉）");
    assert.match(result.message, /缺时长/);
});

test("[F1] 原曲缺时长 + 同专辑 → album 仍可命中（不被严格时长闸提前拦）", async () => {
    const stub = makeSearch([{ id: "kg-album", title: "晴天", artist: "别人", duration: 269, album: "叶惠美" }]);
    const result = await matchMusicItem(
        { platform: "wy", id: "3b", title: "晴天", artist: "周杰伦", album: "叶惠美" },
        "kg",
        { search: stub.search },
    );
    assert.deepEqual(result.matched, { platform: "kg", id: "kg-album" });
    assert.equal(result.matchLevel, "album");
});

test("[强:qishui/bodian] 时长差远超阈值 → 不命中（三条件没放宽）", async () => {
    const stub = makeSearch([{ id: "qs-1", title: "晴天", artist: "周杰伦", duration: 290 }]);
    const qishui = await matchMusicItem(
        { platform: "wy", id: "4", title: "晴天", artist: "周杰伦", duration: 269 },
        "qishui",
        { search: stub.search },
    );
    assert.equal(qishui.matched, null);

    const stub2 = makeSearch([{ id: "bd-1", title: "晴天", artist: "周杰伦", duration: 240 }]);
    const bodian = await matchMusicItem(
        { platform: "wy", id: "5", title: "晴天", artist: "周杰伦", duration: 269 },
        "bodian",
        { search: stub2.search },
    );
    assert.equal(bodian.matched, null);
});

test("[弱] 歌名相同、歌手不同（真名/艺名）、时长相近 → 弱匹配命中", async () => {
    const stub = makeSearch([{ id: "kg-hash-alias", title: "秋风", artist: "四熹丸子", duration: 200 }]);
    const result = await matchMusicItem(
        { platform: "qishui", id: "x", title: "秋风", artist: "徐化文", duration: 201 },
        "kg",
        { search: stub.search },
    );
    assert.deepEqual(result.matched, { platform: "kg", id: "kg-hash-alias" });
    assert.equal(result.matchLevel, "weak", "徐化文 / 四熹丸子 是同一人的真名与艺名，应判弱匹配");
});

test("[弱] 歌名差一个字、时长相近 → 弱匹配（编辑距离 1–2）", async () => {
    const verdict = classifyMatch(
        { title: "晴天", artist: "周杰伦", duration: 269 },
        { title: "晴天2", artist: "周杰伦", duration: 269 },
    );
    assert.equal(verdict.level, "weak");
});

test("[弱] 版本词不一致（Live）→ 硬拒绝，即使时长、歌手都相同", async () => {
    const verdict = classifyMatch(
        { title: "晴天", artist: "周杰伦", duration: 269 },
        { title: "晴天 (Live)", artist: "周杰伦", duration: 269 },
    );
    assert.equal(verdict.level, null);
    assert.match(String(verdict.reason), /版本词/);
});

test("[弱] 歌手不同但时长差 > 8s（>弱匹配阈值）→ 拒绝", async () => {
    const verdict = classifyMatch(
        { title: "晴天", artist: "周杰伦", duration: 269 },
        { title: "晴天", artist: "翻唱歌手", duration: 278 },
    );
    assert.equal(verdict.level, null);
    assert.match(String(verdict.reason), /时长差/);
});

test("[老语义:wy] 双方时长都缺失仍然命中（历史语义原样保留，没被改严）", async () => {
    const stub = makeSearch([{ id: "wy-1", title: "晴天", artist: "周杰伦" }]);
    const result = await matchMusicItem(
        { platform: "kg", id: "hash-x", title: "晴天", artist: "周杰伦" },
        "wy",
        { search: stub.search },
    );
    assert.deepEqual(result.matched, { platform: "wy", id: "wy-1" });
});

test("[缓存] kg 命中后同版本再来一次走缓存（不再搜）", async () => {
    const stub = makeSearch([{ id: "kg-hash-8", title: "晴天", artist: "周杰伦", duration: 269 }]);
    const first = await matchMusicItem(
        { platform: "wy", id: "8", title: "晴天", artist: "周杰伦", duration: 269 },
        "kg",
        { search: stub.search },
    );
    assert.deepEqual(first.matched, { platform: "kg", id: "kg-hash-8" });
    assert.equal(first.matchLevel, "strong");
    assert.equal(stub.calls(), 1);

    const second = await matchMusicItem(
        { platform: "wy", id: "9", title: "晴天", artist: "周杰伦", duration: 270 },
        "kg",
        { search: stub.search },
    );
    assert.deepEqual(second.matched, { platform: "kg", id: "kg-hash-8" });
    assert.equal(second.fromCache, true);
    assert.equal(stub.calls(), 1, "同版本应命中缓存");
});

test("[targets] 不认识的平台仍然明确拒绝（不静默乱配）", async () => {
    const stub = makeSearch([{ id: "xx-1", title: "晴天", artist: "周杰伦", duration: 269 }]);
    const result = await matchMusicItem(
        { platform: "wy", id: "10", title: "晴天", artist: "周杰伦", duration: 269 },
        "not-a-target",
        { search: stub.search },
    );
    assert.equal(result.matched, null);
    assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    assert.equal(stub.calls(), 0, "不在目标名单的平台连搜索都不发");
});

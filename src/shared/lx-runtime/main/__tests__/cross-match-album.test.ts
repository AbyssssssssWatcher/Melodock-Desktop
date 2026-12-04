/**
 * @file __tests__/cross-match-album.test.ts
 * @description
 * R3-fix：《我要（吉他弹唱祝福版）》类「同专辑替代版本」匹配回归。
 *
 * 1. 版本词不再把「括号里含『版』」泛化成 `version`（只保留明确的版本语义）；
 * 2. 核心名相同 + 专辑名归一相同 + 版本词一致 → `matchLevel:"album"`（不要求歌手 / 时长）；
 * 3. Live / 伴奏 仍硬拒绝（即使专辑相同）；
 * 4. 优先级：强 > 弱 > album。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/cross-match-album.test.ts`
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
    clearCrossMatchCache,
    classifyMatch,
    extractVersionTokens,
    matchMusicItem,
    type ICrossMatchDeps,
} from "../cross-match";

beforeEach(() => {
    clearCrossMatchCache();
});

/**
 * 造搜索桩：无论关键词都返回同一批候选。
 *
 * @param candidates 候选
 * @returns search
 */
function makeSearch(
    candidates: Array<{ id: string; title: string; artist: string; duration?: number; album?: string }>,
): NonNullable<ICrossMatchDeps["search"]> {
    return async () => candidates;
}

// ---------------------------------------------------------------------------
// 1. 版本词修复
// ---------------------------------------------------------------------------

test("[版本词] 「吉他弹唱祝福版」不再被当成版本信息", () => {
    assert.deepEqual(extractVersionTokens("我要（吉他弹唱祝福版）"), []);
    assert.deepEqual(extractVersionTokens("我要"), []);
});

test("[版本词] 明确的版本词仍被识别", () => {
    assert.deepEqual(extractVersionTokens("晴天 (Live)"), ["live"]);
    assert.deepEqual(extractVersionTokens("晴天【伴奏】"), ["instrumental"]);
    assert.deepEqual(extractVersionTokens("晴天（纯音乐）"), ["instrumental"]);
    assert.deepEqual(extractVersionTokens("晴天（钢琴版）"), ["instrumental"]);
    assert.deepEqual(extractVersionTokens("晴天（吉他版）"), ["instrumental"]);
    assert.deepEqual(extractVersionTokens("晴天（女声版）"), ["vocal"]);
    assert.deepEqual(extractVersionTokens("晴天 (Remix)"), ["remix"]);
    assert.deepEqual(extractVersionTokens("晴天 (Cover)"), ["cover"]);
    assert.deepEqual(extractVersionTokens("晴天（片段）"), ["clip"]);
});

// ---------------------------------------------------------------------------
// 2. 同专辑兜底档
// ---------------------------------------------------------------------------

test("[album] 《我要（吉他弹唱祝福版）》→ 同专辑《我要》判 album（歌手不同、时长差 >3s）", async () => {
    const result = await matchMusicItem(
        {
            platform: "qishui",
            id: "q-bawo",
            title: "我要（吉他弹唱祝福版）",
            artist: "临水清",
            duration: 240,
            album: "我要",
        },
        "tx",
        {
            search: makeSearch([
                { id: "tx-bawo", title: "我要", artist: "宋巨东", duration: 260, album: "我要" },
            ]),
        },
    );
    assert.deepEqual(result.matched, { platform: "tx", id: "tx-bawo" });
    assert.equal(result.matchLevel, "album");
    assert.match(result.message, /同专辑|替代版本/);
});

test("[album] 专辑名归一：忽略括号 / 空格 / 全半角 / 大小写", async () => {
    const result = await matchMusicItem(
        { platform: "qishui", id: "q", title: "我要（吉他弹唱祝福版）", artist: "临水清", duration: 240, album: "Test Album（Deluxe）" },
        "wy",
        {
            search: makeSearch([
                { id: "wy-x", title: "我要", artist: "别人", duration: 300, album: "testalbum" },
            ]),
        },
    );
    assert.deepEqual(result.matched, { platform: "wy", id: "wy-x" });
    assert.equal(result.matchLevel, "album");
});

test("[album] Live 即使同专辑也硬拒绝", async () => {
    await assertAlbumRejected(
        { title: "我要（吉他弹唱祝福版）", album: "我要" },
        { title: "我要 (Live)", album: "我要" },
        /版本词/,
    );
});

test("[album] 伴奏即使同专辑也硬拒绝", async () => {
    await assertAlbumRejected(
        { title: "我要（吉他弹唱祝福版）", album: "我要" },
        { title: "我要【伴奏】", album: "我要" },
        /版本词/,
    );
});

test("[album] 专辑不同 → 不走 album 档（歌手不同 + 时长差大 → 拒绝）", async () => {
    await assertAlbumRejected(
        { title: "我要（吉他弹唱祝福版）", album: "我要" },
        { title: "我要", album: "别的专辑" },
        /未达到|时长差/,
    );
});

test("[album] 歌名核心名不同 → 不走 album 档（即使专辑相同）", async () => {
    await assertAlbumRejected(
        { title: "我要（吉他弹唱祝福版）", album: "我要" },
        { title: "我要啊", album: "我要" },
        /未达到|时长差|歌名/,
    );
});

// ---------------------------------------------------------------------------
// 3. 优先级：强 > 弱 > album
// ---------------------------------------------------------------------------

test("[优先级] 同批候选里弱匹配优先于 album", async () => {
    const result = await matchMusicItem(
        { platform: "qishui", id: "q", title: "秋风", artist: "徐化文", duration: 200, album: "A" },
        "tx",
        {
            search: makeSearch([
                // album 档：同专辑同核心名，但歌手不同、时长差 100s
                { id: "album-hit", title: "秋风", artist: "某人", duration: 300, album: "A" },
                // 弱匹配：歌手不同、时长差 1s（无专辑，避免「专辑差异极大」把弱匹配挡掉）
                { id: "weak-hit", title: "秋风", artist: "四熹丸子", duration: 201 },
            ]),
        },
    );
    assert.deepEqual(result.matched, { platform: "tx", id: "weak-hit" });
    assert.equal(result.matchLevel, "weak");
});

test("[优先级] 同批候选里强匹配优先于 album", async () => {
    const result = await matchMusicItem(
        { platform: "qishui", id: "q", title: "秋风", artist: "徐化文", duration: 200, album: "A" },
        "tx",
        {
            search: makeSearch([
                { id: "album-hit", title: "秋风", artist: "某人", duration: 300, album: "A" },
                { id: "strong-hit", title: "秋风", artist: "徐化文", duration: 201, album: "B" },
            ]),
        },
    );
    assert.deepEqual(result.matched, { platform: "tx", id: "strong-hit" });
    assert.equal(result.matchLevel, "strong");
});

/**
 * 断言 album 场景被拒绝。
 *
 * @param source 原曲片段
 * @param candidate 候选片段
 * @param reasonPattern 期望的原因正则
 */
async function assertAlbumRejected(
    source: { title: string; album: string },
    candidate: { title: string; album: string },
    reasonPattern: RegExp,
): Promise<void> {
    const verdict = classifyMatch(
        { ...source, artist: "临水清", duration: 240 },
        { ...candidate, artist: "宋巨东", duration: 300 },
    );
    assert.equal(verdict.level, null);
    assert.match(String(verdict.reason), reasonPattern);
}
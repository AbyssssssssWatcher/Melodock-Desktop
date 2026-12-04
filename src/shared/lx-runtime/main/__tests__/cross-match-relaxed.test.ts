/**
 * @file 跨平台匹配「去括号副标题」放宽规则单测
 * @description
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/cross-match-relaxed.test.ts`
 *
 * 汽水导入的歌经常带一长串英文副标题（`摘（Leaves fall, dreams rise）`），
 * 而目标平台上的同名曲可能只叫 `摘`。严格比较永远对不上，用户看到的就是
 * 「同样的歌、同样的音源，无界能播，这里报所有源都不可播放」。
 *
 * 放宽必须有边界：Live / 重制版不能被当成录音室版。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    getCoreTitle,
    isSameSong,
    matchMusicItem,
    WEAK_DURATION_TOLERANCE_SEC,
} from "../cross-match";

test("[放宽] 核心名：去掉括号副标题（全角/半角/方括号）", () => {
    assert.equal(getCoreTitle("摘（Leaves fall, dreams rise）"), "摘");
    assert.equal(getCoreTitle("晴天 (Live)"), "晴天");
    assert.equal(getCoreTitle("晴天【伴奏】"), "晴天");
    assert.equal(getCoreTitle("晴天"), "晴天");
});

test("[放宽] 严格名不同但核心名相同 + 时长接近 → 允许匹配", () => {
    const verdict = isSameSong(
        { title: "摘（Leaves fall, dreams rise）", artist: "陈抒妮", duration: 200 },
        { title: "摘", artist: "陈抒妮", duration: 205 },
    );
    assert.equal(verdict.matched, true);
});

test("[放宽] 括号内是版本信息（Live/伴奏）→ 即使时长相同也不放宽", () => {
    const live = isSameSong(
        { title: "晴天", artist: "周杰伦", duration: 269 },
        { title: "晴天 (Live)", artist: "周杰伦", duration: 269 },
    );
    assert.equal(live.matched, false);

    const instrumental = isSameSong(
        { title: "晴天【伴奏】", artist: "周杰伦", duration: 269 },
        { title: "晴天", artist: "周杰伦", duration: 269 },
    );
    assert.equal(instrumental.matched, false);
});

test("[放宽] 版本时长差超过阈值 → 拒绝（Live 版不能被当成录音室版）", () => {
    const live = isSameSong(
        { title: "晴天 (Live)", artist: "周杰伦", duration: 300 },
        { title: "晴天", artist: "周杰伦", duration: 269 },
    );
    assert.equal(live.matched, false);

    // 边界：非版本副标题，正好在强匹配 5s 内仍允许
    const near = isSameSong(
        { title: "摘（Leaves fall, dreams rise）", artist: "陈抒妮", duration: 265 },
        { title: "摘", artist: "陈抒妮", duration: 269 },
    );
    assert.equal(near.matched, true);
    assert.equal(WEAK_DURATION_TOLERANCE_SEC, 3);

    // Live 版即使时长接近，也不走放宽
    const liveNear = isSameSong(
        { title: "晴天 (Live)", artist: "周杰伦", duration: 271 },
        { title: "晴天", artist: "周杰伦", duration: 269 },
    );
    assert.equal(liveNear.matched, false);
});

test("[放宽] 放宽匹配缺时长 → 拒绝（无法确认版本）", () => {
    const verdict = isSameSong(
        { title: "摘（Leaves fall, dreams rise）", artist: "陈抒妮" },
        { title: "摘", artist: "陈抒妮" },
    );
    assert.equal(verdict.matched, false);
});

test("[放宽] 歌手仍然必须命中：核心名相同但歌手不同 → 拒绝", () => {
    const verdict = isSameSong(
        { title: "摘（Leaves fall, dreams rise）", artist: "陈抒妮", duration: 200 },
        { title: "摘", artist: "别人", duration: 200 },
    );
    assert.equal(verdict.matched, false);
});

test("[搜索] 关键词用核心名（不带括号副标题），并逐位歌手回退", async () => {
    const keywords: string[] = [];
    await matchMusicItem(
        {
            platform: "qishui",
            id: "1",
            title: "摘（Leaves fall, dreams rise）",
            artist: "陈抒妮 / 某人",
            duration: 200,
        },
        "tx",
        {
            search: async (_platform, keyword) => {
                keywords.push(keyword);
                return [];
            },
        },
    );
    // ① 第一位歌手 → ② 每一位歌手（第二位）→ ④ 歌名单独（无专辑）
    assert.deepEqual(keywords, ["摘 陈抒妮", "摘 某人", "摘"]);
});

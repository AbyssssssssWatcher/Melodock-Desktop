/**
 * @file 逐字高亮纯函数单测
 * @description
 * 运行：`npx tsx --test src/renderer/components/MusicDetail/widgets/Lyric/char-highlight.test.ts`
 *
 * 重点覆盖 team-lead 点名的两个「观感 bug」：
 * 1. 字唱完了但进度还没走完（行长算短了）；
 * 2. 进度走完了但字还没唱完（行长算长了）。
 * 这两条都靠「行长 = nextLine.time - line.time，末行用兜底」来保证。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    CHAR_ALPHA_MAX,
    CHAR_ALPHA_MIN,
    LAST_LINE_FALLBACK_SEC,
    MAX_CHARS_PER_LINE,
    MIN_LINE_DURATION_SEC,
    charAlpha,
    charFillBoundary,
    clamp01,
    computeCharFill,
    evenFillBoundary,
    getCharStarts,
    resolveLineProgress,
    splitChars,
    toCharFill,
} from "./char-highlight";

test("1. 行内进度：正常行 / 未到行首 / 已过行尾 / 末行兜底", () => {
    // 10s 行，唱到 5s → 0.5
    assert.equal(resolveLineProgress(15, 10, 20), 0.5);
    // 还没到行首 → 0
    assert.equal(resolveLineProgress(3, 10, 20), 0);
    // 已过下一行 → 1
    assert.equal(resolveLineProgress(25, 10, 20), 1);
    // 末行（无下一行）→ 按 4s 兜底
    assert.equal(resolveLineProgress(2, 0, null), 0.5);
    assert.equal(LAST_LINE_FALLBACK_SEC, 4);
    console.log("  \u2713 [1] 行内进度 — 正常/未到/越过/末行兜底");
});

test("2. 超短行不被除零：两句时间戳相同或极近时仍返回有限值", () => {
    const progress = resolveLineProgress(10, 10, 10);
    assert.ok(Number.isFinite(progress));
    assert.equal(progress, 0);
    // 行长下限生效：0.1s 的行不会在 0.1s 内就把整行点亮
    assert.ok(MIN_LINE_DURATION_SEC >= 0.3);
    const half = resolveLineProgress(10.175, 10, 10.1);
    assert.ok(half < 0.6, `超短行的进度应被拉平，实际 ${half}`);
    console.log(`  \u2713 [2] 超短行 — 进度被下限 ${MIN_LINE_DURATION_SEC}s 拉平`);
});

test("3. 均分兜底：progress × 字数（这就是「只有 LRC 也能逐字」的原因）", () => {
    assert.equal(evenFillBoundary(0, 10), 0);
    assert.equal(evenFillBoundary(0.5, 10), 5);
    assert.equal(evenFillBoundary(1, 10), 10);
    assert.equal(evenFillBoundary(2, 10), 10, "progress 超界要夹住");
    assert.equal(evenFillBoundary(0.5, 0), 0, "0 字返回 0（不能 NaN）");
    assert.equal(getCharStarts({ lrc: "x", time: 0 }), null, "没有逐字数据时返回 null");
    const realStarts = [0, 120, 300];
    assert.deepEqual(
        getCharStarts({ lrc: "x", time: 0, charStarts: realStarts }),
        realStarts,
        "QRC 挂上 charStarts 后必须原样返回",
    );
    assert.deepEqual(getCharStarts({ lrc: "x", time: 0, charStarts: [] }), null, "空数组等同没有");
    console.log("  \u2713 [3] 均分兜底 — 0/0.5/1/超界/0 字（有 charStarts 时走真实时间轴）");
});

test("4. 边界分解：整数部分=当前字，小数=字内百分比", () => {
    assert.deepEqual(toCharFill(0, 5), { index: 0, frac: 0 });
    assert.deepEqual(toCharFill(2.5, 5), { index: 2, frac: 0.5 });
    // 全部唱完：index 夹到字数，frac 归 0
    assert.deepEqual(toCharFill(5.7, 5), { index: 5, frac: 0 });
    assert.deepEqual(toCharFill(-1, 5), { index: 0, frac: 0 }, "负数要夹住");
    console.log("  \u2713 [4] 边界分解 — 0/2.5/越界/负数");
});

test("5. 颜色插值：0.55 → 1（对应上游 140→255）", () => {
    assert.equal(charAlpha(0), CHAR_ALPHA_MIN);
    assert.equal(charAlpha(1), CHAR_ALPHA_MAX);
    assert.ok(Math.abs(charAlpha(0.5) - 0.775) < 1e-6);
    assert.equal(charAlpha(2), CHAR_ALPHA_MAX, "超界夹住");
    assert.equal(charAlpha(-1), CHAR_ALPHA_MIN);
    console.log(`  \u2713 [5] alpha 插值 — ${CHAR_ALPHA_MIN} → ${CHAR_ALPHA_MAX}`);
});

test("6. 逐字时间轴（扩展点）：给出 charStarts 时按真实时间轴推进", () => {
    // 3 个字，起始 0 / 1000 / 2000，行长 3000
    const starts = [0, 1000, 2000];
    assert.equal(charFillBoundary(starts, 3, 0, 3000), 0, "0 进度 → 第 0 字开始");
    assert.equal(charFillBoundary(starts, 3, 0.5, 3000), 1.5, "1500ms → 第 1 字半亮");
    assert.ok(charFillBoundary(starts, 3, 1, 3000) >= 2, "结束时应到最后一字");
    console.log("  \u2713 [6] 逐字时间轴 — 按 charStarts 插值（将来接 YRC 无需改渲染层）");
});

test("7. emoji / 生僻字不被拆坏（代理对）", () => {
    const chars = splitChars("爱🤍你");
    assert.equal(chars.length, 3, "emoji 必须算 1 个字");
    assert.equal(chars[1], "🤍");
    console.log("  \u2713 [7] 代理对 — emoji 算 1 个字，不会被拆成乱码");
});

test("8. computeCharFill：空行 / 超长行退回整行渲染（防 3000 span 卡顿）", () => {
    assert.equal(computeCharFill("", 0.5, null, 1000), null, "空行不走逐字");
    const tooLong = "字".repeat(MAX_CHARS_PER_LINE + 1);
    assert.equal(computeCharFill(tooLong, 0.5, null, 1000), null, "超长行走整行渲染");

    const normal = computeCharFill("一二三四", 0.5, null, 1000);
    assert.ok(normal);
    assert.equal(normal?.count, 4);
    assert.equal(normal?.index, 2, "4 字 × 0.5 → 当前字是第 2 个");
    assert.equal(normal?.frac, 0);
    console.log(`  \u2713 [8] 降级保护 — 空行/超 ${MAX_CHARS_PER_LINE} 字退回整行`);
});

test("9. 「字唱完但进度没走完」不会发生：进度 1 时一定全部点亮", () => {
    const text = "这是一句比较长的歌词用来验证行长";
    const fill = computeCharFill(text, 1, null, 4000);
    assert.ok(fill);
    assert.equal(fill?.index, fill?.count, "进度到 1 时所有字都已唱");
    assert.equal(fill?.frac, 0);
    // 反过来：进度 0 时一个字都不该亮
    const zero = computeCharFill(text, 0, null, 4000);
    assert.equal(zero?.index, 0);
    assert.equal(zero?.frac, 0);
    console.log("  \u2713 [9] 首尾对齐 — 0 全暗 / 1 全亮");
});

test("10. clamp01 对 NaN / Infinity 安全", () => {
    assert.equal(clamp01(Number.NaN), 0);
    assert.equal(clamp01(Number.POSITIVE_INFINITY), 1);
    assert.equal(clamp01(Number.NEGATIVE_INFINITY), 0);
    assert.equal(clamp01(0.42), 0.42);
    console.log("  \u2713 [10] clamp01 — NaN/±Infinity 都安全");
});

/**
 * @file 歌词时间轴解析单测
 * @description
 * 运行：`npx tsx --test src/renderer/utils/__tests__/lyric-parser.test.ts`
 *
 * 背景一（W1）：用户反馈《ドゥーマー》歌词不滚动、跳转几百分钟。真实样本
 * （网易云 `wy:2737471087`）时间戳是 `[00:07:36]` / `[02:25:49]` 这种**三段冒号、
 * 第三段是厘秒**的 `mm:ss:cc`（冒号当小数点），旧实现当 `h:mm:ss` 算成 456s / 8749s。
 *
 * 背景二（P1 复审）：若只按「首段两位即厘秒」逐 token 猜，会把标准 `[01:02:03]`
 * （1 时 2 分 3 秒 = 3723s）误判成 `mm:ss:cc`（62.03s）。故改为**文件级消歧**：
 * 全文件出现任一「三段且末段 > 59」的 token（秒不可能 ≥60，只可能是厘秒）才整份按
 * `mm:ss:cc`，否则三段无小数一律按 `h:mm:ss`。
 */
import test from "node:test";
import assert from "node:assert/strict";

import LyricParser, { parseTimeToken } from "../lyric-parser";

/** 容差断言（浮点比较） */
function near(actual: number, expected: number, eps = 1e-6) {
    assert.ok(
        Math.abs(actual - expected) < eps,
        `期望 ${expected}，实际 ${actual}`,
    );
}

// ---------------------------------------------------------------------------
// 一、parseTimeToken 单 token（默认 "auto"：末段>59→厘秒，否则 h:mm:ss）
// ---------------------------------------------------------------------------

test("[T1] 标准两段 [00:12.34] => 12.34s", () => {
    near(parseTimeToken("00:12.34"), 12.34);
});

test("[T2] 两段整秒 [01:02] => 62s", () => {
    near(parseTimeToken("01:02"), 62);
});

test("[T3] 三段 h:mm:ss [1:02:03] => 3723s（小时不补零）", () => {
    near(parseTimeToken("1:02:03"), 3723);
});

test("[T4] 三段 h:mm:ss [01:02:03] => 3723s（两位补零小时，P1 核心）", () => {
    // 关键回归：不能被误判为 mm:ss:cc(=62.03s)
    near(parseTimeToken("01:02:03"), 3723);
});

test("[T5] 单段纯数字毫秒 [123456] => 123.456s", () => {
    near(parseTimeToken("123456"), 123.456);
});

test("[T6] 单段纯数字秒 [999] => 999s（<=1000 不转毫秒）", () => {
    near(parseTimeToken("999"), 999);
});

test("[T7] 单段 [0] => 0s", () => {
    near(parseTimeToken("0"), 0);
});

test("[T8] 空 / 非法 => 0", () => {
    near(parseTimeToken(""), 0);
    near(parseTimeToken("   "), 0);
    near(parseTimeToken("abc"), 0);
    near(parseTimeToken("12:ab"), 0);
    near(parseTimeToken("1:2:x"), 0);
});

test("[T9] 标准 h:mm:ss.xx [1:02:03.45] => 3723.45s（末段带点走 h:mm:ss）", () => {
    near(parseTimeToken("1:02:03.45"), 3723.45);
});

test("[T10] 三段末段<59 默认按 h:mm:ss：[00:12:34] => 754s（0时12分34秒）", () => {
    // auto 模式下末段 34<59 不判厘秒 → h:mm:ss = 0*3600 + 12*60 + 34 = 754s
    near(parseTimeToken("00:12:34"), 754);
});

test("[T11] 三段末段>59 默认按 mm:ss:cc：[00:12:83] => 12.83s", () => {
    near(parseTimeToken("00:12:83"), 12.83);
});

test("[T12] 显式模式：可确定 h:mm:ss / mm:ss:cc 两种语义", () => {
    near(parseTimeToken("00:07:36", "centisecond"), 7.36);
    near(parseTimeToken("02:25:49", "centisecond"), 145.49);
    near(parseTimeToken("01:02:03", "hms"), 3723);
    near(parseTimeToken("1:02:03", "hms"), 3723);
});

// ---------------------------------------------------------------------------
// 二、整份歌词解析：文件级消歧
// ---------------------------------------------------------------------------

test("[T13] 标准 h:mm:ss 歌词文件（无末段>59）不被误判为厘秒", () => {
    const raw = [
        "[00:00.00] 开头",
        "[1:02:03] 一小时零二分零三秒",
        "[01:02:03] 同上（两位补零小时）",
    ].join("\n");
    const items = new LyricParser(raw).getLyricItems();
    const byLrc = new Map(items.map((i) => [i.lrc, i.time]));
    // 两行都必须是 3723s，而不是 62.03s
    near(byLrc.get("一小时零二分零三秒")!, 3723);
    near(byLrc.get("同上（两位补零小时）")!, 3723);
});

test("[T14] 厘秒歌词文件（含末段>59）整份按 mm:ss:cc 解读", () => {
    const raw = [
        "[00:00.00] 作词",
        "[00:07:36] A",
        "[00:09:14] B",
        "[00:14:66] C", // 66 > 59 → 触发文件级厘秒
        "[02:25:49] D",
    ].join("\n");
    const parser = new LyricParser(raw);
    const items = parser.getLyricItems();
    const byLrc = new Map(items.map((i) => [i.lrc, i.time]));
    near(byLrc.get("A")!, 7.36);
    near(byLrc.get("B")!, 9.14);
    near(byLrc.get("C")!, 14.66);
    near(byLrc.get("D")!, 145.49);
    assert.ok(
        Math.max(...items.map((i) => i.time)) < 200,
        "厘秒文件总长应约 2.4 分钟，不应上百分钟",
    );
    // 播放到 8s 应命中 7.36s 那句 A（而非停在首行）
    assert.equal(new LyricParser(raw).getPosition(8)?.lrc, "A");
});

test("[T15] 整段混入 [123456] + 标准行：getPosition(125) 命中毫秒行", () => {
    const raw = [
        "[00:00.00] 第0行",
        "[01:00.00] 第1行",
        "[02:00.00] 第2行",
        "[123456] 毫秒行",
        "[03:00.00] 第3行",
    ].join("\n");
    const parser = new LyricParser(raw);
    const items = parser.getLyricItems();
    near(items[3].time, 123.456); // 排序后 0/60/120/123.456/180
    assert.equal(parser.getPosition(125)?.lrc, "毫秒行");
    assert.equal(new LyricParser(raw).getPosition(61)?.lrc, "第1行");
});

test("[T16] 真实《ドゥーマー》片段（含末段>59）整段解析：时间轴不再放大", () => {
    const raw = [
        "[00:00.00] 作词 : 東京真中",
        "[00:01.00] 作曲 : 東京真中",
        "[00:07:36]ぶっ飛んだアイデアにはNo No",
        "[00:09:14]なんてやってられんな",
        "[00:21:75]Oh No", // 75 > 59 → 触发厘秒
        "[02:25:49]Lay Back and Dive",
    ].join("\n");
    const items = new LyricParser(raw).getLyricItems();
    const times = items.map((i) => i.time);
    near(times[2], 7.36);
    near(times[3], 9.14);
    near(times[4], 21.75);
    near(times[5], 145.49);
    assert.ok(
        Math.max(...times) < 200,
        `最大时间 ${Math.max(...times)}s 不应超过 200s`,
    );
    assert.equal(
        new LyricParser(raw).getPosition(8)?.lrc,
        "ぶっ飛んだアイデアにはNo No",
    );
});

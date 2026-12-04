/**
 * @file QRC 解析单测
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/qrc.test.ts`
 *
 * 解密（`qrc-decoder` 的非标准 3DES）不做单测：那是第三方库的职责，
 * 这里只覆盖「解密之后的文本怎么变成 LRC + 逐字时间轴」这段自有逻辑。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { formatQrcLrcTime, parseQrc, parseQrcContent } from "../qrc";

test("1. 毫秒转 LRC 时间戳：必须能原样解析回毫秒", () => {
    assert.equal(formatQrcLrcTime(0), "[00:00.000]");
    assert.equal(formatQrcLrcTime(9551), "[00:09.551]");
    assert.equal(formatQrcLrcTime(65551), "[01:05.551]");
    assert.equal(formatQrcLrcTime(3600000), "[60:00.000]");
    console.log("  \u2713 [1] formatQrcLrcTime — 毫秒精度不丢");
});

test("2. 中文逐字：一个字一个时间戳，直接作为相对行首毫秒", () => {
    const lines = parseQrcContent("[2250,2250]词(2250,450)：(2700,450)周(3150,450)");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].text, "词：周");
    assert.deepEqual(lines[0].starts, [0, 450, 900]);
    console.log("  \u2713 [2] 中文逐字 — 绝对毫秒已转相对行首");
});

test("3. 英文按单词给时间：token 内的多个字符要均分", () => {
    // Shape(1000,500) 是 5 个字符共享 500ms；of(1595,190) 是 2 个字符共享 190ms
    const lines = parseQrcContent("[1000,2000]Shape(1000,500) (1500,95)of(1595,190)");
    assert.equal(lines[0].text, "Shape of");
    assert.deepEqual(lines[0].starts, [0, 100, 200, 300, 400, 500, 595, 690]);
    console.log("  \u2713 [3] 英文 token — 按字符数均分时间");
});

test("4. 跳过 meta 行：日文 kana 行里的 (x,y) 不能被当歌词", () => {
    const lines = parseQrcContent(
        [
            "[ti:Lemon]",
            "[offset:0]",
            "[kana:1よね1づけん1しゆ(1547,224)め(1771,153)]",
            "[1547,2240]ゆ(1547,224)め(1771,153)",
        ].join("\n"),
    );
    assert.equal(lines.length, 1, "只有数字行算歌词");
    assert.equal(lines[0].text, "ゆめ");
    assert.deepEqual(lines[0].starts, [0, 224]);
    console.log("  \u2713 [4] meta 行 — kana 被正确跳过");
});

test("5. 尾部空白裁掉后 starts 与字符一一对应", () => {
    const lines = parseQrcContent("[0,1000]Hi (0,500) (500,100)");
    assert.equal(lines[0].text, "Hi", "尾部空格不显示");
    assert.equal(lines[0].starts.length, Array.from(lines[0].text).length);
    console.log("  \u2713 [5] trimEnd — text 与 starts 长度一致");
});

test("6. starts 单调不减：重叠时间戳也不会倒退", () => {
    // 第二个 token 的起始时间早于前一个字的结束时间（平台偶发脏数据）
    const lines = parseQrcContent("[1000,2000]甲(1000,900)乙(1200,100)");
    const { starts } = lines[0];
    for (let index = 1; index < starts.length; index++) {
        assert.ok(starts[index] >= starts[index - 1], `starts[${index}] 倒退了`);
    }
    console.log("  \u2713 [6] 单调性 — 脏时间戳被夹平");
});

test("7. parseQrc：剥离 XML 外壳并反转义实体", () => {
    const xml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<QrcInfos>",
        '<QrcHeadInfo SaveTime="269" Version="100"/>',
        '<LyricInfo LyricCount="1">',
        '<Lyric_1 LyricType="1" LyricContent="[ti:&quot;晴天&quot;]',
        "[offset:0]",
        "[0,2250]晴(0,160)天(160,160)",
        '"/>',
        "</LyricInfo>",
        "</QrcInfos>",
    ].join("\n");

    const result = parseQrc(xml);
    assert.equal(result.lines.length, 1);
    assert.equal(result.lines[0].text, "晴天");
    assert.equal(result.lrc, "[00:00.000]晴天");
    console.log("  \u2713 [7] parseQrc — XML 外壳 / 实体都处理了");
});

test("8. parseQrc：没有 XML 外壳的纯正文也能吃", () => {
    const result = parseQrc("[0,1000]一(0,500)二(500,500)");
    assert.equal(result.lrc, "[00:00.000]一二");
    console.log("  \u2713 [8] parseQrc — 容错纯正文");
});

test("9. 空行 / 只有空白的一行被丢弃", () => {
    const lines = parseQrcContent("[0,1000] (0,100)\n[1000,1000]实(1000,500)");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].text, "实");
    console.log("  \u2713 [9] 空行过滤");
});

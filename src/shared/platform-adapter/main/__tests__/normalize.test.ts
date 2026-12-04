/**
 * @file 归一化单测（T11 验收 1：≥15 条规则）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/normalize.test.ts`
 *
 * 这些用例是**聚合去重与黑名单的行为契约**：改规则前先看用例，否则「同一首歌去不掉」或
 * 「把不同的歌误合并」都会静默发生（不会报错，只会少歌或多歌）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    getNormKey,
    isSameSongByNormKey,
    normalizeArtist,
    normalizeTitle,
    splitArtists,
    stripBracketed,
} from "../normalize";

test("1. 全角 → 半角（NFKC）", () => {
    assert.equal(normalizeTitle("Ｌｉｖｅ　Ｆｏｒｅｖｅｒ"), normalizeTitle("Live Forever"));
    assert.equal(normalizeTitle("ＡＢＣ１２３"), "abc123");
    console.log("  \u2713 [1] 全角字母/数字/全角空格");
});

test("2. 大小写不敏感", () => {
    assert.equal(normalizeTitle("Hello World"), normalizeTitle("hello world"));
    assert.equal(normalizeTitle("HELLO"), "hello");
    console.log("  \u2713 [2] 大小写");
});

test("3. 去括号附注 (Live) / （伴奏）/ [Remix]", () => {
    assert.equal(normalizeTitle("曹操 (Live)"), "曹操");
    assert.equal(normalizeTitle("曹操（伴奏）"), "曹操");
    assert.equal(normalizeTitle("曹操 [Remix]"), "曹操");
    console.log("  \u2713 [3] 圆括号/中文圆括号/方括号");
});

test("4. 去中文方括号【】与书名号《》", () => {
    assert.equal(normalizeTitle("晴天【钢琴版】"), "晴天");
    assert.equal(normalizeTitle("青花瓷《live》"), "青花瓷");
    console.log("  \u2713 [4] 【】与《》");
});

test("5. 嵌套括号（先删最内层，循环多轮）", () => {
    assert.equal(normalizeTitle("歌名 ((A) B)"), "歌名");
    assert.equal(normalizeTitle("歌名 (Live (Remix))"), "歌名");
    // stripBracketed 保留空格，压缩交给 normalizeBase
    assert.equal(stripBracketed("a(b(c)d)e").replace(/\s+/g, " ").trim(), "a e");
    assert.equal(stripBracketed("x(y(z)w)v").replace(/\s+/g, " ").trim(), "x v");
    console.log("  \u2713 [5] 嵌套括号（多层）");
});

test("6. feat. / ft. / featuring 及其后的合作信息", () => {
    assert.equal(normalizeTitle("Stay feat. Justin Bieber"), "stay");
    assert.equal(normalizeTitle("Stay ft. Justin Bieber"), "stay");
    assert.equal(normalizeTitle("Stay (feat. Justin Bieber)"), "stay");
    assert.equal(normalizeTitle("Stay Featuring Justin Bieber"), "stay");
    console.log("  \u2713 [6] feat./ft./featuring");
});

test("7. 歌手分隔符统一：/ ＆ & 、 ， vs ×", () => {
    assert.equal(normalizeArtist("周杰伦/费玉清"), "周杰伦/费玉清");
    assert.equal(normalizeArtist("周杰伦 & 费玉清"), "周杰伦/费玉清");
    assert.equal(normalizeArtist("周杰伦＆费玉清"), "周杰伦/费玉清");
    assert.equal(normalizeArtist("周杰伦、费玉清"), "周杰伦/费玉清");
    assert.equal(normalizeArtist("周杰伦，费玉清"), "周杰伦/费玉清");
    assert.equal(normalizeArtist("周杰伦 vs 费玉清"), "周杰伦/费玉清");
    console.log("  \u2713 [7] 分隔符 / & ＆ 、 ， vs");
});

test("8. 去重音（diacritics）", () => {
    assert.equal(normalizeTitle("Beyoncé"), "beyonce");
    assert.equal(normalizeTitle("Cordeiro De Nanã"), "cordeiro de nana");
    assert.equal(normalizeArtist("Sigur Rós"), "sigur ros");
    console.log("  \u2713 [8] 重音");
});

test("9. 空歌手 / 空歌名不崩，且键不歧义", () => {
    assert.equal(normalizeArtist(""), "");
    assert.equal(normalizeTitle(""), "");
    assert.equal(getNormKey("稻香", ""), "稻香|");
    assert.notEqual(getNormKey("稻香", ""), getNormKey("稻香", "周杰伦"));
    assert.equal(getNormKey("", ""), "|");
    console.log("  \u2713 [9] 空歌手/空歌名");
});

test("10. 空格、下划线、连字符、引号等标点统一去掉", () => {
    assert.equal(normalizeTitle("Hello   World"), "hello world");
    assert.equal(normalizeTitle("Hello_World"), "hello world");
    assert.equal(normalizeTitle("Hello-World"), "hello world");
    assert.equal(normalizeTitle("Hello—World"), "hello world");
    assert.equal(normalizeTitle("“Hello” World"), "hello world");
    console.log("  \u2713 [10] 空白/下划线/连字符/中文引号");
});

test("11. 噪音词：live / remix / remastered / cover / demo / instrumental", () => {
    assert.equal(normalizeTitle("晴天 Live"), "晴天");
    assert.equal(normalizeTitle("晴天 Remix"), "晴天");
    assert.equal(normalizeTitle("晴天 Remastered"), "晴天");
    assert.equal(normalizeTitle("晴天 Cover"), "晴天");
    assert.equal(normalizeTitle("晴天 Instrumental"), "晴天");
    console.log("  \u2713 [11] 无括号的尾缀噪音词");
});

test("12. 不误伤：deliver / livehouse 这类词不该被当成噪音", () => {
    assert.equal(normalizeTitle("Deliver"), "deliver");
    assert.equal(normalizeTitle("Livehouse"), "livehouse");
    console.log("  \u2713 [12] 不误伤（词边界）");
});

test("13. 同一首歌跨平台归一后相等（核心收益）", () => {
    // wy 与 tx 的写法差异：括号附注、feat、大小写、分隔符
    const wy = { title: "曹操 (Live)", artist: "林俊杰" };
    const tx = { title: "曹操", artist: "林俊杰" };
    assert.equal(getNormKey(wy.title, wy.artist), getNormKey(tx.title, tx.artist));
    assert.equal(isSameSongByNormKey(wy, tx), true);

    const a = { title: "Stay feat. Justin Bieber", artist: "The Kid LAROI & Justin Bieber" };
    const b = { title: "Stay", artist: "The Kid Laroi/Justin Bieber" };
    assert.equal(isSameSongByNormKey(a, b), true);
    console.log("  \u2713 [13] 跨平台同曲归一相等");
});

test("14. 不同的歌不会被误合并", () => {
    assert.equal(
        isSameSongByNormKey({ title: "晴天", artist: "周杰伦" }, { title: "晴天", artist: "其他歌手" }),
        false,
    );
    assert.equal(
        isSameSongByNormKey({ title: "晴天", artist: "周杰伦" }, { title: "阴天", artist: "周杰伦" }),
        false,
    );
    console.log("  \u2713 [14] 不误合并（歌名/歌手不同）");
});

test("15. splitArtists：拆出数组并去空段", () => {
    assert.deepEqual(splitArtists("周杰伦 & 费玉清"), ["周杰伦", "费玉清"]);
    assert.deepEqual(splitArtists("A//B"), ["a", "b"]);
    assert.deepEqual(splitArtists(""), []);
    console.log("  \u2713 [15] splitArtists");
});

test("16. 幂等：归一化两次结果一致（黑名单落库要能重复算）", () => {
    const once = getNormKey("曹操 (Live)", "林俊杰 & 某合唱");
    const twice = getNormKey(once.split("|")[0], once.split("|")[1]);
    assert.equal(once, twice);
    console.log("  \u2713 [16] 幂等");
});

test("17. 纯符号/纯空白的歌名归一后为空", () => {
    assert.equal(normalizeTitle("！！？"), "");
    assert.equal(normalizeTitle("   "), "");
    console.log("  \u2713 [17] 纯符号/纯空白");
});

test("18. 日文/俄文等非拉丁字符原样保留（只做全半角与标点处理）", () => {
    assert.equal(normalizeTitle("千年の祈り"), "千年の祈り");
    assert.equal(normalizeTitle("Танцы"), "танцы");
    console.log("  \u2713 [18] 非拉丁字符");
});

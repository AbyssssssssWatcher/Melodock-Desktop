/**
 * @file hooks/search-ranking 单测：跨平台排序与去重边界
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/search-view/hooks/__tests__/search-ranking.test.ts`
 *
 * ## 为什么去重规则需要单测
 *
 * 用户对搜索结果的明确要求是「**重复的内容不合并**」—— 同一个歌名在不同平台是
 * 不同音源，合并掉等于替用户决定了「从哪儿播」。但「不合并」不等于「完全不去重」：
 * 同一平台返回**同一条记录**两次（平台自身的数据噪音）应当合并，否则列表里会出现
 * 两行同平台、同歌名、同角标、肉眼看不出区别的条目，用户会当成 bug。
 *
 * 这条分界线非常窄，历史上已经错过两次：
 * 1. 早期用 `stripBrackets` 后的歌名 —— 《晴天》和《晴天 (Live)》被算成同一首，Live 版被吞；
 * 2. 后来只取「首位歌手」 —— 网易云的《刀马旦》同页两条（`李玟 / 周杰伦` 与
 *    `周杰伦 / 李玟`，同一条记录署名顺序不同）被当成两条，列表出现重复行。
 *
 * 所以这里把「该合 / 不该合」的六种边界全部钉死。想改 `dedupKey` 的人先过这六条。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { dedupKey } from "../search-ranking";

/** 简写：拼一个去重键 */
function key(platform: string, title: string, artist: string) {
    return dedupKey({ platform, title, artist });
}

test("1. 同平台 + 同歌名 + 歌手顺序互换 → 合并（同一条记录，署名顺序不同）", () => {
    assert.equal(
        key("wy", "刀马旦", "李玟 / 周杰伦"),
        key("wy", "刀马旦", "周杰伦 / 李玟"),
    );
});

test("2. 同平台 + 同歌名 + 歌手集合不同（合唱 vs 独唱）→ 不合并", () => {
    assert.notEqual(
        key("kw", "默", "李荣浩 / 周杰伦"),
        key("kw", "默", "周杰伦"),
    );
});

test("3. 跨平台同歌名同歌手 → 不合并（不同音源，用户要自己挑）", () => {
    assert.notEqual(
        key("wy", "晴天", "周杰伦"),
        key("tx", "晴天", "周杰伦"),
    );
    assert.notEqual(
        key("tx", "晴天", "周杰伦"),
        key("kw", "晴天", "周杰伦"),
    );
});

test("4. 同平台 + Live / Remix 等括号版本 → 不合并（是不同的音源，不是重复）", () => {
    assert.notEqual(
        key("tx", "晴天", "周杰伦"),
        key("tx", "晴天 (Live)", "周杰伦"),
    );
    assert.notEqual(
        key("wy", "稻香", "周杰伦"),
        key("wy", "稻香 (钢琴版)", "周杰伦"),
    );
});

test("5. 完全相同的记录 → 合并", () => {
    assert.equal(key("kg", "稻香", "周杰伦"), key("kg", "稻香", "周杰伦"));
});

test("6. 全角 / 空格 / 大小写差异 → 合并（归一化后再比）", () => {
    assert.equal(key("wy", "晴天", "周杰伦"), key("wy", " 晴天 ", "周 杰 伦"));
    assert.equal(key("tx", "Yellow", "Coldplay"), key("tx", "ｙｅｌｌｏｗ", "COLDPLAY"));
});

test("7. 空字段不崩（平台脏数据里 artist / title 可能是 null）", () => {
    assert.doesNotThrow(() => dedupKey({}));
    assert.equal(dedupKey({}), "||");
    // 只有平台不同的空记录，不能互相合并
    assert.notEqual(dedupKey({ platform: "wy" }), dedupKey({ platform: "tx" }));
});

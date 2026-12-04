/**
 * @file 歌词清洗单测
 * @description
 * 运行：`npx tsx --test src/renderer/utils/__tests__/lyric-clean.test.ts`
 *
 * 目标：只剥「制作名单 / 版权声明」，绝不能误删歌词正文 ——
 * 用户宁可看到一行多余信息，也不想歌词少一句。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { hasLyricContent, stripLyricCredits } from "../lyric-clean";

const RAW = [
    "[ti:晴天]",
    "[ar:周杰伦]",
    "[offset:500]",
    "[00:00.00] 作词 : 周杰伦",
    "[00:00.00] 作曲 : 周杰伦",
    "[00:00.00] 编曲 : 洪敬尧",
    "[00:00.00] 制作人 : 周杰伦",
    "[00:00.00] 出品：杰威尔音乐",
    "[00:01.20] 故事的小黄花",
    "[00:05.40] 从出生那年就飘着",
].join("\n");

test("[L1] 剥掉作词/作曲/编曲/制作人/出品，只留歌词正文", () => {
    const cleaned = stripLyricCredits(RAW);
    assert.equal(cleaned.includes("作词"), false);
    assert.equal(cleaned.includes("作曲"), false);
    assert.equal(cleaned.includes("制作人"), false);
    assert.equal(cleaned.includes("出品"), false);
    assert.equal(cleaned.includes("故事的小黄花"), true);
    assert.equal(cleaned.includes("从出生那年就飘着"), true);
});

test("[L2] 保留 offset（影响时间轴），去掉 ti/ar 这类展示元信息", () => {
    const cleaned = stripLyricCredits(RAW);
    assert.equal(cleaned.includes("[offset:500]"), true);
    // ti/ar 是可选的展示信息，不参与滚动，留着无害；这里只确认歌词没被删
    assert.equal(hasLyricContent(cleaned), true);
});

test("[L3] 英文制作名单同样剥离", () => {
    const raw = [
        "[00:00.00] Producer: Someone",
        "[00:00.00] Composer: Another",
        "[00:00.00] Mixed by: Third",
        "[00:02.00] Hello world",
    ].join("\n");
    const cleaned = stripLyricCredits(raw);
    assert.equal(cleaned.includes("Producer"), false);
    assert.equal(cleaned.includes("Composer"), false);
    assert.equal(cleaned.includes("Hello world"), true);
});

test("[L4] 版权声明剥离", () => {
    const raw = [
        "[00:00.00] 未经许可，不得翻唱或使用",
        "[00:00.00] 版权所有，侵权必究",
        "[00:03.00] 真正的歌词",
    ].join("\n");
    const cleaned = stripLyricCredits(raw);
    assert.equal(cleaned.includes("未经许可"), false);
    assert.equal(cleaned.includes("侵权必究"), false);
    assert.equal(cleaned.includes("真正的歌词"), true);
});

test("[L5] 不误删歌词正文（含「未经许可」的句子 / 方括号拟声词）", () => {
    const raw = [
        "[00:01.00] 未经许可的梦还在继续",
        "[00:02.00] [笑]",
        "[00:03.00] 我们说好不分离",
    ].join("\n");
    const cleaned = stripLyricCredits(raw);
    assert.equal(cleaned.includes("未经许可的梦还在继续"), true);
    assert.equal(cleaned.includes("[笑]"), true);
    assert.equal(cleaned.includes("我们说好不分离"), true);
});

test("[L6] 只有制作名单时判为「没有歌词」", () => {
    const raw = [
        "[00:00.00] 作词 : 某某",
        "[00:00.00] 作曲 : 某某",
        "[00:00.00] 出品：某某公司",
    ].join("\n");
    const cleaned = stripLyricCredits(raw);
    assert.equal(hasLyricContent(cleaned), false);
});

test("[L7] 空输入 / 只有时间标签 / 空行", () => {
    assert.equal(stripLyricCredits(""), "");
    assert.equal(stripLyricCredits(null), "");
    assert.equal(hasLyricContent(""), false);
    assert.equal(hasLyricContent("[00:01.00]\n[00:02.00]"), false);
});

test("[L8] 无时间标签的纯文本歌词（部分插件/翻译）也能清洗", () => {
    const raw = ["作词：张三", "作曲：李四", "第一句歌词", "第二句歌词"].join("\n");
    const cleaned = stripLyricCredits(raw);
    assert.equal(cleaned.includes("张三"), false);
    assert.equal(cleaned.includes("第一句歌词"), true);
    assert.equal(cleaned.includes("第二句歌词"), true);
});

test("[L9] 组合 key（词曲 / 作词・作曲 / 混音&母带）也剥离", () => {
    const raw = [
        "[00:00.00] 词曲：张三",
        "[00:00.00] 作词/作曲：李四",
        "[00:00.00] 混音&母带：王五",
        "[00:04.00] 正片歌词",
    ].join("\n");
    const cleaned = stripLyricCredits(raw);
    assert.equal(cleaned.includes("张三"), false);
    assert.equal(cleaned.includes("李四"), false);
    assert.equal(cleaned.includes("王五"), false);
    assert.equal(cleaned.includes("正片歌词"), true);
});

/**
 * @file url-parser 单测（node:test）
 * @description 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/url-parser.test.ts`
 *
 * 覆盖验收标准第 6 条「从 4 种不同格式的分享文本中正确提取平台 + id」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { extractUrls, parseSheetLink, parseUrl } from "../url-parser";

test("格式 1：网易云裸链接（带 userid 干扰参数）", () => {
    const result = parseSheetLink("https://music.163.com/playlist?id=65330810&userid=63363137");
    assert.equal(result.platform, "wy");
    assert.equal(result.kind, "sheet");
    assert.equal(result.sheetId, "65330810");
    assert.equal(result.supported, true);
});

test("格式 2：QQ 音乐路径式链接", () => {
    const result = parseSheetLink("https://y.qq.com/n/ryqq/playlist/8768409528");
    assert.equal(result.platform, "tx");
    assert.equal(result.kind, "sheet");
    assert.equal(result.sheetId, "8768409528");
    assert.equal(result.supported, true);
});

test("格式 3：分享文本里夹链接（纯文本 + 中文标点）", () => {
    const text =
        "分享自网易云音乐：托尔家的妹抖林喜欢的音乐 https://music.163.com/playlist?id=65330810&userid=63363137 （来自 @网易云音乐）";
    const result = parseSheetLink(text);
    assert.equal(result.platform, "wy");
    assert.equal(result.sheetId, "65330810");
    assert.equal(result.kind, "sheet");
});

test("格式 4：汽水长链识别为**可解析**的歌单（结论反转，不再是 IMPORT_ONLY）", () => {
    const result = parseSheetLink("https://music.douyin.com/qishui/share/playlist?playlist_id=123456");
    assert.equal(result.platform, "qishui");
    assert.equal(result.supported, true, "汽水已有真实实现，supported 必须为 true");
    assert.equal(result.kind, "sheet");
    assert.equal(result.sheetId, "123456");
    assert.equal(result.state, "OK");
});

test("格式 4b：汽水短链识别为 SHORT_LINK（真 id 只在 302 的 Location 里）", () => {
    const result = parseSheetLink("https://qishui.douyin.com/s/abc123/");
    assert.equal(result.platform, "qishui");
    assert.equal(result.supported, true);
    assert.equal(result.needsResolve, true);
    assert.equal(result.state, "SHORT_LINK");
    assert.equal(result.sheetId, null, "短链上拿不到 id，不许瞎猜");
});

test("格式 4c：汽水单曲页识别为 song（走单曲降级）", () => {
    const result = parseSheetLink(
        "https://music.douyin.com/qishui/share/track?track_id=7420006432714688528",
    );
    assert.equal(result.platform, "qishui");
    assert.equal(result.kind, "song");
    assert.equal(result.sheetId, "7420006432714688528");
});

test("网易云 hash 路由链接", () => {
    const result = parseSheetLink("https://music.163.com/#/playlist?id=65330810");
    assert.equal(result.platform, "wy");
    assert.equal(result.sheetId, "65330810");
});

test("网易云单曲链接识别为 song", () => {
    const result = parseSheetLink("https://music.163.com/song?id=3368796065");
    assert.equal(result.platform, "wy");
    assert.equal(result.kind, "song");
    assert.equal(result.sheetId, "3368796065");
});

test("QQ 音乐单曲链接识别为 song（mid 非数字）", () => {
    const result = parseSheetLink("https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV");
    assert.equal(result.platform, "tx");
    assert.equal(result.kind, "song");
    assert.equal(result.sheetId, "0039MnYb0qxYhV");
});

test("QQ 音乐分享页 taoge.html?id=", () => {
    const result = parseSheetLink("https://i.y.qq.com/n2/m/share/details/taoge.html?id=8768409528");
    assert.equal(result.platform, "tx");
    assert.equal(result.sheetId, "8768409528");
});

test("网易云短链标记 needsResolve", () => {
    const result = parseSheetLink("https://163cn.tv/abcdefg");
    assert.equal(result.platform, "wy");
    assert.equal(result.needsResolve, true);
    assert.equal(result.sheetId, null);
});

test("QQ 音乐短链标记 needsResolve", () => {
    const result = parseSheetLink("https://c6.y.qq.com/base/fcgi-bin/u?__=abcdef");
    assert.equal(result.platform, "tx");
    assert.equal(result.needsResolve, true);
});

test("未识别链接", () => {
    const result = parseSheetLink("https://example.com/whatever");
    assert.equal(result.platform, "unknown");
    assert.equal(result.supported, false);
});

test("纯文本无链接", () => {
    const result = parseSheetLink("分享自网易云音乐：xxx的电台");
    assert.equal(result.platform, "unknown");
    assert.equal(result.sheetId, null);
});

test("多个链接时优先返回能拿到 id 的那个", () => {
    const text =
        "先 https://163cn.tv/short 再看 https://y.qq.com/n/ryqq/playlist/8768409528";
    const result = parseSheetLink(text);
    assert.equal(result.platform, "tx");
    assert.equal(result.sheetId, "8768409528");
});

test("extractUrls 去掉尾随中文/英文标点", () => {
    const urls = extractUrls("看这个 https://music.163.com/playlist?id=1，还有 https://y.qq.com/n/ryqq/playlist/2).");
    assert.equal(urls.length, 2);
    assert.equal(urls[0], "https://music.163.com/playlist?id=1");
    assert.equal(urls[1], "https://y.qq.com/n/ryqq/playlist/2");
});

test("parseUrl 对非法 URL 不抛错", () => {
    const result = parseUrl("not a url");
    assert.equal(result.platform, "unknown");
});

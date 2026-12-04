/**
 * @file 「歌单漫游」卡片数字格式化单测（纯离线，`npx tsx --test`）
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/recommend-sheets-view/__tests__/format-count.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { formatPlayCount, formatSongCount } from "../format-count";

test("formatPlayCount：一万以下原样输出", () => {
    assert.equal(formatPlayCount(0), "0");
    assert.equal(formatPlayCount(1876), "1876");
    assert.equal(formatPlayCount(9999), "9999");
});

test("formatPlayCount：万位保留一位小数并去掉 .0", () => {
    assert.equal(formatPlayCount(10000), "1万");
    assert.equal(formatPlayCount(12345), "1.2万");
    assert.equal(formatPlayCount(1234567), "123.5万");
});

test("formatPlayCount：亿位保留一位小数并去掉 .0", () => {
    assert.equal(formatPlayCount(100000000), "1亿");
    assert.equal(formatPlayCount(123456789), "1.2亿");
});

test("formatPlayCount：非法值返回空串（调用方不渲染这一项）", () => {
    assert.equal(formatPlayCount(undefined), "");
    assert.equal(formatPlayCount(null), "");
    assert.equal(formatPlayCount(Number.NaN), "");
    assert.equal(formatPlayCount(Number.POSITIVE_INFINITY), "");
    assert.equal(formatPlayCount(-1), "");
});

test("formatSongCount：正数带「首」，0 与非法值返回空串", () => {
    assert.equal(formatSongCount(187), "187 首");
    assert.equal(formatSongCount(1), "1 首");
    assert.equal(formatSongCount(0), "");
    assert.equal(formatSongCount(undefined), "");
    assert.equal(formatSongCount(Number.NaN), "");
});

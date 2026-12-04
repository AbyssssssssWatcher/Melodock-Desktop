/**
 * @file renderer/core/__tests__/cover-url.test.ts
 * @description {@link toCoverUrl} 的单测：在线原样、本地走 melodock-file、坏值退 undefined。
 *
 * 运行：`npx tsx --test src/renderer/core/__tests__/cover-url.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { toCoverUrl } from "../cover-url";

test("在线封面 http(s) 原样返回", () => {
    assert.equal(toCoverUrl("https://cdn/a.jpg"), "https://cdn/a.jpg");
    assert.equal(toCoverUrl("http://cdn/a.jpg"), "http://cdn/a.jpg");
});

test("file:// 标准形态走 melodock-file 协议", () => {
    assert.equal(
        toCoverUrl("file:///D:/covers/a.png"),
        `melodock-file://local/?p=${encodeURIComponent("D:/covers/a.png")}`,
    );
});

test("file: 少斜杠 / Windows 绝对路径同样走 melodock-file 协议", () => {
    assert.equal(
        toCoverUrl("file:D:/covers/a.png"),
        `melodock-file://local/?p=${encodeURIComponent("D:/covers/a.png")}`,
    );
    assert.equal(
        toCoverUrl("D:\\covers\\a.png"),
        `melodock-file://local/?p=${encodeURIComponent("D:\\covers\\a.png")}`,
    );
    assert.equal(
        toCoverUrl("\\\\server\\share\\a.png"),
        `melodock-file://local/?p=${encodeURIComponent("\\\\server\\share\\a.png")}`,
    );
});

test("空值 / 非法百分号转义返回 undefined（调用方走渐变兜底）", () => {
    assert.equal(toCoverUrl(undefined), undefined);
    assert.equal(toCoverUrl(""), undefined);
    assert.equal(toCoverUrl("file:///%E0%A4%A"), undefined);
    assert.equal(toCoverUrl("file:///"), undefined);
});
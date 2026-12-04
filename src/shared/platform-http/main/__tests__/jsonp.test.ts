/**
 * @file JSONP 剥离单测（node:test，不引入 jest/vitest）
 * @description 运行方式（任选其一）：
 *   `npx tsx --test src/shared/platform-http/main/__tests__/jsonp.test.ts`
 *   `node --import tsx --test src/shared/platform-http/main/__tests__/jsonp.test.ts`
 *
 * 重点用例：歌名/歌手名含圆括号时必须正确解析（QQ 音乐真实数据里存在
 * `曹操 (Live)` 这类值，贪婪正则会把它吃掉）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { looksLikeJsonp, stripJsonp, tryStripJsonp, JsonpParseError } from "../jsonp";

test("正常 JSONP：jsonCallback({\"a\":1})", () => {
    assert.deepEqual(stripJsonp("jsonCallback({\"a\":1})"), { a: 1 });
});

test("歌名含括号：jsonCallback({\"name\":\"曹操 (Live)\"})", () => {
    const result = stripJsonp<{ name: string }>("jsonCallback({\"name\":\"曹操 (Live)\"})");
    assert.equal(result.name, "曹操 (Live)");
});

test("多层嵌套括号：jsonCallback({\"name\":\"(A(B)C)\"})", () => {
    const result = stripJsonp<{ name: string }>("jsonCallback({\"name\":\"(A(B)C)\"})");
    assert.equal(result.name, "(A(B)C)");
});

test("带尾分号：jsonCallback({\"a\":1});", () => {
    assert.deepEqual(stripJsonp("jsonCallback({\"a\":1});"), { a: 1 });
});

test("纯 JSON 原样返回（非 JSONP）", () => {
    assert.deepEqual(stripJsonp("{\"code\":0,\"data\":{\"n\":2}}"), { code: 0, data: { n: 2 } });
});

test("纯 JSON 数组原样返回", () => {
    assert.deepEqual(stripJsonp("[1,2,3]"), [1, 2, 3]);
});

test("jQuery 风格回调名 + 前后空白", () => {
    const text = "\n  jQuery11240634040181134112_1699999999999({\"ret\":1});\n";
    assert.deepEqual(stripJsonp(text), { ret: 1 });
});

test("真实 QQ 音乐歌单响应形态（含括号歌名 + 嵌套对象）", () => {
    const raw =
        "jsonCallback({\"code\":0,\"cdlist\":[{\"dissname\":\"我喜欢\",\"songlist\":[" +
        "{\"mid\":\"000rvzuy0pcw4a\",\"name\":\"曹操 (Live)\",\"interval\":177," +
        "\"singer\":[{\"name\":\"林俊杰\"}],\"album\":{\"mid\":\"003H0tql2E4Wv1\",\"name\":\"曹操 (Live 版)\"}}" +
        "]}]})";
    const parsed = stripJsonp<{
        code: number;
        cdlist: Array<{ songlist: Array<{ name: string; album: { name: string } }> }>;
    }>(raw);
    assert.equal(parsed.code, 0);
    assert.equal(parsed.cdlist[0].songlist[0].name, "曹操 (Live)");
    assert.equal(parsed.cdlist[0].songlist[0].album.name, "曹操 (Live 版)");
});

test("带 BOM 的 JSONP", () => {
    assert.deepEqual(stripJsonp("\uFEFFcb({\"ok\":true})"), { ok: true });
});

test("非法 JSON 抛 JsonpParseError 且带 snippet", () => {
    assert.throws(
        () => stripJsonp("cb({oops})"),
        (error: unknown) => {
            assert.ok(error instanceof JsonpParseError);
            assert.ok(error.snippet.length > 0);
            return true;
        },
    );
});

test("空响应抛错", () => {
    assert.throws(() => stripJsonp("   "), JsonpParseError);
});

test("tryStripJsonp 失败返回 null 不抛错", () => {
    assert.equal(tryStripJsonp("cb({oops})"), null);
    assert.deepEqual(tryStripJsonp("cb({\"a\":1})"), { a: 1 });
});

test("looksLikeJsonp 判定", () => {
    assert.equal(looksLikeJsonp("jsonCallback({\"a\":1})"), true);
    assert.equal(looksLikeJsonp("{\"a\":1}"), false);
});

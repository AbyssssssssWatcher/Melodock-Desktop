/**
 * @file main/__tests__/folia-favorite-answer.test.ts
 * @description
 * ♥️ 收藏回答的归一化规则。
 *
 * 这条规则决定红心实心 / 空心，错一次就是「点了没反应」或「收藏失败却显示成功」：
 * 1. 成功收藏 → `liked: true`；
 * 2. 成功取消 → `liked: false` 且 `ok: true`（不能把取消当成失败）；
 * 3. 写库失败 → `ok: false`，`liked` 保持渲染层报的原值（Folia 据此回滚乐观状态）；
 * 4. 没收到回答（超时 / 非对象）→ `ok: false, liked: false`，绝不能给实心。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-favorite-answer.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { toFavoriteAnswer } from "../folia/favorite-answer";

test("收藏成功：ok 与 liked 都原样带出", () => {
    assert.deepEqual(toFavoriteAnswer({ ok: true, liked: true }), { ok: true, liked: true });
});

test("取消收藏也是成功：ok 为 true、liked 为 false", () => {
    assert.deepEqual(toFavoriteAnswer({ ok: true, liked: false }), { ok: true, liked: false });
});

test("写库失败：ok 为 false，liked 保留渲染层报的原值", () => {
    assert.deepEqual(toFavoriteAnswer({ ok: false, liked: true }), { ok: false, liked: true });
});

test("没收到回答（null / undefined / 非对象）：一律 ok:false + 空心", () => {
    assert.deepEqual(toFavoriteAnswer(null), { ok: false, liked: false });
    assert.deepEqual(toFavoriteAnswer(undefined), { ok: false, liked: false });
    assert.deepEqual(toFavoriteAnswer("true"), { ok: false, liked: false });
    assert.deepEqual(toFavoriteAnswer(1), { ok: false, liked: false });
});

test("回答缺字段：liked 只认真正的 true，缺 ok 按成功算", () => {
    assert.deepEqual(toFavoriteAnswer({}), { ok: true, liked: false });
    assert.deepEqual(toFavoriteAnswer({ liked: "true" }), { ok: true, liked: false });
    assert.deepEqual(toFavoriteAnswer({ liked: 1 }), { ok: true, liked: false });
});
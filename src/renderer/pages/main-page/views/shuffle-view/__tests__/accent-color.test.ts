/**
 * @file pages/main-page/views/shuffle-view/__tests__/accent-color.test.ts
 * @description
 * 封面取色的强调色推导单测（**纯离线**）：图标颜色按亮度分档、
 * `#rgb` / `#rrggbb` 两种写法、非法输入兜底、取色失败兜底。
 *
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/shuffle-view/__tests__/accent-color.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    FALLBACK_ACCENT,
    pickOnColor,
    resolveAccent,
} from "../accent-color";

const DARK = "#111114";
const LIGHT = "#ffffff";

test("纯白底 → 深色图标（白底白字等于没有图标）", () => {
    assert.equal(pickOnColor("#ffffff"), DARK);
});

test("纯黑底 → 白图标", () => {
    assert.equal(pickOnColor("#000000"), LIGHT);
});

test("兜底绿 #1ed760（亮度 0.573）→ 深色图标", () => {
    assert.equal(pickOnColor("#1ed760"), DARK);
});

test("暗红 #8b0000（亮度 0.163）→ 白图标", () => {
    assert.equal(pickOnColor("#8b0000"), LIGHT);
});

test("中灰 #808080（亮度 0.502，刚好在分界点下方）→ 白图标", () => {
    assert.equal(pickOnColor("#808080"), LIGHT);
});

test("浅灰 #c0c0c0（亮度 0.753）→ 深色图标", () => {
    assert.equal(pickOnColor("#c0c0c0"), DARK);
});

test("#rgb 简写与 #rrggbb 等价", () => {
    assert.equal(pickOnColor("#fff"), pickOnColor("#ffffff"));
    assert.equal(pickOnColor("#000"), pickOnColor("#000000"));
    // 绿色简写亮度同样够亮 → 深色图标
    assert.equal(pickOnColor("#0f0"), DARK);
});

test("首尾空白与大小写不影响结果", () => {
    assert.equal(pickOnColor("  #FFFFFF  "), DARK);
    assert.equal(pickOnColor("#8B0000"), LIGHT);
});

test("非法输入一律按深底处理给白图标", () => {
    for (const bad of ["", "#", "#12", "#12345", "#1234567", "#gggggg", "red", "rgb(0,0,0)"]) {
        assert.equal(pickOnColor(bad), LIGHT, `非法输入 ${JSON.stringify(bad)} 不该给深色图标`);
    }
});

test("取色成功：用 primary 当地色，图标色按亮度推", () => {
    assert.deepEqual(resolveAccent({ primary: "#0b1b3a", ok: true }), {
        color: "#0b1b3a",
        on: LIGHT,
    });
    assert.deepEqual(resolveAccent({ primary: "#f2e9d0", ok: true }), {
        color: "#f2e9d0",
        on: DARK,
    });
});

test("取色失败 / 无结果 → 绿色兜底", () => {
    assert.deepEqual(resolveAccent({ primary: "#4a4a4a", ok: false }), FALLBACK_ACCENT);
    assert.deepEqual(resolveAccent(null), FALLBACK_ACCENT);
    assert.deepEqual(resolveAccent(undefined), FALLBACK_ACCENT);
});

test("取色成功但 primary 不是合法 hex → 也走兜底（否则按钮会变成透明）", () => {
    assert.deepEqual(resolveAccent({ primary: "var(--primaryColor)", ok: true }), FALLBACK_ACCENT);
    assert.deepEqual(resolveAccent({ primary: "", ok: true }), FALLBACK_ACCENT);
});

test("兜底色就是原来的绿，且图标是深色", () => {
    assert.equal(FALLBACK_ACCENT.color, "#1ed760");
    assert.equal(FALLBACK_ACCENT.on, DARK);
});

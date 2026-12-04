/**
 * @file PlatformAuth/__tests__/login-copy.test.ts
 * @description 扫码 App 文案映射的单测（纯函数，无 Electron / 无 React）。
 *
 * 运行：`npx tsx --test src/renderer/components/Modal/templates/PlatformAuth/__tests__/login-copy.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { QR_SCAN_APP_NAMES, resolveQrScanAppName } from "../login-copy";

test("汽水：二维码要用抖音 App 扫，不是「汽水 App」", () => {
    assert.equal(QR_SCAN_APP_NAMES.qishui, "抖音");
    assert.equal(resolveQrScanAppName("qishui", "汽水"), "抖音");
});

test("其它平台不受影响：仍用平台自己的名字", () => {
    assert.equal(resolveQrScanAppName("wy", "网易云"), "网易云");
    assert.equal(resolveQrScanAppName("tx", "QQ音乐"), "QQ音乐");
    assert.equal(resolveQrScanAppName("kg", "酷狗"), "酷狗");
    assert.equal(resolveQrScanAppName("bodian", "波点"), "波点");
});

test("大小写 / 首尾空白归一后再查表", () => {
    assert.equal(resolveQrScanAppName(" QiShui ", "汽水"), "抖音");
});

test("空值 / 非法值：回落到调用方给的平台名（不编造 App 名）", () => {
    assert.equal(resolveQrScanAppName(null, "未知平台"), "未知平台");
    assert.equal(resolveQrScanAppName(undefined, "未知平台"), "未知平台");
    assert.equal(resolveQrScanAppName("   ", "未知平台"), "未知平台");
    assert.equal(resolveQrScanAppName("unknown-platform", "未知平台"), "未知平台");
});
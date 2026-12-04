/**
 * @file main/__tests__/folia-volume-command.test.ts
 * @description
 * A2：`/melo/command {name:"volume"}` 的离线单测（纯模块，不加载 electron）。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-volume-command.test.ts`
 *
 * 坏值口径与 F 侧 `test/unit/melo/hostVolume.test.ts` 对齐：null / 布尔 / 空串 /
 * 空白串 / 数组 / 对象一律**忽略命令**，绝不能下发成 0（静音）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    HOST_VOLUME_COMMAND,
    resolveHostVolume,
    resolveVolumeCommand,
} from "../folia/volume-command";

test("resolveHostVolume：把 number 与非空数字字符串夹到 0..1", () => {
    assert.equal(resolveHostVolume(0.5), 0.5);
    assert.equal(resolveHostVolume(0), 0);
    assert.equal(resolveHostVolume(1), 1);
    assert.equal(resolveHostVolume(-1), 0);
    assert.equal(resolveHostVolume(2), 1);
    assert.equal(resolveHostVolume("0.3"), 0.3);
    assert.equal(resolveHostVolume("-1"), 0);
    assert.equal(resolveHostVolume("2"), 1);
    assert.equal(resolveHostVolume(" 0.4 "), 0.4);
});

test("resolveHostVolume：坏值一律返回 null，绝不变成静音命令", () => {
    assert.equal(resolveHostVolume(null), null);
    assert.equal(resolveHostVolume(undefined), null);
    assert.equal(resolveHostVolume(false), null);
    assert.equal(resolveHostVolume(true), null);
    assert.equal(resolveHostVolume(""), null);
    assert.equal(resolveHostVolume("   "), null);
    assert.equal(resolveHostVolume([]), null);
    assert.equal(resolveHostVolume({}), null);
    assert.equal(resolveHostVolume("abc"), null);
    assert.equal(resolveHostVolume(Number.NaN), null);
    assert.equal(resolveHostVolume(Number.POSITIVE_INFINITY), null);
});

test("resolveVolumeCommand：只认 volume，值非法不下发", () => {
    assert.equal(HOST_VOLUME_COMMAND, "volume");
    assert.deepEqual(resolveVolumeCommand({ name: "volume", value: 0.72 }), { type: "volume", value: 0.72 });
    assert.deepEqual(resolveVolumeCommand({ name: "volume", value: "0.25" }), { type: "volume", value: 0.25 });
    assert.deepEqual(resolveVolumeCommand({ name: "volume", value: 9 }), { type: "volume", value: 1 });
    assert.equal(resolveVolumeCommand({ name: "toggle", value: 0.5 }), null);
    assert.equal(resolveVolumeCommand({ name: "seek", value: 12 }), null);
    assert.equal(resolveVolumeCommand({}), null);
    assert.equal(resolveVolumeCommand({ name: "volume" }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: "x" }), null);
});

test("resolveVolumeCommand：坏值不会下发成静音（QA 回归）", () => {
    assert.equal(resolveVolumeCommand({ name: "volume", value: null }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: undefined }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: false }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: true }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: "" }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: "   " }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: [] }), null);
    assert.equal(resolveVolumeCommand({ name: "volume", value: {} }), null);
});

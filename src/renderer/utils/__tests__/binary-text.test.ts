/**
 * @file renderer/utils/__tests__/binary-text.test.ts
 * @description
 * `binary-text` 单测（**纯离线、纯函数**）：把 preload 读回来的二进制转成 base64 / UTF-8 文本。
 *
 * 回归背景：设置头像、导入歌单文件时渲染进程里根本没有 `Buffer`，旧实现直接抛
 * `Uncaught ReferenceError: Buffer is not defined`，功能整块不可用（打包版才明显）。
 * 修好后这里必须锁住三件事：
 * 1. **分块 base64 与 Node 的 `Buffer.toString("base64")` 逐字节一致** —— 分块边界最容易写错
 *    （`subarray` 越界 / 最后一块长度不对 / `btoa` 只认 Latin-1），出问题不会报错、只会静默产出
 *    一张解不开的头像；
 * 2. **0 字节与大文件都不炸** —— 空头像文件、几 MB 的封面都是真实输入；
 * 3. **UTF-8 非法序列不抛错** —— 用 GBK 编码的 txt 冒充歌单文件是常见误操作。
 *
 * 运行：`npx tsx --test src/renderer/utils/__tests__/binary-text.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { bytesToBase64, bytesToUtf8Text, toUint8Array } from "../binary-text";

/**
 * 造一段确定性的字节序列（不随机，失败可复现）。
 *
 * @param length 长度
 * @returns 0~255 循环偏移的字节数组
 */
function makeBytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
        bytes[index] = (index * 37 + 11) & 0xff;
    }
    return bytes;
}

test("toUint8Array：Uint8Array 原样返回（Node Buffer 也是它的子类）", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    assert.equal(toUint8Array(bytes), bytes);

    // preload 侧 `fs/promises.readFile` 跨桥后就是这个形状
    const bufferLike = Buffer.from([4, 5, 6]);
    assert.equal(toUint8Array(bufferLike), bufferLike);
});

test("toUint8Array：裸 ArrayBuffer 包一层", () => {
    const arrayBuffer = new Uint8Array([7, 8, 9]).buffer;
    const result = toUint8Array(arrayBuffer);

    assert.ok(result instanceof Uint8Array);
    assert.deepEqual(Array.from(result), [7, 8, 9]);
});

test("toUint8Array：DataView / TypedArray 按 byteOffset 与 byteLength 取窗口", () => {
    const underlying = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
    const view = new DataView(underlying.buffer, 2, 3);

    assert.deepEqual(Array.from(toUint8Array(view)), [2, 3, 4]);

    const int16 = new Int16Array(underlying.buffer, 4, 1);
    assert.deepEqual(Array.from(toUint8Array(int16)), [4, 5]);
});

test("toUint8Array：非法入参退化成空数组，不抛错", () => {
    for (const value of [null, undefined, "", "abc", 0, 42, {}, [], true]) {
        const result = toUint8Array(value);
        assert.ok(result instanceof Uint8Array);
        assert.equal(result.length, 0);
    }
});

test("bytesToBase64：0 字节返回空串（空头像文件不能炸）", () => {
    assert.equal(bytesToBase64(new Uint8Array(0)), "");
    assert.equal(toUint8Array(null).length, 0);
});

test("bytesToBase64：不同长度都与 Node 的 base64 逐字节一致（含分块边界）", () => {
    // 0x8000 是 `bytesToBase64` 的块大小：边界前 1 / 正好 / 边界后 1 必须都覆盖
    const lengths = [1, 2, 3, 4, 5, 31, 32_767, 32_768, 32_769, 65_536, 65_537];

    for (const length of lengths) {
        const bytes = makeBytes(length);
        assert.equal(
            bytesToBase64(bytes),
            Buffer.from(bytes).toString("base64"),
            `长度 ${length} 的 base64 与 Node 不一致`,
        );
    }
});

test("bytesToBase64：0~255 全字节值不丢高位（btoa 只认 Latin-1 的坑）", () => {
    const bytes = new Uint8Array(256);
    for (let index = 0; index < 256; index += 1) {
        bytes[index] = index;
    }

    assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString("base64"));
});

test("bytesToBase64：300KB / 1MB 大文件不越界、不栈溢出", () => {
    for (const length of [300 * 1024, 1024 * 1024]) {
        const bytes = makeBytes(length);
        const encoded = bytesToBase64(bytes);

        assert.equal(encoded, Buffer.from(bytes).toString("base64"));
        // base64 长度公式 4 * ceil(n / 3)
        assert.equal(encoded.length, Math.ceil(length / 3) * 4);
    }
});

test("bytesToUtf8Text：0 字节返回空串", () => {
    assert.equal(bytesToUtf8Text(new Uint8Array(0)), "");
});

test("bytesToUtf8Text：中文（多字节）解码正确", () => {
    const text = "我喜欢 - 周杰伦 / 七里香";
    const bytes = new Uint8Array(Buffer.from(text, "utf-8"));

    assert.equal(bytesToUtf8Text(bytes), text);
});

test("bytesToUtf8Text：非法 UTF-8 序列替换成 U+FFFD，不抛错", () => {
    // 0xff 不是任何合法 UTF-8 序列的首字节；GBK 编码的「我」= 0xCE 0xD2 也是非法 UTF-8
    const gbkLike = new Uint8Array([0xce, 0xd2, 0xff, 0x41]);
    const decoded = bytesToUtf8Text(gbkLike);

    assert.equal(decoded.includes("\uFFFD"), true);
    assert.equal(decoded.endsWith("A"), true);
});

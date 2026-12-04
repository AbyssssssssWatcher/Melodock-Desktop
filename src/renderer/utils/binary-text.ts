/**
 * @file src/renderer/utils/binary-text.ts
 * @description
 * 把 preload 读回来的二进制内容（`Uint8Array` / `ArrayBuffer`）转成 **base64 / UTF-8 文本**。
 *
 * ## 为什么不能用 `Buffer`
 *
 * `fsUtil.readFile` 在 preload 侧用的是 Node 的 `fs/promises`，返回的是 `Buffer`；
 * 但跨 `contextBridge` 之后它按结构化克隆进了**渲染进程**——那里是浏览器环境，
 * **没有 `Buffer` 这个全局变量**（webpack 不会为渲染层注入 Node polyfill）。
 *
 * 症状：设置头像、导入歌单文件时控制台抛
 * `Uncaught ReferenceError: Buffer is not defined`，功能整块不可用。
 * 打包版才明显，因为开发期 devtools 里偶尔能看到 webpack 的垫片，容易误判。
 *
 * 这里只用标准 Web API：
 * - base64：`btoa` + 分块（每块 0x8000 字节），见 {@link bytesToBase64}；
 * - UTF-8：`TextDecoder`，见 {@link bytesToUtf8Text}。
 */

/**
 * 把跨桥拿到的二进制值规整成 `Uint8Array`。
 *
 * 三种可能：已经是 `Uint8Array`（含 Node `Buffer`，它是 `Uint8Array` 的子类）、
 * 裸 `ArrayBuffer`、其它 `ArrayBufferView`（`DataView` / 各种 TypedArray）。
 * 入参非法时返回空数组（调用方按「内容为空」处理，不抛错）。
 *
 * @param value preload 的读文件结果
 * @returns 规整后的字节数组（可能是空数组）
 */
export function toUint8Array(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) {
        return value;
    }
    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
        const view = value as ArrayBufferView;
        return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    }
    return new Uint8Array(0);
}

/**
 * 一次的字符串块大小。
 *
 * `btoa` 只接受「一段 Latin-1 字符串」，而 `String.fromCharCode.apply` 的参数个数
 * 有上限（V8 大约 65535，旧的 Safari / 部分内核更小，Chrome 里超过 12 万会抛
 * `Maximum call stack size exceeded`）。0x8000 = 32768，离上限有 2 倍余量，
 * 一个大封面（几 MB）也只多几次循环。
 */
const BASE64_CHUNK_SIZE = 0x8000;

/**
 * 字节数组 → base64（不带 `data:` 前缀）。
 *
 * @param bytes 待编码的字节
 * @returns base64 字符串（空输入返回空串）
 */
export function bytesToBase64(bytes: Uint8Array): string {
    if (!bytes?.length) {
        return "";
    }
    let binary = "";
    for (let index = 0; index < bytes.length; index += BASE64_CHUNK_SIZE) {
        const chunk = bytes.subarray(index, index + BASE64_CHUNK_SIZE);
        binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
    }
    return btoa(binary);
}

/**
 * 字节数组 → UTF-8 文本。
 *
 * `fatal: false`（默认）会把非法序列替换成 U+FFFD，而不是抛错 ——
 * 导入歌单文件时「看起来是 txt 其实是 GBK」不该直接崩掉整个流程，
 * 后面的解析器会给出「内容看不懂」的提示。
 *
 * @param bytes 待解码的字节
 * @returns 文本（空输入返回空串）
 */
export function bytesToUtf8Text(bytes: Uint8Array): string {
    if (!bytes?.length) {
        return "";
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

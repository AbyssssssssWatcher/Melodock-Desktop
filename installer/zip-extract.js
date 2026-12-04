/**
 * @file installer/zip-extract.js
 * @description
 * 安装器用的极简 ZIP 解包器，**只依赖 Node 内置的 `fs` / `zlib`**。
 *
 * ## 为什么自己解 ZIP，而不是调 7z.exe / PowerShell Expand-Archive
 *
 * 需求里允许两种做法：「vendor 里的 7z.exe」或「PowerShell Expand-Archive」。
 * 这两条路都试过之后选了第三条（纯 Node 实现），理由：
 *
 * 1. **进度必须按条目回传**。`Expand-Archive` 只有一个黑盒调用，装 250MB 期间
 *    界面只能干转圈；7z 的 `-bsp1` 输出要另配 `-bb1` 解析文件名，还得先 `-slt`
 *    列一遍条目算总数，两套输出格式都要兼容，反而更脆。
 *    `extractZip()` 每解一个文件就回调一次（含累计字节数），进度条直接跟着走。
 * 2. **不往安装器里塞 1.7MB 的 7z.exe + 7z.dll**，也不用担心用户机器上
 *    PowerShell 执行策略/SmartScreen 对新解出来的 exe 报毒。
 * 3. 安装器是个独立小应用，**不能有 npm 依赖**（`installer/package.json` 里
 *    `dependencies` 为空），内置 zlib 是唯一零成本的选择。
 *
 * ## 支持范围（够用即可，刻意不做全）
 *
 * - 版本：普通 ZIP 与 ZIP64（中央目录偏移/条目数溢出时自动读 ZIP64 记录）
 * - 压缩方式：STORE(0) 与 DEFLATE(8) —— `Compress-Archive` 与 `7z -tzip` 只用这两种
 * - 加密条目：不支持（我们自己生成的包不会有）
 * - 文件名：UTF-8（flag bit 11）或纯 ASCII，打包产物全是 ASCII 路径
 * - 路径穿越（`../`、绝对路径、盘符）：**显式拒绝**，见 `safeResolve()`
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

/** 中央目录结尾记录（EOCD） */
const SIG_EOCD = 0x06054b50;
/** ZIP64 中央目录结尾记录 */
const SIG_EOCD64 = 0x06064b50;
/** ZIP64 中央目录结尾定位器 */
const SIG_EOCD64_LOCATOR = 0x07064b50;
/** 中央目录文件头 */
const SIG_CENTRAL = 0x02014b50;
/** 本地文件头 */
const SIG_LOCAL = 0x04034b50;

/** ZIP64 扩展字段的 tag */
const ZIP64_EXTRA_TAG = 0x0001;

/** 需要跳过的 macOS / 压缩工具垃圾条目前缀 */
const SKIP_PREFIXES = ["__MACOSX/"];

/**
 * 从文件指定位置**完整**读取 `length` 字节。
 *
 * `fs.readSync` 允许短读（尤其在大文件上），这里循环补齐，避免解析到半截头部。
 *
 * @param {number} fd 已打开的文件描述符
 * @param {number} position 起始偏移
 * @param {number} length 期望读取的字节数
 * @returns {Buffer} 读到的内容
 */
function readAt(fd, position, length) {
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
        const read = fs.readSync(fd, buffer, offset, length - offset, position + offset);
        if (read <= 0) {
            throw new Error(
                `读取压缩包失败：在偏移 ${position + offset} 处提前结束（期望 ${length} 字节）`,
            );
        }
        offset += read;
    }
    return buffer;
}

/** CRC32 查表（多项式 0xEDB88320，与 ZIP 规范一致） */
const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let value = i;
        for (let bit = 0; bit < 8; bit += 1) {
            value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }
        table[i] = value;
    }
    return table;
})();

/**
 * 计算一段数据的 CRC32。
 *
 * @param {Buffer} buffer 待校验数据
 * @returns {number} 无符号 32 位结果
 */
function crc32(buffer) {
    let crc = -1;
    for (let i = 0; i < buffer.length; i += 1) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ -1) >>> 0;
}

/**
 * 解析 ZIP64 扩展字段，取出被标记为 `0xFFFFFFFF` 的真实值。
 *
 * @param {Buffer} extra 扩展字段原始内容
 * @param {object} raw 中央目录里读到的原始值
 * @returns {{uncompressedSize: number, compressedSize: number, localOffset: number}} 修正后的值
 */
function applyZip64Extra(extra, raw) {
    const result = {
        uncompressedSize: raw.uncompressedSize,
        compressedSize: raw.compressedSize,
        localOffset: raw.localOffset,
    };
    let cursor = 0;
    while (cursor + 4 <= extra.length) {
        const tag = extra.readUInt16LE(cursor);
        const size = extra.readUInt16LE(cursor + 2);
        const bodyStart = cursor + 4;
        if (bodyStart + size > extra.length) {
            break;
        }
        if (tag === ZIP64_EXTRA_TAG) {
            let body = bodyStart;
            // 规范顺序：uncompressedSize → compressedSize → localOffset → diskStart
            // 只有原始值等于 0xFFFFFFFF 的字段才会出现在扩展里
            if (raw.uncompressedSize === 0xffffffff && body + 8 <= bodyStart + size) {
                result.uncompressedSize = Number(extra.readBigUInt64LE(body));
                body += 8;
            }
            if (raw.compressedSize === 0xffffffff && body + 8 <= bodyStart + size) {
                result.compressedSize = Number(extra.readBigUInt64LE(body));
                body += 8;
            }
            if (raw.localOffset === 0xffffffff && body + 8 <= bodyStart + size) {
                result.localOffset = Number(extra.readBigUInt64LE(body));
            }
            break;
        }
        cursor = bodyStart + size;
    }
    return result;
}

/**
 * 读取并解析中央目录，得到全部条目。
 *
 * 只读 EOCD（尾部 ≤64KB）+ 中央目录，**不碰文件数据区**，
 * 因此 `inspectZip()` 在 100MB 的包上也是毫秒级。
 *
 * @param {number} fd 已打开的文件描述符
 * @param {number} fileSize 文件总长度
 * @returns {Array<object>} 条目列表
 */
function parseCentralDirectory(fd, fileSize) {
    const tailLength = Math.min(fileSize, 65557 + 22);
    const tailStart = fileSize - tailLength;
    const tail = readAt(fd, tailStart, tailLength);

    let eocdIndex = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
        if (tail.readUInt32LE(i) === SIG_EOCD) {
            eocdIndex = i;
            break;
        }
    }
    if (eocdIndex < 0) {
        throw new Error("不是有效的 ZIP 包：未找到中央目录结尾记录（EOCD）");
    }

    const eocdAbsolute = tailStart + eocdIndex;
    let entryCount = tail.readUInt16LE(eocdIndex + 10);
    let centralSize = tail.readUInt32LE(eocdIndex + 12);
    let centralOffset = tail.readUInt32LE(eocdIndex + 16);

    const needsZip64 =
        entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff;

    if (needsZip64 && eocdAbsolute >= 20) {
        const locator = readAt(fd, eocdAbsolute - 20, 20);
        if (locator.readUInt32LE(0) === SIG_EOCD64_LOCATOR) {
            const eocd64Offset = Number(locator.readBigUInt64LE(8));
            if (eocd64Offset > 0 && eocd64Offset + 56 <= fileSize) {
                const record = readAt(fd, eocd64Offset, 56);
                if (record.readUInt32LE(0) === SIG_EOCD64) {
                    entryCount = Number(record.readBigUInt64LE(32));
                    centralSize = Number(record.readBigUInt64LE(40));
                    centralOffset = Number(record.readBigUInt64LE(48));
                }
            }
        }
    }

    if (centralOffset + centralSize > fileSize) {
        throw new Error(
            `压缩包已损坏：中央目录区间 [${centralOffset}, ${centralOffset + centralSize}) 越界`,
        );
    }

    const central = readAt(fd, centralOffset, centralSize);
    const entries = [];
    let cursor = 0;

    for (let index = 0; index < entryCount; index += 1) {
        if (cursor + 46 > central.length) {
            throw new Error("压缩包已损坏：中央目录条目被截断");
        }
        if (central.readUInt32LE(cursor) !== SIG_CENTRAL) {
            throw new Error(`压缩包已损坏：第 ${index + 1} 个中央目录条目签名不匹配`);
        }

        const flags = central.readUInt16LE(cursor + 8);
        const method = central.readUInt16LE(cursor + 10);
        const crc = central.readUInt32LE(cursor + 16);
        const rawCompressedSize = central.readUInt32LE(cursor + 20);
        const rawUncompressedSize = central.readUInt32LE(cursor + 24);
        const nameLength = central.readUInt16LE(cursor + 28);
        const extraLength = central.readUInt16LE(cursor + 30);
        const commentLength = central.readUInt16LE(cursor + 32);
        const externalAttributes = central.readUInt32LE(cursor + 38);
        const rawLocalOffset = central.readUInt32LE(cursor + 42);

        const nameStart = cursor + 46;
        const nameBytes = central.subarray(nameStart, nameStart + nameLength);
        const name = nameBytes.toString("utf8").replace(/\\/g, "/");
        const extra = central.subarray(nameStart + nameLength, nameStart + nameLength + extraLength);

        const sizes = applyZip64Extra(extra, {
            uncompressedSize: rawUncompressedSize,
            compressedSize: rawCompressedSize,
            localOffset: rawLocalOffset,
        });

        // 目录判定：名字以 "/" 结尾，或外部属性里带了 MS-DOS 目录位（0x10）
        const isDirectory = name.endsWith("/") || ((externalAttributes >>> 16) & 0x10) === 0x10;

        entries.push({
            name,
            isDirectory,
            method,
            crc,
            compressedSize: sizes.compressedSize,
            uncompressedSize: sizes.uncompressedSize,
            localOffset: sizes.localOffset,
            encrypted: (flags & 0x1) === 0x1,
        });

        cursor = nameStart + nameLength + extraLength + commentLength;
    }

    return entries;
}

/**
 * 把条目名安全地拼到目标目录下，拒绝一切越界路径。
 *
 * @param {string} targetDir 解压目标目录（绝对路径）
 * @param {string} entryName ZIP 内的条目名
 * @returns {string} 目标磁盘路径
 */
function safeResolve(targetDir, entryName) {
    const normalized = entryName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (/^[a-zA-Z]:/.test(normalized)) {
        throw new Error(`压缩包内包含非法路径（盘符）：${entryName}`);
    }
    const base = path.resolve(targetDir);
    const destination = path.resolve(base, normalized);
    if (destination !== base && !destination.startsWith(base + path.sep)) {
        throw new Error(`压缩包内包含非法路径（越界）：${entryName}`);
    }
    return destination;
}

/**
 * 计算本地文件头之后的数据区起始偏移。
 *
 * 本地头的 `nameLen` / `extraLen` 与中央目录里的可能不同（比如 7z 会在这里塞
 * 时间戳扩展），所以必须重新读一遍本地头，不能直接复用中央目录的值。
 *
 * @param {number} fd 文件描述符
 * @param {number} localOffset 本地头偏移
 * @returns {number} 压缩数据起始偏移
 */
function resolveDataOffset(fd, localOffset) {
    const header = readAt(fd, localOffset, 30);
    if (header.readUInt32LE(0) !== SIG_LOCAL) {
        throw new Error(`压缩包已损坏：偏移 ${localOffset} 处不是本地文件头`);
    }
    const nameLength = header.readUInt16LE(26);
    const extraLength = header.readUInt16LE(28);
    return localOffset + 30 + nameLength + extraLength;
}

/**
 * 只读取压缩包清单（不解压），用于界面展示「需要约 xx MB」。
 *
 * @param {string} zipPath 压缩包路径
 * @returns {{fileCount: number, uncompressedBytes: number, compressedBytes: number}} 清单统计
 */
function inspectZip(zipPath) {
    const fd = fs.openSync(zipPath, "r");
    try {
        const stat = fs.fstatSync(fd);
        const entries = parseCentralDirectory(fd, stat.size).filter((entry) => {
            if (entry.isDirectory) {
                return false;
            }
            return !SKIP_PREFIXES.some((prefix) => entry.name.startsWith(prefix));
        });
        return {
            fileCount: entries.length,
            uncompressedBytes: entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0),
            compressedBytes: entries.reduce((sum, entry) => sum + entry.compressedSize, 0),
        };
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * 让出一次事件循环，把控制权交还给 Chromium 的消息泵。
 *
 * 解压 250MB 是秒级同步工作，如果一直占着主进程，Windows 会在 5 秒后把窗口标成
 * 「未响应」（窗口变灰白）。每解一个文件 `await` 一次 `setImmediate`，消息泵就能
 * 处理挂起的绘制消息，进度条也就真的动起来了。
 *
 * @returns {Promise<void>} 下一个 tick
 */
function nextTick() {
    return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 把 ZIP 解到目标目录。
 *
 * @param {string} zipPath 压缩包路径
 * @param {string} targetDir 目标目录（不存在会自动创建）
 * @param {object} [options] 选项
 * @param {(info: {name: string, files: number, totalFiles: number, bytes: number, totalBytes: number}) => void} [options.onEntry]
 *        每解出一个文件回调一次
 * @param {() => boolean} [options.shouldAbort] 返回 true 时中止并抛错
 * @returns {Promise<{files: number, bytes: number}>} 实际解出的文件数与字节数
 */
async function extractZip(zipPath, targetDir, options = {}) {
    const { onEntry = null, shouldAbort = null } = options;
    const fd = fs.openSync(zipPath, "r");

    try {
        const stat = fs.fstatSync(fd);
        const entries = parseCentralDirectory(fd, stat.size);

        const files = entries.filter(
            (entry) =>
                !entry.isDirectory && !SKIP_PREFIXES.some((prefix) => entry.name.startsWith(prefix)),
        );
        const totalFiles = files.length;
        const totalBytes = files.reduce((sum, entry) => sum + entry.uncompressedSize, 0);

        let doneFiles = 0;
        let doneBytes = 0;

        for (const entry of files) {
            if (shouldAbort && shouldAbort()) {
                throw new Error("安装已取消");
            }
            if (entry.encrypted) {
                throw new Error(`不支持解压加密条目：${entry.name}`);
            }

            const destination = safeResolve(targetDir, entry.name);
            fs.mkdirSync(path.dirname(destination), { recursive: true });

            const dataOffset = resolveDataOffset(fd, entry.localOffset);
            let data;
            if (entry.method === 0) {
                data = readAt(fd, dataOffset, entry.compressedSize);
            } else if (entry.method === 8) {
                const compressed = readAt(fd, dataOffset, entry.compressedSize);
                data = zlib.inflateRawSync(compressed);
            } else {
                throw new Error(`不支持的压缩方式 ${entry.method}：${entry.name}`);
            }

            if (data.length !== entry.uncompressedSize) {
                throw new Error(
                    `解压后大小不符（${entry.name}）：期望 ${entry.uncompressedSize}，实际 ${data.length}`,
                );
            }
            if (crc32(data) !== entry.crc) {
                throw new Error(`解压后 CRC 校验失败：${entry.name}`);
            }

            fs.writeFileSync(destination, data);

            doneFiles += 1;
            doneBytes += entry.uncompressedSize;
            if (onEntry) {
                onEntry({
                    name: entry.name,
                    files: doneFiles,
                    totalFiles,
                    bytes: doneBytes,
                    totalBytes,
                });
            }
            await nextTick();
        }

        // 目录条目本身不产文件，但要保证空目录也建出来
        for (const entry of entries) {
            if (entry.isDirectory) {
                fs.mkdirSync(safeResolve(targetDir, entry.name), { recursive: true });
            }
        }

        return { files: doneFiles, bytes: doneBytes };
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = { inspectZip, extractZip, crc32 };

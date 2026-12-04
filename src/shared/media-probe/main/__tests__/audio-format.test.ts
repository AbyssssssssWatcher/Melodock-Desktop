/**
 * @file media-probe/main/__tests__/audio-format.test.ts
 * @description
 * 容器头解析的位运算断言。
 *
 * ## 为什么要用合成头部而不是真实文件
 * 真实音频文件动辄几十 MB，不适合入库；而这些解析全是**定长位域**，
 * 用 64 字节手工构造一个头部就能把所有边界钉死（位深、采样率、声道、时长）。
 * 真实网络文件另有一层集成验证（见 PR 说明），单测只保证位运算不错。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { parseAudioHeader, withBitrate } from "../audio-format";

/**
 * 造一个 FLAC STREAMINFO 头。
 *
 * @param sampleRate 采样率
 * @param bitDepth 位深
 * @param channels 声道
 * @param seconds 时长
 */
function makeFlac(sampleRate: number, bitDepth: number, channels: number, seconds: number): Buffer {
    const buffer = Buffer.alloc(64);
    buffer.write("fLaC", 0, "latin1");
    buffer[4] = 0x00;
    buffer[7] = 34;
    const total = sampleRate * seconds;
    const high =
        (sampleRate << 12) |
        ((channels - 1) << 9) |
        ((bitDepth - 1) << 4) |
        Math.floor(total / 2 ** 32);
    buffer.writeUInt32BE(high >>> 0, 18);
    buffer.writeUInt32BE(total % 2 ** 32, 22);
    return buffer;
}

test("[F1] FLAC 24bit/192kHz：三项参数与时长都要准", () => {
    const format = parseAudioHeader(makeFlac(192000, 24, 2, 180));
    assert.equal(format?.codec, "FLAC");
    assert.equal(format?.lossless, true);
    assert.equal(format?.bitDepth, 24);
    assert.equal(format?.sampleRate, 192000);
    assert.equal(format?.channels, 2);
    assert.equal(Math.round(format?.duration ?? 0), 180);
});

test("[F2] FLAC 16bit/44.1kHz：不能把 CD 级误判成高解析", () => {
    const format = parseAudioHeader(makeFlac(44100, 16, 2, 200));
    assert.equal(format?.bitDepth, 16);
    assert.equal(format?.sampleRate, 44100);
});

test("[F3] 非 FLAC 头（首个块不是 STREAMINFO）返回 null", () => {
    const buffer = makeFlac(44100, 16, 2, 10);
    buffer[4] = 0x04; // 人为改成别的块类型
    assert.equal(parseAudioHeader(buffer), null);
});

test("[M1] MP3 320kbps/44.1kHz：ID3 标签要能跳过", () => {
    const buffer = Buffer.alloc(64);
    buffer.write("ID3", 0, "latin1");
    buffer[3] = 4;
    // ID3v2 长度为 0，帧头紧随其后
    buffer.set([0xff, 0xfb, 0xe0, 0x00], 10);
    const format = parseAudioHeader(buffer);
    assert.equal(format?.codec, "MP3");
    assert.equal(format?.bitrate, 320);
    assert.equal(format?.sampleRate, 44100);
});

test("[M2] MP3 128kbps/44.1kHz", () => {
    const buffer = Buffer.alloc(16);
    // MPEG1 Layer3 128k（bitrate index 9）44.1kHz（sr index 0）
    buffer.set([0xff, 0xfb, 0x90, 0x00], 0);
    const format = parseAudioHeader(buffer);
    assert.equal(format?.bitrate, 128);
    assert.equal(format?.lossless, false);
});

test("[O1] OGG/Vorbis：声道与码率来自 identification header", () => {
    const buffer = Buffer.alloc(64);
    buffer.write("OggS", 0, "latin1");
    buffer.write("\x01vorbis", 28, "latin1"); // "vorbis" 起始于 29
    buffer[39] = 2;
    buffer.writeUInt32LE(44100, 40);
    buffer.writeUInt32LE(0, 44);
    buffer.writeUInt32LE(320000, 48);
    const format = parseAudioHeader(buffer);
    assert.equal(format?.codec, "Vorbis");
    assert.equal(format?.channels, 2);
    assert.equal(format?.sampleRate, 44100);
    assert.equal(format?.bitrate, 320);
});

test("[P1] MP4/AAC：从 AudioSampleEntry 读采样率与声道", () => {
    const buffer = Buffer.alloc(96);
    buffer.writeUInt32BE(24, 0);
    buffer.write("ftyp", 4, "latin1");
    buffer.write("stsd", 32, "latin1");
    const entry = 44;
    buffer.write("mp4a", entry + 4, "latin1");
    const body = entry + 8;
    buffer.writeUInt16BE(2, body + 16);
    buffer.writeUInt16BE(16, body + 18);
    buffer.writeUInt32BE(44100 * 65536, body + 24);
    const format = parseAudioHeader(buffer);
    assert.equal(format?.codec, "AAC");
    assert.equal(format?.sampleRate, 44100);
    assert.equal(format?.lossless, false);
    // AAC 的 samplesize 是历史遗留字段，不代表真实位深，所以不报
    assert.equal(format?.bitDepth, undefined);
});

test("[N1] 完全不是音频的字节必须返回 null（不猜）", () => {
    assert.equal(parseAudioHeader(Buffer.from("this is just plain text, no audio header")), null);
    assert.equal(parseAudioHeader(Buffer.alloc(0)), null);
});

test("[B1] 无损格式用「体积 ÷ 时长」反推码率", () => {
    const format = parseAudioHeader(makeFlac(192000, 24, 2, 180));
    const withBr = withBitrate(format!, 480 * 1024 * 1024);
    // 480MB / 180s ≈ 22.4 Mbps
    assert.ok((withBr.bitrate ?? 0) >= 22000, `实际 ${withBr.bitrate}`);
    // 已经有码率的格式不覆盖
    const mp3 = withBitrate({ codec: "MP3", lossless: false, bitrate: 320 }, 999);
    assert.equal(mp3.bitrate, 320);
});

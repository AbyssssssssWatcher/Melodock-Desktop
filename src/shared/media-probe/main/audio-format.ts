/**
 * @file media-probe/main/audio-format.ts
 * @description
 * 从音频**容器头部字节**读出真实编码参数（编码 / 采样率 / 位深 / 声道 / 码率）。
 *
 * ## 为什么必须有这一层
 * 平台标称的「母带 / 至臻母带 / 臻品母带」是**商品名**，不是技术参数。
 * 音源脚本只是把 `master` 这个字符串拼进取址请求（`level=master`），
 * 服务端返回什么它并不知道，拿到 URL 就当成功。
 * 唯一可靠的判据是文件自己在容器头里声明了什么 —— 就在这里读。
 *
 * ## 这不是「解码」
 * 只读元数据，不碰 PCM：FLAC 读 STREAMINFO 块，MP3 读第一个帧头，
 * OGG 读 identification header，MP4 读 `stsd` 里的 AudioSampleEntry。
 * 真正需要的字节都在文件前 1KB 内（MP4 除外：`moov` 可能被放到文件尾部，
 * 那种情况本解析器会返回 `null`，UI 退回「未验证」而不是瞎猜）。
 *
 * ## 读不出来的代价
 * 宁可返回 `null`，也不要返回一个猜的值 —— 一旦猜错，
 * 「假母带」的标签就变成了我们自己造的，比平台标称更糟。
 */

/** 从容器头解析出的真实格式 */
export interface IAudioFormat {
    /** 编码/容器名：FLAC / MP3 / AAC / ALAC / Vorbis / Opus / PCM */
    codec: string;
    /** 是否无损压缩 */
    lossless: boolean;
    /** 采样率（Hz） */
    sampleRate?: number;
    /** 位深（bit） */
    bitDepth?: number;
    /** 声道数 */
    channels?: number;
    /** 码率（kbps）；容器头没给时由文件长度 ÷ 时长反推 */
    bitrate?: number;
    /** 时长（秒）；能算出总采样数时才有 */
    duration?: number;
}

/** MPEG 音频帧头里的码率表（kbps，下标即 bitrate index） */
const MPEG_BITRATES: Record<string, number[]> = {
    // Layer1 / Layer2 / Layer3 分别一张表，MPEG-1
    "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    // MPEG-2 / 2.5
    "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    "2-3": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

/** MPEG 采样率表（下标即 sample rate index） */
const MPEG_SAMPLE_RATES: Record<number, number[]> = {
    3: [44100, 48000, 32000],
    2: [22050, 24000, 16000],
    0: [11025, 12000, 8000],
};

/** AAC(ADTS) 采样率表 */
const ADTS_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/**
 * 解析音频头部字节。
 *
 * @param buffer 文件前若干 KB（建议 64KB）
 * @returns 解析结果；认不出或信息不全时返回 `null`
 */
export function parseAudioHeader(buffer: Buffer): IAudioFormat | null {
    if (!buffer || buffer.length < 12) {
        return null;
    }
    const ascii = (start: number, end: number): string =>
        buffer.subarray(start, end).toString("latin1");

    try {
        if (ascii(0, 4) === "fLaC") {
            return parseFlac(buffer);
        }
        if (ascii(0, 4) === "OggS") {
            return parseOgg(buffer);
        }
        if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") {
            return parseWav(buffer);
        }
        if (ascii(4, 8) === "ftyp") {
            return parseMp4(buffer);
        }
        if (ascii(0, 3) === "ID3") {
            // 带标签的 MP3，帧头被顶到后面
            return parseMpeg(buffer) ?? parseAdts(buffer);
        }
        if (buffer[0] === 0xff) {
            return parseMpeg(buffer) ?? parseAdts(buffer);
        }
        return null;
    } catch {
        // 头部被截断时 Buffer 越界会抛 RangeError，一律当作「没读出来」
        return null;
    }
}

/**
 * FLAC：`fLaC` + STREAMINFO。
 *
 * STREAMINFO 固定 34 字节，紧跟 8 字节（4 标记 + 4 块头）。
 * 其中 offset 18..25 这 8 字节依次是：
 * 20bit 采样率 / 3bit(声道-1) / 5bit(位深-1) / 36bit 总采样数。
 */
function parseFlac(buffer: Buffer): IAudioFormat | null {
    if (buffer.length < 42) {
        return null;
    }
    // 第一个元数据块必须是 STREAMINFO（type=0），否则不是本工具能处理的 FLAC
    if ((buffer[4] & 0x7f) !== 0) {
        return null;
    }
    const b = buffer.subarray(18, 26);
    const sampleRate = (b[0] << 12) | (b[1] << 4) | (b[2] >> 4);
    const channels = ((b[2] >> 1) & 0x07) + 1;
    const bitDepth = (((b[2] & 0x01) << 4) | (b[3] >> 4)) + 1;
    const totalSamples = (b[3] & 0x0f) * 2 ** 32 + b.readUInt32BE(4);
    if (!sampleRate) {
        return null;
    }
    return {
        codec: "FLAC",
        lossless: true,
        sampleRate,
        bitDepth,
        channels,
        duration: totalSamples ? totalSamples / sampleRate : undefined,
    };
}

/**
 * OGG：容器里可能是 Vorbis 或 Opus，靠 identification header 区分。
 */
function parseOgg(buffer: Buffer): IAudioFormat | null {
    const window = buffer.subarray(0, Math.min(buffer.length, 512));

    const opusAt = window.indexOf("OpusHead", 0, "latin1");
    if (opusAt >= 0) {
        const p = opusAt + 8;
        return {
            codec: "Opus",
            lossless: false,
            // Opus 内部固定 48kHz 解码，原始输入采样率意义不大
            sampleRate: 48000,
            channels: window[p + 1] || 2,
        };
    }

    const vorbisAt = window.indexOf("vorbis", 0, "latin1");
    if (vorbisAt >= 0) {
        const p = vorbisAt + 6;
        const channels = window[p + 4] || 2;
        const sampleRate = window.readUInt32LE(p + 5);
        const bitrateNominal = window.readUInt32LE(p + 13);
        const bitrateMax = window.readUInt32LE(p + 9);
        const raw = bitrateNominal || bitrateMax;
        return {
            codec: "Vorbis",
            lossless: false,
            sampleRate: sampleRate || undefined,
            channels,
            bitrate: raw ? Math.round(raw / 1000) : undefined,
        };
    }
    return null;
}

/**
 * MP4 / M4A：从 `stsd` 的第一个 AudioSampleEntry 读参数。
 *
 * AAC 的 `samplesize` 字段常年写 16（它只是历史约束，不是真实位深），
 * 所以这里对 `mp4a` 一律按有损处理，位深不参与档位判定。
 */
function parseMp4(buffer: Buffer): IAudioFormat | null {
    const stsdAt = buffer.indexOf("stsd", 0, "latin1");
    if (stsdAt < 0) {
        // `moov` 在文件尾的 MP4 读不到，交给上层显示「未验证」
        return null;
    }
    // [size 4][type 'stsd' 4][version+flags 4][entry_count 4][entry...]
    const entry = stsdAt + 12;
    if (entry + 36 > buffer.length) {
        return null;
    }
    const type = buffer.subarray(entry + 4, entry + 8).toString("latin1");
    const body = entry + 8;
    const channels = buffer.readUInt16BE(body + 16) || 2;
    const bitDepth = buffer.readUInt16BE(body + 18) || 16;
    const sampleRate = buffer.readUInt32BE(body + 24) >>> 16;

    const codecMap: Record<string, { codec: string; lossless: boolean }> = {
        mp4a: { codec: "AAC", lossless: false },
        alac: { codec: "ALAC", lossless: true },
        ".mp3": { codec: "MP3", lossless: false },
        Opus: { codec: "Opus", lossless: false },
    };
    const hit = codecMap[type];
    if (!hit) {
        return null;
    }
    return {
        codec: hit.codec,
        lossless: hit.lossless,
        sampleRate: sampleRate || undefined,
        bitDepth: hit.lossless ? bitDepth : undefined,
        channels,
    };
}

/**
 * MPEG Layer I/II/III（即俗说的 MP3）。
 *
 * 前面可能有 ID3v2 标签，要先按 syncsafe 长度跳过去再找帧同步字。
 */
function parseMpeg(buffer: Buffer): IAudioFormat | null {
    let start = 0;
    if (buffer.subarray(0, 3).toString("latin1") === "ID3") {
        const size =
            ((buffer[6] & 0x7f) << 21) |
            ((buffer[7] & 0x7f) << 14) |
            ((buffer[8] & 0x7f) << 7) |
            (buffer[9] & 0x7f);
        start = 10 + size + (buffer[5] & 0x10 ? 10 : 0);
    }

    const limit = Math.min(buffer.length - 4, start + 65536);
    for (let i = Math.max(0, start); i < limit; i++) {
        if (buffer[i] !== 0xff || (buffer[i + 1] & 0xe0) !== 0xe0) {
            continue;
        }
        const versionBits = (buffer[i + 1] >> 3) & 0x03;
        const layerBits = (buffer[i + 1] >> 1) & 0x03;
        const bitrateIndex = (buffer[i + 2] >> 4) & 0x0f;
        const srIndex = (buffer[i + 2] >> 2) & 0x03;
        // layer=0 是 ADTS；version=1 是保留值；码率/采样率索引越界也跳过
        if (layerBits === 0 || versionBits === 1 || srIndex === 3) {
            continue;
        }
        if (bitrateIndex === 0 || bitrateIndex === 15) {
            continue;
        }
        const versionKey = versionBits === 3 ? "1" : "2";
        const layerKey = 4 - layerBits; // layerBits 3/2/1 → 1/2/3
        const bitrate = MPEG_BITRATES[`${versionKey}-${layerKey}`]?.[bitrateIndex];
        const sampleRate = MPEG_SAMPLE_RATES[versionBits]?.[srIndex];
        if (!bitrate || !sampleRate) {
            continue;
        }
        return {
            codec: "MP3",
            lossless: false,
            sampleRate,
            bitrate,
            // channel mode 存于第 4 字节高 2 位，3 = 单声道
            channels: (buffer[i + 3] >> 6) === 3 ? 1 : 2,
        };
    }
    return null;
}

/** AAC(ADTS)：裸 `.aac` 流，帧头与 MPEG 同构但 layer 位为 0 */
function parseAdts(buffer: Buffer): IAudioFormat | null {
    if (buffer[0] !== 0xff || (buffer[1] & 0xf6) !== 0xf0) {
        return null;
    }
    const srIndex = (buffer[2] >> 2) & 0x0f;
    const sampleRate = ADTS_SAMPLE_RATES[srIndex];
    const channels = ((buffer[2] & 0x01) << 2) | ((buffer[3] >> 6) & 0x03);
    return {
        codec: "AAC",
        lossless: false,
        sampleRate: sampleRate || undefined,
        channels: channels || 2,
    };
}

/** WAV：找 `fmt ` 子块 */
function parseWav(buffer: Buffer): IAudioFormat | null {
    const fmtAt = buffer.indexOf("fmt ", 0, "latin1");
    if (fmtAt < 0 || fmtAt + 24 > buffer.length) {
        return null;
    }
    const p = fmtAt + 8;
    const channels = buffer.readUInt16LE(p + 2);
    const sampleRate = buffer.readUInt32LE(p + 4);
    const bitrate = Math.round(buffer.readUInt32LE(p + 8) / 1000);
    const bitDepth = buffer.readUInt16LE(p + 14);
    return { codec: "PCM", lossless: true, sampleRate, bitDepth, channels, bitrate };
}

/**
 * 用「已知时长」反推码率。
 *
 * 无损格式的容器头不自带平均码率（FLAC 只有帧级信息），
 * 所以拿到 `content-length` 之后用 长度 ÷ 时长 折算，才有可比的数字。
 *
 * @param format 已解析的格式
 * @param contentLength 文件总字节数
 * @returns 补好 bitrate 的新对象（不可算时原样返回）
 */
export function withBitrate(format: IAudioFormat, contentLength?: number): IAudioFormat {
    if (format.bitrate || !contentLength || !format.duration || format.duration <= 0) {
        return format;
    }
    return {
        ...format,
        bitrate: Math.round((contentLength * 8) / format.duration / 1000),
    };
}

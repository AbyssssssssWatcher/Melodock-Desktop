/**
 * @file lx-runtime/main/measured-quality.ts
 * @description
 * **用实测编码参数反推真实原生档位**（R8 后续修复：音质标识失真）。
 *
 * ## 为什么不能直接用请求档位
 * 落雪脚本的 `quality` 只是「我请求哪一档」，服务端可能降级 / 给错文件
 * （请求 master 却返回 3MB 的 mp3）。编排层过去把循环档位写进
 * `IResolveSuccess.nativeQuality`，UI 又优先展示它，于是所有歌都标 master。
 *
 * ## 判定规则（只依赖容器头实测）
 * - 无损：采样率 > 48kHz → `hires`；24bit/48kHz → `flac24bit`；其余 → `flac`；
 * - 有损：码率 ≥256kbps → `320k`；≥160 → `192k`；≥96 → `128k`；
 * - 码率缺失但知道文件字节数 + 时长 → 用 `bytes*8/duration` 估算；
 * - 什么实测都没有 / 推不出 → `undefined`（**不猜、不回落请求档位**）。
 *
 * 纯函数、零依赖，主进程编排与渲染层 UI 共用同一口径。
 */

/** 容器头实测参数（与 `IAudioFormat` 兼容的最小子集） */
export interface IMeasuredAudioFormat {
    codec?: string;
    lossless?: boolean;
    bitrate?: number;
    sampleRate?: number;
    bitDepth?: number;
    duration?: number;
}

/** 无损类 codec（用于 `lossless` 字段缺失时兜底判断） */
const LOSSLESS_CODEC_RE = /flac|alac|wav|aiff|aif|ape|dsd|dsf|dff|wv|tta/i;

/**
 * 由实测参数反推原生档位 key。
 *
 * @param measured 容器头实测参数（可空）
 * @param bytes 文件字节数（码率缺失时用于估算）
 * @returns 原生档位 key；推不出时 `undefined`
 */
export function inferNativeQualityFromMeasured(
    measured?: IMeasuredAudioFormat | null,
    bytes?: number,
): string | undefined {
    if (!measured || typeof measured !== "object") {
        return undefined;
    }

    const codec = String(measured.codec ?? "");
    const lossless = measured.lossless === true || LOSSLESS_CODEC_RE.test(codec);
    const sampleRate = Number(measured.sampleRate ?? 0);
    const bitDepth = Number(measured.bitDepth ?? 0);

    if (lossless) {
        // Hi-Res：采样率高于 48kHz（88.2 / 96 / 176.4 / 192 …）
        if (sampleRate > 48_000) {
            return "hires";
        }
        // 24bit/48kHz 及以下：flac24bit（24bit 是它与 flac 的唯一分界）
        if (bitDepth >= 24) {
            return "flac24bit";
        }
        return "flac";
    }

    let kbps = Number(measured.bitrate ?? 0);
    if (!kbps && typeof bytes === "number" && bytes > 0) {
        const duration = Number(measured.duration ?? 0);
        if (duration > 0) {
            kbps = (bytes * 8) / duration / 1000;
        }
    }
    if (!Number.isFinite(kbps) || kbps <= 0) {
        // 有损但拿不到码率：不猜档位
        return undefined;
    }

    if (kbps >= 256) {
        return "320k";
    }
    if (kbps >= 160) {
        return "192k";
    }
    if (kbps >= 96) {
        return "128k";
    }
    // 低于 96kbps 不是落雪 9 档里的任何一档，不冒充
    return undefined;
}
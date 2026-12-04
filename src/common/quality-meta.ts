/**
 * 音质档位的展示信息
 *
 * ## 两层，别混
 * - **请求层**：落雪协议只认 `low / standard / high / super` 四档，
 *   脚本再把它翻译成 9 个原生 key（`128k / flac / master` …）。
 *   这层是**协议**，改不动，也不该让用户看见。
 * - **显示层**：本文件定义的 **6 档**，只按**实测参数**判定。
 *   平台标称的「母带 / 至臻母带 / 臻品母带」是三个商标，参数却都是 24bit/192kHz，
 *   拿商标当档位等于把营销话术当技术等级 —— 所以判定一律走物理量，
 *   商标只用来做**档位名**（用户认这个词），背后必须有参数支撑。
 *
 * ## 颜色阶梯
 * 白 → 绿 → 蓝 → 紫 → 橙 → 金，和游戏装备品质一个思路，扫一眼就知道高低。
 */

/**
 * 落雪原生档位（9 档，从低到高）。
 *
 * R8 起音质面板直接展示脚本声明的这些 key 原文；顺序即排序依据。
 */
export const NATIVE_QUALITY_KEYS: readonly string[] = [
    "128k",
    "192k",
    "320k",
    "flac",
    "flac24bit",
    "hires",
    "atmos",
    "master",
    "jymaster",
];

/**
 * 原生档位颜色（用户拍板，R8）。
 *
 * `128k/192k` 白、`320k` 绿、`flac/flac24bit` 蓝、`hires` 紫、
 * `atmos` 橙、`master` 金、`jymaster` 红；其余 key 灰。
 */
export const NATIVE_QUALITY_COLOR: Record<string, string> = {
    "128k": "#ffffff",
    "192k": "#ffffff",
    "320k": "#22c55e",
    "flac": "#3b82f6",
    "flac24bit": "#3b82f6",
    hires: "#a855f7",
    atmos: "#f97316",
    master: "#eab308",
    jymaster: "#ef4444",
};

/** 未知原生档位 / 非脚本档位的颜色 */
export const NATIVE_QUALITY_FALLBACK_COLOR = "#9ca3af";

/**
 * 取原生档位颜色。
 *
 * @param nativeQuality 原生 key
 * @returns 颜色；未知 key 返回灰
 */
export function nativeQualityColor(nativeQuality?: string): string {
    if (!nativeQuality) {
        return NATIVE_QUALITY_FALLBACK_COLOR;
    }
    return NATIVE_QUALITY_COLOR[nativeQuality] ?? NATIVE_QUALITY_FALLBACK_COLOR;
}

/**
 * 按落雪 9 档高低排序脚本声明的档位；未知 key 原样追加在后。
 *
 * @param qualities 脚本声明的 qualitys（可含未知 key / 重复）
 * @returns 去重后的 key 列表（高 → 低，未知按首次出现顺序追加）
 */
export function sortNativeQualities(qualities: readonly string[] | undefined): string[] {
    const seen = new Set<string>();
    const known: string[] = [];
    const unknown: string[] = [];
    for (const raw of qualities ?? []) {
        const key = typeof raw === "string" ? raw.trim() : "";
        if (!key || seen.has(key)) {
            continue;
        }
        seen.add(key);
        if (NATIVE_QUALITY_KEYS.includes(key)) {
            known.push(key);
        } else {
            unknown.push(key);
        }
    }
    known.sort(
        (left, right) => NATIVE_QUALITY_KEYS.indexOf(right) - NATIVE_QUALITY_KEYS.indexOf(left),
    );
    return [...known, ...unknown];
}

/** 四档兼容用户档位（判定「不是原生 key」的唯一本地依据） */
const USER_QUALITY_KEYS: readonly string[] = ["low", "standard", "high", "super"];

/**
 * 原生 key → 四档（仅用于 `setQuality` 的兼容参数与 `currentQuality` 展示）。
 *
 * 精确档位由 `exactNative` 钉死，这里的四档只影响旧缓存 / 兼容字段；
 * 未知 key 归到 `high`（不降级、不跨平台由编排层保证）。
 *
 * @param nativeQuality 原生 key
 * @returns 四档
 */
export function nativeQualityToUserQuality(nativeQuality?: string): IMusic.IQualityKey {
    switch (nativeQuality) {
        case "128k":
            return "low";
        case "192k":
        case "320k":
            return "standard";
        case "flac":
        case "flac24bit":
        case "hires":
        case "atmos":
            return "high";
        case "master":
        case "jymaster":
            return "super";
        default:
            return "high";
    }
}

/**
 * 面板顶部实际参数：`格式 · 码率 · 采样率 · 大小`（缺项自动省略）。
 *
 * 数据只来自取址成功回传的 `measured / measuredBytes`，**不额外发请求**。
 * 缓存命中若缺 size，就只显示已有字段（后续缓存补录任务再补）。
 *
 * @param measured 容器头实测参数
 * @param bytes 文件字节数（可选）
 * @returns 展示文本；完全无数据时为空串
 */
export function formatMeasuredParams(
    measured?: {
        codec?: string;
        bitrate?: number;
        sampleRate?: number;
        bitDepth?: number;
        lossless?: boolean;
    },
    bytes?: number,
): string {
    if (!measured) {
        return "";
    }
    const parts: string[] = [];
    if (measured.codec) {
        parts.push(measured.codec);
    }
    if (typeof measured.bitrate === "number" && measured.bitrate > 0) {
        parts.push(`${measured.bitrate}kbps`);
    }
    if (typeof measured.sampleRate === "number" && measured.sampleRate > 0) {
        parts.push(`${formatSampleRate(measured.sampleRate)}kHz`);
    }
    if (typeof bytes === "number" && bytes > 0) {
        parts.push(`${(bytes / 1024 / 1024).toFixed(1)}MB`);
    }
    return parts.join(" · ");
}

/** 显示层的 6 个档位 */
export interface IQualityTier {
    /**
     * 稳定 key：内置 6 档（`standard` / `high` …）或脚本声明的原生档位 key
     * （`128k` / `flac` / `master` …，R8 起音质面板直接使用原生 key）。
     */
    key: string;
    /** 显示名（胶囊上就写这个） */
    label: string;
    /** 档位色 */
    color: string;
    /** 高低（0 = 未知，5 = 母带） */
    rank: number;
    /** 弹窗右侧展示的判据说明 */
    params: string;
    /**
     * 这一档对应哪些原生档位（按优先级）。
     *
     * 点某一档时要把它钉到具体原生档位上去请求，否则四档抽象会把
     * 「无损」和「Hi-Res」都推导成 `flac`，用户点了看不出区别。
     */
    natives: readonly string[];
    /**
     * 点击该档位时向取址引擎请求的四档值。
     *
     * `null` = 纯信息项，不可点。注意 `lossless` 与 `hires` 都是 `high`：
     * 落雪协议没有更细的档位，这是协议层的硬限制，不是这里偷懒。
     */
    request: IMusic.IQualityKey | null;
}

/** 6 档定义（顺序即从低到高） */
export const QUALITY_TIERS: readonly IQualityTier[] = [
    {
        key: "unknown",
        label: "未知",
        color: "#e5e5e5",
        rank: 0,
        params: "读不出参数",
        natives: [],
        request: null,
    },
    {
        key: "standard",
        label: "标准",
        color: "#4ade80",
        rank: 1,
        params: "128kbps 左右",
        natives: ["128k"],
        request: "low",
    },
    {
        key: "high",
        label: "高品",
        color: "#38bdf8",
        rank: 2,
        params: "192–320kbps",
        natives: ["320k", "192k"],
        request: "standard",
    },
    {
        key: "lossless",
        label: "无损",
        color: "#a78bfa",
        rank: 3,
        params: "16bit/44.1–48kHz · 或 24bit/48kHz",
        natives: ["flac", "flac24bit"],
        request: "high",
    },
    {
        key: "hires",
        label: "Hi-Res",
        color: "#fb923c",
        rank: 4,
        params: "采样率 ≥ 88.2kHz 的无损",
        natives: ["hires"],
        request: "high",
    },
    {
        key: "master",
        label: "母带",
        color: "#fbbf24",
        rank: 5,
        params: "24bit / ≥176.4kHz 无损",
        natives: ["master", "jymaster"],
        request: "super",
    },
];

/** 未知档（兜底） */
const UNKNOWN_TIER = QUALITY_TIERS[0] as IQualityTier;

/**
 * 按 key 取档位。
 *
 * @param key 档位 key
 * @returns 档位信息；不认识时给「未知」
 */
export function getQualityTier(key?: string): IQualityTier {
    return QUALITY_TIERS.find((item) => item.key === key) ?? UNKNOWN_TIER;
}

/** 实测参数（来自容器头） */
export interface IMeasuredFormat {
    codec: string;
    lossless: boolean;
    sampleRate?: number;
    bitDepth?: number;
    channels?: number;
    bitrate?: number;
    duration?: number;
}

/** 实测判定结果 */
export interface IMeasuredQuality {
    /** 落在哪一档 */
    tier: IQualityTier;
    /** 参数摘要（tooltip / 弹窗副标题用） */
    detail: string;
}

/** 采样率 → 展示用 kHz 串（44100 → 44.1，48000 → 48） */
function formatSampleRate(sampleRate: number): string {
    const khz = sampleRate / 1000;
    return Number.isInteger(khz) ? String(khz) : khz.toFixed(1);
}

/**
 * 按**实测参数**判档。
 *
 * 为什么用采样率做 Hi-Res 的分界而不是位深：Hi-Res 的行业定义是
 * 「优于 CD」，而 CD 是 44.1kHz；位深只影响动态范围，24bit/44.1kHz
 * 依然是 CD 级母版格式。所以 `≥88.2kHz`（2×44.1）才是真正跨过 CD 的那一跳。
 * 而 24bit/48kHz 归「无损」—— 和 QQ 的 SQ（≤48kHz/24bit）口径一致。
 *
 * @param measured 实测参数（读不出来时传 undefined）
 * @param bytes 文件总字节数（显示体积用）
 * @returns 档位 + 参数摘要
 */
export function describeMeasuredQuality(
    measured?: IMeasuredFormat,
    bytes?: number,
): IMeasuredQuality {
    if (!measured) {
        return {
            tier: UNKNOWN_TIER,
            detail: "没能从文件头读出参数（文件头不支持，或 moov 在文件尾部）",
        };
    }

    const sampleRate = measured.sampleRate ?? 0;
    const bitDepth = measured.bitDepth ?? (measured.lossless ? 16 : 0);
    const channels = measured.channels ?? 2;
    const sizeText = bytes && bytes > 0 ? ` · ${(bytes / 1024 / 1024).toFixed(1)}MB` : "";
    const channelText = channels > 2 ? ` · ${channels}声道` : "";
    const paramText = measured.lossless
        ? `${bitDepth || "?"}bit / ${sampleRate ? formatSampleRate(sampleRate) : "?"}kHz`
        : measured.bitrate
            ? `${measured.bitrate}kbps`
            : "有损";
    const detail = `${measured.codec} · ${paramText}${sizeText}${channelText}`;

    if (measured.lossless) {
        if (bitDepth >= 24 && sampleRate >= 176400) {
            return { tier: getQualityTier("master"), detail };
        }
        if (sampleRate >= 88200) {
            return { tier: getQualityTier("hires"), detail };
        }
        return { tier: getQualityTier("lossless"), detail };
    }

    if ((measured.bitrate ?? 0) >= 192) {
        return { tier: getQualityTier("high"), detail };
    }
    return { tier: getQualityTier("standard"), detail };
}

/**
 * 原生档位 key → 显示档位（只用于判断「这个源声明了哪几档」）。
 *
 * 空间音频（`atmos` / `atmos_plus`）按实际参数多半落在 24bit 上，
 * 这里归到 Hi-Res，仅影响弹窗里的「该源是否支持」置灰，不影响判定。
 */
const NATIVE_TO_TIER: Record<string, IQualityTier["key"]> = {
    "128k": "standard",
    "192k": "standard",
    "320k": "high",
    flac: "lossless",
    flac24bit: "lossless",
    hires: "hires",
    atmos: "hires",
    atmos_plus: "hires",
    master: "master",
    jymaster: "master",
};

/**
 * 原生档位 key → 显示档位 rank（并发择优的回退键）。
 *
 * 为什么需要它：并发择优的**排序键是实测 rank**，但实测可能读不出来
 * （`describeMeasuredQuality(undefined)` 会给 rank 0 的「未知」）。
 * 这时要退回到「这个源声明了哪个档位」的 rank —— 用**同一套 0–5 刻度**，
 * 否则「实测 320k」(rank 2) 会输给「未测出的 flac24bit」，或「实测母带」(rank 5)
 * 反而输给「未测出的 master」，两种都是错的。
 *
 * @param nativeQuality 原生档位 key（`128k` / `flac` / `master` …）
 * @returns 0–5 的 rank；未知档位返回「未知」的 0
 */
export function rankOfNativeQuality(nativeQuality?: string): number {
    const tierKey = nativeQuality ? NATIVE_TO_TIER[nativeQuality] : undefined;
    return tierKey ? getQualityTier(tierKey).rank : UNKNOWN_TIER.rank;
}

/**
 * 判断某个源是否声明了该档位。
 *
 * @param tier 显示档位
 * @param declaredQualities 源声明的原生 key
 * @returns 是否可点
 */
export function isTierDeclaredBy(
    tier: IQualityTier,
    declaredQualities: readonly string[] | undefined,
): boolean {
    if (!tier.request) {
        return false;
    }
    if (!declaredQualities?.length) {
        // 源没声明档位时不做置灰，交给取址引擎自己降档
        return true;
    }
    return declaredQualities.some((key) => NATIVE_TO_TIER[key] === tier.key);
}

/**
 * 挑出「当前音源能给到的档位」，用于弹窗列表。
 *
 * 之前是把 6 档全列出来、没声明的置灰，用户看到「母带」亮着却不给播，
 * 误以为是软件扣着不让用 —— 所以拿不到的档位干脆不显示。
 *
 * 源没声明任何档位时（老脚本 / 刚导入还没初始化）没法判断，退回全量，
 * 否则弹窗会空掉；当前实测所在的那一档永远保留，用户才知道自己在哪。
 *
 * @param declaredQualities 源声明的原生档位
 * @param currentTier 当前实测档位
 * @returns 从高到低排列的档位
 */
export function pickAvailableTiers(
    declaredQualities: readonly string[] | undefined,
    currentTier: IQualityTier,
): IQualityTier[] {
    const all = [...QUALITY_TIERS].sort((left, right) => right.rank - left.rank);
    if (!declaredQualities?.length) {
        return all;
    }
    const list = all.filter((item) => isTierDeclaredBy(item, declaredQualities));
    if (!list.some((item) => item.key === currentTier.key) && currentTier.request) {
        list.push(currentTier);
        list.sort((left, right) => right.rank - left.rank);
    }
    return list;
}

/**
 * 把 `resolveMeta.nativeQuality` 翻译成 UI 展示名（R4）。
 *
 * @param nativeQuality 原生档位 key（`128k` / `320k` / `flac` / `master` …）
 * @returns 展示名；不是已知原生 key 时返回 undefined（例如历史四档脏值）
 */
export function nativeQualityLabel(nativeQuality?: string): string | undefined {
    if (!nativeQuality) {
        return undefined;
    }
    // 用户四档不是原生档位（历史缓存 meta 可能回落成 high/standard），不能当原生 key 显示
    if (USER_QUALITY_KEYS.includes(nativeQuality)) {
        return undefined;
    }
    // R8：直接展示脚本声明的 key 原文，未知 key 也原样显示
    return nativeQuality;
}

/**
 * 音质徽标的显示文案（R4）：**优先展示真实原生档位**。
 *
 * 为什么优先 nativeQuality 而不是实测档位名：
 * - 用户切到「无损」后，脚本实际给的是 `flac`，徽标应显示「无损」；
 * - 若脚本把 320k 请求翻译成 128k，`nativeQuality` 仍是脚本答应的档位，
 *   而实测参数只是文件事实 —— 产品要求徽标跟「实际得到的档位」走。
 *
 * 传进来的不是已知原生 key（例如缓存 meta 回落成 `high` 四档）时，
 * 退回实测档位名，**绝不把四档值当原生档位显示**。
 *
 * @param nativeQuality 解析结果的真实原生档位
 * @param fallbackLabel 实测档位名（兜底）
 * @returns 徽标文案
 */
export function resolveQualityBadgeLabel(
    nativeQuality: string | undefined,
    fallbackLabel: string,
): string {
    return nativeQualityLabel(nativeQuality) ?? fallbackLabel;
}

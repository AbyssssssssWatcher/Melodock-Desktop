/**
 * @file lx-runtime/main/quality-map.ts
 * @description
 * 音质档位映射与降档（ARCHITECTURE §3.7）。
 *
 * ## 两层概念，别混
 * - **MF 四档锚点**（用户设置里选的）：`low / standard / high / super`
 * - **落雪原生档位**（脚本声明、要传给脚本的）：`128k / 192k / 320k / flac / flac24bit / hires / atmos / master / jymaster`
 *
 * 用户选 `super`，但脚本只声明 `flac` → 要降档到 `flac`，而不是直接失败。
 *
 * ## T01 实测依据
 * `tx / 320k` 后端返回 `code:4601`，同一首歌 `128k` 立刻成功 →
 * **降档不是可选项，是取址成功率的必要条件**。所以本模块的输出是**有序候选数组**，
 * 编排层按序逐个试。
 */

/**
 * MF 四档 → 锚点原生档位。
 *
 * `super` 的锚点**必须是 `master`**：产品规则是「默认请求最高档，拿不到再自动降」。
 * 之前写的是 `flac24bit`，导致声明了 `master` 的源（星海、玉宁熙等）
 * 只会被请求 24bit，用户以为在听母带其实没请求过母带。
 */
export const MF_QUALITY_ANCHOR: Record<IMusic.IQualityKey, string> = {
    low: "128k",
    standard: "320k",
    high: "flac",
    super: "master",
};

/**
 * `super` 专用优先序列（§3.7）。
 *
 * 用户选"超高"时，`flac24bit` 未必有，按这个顺序找最接近的"更高"档位，
 * 最后才退到 `flac`（无损）—— 保证"降档但仍是高音质"的直觉。
 */
export const SUPER_PREFERENCE: readonly string[] = [
    "jymaster",
    "hires",
    "flac24bit",
    "atmos",
    "flac",
];

/** 原生档位总量表，顺序即音质从低到高（用于算"最近档位"） */
export const NATIVE_QUALITY_TIERS: readonly string[] = [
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

/** 档位不可用时的策略（对应 `playMusic.whenQualityMissing`） */
export type QualityWhenMissing = "higher" | "lower" | "skip";

/** 档位展示名（与 `common/constant.ts` 的 `qualityNativeLabel` 保持一致） */
export const NATIVE_QUALITY_LABEL: Record<string, string> = {
    "128k": "标准",
    "192k": "较高",
    "320k": "高品质",
    flac: "无损",
    flac24bit: "24bit",
    hires: "Hi-Res",
    atmos: "杜比全景声",
    master: "母带",
    jymaster: "臻品母带",
};

/** 详细解析结果 */
export interface IQualityResolution {
    /**
     * 有序候选原生档位（第一项是首选）。
     * `null` 表示策略是 `skip` 且锚点不可用 —— **不要发起请求**。
     */
    qualities: string[] | null;
    /** 脚本是否声明了 qualitys；`false` 时按 128k 兜底并标记 */
    declared: boolean;
    /** 是否发生了降档（首选 ≠ 锚点） */
    downgraded: boolean;
    /** 说明（日志 / UI 角标用） */
    note?: string;
}

/**
 * 取档位展示名。
 *
 * @param nativeQuality 原生档位
 * @returns 中文标签；未知档位原样返回
 */
export function labelOf(nativeQuality: string): string {
    return NATIVE_QUALITY_LABEL[nativeQuality] ?? String(nativeQuality ?? "");
}

/**
 * 按「同方向最近」的规则在可用档位里挑一个。
 *
 * @param anchor 锚点档位
 * @param available 脚本声明的可用档位（已规范化）
 * @param direction 平局时优先方向
 * @returns 最近档位；无可用档位返回 null
 */
function pickNearest(anchor: string, available: string[], direction: QualityWhenMissing): string | null {
    const anchorIndex = NATIVE_QUALITY_TIERS.indexOf(anchor);
    if (anchorIndex < 0) {
        return available[0] ?? null;
    }
    let best: string | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of available) {
        const index = NATIVE_QUALITY_TIERS.indexOf(candidate);
        if (index < 0) {
            continue;
        }
        const distance = Math.abs(index - anchorIndex);
        if (distance < bestDistance) {
            best = candidate;
            bestDistance = distance;
            continue;
        }
        if (distance === bestDistance && best) {
            // 平局按方向打破：lower 偏好更低（index 更小），higher 偏好更高
            const bestIndex = NATIVE_QUALITY_TIERS.indexOf(best);
            const preferHigher = direction === "higher";
            if (preferHigher ? index > bestIndex : index < bestIndex) {
                best = candidate;
            }
        }
    }
    return best;
}

/**
 * 计算一次取址应该尝试的原生档位序列。
 *
 * @param mfQuality 用户设置的四档
 * @param sourceQualities 脚本声明的 qualitys（可为空/未声明）
 * @param whenMissing 锚点不可用时的策略
 * @returns 有序候选；`null` 表示不要发起请求
 *
 * @example
 * resolveNativeQualities("super", ["128k","320k","flac","flac24bit"], "lower") // ["flac24bit"]
 * resolveNativeQualities("high",  ["128k"], "lower")                        // ["128k"]
 * resolveNativeQualities("high",  ["128k"], "skip")                         // null
 * resolveNativeQualities("high",  undefined, "lower")                       // ["128k"]（未声明 → 兜底并标记）
 */
export function resolveNativeQualities(
    mfQuality: IMusic.IQualityKey,
    sourceQualities: readonly string[] | undefined | null,
    whenMissing: QualityWhenMissing,
): string[] | null {
    return resolveNativeQualitiesDetailed(mfQuality, sourceQualities, whenMissing).qualities;
}

/**
 * 同 `resolveNativeQualities`，但返回完整诊断信息（是否降档、是否未声明）。
 *
 * @param mfQuality 用户设置的四档
 * @param sourceQualities 脚本声明的 qualitys
 * @param whenMissing 锚点不可用时的策略
 * @returns 解析结果
 */
export function resolveNativeQualitiesDetailed(
    mfQuality: IMusic.IQualityKey,
    sourceQualities: readonly string[] | undefined | null,
    whenMissing: QualityWhenMissing,
): IQualityResolution {
    const anchor = MF_QUALITY_ANCHOR[mfQuality] ?? MF_QUALITY_ANCHOR.standard;
    const declared = Array.isArray(sourceQualities) && sourceQualities.length > 0;

    // 未声明 qualitys：按 128k 兜底并标记（验收 5 第 4 条）
    if (!declared) {
        return {
            qualities: ["128k"],
            declared: false,
            downgraded: anchor !== "128k",
            note: `脚本未声明 qualitys，按 128k 兜底（原锚点 ${anchor}）`,
        };
    }

    const available = (sourceQualities as readonly string[]).filter(
        (item): item is string => typeof item === "string" && item.length > 0,
    );
    if (available.length === 0) {
        return {
            qualities: ["128k"],
            declared: false,
            downgraded: anchor !== "128k",
            note: "脚本 qualitys 全为空值，按 128k 兜底",
        };
    }

    // 锚点直接命中
    if (available.includes(anchor)) {
        // `super` 命中 flac24bit 时，后面不再追加其它档（首档就是最优）
        return { qualities: [anchor], declared: true, downgraded: false };
    }

    // `super` 走专用优先序列（§3.7）
    if (mfQuality === "super") {
        for (const candidate of SUPER_PREFERENCE) {
            if (available.includes(candidate)) {
                return {
                    qualities: [candidate],
                    declared: true,
                    downgraded: true,
                    note: `super 锚点 flac24bit 不可用，按优先序列降档到 ${candidate}`,
                };
            }
        }
    }

    if (whenMissing === "skip") {
        return {
            qualities: null,
            declared: true,
            downgraded: false,
            note: `锚点 ${anchor} 不可用且策略为 skip，不发起请求（可用：${available.join(",")}）`,
        };
    }

    const nearest = pickNearest(anchor, available, whenMissing);
    if (!nearest) {
        return {
            qualities: null,
            declared: true,
            downgraded: false,
            note: `锚点 ${anchor} 不可用，且无任何可识别的原生档位`,
        };
    }
    return {
        qualities: [nearest],
        declared: true,
        downgraded: true,
        note: `锚点 ${anchor} 不可用，${whenMissing === "higher" ? "向上" : "向下"}取最近档位 ${nearest}`,
    };
}

/**
 * 给一次取址生成完整的档位尝试序列（含逐级降档兜底）。
 *
 * 编排层用它实现「先降档再换源」的内层循环：首项是最优选，
 * 其后是按降档方向单调退让的备选（最低到 128k）。
 *
 * @param mfQuality 用户四档
 * @param sourceQualities 脚本声明
 * @param whenMissing 锚点不可用策略
 * @returns 去重后的候选序列；空数组表示不请求
 */
export function buildQualityLadder(
    mfQuality: IMusic.IQualityKey,
    sourceQualities: readonly string[] | undefined | null,
    whenMissing: QualityWhenMissing,
): string[] {
    const primary = resolveNativeQualitiesDetailed(mfQuality, sourceQualities, whenMissing);
    if (!primary.qualities || primary.qualities.length === 0) {
        return [];
    }
    const declared = Array.isArray(sourceQualities) && sourceQualities.length > 0;
    const available = declared
        ? (sourceQualities as readonly string[]).filter((item) => typeof item === "string" && item.length > 0)
        : ["128k"];

    const result: string[] = [];
    const push = (quality: string): void => {
        if (quality && !result.includes(quality)) {
            result.push(quality);
        }
    };
    push(primary.qualities[0]);

    // 降档方向：super/high 向下退，low/standard 向上退
    const goDown = mfQuality === "high" || mfQuality === "super" || whenMissing === "lower";
    const startIndex = NATIVE_QUALITY_TIERS.indexOf(result[0]);
    if (startIndex >= 0) {
        if (goDown) {
            for (let index = startIndex - 1; index >= 0; index -= 1) {
                const candidate = NATIVE_QUALITY_TIERS[index];
                if (available.includes(candidate)) {
                    push(candidate);
                }
            }
        } else {
            for (let index = startIndex + 1; index < NATIVE_QUALITY_TIERS.length; index += 1) {
                const candidate = NATIVE_QUALITY_TIERS[index];
                if (available.includes(candidate)) {
                    push(candidate);
                }
            }
        }
    }
    // 兜底：128k 永远放最后再试一次（T01 实测 128k 最稳）
    if (available.includes("128k")) {
        push("128k");
    }
    return result;
}

/**
 * 快速路径最多请求的档位数（R4）。
 *
 * 首次取址只试「最高可用档」，失败降一档再试一次；仍失败就按现有换源逻辑
 * （下一个源重新从它的最高档开始）。**不逐档遍历整个阶梯**。
 */
export const FAST_RESOLVE_MAX_ATTEMPTS = 2;

/**
 * 按请求类型裁剪「源内档位阶梯」（R4 快速路径）。
 *
 * - **手动切档 / 探测**（`exactNative` 或 `probeMode`）：原样返回，保留原有逐档语义；
 * - **首次/自动取址**：只取最高档 + 下一档，最多 {@link FAST_RESOLVE_MAX_ATTEMPTS} 次。
 *
 * 必须是纯函数：编排层与单测共用同一判据，避免两处口径分叉。
 *
 * @param ladder `buildSourceLadder` 产出的完整阶梯（高 → 低）
 * @param request 取址请求
 * @returns 实际要逐个尝试的档位序列
 */
export function buildFastSourceLadder(
    ladder: readonly string[],
    request: { exactNative?: string; probeMode?: boolean },
): string[] {
    if (request.exactNative || request.probeMode) {
        return [...ladder];
    }
    return ladder.slice(0, FAST_RESOLVE_MAX_ATTEMPTS);
}

/**
 * 为**单个源**生成档位阶梯（源优先模式）。
 *
 * 与 `buildQualityLadder` 的区别：那个按「平台所有源的档位并集」算，
 * 会跨源挑最高档；这个只看**这一个源自己声明的档位**，
 * 从它支持的最高档往下试，拿不到就在本源内降档。
 *
 * 这样一首歌会绑定在一个源上：行为可预测、请求次数少、
 * 切档也只是同源内的一次请求，不会出现「切回母带变成另一首歌」。
 *
 * @param sourceQualities 该源声明的原生档位
 * @param request 取址请求（决定上限档位与是否指定单档）
 * @returns 有序候选（高 → 低）；空数组表示这个源帮不上忙
 */
export function buildSourceLadder(
    sourceQualities: readonly string[] | undefined | null,
    request: { quality: IMusic.IQualityKey; exactNative?: string },
): string[] {
    const available = (sourceQualities ?? []).filter(
        (item): item is string => typeof item === "string" && item.length > 0,
    );

    // 源没声明档位（老脚本）：按 128k 兜底
    if (available.length === 0) {
        return ["128k"];
    }

    // 指定单档：只试这一档，拿不到就让上层决定失败/换源
    if (request.exactNative) {
        return available.includes(request.exactNative) ? [request.exactNative] : [];
    }

    // 用户设置的档位是**上限**：设成「无损」就不该给母带
    const cap =
        request.quality === "super"
            ? NATIVE_QUALITY_TIERS.length - 1
            : NATIVE_QUALITY_TIERS.indexOf(MF_QUALITY_ANCHOR[request.quality]);

    const ladder = available
        .filter((item) => {
            const index = NATIVE_QUALITY_TIERS.indexOf(item);
            // 不认识的档位（新平台自定义 key）放行，交给脚本自己判断
            return index < 0 ? true : index <= cap;
        })
        .sort(
            (left, right) =>
                NATIVE_QUALITY_TIERS.indexOf(right) - NATIVE_QUALITY_TIERS.indexOf(left),
        );

    return ladder;
}

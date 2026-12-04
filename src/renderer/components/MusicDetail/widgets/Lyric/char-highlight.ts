/**
 * @file 逐字高亮的纯计算层
 *
 * 设计依据：`app-rea/outs/04_report/05_歌词逐字高亮.md`
 *
 * 核心结论（照抄上游实现的关键点）：
 * 1. 逐字高亮**不是**遮罩/裁剪动画，而是「每个字一个 span，逐字算颜色」；
 * 2. 每次只需要算**一个浮点数** `boundary`：整数部分 = 当前字下标，小数部分 = 该字已唱百分比；
 * 3. **没有逐字时间轴时用均分兜底**：`evenFillBoundary = clamp01(progress) × 字数`
 *    —— 所以哪怕只有普通 LRC，也能做出逐字点亮效果（只是节奏均匀）；
 * 4. 颜色三态：已唱 = 正文色；当前字 = alpha 0.55→1 线性插值；未唱 = 次级色。
 *
 * 本文件**不引 React**，方便单测（`char-highlight.test.ts`）。
 */

/** 当前字的填充分解 */
export interface ICharFill {
    /** 当前字下标（0 起；等于字数表示已全部唱完） */
    index: number;
    /** 当前字已唱百分比 0..1 */
    frac: number;
}

/** 边界 alpha 下限（对应上游 0x8C = 140） */
export const CHAR_ALPHA_MIN = 0.55;
/** 边界 alpha 上限 */
export const CHAR_ALPHA_MAX = 1;
/** 末行没有下一行时间时的兜底行长（秒），对应上游 LAST_LINE_FALLBACK_MS = 4000 */
export const LAST_LINE_FALLBACK_SEC = 4;
/** 行长下限（秒）：防止两句时间戳过近导致 progress 瞬间到 1 */
export const MIN_LINE_DURATION_SEC = 0.35;
/** 单行最多拆多少个 span，超过则退回整行渲染（防一行几百字把布局拖慢） */
export const MAX_CHARS_PER_LINE = 240;

/** 夹到 0..1（`+Infinity` → 1，`-Infinity` / `NaN` → 0） */
export function clamp01(value: number): number {
    if (Number.isNaN(value)) {
        return 0;
    }
    if (value <= 0) {
        return 0;
    }
    if (value >= 1) {
        return 1;
    }
    return value;
}

/**
 * 把文本拆成「字」数组。
 *
 * 用 `Array.from` 而不是 `split("")`：后者会把 emoji / 生僻字（代理对）拆成两个乱码。
 *
 * @param text 歌词文本
 */
export function splitChars(text: string): string[] {
    return Array.from(String(text ?? ""));
}

/**
 * 行内进度：`clamp01((t - lineTime) / (nextLineTime - lineTime))`。
 *
 * @param currentTime 当前播放位置（秒）
 * @param lineTime 当前行起始时间（秒）
 * @param nextLineTime 下一行起始时间（秒）；末行为 `null`
 * @param lineDurationSec 已知行长（秒），优先级低于 `nextLineTime`
 */
export function resolveLineProgress(
    currentTime: number,
    lineTime: number,
    nextLineTime: number | null,
    lineDurationSec?: number,
): number {
    const end = nextLineTime ?? (lineTime + (lineDurationSec ?? LAST_LINE_FALLBACK_SEC));
    const duration = Math.max(end - lineTime, MIN_LINE_DURATION_SEC);
    return clamp01((currentTime - lineTime) / duration);
}

/**
 * 均分兜底：`clamp01(progress) × 字数`。
 *
 * 这就是「只有普通 LRC 也能逐字」的原因。
 *
 * @param progress 行内进度 0..1
 * @param charCount 字总数
 */
export function evenFillBoundary(progress: number, charCount: number): number {
    if (charCount <= 0) {
        return 0;
    }
    return clamp01(progress) * charCount;
}

/**
 * 取某一行的逐字时间轴（毫秒相对行首）。
 *
 * 数据来自 `<LyricParser>`：QQ 音乐 QRC 会在每行挂 `charStarts`
 * （`src/shared/platform-adapter/main/qrc.ts` 解密解析）。
 * 网易云匿名接口拿不到 yrc，那类歌返回 `null` → 调用方走 `evenFillBoundary` 均分兜底。
 *
 * @param line 解析后的歌词行
 */
export function getCharStarts(line: {
    lrc?: string;
    time?: number;
    charStarts?: number[];
}): number[] | null {
    return line.charStarts?.length ? line.charStarts : null;
}

/**
 * 边界层：有逐字时间轴走真实时间轴，没有就均分。
 *
 * 算法与上游 `LyricFill.charFillBoundary` 一致：
 * 找到「起始时间 ≤ 行内已播毫秒」的最后一个字，再按它到下一个字（或末字结束）的比例插值。
 *
 * @param charStarts 逐字起始毫秒（相对行首）；`null` 走均分
 * @param charCount 字总数
 * @param progress 行内进度 0..1
 * @param lineDurationMs 行长（毫秒）
 */
export function charFillBoundary(
    charStarts: number[] | null,
    charCount: number,
    progress: number,
    lineDurationMs: number,
): number {
    if (charCount <= 0) {
        return 0;
    }
    if (!charStarts || charStarts.length === 0) {
        return evenFillBoundary(progress, charCount);
    }
    const elapsed = clamp01(progress) * Math.max(lineDurationMs, MIN_LINE_DURATION_SEC * 1000);
    let last = -1;
    for (let index = 0; index < charStarts.length && charStarts[index] <= elapsed; index++) {
        last = index;
    }
    if (last < 0) {
        return 0;
    }
    const start = charStarts[last];
    const next =
        last + 1 < charStarts.length
            ? charStarts[last + 1]
            : // 末字：用前一个字的步长推它的结束时间，推不出就用行长
            start + (last > 0 ? start - charStarts[last - 1] : lineDurationMs - start);
    if (next > start) {
        return last + clamp01((elapsed - start) / (next - start));
    }
    return last;
}

/**
 * 把 `boundary` 分解成「当前字下标 + 字内百分比」。
 *
 * @param boundary `charFillBoundary` 的返回值
 * @param charCount 字总数
 */
export function toCharFill(boundary: number, charCount: number): ICharFill {
    const safe = Math.max(0, boundary);
    const index = Math.min(Math.floor(safe), charCount);
    const frac = index >= charCount ? 0 : safe - index;
    return { index, frac };
}

/**
 * 边界字的 alpha：0.55 → 1 线性插值（对应上游 `boundaryAlpha` 的 140→255）。
 *
 * @param frac 当前字已唱百分比 0..1
 */
export function charAlpha(frac: number): number {
    return CHAR_ALPHA_MIN + clamp01(frac) * (CHAR_ALPHA_MAX - CHAR_ALPHA_MIN);
}

/**
 * 一次性算完渲染需要的三样东西。
 *
 * @param text 行文本
 * @param progress 行内进度
 * @param charStarts 逐字时间轴（可空）
 * @param lineDurationMs 行长（毫秒）
 * @returns `null` 表示这行不该走逐字渲染（空行 / 太长）
 */
export function computeCharFill(
    text: string,
    progress: number,
    charStarts: number[] | null,
    lineDurationMs: number,
): { chars: string[]; index: number; frac: number; count: number } | null {
    const chars = splitChars(text);
    if (chars.length === 0 || chars.length > MAX_CHARS_PER_LINE) {
        return null;
    }
    const boundary = charFillBoundary(charStarts, chars.length, progress, lineDurationMs);
    const { index, frac } = toCharFill(boundary, chars.length);
    return { chars, index, frac, count: chars.length };
}

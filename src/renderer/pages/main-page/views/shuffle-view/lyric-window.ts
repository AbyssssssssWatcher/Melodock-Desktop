/**
 * @file pages/main-page/views/shuffle-view/lyric-window.ts
 * @description
 * 刷歌页「三行歌词窗口」的**纯逻辑**：给定歌词表与当前行下标，取出上一行 / 当前行 / 下一行。
 *
 * ## 为什么要单独抽出来
 *
 * 边界（首句之前 / 末句之后）是最容易写错的地方：`items[index - 1]` 在 `index === 0`
 * 时是 `undefined`，`items[index + 1]` 在最后一句时也是 `undefined`；
 * `currentLrc.index` 还可能是 `-1`（播放进度还没走到第一句）。这些分支留在 JSX 里
 * 会变成一串三元表达式，且没法单测 —— 而「唱到第一句时整页跳一下」正是这种
 * 边界写歪的典型症状。
 *
 * ## 为什么越界返回空串而不是省略那一段
 *
 * 三行区域是**定高**的（每行固定像素高度），少渲染一行会让整块塌下去、
 * 页面跟着上下跳。所以越界位置用**空串占位**，行还在、只是没字。
 *
 * ## 跳过空行（后加）
 *
 * 歌词表里大量存在空行（段落间隔）。`resolveActiveLyricIndex` 负责把
 * 「播放位置」映射成「真正该高亮的那一句」，`pickLyricWindowSkippingBlank`
 * 在三行窗口里也用同一套规则 —— 两个页面都不会再把高亮停到空行上。
 */

/** 歌词项里本函数需要的字段（只读 `lrc`，不依赖解析器的完整类型） */
export interface ILyricLineSource {
    /** 该行歌词文本（不含时间戳） */
    lrc: string;
}

/** 三行窗口 */
export interface ILyricWindow {
    /** 上一行（越界时为空串） */
    previous: string;
    /** 当前行（越界时为空串） */
    current: string;
    /** 下一行（越界时为空串） */
    next: string;
}

/**
 * 取一行文本。
 *
 * @param items 歌词表
 * @param index 下标（可能是负数 / 越界）
 * @returns 该行文本；不存在或格式不对时返回空串
 */
function textAt(
    items: readonly ILyricLineSource[],
    index: number,
): string {
    if (index < 0 || index >= items.length) {
        return "";
    }
    const item = items[index];
    return typeof item?.lrc === "string" ? item.lrc : "";
}

/**
 * 这一行是不是「实有歌词」。
 *
 * 空串、纯空格、全角空格 `\u3000`、换行都算空 —— `trim()` 已经覆盖这几种：
 * `"\u3000".trim()` 是空串（全角空格在 Unicode 里属于空白字符）。
 * 解析器偶尔会产出缺字段 / `null` 的条目，这里一并兜住。
 *
 * @param item 歌词项
 * @returns 有实际文字时 true
 */
function hasText(item: ILyricLineSource | null | undefined): boolean {
    return typeof item?.lrc === "string" && item.lrc.trim().length > 0;
}

/**
 * 从 `from` 开始往后找第一行实有歌词。
 *
 * @param items 歌词表
 * @param from 起始下标（含）
 * @returns 实词行下标；找不到返回 `-1`
 */
function findNextSolid(items: readonly ILyricLineSource[], from: number): number {
    for (let i = Math.max(0, from); i < items.length; i += 1) {
        if (hasText(items[i])) {
            return i;
        }
    }
    return -1;
}

/**
 * 从 `from` 开始往前找第一行实有歌词。
 *
 * @param items 歌词表
 * @param from 起始下标（含）
 * @returns 实词行下标；找不到返回 `-1`
 */
function findPrevSolid(items: readonly ILyricLineSource[], from: number): number {
    for (let i = Math.min(from, items.length - 1); i >= 0; i -= 1) {
        if (hasText(items[i])) {
            return i;
        }
    }
    return -1;
}

/**
 * 当前实际要高亮的行下标：从 `index` 往前找最近一行有内容的歌词。
 *
 * ## 为什么要「跳过空行」
 *
 * 歌词文件里大量存在空行（段落间隔、纯伴奏留白）。原来的实现直接拿
 * `currentLrc.index` 当当前句，播放走到空行时高亮就**停在空行上**：
 * 页面二会滚到一个没有字的空白处，页面一的三行窗口中间变空 —— 用户报的
 * 「高亮行往下走 / 歌词滚到底就不动了」有一半是这么来的。
 *
 * 规则（用户原话「如果下一行歌词是空值、空格，或者没有内容，就不滚动，
 * 直到下一行是实有歌词的行」）：
 * 1. 先往前找最近的实词行（高亮停在上一句，不滚动）；
 * 2. 前面一行实词都没有（前奏全是空行）时往**后**找第一行实词 ——
 *    否则整段前奏都没有高亮，页面一的三行窗口会是三行空白。
 *
 * @param items 歌词表
 * @param index 当前行下标（`currentLrc?.index`，可能是 `-1`）
 * @returns 实词行下标；整首都是空行 / `index` 为负 / 空表时返回 `-1`
 */
export function resolveActiveLyricIndex(
    items: readonly ILyricLineSource[],
    index: number,
): number {
    if (!items || items.length === 0) {
        return -1;
    }
    // `-1` = 还没唱到第一句：此时不该高亮任何一行（页面一保持「下一行预览」）
    if (!Number.isFinite(index) || index < 0) {
        return -1;
    }
    // 换歌瞬间可能拿到上一首的旧下标（新表更短），收敛到末行
    const start = Math.min(Math.trunc(index), items.length - 1);
    const backward = findPrevSolid(items, start);
    if (backward >= 0) {
        return backward;
    }
    return findNextSolid(items, start + 1);
}

/**
 * 三行窗口（**跳过空行**）：上一句 / 当前 / 下一句都取最近的实词行。
 *
 * 与 {@link pickLyricWindow} 的唯一区别就是空行处理：窗口里永远不会出现
 * 「中间那行是空白」的状态，所以页面一的高亮行（三行窗口的中间行）在
 * 整个播放过程中位置都是固定的，只换文字。
 *
 * `index === -1`（还没唱到第一句）保持旧语义：中 / 上为空，第一句实词出现在
 * **下方预览行** —— 进度确实还没到，直接高亮不诚实。
 *
 * 越界一律空串：三行是定高的，少一行会让整块塌下去（见文件头）。
 *
 * @param items 歌词表（空表 / 空值时三行都为空）
 * @param index 当前行下标（可能是 `-1`）
 * @returns 三行窗口
 */
export function pickLyricWindowSkippingBlank(
    items: readonly ILyricLineSource[] | null | undefined,
    index: number,
): ILyricWindow {
    const list = items ?? [];
    if (list.length === 0) {
        return { previous: "", current: "", next: "" };
    }

    const current = resolveActiveLyricIndex(list, index);
    if (current < 0) {
        // 还没开始（index = -1）或整首都是空行：只把第一句实词放到预览行
        return {
            previous: "",
            current: "",
            next: textAt(list, findNextSolid(list, 0)),
        };
    }

    return {
        previous: textAt(list, findPrevSolid(list, current - 1)),
        current: textAt(list, current),
        next: textAt(list, findNextSolid(list, current + 1)),
    };
}

/**
 * 取三行窗口。
 *
 * `index === -1`（还没唱到第一句）时中间与上方都是空行，**第一句会出现在下方淡色行** ——
 * 这比「把第一句直接高亮」更诚实：进度确实还没到那一句。等唱到它，
 * 它会自然升到中间并高亮。
 *
 * @param items 歌词表（`parser.getLyricItems()`；空表 / 空值时三行都为空）
 * @param index 当前行下标（`currentLrc?.index`，可能是 `-1`）
 * @returns 三行窗口
 */
export function pickLyricWindow(
    items: readonly ILyricLineSource[] | null | undefined,
    index: number,
): ILyricWindow {
    const list = items ?? [];
    if (list.length === 0) {
        return { previous: "", current: "", next: "" };
    }

    // 末尾下标收敛：`currentLrc.index` 理论上不会超界，但跨进程 / 换歌瞬间
    // 可能拿到上一首的旧下标（新的歌词表更短），不收敛就会取到 `undefined`
    const target = Number.isFinite(index)
        ? Math.min(Math.trunc(index), list.length - 1)
        : -1;

    return {
        previous: textAt(list, target - 1),
        current: textAt(list, target),
        next: textAt(list, target + 1),
    };
}

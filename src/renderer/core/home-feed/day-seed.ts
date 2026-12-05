/**
 * @file renderer/core/home-feed/day-seed.ts
 * @description
 * 首页「推荐（featured）」区的**每日种子**工具（纯函数，无网络、无 `Math.random()`）。
 *
 * ## 解决什么问题
 *
 * 改造前：QQ 推荐歌单固定第 1 页、酷狗固定歌单广场首页、汽水固定场景目录、波点基本固定
 * —— 用户每天看到的内容一模一样。网易云本身每次请求就换一批（保留其天然个性化轮换）。
 *
 * 本文件提供「按**本地日期**算一个整数天序号」的确定性种子：
 * - **同一天内**多次调用得到同一天序号 → 各平台据此选固定的页 / 窗口 / 顺序 → 内容稳定；
 * - **跨天**天序号 +1 → 换一批内容。
 * - 完全离线、可单测，**绝不引入随机性**（`Math.random()` 会破坏「同日稳定」）。
 *
 * 注意：本文件只负责「算种子 / 按种子选」，具体怎么用（QQ 轮转窗口、酷狗页码、打乱顺序）
 * 由 `renderer/core/account-feed/index.ts` 决定。
 *
 * ## 为什么用本地日期而不是 UTC
 *
 * 用户感知的「今天」是本机本地时区的今天。用 UTC 会在晚上（东八区 08:00 之前）把用户
 * 划到前一天，跨天时点与用户直觉不符。这里用 `getFullYear/getMonth/getDate` 取本地日期，
 * 再与固定的本地纪元做差。
 */

/**
 * 固定纪元（本地日期）：**2024-01-01**。
 *
 * 选它只是为了让天序号是个较小的正整数。**这个值是缓存 / 单测的隐含契约，不要改**——
 * 改了会让所有历史天序号整体平移（当天内容也会突变一次）。
 */
const DAY_EPOCH_YEAR = 2024;
const DAY_EPOCH_MONTH_INDEX = 0; // 0 = 一月（JS Date 的 month 是 0 起）
const DAY_EPOCH_DATE = 1;

/** 一天的毫秒数（仅用于把本地午夜之差折算成天） */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 计算「本地日期」自 {@link DAY_EPOCH_YEAR}-01-01 起的天序号（整数）。
 *
 * - 同一天（任意时刻）→ 同一个整数；
 * - 第二天 → +1（可能为负，表示纪元之前，仍然是整数）；
 * - 用 `Math.round` 折算：部分时区有夏令时，某个本地「全天」只有 23 或 25 小时，
 *   直接除法会得到 `xx.958` / `xx.041`，`round` 后仍落在正确的那一天。
 *
 * @param now 当前时间（默认 `new Date()`；单测可注入固定日期）
 * @returns 本地日期天序号（整数，可为负）
 */
export function getDayIndex(now: Date = new Date()): number {
    const localMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const epochMidnight = new Date(DAY_EPOCH_YEAR, DAY_EPOCH_MONTH_INDEX, DAY_EPOCH_DATE);
    return Math.round((localMidnight.getTime() - epochMidnight.getTime()) / MS_PER_DAY);
}

/**
 * {@link getDayIndex} 的别名（语义化名字，供调用方按「种子」理解）。
 *
 * 两者返回值完全一致；提供别名只是让调用点读起来更像「按天的种子」。
 *
 * @param now 当前时间（默认 `new Date()`）
 * @returns 本地日期天序号（整数）
 */
export function getDaySeed(now: Date = new Date()): number {
    return getDayIndex(now);
}

/**
 * 非负取模（把天序号映射到 `0 .. length-1`）。
 *
 * JS 的 `%` 对负数返回负值（`-1 % 5 === -1`），而数组下标 / 页码偏移都要求非负，
 * 所以统一走这里。`length` 非法（<=0 / NaN）时回 0，绝不产生 `NaN` 下标。
 *
 * @param value 被取模的数（通常是天序号，可能为负）
 * @param length 模数（必须 > 0）
 * @returns `0 .. length-1` 的整数
 */
export function nonNegativeMod(value: number, length: number): number {
    if (!Number.isFinite(length) || length <= 0) {
        return 0;
    }
    if (!Number.isFinite(value)) {
        return 0;
    }
    const rounded = Math.floor(value);
    return ((rounded % length) + length) % length;
}

/**
 * 按天序号从列表里**确定性选一个**（同日同值、跨天变化）。
 *
 * 用于「有 N 个候选页 / 候选窗口，按天挑一个」这类场景。空列表返回 `undefined`。
 *
 * @param list 候选列表（只读，不修改）
 * @param dayIndex 天序号
 * @returns 选中的元素；列表为空时 `undefined`
 */
export function pickByDay<T>(list: readonly T[], dayIndex: number): T | undefined {
    if (!Array.isArray(list) || list.length === 0) {
        return undefined;
    }
    return list[nonNegativeMod(dayIndex, list.length)];
}

/**
 * 可复现的伪随机数生成器（mulberry32）。
 *
 * 同一个种子 → 同一串 `[0, 1)` 浮点数。**不是加密安全随机**，只用于打乱展示顺序。
 *
 * @param seed 32 位整数种子
 * @returns 每次返回一个 `[0, 1)` 的伪随机浮点数
 */
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * 以天序号为种子**确定性打乱**列表（Fisher–Yates），返回新数组，不修改入参。
 *
 * - 同一天 → 同一顺序（多次调用结果一致）；
 * - 跨天 → 顺序变化；
 * - 长度 <= 1 直接返回副本（没有可打乱的空间，保持稳定）。
 *
 * 用于「平台本身没有分页、只能拿到一份固定列表」的推荐区（汽水 / 波点）：
 * 靠打乱让「同一天内顺序固定、跨天换一批」。
 *
 * @param list 原始列表（只读）
 * @param dayIndex 天序号（作为随机种子）
 * @returns 打乱后的新数组
 */
export function shuffleByDay<T>(list: readonly T[], dayIndex: number): T[] {
    const result = Array.isArray(list) ? list.slice() : [];
    if (result.length <= 1) {
        return result;
    }
    const seed = (Number.isFinite(dayIndex) ? Math.floor(dayIndex) : 0) >>> 0;
    const rand = mulberry32(seed);
    for (let i = result.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = result[i] as T;
        result[i] = result[j] as T;
        result[j] = tmp;
    }
    return result;
}

export default {
    getDayIndex,
    getDaySeed,
    nonNegativeMod,
    pickByDay,
    shuffleByDay,
};

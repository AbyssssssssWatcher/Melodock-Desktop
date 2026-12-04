/**
 * @file 「歌单漫游」卡片副信息的数字格式化（纯函数，可离线单测）
 * @description
 * 歌单广场的列表接口会给「播放量」和「歌曲数」，但各平台口径不一致：
 *
 * - 播放量可能是 `1876`、`1234567`、`123456789`，直接铺在卡片上会挤爆那一行；
 * - 歌曲数 **tx 的列表接口根本不返回**（`IRemoteSheetBrief.songCount` 为 undefined）。
 *
 * 所以这里统一收口成「万 / 亿」的中文口语写法，**非法值一律返回空串**，
 * 由调用方决定「这一项不渲染」，而不是渲染出 `NaN` 或 `undefined`。
 */

/** 一万 */
const TEN_THOUSAND = 10000;

/** 一亿 */
const HUNDRED_MILLION = 100000000;

/**
 * 把 `toFixed(1)` 的结果去掉无意义的 `.0`。
 *
 * @param value 已缩放的数值（如 `1.2345`）
 * @returns 展示串（`1.2` / `12`）
 */
function trimFixed(value: number): string {
    const text = value.toFixed(1);
    return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** 数值是否可以正常展示（`undefined` / `NaN` / `Infinity` / 负数都不行） */
function isValidCount(count?: number | null): count is number {
    return typeof count === "number" && Number.isFinite(count) && count >= 0;
}

/**
 * 播放量格式化。
 *
 * | 输入 | 输出 |
 * | --- | --- |
 * | `0` / `1876` | `0` / `1876` |
 * | `10000` | `1万` |
 * | `12345` | `1.2万` |
 * | `123456789` | `1.2亿` |
 * | `undefined` / `NaN` / `-1` | `''`（调用方不渲染这一项） |
 *
 * @param count 平台返回的播放量
 * @returns 展示串
 */
export function formatPlayCount(count?: number | null): string {
    if (!isValidCount(count)) {
        return "";
    }
    if (count < TEN_THOUSAND) {
        return String(Math.floor(count));
    }
    if (count < HUNDRED_MILLION) {
        return `${trimFixed(count / TEN_THOUSAND)}万`;
    }
    return `${trimFixed(count / HUNDRED_MILLION)}亿`;
}

/**
 * 歌曲数格式化（`187` → `187 首`）。
 *
 * `0` 与非法值同样返回空串：`0 首` 在卡片上是噪音，而且平台声明的 0 多半是
 * 「这个字段没填」而不是「真的空歌单」。
 *
 * @param count 平台返回的歌曲数
 * @returns 展示串
 */
export function formatSongCount(count?: number | null): string {
    if (!isValidCount(count) || count <= 0) {
        return "";
    }
    return `${Math.floor(count)} 首`;
}

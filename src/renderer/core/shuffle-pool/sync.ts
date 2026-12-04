/**
 * @file renderer/core/shuffle-pool/sync.ts
 * @description
 * 「该不该跑一轮」与「这轮给多少预算」的**纯函数**（零 IO，可离线单测）。
 *
 * ## 为什么这两个判断要单独抽出来
 *
 * 它们踩过一次坑（真机实测）：库里明明有 3043 首歌、68 张歌单，`lastRunAt` 却是
 * `null` —— 因为上一轮跑到一半用户退出了应用（歌单行已写、结尾的 `lastRunAt` 没写）。
 * 于是下次启动被判成「冷启动」，又跑满一轮冷启动预算。
 *
 * 结论：**冷却判断不能只看「上一轮完整结束」这一件事**，要把三个信号放在一起看：
 *
 * | 信号 | 什么时候有 | 含义 |
 * | --- | --- | --- |
 * | `lastRunAt` | 一轮完整跑完且抓到 ≥1 张歌单 | 最可信 |
 * | `lastProgressAt` | 第一张歌单刚落地 | 「这轮真抓到东西了」，中途崩溃也有 |
 * | 池内最新 `updatedAt` | 有歌曲行就有 | 老库（没有上面两个 meta）的最后兜底 |
 *
 * 预算同理：**只有池子真的空（songs === 0）才算冷启动给上限（80 张）**；
 * 「有歌但没 lastRunAt」不是冷启动，给 60 —— 否则每次异常退出都会让预算翻倍。
 */

import { POOL } from "./consts";

/** 冷却判断的输入 */
export interface ISyncBasisInput {
    /** 上一轮**完整跑完**的时间（`meta.lastRunAt`） */
    lastRunAt?: number | null;
    /** 上一轮**抓到第一张歌单**的时间（`meta.lastProgressAt`，中途崩溃也有） */
    lastProgressAt?: number | null;
    /** 池内最新一首歌的 `updatedAt`（老库兜底） */
    latestSongUpdatedAt?: number | null;
    /** 池内歌曲数 */
    songs: number;
}

/**
 * 取正数时间戳（非法值一律当「没有」）。
 *
 * @param value 候选时间戳
 * @returns 有效时间戳或 0
 */
function positiveTimestamp(value: number | null | undefined): number {
    return Number.isFinite(value) && (value as number) > 0 ? (value as number) : 0;
}

/**
 * 算出「上次同步大约是什么时候」（冷却判断的基准）。
 *
 * 优先级：`lastRunAt` / `lastProgressAt` 取较大者 → 两者都没有且有歌时用
 * 池内最新 `updatedAt` 兜底 → 都没有返回 `null`（= 真·冷启动）。
 *
 * @param input 三个信号 + 歌曲数
 * @returns 时间戳；从未同步过返回 null
 */
export function resolveSyncBasis(input: ISyncBasisInput): number | null {
    const direct = Math.max(
        positiveTimestamp(input?.lastRunAt),
        positiveTimestamp(input?.lastProgressAt),
    );
    if (direct > 0) {
        return direct;
    }
    const songs = Number.isFinite(input?.songs) ? (input.songs as number) : 0;
    if (songs <= 0) {
        return null;
    }
    const fromSongs = positiveTimestamp(input?.latestSongUpdatedAt);
    return fromSongs > 0 ? fromSongs : null;
}

/**
 * 决定本轮歌单预算。
 *
 * - 显式传了 `requested` → 用它（钳进 `[1, MAX_PLAYLISTS_PER_RUN]`（80））；
 * - 池子是空的（真·冷启动）→ 上限 80（第一次要把池子铺满，否则用户第一周只能刷到几十首）；
 * - 池子里已经有歌 → 60（维持量，不是重建）。
 *
 * @param input 池内歌曲数 + 调用方指定的预算
 * @returns 本轮预算（1 ~ 80）
 */
export function resolveRunBudget(input: { songs: number; requested?: number }): number {
    const cap = POOL.MAX_PLAYLISTS_PER_RUN;
    const requested = input?.requested;
    if (Number.isFinite(requested)) {
        const value = Math.floor(requested as number);
        if (value < 1) {
            return 1;
        }
        return value > cap ? cap : value;
    }
    const songs = Number.isFinite(input?.songs) ? (input.songs as number) : 0;
    return songs <= 0 ? cap : POOL.PLAYLISTS_PER_RUN;
}

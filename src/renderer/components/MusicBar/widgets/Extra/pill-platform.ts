/**
 * @file components/MusicBar/widgets/Extra/pill-platform.ts
 * @description
 * 播放条「平台胶囊 / 源胶囊 footer」共用的**平台口径**（纯函数，可单测）。
 *
 * ## 为什么两处必须共用
 * 同一个播放条上出现过「网易云图标 + QQ 音乐文字」：`PlatformPill` 用实际取址平台，
 * `SourcePill` 却用歌单来源平台。两处各写一遍判定，迟早再飘一次。
 *
 * ## 校验口径
 * 直接复用 `pickActualSongSource` 的**双条件**（`songPlatform` + `songId`）：
 * 只比平台不够 —— 同平台两首歌的 `actualPlatform` 恒等于原平台，切歌瞬间会把
 * 上一首的取址结果误当成当前这首。
 */

import { pickActualSongSource, type ISongIdentity } from "@renderer/core/media-source/actual-source";
import type { IResolveMeta } from "@renderer/core/media-source/store";

export interface IPillPlatformInfo {
    /** 展示用平台：实际取址平台优先，取不到回落歌曲自身平台 */
    platform: string;
    /** 歌单来源平台（歌曲自身 `platform`，用于「歌单来源：xxx」副文案） */
    sourcePlatform: string;
    /** 是否跨平台补源成功（实际平台 ≠ 来源平台） */
    crossPlatform: boolean;
}

/**
 * 解析播放条要展示的平台口径。
 *
 * @param song 当前歌曲
 * @param meta 当前取址元信息（可能属于上一首，内部会按 songPlatform + songId 校验）
 */
export function resolvePillPlatform(
    song: ISongIdentity | null | undefined,
    meta: IResolveMeta | null | undefined,
): IPillPlatformInfo {
    const sourcePlatform = String(song?.platform ?? "");
    const actual = pickActualSongSource(song, meta);
    const platform = actual.platform || sourcePlatform;
    return {
        platform,
        sourcePlatform,
        crossPlatform: actual.fromResolveMeta && platform !== sourcePlatform,
    };
}
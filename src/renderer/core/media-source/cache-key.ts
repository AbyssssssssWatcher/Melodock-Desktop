/**
 * @file renderer/core/media-source/cache-key.ts
 * @description
 * 播放缓存键的**候选顺序**（R1-1 回归修复）。
 *
 * ## 背景
 * 缓存键形态是 `platform:songId:quality`，其中 `quality` 语义上是**用户四档**。
 * 但历史版本曾把「脚本返回的原生档位」（`flac` / `master` / `320k` …）写进
 * `currentQuality`，于是同样一首歌可能留下两种键：
 * - 旧键（可能是原生档位，例如 `tx:m1:flac`）
 * - 新键（用户档位，例如 `tx:m1:high`）
 *
 * 因此查缓存时要**先读新键，再回退读默认档位键**，而不是清空历史缓存
 * （清空会让已下载好的歌重新走网络，断网时直接播不了）。
 *
 * 本文件只拼键、不碰 IPC，方便单测直接断言顺序与去重。
 */
import { mediaCacheKey } from "@shared/media-cache/renderer";

/**
 * 生成读缓存的候选键（按优先级降序）。
 *
 * @param platform 平台
 * @param songId 歌曲 id
 * @param quality 当前用户档位（新键）
 * @param fallbackQuality `playMusic.defaultQuality`（旧键兜底）
 * @returns 去重后的候选键数组（至少 1 个）
 */
export function mediaCacheKeyCandidates(
    platform: string,
    songId: string,
    quality: string,
    fallbackQuality?: string | null,
): string[] {
    const keys = [mediaCacheKey(platform, songId, quality)];
    if (fallbackQuality && fallbackQuality !== quality) {
        keys.push(mediaCacheKey(platform, songId, fallbackQuality));
    }
    return keys;
}
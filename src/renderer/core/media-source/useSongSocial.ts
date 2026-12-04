/**
 * @file renderer/core/media-source/useSongSocial.ts
 * @description
 * 订阅当前歌曲的「收藏数 + 评论数」（跨平台补齐），React hook。
 *
 * 纯逻辑与缓存都在 `./song-social.ts`（可单测、不依赖 `window`）；
 * 这里只做两件事：把真实 `PlatformAdapter` 注进去、把订阅结果交给组件。
 *
 * ## 为什么是一个 hook 而不是两个
 *
 * 播放条 / 播放页 / 刷歌页都同时显示收藏数和评论数。拆成两个 hook 会让
 * 跨平台解析跑两遍（各搜一次平台），而它们本来就可以共用同一次匹配。
 * 合成一个之后，一次 `load()` 里：
 * - 收藏数走 tx（源平台不是 tx 时先搜一次）；
 * - 评论数源平台能查就查，查不到再跨平台。
 *
 * ## 依赖是「实际播放平台」
 *
 * `useActualSongSource(musicItem)` 给出真正在播的平台 + id：一首网易云的歌
 * 可能是从 QQ 音乐播出来的，互动数据必须问实际播放的那一边。
 */
import { useEffect, useState } from "react";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import { useActualSongSource } from "./useActualSongSource";
import { searchSongsThrottled } from "./social-search";
import { logRunEvent } from "@/renderer/core/diagnostics/run-log";
import {
    createSongSocialCache,
    resolveCommentSource,
    supportsComments,
    type ISongSocial,
    type ISongSocialDeps,
    type ISongSocialInput,
} from "./song-social";

/**
 * 真实依赖：搜索走节流后的单平台搜索，取数走互动数据 / 评论接口。
 *
 * 抽成常量是因为评论面板也要用它（`resolveCommentSourceFor`）——
 * 两处各写一份的话，匹配判据一样、但平台参数很容易写成不同的东西。
 */
const songSocialDeps: ISongSocialDeps = {
    search: searchSongsThrottled,
    getSongStats: async (platform, songId) => {
        const startedAt = Date.now();
        try {
            const result = await PlatformAdapter.getSongStats(platform, songId);
            logRunEvent({
                category: "social",
                status: result?.failed ? "fail" : "ok",
                title: `收藏数请求 · ${platform}`,
                detail: result?.failed
                    ? "请求失败"
                    : result?.favoriteText
                        ? `收藏=${result.favoriteText}`
                        : "平台未提供收藏数",
                durationMs: Date.now() - startedAt,
            });
            return result;
        } catch (error) {
            logRunEvent({
                category: "social",
                status: "fail",
                title: `收藏数请求异常 · ${platform}`,
                detail: error instanceof Error ? error.message : String(error),
                durationMs: Date.now() - startedAt,
            });
            throw error;
        }
    },
    getComments: async (platform, songId, page, limit) => {
        const startedAt = Date.now();
        try {
            const result = await PlatformAdapter.getComments(platform, songId, page, limit);
            logRunEvent({
                category: "social",
                status: result?.ok ? "ok" : "fail",
                title: `评论数请求 · ${platform}`,
                detail: result?.ok
                    ? `总数=${typeof result.total === "number" ? result.total : "未提供"}`
                    : "请求失败 / 平台不支持",
                durationMs: Date.now() - startedAt,
            });
            return result;
        } catch (error) {
            logRunEvent({
                category: "social",
                status: "fail",
                title: `评论数请求异常 · ${platform}`,
                detail: error instanceof Error ? error.message : String(error),
                durationMs: Date.now() - startedAt,
            });
            throw error;
        }
    },
};

/**
 * 全局唯一的缓存实例。
 *
 * 必须放在模块级：播放条、播放页、刷歌页要共享同一份缓存，
 * 放进组件就退化成「各自缓存」，等于没缓存。
 */
const songSocialCache = createSongSocialCache(songSocialDeps);

/**
 * 解析评论应该问哪个平台（给评论面板用）。
 *
 * 源平台自带评论能力时直接返回原 id；否则跨平台搜同曲。失败不抛错 ——
 * 评论面板拿到 `undefined` 就显示「无法获取评论」，不需要区分原因。
 *
 * @param input 歌曲标识 + 元信息（实际播放平台 + id + 歌名/歌手/时长）
 * @returns 可用的 `{ platform, id }`；找不到返回 `undefined`
 */
export async function resolveCommentSourceFor(
    input: ISongSocialInput,
): Promise<{ platform: SheetPlatform; id: string } | undefined> {
    try {
        return await resolveCommentSource(input, songSocialDeps);
    } catch {
        return undefined;
    }
}

/**
 * 取当前歌曲的收藏数 / 评论数。
 *
 * @param musicItem 歌曲（`null` / `undefined` 时返回空对象）
 * @returns `{ favoriteText?, commentCount? }`；拿不到的字段是 `undefined`
 *   （**渲染方不要显示 0**）
 */
export function useSongSocial(musicItem?: IMusic.IMusicItem | null): ISongSocial {
    const source = useActualSongSource(musicItem);
    const [social, setSocial] = useState<ISongSocial>({});

    // 对象字段拆成基本类型做依赖：切歌时对象身份会变，但更重要的是
    // 取址完成后 `platform/id` 会从「歌曲自身」变成「实际播放平台」，
    // 那时必须重新解析（否则会一直显示原平台的数字）。
    const title = musicItem?.title;
    const artist = musicItem?.artist;
    const duration = musicItem?.duration;

    useEffect(() => {
        const input = { platform: source.platform, id: source.id, title, artist, duration };

        // 信息不全（插件音源 / 还没取址）：直接给空，不发请求
        if (!source.platform || !source.id) {
            setSocial({});
            return;
        }

        // 命中缓存就同步给值：避免「切回来先闪一下没有、再出现数字」
        const cached = songSocialCache.peek(input);
        if (cached) {
            setSocial(cached);
            return;
        }

        /**
         * 取址**还没完成**、源平台自己又没有评论能力（汽水 / 酷狗）时，
         * 先不要跨平台搜索 —— 等取址链路把这首歌映射到 wy / tx 之后，
         * `source.platform` 会变成那个平台，届时直接查，一次搜索都不用。
         *
         * 这条判断是踩过坑加上的：以前取址未完成就开始搜网易云，
         * 和取址链路**同时**搜同一个关键词，把网易云的搜索接口打到 405 限流，
         * 结果取址也跟着失败 —— 用户看到「所有源都无法播放」。
         * 社交数字是附加信息，任何时候都不该和播放抢配额。
         */
        if (!source.fromResolveMeta && !supportsComments(source.platform) && source.platform !== "tx") {
            setSocial({});
            return;
        }

        // 切歌时先把上一首的数字清掉，否则会短暂显示上一首的数据
        setSocial({});

        let cancelled = false;
        songSocialCache
            .load(input)
            .then((value) => {
                if (!cancelled) {
                    setSocial(value);
                }
            })
            .catch(() => {
                // 互动数据是锦上添花：失败就不显示，不打扰用户。
                // 缓存层对失败结果不落盘，所以下次挂载会重试。
                if (!cancelled) {
                    setSocial({});
                }
            });

        return () => {
            cancelled = true;
        };
    }, [source.platform, source.id, source.fromResolveMeta, title, artist, duration]);

    return social;
}

export default useSongSocial;

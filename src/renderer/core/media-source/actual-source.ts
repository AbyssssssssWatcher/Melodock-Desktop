/**
 * @file renderer/core/media-source/actual-source.ts
 * @description
 * 「**这首歌实际是从哪个平台播放的**」的纯逻辑（不依赖 React，可单测）。
 *
 * ## 为什么不能直接用 `musicItem.platform`
 *
 * 跨平台兜底成功时，一首「网易云」的歌可能实际是从 **QQ 音乐**播出来的
 * （`resolve-orchestrator` 会去别的平台找匹配曲目）。评论、收藏数这类
 * **平台侧数据**必须问**实际播放的那个平台**，问歌单来源平台会得到
 * 「查无此歌」或者更糟 —— 查到另一首同名歌的评论。
 *
 * ## 为什么必须校验「meta 是不是当前这首」
 *
 * `currentResolveMetaStore` 是全局单例，**切歌瞬间它还停留在上一首的 meta**
 * （取址是异步的，新歌还没出结果）。如果无脑读它：
 * - 播放条刚切到 B 歌，评论面板会去拉 A 歌的评论；
 * - 收藏数会显示 A 歌的数字，几秒后才跳成 B 歌的。
 *
 * 校验方式是**双条件**：`meta.songPlatform === 歌曲平台` **且**
 * `meta.songId === 歌曲 id`。只比平台不够 —— 同平台取址时
 * `actualPlatform` 恒等于原平台，两首网易云的歌光比平台永远「匹配」。
 *
 * 校验不通过就退回歌曲自身（`musicItem.platform` / `musicItem.id`），
 * 这是「取址前 / 本地音乐 / 取址失败」时的唯一正确选择。
 */
import type { IResolveMeta } from "./store";

/** 「实际播放来源」：平台 + 该平台上的曲目 id */
export interface IActualSongSource {
    /** 平台标识（可能是 `wy` / `tx` / `kg` / `kw` / `qishui`，也可能是插件平台名） */
    platform: string;
    /** 该平台口径下的歌曲 id */
    id: string;
    /**
     * 是否取自取址元信息。
     *
     * `false` = 退回歌曲自身（还没取址 / 本地音乐 / 取址失败 / meta 属于别的歌）。
     * 目前 UI 不用它做展示，但排查「为什么评论拉的是原平台」时靠它区分。
     */
    fromResolveMeta: boolean;
}

/** 只用到歌曲的这两个字段，收窄入参便于单测 */
export interface ISongIdentity {
    platform?: string;
    id?: string;
}

/**
 * 按「取址元信息优先、否则退回歌曲自身」选出实际播放来源。
 *
 * @param song 歌曲（`IMusic.IMusicItem` 或任何带 `platform` / `id` 的对象）
 * @param meta 当前取址元信息（可能为 `null`：未取址 / 本地 / 失败）
 * @returns 实际播放来源；歌曲本身不完整时返回空串（调用方据此判定「不可查询」）
 */
export function pickActualSongSource(
    song: ISongIdentity | null | undefined,
    meta: IResolveMeta | null | undefined,
): IActualSongSource {
    const songPlatform = String(song?.platform ?? "");
    const songId = String(song?.id ?? "");
    const fallback: IActualSongSource = {
        platform: songPlatform,
        id: songId,
        fromResolveMeta: false,
    };

    // 歌曲自身信息不全（还没有歌 / 缺 id）：没有可查的对象，让调用方按「不可用」处理
    if (!songPlatform || !songId) {
        return fallback;
    }
    if (!meta) {
        return fallback;
    }

    // 双条件校验 meta 归属：平台对不上 = 别的平台的歌；id 对不上 = 同平台的另一首
    if (String(meta.songPlatform ?? "") !== songPlatform) {
        return fallback;
    }
    if (String(meta.songId ?? "") !== songId) {
        return fallback;
    }

    const actualPlatform = String(meta.actualPlatform ?? "");
    const actualId = String(meta.actualId ?? "");
    // 主进程没回传 actualId（老数据 / 异常结果）：拿歌曲自身 id 去问别的平台是错的，宁可退回
    if (!actualPlatform || !actualId) {
        return fallback;
    }

    return { platform: actualPlatform, id: actualId, fromResolveMeta: true };
}

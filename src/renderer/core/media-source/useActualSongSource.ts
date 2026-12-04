/**
 * @file renderer/core/media-source/useActualSongSource.ts
 * @description
 * 订阅「取址元信息」的 React hook：拿到**当前这首歌**实际播放的平台与 id。
 *
 * 逻辑全在 `./actual-source.ts`（纯函数、可单测），这里只负责订阅 store。
 * 之所以单独一个 hook：评论面板、播放条收藏数、播放页收藏数三处都要用，
 * 校验规则必须**只有一份** —— 三处各写一遍，迟早有一处忘了校验归属。
 */
import { currentResolveMetaStore } from "./store";
import { pickActualSongSource, type IActualSongSource, type ISongIdentity } from "./actual-source";

/**
 * 取当前歌曲的实际播放来源。
 *
 * @param musicItem 歌曲（`null` / `undefined` 时返回空来源，调用方按「不可用」处理）
 * @returns `{ platform, id, fromResolveMeta }`
 */
export function useActualSongSource(
    musicItem: IMusic.IMusicItem | ISongIdentity | null | undefined,
): IActualSongSource {
    const meta = currentResolveMetaStore.useValue();
    // 不做 useMemo：这里只是一次字符串比较 + 一次对象构造，
    // 而 useMemo 的依赖（musicItem 的对象身份）在切歌时并不可靠，反而容易缓存住旧值。
    return pickActualSongSource(musicItem, meta);
}

export type { IActualSongSource };

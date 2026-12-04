/**
 * @file renderer/core/track-player/queue-append.ts
 * @description
 * 「往播放队列尾部追加」的**纯逻辑**（零 Electron / 零 store / 零 IDB）。
 *
 * ## 为什么单独拆出来
 *
 * `track-player/index.ts` 一 import 就会连带 `window` 上的 preload 模块、
 * `hls.js`、`AudioController`（`HTMLAudioElement`）—— 在 Node 里跑不起来，
 * 于是「追加去重有没有做对」这件事就没法用单测钉住。
 * 把「哪些歌该追加、追加完队列长什么样」抽成纯函数之后，
 * 单测可以覆盖真正的实现（`TrackPlayer.appendMusicQueue` 只是它的一层包装）。
 *
 * ## 为什么判等不用 `recommend/keys` 的 `songKey()`
 *
 * 那是**刷歌层对外的集合键**（`platform|musicId`，给人看的、会和 UI 传进来的
 * 字符串比较）。播放器去重只需要「同一首」的判等，不该反向依赖推荐层；
 * 这里用 `\u0000` 做分隔符，真实 id 里不可能出现，也就不用关心转义。
 *
 * ## 为什么只追加不改序
 *
 * `TrackPlayer.setMusicQueue` 末尾会用**当前歌曲对象**重新算一遍下标
 * （`findMusicIndex(currentMusic)`），只要已有元素的位置不动，
 * 追加之后 `currentIndex` 就还是原来那一首 —— 这也是「追加不能重排」的硬约束。
 */

/** 追加合并的结果 */
export interface IQueueAppendResult {
    /** 合并后的队列：原队列原样在前，可追加的新歌按传入顺序在后 */
    queue: IMusic.IMusicItem[];
    /** 实际追加进去的歌曲 = `queue` 的尾部那一段（顺序同入参） */
    appendedItems: IMusic.IMusicItem[];
}

/**
 * 队列内的判等键。
 *
 * @param item 歌曲（可能为脏数据）
 * @returns 判等键
 */
function queueKeyOf(item?: IMusic.IMusicItem | null): string {
    return `${item?.platform ?? ""}\u0000${item?.id ?? ""}`;
}

/**
 * 有没有身份（`platform` + `id`）。
 *
 * 缺任何一个都取不到播放地址，进队列只会变成切歌时的空转条目，
 * 所以宁可在追加前丢掉，也不让它进队列。
 *
 * @param item 歌曲
 * @returns 能不能进队列
 */
function hasIdentity(item?: IMusic.IMusicItem | null): boolean {
    if (!item) {
        return false;
    }
    return String(item.platform ?? "") !== "" && String(item.id ?? "") !== "";
}

/**
 * 算出「往队列尾部追加这一批之后」的队列（**不修改入参**）。
 *
 * 过滤口径（与 `playMusicWithReplaceQueue` 的入队标准对齐）：
 * 1. 缺 `platform` / `id` 的丢掉；
 * 2. 队列里**已有**的丢掉 —— 刷歌下一批很可能又拉回同一首（热门曲重复率很高），
 *    追加成两条的话「上一首/下一首」会连续播两遍同一首；
 * 3. 同一批**内部重复**的也丢掉（调用方拼池子时可能跨歌单重复取到同一首）。
 *
 * @param queue 当前队列
 * @param incoming 候选歌曲（允许脏数据）
 * @returns 合并结果（没有可追加的项时 `appendedItems` 为空、`queue` 是原队列的副本）
 */
export function mergeQueueForAppend(
    queue: readonly IMusic.IMusicItem[] | undefined,
    incoming: readonly IMusic.IMusicItem[] | undefined,
): IQueueAppendResult {
    const base = queue ?? [];

    const seen = new Set<string>();
    for (const item of base) {
        if (!hasIdentity(item)) {
            continue;
        }
        seen.add(queueKeyOf(item));
    }

    const appendedItems: IMusic.IMusicItem[] = [];
    for (const item of incoming ?? []) {
        if (!hasIdentity(item)) {
            continue;
        }
        const key = queueKeyOf(item);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        appendedItems.push(item);
    }

    return {
        // 一定要返回**新数组**：`setMusicQueue` 会把引用直接塞进 store，
        // 返回调用方的数组会让「追加」变成「原地改」，语义上说不清。
        queue: appendedItems.length > 0 ? base.concat(appendedItems) : base.slice(),
        appendedItems,
    };
}

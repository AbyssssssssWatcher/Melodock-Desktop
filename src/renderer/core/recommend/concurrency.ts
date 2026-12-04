/**
 * @file renderer/core/recommend/concurrency.ts
 * @description
 * 并发受限的 map（纯函数，无依赖）。
 *
 * ## 为什么必须限制并发
 *
 * 歌手扩展一次要打 12 个 `getArtistDetail`。全并发有两个后果：
 * 1. 三个平台都有 1~2 秒级的频控（QQ 音乐尤其明显），一波 12 连会直接返回空；
 * 2. `await Promise.all` 期间主线程没有任何 yield，UI 会明显卡一下。
 *
 * 3 个并发是实测能跑满带宽又不触发风控的值（见 `REC.NETWORK_CONCURRENCY`）。
 */

/**
 * 以受限并发跑一批异步任务（**保持结果顺序**）。
 *
 * 语义：所有任务都会被执行（不像 `Promise.all` 那样一个失败就整体 reject）；
 * 单个任务抛错 → 该位置结果是 `undefined`，由调用方决定怎么兜。
 *
 * @param items 任务入参
 * @param limit 并发上限（<1 时按 1 处理）
 * @param worker 单个任务
 * @returns 与 `items` 等长的结果数组（失败项为 `undefined`）
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
): Promise<Array<R | undefined>> {
    const results: Array<R | undefined> = new Array(items.length);
    if (items.length === 0) {
        return results;
    }
    const concurrency = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
    let cursor = 0;

    /** 单个 worker 循环：不断领取下一个下标，直到取完 */
    const run = async (): Promise<void> => {
        for (;;) {
            const index = cursor;
            cursor += 1;
            if (index >= items.length) {
                return;
            }
            try {
                results[index] = await worker(items[index], index);
            } catch {
                results[index] = undefined;
            }
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => run()));
    return results;
}

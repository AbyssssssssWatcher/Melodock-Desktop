/**
 * @file renderer/core/media-source/resolve-key.ts
 * @description
 * 「当前正在为哪首歌取播放源」的**零依赖**标记。
 *
 * ## 为什么单独一个文件
 * 取址服务（`media-source/index.ts`）要写这个标记，但它的单测必须在纯 Node 里裸跑
 * —— 直接 import `resolve-progress` 会连带把 `lx-runtime/renderer`（里面读了 `window`）
 * 拉进测试进程，直接 `ReferenceError: window is not defined`。
 *
 * 所以把这两行状态拆出来：需要写的地方引本文件，需要读的地方（进度 store）也引本文件，
 * 谁也不去碰浏览器 API。
 */

/** 当前为播放而取源的歌曲键（`平台:id`）；空串 = 未知 */
let resolvingSongKey = "";

/**
 * 标记当前正在为哪首歌取播放源。
 *
 * @param key 歌曲键
 */
export function markResolvingSong(key: string): void {
    resolvingSongKey = key;
}

/**
 * 读当前标记。
 *
 * @returns 歌曲键；没标过为空串
 */
export function getResolvingSongKey(): string {
    return resolvingSongKey;
}

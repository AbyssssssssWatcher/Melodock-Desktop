/**
 * @file types/qq-api.d.ts
 * @description
 * 主进程内置 QQ 音乐数据面（`src/main/qq-api/data.ts`）在渲染层的**类型投影**。
 *
 * 为什么用 `import type` + `declare global` 而不是手写一份结构：
 * 1. IPC 传回来的就是 `MeloPage<T>` / `MeloSong` 这些对象，手抄一份迟早会漏字段
 *    （上游加字段、改可选性时两边不同步，编译期完全发现不了）；
 * 2. 这里只做类型重命名，`import type` 在运行期会被完全擦除 —— 渲染层 / preload
 *    不会因此把 `manager.ts`（里面会 import electron、起子进程）打进包里。
 *
 * 命名统一加 `IMelo` 前缀，避免和 `IMusic.*` 混淆。
 */

import type {
    MeloAlbum,
    MeloGuessYouLikeCatalog,
    MeloPage,
    MeloPlaylist,
    MeloRadioMode,
    MeloSong,
} from "@main/qq-api/data";

declare global {
    namespace QqApi {
        /** 统一分页壳：`{ items, hasMore, nextOffset, needLogin?, error? }` */
        type IMeloPage<T> = MeloPage<T>;
        /** 归一后的 QQ 歌曲（`id` = songmid，播放必须用它） */
        type IMeloSong = MeloSong;
        /** 归一后的 QQ 歌单（`id` = disstid） */
        type IMeloPlaylist = MeloPlaylist;
        /** 归一后的 QQ 专辑（`albumMid` = 专辑 id） */
        type IMeloAlbum = MeloAlbum;
        /** 猜你喜欢模式目录的一条（主模式 / 场景） */
        type IMeloRadioMode = MeloRadioMode;
        /** 猜你喜欢模式目录（`primaryModes` + `scenes`） */
        type IMeloGuessYouLikeCatalog = MeloGuessYouLikeCatalog;
    }
}

export {};
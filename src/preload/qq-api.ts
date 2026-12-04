/**
 * @file preload/qq-api.ts
 * @description
 * 内置 QQ 音乐数据面（主进程 `src/main/qq-api/data.ts`）的 preload 桥。
 *
 * 渲染层**不能**直接 import 主进程模块（`manager.ts` 会在 import 期读 electron /
 * 拉起子进程），所以四个首页账号区块的取数全部走 `ipcRenderer.invoke`。
 *
 * 通道名与 `@main/qq-api/ipc.ts` 里的 `QQ_API_CHANNELS` **逐字一致** ——
 * preload 是独立打包产物，那里刻意不 import 主进程模块。
 */

import { contextBridge, ipcRenderer } from "electron";

const CHANNELS = {
    guessYouLike: "qq-api:guess-you-like",
    guessYouLikeModes: "qq-api:guess-you-like-modes",
    guessYouLikeTracks: "qq-api:guess-you-like-tracks",
    userPlaylists: "qq-api:user-playlists",
    userAlbums: "qq-api:user-albums",
    personalFm: "qq-api:personal-fm",
    daily: "qq-api:daily",
    recommendPlaylists: "qq-api:recommend-playlists",
    likedSongs: "qq-api:liked-songs",
} as const;

const mod = {
    /**
     * 猜你喜欢（最多 10 条，上游一次给多少就多少）。
     *
     * @returns 歌曲页；未登录时 `needLogin: true` + 空 items
     */
    getGuessYouLike: (): Promise<QqApi.IMeloPage<QqApi.IMeloSong>> =>
        ipcRenderer.invoke(CHANNELS.guessYouLike),
    /**
     * 猜你喜欢模式目录（主模式 `TopConfigList` + 场景 `ConfigList`）。
     *
     * @returns 目录；未登录时 `needLogin: true` + 空数组
     */
    getGuessYouLikeModes: (): Promise<QqApi.IMeloGuessYouLikeCatalog> =>
        ipcRenderer.invoke(CHANNELS.guessYouLikeModes),
    /**
     * 按模式目录条目的 `poolId` 取一批歌。
     *
     * @param poolId 目录条目的 `poolId`（缺失 / 非法时上游不会受理）
     * @param limit 最多取几首
     * @returns 歌曲页
     */
    getGuessYouLikeTracks: (
        poolId: string,
        limit = 10,
    ): Promise<QqApi.IMeloPage<QqApi.IMeloSong>> =>
        ipcRenderer.invoke(CHANNELS.guessYouLikeTracks, poolId, limit),
    /**
     * 账号收藏的歌单。
     *
     * @param page 页码（1 起）
     * @param limit 每页条数
     * @returns 歌单页；未登录时 `needLogin: true` + 空 items
     */
    getUserPlaylists: (
        page = 1,
        limit = 10,
    ): Promise<QqApi.IMeloPage<QqApi.IMeloPlaylist>> =>
        ipcRenderer.invoke(CHANNELS.userPlaylists, page, limit),
    /**
     * 账号收藏的专辑。
     *
     * @param page 页码（1 起）
     * @param limit 每页条数
     * @returns 专辑页；未登录时 `needLogin: true` + 空 items
     */
    getUserAlbums: (
        page = 1,
        limit = 10,
    ): Promise<QqApi.IMeloPage<QqApi.IMeloAlbum>> =>
        ipcRenderer.invoke(CHANNELS.userAlbums, page, limit),
    /**
     * 私人 FM。
     *
     * @param page 页码（1 起）
     * @param limit 每页条数
     * @returns 歌曲页；未登录时 `needLogin: true` + 空 items
     */
    getPersonalFm: (page = 1, limit = 10): Promise<QqApi.IMeloPage<QqApi.IMeloSong>> =>
        ipcRenderer.invoke(CHANNELS.personalFm, page, limit),
    /** 账号日推（5 分类聚合器的 `daily` 源） */
    getDaily: (): Promise<QqApi.IMeloPage<QqApi.IMeloSong>> =>
        ipcRenderer.invoke(CHANNELS.daily),
    /** 推荐歌单（5 分类聚合器的 `featured` 源） */
    getRecommendPlaylists: (
        page = 1,
        limit = 25,
    ): Promise<QqApi.IMeloPage<QqApi.IMeloPlaylist>> =>
        ipcRenderer.invoke(CHANNELS.recommendPlaylists, page, limit),
    /** 我喜欢的歌曲（5 分类聚合器的 `liked` 源） */
    getLikedSongs: (
        page = 1,
        limit = 100,
    ): Promise<QqApi.IMeloPage<QqApi.IMeloSong>> =>
        ipcRenderer.invoke(CHANNELS.likedSongs, page, limit),
};

contextBridge.exposeInMainWorld("@main/qq-api", mod);
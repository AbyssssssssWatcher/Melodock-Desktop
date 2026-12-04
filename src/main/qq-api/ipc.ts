/**
 * @file main/qq-api/ipc.ts
 * @description
 * 内置 QQ 音乐数据面（`./data.ts`）的 IPC 出口 —— 只服务**首页账号卡片区**
 * （猜你喜欢 / 收藏歌单 / 私藏专辑 / 私人FM）。
 *
 * ## 为什么单独一层，而不是让渲染层直接调 HTTP
 *
 * `data.ts` 的每个方法背后都是「本地子进程 + 账号凭证」：`client.ts` 还带
 * 超时 / 重试 / 429 退避 / 子进程卡死后重启。这些能力只存在于主进程，
 * 渲染层拿不到也复刻不了，所以统一从这里 exposed 出去。
 *
 * ## 出错时的口径
 *
 * - **未登录**：`data.ts` 自己返回 `needLogin: true` + 空 items（不抛错），
 *   这里原样透传 —— UI 靠它画「登录 QQ 音乐后显示」占位；
 * - **传输层 / 子进程起不来**：这里兜成「空页 + error」，绝不把异常抛给渲染层
 *   （IPC handler 抛错会在渲染侧变成一串 `Error invoking remote method`，
 *   首页只需要静默隐藏该区，不需要堆栈）。
 *
 * ## 通道名
 *
 * 与 `src/preload/qq-api.ts` 里的 `CHANNELS` **逐字一致**；preload 是独立打包
 * 产物，不能 import 本文件（会拉起 electron 主进程模块）。
 */

import { ipcMain } from "electron";
import logger from "@shared/logger/main";
import {
    getMeloPlatformData,
    type MeloAlbum,
    type MeloPage,
    type MeloPlaylist,
    type MeloSong,
} from "./data";
import qqApiManager from "./manager";

/** IPC 通道名（与 preload 侧同名常量逐字一致） */
export const QQ_API_CHANNELS = {
    guessYouLike: "qq-api:guess-you-like",
    /** 猜你喜欢模式目录（主模式 + 场景，供刷歌页的模式菜单） */
    guessYouLikeModes: "qq-api:guess-you-like-modes",
    /** 按模式目录的 poolId 取歌（刷歌页切模式 / 切场景后调用） */
    guessYouLikeTracks: "qq-api:guess-you-like-tracks",
    userPlaylists: "qq-api:user-playlists",
    userAlbums: "qq-api:user-albums",
    personalFm: "qq-api:personal-fm",
    /** 账号日推（账号聚合器 `daily`） */
    daily: "qq-api:daily",
    /** 推荐歌单（账号聚合器 `featured`） */
    recommendPlaylists: "qq-api:recommend-playlists",
    /** 我喜欢的歌曲（账号聚合器 `liked`） */
    likedSongs: "qq-api:liked-songs",
} as const;

/** 首页四区一次要的条数（用户裁决：每区最多 10 条） */
const DEFAULT_LIMIT = 10;
/** 条数上限：再大首页也不显示，别让渲染层传个 100000 把子进程打满 */
const MAX_LIMIT = 50;

/** 是否已注册（`ipcMain.handle` 重复注册同一个通道会直接抛错） */
let registered = false;

/**
 * 把渲染层传来的页码规范化成 `>= 1` 的整数。
 *
 * @param value 任意入参
 * @param fallback 非法时的回退值
 * @returns 合法页码
 */
function normalizePage(value: unknown, fallback = 1): number {
    const num = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(num) || num < 1) {
        return fallback;
    }
    return Math.min(Math.floor(num), 1000);
}

/**
 * 把渲染层传来的每页条数压到 `[1, MAX_LIMIT]`。
 *
 * @param value 任意入参
 * @param fallback 非法时的回退值
 * @returns 合法条数
 */
function normalizeLimit(value: unknown, fallback = DEFAULT_LIMIT): number {
    const num = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(num) || num < 1) {
        return fallback;
    }
    return Math.min(Math.floor(num), MAX_LIMIT);
}

/**
 * 空页（失败兜底）。
 *
 * @param error 面向日志的失败原因（渲染层只关心「有没有 error」）
 * @returns 空分页
 */
function emptyPage<T>(error?: string): MeloPage<T> {
    return {
        items: [],
        hasMore: false,
        nextOffset: 0,
        ...(error ? { error } : {}),
    };
}

/**
 * 统一收口：先确保子进程可用，再执行取数，任何异常都收敛成空页。
 *
 * @param action 日志里的动作名（排查时能看出是哪一区失败）
 * @param run 实际取数
 * @returns 数据页；失败时为「空页 + error」
 */
async function runWithQqApi<T>(
    action: string,
    run: () => Promise<MeloPage<T>>,
): Promise<MeloPage<T>> {
    try {
        /**
         * 先 `ensureRunning()` 再取数。
         *
         * `client.ts` 内部其实也会按需拉起，但这里显式做一次有两个好处：
         * 1. 子进程起不来时在这里就停住，不用等 `data.ts` 内部重试一遍；
         * 2. 四个区同时打开首页时共用同一次 in-flight 启动（manager 内部去重）。
         */
        await qqApiManager.ensureRunning();
        const page = await run();
        /**
         * 只记「结构化的结果」，不记任何凭证：
         * - `needLogin` / `error` 是真机排查「登录了却说未登录」的关键区分；
         * - `hasSession` 能直接看出会话有没有注入到子进程。
         */
        if (page?.needLogin || page?.error) {
            logger.logInfo("[qq-api-ipc] 取数未成功", {
                action,
                needLogin: page.needLogin === true,
                error: page.error ?? null,
                hasSession: qqApiManager.hasSession(),
            });
        }
        return page;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.logError("qq-api-ipc", error as Error);
        return emptyPage<T>(`${action} 失败：${message}`);
    }
}

/**
 * 注册 QQ 音乐数据面的四个 IPC handler。
 *
 * 幂等：重复调用直接返回（热重载 / 测试里多次 setup 不会炸）。
 */
export function setupQqApiIpc(): void {
    if (registered) {
        return;
    }
    registered = true;

    ipcMain.handle(QQ_API_CHANNELS.guessYouLike, () =>
        runWithQqApi<MeloSong>("guess-you-like", () =>
            getMeloPlatformData().getGuessYouLike(),
        ),
    );

    /**
     * 模式目录：`runWithQqApi` 的返回形状是 `MeloPage`，这里不能用它（目录不是分页），
     * 单独包一层 —— `data.ts` 自己已经保证不抛异常，所以不需要再兜空页。
     */
    ipcMain.handle(QQ_API_CHANNELS.guessYouLikeModes, async () => {
        try {
            await qqApiManager.ensureRunning();
            const catalog = await getMeloPlatformData().getGuessYouLikeModes();
            /**
             * 模式目录是刷歌页「按模式取歌」的入口。
             *
             * 真机（2026-12-01）报「QQ 无限播放模式全部读取失败」，最需要区分的三件事：
             * 子进程有没有起来 / 会话有没有注入（`hasSession`）/ 上游到底回的是什么。
             * 这里一次把三者打进日志（不含任何凭证）。
             */
            logger.logInfo("[qq-api-ipc] 模式目录", {
                hasSession: qqApiManager.hasSession(),
                needLogin: catalog?.needLogin === true,
                error: catalog?.error ?? null,
                primary: catalog?.primaryModes?.length ?? 0,
                scenes: catalog?.scenes?.length ?? 0,
            });
            return catalog;
        } catch (error) {
            logger.logError("qq-api-ipc", error as Error);
            logger.logInfo("[qq-api-ipc] 模式目录读取异常", {
                hasSession: qqApiManager.hasSession(),
            });
            return {
                primaryModes: [],
                scenes: [],
                error: error instanceof Error ? error.message : String(error),
            };
        }
    });

    ipcMain.handle(QQ_API_CHANNELS.guessYouLikeTracks, (_event, pool?: unknown, limit?: unknown) =>
        runWithQqApi<MeloSong>("guess-you-like-tracks", () =>
            getMeloPlatformData().getGuessYouLikeTracks(
                typeof pool === "string" ? pool : "",
                normalizeLimit(limit),
            ),
        ),
    );

    ipcMain.handle(QQ_API_CHANNELS.userPlaylists, (_event, page?: unknown, limit?: unknown) =>
        runWithQqApi<MeloPlaylist>("user-playlists", () =>
            getMeloPlatformData().getUserPlaylists(
                normalizePage(page),
                normalizeLimit(limit),
            ),
        ),
    );

    ipcMain.handle(QQ_API_CHANNELS.userAlbums, (_event, page?: unknown, limit?: unknown) =>
        runWithQqApi<MeloAlbum>("user-albums", () =>
            getMeloPlatformData().getUserAlbums(
                normalizePage(page),
                normalizeLimit(limit),
            ),
        ),
    );

    ipcMain.handle(QQ_API_CHANNELS.personalFm, (_event, page?: unknown, limit?: unknown) =>
        runWithQqApi<MeloSong>("personal-fm", () =>
            getMeloPlatformData().getPersonalFm(
                normalizePage(page),
                normalizeLimit(limit),
            ),
        ),
    );

    // 以下三条服务账号推荐 5 分类聚合器（首页卡片 / Folia 资料库共用）
    ipcMain.handle(QQ_API_CHANNELS.daily, () =>
        runWithQqApi<MeloSong>("daily", () => getMeloPlatformData().getDaily()),
    );
    ipcMain.handle(QQ_API_CHANNELS.recommendPlaylists, (_event, page?: unknown, limit?: unknown) =>
        runWithQqApi<MeloPlaylist>("recommend-playlists", () =>
            getMeloPlatformData().getRecommendPlaylists(
                normalizePage(page),
                normalizeLimit(limit, 25),
            ),
        ),
    );
    ipcMain.handle(QQ_API_CHANNELS.likedSongs, (_event, page?: unknown, limit?: unknown) =>
        runWithQqApi<MeloSong>("liked-songs", () =>
            getMeloPlatformData().getLikedSongs(
                normalizePage(page),
                normalizeLimit(limit),
            ),
        ),
    );
}
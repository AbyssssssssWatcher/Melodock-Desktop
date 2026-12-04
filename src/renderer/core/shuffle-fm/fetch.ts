/**
 * @file renderer/core/shuffle-fm/fetch.ts
 * @description
 * 「按平台个人 FM」的**真实取数**（走既有 provider / adapter 通道）。
 *
 * ## 数据来源（不造数据，全部走平台自己的 FM）
 *
 * | 平台 | 通道 | 上游 |
 * | --- | --- | --- |
 * | `qishui` / `bodian` / `kg`（默认流） | `PlatformAdapter.getPersonalFm(platform, options)` | 汽水 `feed{queue:'fm', scene}` / 波点 `personal_fm` / 酷狗 `personal_fm` |
 * | `wy` / `kg`（选了模式 / 场景） | `PlatformAdapter.getPersonalFm(platform, { mode, scene })` | 网易云 `weapi/v1/radio/get` / 酷狗 `personal_fm`・`scene_music` |
 * | `wy`（默认流） | `loadAccountFeed({ kind:'radio', platform })` | 与首页「电台」卡片**同源**的账号 5 分类 radio |
 * | `tx` | QQ 数据面桥（私人 FM / 猜你喜欢池） | `@yakult-green-tea/qq-music-api` |
 *
 * 为什么 `wy` 默认流不直接调 `PlatformAdapter.getPersonalFm`：网易云的账号 radio
 * 与首页「电台」卡片同源，保证「点卡片听到的第一批」与「续批」一致；这里是
 * 有意的取舍，不是兼容分支。
 *
 * ## 空批次必须就地收口（真机 2026-12-01）
 *
 * 选了模式 / 场景后平台**可能回 0 首**（网易云某些 `submode`、酷狗场景 9/11/13
 * 直连上游也恒 `total=0`）。这时不能把空数组交出去 —— 上层只会把它解释成
 * 「该平台暂时没有返回歌曲（可能未登录）」，而用户明明已登录。`wy` / `kg`
 * 都在分支内收敛：记下这一档 + 回落到各自平台的**默认流**。
 *
 * ## 去重
 *
 * 取回来先 `normalizeFmSongs`（丢脏数据），再 `dedupeFmSongs`（按歌曲键去重 + 截断到
 * 调用方要的条数）。多取一些（`limit * 2`）是为了「与已播放队列去重后仍够数」。
 */

import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSong, SheetPlatform } from "@shared/platform-adapter/main/types";
import logger from "@shared/logger/renderer";
import {
    loadAccountFeed,
    type IAccountFeedRequest,
    type IMergedAccountFeedPage,
} from "@renderer/core/account-feed";
import {
    dedupeFmSongs,
    normalizeFmSongs,
    setShuffleFmSourceSelection,
    type IShuffleFmSource,
    type ShuffleChannel,
} from "./source";
import {
    markFmCatalogUnavailable,
    markFmSelectionUnavailable,
    setFmFallbackNotice,
} from "./mode-availability";

/**
 * 取数依赖（默认走真实桥；单测注入假实现，避免碰 Electron / 真实网络）。
 */
export interface IShuffleFmFetchDeps {
    /** 账号聚合器取数（wy 的电台流） */
    loadAccountFeed?: (
        request: IAccountFeedRequest,
    ) => Promise<IMergedAccountFeedPage>;
    /** 平台自己的私人 FM（汽水 / 波点 / 酷狗） */
    getPersonalFm?: (
        platform: SheetPlatform,
        options?: { mode?: string; scene?: string | null; limit?: number },
    ) => Promise<IRemoteSong[]>;
    /** QQ 私人 FM（分页） */
    getQqPersonalFm?: (
        page: number,
        limit: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloSong> | null | undefined>;
    /** QQ 猜你喜欢 */
    getGuessYouLike?: () => Promise<QqApi.IMeloPage<QqApi.IMeloSong> | null | undefined>;
    /** QQ 猜你喜欢：按模式目录的 poolId 取一批 */
    getGuessYouLikeTracks?: (
        poolId: string,
        limit: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloSong> | null | undefined>;
}

/** `fetchPlatformFmSongs` 的选项 */
export interface IShuffleFmFetchOptions {
    /** 本批要几首 */
    limit: number;
    /** 需要排除的歌曲键（续批时传当前队列，避免重复） */
    exclude?: ReadonlySet<string>;
    /** 单测注入的依赖 */
    deps?: IShuffleFmFetchDeps;
}

/**
 * 向平台要多少首候选。
 *
 * 去重之后还要够 `limit` 首，所以多要一些；但也不能无限多（平台有频控、
 * 一次回太多也没用）。夹到 `[limit, 100]`。
 *
 * @param limit 调用方要的条数
 * @returns 实际向平台请求的条数
 */
function requestLimitOf(limit: number): number {
    const safe = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1;
    return Math.min(Math.max(safe * 2, safe), 100);
}

/** 归一 QQ 私人 FM 页码（1 起，最多 100） */
function normalizeFmPage(value: unknown): number {
    const numeric = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 1;
    if (numeric < 1) {
        return 1;
    }
    return Math.min(numeric, 100);
}

/**
 * 取 QQ 数据面桥上的一个方法（桥缺失 / 方法缺失 → `undefined`）。
 *
 * @param method 方法名
 * @returns 可直接调用的函数或 `undefined`
 */
function readQqBridge(
    method: "getPersonalFm" | "getGuessYouLike" | "getGuessYouLikeTracks",
): ((...args: unknown[]) => Promise<QqApi.IMeloPage<QqApi.IMeloSong> | null | undefined>) | undefined {
    if (typeof window === "undefined") {
        return undefined;
    }
    const bridge = window["@main/qq-api"];
    const fn = bridge?.[method];
    if (typeof fn !== "function") {
        return undefined;
    }
    return fn as unknown as (
        ...args: unknown[]
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloSong> | null | undefined>;
}

/** 安全调用：异常一律回 `null`（电台取数失败不该让刷歌崩） */
async function safeCall<T>(fn: () => Promise<T | null | undefined>): Promise<T | null> {
    try {
        return (await fn()) ?? null;
    } catch {
        return null;
    }
}

/**
 * QQ 歌曲页 → `IRemoteSong[]`（脏数据过滤 + 截断）。
 *
 * @param page QQ 数据面返回的歌曲页
 * @param limit 最多保留几首
 * @returns 统一歌曲
 */
function qqPageToSongs(
    page: QqApi.IMeloPage<QqApi.IMeloSong> | null | undefined,
    limit: number,
): IRemoteSong[] {
    const items = Array.isArray(page?.items) ? page.items : [];
    const songs: IRemoteSong[] = [];
    for (const song of items) {
        if (!song?.id) {
            continue;
        }
        songs.push({
            platform: "tx",
            id: song.id,
            title: song.name ?? "",
            artist: song.singer ?? "",
            artists: song.singer ? song.singer.split(/\s*\/\s*/).filter(Boolean) : [],
            duration: song.duration ?? 0,
            album: song.album,
            artwork: song.cover,
        });
        if (songs.length >= limit) {
            break;
        }
    }
    return songs;
}

/**
 * 拉一批「指定平台的个人 FM」歌曲（首批 / 续批共用）。
 *
 * 永不抛异常：平台不支持 / 未登录 / 请求失败一律回空数组，让上层按「这批没歌」处理
 * （刷歌主路径不能因为电台没登录就整个崩掉）。
 *
 * @param source 刷歌源（平台 + 可选汽水 scene）
 * @param options 条数 / 排除键 / 注入依赖
 * @returns 去重后的歌曲（可能为空）
 */
export async function fetchPlatformFmSongs(
    source: IShuffleFmSource,
    options: IShuffleFmFetchOptions,
): Promise<IMusic.IMusicItem[]> {
    const platform = source?.platform;
    if (!platform) {
        return [];
    }
    const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 1;
    const requestLimit = requestLimitOf(limit);
    const deps = options.deps ?? {};

    let raw: IRemoteSong[] = [];
    /**
     * 取歌通道：
     * - `channel === 'guessYouLike'`（首页 QQ「猜你喜欢」卡）；
     * - **或 QQ 带池 id**：面板里的模式 / 场景全部来自「猜你喜欢」目录，
     *   选它们必须走 `tracks?pool=`，不能因为入口是私人 FM 卡就被忽略。
     *
     * 提到 try 外面只是为了让兜底 catch 也能把它写进日志（不改变判定）。
     */
    const channel: ShuffleChannel =
        source.channel === "guessYouLike" ||
        (platform === "tx" &&
            typeof source.scene === "string" &&
            source.scene.trim())
            ? "guessYouLike"
            : "fm";
    try {
        /**
         * 网易云默认电台流（账号聚合器的 `radio` 分类，`/v1/radio/get`）。
         *
         * 提到分支外面定义：它既是「没选模式」的主路径，也是「选了模式但那一档取不到歌」
         * 的**回落路径**（见下面对 `wy` 的分支），两处必须走同一个实现。
         */
        const load =
            deps.loadAccountFeed ??
            ((request: IAccountFeedRequest) => loadAccountFeed(request));

        if (channel === "guessYouLike" && platform === "tx") {
            /**
             * QQ「猜你喜欢」：池 id（模式目录条目的 `poolId`）优先走 `tracks?pool=`，
             * 没有池 id 时退回默认的一批（`/user/guess-you-like`）——
             * 与默认模式完全一致，不因为「没选池」而变成空数组。
             */
            const pool = typeof source.scene === "string" ? source.scene.trim() : "";
            if (pool) {
                const fetchByPool =
                    deps.getGuessYouLikeTracks ?? readQqBridge("getGuessYouLikeTracks");
                if (!fetchByPool) {
                    /**
                     * 桥缺失 = 运行时能力没接上（preload 未注入 / 主进程没注册 handler）。
                     * 这不是「这个池没歌」，不能只藏一个池 —— 整组隐藏并如实记日志。
                     */
                    logger.logInfo("[shuffle-fm] QQ 模式取歌不可用（缺 tracks 桥）", {
                        platform,
                        pool,
                    });
                    markFmCatalogUnavailable("tx", "bridge-missing");
                }
                const page = fetchByPool
                    ? await safeCall(() => fetchByPool(pool, requestLimit))
                    : null;
                const poolSongs = qqPageToSongs(page, requestLimit);
                logger.logInfo("[shuffle-fm] QQ 池取歌", {
                    platform,
                    pool,
                    limit: requestLimit,
                    count: poolSongs.length,
                    hasPage: Boolean(page),
                    pageError: page?.error ?? null,
                    needLogin: page?.needLogin === true,
                });
                /**
                 * 池**一首都没回**：这一档兑现不了，记住它（菜单下次不再展示），
                 * 同时把整个模式组标成不可用 —— 真机上出现「点了任何模式都没歌」时，
                 * 逐个档位隐藏只会让用户反复踩坑，整组收起才是诚实的结果。
                 *
                 * 只在「真的空」时记：只是「全是重复歌」属于流本身的特性（同一个池一次
                 * 只给 5 首），下一轮还会换，不该被永久藏起来。
                 */
                if (poolSongs.length === 0) {
                    markFmSelectionUnavailable("tx", source.mode, pool);
                    markFmCatalogUnavailable(
                        "tx",
                        fetchByPool ? "pool-empty" : "bridge-missing",
                    );
                }
                /**
                 * 池模式的安全阀：`tracks?pool=` 一次只给 5 首，且同一个池可能反复给
                 * **同一批**。整批都已在队列里时，直接返回 0 会让「无限播放」在队列尾部
                 * 断流。这里回退到默认「猜你喜欢」批次（**仍是 QQ 自己的推荐**，
                 * 不是别家数据），保证队列能继续增长。
                 */
                const freshPoolSongs = dedupeFmSongs(
                    normalizeFmSongs(poolSongs),
                    options.exclude ?? new Set<string>(),
                );
                if (freshPoolSongs.length > 0 || !page) {
                    raw = poolSongs;
                } else {
                    const getGuessYouLike =
                        deps.getGuessYouLike ?? readQqBridge("getGuessYouLike");
                    const fallback = getGuessYouLike
                        ? await safeCall(() => getGuessYouLike())
                        : null;
                    raw = qqPageToSongs(fallback, limit);
                    logger.logInfo("[shuffle-fm] QQ 池整批重复 → 回落默认猜你喜欢", {
                        platform,
                        pool,
                        fallbackCount: raw.length,
                        fallbackMissing: !getGuessYouLike,
                    });
                }
            } else {
                const getGuessYouLike =
                    deps.getGuessYouLike ?? readQqBridge("getGuessYouLike");
                const page = getGuessYouLike ? await safeCall(() => getGuessYouLike()) : null;
                raw = qqPageToSongs(page, limit);
                logger.logInfo("[shuffle-fm] QQ 默认猜你喜欢", {
                    platform,
                    count: raw.length,
                    bridgeMissing: !getGuessYouLike,
                    pageError: page?.error ?? null,
                    needLogin: page?.needLogin === true,
                });
            }
        } else if (platform === "tx") {
            /**
             * QQ 私人 FM：上游 `/user/personal-fm?page=` 每页 10 首（最多 100 页）。
             * 每次续批读 `source.page`、请求后自增，做到「一直往下推新歌」。
             * 到第 100 页后绕回第 1 页（个人 FM 会随听歌历史变化，不会完全重复）。
             */
            const fetchPage = deps.getQqPersonalFm ?? readQqBridge("getPersonalFm");
            const page = normalizeFmPage(source.page);
            const result = fetchPage ? await safeCall(() => fetchPage(page, requestLimit)) : null;
            raw = qqPageToSongs(result, requestLimit);
            source.page = page >= 100 ? 1 : page + 1;
        } else if (
            /**
             * 网易云**明确选了模式 / 场景**：走平台 `getPersonalFm`
             * （`weapi/v1/radio/get` + `mode`/`submode`）。
             *
             * ⚠️ 单独一支而不是和汽水 / 酷狗并在一起：网易云这一步**可能取不到歌**
             * （已登录但该档 0 首 / 接口临时失败），必须在这里就地回落到默认电台流，
             * 不能把空数组交给上层 —— 上层只会把它解释成「可能未登录」。
             */
            platform === "wy" && Boolean(source.mode || source.scene)
        ) {
            const getPersonalFm =
                deps.getPersonalFm ??
                ((p: SheetPlatform, opts?: { mode?: string; scene?: string | null; limit?: number }) =>
                    PlatformAdapter.getPersonalFm(p, opts));
            /**
             * 取数失败要**收敛在本分支内**（以前直接让异常冒到最外层 catch）：
             * 外层的 catch 只会返回空数组，既不回落默认电台，也不标记不可用 ——
             * 用户看到的就是「切了模式没歌，但也不知道为什么」。
             */
            let modeSongs: IRemoteSong[] = [];
            let modeError: string | null = null;
            try {
                modeSongs =
                    (await getPersonalFm("wy", {
                        ...(source.mode ? { mode: source.mode } : {}),
                        ...(source.scene ? { scene: source.scene } : {}),
                        limit: requestLimit,
                    })) ?? [];
            } catch (error) {
                modeError = error instanceof Error ? error.message : String(error);
                modeSongs = [];
            }
            logger.logInfo("[shuffle-fm] 网易云模式取数", {
                platform: "wy",
                mode: source.mode ?? null,
                scene: source.scene ?? null,
                limit: requestLimit,
                count: modeSongs.length,
                error: modeError,
            });
            raw = modeSongs;
            if (modeSongs.length === 0) {
                /**
                 * 已登录但这一档没给歌（或请求直接失败）：**回落到默认电台流**
                 * （账号聚合器的 `radio`，与「没选模式」时逐字同一个通道），
                 * 并记下这一档兑现不了 —— 下次打开菜单会把它隐藏，不再假装支持。
                 *
                 * 同时把**整个模式 / 场景组**标成不可用：真机（2026-12-01）出现
                 * 「切任何模式 / 场景都提示这一档没歌」时，逐项隐藏只会让用户
                 * 一个档一个档踩过去；整组收起 + 只保留「默认」才是诚实的呈现。
                 */
                markFmSelectionUnavailable("wy", source.mode, source.scene);
                markFmCatalogUnavailable("wy", modeError ? "mode-error" : "mode-empty");
                setShuffleFmSourceSelection(null, null);
                const fallback = await load({ kind: "radio", platform: "wy", limit: requestLimit });
                raw =
                    fallback && fallback.available && fallback.itemType === "song"
                        ? (fallback.items as IRemoteSong[])
                        : [];
                logger.logInfo("[shuffle-fm] 网易云模式回落默认电台", {
                    platform: "wy",
                    mode: source.mode ?? null,
                    scene: source.scene ?? null,
                    fallbackAvailable: fallback?.available === true,
                    fallbackItemType: fallback?.itemType ?? null,
                    fallbackCount: raw.length,
                });
                if (raw.length === 0) {
                    // 连默认电台都空：模式组更没有意义，保持隐藏（原因码区分开，便于排查）
                    markFmCatalogUnavailable("wy", "default-empty");
                }
            }
        } else if (platform === "kg" && Boolean(source.mode || source.scene)) {
            /**
             * 酷狗**明确选了私人 FM 模式**：走平台 `getPersonalFm`（`normal/small/peak`）。
             *
             * 场景能力已于 2026-12-01 整组移除（内容与分类不符），所以 `source.scene`
             * 只有在**旧配置残留**时才会出现：那时 `normalizeKgFmMode("SCENE")` 返回
             * `undefined` → 走普通私人 FM，不会发 `scene_music`。
             *
             * 与网易云同一口径：这一档**可能取不到歌**。空批次必须在本分支内收敛：
             * 记号（菜单下次不再展示）+ 回落到默认私人 FM。绝不把空数组交给上层 ——
             * controller 只会解释成「该平台暂时没有返回歌曲（可能未登录）」，而用户明明已登录。
             */
            const getPersonalFm =
                deps.getPersonalFm ??
                ((p: SheetPlatform, opts?: { mode?: string; scene?: string | null; limit?: number }) =>
                    PlatformAdapter.getPersonalFm(p, opts));
            let modeSongs: IRemoteSong[] = [];
            let modeError: string | null = null;
            try {
                modeSongs =
                    (await getPersonalFm("kg", {
                        ...(source.mode ? { mode: source.mode } : {}),
                        ...(source.scene ? { scene: source.scene } : {}),
                        limit: requestLimit,
                    })) ?? [];
            } catch (error) {
                modeError = error instanceof Error ? error.message : String(error);
                modeSongs = [];
            }
            logger.logInfo("[shuffle-fm] 酷狗模式 / 场景取数", {
                platform: "kg",
                mode: source.mode ?? null,
                scene: source.scene ?? null,
                limit: requestLimit,
                count: modeSongs.length,
                error: modeError,
            });
            raw = modeSongs;
            if (modeSongs.length === 0) {
                markFmSelectionUnavailable("kg", source.mode, source.scene);
                /**
                 * 中性提示：只说明「这一档没歌、已回到默认」，**不写未登录、不写平台坏了**。
                 * 由 UI 在换批完成后取走（`consumeFmFallbackNotice`），一次性消费。
                 */
                setFmFallbackNotice("kg", "这一档当前没有返回歌曲，已回到酷狗默认推荐");
                // 清掉选择：后续续批不该继续打已知空转的档（与网易云一致）
                setShuffleFmSourceSelection(null, null);
                /** 回落默认私人 FM（省略 mode / scene = 酷狗包内默认 `normal` 流） */
                let fallback: IRemoteSong[] = [];
                let fallbackError: string | null = null;
                try {
                    fallback = (await getPersonalFm("kg", { limit: requestLimit })) ?? [];
                } catch (error) {
                    fallbackError = error instanceof Error ? error.message : String(error);
                    fallback = [];
                }
                raw = fallback;
                logger.logInfo("[shuffle-fm] 酷狗模式回落默认私人 FM", {
                    platform: "kg",
                    mode: source.mode ?? null,
                    scene: source.scene ?? null,
                    fallbackCount: raw.length,
                    fallbackError,
                });
            }
        } else if (
            platform === "qishui" ||
            platform === "bodian" ||
            platform === "kg"
        ) {
            /** 平台自己的私人 FM（汽水 / 波点 / 酷狗的默认流；未选档时的主路径） */
            const getPersonalFm =
                deps.getPersonalFm ??
                ((p: SheetPlatform, opts?: { mode?: string; scene?: string | null; limit?: number }) =>
                    PlatformAdapter.getPersonalFm(p, opts));
            try {
                raw =
                    (await getPersonalFm(platform, {
                        ...(source.mode ? { mode: source.mode } : {}),
                        ...(source.scene ? { scene: source.scene } : {}),
                        limit: requestLimit,
                    })) ?? [];
            } catch (error) {
                logger.logInfo("[shuffle-fm] 平台私人 FM 请求失败", {
                    platform,
                    mode: source.mode ?? null,
                    scene: source.scene ?? null,
                    error: error instanceof Error ? error.message : String(error),
                });
                raw = [];
            }
            logger.logInfo("[shuffle-fm] 平台私人 FM 返回", {
                platform,
                mode: source.mode ?? null,
                scene: source.scene ?? null,
                count: raw.length,
            });
        } else {
            /** wy：账号聚合器的 radio 分类（`/v1/radio/get`，状态化连续电台） */
            const page = await load({
                kind: "radio",
                platform,
                limit: requestLimit,
            });
            // radio 分类固定是歌曲流；类型不符（异常页）时按空处理，不硬塞歌单
            raw =
                page && page.available && page.itemType === "song"
                    ? (page.items as IRemoteSong[])
                    : [];
            logger.logInfo("[shuffle-fm] 默认电台取数", {
                platform,
                available: page?.available === true,
                itemType: page?.itemType ?? null,
                count: raw.length,
                needLogin: page?.needLogin === true,
            });
            if (raw.length === 0) {
                // 默认电台都取不到歌：模式 / 场景不可能兑现，整组隐藏
                markFmCatalogUnavailable(platform, "default-empty");
            }
        }
    } catch (error) {
        /**
         * 兜底 catch（只剩「账号聚合器本身抛错」这类异常）。
         *
         * 以前这里静默吞掉，真机只能看到「没歌」。现在把平台 / 选择 / 错误写进日志 ——
         * 排查时能直接区分「接口失败」和「平台真的没数据」。
         */
        raw = [];
        logger.logInfo("[shuffle-fm] 取数异常（已按空处理）", {
            platform,
            mode: source?.mode ?? null,
            scene: source?.scene ?? null,
            channel,
            error: error instanceof Error ? error.message : String(error),
        });
    }

    const normalized = normalizeFmSongs(raw);
    const exclude = options.exclude ?? new Set<string>();
    const fresh = dedupeFmSongs(normalized, exclude, limit);
    if (fresh.length > 0 || normalized.length === 0) {
        return fresh;
    }

    /**
     * **安全阀**：平台确实回了歌，但整批都在当前队列里。
     *
     * 这个分支以前直接返回空数组，上层于是弹「该平台电台暂时没有返回歌曲（可能未登录）」，
     * 而平台明明给了数据 —— 用户看到的就是「已登录却说我没登录」。
     *
     * 宁可**重复**也要让队列继续（首批会把队列换成这一批，续批由 `appendMusicQueue`
     * 自己按 `platform+id` 去重），也比误报「没歌 / 未登录」好：
     * 网易云 `v1/radio/get` 每次只回 3 首，模式流更容易与队列重叠。
     */
    return dedupeFmSongs(normalized, new Set<string>(), limit);
}

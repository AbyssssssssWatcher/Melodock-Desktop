/**
 * @file renderer/core/folia/library-snapshot.ts
 * @description
 * 把 MeloDock 的曲库**喂给 Folia 的资料库页**。
 *
 * ## 链路
 *
 * ```
 * 歌单（music-sheet） + 歌曲（musicStore）
 *   → buildFoliaLibrarySnapshot()（本文件，纯聚合）
 *   → @main/folia/library
 *   → 主进程伪装成 Subsonic 服务器
 *   → Folia 的 `<webview src="...?melo=library">` 里的书库墙
 * ```
 *
 * ## 为什么播放要回传宿主
 *
 * Folia 书库里点一首歌，它自己的播放器会去拉 `getStreamUrl`。但 MeloDock 才是唯一
 * 的播放核心（歌词、音源、回响统计都在这边），让 Folia 自己播会出现两个播放器、
 * 两套进度。所以资料库页把「点播」打成 `POST /melo/play`，主进程转回主窗口，
 * 由 {@link setupFoliaHostCommands} 落到 `trackPlayer` —— 播放始终只有一个。
 *
 * ## 快照的 id 约定
 *
 * 歌曲 id 用 `s<n>`（本文件分配），专辑 id 用 `al:<歌单 id>`。歌单可能有几千首，
 * 所以聚合是**分页友好**的：一次 `/melo/library` 只推一份，`getAlbumList2` 的翻页
 * 由主进程在快照里切。
 */

import { getAllSheets, getSheetSongsForMerge } from "@renderer/core/music-sheet/frontend";
import trackPlayer from "@renderer/core/track-player";
import { PlayerState } from "@/common/constant";
import { requestFoliaBack, requestFoliaPanelClose } from "@renderer/core/folia/mode";
import { loadDailyShared, loadShuffleShared } from "@renderer/core/folia/shared-loaders";
import {
    joinWithinBudget,
    resolveVirtualSeedPlan,
    VIRTUAL_SEED_JOIN_BUDGET_MS,
    type IVirtualSeedPlan,
} from "@renderer/core/folia/virtual-playlist-plan";
import {
    createGenerationGuard,
    createPlaylistIdTracker,
    decideLibraryPublishRefresh,
} from "@renderer/core/folia/library-publish";
import { resolveFoliaPlayQueue } from "./play-queue";
import logger from "@shared/logger/renderer";

/** 单次推给 Folia 的歌曲上限（再多的歌单，书库墙也用不到这么多） */
const MAX_SONGS = 4000;

/** 一张虚拟歌单最多多少首（再多也没人从书库里翻） */
const VIRTUAL_PLAYLIST_SIZE = 60;

/** 主进程要求的歌单形状（与 `main/folia/subsonic.ts` 对齐） */
interface IFoliaLibraryPlaylist {
    id: string;
    name: string;
    cover?: string;
    songIds: string[];
}

/** 主进程要求的专辑形状（与 `main/folia/subsonic.ts` 对齐） */
interface IFoliaLibraryAlbum {
    id: string;
    name: string;
    artist: string;
    cover?: string;
    songIds: string[];
}

/** 主进程要求的歌曲形状 */
interface IFoliaLibrarySong {
    id: string;
    title: string;
    artist: string;
    album: string;
    albumId: string;
    duration: number;
    track: number;
}

/** 推给主进程的整份快照 */
interface IFoliaLibrarySnapshot {
    name: string;
    albums: IFoliaLibraryAlbum[];
    songs: IFoliaLibrarySong[];
    /** 只进「歌单」分区，不占封面墙（见 `main/folia/subsonic.ts` 的说明） */
    playlists: IFoliaLibraryPlaylist[];
}

/**
 * 歌曲 id → 原始歌曲对象。
 *
 * 播放回传时只带 id（Subsonic 协议里只有字符串），要还原成 `IMusic.IMusicItem`
 * 才能交给 `trackPlayer`，所以聚合时顺手存一份。
 */
const songPool = new Map<string, IMusic.IMusicItem>();

/**
 * 按旧版（Subsonic 快照）歌曲 id 取条目。
 *
 * 资料库改成在线 provider 之后，`s<n>` 这套 id 只出现在「网页没刷新、队列还是上一版」
 * 的情况下。留着它是为了那种跨版本队列不至于点了没反应。
 *
 * @param id 快照 id（`s<n>`）
 * @returns 歌曲；不在池里为 undefined
 */
export function getSnapshotSong(id: string): IMusic.IMusicItem | undefined {
    return songPool.get(id);
}

/** 空封面判定：dataURL 之外的空串 / 占位图都当没有 */
const pickCover = (
    sheet: IMusic.IDBMusicSheetItem,
    songs: IMusic.IMusicItem[],
): string | undefined => {
    const candidates = [sheet.customCover, sheet.artwork, songs[0]?.artwork];
    return candidates.find((item): item is string => typeof item === "string" && item.length > 8);
};

/** 虚拟歌单的候选数据（此时还没分配 Subsonic 歌曲 id） */
interface IVirtualPlaylistSeed {
    id: string;
    name: string;
    songs: IMusic.IMusicItem[];
}

/**
 * 给一个可能很慢的 Promise 加超时：超时 / 抛错都当「这一张没有」，不向上冒泡。
 *
 * 日推与刷歌都要打网络，慢的时候能拖十几秒。上界从 8 秒抬到
 * {@link VIRTUAL_PLAYLIST_TIMEOUT_MS}（30 秒）并做成可配置：8 秒在真机慢网下
 * 必然超时，而超时的代价是「这一张整场都不出现」（旧实现连结果都缓存住了）。
 *
 * **注意超时不是取消**：任务继续跑，落地后由 {@link joinWithinBudget} 的迟到回调
 * 触发补推 —— 慢数据只会晚到，不会被丢掉。
 *
 * @param task 取数任务
 * @param timeoutMs 超时毫秒
 * @param label 日志用的名字（`每日推荐` / `刷歌推荐`）
 * @returns 结果；超时或失败为 null
 */
function withTimeout<T>(task: Promise<T>, timeoutMs: number, label = "虚拟歌单"): Promise<T | null> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: T | null): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => {
            logger.logInfo(`[folia] ${label}取数超时（${timeoutMs}ms），先不放进这一份快照（完成后会补推）`);
            finish(null);
        }, timeoutMs);
        task.then(finish, (error: unknown) => {
            logger.logError(`[folia] ${label}取数失败`, error as Error);
            finish(null);
        });
    });
}

/**
 * 按 `platform@id` 去重（日推与刷歌候选会重叠）。
 *
 * @param songs 原始曲目
 * @returns 去重后的新数组
 */
function dedupeSongs(songs: IMusic.IMusicItem[]): IMusic.IMusicItem[] {
    const seen = new Set<string>();
    const result: IMusic.IMusicItem[] = [];
    for (const song of songs) {
        if (!song?.id) {
            continue;
        }
        const key = `${song.platform ?? ""}@${song.id}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        result.push(song);
    }
    return result;
}

/**
 * 取虚拟歌单的数据：每日推荐 + 刷歌推荐。
 *
 * 两者都来自 MeloDock 已有的推荐链路（`loadDailyShared` / `loadShuffleShared`），
 * 不新增任何平台接口。**走 shared-loaders 的合流版本**：同一个日推不会被
 * 「快照预推」与「provider daily（推荐页）」各打一轮（见 shared-loaders 的说明）。
 *
 * @param plan 取数预算（单项超时）
 * @returns 有数据的歌单（空的不返回）
 */
async function buildVirtualPlaylistSeeds(plan: IVirtualSeedPlan): Promise<IVirtualPlaylistSeed[]> {
    const [daily, shuffle] = await Promise.all([
        withTimeout(loadDailyShared(), plan.timeoutMs, "每日推荐"),
        withTimeout(loadShuffleShared(VIRTUAL_PLAYLIST_SIZE), plan.timeoutMs, "刷歌推荐"),
    ]);

    const seeds: IVirtualPlaylistSeed[] = [];
    const dailySongs = dedupeSongs(daily?.songs ?? []).slice(0, VIRTUAL_PLAYLIST_SIZE);
    if (dailySongs.length) {
        seeds.push({ id: "pl:daily", name: "每日推荐", songs: dailySongs });
    }
    const shuffleSongs = dedupeSongs(shuffle?.songs ?? []).slice(0, VIRTUAL_PLAYLIST_SIZE);
    if (shuffleSongs.length) {
        seeds.push({ id: "pl:shuffle", name: "刷歌推荐", songs: shuffleSongs });
    } else {
        // 刷歌候选池可能还没预热（刚启动时画像/池子是空的），这一张先不给。
        logger.logInfo("[folia] 刷歌候选为空，本次不生成「刷歌推荐」");
    }
    return seeds;
}

/**
 * 虚拟歌单取数的缓存。
 *
 * 进 Folia 模式时预推一次、点资料库时又推一次，两次间隔通常几秒 —— 每次都重打
 * 日推 / 刷歌的网络请求既慢又容易撞平台限流。同一份结果 60 秒内复用。
 *
 * ⚠️ **失败 / 超时的结果不进缓存**（旧实现把 `[]` 也缓存 60 秒，于是一次网络抖动
 * 就让「每日推荐 / 刷歌推荐」整分钟不出现，用户看到的是「这两张永远没有」）。
 */
const VIRTUAL_SEED_CACHE_TTL_MS = 60_000;

/** 缓存的取数 Promise（不是结果，避免并发时重复请求） */
let virtualSeedCache: { at: number; promise: Promise<IVirtualPlaylistSeed[]> } | null = null;

/**
 * 取虚拟歌单数据（带缓存）。
 *
 * @param plan 取数预算
 * @returns 歌单种子；失败返回空数组，不影响本地歌单
 */
function loadVirtualSeeds(plan: IVirtualSeedPlan): Promise<IVirtualPlaylistSeed[]> {
    const now = Date.now();
    if (virtualSeedCache && now - virtualSeedCache.at < VIRTUAL_SEED_CACHE_TTL_MS) {
        return virtualSeedCache.promise;
    }
    const promise = buildVirtualPlaylistSeeds(plan).catch((error: unknown) => {
        logger.logError("[folia] 虚拟歌单聚合失败", error as Error);
        return [];
    });
    virtualSeedCache = { at: now, promise };
    /**
     * 一张都没拿到（网络慢 / 超时）：把缓存清掉，让下一次推送重新尝试。
     * 成功时保留 60 秒，避免「进 F 一次、点资料库一次」打两轮平台请求。
     */
    void promise.then((seeds) => {
        if (seeds.length === 0 && virtualSeedCache?.promise === promise) {
            virtualSeedCache = null;
        }
    });
    return promise;
}

/**
 * 等待虚拟歌单的预算（{@link VIRTUAL_SEED_JOIN_BUDGET_MS}）。
 *
 * 导出是为了让单测能确认「快照不会为虚拟歌单停 8 秒」这条约束本身。
 */
export const VIRTUAL_SEED_WAIT_MS = VIRTUAL_SEED_JOIN_BUDGET_MS;

/** 上一次推送里「还在跑」的虚拟歌单 Promise（迟到补推的唯一入口） */
let pendingSeedPush: Promise<unknown> | null = null;

/**
 * 「迟到补推」的代次守卫。
 *
 * 两次快照聚合可能同时在跑（进 F 模式预推一次、点资料库再推一次），它们会各自
 * 给同一个虚拟歌单 Promise 挂 `onLate`。用代次守卫生成 token，只让**最新那次**
 * 聚合负责补推，避免同一个补推被推两遍。
 *
 * ⚠️ 它**不参与**「要不要通知 Folia 刷新」的判断 —— 那件事按「歌单 id 有没有新增」
 * 判定（见 `library-publish.ts` 的竞态说明）。把两件事绑在一起会出现「代数抑制了
 * 通知、结果一次都没通知」的静默失败。
 */
const latePublishGeneration = createGenerationGuard();

/** 歌单 id 记录器：只有出现「上次没推过的 id」才需要通知页面刷新 */
const publishedPlaylistIds = createPlaylistIdTracker();

/**
 * 聚合曲库。
 *
 * ## 虚拟歌单为什么不再「整体跳过」
 *
 * 旧实现 `await` 两个虚拟歌单到 8 秒，超时就永久丢弃这一项 —— 真机日志里
 * 资料库因此被拖到 8 秒，而且「每日推荐 / 刷歌推荐」整场不出现。
 *
 * 现在分两段：
 * 1. **只等 {@link VIRTUAL_SEED_JOIN_BUDGET_MS}（1.2 秒）** —— 等不到就先出一份
 *    「只有本地歌单」的快照，资料库立刻可看；
 * 2. 那两个慢任务继续跑，落地后由 {@link pushFoliaLibrary} 的迟到补推再推一次，
 *    把虚拟歌单补上。
 *
 * @param options 覆盖率参数（单测可注入极短预算）
 * @returns 快照；一张歌单都没读到时返回 null（主进程会保持空书架）
 */
export async function buildFoliaLibrarySnapshot(
    options: { plan?: Partial<IVirtualSeedPlan> } = {},
): Promise<IFoliaLibrarySnapshot | null> {
    const plan = resolveVirtualSeedPlan(options.plan);
    const sheets = getAllSheets();
    if (!sheets.length) {
        return null;
    }

    // 只带「有歌曲」的歌单：空歌单在书库墙上只会是一张空壳封面。
    const groups = await getSheetSongsForMerge(sheets.map((sheet) => sheet.id));
    const groupBySheet = new Map(groups.map((group) => [group.sheetId, group.songs]));

    songPool.clear();
    // 日推 / 刷歌要打网络，先并行跑起来，等本地歌单聚合完再按预算等，别串行等两遍。
    const virtualSeedsTask = loadVirtualSeeds(plan);
    let virtualSeeds: IVirtualPlaylistSeed[] = [];
    let seedsPending = false;
    const albums: IFoliaLibraryAlbum[] = [];
    const songs: IFoliaLibrarySong[] = [];
    let sequence = 0;

    for (const sheet of sheets) {
        const sheetSongs = (groupBySheet.get(sheet.id) ?? []).filter(
            (song) => song && song.id && (song.title || song.artist),
        );
        if (!sheetSongs.length) {
            continue;
        }

        const albumId = `al:${sheet.id}`;
        const albumSongIds: string[] = [];

        for (const song of sheetSongs) {
            if (sequence >= MAX_SONGS) {
                break;
            }
            const id = `s${sequence++}`;
            songPool.set(id, song);
            albumSongIds.push(id);
            songs.push({
                id,
                title: song.title || "未知歌曲",
                artist: song.artist || "未知歌手",
                album: sheet.title || "未命名歌单",
                albumId,
                duration: Math.max(0, Math.round(Number(song.duration) || 0)),
                track: albumSongIds.length,
            });
        }

        albums.push({
            id: albumId,
            name: sheet.title || "未命名歌单",
            artist: "MeloDock",
            cover: pickCover(sheet, sheetSongs),
            songIds: albumSongIds,
        });

        if (sequence >= MAX_SONGS) {
            logger.logInfo(`[folia] 曲库快照达到 ${MAX_SONGS} 首上限，其余歌单未纳入资料库`);
            break;
        }
    }

    // 虚拟歌单排在 MeloDock 歌单之后编号：预算不够时先少给虚拟歌单（本地歌单优先）。
    //
    // 这里**只等很短的一小段**（合流预算）：等不到就先出「只有本地歌单」的快照，
    // 慢任务继续在后台跑，落地后由 pushFoliaLibrary 补推（见函数头注释）。
    pendingSeedPush = null;
    const token = latePublishGeneration.next();
    const joined = await joinWithinBudget(virtualSeedsTask, plan.joinBudgetMs, {
        onLate: (seeds) => {
            /**
             * ⚠️ 这里**只判「要不要重复推」**，不判「要不要通知」。
             *
             * 「通知」交给 `pushFoliaLibrary` 按「歌单 id 有没有新增」决定
             * （见 `library-publish.ts` 的竞态说明）。之前把两者绑在一起，
             * 导致「gen2 在预算内拿到虚拟歌单、gen1 的 onLate 被代数标记抑制」时
             * **一次通知都没发**，用户眼前的书库仍只有本地歌单。
             */
            if (!latePublishGeneration.isCurrent(token)) {
                /** 已经有更新的一次聚合接手补推了，这次不再重复推 */
                return;
            }
            if (!seeds || seeds.length === 0) {
                return;
            }
            logger.logInfo(`[folia] 虚拟歌单迟到，补推曲库快照：${seeds.length} 张`);
            void pushFoliaLibrary();
        },
    });
    virtualSeeds = joined.value ?? [];
    seedsPending = joined.pending;
    if (seedsPending) {
        logger.logInfo(
            `[folia] 虚拟歌单未在 ${plan.joinBudgetMs}ms 内就绪，先推本地歌单（完成后补推）`,
        );
        pendingSeedPush = virtualSeedsTask;
    }

    const playlists: IFoliaLibraryPlaylist[] = [];
    for (const seed of virtualSeeds) {
        const songIds: string[] = [];
        for (const song of seed.songs) {
            if (sequence >= MAX_SONGS) {
                break;
            }
            const id = `s${sequence++}`;
            songPool.set(id, song);
            songIds.push(id);
            songs.push({
                id,
                title: song.title || "未知歌曲",
                artist: song.artist || "未知歌手",
                album: seed.name,
                albumId: seed.id,
                duration: Math.max(0, Math.round(Number(song.duration) || 0)),
                track: songIds.length,
            });
        }
        if (!songIds.length) {
            continue;
        }
        playlists.push({
            id: seed.id,
            name: seed.name,
            cover: seed.songs.find(
                (song): song is IMusic.IMusicItem & { artwork: string } =>
                    typeof song.artwork === "string" && song.artwork.length > 8,
            )?.artwork,
            songIds,
        });
    }

    return { name: "MeloDock", albums, songs, playlists };
}

/**
 * 推送选项。
 */
export interface IFoliaLibraryPushOptions {
    /** 取数预算覆盖（单测注入极短值） */
    plan?: Partial<IVirtualSeedPlan>;
    /**
     * **强制**通知资料库页刷新（默认不需要；默认判据是「歌单 id 有没有新增」）。
     *
     * 默认自动判定：`setLibrary()` 只换主进程里的快照，页面并不知道；Folia 的资料库
     * 只在「打开 / 点刷新」时请求 `/rest/*`。所以只要这一份快照里出现了**上次没推过的
     * 歌单 id**（本地 5 张 → 加上日推 / 刷歌的 7 张），就必须让页面重取一次。
     * 反过来，内容没变时不通知 —— 否则会和 Folia 自己点刷新时的重取叠在一起抖动。
     *
     * 判据与竞态的详细说明见 `library-publish.ts` 顶部。
     */
    refreshFolia?: boolean;
}

/**
 * 聚合并推送曲库快照（打开资料库前调用）。
 *
 * @param options 推送选项
 * @returns 是否推成功
 */
export async function pushFoliaLibrary(
    options: IFoliaLibraryPushOptions = {},
): Promise<boolean> {
    try {
        const snapshot = await buildFoliaLibrarySnapshot({ plan: options.plan });
        /**
         * 「要不要通知 Folia 刷新」由**歌单 id 集合的差**决定，与「这份快照是哪一代聚合
         * 产出的」无关 —— 后者会让「gen2 预算内拿到虚拟歌单、gen1 的 onLate 被抑制」
         * 这种情况下一次都不通知（见 `library-publish.ts` 顶部的时序）。
         */
        const decision = decideLibraryPublishRefresh({
            snapshot,
            tracker: publishedPlaylistIds,
            forceRefresh: options.refreshFolia === true,
        });
        window["@main/folia"]?.setLibrary?.(snapshot, {
            refreshFolia: decision.refresh,
        });
        logger.logInfo(
            `[folia] 曲库快照已推送：${snapshot?.albums.length ?? 0} 张歌单 / ${snapshot?.songs.length ?? 0} 首歌`
            + (pendingSeedPush ? "（虚拟歌单稍后补推）" : "")
            + (decision.newPlaylistIds.length
                ? `（新增 ${decision.newPlaylistIds.length} 张，已通知资料库刷新）`
                : ""),
        );
        return Boolean(snapshot);
    } catch (error) {
        logger.logError("[folia] 曲库快照聚合失败", error as Error);
        return false;
    }
}

/**
 * 把 Folia 资料库的播放动作接到 MeloDock 的播放器上。
 *
 * 挂在主窗口常驻桥里（和快照推送同处），只订阅一次。
 *
 * @returns 取消订阅
 */
export function setupFoliaHostCommands(): () => void {
    const bridge = window["@main/folia"];
    if (!bridge?.onHostCommand) {
        return () => undefined;
    }

    return bridge.onHostCommand((raw) => {
        if (!raw || typeof raw !== "object") {
            return;
        }
        const command = raw as { type?: string; ids?: unknown; index?: unknown; value?: unknown };

        if (command.type === "play") {
            const ids = Array.isArray(command.ids) ? command.ids.map(String) : [];
            if (!ids.length) {
                return;
            }
            const rawIndex = Number(command.index);
            const index = Number.isFinite(rawIndex) ? Math.max(0, Math.trunc(rawIndex)) : 0;
            /**
             * 解析放在异步里做：`tx::<songmid>` 的元数据在**主进程**的 QQ 歌曲池，
             * 本地歌单的条目在渲染层的 provider 池 —— 两边都要问一遍才拼得出队列
             * （见 `core/folia/play-queue.ts`）。
             *
             * 队列里解析不出来的条目是 `null`，必须**过滤掉再按下标取值**：直接用原下标
             * 会在缺歌的队列里点到错的那首。
             */
            void resolveFoliaPlayQueue(ids).then((items) => {
                const wanted = items[index] ?? null;
                const queue = items.filter((item): item is IMusic.IMusicItem => Boolean(item));
                if (!wanted || !queue.length) {
                    logger.logInfo("[folia] 资料库点播的歌解析不出来（队列已变或元数据缺失），忽略");
                    return;
                }
                void trackPlayer.playMusicWithReplaceQueue(queue, wanted, { source: "folia" });
            });
            return;
        }

        if (command.type === "toggle") {
            if (trackPlayer.playerState === PlayerState.Playing) {
                trackPlayer.pause("folia_command");
            } else {
                trackPlayer.resume();
            }
            return;
        }

        if (command.type === "next") {
            trackPlayer.skipToNext("folia_command");
            return;
        }

        if (command.type === "prev") {
            trackPlayer.skipToPrev("folia_command");
            return;
        }

        if (command.type === "seek") {
            // Folia 的进度条只报秒数；`seekTo` 自己会夹到当前曲目时长内。
            const seconds = Number(command.value);
            if (!Number.isFinite(seconds) || seconds < 0) {
                return;
            }
            trackPlayer.seekTo(seconds);
            return;
        }

        if (command.type === "volume") {
            /**
             * A2：F 播放页的音量滑块落到**真实播放器**。
             *
             * 链路：`/melo/command {name:"volume"}` → 主进程 `FoliaHostCommand` → 这里
             * `trackPlayer.setVolume()` → `audioController` 写 `audio.volume` →
             * `onvolumechange` 更新 `currentVolumeStore` → `snapshot-bridge` 的
             * `useVolume()` 把值放进快照 → 主进程广播 `Volume` → F `applyHostVolume()`
             * 同步显示值。值域 0..1 与 `HTMLAudioElement.volume` 一致。
             */
            const volume = Number(command.value);
            if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
                return;
            }
            trackPlayer.setVolume(volume);
            return;
        }

        if (command.type === "close-panel") {
            // 大棚里点了关闭：外面那块 webview 由 mode-view 收掉。
            requestFoliaPanelClose();
            return;
        }

        /**
         * 添加到歌单：弹出 MeloDock 自己的「添加到歌单」弹窗，把当前播放这首喂进去。
         *
         * `showModal` 属于组件层（core 不依赖 components 是这套仓库的既有分层），
         * 所以按需动态 import —— 只在用户真的点这个按钮时加载，页面首屏不受影响。
         *
         * ♥️ 喜欢**不走这里**：它的按钮要显示实心 / 空心，必须拿到写库后的状态，
         * 所以走 `provider-source.ts` 的 `toggleFavorite` / `favoriteState` 请求-回答通道。
         */
        if (command.type === "add-to-sheet") {
            const song = trackPlayer.currentMusic;
            if (!song) {
                return;
            }
            void import("@renderer/components/Modal").then(({ showModal }) => {
                showModal("AddMusicToSheet", { musicItems: song });
            }).catch((error) => {
                logger.logError("[folia] 打开「添加到歌单」弹窗失败", error as Error);
            });
            return;
        }

        if (command.type === "melo-back" || command.type === "back-to-md") {
            /**
             * Folia 页面里的右键手势（兄弟文件 `index.html` 里绑的）与旧产物的
             * `back-to-md`：都转成「F 内部返回」。
             *
             * 用户 2026-11-18 定义：右键 = 左上角返回，只在 F 内部循环（书库分页 → 播放页、
             * 播放页 → 书库、详情 → 书库）；**不再**退出 F。退出只有宿主右上角那颗按钮。
             * 具体规则在 Folia 的 `src/melo/back.ts`，这里只让 `mode-view` 对当前 webview
             * 执行 `window.__meloBack()`。
             */
            requestFoliaBack();
        }
    });
}

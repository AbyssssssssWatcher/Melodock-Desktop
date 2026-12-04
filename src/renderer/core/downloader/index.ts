import {
    getMediaPrimaryKey,
    isSameMedia,
    setInternalData,
} from "@/common/media-util";
import * as Comlink from "comlink";
import { DownloadState, localPluginName } from "@/common/constant";
import {
    addDownloadedMusicToList,
    isDownloaded,
    removeDownloadedMusic,
    setupDownloadedMusicList,
    useDownloaded,
    useDownloadedMusicList,
} from "./downloaded-sheet";
import { getGlobalContext } from "@/shared/global-context/renderer";
import Store from "@/common/store";
import { useEffect, useState } from "react";
import { DownloadEvts, ee } from "./ee";
import AppConfig from "@shared/app-config/renderer";
import { MediaSourceService } from "@renderer/core/media-source/singleton";
import { fsUtil } from "@shared/utils/renderer";
import throttle from "lodash.throttle";
import {
    createDownloadTaskQueue,
    type IDownloadTask,
} from "./task-queue";
import { resolveDownloadQualityPlan } from "./quality-plan";

export type { IDownloadTask, DownloadTaskState } from "./task-queue";
/** 档位换算的纯函数 / 常量对外暴露，设置页与单测都从这里拿 */
export { resolveDownloadQualityPlan } from "./quality-plan";
export type { IDownloadQualityPlan, TQualityFallback } from "./quality-plan";
export { AUTO_QUALITY, DOWNLOAD_QUALITY_CHOICES, QUALITY_TIERS } from "./quality-plan";

export interface IDownloadStatus {
    state: DownloadState;
    downloaded?: number;
    total?: number;
    msg?: string;
}

const downloadingMusicStore = new Store<Array<IMusic.IMusicItem>>([]);
/**
 * 下载任务快照（供下载页渲染行状态与操作按钮）。
 *
 * 与 `downloadingMusicStore` 的分工：那个只给「有没有这条任务」用（老调用方），
 * 这个带上状态 / 进度，新 UI 用它。两者都由 `handleQueueChange` 统一刷新，
 * 不会出现「列表里有、状态里没有」的错位。
 */
const downloadTaskStore = new Store<Array<IDownloadTask<IMusic.IMusicItem>>>([]);
const downloadingProgress = new Map<string, IDownloadStatus>();

/** 每个任务上一次广播出去的状态，用来抑制重复的 ee 事件 */
const lastEmittedState = new Map<string, DownloadState>();

/** 正在跑的任务 → 让它挂起的 Promise 立即结算（中止时用） */
const pendingResolvers = new Map<string, () => void>();

/**
 * 每条任务的「取消代次」。
 *
 * 为什么需要它：`runDownloadTask` 在真正调用 worker 之前，要先走一遍
 * `MediaSourceService.fetch`（多音源 → 降档 → 跨平台兜底 → 流探测），这一段可能耗时数秒。
 * 如果用户在这期间点了暂停，`abortDownloadTask` 去 worker 里 `cancelDownload` 会**找不到任务**
 * （worker 还没开始），于是什么也没发生；等取址回来，worker 照样开下 —— 用户看到的就是
 * 「点了暂停还在下」。
 *
 * 所以取消意图必须提前记下来，真正启动 worker 之前再比对一次。
 *
 * 为什么不能只用一个 `Set<string>` 记「这个 key 被取消过」：
 * 用户「暂停 → 马上继续」时，新一代任务会立刻开跑并清掉标记，而**上一代的取址还在飞**，
 * 等它回来时标记已经被清掉，于是它照样启动 worker —— 结果同一个文件被两条流同时写，
 * 落盘是坏的，而且先完成的那条还会去写 sidecar / 标记已下载。
 * 换代次之后，每一代只认自己出发时的那个数字，晚到的旧一代自然会被拦下。
 */
const cancelEpoch = new Map<string, number>();

/** 读某条任务当前的取消代次 */
function getCancelEpoch(key: string): number {
    return cancelEpoch.get(key) ?? 0;
}

type ProxyMarkedFunction<T extends (...args: any) => void> = T &
  Comlink.ProxyMarked;

type IOnStateChangeFunc = (data: IDownloadStatus) => void;

interface IDownloaderWorker {
    downloadFile: (
        mediaSource: IMusic.IMusicSource,
        filePath: string,
        onStateChange: ProxyMarkedFunction<IOnStateChangeFunc>,
        taskId?: string,
    ) => Promise<void>;
    /**
     * 中止一个正在传输的任务。
     *
     * worker 侧会 abort 掉 fetch、停掉读循环、**删掉半截文件**，
     * 并且不再发 DONE —— 所以主线程必须自己把状态改掉（见 `pauseTask` / `cancelTask`）。
     */
    cancelDownload: (taskId: string) => Promise<boolean>;
}

let downloaderWorker: IDownloaderWorker;

async function setupDownloader() {
    setupDownloaderWorker();
    setupDownloadedMusicList();
}

function setupDownloaderWorker() {
    // 初始化worker
    const downloaderWorkerPath = getGlobalContext().workersPath.downloader;
    if (downloaderWorkerPath) {
        const worker = new Worker(downloaderWorkerPath);
        downloaderWorker = Comlink.wrap(worker);
    }
    setDownloadingConcurrency(AppConfig.getConfig("download.concurrency"));
}

const concurrencyLimit = 20;

/* -------------------------------------------------------------------------- */
/*                              调度内核接线                                    */
/* -------------------------------------------------------------------------- */

/**
 * 把任务状态映射成老的 `IDownloadStatus`。
 *
 * `useDownloadStatus`（MusicList / MusicBar 都在用）只认 `DownloadState`，
 * 所以这里做一层翻译，保证「暂停 / 取消」也能被那些地方正确显示。
 *
 * @param task 任务快照
 */
function toDownloadStatus(task: IDownloadTask<IMusic.IMusicItem>): IDownloadStatus {
    switch (task.state) {
        case "waiting":
            return { state: DownloadState.WAITING };
        case "downloading":
            return {
                state: DownloadState.DOWNLOADING,
                downloaded: task.downloaded ?? 0,
                total: task.total ?? 0,
            };
        case "paused":
            return { state: DownloadState.PAUSED };
        case "cancelled":
            return { state: DownloadState.CANCELLED };
        case "error":
            return { state: DownloadState.ERROR, msg: task.msg };
        default:
            return { state: DownloadState.NONE };
    }
}

/**
 * 任务表变化 → 同步到三个下游：任务快照 store、老的「下载中列表」store、逐曲状态。
 *
 * 这里刻意**只做一次节流**：进度回调来自 worker（已 64ms 节流），
 * 但 React 侧每 64ms 重渲染整张表仍然浪费，合并到 200ms 足够肉眼流畅。
 */
const handleQueueChange = throttle(
    (snapshot: Array<IDownloadTask<IMusic.IMusicItem>>) => {
        downloadTaskStore.setValue(snapshot.map((task) => ({ ...task })));

        const musicItems = snapshot.map((task) => task.payload);
        const currentItems = downloadingMusicStore.getValue() ?? [];
        const sameList =
            currentItems.length === musicItems.length &&
            currentItems.every((item, index) => isSameMedia(item, musicItems[index]));
        if (!sameList) {
            downloadingMusicStore.setValue(musicItems);
        }

        for (const task of snapshot) {
            const status = toDownloadStatus(task);
            downloadingProgress.set(task.key, status);

            const previous = lastEmittedState.get(task.key);
            // 状态迁移立刻广播；进度变化也广播（`useDownloadStatus` 靠它刷新数字）
            if (previous !== status.state || status.state === DownloadState.DOWNLOADING) {
                lastEmittedState.set(task.key, status.state);
                ee.emit(DownloadEvts.DownloadStatusUpdated, task.payload, status);
            }
        }

        // 已经不在表里的（完成 / 删除）：清掉逐曲状态并广播一次 NONE
        for (const key of [...lastEmittedState.keys()]) {
            if (snapshot.some((task) => task.key === key)) {
                continue;
            }
            lastEmittedState.delete(key);
            downloadingProgress.delete(key);
        }
    },
    200,
    { leading: true, trailing: true },
);

const taskQueue = createDownloadTaskQueue<IMusic.IMusicItem>({
    run: (task, ctx) => runDownloadTask(task, ctx.onProgress),
    abort: (key) => abortDownloadTask(key),
    onChange: (snapshot) => handleQueueChange(snapshot),
    concurrency: 5,
    onError: (message, error) => {
        // 下载失败不弹窗打断用户：状态列会显示原因，这里只留日志
        console.warn("[downloader]", message, error);
    },
});

/**
 * 中止一个任务：先让 worker 真的掐断传输，再把挂起的 Promise 结算掉。
 *
 * 只做前者会留下一个永远 pending 的 Promise（`runDownloadTask` 在等 DONE/ERROR，
 * 而中止后 worker 两个都不发），那个 Promise 会一直占着内存。
 *
 * @param key 任务键
 */
function abortDownloadTask(key: string): void {
    // 记下取消意图（代次 +1）：取址阶段（worker 还没开始）也能被拦下
    cancelEpoch.set(key, getCancelEpoch(key) + 1);
    try {
        void downloaderWorker?.cancelDownload?.(key);
    } catch {
        // worker 还没就绪时忽略：任务本来也没跑起来
    }
    const resolver = pendingResolvers.get(key);
    pendingResolvers.delete(key);
    resolver?.();
}

function setDownloadingConcurrency(concurrency: number) {
    if (isNaN(concurrency)) {
        return;
    }
    taskQueue.setConcurrency(
        Math.min(concurrency < 1 ? 1 : concurrency, concurrencyLimit),
    );
}

/* -------------------------------------------------------------------------- */
/*                                 对外 API                                    */
/* -------------------------------------------------------------------------- */

/**
 * 加入下载队列。
 *
 * 过滤掉已下载的与本地音乐；已在队列里的（且不是 已取消/失败）由调度内核去重，
 * 所以重复点「下载」不会产生第二条任务。
 *
 * @param musicItems 单曲或列表
 */
async function startDownload(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
) {
    if (!downloaderWorker) {
        setupDownloaderWorker();
    }

    const _musicItems = Array.isArray(musicItems) ? musicItems : [musicItems];
    const validMusicItems = _musicItems.filter(
        (it) => !isDownloaded(it) && it.platform !== localPluginName,
    );

    if (!validMusicItems.length) {
        return;
    }

    taskQueue.add(
        validMusicItems.map((it) => ({
            key: getMediaPrimaryKey(it),
            payload: it,
        })),
    );
}

/**
 * 单个任务的执行体（由调度内核调用）。
 *
 * 注意它**必须等到真正结束才 resolve**：调度内核靠 resolve/reject 记账并发数。
 * 被暂停/取消时由 `abortDownloadTask` 主动结算（此时内核已换代，会丢弃这次结算）。
 *
 * @param task 任务
 * @param onProgress 进度上报
 */
async function runDownloadTask(
    task: IDownloadTask<IMusic.IMusicItem>,
    onProgress: (downloaded?: number, total?: number) => void,
): Promise<void> {
    if (!downloaderWorker) {
        setupDownloaderWorker();
    }

    const musicItem = task.payload;
    const fileName = `${musicItem.title}-${musicItem.artist}`.replace(
        /[/|\\?*"<>:]/g,
        "_",
    );

    // 记下这一代出发时的取消代次：取址回来时若已被「暂停/取消」，就不再启动 worker
    const runEpoch = getCancelEpoch(task.key);

    await new Promise<void>((resolve, reject) => {
        /**
         * 兜底：同一条任务开始新一袋之前，先把上一代可能残留的 resolve 结算掉。
         *
         * 正常路径下 `abortDownloadTask` 已经「取走 + 结算」，不会残留；
         * 但 `pendingResolvers` 是 `Map<key, resolve>`，一旦哪条路径没有走到 abort
         * （比如以后把 abort 改成异步、或新增了别的中止入口），旧的那个
         * `runDownloadTask` 里的 Promise 就永远不会结算，闭包（musicItem、downloadPath）
         * 会一直挂着。多这一行成本为零，旧一代的结算本来就会被调度内核按
         * `generation` 丢弃，所以直接 resolve 是安全的。
         */
        pendingResolvers.get(task.key)?.();
        pendingResolvers.set(task.key, resolve);

        void downloadMusicImpl(
            musicItem,
            fileName,
            (stateData) => {
                onProgress(stateData.downloaded, stateData.total);
                if (stateData.state === DownloadState.DONE) {
                    /**
                     * 终止态必须**自己广播一次**。
                     *
                     * `handleQueueChange` 只广播「还在表里」的任务，而完成的任务会立刻
                     * 从表里移除，于是 `useDownloadStatus`（MusicList / MusicBar 都在用）
                     * 会永远停在上一次 `DOWNLOADING`，界面上出现「下完了还在转圈」。
                     */
                    lastEmittedState.set(task.key, DownloadState.DONE);
                    downloadingProgress.delete(task.key);
                    ee.emit(DownloadEvts.DownloadStatusUpdated, musicItem, {
                        state: DownloadState.DONE,
                    });
                    pendingResolvers.delete(task.key);
                    resolve();
                } else if (stateData.state === DownloadState.ERROR) {
                    lastEmittedState.set(task.key, DownloadState.ERROR);
                    ee.emit(DownloadEvts.DownloadStatusUpdated, musicItem, {
                        state: DownloadState.ERROR,
                        msg: stateData.msg,
                    });
                    pendingResolvers.delete(task.key);
                    reject(new Error(stateData.msg ?? "下载失败"));
                }
            },
            task.key,
            runEpoch,
        ).catch((error) => {
            pendingResolvers.delete(task.key);
            reject(error);
        });
    });
}

async function downloadMusicImpl(
    musicItem: IMusic.IMusicItem,
    fileName: string,
    onStateChange: IOnStateChangeFunc,
    taskKey?: string,
    runEpoch?: number,
) {
    /**
     * 档位意图 → 请求计划。
     *
     * 规则与单测都收敛在 `resolveDownloadQualityPlan` 里（纯函数）：
     * - 「自动」（默认）：起始最高档 `super`；
     * - 显式档位：起始就是用户选的那一档。
     * 降档策略两边共用播放的那一份（下载页不再有自己的「取不到时」）。
     */
    const plan = resolveDownloadQualityPlan({
        defaultQuality: AppConfig.getConfig("download.defaultQuality"),
        playWhenQualityMissing: AppConfig.getConfig("playMusic.whenQualityMissing"),
    });
    // 走统一取源服务：多音源 → 降档 → 跨平台兜底 → 流探测，全部在服务层完成。
    // 服务层内部已按档位阶梯降过档，这里不再逐档调插件，也不再自己算降档顺序。
    let mediaSource: IPlugin.IMediaSourceResult | null = null;
    let realQuality: IMusic.IQualityKey = plan.startQuality;
    try {
        // 下载器要的是 http 原始地址：命中播放缓存会返回 `melodock-cache://`，
        // 那是带 16 字节魔数的私有容器，落盘只会得到一个别人打不开的坏文件。
        const fetched = await MediaSourceService.fetch(musicItem, plan.startQuality, {
            skipPlaybackCache: true,
        });
        mediaSource = fetched?.mediaSource ?? null;
        realQuality = fetched?.quality ?? plan.startQuality;
    } catch {
        mediaSource = null;
    }

    try {
        if (mediaSource?.url) {
            const ext = mediaSource.url.match(/.*\/.+\.([^./?#]+)/)?.[1] ?? "mp3";
            const downloadBasePath =
        AppConfig.getConfig("download.path") ??
        getGlobalContext().appPath.downloads;
            const downloadPath = window.path.resolve(
                downloadBasePath,
                `./${fileName}.${ext}`,
            );
            /**
             * 取址可能耗时数秒，这期间用户完全可能已经点了暂停/取消。
             *
             * 比的是**出发时**记下的代次：只要中途被 abort 过一次，代次就变了，
             * 这一代（可能已经是「上一代」了）必须放弃启动 worker。
             * 相比「查一个布尔标记」的写法，这里天然挡住了「暂停后马上继续」的场景 ——
             * 新一代会带着新代次正常开跑，而晚到的旧一代不会再去写同一个文件。
             */
            if (taskKey && runEpoch !== undefined && runEpoch !== getCancelEpoch(taskKey)) {
                return;
            }
            downloaderWorker.downloadFile(
                mediaSource,
                downloadPath,
                Comlink.proxy((dataState) => {
                    onStateChange(dataState);
                    if (dataState.state === DownloadState.DONE) {
                        addDownloadedMusicToList(
                            setInternalData<IMusic.IMusicItemInternalData>(
                                musicItem as any,
                                "downloadData",
                                {
                                    path: downloadPath,
                                    quality: realQuality,
                                },
                                true,
                            ) as IMusic.IMusicItem,
                        );
                        // 把下载当时的完整元数据写到音频文件旁，供本地音乐扫描器
                        // （含应用重启后的重新扫描）读取。纯音频流没有 ID3 标签，
                        // 只靠文件名会丢掉封面 / 歌手 / 专辑 / 歌词。
                        const sidecarPath = `${downloadPath}.melodock.json`;
                        const sidecarData = JSON.stringify(
                            {
                                title: musicItem.title,
                                artist: musicItem.artist,
                                album: musicItem.album,
                                artwork: musicItem.artwork,
                                duration: musicItem.duration,
                                rawLrc: musicItem.rawLrc,
                                platform: musicItem.platform,
                                id: musicItem.id,
                            },
                            null,
                            2,
                        );
                        try {
                            const writePromise = fsUtil.writeFile(
                                sidecarPath,
                                sidecarData,
                                "utf8",
                            );
                            writePromise.catch(() => {
                                // sidecar 写入失败不影响下载成功状态
                            });
                        } catch {
                            // sidecar 写入失败不影响下载成功状态
                        }
                    }
                }),
                taskKey,
            );
        } else {
            throw new Error("Invalid Source");
        }
    } catch (e) {
        onStateChange({
            state: DownloadState.ERROR,
            msg: e?.message,
        });
    }
}

function useDownloadStatus(musicItem: IMusic.IMusicItem) {
    const [downloadStatus, setDownloadStatus] = useState<IDownloadStatus | null>(
        null,
    );

    useEffect(() => {
        setDownloadStatus(
            downloadingProgress.get(getMediaPrimaryKey(musicItem)) || null,
        );

        const updateFn = (mi: IMusic.IMusicItem, stateData: IDownloadStatus) => {
            if (isSameMedia(mi, musicItem)) {
                setDownloadStatus(stateData);
            }
        };

        ee.on(DownloadEvts.DownloadStatusUpdated, updateFn);

        return () => {
            ee.off(DownloadEvts.DownloadStatusUpdated, updateFn);
        };
    }, [musicItem]);

    return downloadStatus;
}

// 下载状态
function useDownloadState(musicItem: IMusic.IMusicItem) {
    const musicStatus = useDownloadStatus(musicItem);
    const downloaded = useDownloaded(musicItem);

    const state = musicStatus?.state;

    /**
     * `PAUSED` / `CANCELLED` 是**任务级**状态，不属于「这首歌现在是什么下载状态」。
     *
     * 为什么必须在**这里**归一，而不是去改 `MusicDownloaded`：
     * `MusicDownloaded` 是歌单 / 专辑 / 搜索结果行里那个小图标，它只关心
     * 「这首歌是不是在下载 / 下好了」，而 `useDownloadState` 是它唯一的数据源。
     * 它的判定是「非 NONE 且非 ERROR → `rolling-1s`」，所以一旦把 `PAUSED` 透出去，
     * 用户暂停一首歌之后，那行图标会**永远转圈**，看上去像卡死。
     * 任务级状态只该在下载页出现（那里读 `useDownloadingTasks()` 的任务快照，
     * 仍然正常显示「已暂停 / 已取消」）。
     *
     * 顺序很重要：**先看有没有下载记录**（`downloaded` → `DONE`），
     * 再回落 `NONE`。写反了会让「已经下好的歌」在暂停状态下一瞬间变回「没下过」。
     */
    if (state === DownloadState.PAUSED || state === DownloadState.CANCELLED) {
        return downloaded ? DownloadState.DONE : DownloadState.NONE;
    }

    return state || (downloaded ? DownloadState.DONE : DownloadState.NONE);
}

/* -------------------------------------------------------------------------- */
/*                         任务控制（下载页用）                                  */
/* -------------------------------------------------------------------------- */

/** 暂停单个任务（下载中的会被真正中止，不是只改个显示） */
function pauseTask(key: string): void {
    taskQueue.pause(key);
}

/** 继续单个任务（已暂停 / 已取消 / 失败都能重来） */
function resumeTask(key: string): void {
    taskQueue.resume(key);
}

/** 取消单个任务：中止但保留行，可再「继续」 */
function cancelTask(key: string): void {
    taskQueue.cancel(key);
}

/** 删除单个任务：中止并从列表移除 */
function removeTask(key: string): void {
    taskQueue.remove(key);
}

function pauseAllTasks(): void {
    taskQueue.pauseAll();
}

function resumeAllTasks(): void {
    taskQueue.resumeAll();
}

function cancelAllTasks(): void {
    taskQueue.cancelAll();
}

function removeAllTasks(): void {
    taskQueue.removeAll();
}

const Downloader = {
    setupDownloader,
    startDownload,
    useDownloadStatus,
    useDownloadingMusicList: downloadingMusicStore.useValue,
    /** 下载任务（带状态 / 进度），下载页用 */
    useDownloadingTasks: downloadTaskStore.useValue,
    useDownloaded,
    isDownloaded,
    useDownloadedMusicList,
    removeDownloadedMusic,
    setDownloadingConcurrency,
    useDownloadState,
    pauseTask,
    resumeTask,
    cancelTask,
    removeTask,
    pauseAllTasks,
    resumeAllTasks,
    cancelAllTasks,
    removeAllTasks,
};
export default Downloader;

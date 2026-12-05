import { localPluginHash, PlayerState, RepeatMode, supportLocalMediaType } from "@/common/constant";
import MusicSheet from "../core/music-sheet";
import trackPlayer from "../core/track-player";
import localMusic from "../core/local-music";
import { setAutoFreeze } from "immer";
import Downloader from "../core/downloader";
import AppConfig from "@shared/app-config/renderer";
import { setupI18n } from "@/shared/i18n/renderer";
import ThemePack from "@/shared/themepack/renderer";
import { addToRecentlyPlaylist, setupRecentlyPlaylist } from "../core/recently-playlist";
import ServiceManager from "@shared/service-manager/renderer";
import { CurrentTime, PlayerEvents } from "@renderer/core/track-player/enum";
import { appWindowUtil, fsUtil } from "@shared/utils/renderer";
import PluginManager from "@shared/plugin-manager/renderer";
import messageBus from "@shared/message-bus/renderer/main";
import throttle from "lodash.throttle";
import { IAppState } from "@shared/message-bus/type";
import MusicDetail from "@renderer/components/MusicDetail";
import shortCut from "@shared/short-cut/renderer";
import { Preloader } from "../core/media-source/preloader";
import { setPreloadQueue, cancelPreload } from "../core/media-source/lx-bridge";
import { attachResolveProgress } from "../core/media-source/resolve-progress";
import { attachPlaybackDiag, playbackLog } from "../core/diagnostics/playback-log";
import { maybeProbeNextTier } from "../core/media-source/next-tier-probe";
import LxRuntime from "@shared/lx-runtime/renderer";
import { setupSheetSyncCoordinator } from "@renderer/core/music-sheet/sync";
import { maybeAutoMergeLiked } from "@renderer/core/like-sync/merge-liked";
import { prepareShuffleQueue } from "@renderer/pages/main-page/views/shuffle-view/controller";
import {
    getPoolStoreStatus,
    getShufflePoolStats,
    pickPoolSongs,
    rebuildShufflePoolIndex,
    runShufflePoolNow,
    syncShufflePoolIfDue,
} from "@renderer/core/shuffle-pool";
import { setupFoliaProviderSource } from "@renderer/core/folia/provider-source";


setAutoFreeze(false);

export default async function () {
    await Promise.all([
        AppConfig.setup(),
        PluginManager.setup(),
    ]);
    await Promise.all([
        MusicSheet.frontend.setupMusicSheets(),
        trackPlayer.setup(),
    ]);
    await setupI18n();
    /**
     * 订阅歌单同步协调器（**事件驱动，不再每分钟轮询**）。
     *
     * 用户裁决：每分钟自动同步没必要，还可能增加平台风控。现在的触发点是
     * ① 应用启动（这里触发，逐个串行同步一次）
     * ② 点开某张订阅 / 聚合歌单（页面里触发，同一歌单 1 分钟只发一次）
     * ③ 页头「更新」按钮（手动，同样 1 分钟窗口）
     *
     * 必须放在 `MusicSheet.frontend.setupMusicSheets()` 之后：启动批次要读
     * `getAllSheets()` 的内存快照，store 没就绪时拿到空数组，这一轮等于白跑。
     * `playMusic.sheetAutoSync === false` 时启动批次直接跳过（手动「更新」仍可用）。
     *
     * 调用**不 await**：启动同步在后台串行跑，不能挡在首屏渲染前面。
     */
    setupSheetSyncCoordinator();
    /**
     * 「我喜欢」自动拉取（启动就绪后静默跑一次）。
     *
     * 用户需求：在网易云等平台新收藏后，MD 的「我喜欢」应**自动**同步过来，
     * 而不是只能手动点「平台♥️歌曲管理 → 同步」。
     *
     * 放在这里是因为：
     * - 必须在 `MusicSheet.frontend.setupMusicSheets()` 之后（默认依赖要读本地完整条目）；
     * - 账号从磁盘加载后 `PlatformAuth.getAccounts()` 才能返回 `loggedIn`；
     *   内部只对「已登录且被勾选」的平台拉取，未登录 / 未勾选一个请求都不发。
     *
     * 调用**不 await**：自动拉取要在后台静默进行，不能挡首屏；节流（1 分钟）、
     * 仅登录平台、失败静默、与手动「同步」互斥都在 `maybeAutoMergeLiked` / `runLikedMerge` 内部保证。
     */
    void maybeAutoMergeLiked();
    /**
     * 刷歌队列在启动时就生成：首页卡片要拿第一首的封面当底图，
     * 进刷歌页也不再有「等一批」的空窗。
     *
     * 调用**不 await**：它要算画像 + 打平台接口，会把首屏拖慢几秒；
     * 失败也不该影响启动（`prepareShuffleQueue` 内部已静默，不弹 toast）。
     *
     * ⚠️ 这里为什么敢 import 一个**页面模块**（`pages/.../shuffle-view/controller`）：
     * 预生成是「应用生命周期里的一次性动作」，不属于任何组件的渲染期。
     * 放进 `HomeView` 的话会随首页卸载 / 重进以及 StrictMode 双跑反复重拉，
     * 而首页卡片只是**读**它（`preparedShuffleStore`）。项目里没有分层 lint 限制，
     * 这条依赖方向（document → pages 的 controller）是刻意的：controller 是纯逻辑模块，
     * 不 import 任何 React 组件，不会把页面代码拖进启动链。
     */
    void prepareShuffleQueue();
    /**
     * 刷歌候选池：距上次同步 < 22h 直接返回，否则在后台抓一轮平台歌单分类。
     *
     * 与 `prepareShuffleQueue()` 的关系：预生成那一批**先**取歌（此刻池子里是
     * 上一次的存量，通常已经有几百首），随后这个同步才慢慢把池子补新 ——
     * 顺序不能反，否则首次启动（池子还空）预生成必然回落平台扩展。
     *
     * 调用**不 await**：它要发几十个网络请求（单轮 ≤ 60 张歌单，冷启动 ≤ 120），
     * 会把首屏拖慢一两分钟；`syncShufflePoolIfDue` 内部已吞掉所有异常，失败不影响启动。
     */
    void syncShufflePoolIfDue();
    exposeShufflePoolDebugApi();
    shortCut.setup();
    dropHandler();
    clearDefaultBehavior();
    setupCommandAndEvents();
    setupDeviceChange();
    localMusic.setupLocalMusic();
    await Downloader.setupDownloader();
    // 下载列表就绪后，把本地音乐的元数据再补一次（setupLocalMusic 跑得早，那时还没有下载记录）
    localMusic.refreshLocalMusicMeta();
    setupRecentlyPlaylist();
    /**
     * Folia 资料库（`?melo=library`）的取数应答：在启动时就挂上。
     *
     * 主进程收到 `/melo/provider/*` 后经 IPC 问本窗口，**10 秒**收不到回答就按
     * 「没有数据」回空结构。Folia 的本地页签一挂载就问 `/melo/provider/local`，
     * 如果那时监听还没挂（以前是等 Folia 模式挂载才挂），这一次请求会空转 10 秒
     * 拿到空页，而 Folia 会把空数组记进会话缓存 —— 表现就是「本地歌曲始终空态」。
     *
     * 监听是应用级的、读取时取快照，不持有组件闭包；`mode-view` 里那次调用
     * 幂等（见 `provider-source.ts` 的 `setupFoliaProviderSource`）。
     */
    setupFoliaProviderSource();
    /**
     * 预加载下一首。
     *
     * 以前 `Preloader` 只在单测里被 new 过，生产代码从来没接上 ——
     * 表现就是「切歌要干等好几秒」，因为每一首都要现场从零取址。
     * 接上之后当前曲一开播就会把后面 2 首的地址先解析好放进缓存。
     */
    new Preloader({
        bridge: { setPreloadQueue, cancelPreload },
        player: trackPlayer,
        size: 2,
        // 歌词与播放地址同一时机预取：汽水歌歌词要跨平台搜索，现场取会慢好几秒
        preloadLyric: (item) => {
            void trackPlayer.preloadLyric(item);
        },
        onError: (message, error) => {
            console.warn("[preloader]", message, error);
        },
        onPreloadEvent: (event) => {
            playbackLog(
                event.type === "trigger" ? "preload_trigger" : "preload_cancel",
                {
                    count: event.count,
                    currentIndex: event.currentIndex,
                    upcoming: event.upcoming,
                    reason: event.reason,
                },
            );
        },
    }).attach();

    // 播放诊断日志：拉取生效开关（开发版默认开 / 打包版默认关，可在设置页改）
    attachPlaybackDiag();

    // 取址实时进度：源弹窗逐行状态 + 失败日志都建在这条流上
    attachResolveProgress();

    /**
     * 预探下一首的音质档位。
     *
     * 播放链由主进程的预加载队列负责（`PreloadQueue`），这里只补「档位实测」：
     * 等用户切到下一首时，音质菜单直接读缓存，不再现场发请求、也就不会出现
     * 「刚切过去还要等检测」。
     *
     * 代价是每首预探最多几次请求，串行进行、失败静默，不影响正在播放的歌。
     */
    trackPlayer.on(PlayerEvents.MusicChanged, (musicItem) => {
        if (!musicItem) {
            return;
        }
        const queue = trackPlayer.getMusicQueue();
        const index = queue.findIndex(
            (item) => item.platform === musicItem.platform && item.id === musicItem.id,
        );
        const next = index >= 0 ? queue[index + 1] : undefined;
        // R8：默认不再对下一首做全档位探测（AUTO_TIER_PROBE_ENABLED=false）
        maybeProbeNextTier(next);
    });

    /**
     * 把播放设置同步给落雪运行时（**关键**）。
     *
     * 主进程运行时自带一个 `currentQuality`，构造时默认 `"standard"`。
     * 预加载按它取址、播放按 `defaultQuality` 取址，两边档位不一致 →
     * 缓存键对不上 → 预加载白干。以前 `applySettings` 全项目没人调用，
     * 所以「预加载」实际上一首都没命中过。
     */
    const syncRuntimeSettings = (): void => {
        void LxRuntime.applySettings({
            quality: AppConfig.getConfig("playMusic.defaultQuality"),
            whenQualityMissing: AppConfig.getConfig("playMusic.whenQualityMissing"),
        });
    };
    syncRuntimeSettings();
    AppConfig.onConfigUpdate((patch) => {
        if (
            "playMusic.defaultQuality" in patch ||
            "playMusic.whenQualityMissing" in patch
        ) {
            syncRuntimeSettings();
        }
    });
    // 本地服务
    ServiceManager.setup();

    // 自动更新插件
    if (AppConfig.getConfig("plugin.autoUpdatePlugin")) {
        const lastUpdated = +(localStorage.getItem("pluginLastupdatedTime") || 0);
        const now = Date.now();
        if (Math.abs(now - lastUpdated) > 86400000) {
            localStorage.setItem("pluginLastupdatedTime", `${now}`);
            PluginManager.updateAllPlugins();
        }
    }

}

/**
 * 把刷歌候选池挂到 `window.__shufflePool`（**仅开发环境**）。
 *
 * 为什么需要它：池子是个「跑在后台、对用户不可见」的东西，出了问题只能靠
 * devtools 手动验证 —— 生产包里挂一个能发几十个网络请求的入口是风险，
 * 所以用 `process.env.NODE_ENV` 卡住（webpack 在 production 模式下会把这个
 * 分支整块消掉，包里连函数名都不剩）。
 *
 * 用法（devtools console）：
 * - `await __shufflePool.runNow({ maxPlaylists: 6 })` 小规模真实跑一轮；
 * - `await __shufflePool.stats()` 看池子规模 / 上次同步时间；
 * - `await __shufflePool.pick(10, new Set())` 看当前会推什么歌；
 * - `__shufflePool.status()` 看池子库是否处于**内存降级态**（1.1.5 真机事故：
 *   `indexedDB.open` 抛 `Internal error opening backing store`）；
 * - `await __shufflePool.rebuild()` 删库重建（等价于刷歌页的「重建索引」按钮）。
 */
function exposeShufflePoolDebugApi(): void {
    if (process.env.NODE_ENV === "production") {
        return;
    }
    (window as unknown as Record<string, unknown>).__shufflePool = {
        sync: syncShufflePoolIfDue,
        runNow: runShufflePoolNow,
        stats: getShufflePoolStats,
        pick: pickPoolSongs,
        status: getPoolStoreStatus,
        rebuild: rebuildShufflePoolIndex,
    };
}

function dropHandler() {
    document.addEventListener("drop", async (event) => {

        event.preventDefault();
        event.stopPropagation();
        console.log(event);

        const validMusicList: IMusic.IMusicItem[] = [];
        for (const f of event.dataTransfer.files) {
            if (f.type === "" && (await fsUtil.isFolder(f.path))) {
                validMusicList.push(
                    ...(await PluginManager.callPluginDelegateMethod(
                        {
                            hash: localPluginHash,
                        },
                        "importMusicSheet",
                        f.path,
                    )),
                );
            } else if (
                supportLocalMediaType.some((postfix) => f.path.endsWith(postfix))
            ) {
                validMusicList.push(
                    await PluginManager.callPluginDelegateMethod(
                        {
                            hash: localPluginHash,
                        },
                        "importMusicItem",
                        f.path,
                    ),
                );
            } else if (f.path.endsWith(".mftheme")) {
                // 主题包
                const themeConfig = await ThemePack.installThemePack(f.path);
                if (themeConfig) {
                    await ThemePack.selectTheme(themeConfig);
                }
            }
        }
        if (validMusicList.length) {
            trackPlayer.playMusicWithReplaceQueue(validMusicList, undefined, { source: "local_import" });
        }
    });

    document.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
    });
}

function clearDefaultBehavior() {
    const killSpaceBar = function (evt: any) {
        // https://greasyfork.org/en/scripts/25035-disable-space-bar-scrolling/code
        const target = evt.target || {},
            isInput =
                "INPUT" == target.tagName ||
                "TEXTAREA" == target.tagName ||
                "SELECT" == target.tagName ||
                "EMBED" == target.tagName;

        // if we're an input or not a real target exit
        if (isInput || !target.tagName) return;

        // if we're a fake input like the comments exit
        if (
            target &&
            target.getAttribute &&
            target.getAttribute("role") === "textbox"
        )
            return;

        // ignore the space
        if (evt.keyCode === 32) {
            evt.preventDefault();
        }
    };

    document.addEventListener("keydown", killSpaceBar, false);
}


/** 设置事件 */
function setupCommandAndEvents() {
    messageBus.onCommand("SkipToNext", () => {
        trackPlayer.skipToNext("tray");
    });
    messageBus.onCommand("SkipToPrevious", () => {
        trackPlayer.skipToPrev("tray");
    });
    messageBus.onCommand("TogglePlayerState", () => {
        if (trackPlayer.playerState === PlayerState.Playing) {
            trackPlayer.pause("tray");
        } else {
            trackPlayer.resume();
        }
    });
    messageBus.onCommand("SetRepeatMode", (mode) => {
        trackPlayer.setRepeatMode(mode);
    });
    messageBus.onCommand("VolumeUp", (val = 0.04) => {
        trackPlayer.setVolume(Math.min(1, trackPlayer.volume + val));
    });

    messageBus.onCommand("VolumeDown", (val = 0.04) => {
        trackPlayer.setVolume(Math.max(0, trackPlayer.volume - val));
    });

    messageBus.onCommand("ToggleFavorite", async (item) => {
        const realItem = item || trackPlayer.currentMusic;
        /**
         * 快捷键 / 消息总线触发的收藏同样是**用户主动动作**，允许同步到平台账号时
         * 弹一次轻提示（窗口最小化时 toast 不可见，也就等于静默 —— 没有副作用）。
         */
        const syncOptions = { notify: true } as const;
        if (MusicSheet.frontend.isFavoriteMusic(realItem)) {
            MusicSheet.frontend.removeMusicFromFavorite(realItem, syncOptions);
        } else {
            MusicSheet.frontend.addMusicToFavorite(realItem, syncOptions);
        }
    });

    messageBus.onCommand("ToggleDesktopLyric", () => {
        const enableDesktopLyric = AppConfig.getConfig("lyric.enableDesktopLyric");
        appWindowUtil.setLyricWindow(!enableDesktopLyric);
        AppConfig.setConfig({
            "lyric.enableDesktopLyric": !enableDesktopLyric,
        });
    });

    messageBus.onCommand("OpenMusicDetailPage", () => {
        MusicDetail.show();
    });

    messageBus.onCommand("ToggleMainWindowVisible", () => {
        appWindowUtil.toggleMainWindowVisible();
    });


    const sendAppStateTo = (from: "main" | number) => {
        const appState: IAppState = {
            repeatMode: trackPlayer.repeatMode || RepeatMode.Queue,
            playerState: trackPlayer.playerState || PlayerState.None,
            musicItem: trackPlayer.currentMusicBasicInfo || null,
            lyricText: trackPlayer.lyric?.currentLrc?.lrc || null,
            parsedLrc: trackPlayer.lyric?.currentLrc || null,
            fullLyric: trackPlayer.lyric?.parser?.getLyricItems() || [],
            progress: trackPlayer.progress?.currentTime || 0,
            duration: trackPlayer.progress?.duration || 0,
        };

        messageBus.syncAppState(appState, from);
    };

    messageBus.onCommand("SyncAppState", (_, from) => {
        sendAppStateTo(from);
    });
    sendAppStateTo("main");

    // 状态同步
    trackPlayer.on(PlayerEvents.StateChanged, state => {
        messageBus.syncAppState({
            playerState: state,
        });
    });

    trackPlayer.on(PlayerEvents.RepeatModeChanged, mode => {
        messageBus.syncAppState({
            repeatMode: mode,
        });
    });

    // 注意：setCurrentLyric 会合法地 emit null（切源/清歌词时 currentLrc 为空），
    // 这里若不判空，手动切音源后 ontimeupdate → CurrentLyricChanged(null) → 整页崩溃
    trackPlayer.on(PlayerEvents.CurrentLyricChanged, lyric => {
        messageBus.syncAppState({
            lyricText: lyric?.lrc ?? null,
            parsedLrc: lyric ?? null,
        });
    });

    trackPlayer.on(PlayerEvents.LyricChanged, lyric => {
        messageBus.syncAppState({
            fullLyric: lyric?.getLyricItems?.() || [],
        });
    });

    const progressChangedHandler = throttle((currentTime: CurrentTime) => {
        messageBus.syncAppState({
            progress: currentTime?.currentTime || 0,
            duration: currentTime.duration || 0,
        });
    }, 800);

    trackPlayer.on(PlayerEvents.ProgressChanged, progressChangedHandler);

    // 最近播放
    trackPlayer.on(PlayerEvents.MusicChanged, (musicItem) => {
        messageBus.syncAppState({
            musicItem,
            lyricText: null,
            fullLyric: [],
            parsedLrc: null,
            progress: 0,
            duration: 0,
        });
        addToRecentlyPlaylist(musicItem);
    });
}

async function setupDeviceChange() {
    const getAudioDevices = async () =>
        await navigator.mediaDevices.enumerateDevices().catch(() => []);
    let devices = (await getAudioDevices()) || [];

    navigator.mediaDevices.ondevicechange = async (evt) => {
        const newDevices = await getAudioDevices();
        if (
            newDevices.length < devices.length &&
            AppConfig.getConfig("playMusic.whenDeviceRemoved") === "pause"
        ) {
            trackPlayer.pause();
        }
        devices = newDevices;
    };
}

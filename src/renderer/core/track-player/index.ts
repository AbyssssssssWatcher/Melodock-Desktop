import { CurrentTime, ICurrentLyric, PlayerEvents } from "./enum";
import { toast } from "react-toastify";
import {
    invalidateMediaCache,
    isMediaCacheUrl,
    listMediaCacheEntries,
} from "@shared/media-cache/renderer";
import shuffle from "lodash.shuffle";
import {
    addSortProperty,
    getInternalData,
    isSameMedia,
    sortByTimestampAndIndex,
} from "@/common/media-util";
import { localPluginName, PlayerState, RepeatMode, sortIndexSymbol, timeStampSymbol } from "@/common/constant";
import { resolvePlaybackQuality, sanitizeUserQuality } from "@/common/quality-guard";
import { CACHE_RETRY_COOLDOWN_MS, shouldRetryCacheFailure } from "@/common/cache-retry-guard";
import { attachPlayEventRecorder, type IPlayEventSource } from "@/renderer/core/echo/singleton";

/**
 * 播放上下文：这首歌**从哪个入口**开始播的。
 *
 * 只回答这一个问题 —— **不要塞队列快照或播放模式**（那是播放器状态，不是上下文）。
 * T30 埋点时读它写入 `PlayEvent.context`，用于「回响」按来源分桶。
 *
 * `unknown` 是合法值：宁可标 unknown，也不要在调用点猜一个看起来完整的类型。
 */
export interface IPlayContext {
    /** 来源类型 */
    type: "sheet" | "search" | "recommend" | "local" | "unknown";
    /** `type === "sheet"` 时的歌单 id */
    sheetId?: string;
    /** `type === "recommend"` 时的推荐来源平台（刷歌 / 每日推荐） */
    recommendPlatform?: OnlinePlatform;
    /**
     * `type === "recommend"` 时的推荐入口：
     * `daily` = 每日推荐，`shuffle` = 刷歌。回响按它把播放归到虚拟歌单。
     */
    recommendId?: "daily" | "shuffle";
}

import LyricParser, { IParsedLrcItem } from "@/renderer/utils/lyric-parser";
import {
    getUserPreference,
    getUserPreferenceIDB,
    removeUserPreference,
    setUserPreference,
    setUserPreferenceIDB,
} from "@/renderer/utils/user-perference";
import AppConfig from "@shared/app-config/renderer";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import { createIndexMap, IIndexMap } from "@/common/index-map";
import _trackPlayerStore from "./store";
import { mergeQueueForAppend } from "./queue-append";
import EventEmitter from "eventemitter3";
import { IAudioController } from "@/types/audio-controller";
import AudioController from "@renderer/core/track-player/controller/audio-controller";
import logger from "@shared/logger/renderer";
import voidCallback from "@/common/void-callback";
import { delay } from "@/common/time-util";
import { createUniqueMap } from "@/common/unique-map";
import { getLinkedLyric } from "@renderer/core/link-lyric";
import { fsUtil, appUtil } from "@shared/utils/renderer";
import PluginManager from "@shared/plugin-manager/renderer";
import { MediaSourceNoSourceError, MediaSourceService } from "@/renderer/core/media-source/singleton";
import { pickActualSongSource } from "@/renderer/core/media-source/actual-source";
import { currentResolveMetaStore } from "@/renderer/core/media-source/store";
import { searchSongIdOnPlatform } from "@/renderer/core/media-source/social-search";
import {
    LOCAL_LYRIC_ONLINE_TIMEOUT_MS,
    LYRIC_RESOLVE_WAIT_TIMEOUT_MS,
    buildLocalOnlineLyricPlan,
    buildLyricAttemptPlan,
    isBuiltinLyricPlatform,
    isLocalLyricPlatform,
    shouldGiveUpResolveWait,
    shouldWaitForResolve,
    type BuiltinLyricPlatform,
    type ILyricTarget,
} from "./lyric-source";
import {
    LyricSidecarStore,
    type ILyricSidecarContent,
    type ILyricSidecarFs,
} from "./lyric-sidecar";
import { hasLyricContent, stripLyricCredits } from "@/renderer/utils/lyric-clean";
import { formatSongLabel, logRunEvent } from "@/renderer/core/diagnostics/run-log";
import { playbackLog, playbackSongKey } from "@/renderer/core/diagnostics/playback-log";
import {
    applyVersionOverride,
    applyVersionOverrides,
} from "@renderer/core/version-override";
import { dedupeAcrossPlatforms } from "./dedupe-across-platforms";
import {
    FailureAggregator,
    resolveMaxConsecutiveSkips,
    type PlaybackFailureMode,
} from "./failure-aggregation";

const {
    musicQueueStore,
    currentMusicStore,
    currentLyricStore,
    repeatModeStore,
    progressStore,
    playerStateStore,
    currentVolumeStore,
    currentQualityStore,
    resetProgress,
} = _trackPlayerStore;


interface InternalPlayerEvents {
    [PlayerEvents.RepeatModeChanged]: (repeatMode: RepeatMode) => void;
    [PlayerEvents.MusicChanged]: (musicItem: IMusic.IMusicItem | null) => void;
    /** 结算点：切歌前 / 自然播完时各派发一次（T43） */
    [PlayerEvents.PlayEventFlush]: () => void;
    [PlayerEvents.LyricChanged]: (parser: LyricParser | null) => void;
    [PlayerEvents.CurrentLyricChanged]: (lyric: IParsedLrcItem | null) => void;
    [PlayerEvents.Error]: (errorMusicItem: IMusic.IMusicItem | null, reason: any) => void;
    [PlayerEvents.ProgressChanged]: (progress: CurrentTime) => void;
    [PlayerEvents.StateChanged]: (state: PlayerState) => void;
    /** 队列内容变化（R2 预加载重算），无载荷 */
    [PlayerEvents.QueueChanged]: () => void;
}

/**
 * 本地歌在线匹配的结果。
 *
 * 除歌词本体外还带「命中平台 + 该平台上的 id」，落盘时写进文件头，
 * 便于用户与排查日志确认这份词是从哪首歌匹配来的。
 */
interface ILocalOnlineLyricMatch {
    source: ILyric.ILyricSource;
    platform: BuiltinLyricPlatform;
    id: string;
}

interface IPlayOptions {
    refreshSource?: boolean;
    restartOnSameMedia?: boolean;
    seekTo?: number;
    quality?: IMusic.IQualityKey;
    /**
     * 整首取址总预算（毫秒）。
     *
     * 刷歌等快速模式传 6000；普通播放不传 → 主进程默认 12000。
     */
    budgetMs?: number;
    /**
     * 本次播放的**用户动作来源**（仅用于播放诊断日志，例如
     * `double_click` / `play_all` / `search` / `next` / `prev` / `folia` / `tray`）。
     * 不影响播放行为。
     */
    source?: string;
}

interface ITrackOptions {
    seekTo?: number;
    // 自动播放
    autoPlay?: boolean;
}

/**
 * 判断「这次播不出来的本地媒体」到底是**文件已经不在磁盘**，还是**文件在但读失败**。
 *
 * 两者必须分开提示：前者要用户去刷新本地曲库，后者多半是一次加载抖动 /
 * 半截缓存 / 解码失败 —— 提示「刷新曲库」只会让人白跑一趟，还顺手把
 * 刚缓存好的文件当成垃圾。
 *
 * 判据（与 `local-music` 的启动清理同一套）：
 * 1. 条目带 `$$localPath`（本地 / 已下载 / `$$cacheFile` 都有）→ 直接 stat；
 * 2. `melodock-cache://` 且没有路径 → 查缓存索引键，索引里没有就算缺失；
 * 3. `file://` → 还原成磁盘路径再 stat。
 *
 * @param musicItem 失败的条目
 * @param mediaUrl 当前播放地址（`file://` / `melodock-cache://`）
 * @returns 文件是否确实不存在；探测不出来时返回 `false`（按「读失败」处理，宁可少删）
 */
async function isLocalMediaMissing(
    musicItem: IMusic.IMusicItem | null,
    mediaUrl: string,
): Promise<boolean> {
    try {
        const localPath = String(musicItem?.["$$localPath"] ?? "").trim();
        if (localPath) {
            return !(await fsUtil.isFile(localPath));
        }
        if (isMediaCacheUrl(mediaUrl)) {
            const key = decodeURIComponent(new URL(mediaUrl).pathname.replace(/^\//, ""));
            if (!key) {
                return false;
            }
            const keys = new Set((await listMediaCacheEntries()).map((entry) => entry?.key));
            // 索引整张为空时不据此判缺失：可能是 IPC 还没就绪
            return keys.size > 0 && !keys.has(key);
        }
        if (mediaUrl.startsWith("file:")) {
            const filePath = decodeURIComponent(new URL(mediaUrl).pathname.replace(/^\//, ""));
            return filePath ? !(await fsUtil.isFile(filePath)) : false;
        }
        return false;
    } catch {
        // 探测本身出错：按「读失败」处理，不误导用户去刷新曲库
        return false;
    }
}

class TrackPlayer {
    get currentMusic() {
        return currentMusicStore.getValue();
    }

    // 只有基础信息
    get currentMusicBasicInfo() {
        const currentMusic = this.currentMusic;
        if (!currentMusic) {
            return null;
        }

        return {
            platform: currentMusic.platform,
            title: currentMusic.title,
            artist: currentMusic.artist,
            id: currentMusic.id,
            album: currentMusic.album,
            artwork: currentMusic.artwork,
        } as IMusic.IMusicItem;
    }

    get progress() {
        return progressStore.getValue();
    }

    get playerState() {
        return playerStateStore.getValue();
    }

    get repeatMode() {
        return repeatModeStore.getValue();
    }

    get currentQuality() {
        return currentQualityStore.getValue();
    }

    get volume() {
        return currentVolumeStore.getValue();
    }

    get lyric() {
        return currentLyricStore.getValue();
    }

    get musicQueue() {
        return musicQueueStore.getValue();
    }

    get isEmpty() {
        return this.musicQueue.length <= 0;
    }

    private indexMap: IIndexMap;

    private currentIndex = -1;

    private audioController: IAudioController;

    private ee: EventEmitter<InternalPlayerEvents>;

    /**
     * 播放上下文（默认 `unknown`）。
     *
     * **只在「用户点了某处开始播」时设置一次**，切歌/重排队列**不重置** ——
     * 否则 T30 的回响会把一整张歌单的播放都算成 unknown。
     */
    private playContext: IPlayContext = { type: "unknown" };

    /** 连续自动跳歌计数（成功起播后清零） */
    private consecutiveSkips = 0;

    /**
     * 连续播放失败聚合器（R6）。
     *
     * 单首失败静默；连续失败达阈值（普通 3 / 刷歌 2）只弹 1 次概览，
     * 同一轮（成功起播 / 用户主动发起新播放之前）不重复弹。
     */
    private failureAggregator = new FailureAggregator();

    /**
     * 正在获取歌词的歌曲键（`platform:id`）。
     *
     * 切歌瞬间 `fetchCurrentLyric` 可能被多个调用方同时触发（恢复播放、
     * 取址完成重拉、播放器初始化），同一首歌会并发打出好几轮搜索 ——
     * 搜索结果虽然命中缓存，但「跨平台搜索」一次就是一次真实的平台请求，
     * 叠起来很容易把网易云打到 405。这里做**同一首歌去重**。
     */
    private lyricLoadingKey = "";

    /**
     * 已解析好的歌词（按 `platform:id`）。
     *
     * 预加载（`preloadLyric`）与正常播放共用这份缓存：预加载把下一首的歌词
     * （含跨平台搜索）提前做完，切过去时直接命中，不再出现「先显示暂无歌词、
     * 几秒后才出来」。TTL 30 分钟 —— 歌词基本不变，没必要频繁重取。
     */
    private lyricSourceCache = new Map<string, { value: ILyric.ILyricSource; at: number }>();

    /**
     * 本地歌词 sidecar 的读写门面（懒初始化）。
     *
     * 与 `lyricSourceCache` 的分工：内存缓存只管「本次运行」；sidecar 才是
     * **跨重启、断网也生效**的持久层（在线匹配命中后落盘，下次读回）。
     * fs / userData 由 preload 桥注入，纯逻辑在 `lyric-sidecar.ts`。
     */
    private _lyricSidecarStore?: LyricSidecarStore;

    /** 正在预加载的歌词键（并发去重，避免预加载被触发两次） */
    private lyricPreloading = new Set<string>();

    /**
     * 「等取址完成」的超时兜底定时器（键 = `platform:id`）。
     *
     * 汽水 / 波点 / 酷狗的歌在取址完成前会先等 —— 取址成功会把歌映射到 wy / tx，
     * 那时才有内置歌词接口。但**取址失败时 meta 永远不写**，`currentResolveMetaStore`
     * 的值变化回调就永远不会触发，歌词会**一次都不试**（真机现象：歌放不出、歌词也没有）。
     *
     * 所以等满 {@link LYRIC_RESOLVE_WAIT_TIMEOUT_MS} 后主动放弃等待，直接走跨平台搜索。
     * 键必须带平台+id：切歌后旧定时器不能把新歌的歌词流程带歪（回调里还要复核身份）。
     */
    private lyricResolveWaitTimers = new Map<string, ReturnType<typeof setTimeout>>();

    /** 已经被超时兜底放行的歌词键（再次进入 `fetchCurrentLyric` 时跳过等待分支） */
    private lyricResolveWaitBypassed = new Set<string>();

    /** 当前播放地址（用于判断是不是本地缓存，坏了好作废） */
    private currentMediaUrl = "";

    /**
     * 「因为坏缓存自动重取」的最近时间戳（键 `platform:id`）。
     *
     * 以前是一个字符串「会话内永久粘住」，用户手动重播 / 重试都不会再走作废重取；
     * 现在按 {@link CACHE_RETRY_COOLDOWN_MS} 冷却，且手动重播 / 切档时显式复位。
     */
    private cacheRetriedAt = new Map<string, number>();

    /** 当前播放源（回退用） */
    private currentMediaSource: IPlugin.IMediaSourceResult | null = null;

    /** 上一次真正播成功的源 + 档位（切档失败时回退到它） */
    private lastGoodTrack: { mediaSource: IPlugin.IMediaSourceResult; quality: IMusic.IQualityKey | null } | null =
        null;

    /** 正在进行的手动切档（看门狗用；null = 没有切换） */
    private pendingSwitch: {
        url: string;
        previous: { mediaSource: IPlugin.IMediaSourceResult; quality: IMusic.IQualityKey | null } | null;
    } | null = null;

    constructor() {
        this.indexMap = createIndexMap();
        this.ee = new EventEmitter();
        this.audioController = new AudioController();
    }

    on<T extends keyof InternalPlayerEvents>(event: T, callback: InternalPlayerEvents[T]) {
        this.ee.on(event, callback as any);
    }

    /** 取消订阅（预加载器等外部模块需要，避免重复 attach 后收到两次事件） */
    off<T extends keyof InternalPlayerEvents>(event: T, callback: InternalPlayerEvents[T]) {
        this.ee.off(event, callback as any);
    }

    /** 队列快照（只读；预加载器用它算出「接下来该预热哪几首」） */
    getMusicQueue(): IMusic.IMusicItem[] {
        return this.musicQueue;
    }

    private setupEvents() {
        this.ee.on(PlayerEvents.Error, async (errorMusicItem, reason) => {
            // config
            const needSkip = AppConfig.getConfig("playMusic.playError") === "skip";

            /**
             * 切档进行中：**忽略错误**。
             *
             * 换 `src` 时浏览器会中断上一次加载，必然抛出一次 `error`
             * （`MEDIA_ERR_ABORTED`）—— 那是正常现象，不是失败。
             * 误判成失败就会「明明切换成功，还弹一句切换失败」。
             *
             * 真正的失败由 `setQuality` 里挂的看门狗判定（5 秒内没播起来才算）。
             */
            if (this.pendingSwitch) {
                return;
            }

            this.resetProgress();

            /**
             * 「**一个音源都没导入**」不是这一首歌的问题。
             *
             * 换下一首照样取不到地址 —— 连跳几首只会在「未导入可用音源」之后
             * 再叠一条「连续多首播放失败，已暂停」，用户被两条提示搞糊涂，
             * 真正该做的动作（去导入音源）反而被淹掉了。
             *
             * 所以这里**停在当前这首**：立即暂停、不跳歌、不计 `consecutiveSkips`。
             * 提示已经由 `MediaSourceService` 弹过唯一一条，这里不再重复弹。
             *
             * 用 `instanceof` 而不是比对文案：文案随时会改，类型不会。
             */
            if (reason instanceof MediaSourceNoSourceError) {
                this.pause();
                return;
            }

            /**
             * 本地歌放不出来（文件不在磁盘 / 缓存损坏 / 解码失败）。
             *
             * 本地歌**没有「换源」这回事**：走去网络取址只会把这首歌换成平台上
             * 另一首同名歌（跨平台匹配），比不播更糟；按 `playError=skip` 连跳
             * 则会一路跳过整张本地歌单。所以停在这一首、只提示一次，
             * 且**不计** `consecutiveSkips`（那条保护是给网络失败的）。
             * 提示文案由 `isLocalMediaMissing` 区分「缺文件」与「读失败」。
             */
            const failedPlatform =
                errorMusicItem?.platform ?? this.currentMusic?.platform;
            if (failedPlatform === localPluginName) {
                /**
                 * ⚠️ 只能**按损坏作废**（`onlyIfCorrupt: true`）。
                 *
                 * 「audio 报错」不等于「文件不在磁盘」：`.mdc` 刚写完、解码器刚起、
                 * 协议层偶发抖动都会抛一次 `error`。旧代码无条件 `invalidate`，
                 * 于是用户刚缓存好的歌被当场 unlink + 删索引，下一次播放才真出现
                 * 「本地文件已不存在」—— 自己把自己搞坏的循环。
                 */
                const failedUrl = this.currentMediaUrl;
                if (isMediaCacheUrl(failedUrl)) {
                    invalidateMediaCache(failedUrl, true);
                }
                const missing = await isLocalMediaMissing(errorMusicItem, failedUrl);
                this.currentMediaUrl = "";
                this.pause();
                // 文案必须区分：缺文件才让用户去刷新曲库，读失败别误导
                toast.error(
                    missing
                        ? "本地文件已不存在，请刷新本地曲库"
                        : "音频读取失败（缓存可能损坏）",
                );
                return;
            }

            /**
             * 播的是本地缓存却失败了（文件损坏 / 半截下载 / 目录被改走）：
             *
             * 1. 缓存**确认损坏**才作废（`onlyIfCorrupt`），读失败不动文件；
             * 2. **改走网络重取一次**，而不是把它当播放失败去跳下一首 ——
             *    「切回母带就自动下一首」正是这条路径造成的。
             */
            if (this.currentMediaUrl.startsWith("melodock-cache://")) {
                const failedUrl = this.currentMediaUrl;
                this.currentMediaUrl = "";
                /**
                 * 同一坑（在线歌缓存）：只有**文件真的坏了**才删。
                 *
                 * 看到 `melodock-cache://` 就无条件作废，等于把「一次读失败」
                 * 升级成「缓存永久失效」—— 下次切回来又走网络，正好撞上
                 * 第三方源限流，越切越失败。
                 */
                invalidateMediaCache(failedUrl, true);
                const retryKey = `${errorMusicItem?.platform}:${errorMusicItem?.id}`;
                const lastRetryAt = this.cacheRetriedAt.get(retryKey);
                if (shouldRetryCacheFailure(lastRetryAt, Date.now())) {
                    this.cacheRetriedAt.set(retryKey, Date.now());
                    void this.playIndex(this.currentIndex, { refreshSource: true });
                    return;
                }
            }

            /**
             * 连续失败：提示聚合 + 自动连跳保护（R6）。
             *
             * - 单首失败**静默**（不弹）；
             * - 连续失败达阈值（普通 3 / 刷歌 2）**只弹 1 次概览**（带「查看失败明细」）；
             * - 同一轮不重复弹（中间成功起播、或用户主动发起新播放时才 reset）；
             * - 自动连跳上限：普通 3 / 刷歌 5，超过才暂停。
             *
             * `playback.failureAggregation` 关闭时退回旧行为：每首由 media-source 弹一条，
             * 这里达到连跳上限时再补一条「连续多首播放失败，已暂停」。
             *
             * 注意：`MediaSourceNoSourceError` 在上面的分支就已经 return 了 ——
             * 「没导入音源」永远进不到这里，所以不会攒出第二条提示。
             */
            const failureMode: PlaybackFailureMode = this.isShufflePlayback() ? "shuffle" : "normal";
            const aggregateEnabled = AppConfig.getConfig("playback.failureAggregation") !== false;
            if (aggregateEnabled) {
                const result = this.failureAggregator.record(failureMode, {
                    title: errorMusicItem?.title,
                    platform: errorMusicItem?.platform,
                    message: (reason as Error)?.message ?? String(reason ?? ""),
                });
                if (result.notify) {
                    this.showFailureOverview(failureMode);
                }
            }

            this.consecutiveSkips += 1;
            if (this.consecutiveSkips > resolveMaxConsecutiveSkips(failureMode)) {
                this.consecutiveSkips = 0;
                this.pause();
                // 聚合模式下概览已经弹过，这里不再补一条；旧模式下保持原有提示
                if (!aggregateEnabled) {
                    toast.error("连续多首播放失败，已暂停。请检查音源或网络");
                }
                return;
            }

            if (this.musicQueue.length > 1 && needSkip) {
                await delay(500);
                if (this.isCurrentMusic(errorMusicItem)) {
                    this.skipToNext();
                }
            }
        });

        navigator.mediaSession.setActionHandler("nexttrack", () => {
            this.skipToNext();
        });

        navigator.mediaSession.setActionHandler("previoustrack", () => {
            this.skipToPrev();
        });

        /**
         * 取址完成后**用实际播放平台再试一次歌词**。
         *
         * 汽水 / 酷狗这类来源自己没有内置歌词接口：切歌那一瞬间 meta 还没写，
         * `fetchCurrentLyric` 只能退回原平台（必然拿不到）→ 插件。
         * 等取址链路把歌映射到 wy / tx 之后，这里补一次，就能用对方的 id
         * 拿到内置歌词 —— 否则会出现「歌能放、歌词永远没有」。
         *
         * 只在「当前还没有歌词」时补：插件已经给了歌词就不覆盖。
         */
        currentResolveMetaStore.onValueChange((meta) => {
            if (!meta || this.lyric?.parser) {
                return;
            }
            if (this.currentMusic) {
                void this.fetchCurrentLyric(true);
            }
        });
    }

    /**
     * 当前播放是否是「刷歌」场景。
     *
     * 刷歌由 `controller.ts` 里 `playContext = { type: "recommend", recommendId: "shuffle" }` 标记；
     * 只有它才用「刷歌阈值（提示 2 首 / 连跳 5 首）」，其余一律按普通队列。
     */
    private isShufflePlayback(): boolean {
        return this.playContext?.type === "recommend" && this.playContext?.recommendId === "shuffle";
    }

    /**
     * 弹一次「连续失败概览」（R6）。
     *
     * 渲染层运行时（React / i18n / toast）**惰性 require** —— 顶层静态 import 会让
     * Node 单测在加载本模块时被 JSX 拖垮。
     *
     * @param mode 普通队列 / 刷歌
     */
    private showFailureOverview(mode: PlaybackFailureMode): void {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const toastModule = require("./failure-overview-toast") as typeof import("./failure-overview-toast");
            const entries = this.failureAggregator.getDetails();
            const onShuffleRefresh =
                mode === "shuffle"
                    ? () => {
                          try {
                              // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
                              const controller = require("../../pages/main-page/views/shuffle-view/controller") as typeof import("../../pages/main-page/views/shuffle-view/controller");
                              void controller.playShuffleBatch(new Set<string>());
                          } catch (error) {
                              logger.logError("track-player", error as Error, {
                                  action: "shuffle-refresh-from-failure-toast",
                              });
                          }
                      }
                    : undefined;
            toastModule.showFailureOverviewToast(entries, { mode, onShuffleRefresh });
        } catch (error) {
            // 提示失败绝不能影响播放主链路
            logger.logError("track-player", error as Error, { action: "failure-overview-toast" });
        }
    }

    private createAudioController() {
        const audioController = new AudioController();
        // 播放结束
        audioController.onEnded = () => {
            // T43：自然播完也是一条生命周期边界 —— 先结算，再决定下一首/单曲循环。
            // 这里与 setCurrentMusic 的结算可能在同一同步栈里连续发生；幂等不靠
            // 「计时器清零」（旧实现在 await 前并未清零），而由 echo/recorder.ts 的
            // 段级重入保护 + 同步消费计时器保证：同一播放段最多写 1 条 playEvents。
            this.ee.emit(PlayerEvents.PlayEventFlush);
            this.resetProgress();

            switch (this.repeatMode) {
                case RepeatMode.Queue:
                case RepeatMode.Shuffle: {
                    this.skipToNext();
                    break;
                }
                case RepeatMode.Loop: {
                    this.playIndex(this.currentIndex, {
                        restartOnSameMedia: true,
                    });
                }
            }
        };
        // 进度更新
        audioController.onProgressUpdate = ((progress) => {
            this.setProgress(progress);
            // 检查歌词
            if (this.lyric?.parser) {
                const lyricItem = this.lyric.parser.getPosition(progress.currentTime);
                if (this.lyric.currentLrc?.lrc !== lyricItem?.lrc) {
                    this.setCurrentLyric({
                        parser: this.lyric.parser,
                        currentLrc: lyricItem,
                    });
                }
            }
        });

        audioController.onVolumeChange = (volume) => {
            currentVolumeStore.setValue(volume);
            setUserPreference("volume", volume);
        };

        audioController.onPlayerStateChanged = (state) => {
            // 真正播起来了就重置连跳计数（正常听歌不会被上一首的失败拖累）
            if (state === PlayerState.Playing) {
                playbackLog("audio_playing", { currentTime: this.progress.currentTime }, this.currentMusic);
                this.consecutiveSkips = 0;
                // R6：成功起播 = 新的「失败聚合轮次」，概览计数与「已弹过」标记一并复位
                this.failureAggregator.reset();
                // 目标地址真的播起来了 → 切换成功，撤销看门狗
                if (this.pendingSwitch && this.pendingSwitch.url === this.currentMediaUrl) {
                    this.pendingSwitch = null;
                }
                if (this.currentMediaSource) {
                    this.lastGoodTrack = {
                        mediaSource: this.currentMediaSource,
                        quality: this.currentQuality,
                    };
                }
            }
            this.setPlayerState(state);
        };

        audioController.onError = async (type, reason) => {
            // 诊断：音频错误（code / message / 当前 url 摘要由主进程脱敏）
            try {
                const mediaError = (reason as { error?: { code?: number; message?: string } })?.error
                    ?? (reason as { code?: number; message?: string });
                playbackLog(
                    "audio_error",
                    {
                        type: String(type),
                        code: mediaError?.code ?? null,
                        message: mediaError?.message ?? (reason instanceof Error ? reason.message : String(reason ?? "")),
                        currentTime: this.progress.currentTime,
                    },
                    this.currentMusic,
                );
            } catch {
                // 诊断失败不影响播放
            }
            this.ee.emit(PlayerEvents.Error, audioController.musicItem, reason);
        };

        // 诊断：音频源设置 / 缓冲等待 / 缓冲停滞
        audioController.onSrcSet = (info) => {
            playbackLog(
                "audio_src_set",
                { url: info.url, cached: info.cached, forwarded: info.forwarded },
                this.currentMusic,
            );
        };
        audioController.onWaiting = () => {
            playbackLog("audio_waiting", { currentTime: this.progress.currentTime }, this.currentMusic);
        };
        audioController.onStalled = () => {
            playbackLog("audio_stalled", { currentTime: this.progress.currentTime }, this.currentMusic);
        };


        this.audioController = audioController;
    }

    public async setup() {
        // 1. Config
        const [repeatMode, rawCurrentMusic, currentProgress, volume] = [
            getUserPreference("repeatMode"),
            getUserPreference("currentMusic"),
            getUserPreference("currentProgress"),
            getUserPreference("volume"),
        ];
        /**
         * 重启后仍要用「选用的替代版本」取址 / 显示（R5 收口）。
         *
         * override 是本地持久化记录；这里在恢复现场的第一时间就解析一次，
         * 后续 `fetchMediaSource` / `setCurrentMusic` / `findMusicIndex` 全部用它。
         */
        const currentMusic = applyVersionOverride(rawCurrentMusic);
        /**
         * `currentQuality` 只允许四档（E27）。
         *
         * 历史版本可能把脚本的原生档位（`flac` / `master` / `320k` …）持久化进来；
         * 启动时**一次性清洗**：非法值回落 `playMusic.defaultQuality` 并记日志（写明原值），
         * 否则它会继续污染四档选择器、缓存键与预加载档位。
         */
        const rawPersistedQuality = getUserPreference("currentQuality");
        const fallbackQuality = AppConfig.getConfig("playMusic.defaultQuality");
        const defaultQuality = sanitizeUserQuality(rawPersistedQuality ?? fallbackQuality, fallbackQuality);
        if (rawPersistedQuality !== undefined && rawPersistedQuality !== defaultQuality) {
            logger.logInfo("currentQuality 持久化值非法，已回落默认档位", {
                raw: rawPersistedQuality,
                fallback: defaultQuality,
            });
        }
        /**
         * 队列同样按 override 解析：旧版本持久化的 `playList` 里可能还是原版，
         * 这里统一替换成替代版本（**只动播放队列快照，不碰歌单库**）。
         */
        const playList = applyVersionOverrides(
            ((await getUserPreferenceIDB("playList")) ?? []).filter((it) => !!it),
        );
        addSortProperty(playList);
        const deviceId = AppConfig.getConfig("playMusic.audioOutputDevice")?.deviceId;

        // 2. init audio controller
        this.createAudioController();
        this.setupEvents();

        // T43：回响埋点（只订阅既有事件，不改任何播放行为；幂等，HMR 不会重复订阅）
        attachPlayEventRecorder(this as unknown as IPlayEventSource);

        // 3. resume state
        musicQueueStore.setValue(playList);
        this.indexMap.update(playList);

        if (repeatMode) {
            this.setRepeatMode(repeatMode as RepeatMode);
        }

        this.setCurrentMusic(currentMusic);
        // 用 store 里的值（`setCurrentMusic` 内部已按 override 解析），否则原版 key 在替换后的队列里找不到
        this.currentIndex = this.findMusicIndex(this.currentMusic);
        // 把清洗后的四档**写回**内存与持久化（原值非法时这条就是修复动作）
        this.setCurrentQuality(defaultQuality);

        if (deviceId) {
            this.setAudioOutputDevice(deviceId);
        }

        if (volume !== null && volume !== undefined) {
            this.setVolume(volume);
        }

        // 4. reload lyric
        this.fetchCurrentLyric();

        // 5. fetch music source
        this.fetchMediaSource(currentMusic, defaultQuality).then(({ mediaSource, quality }) => {
            if (this.isCurrentMusic(currentMusic)) {
                this.setTrack(mediaSource, currentMusic, {
                    seekTo: currentProgress,
                    autoPlay: false,
                });
                this.setCurrentQuality(quality);
            }
        }).catch(voidCallback);
    }


    // 切换播放模式
    public toggleRepeatMode() {
        let nextRepeatMode = this.repeatMode;
        switch (nextRepeatMode) {
            case RepeatMode.Shuffle:
                nextRepeatMode = RepeatMode.Loop;
                break;
            case RepeatMode.Loop:
                nextRepeatMode = RepeatMode.Queue;
                break;
            case RepeatMode.Queue:
                nextRepeatMode = RepeatMode.Shuffle;
                break;
        }

        this.setRepeatMode(nextRepeatMode);
    }

    public async playIndex(index: number, options: IPlayOptions = {}) {
        const { refreshSource, restartOnSameMedia = true, seekTo, quality: intendedQuality, budgetMs } = options;
        if (index === -1 && this.musicQueue.length === 0) {
            // 播放列表为空
            return;
        }
        // 1. normalize index
        index = (index + this.musicQueue.length) % this.musicQueue.length;

        // 2. same media
        if (this.currentIndex === index && this.isCurrentMusic(this.musicQueue[index]) && !refreshSource) {
            if (restartOnSameMedia) {
                this.seekTo(0);
            }
            this.audioController.play();

            return;
        }

        // update music
        // 队列已在 `setMusicQueue` 解析过；这里再兜一次，防止外部直接改队列 store
        const nextMusicItem = applyVersionOverride(this.musicQueue[index]);
        this.setCurrentMusic(nextMusicItem);
        this.currentIndex = index;

        // 诊断：切歌（用户点击、自动连播都算；reason 区分来源）
        playbackLog(
            "switch_song",
            {
                index,
                queueLength: this.musicQueue.length,
                reason: options.source ?? "auto",
            },
            nextMusicItem,
        );

        this.setPlayerState(PlayerState.Buffering);
        this.audioController.prepareTrack?.(nextMusicItem);

        try {
            const { mediaSource, quality } = await this.fetchMediaSource(
                nextMusicItem,
                intendedQuality,
                undefined,
                budgetMs,
            );

            if (!mediaSource.url) {
                throw new Error("mediaSource.url is empty");
            }

            if (!this.isCurrentMusic(nextMusicItem)) {
                // should be aborted
                return;
            }

            this.setCurrentQuality(quality);
            this.setTrack(mediaSource, nextMusicItem, {
                seekTo,
                autoPlay: true,
            });

            // extra information
            const musicInfo = await PluginManager.callPluginDelegateMethod(
                {
                    platform: nextMusicItem.platform,
                },
                "getMusicInfo",
                nextMusicItem,
            ).catch(voidCallback);

            if (!(musicInfo && this.isCurrentMusic(nextMusicItem) && typeof musicInfo === "object")) {
                return;
            }

            this.setCurrentMusic({
                ...nextMusicItem,
                ...musicInfo,
                platform: nextMusicItem.platform,
                id: nextMusicItem.id,
            });

        } catch (e) {
            // 播放失败
            this.setCurrentQuality(AppConfig.getConfig("playMusic.defaultQuality"));
            this.audioController.reset();
            this.ee.emit(PlayerEvents.Error, nextMusicItem, e);
        }


    }

    public async playMusic(musicItem: IMusic.IMusicItem, options: IPlayOptions = {}) {
        if (!musicItem) {
            return;
        }
        /**
         * R6：用户主动发起一次播放 = 新的「失败聚合轮次」。
         * 清空连跳计数与「概览已弹过」标记，否则上一次全失败后、下一次播放的第一首失败
         * 会因为「同一轮已经弹过」而永远静默。
         */
        this.failureAggregator.reset();
        this.consecutiveSkips = 0;
        /**
         * **统一 override 解析（R5 收口）**：从歌单 / 搜索 / 面板双击原版时，
         * 必须先换成替代版本，再查队列下标 / 取址 / 显示。
         * 否则原版 key 在已替换的队列里找不到，会重复入队并播放原版。
         */
        musicItem = applyVersionOverride(musicItem);
        // 诊断：用户点击播放（来源由调用点透传，缺省 unknown）
        playbackLog(
            "play_click",
            {
                source: options.source ?? "unknown",
                queueIndex: this.findMusicIndex(musicItem),
            },
            musicItem,
        );
        // 用户主动点播 = 手动重试：复位「坏缓存自动重取」的冷却，允许立刻再走一次
        this.forgetCacheRetry(musicItem);
        const queueIndex = this.findMusicIndex(musicItem);
        if (queueIndex === -1) {
            // TODO: 用add代替
            const newQueue = [
                ...this.musicQueue,
                {
                    ...musicItem,
                    [timeStampSymbol]: Date.now(),
                    [sortIndexSymbol]: 0,
                },
            ];
            this.setMusicQueue(newQueue);
            await this.playIndex(newQueue.length - 1, options);
        } else {
            await this.playIndex(queueIndex, options);
        }
    }

    public async playMusicWithReplaceQueue(
        musicList: IMusic.IMusicItem[],
        musicItem?: IMusic.IMusicItem,
        options: IPlayOptions = {},
    ) {
        if (!musicList.length && !musicItem) {
            return;
        }
        // **统一 override 解析（R5 收口）**：整队列 + 指定起播项都先换成替代版本
        musicList = applyVersionOverrides(musicList);
        musicItem = musicItem ? applyVersionOverride(musicItem) : musicItem;

        /**
         * R6：跨平台同歌去重（默认开，`playback.dedupeAcrossPlatforms` 可关）。
         *
         * 搜索页四个平台返回同一首歌时，「播放全部」曾把 4 条都塞进队列。这里按
         * 「归一歌名 + 歌手集合 + 版本词 + 时长弱证据」合并成 1 条；分组内部保留各平台
         * 原始条目（`sources`），代表项优先「自身平台」（`musicItem` 所在平台），否则取第一个。
         *
         * **只改「进队列的这一份」**：不写歌单库、不删平台数据 —— 双击搜索里的某一行
         * 走的仍是 `playMusic(item)`，播的就是那一行的平台版本。
         */
        if (AppConfig.getConfig("playback.dedupeAcrossPlatforms") !== false) {
            const dedupeResult = dedupeAcrossPlatforms(musicList, {
                enabled: true,
                preferPlatform: musicItem?.platform,
            });
            if (dedupeResult.removed > 0) {
                logger.logInfo("[dedupe] 队列跨平台同歌合并", {
                    before: musicList.length,
                    after: dedupeResult.items.length,
                    removed: dedupeResult.removed,
                });
            }
            musicList = dedupeResult.items;
            if (musicItem) {
                musicItem = dedupeResult.representativeOf(musicItem);
            }
        }

        addSortProperty(musicList);
        if (this.repeatMode === RepeatMode.Shuffle) {
            musicList = shuffle(musicList);
        }
        musicItem = musicItem ?? musicList[0];
        // 诊断：整表替换播放队列
        playbackLog("queue_change", {
            action: "replace",
            count: musicList.length,
            source: options.source ?? "unknown",
        });
        this.setMusicQueue(musicList);
        await this.playMusic(musicItem, options);
    }

    public skipToPrev(source?: string) {
        if (this.isEmpty) {
            this.setCurrentMusic(null);
            this.currentIndex = -1;
            return;
        }
        if (source) {
            const target = this.musicQueue[(this.currentIndex - 1 + this.musicQueue.length) % this.musicQueue.length];
            playbackLog("play_click", { source, direction: "prev" }, target);
        }
        this.playIndex(this.currentIndex - 1, source ? { source } : {});
    }

    public skipToNext(source?: string) {
        if (this.isEmpty) {
            this.setCurrentMusic(null);
            this.currentIndex = -1;
            return;
        }
        if (source) {
            const target = this.musicQueue[(this.currentIndex + 1) % this.musicQueue.length];
            playbackLog("play_click", { source, direction: "next" }, target);
        }
        this.playIndex(this.currentIndex + 1, source ? { source } : {});
    }


    // 重置播放状态
    public reset() {
        this.audioController.reset();
        this.setMusicQueue([]);
        this.setCurrentMusic(null);
        this.resetProgress();
        this.currentIndex = -1;

    }

    public seekTo(seconds: number, source?: string) {
        playbackLog("seek", {
            from: this.progress.currentTime,
            to: seconds,
            source: source ?? "api",
        }, this.currentMusic);
        this.audioController.seekTo(seconds);
    }

    public pause(source?: string) {
        playbackLog("pause", { source: source ?? "api" }, this.currentMusic);
        this.audioController.pause();
        if (this.playerState !== this.audioController.playerState) {
            this.setPlayerState(this.audioController.playerState);
        }
    }

    public resume() {
        this.audioController.play();

        if (this.playerState !== this.audioController.playerState) {
            this.setPlayerState(this.audioController.playerState);
        }
    }

    public setVolume(volume: number) {
        this.audioController.setVolume(volume);
    }

    public addNext(musicItems: IMusic.IMusicItem | IMusic.IMusicItem[]) {
        let _musicItems: IMusic.IMusicItem[];
        if (Array.isArray(musicItems)) {
            _musicItems = musicItems;
        } else {
            _musicItems = [musicItems];
        }

        const now = Date.now();

        let duplicateIndex = -1;
        _musicItems.forEach((item, index) => {
            _musicItems[index] = {
                ...item,
                [timeStampSymbol]: now,
                [sortIndexSymbol]: index,
            };
            if (duplicateIndex === -1 && this.isCurrentMusic(item)) {
                duplicateIndex = index;
            }
        });

        if (duplicateIndex !== -1) {
            _musicItems = [
                _musicItems[duplicateIndex],
                ..._musicItems.slice(0, duplicateIndex),
                ..._musicItems.slice(duplicateIndex + 1),
            ];
        }


        const startPart = [];
        const tailPart = [];

        const oldQueue = this.musicQueue;
        const uniqueMap = createUniqueMap(_musicItems);

        for (let i = 0; i < oldQueue.length; ++i) {
            if (i <= this.currentIndex) {
                if (!uniqueMap.has(oldQueue[i])) {
                    startPart.push(oldQueue[i]);
                }
            } else {
                if (!uniqueMap.has(oldQueue[i])) {
                    tailPart.push(oldQueue[i]);
                }
            }
        }


        const newQueue = [
            ...startPart,
            ..._musicItems,
            ...tailPart,
        ];

        playbackLog("queue_change", {
            action: "add_next",
            count: _musicItems.length,
            queueLength: newQueue.length,
            source: "api",
        });
        this.setMusicQueue(newQueue);
    }


    public removeMusic(musicItems: IMusic.IMusicItem | IMusic.IMusicItem[] | number) {
        playbackLog("queue_change", {
            action: "remove",
            count: Array.isArray(musicItems) ? musicItems.length : 1,
            queueLength: this.musicQueue.length,
            source: "api",
        });
        if (Array.isArray(musicItems)) {
            const uniqueMap = createUniqueMap(musicItems);

            const newQueue = [];
            const oldQueue = this.musicQueue;

            for (let i = 0; i < oldQueue.length; i++) {
                const musicItem = oldQueue[i];
                if (uniqueMap.has(musicItem)) {
                    if (this.currentIndex === i) {
                        this.audioController.reset();
                        this.currentIndex = -1;
                        resetProgress();
                        this.setCurrentMusic(null);
                    }
                } else {
                    newQueue.push(musicItem);
                    if (this.currentIndex === i) {
                        this.currentIndex = newQueue.length - 1;
                    }
                }
            }
            this.setMusicQueue(newQueue);
        } else {

            const musicIndex = typeof musicItems === "number" ? musicItems : this.findMusicIndex(musicItems);
            if (musicIndex === -1) {
                return;
            }
            if (musicIndex === this.currentIndex) {
                this.audioController.reset();
                this.currentIndex = -1;
                resetProgress();
                this.setCurrentMusic(null);
            }

            const newQueue = [...this.musicQueue];
            newQueue.splice(musicIndex, 1);
            this.setMusicQueue(newQueue);
        }
    }


    /**
     * 切换音质。
     *
     * @param quality 四档抽象（协议层）
     * @param exactNative 指定原生档位（母带 / Hi-Res / flac…）——用户点哪一档就请求哪一档，
     *   不再走四档推导，否则「无损」和「Hi-Res」都会退化成 flac，点了看不出区别
     */
    public async setQuality(quality: IMusic.IQualityKey, exactNative?: string) {
        const currentMusic = this.currentMusic;
        // 切档是用户显式动作：复位坏缓存重取冷却（不同档位本来就是不同缓存文件）
        this.forgetCacheRetry(currentMusic);
        // 带了 exactNative 就不做「档位没变就跳过」的短路：同一档位换不同原生源也要重取
        if (currentMusic && (quality !== this.currentQuality || exactNative)) {
            const { mediaSource, quality: realQuality } = await this.fetchMediaSource(
                currentMusic,
                quality,
                exactNative,
            );
            /**
             * 换档看门狗。
             *
             * 只有「新地址 5 秒内没真正播起来」才算失败并回退；
             * 期间的一切 error 事件都不作数（那是旧音频被中断）。
             */
            const previous = this.lastGoodTrack;
            const targetUrl = String(mediaSource?.url ?? "");
            this.pendingSwitch = { url: targetUrl, previous };
            setTimeout(() => {
                if (this.pendingSwitch?.url !== targetUrl) {
                    // 期间又切了别的档，这个看门狗作废
                    return;
                }
                /**
                 * **真的播起来了就不算失败**。
                 *
                 * 只依赖 `Playing` 事件不够稳：某些源切换后事件会延迟甚至丢。
                 * 这里直接看事实——进度条有没有走、状态是不是 Playing。
                 */
                const actuallyPlaying =
                    this.playerState === PlayerState.Playing || this.progress.currentTime > 0.1;
                this.pendingSwitch = null;
                if (actuallyPlaying) {
                    return;
                }
                // 本地缓存文件放不出来 → 作废它，下次改走网络
                if (targetUrl.startsWith("melodock-cache://")) {
                    // 只有文件真的坏了才删；只是「没及时播起来」不要删好缓存
                    invalidateMediaCache(targetUrl, true);
                }
                if (!previous?.mediaSource?.url || !this.currentMusic) {
                    return;
                }
                toast.warn("这个档位播放失败，已回到原来的音质");
                this.setTrack(previous.mediaSource, this.currentMusic, {
                    seekTo: 0,
                    autoPlay: true,
                });
            }, 5000);
            if (this.isCurrentMusic(currentMusic)) {
                this.setTrack(mediaSource, currentMusic, {
                    seekTo: this.progress.currentTime ?? 0,
                    autoPlay: this.playerState === PlayerState.Playing,
                });
                this.setCurrentQuality(realQuality);
            }
        }
    }

    /**
     * 复位「坏缓存自动重取」的冷却记录。
     *
     * 自动化路径（缓存损坏 → 重取一次）需要节流；但用户手动点播 / 切档时
     * 必须能立刻再试 —— 否则「同一首只能自动重取一次」的旧行为会以另一种形式回来。
     *
     * @param item 目标歌曲（为空时不做任何事）
     */
    private forgetCacheRetry(item?: IMusic.IMusicItem | null): void {
        if (!item?.platform || !item.id) {
            return;
        }
        this.cacheRetriedAt.delete(`${item.platform}:${item.id}`);
    }

    public setRepeatMode(repeatMode: RepeatMode) {
        if (repeatMode === RepeatMode.Shuffle) {
            this.setMusicQueue(shuffle(this.musicQueue));
        } else if (this.repeatMode === RepeatMode.Shuffle) {
            this.setMusicQueue(sortByTimestampAndIndex(this.musicQueue, true));
        }
        repeatModeStore.setValue(repeatMode);
        setUserPreference("repeatMode", repeatMode);
        this.ee.emit(PlayerEvents.RepeatModeChanged, repeatMode);
    }

    public async setAudioOutputDevice(deviceId?: string) {
        try {
            await this.audioController.setSinkId(deviceId ?? "");
        } catch (e) {
            logger.logError("设置音频输出设备失败", e);
        }
    }

    public setMusicQueue(musicQueue: IMusic.IMusicItem[]) {
        /**
         * **统一 override 解析（R5 收口）**：队列里展示 / 持久化的永远是替代版本。
         *
         * 只替换播放队列这份**快照**，歌单库（musicStore / sheet）一个字节都不动；
         * 批量解析只读一次 localStorage，无记录时原样返回。
         */
        const resolvedQueue = applyVersionOverrides(musicQueue);
        musicQueueStore.setValue(resolvedQueue);
        setUserPreferenceIDB("playList", resolvedQueue);
        this.indexMap.update(resolvedQueue);
        // 当前歌曲也可能是原版（例如切队列时还没走 playMusic），同样按 override 定位
        this.currentIndex = this.findMusicIndex(applyVersionOverride(this.currentMusic));
        // R2：队列增删/替换后通知预加载器重算目标（addNext / removeMusic / append 都汇到这里）
        this.ee.emit(PlayerEvents.QueueChanged);
    }

    /**
     * 往播放队列**尾部追加**歌曲（不打断当前播放）。
     *
     * ## 解决什么
     *
     * 刷歌原来走「一批 30 首整体替换队列」，切到第 30 首之后 `playIndex` 的
     * 取模把下标绕回 0 —— 用户实测到的「听着听着又回到第一首」。
     *
     * 取模本身**不该改**：普通播放列表里手动点「下一首」循环整张列表是正确行为。
     * 该改的是刷歌队列永远不该走到尽头：快听完时往尾部再补一批，
     * 于是「下一首」永远有下一首。
     *
     * ## 边界
     *
     * 只动队列，**不触发播放、不改播放状态、不碰 `currentIndex`、不碰 audioController**。
     * `setMusicQueue` 末尾会用**当前歌曲对象**重新定位下标（不是按位置），
     * 而追加不改变已有元素的位置，所以追加前后 `currentIndex` 指向的仍是同一首。
     *
     * 去重 / 脏数据过滤见 `mergeQueueForAppend`（纯函数，有单测）。
     *
     * @param items 候选歌曲（可能含已在队列里的、缺 platform/id 的脏数据）
     * @returns 实际追加的条数（全部重复 / 全部非法时返回 0）
     */
    public appendMusicQueue(items: IMusic.IMusicItem[]): number {
        const { queue, appendedItems } = mergeQueueForAppend(this.musicQueue, items);
        if (appendedItems.length === 0) {
            // 没东西可加就直接返回：`setMusicQueue` 会同步音乐队列 store 并写一次 IDB，
            // 「内容一模一样」时写盘纯属浪费（刷歌每批都有可能全撞车）。
            return 0;
        }
        // 与新入队的那批一样补上排序属性：离开随机播放时 `sortByTimestampAndIndex`
        // 要靠时间戳把「后来的歌」排到原队列之后。
        addSortProperty(appendedItems);
        playbackLog("queue_change", {
            action: "append",
            count: appendedItems.length,
            queueLength: queue.length,
            source: "api",
        });
        this.setMusicQueue(queue);
        return appendedItems.length;
    }


    /**
     * 从内置平台取一份歌词（原始 LRC，未清洗）。
     *
     * 只有「去掉制作名单后还有正文」才算拿到 —— 有些平台的歌词文件里
     * 只有一串制作人名单，那种对用户等于没歌词，应该继续找下一个来源。
     *
     * @param target 平台 + 该平台上的 id
     * @returns 原始歌词；拿不到 / 平台不支持 / 只有名单 → `undefined`
     */
    private async loadBuiltinLyric(target: ILyricTarget): Promise<ILyric.ILyricSource | undefined> {
        try {
            const builtin = await PlatformAdapter.getLyric(target.platform, target.id);
            const rawLrc = builtin?.rawLrc ?? "";
            const translation = builtin?.translation ?? "";
            if (
                !hasLyricContent(stripLyricCredits(rawLrc)) &&
                !hasLyricContent(stripLyricCredits(translation))
            ) {
                return undefined;
            }
            return {
                rawLrc,
                translation: translation || undefined,
                // QRC 逐字时间轴（仅 QQ 音乐）；没有时 UI 按行时长均分推进
                charStarts: builtin?.charStarts,
            };
        } catch {
            // 内置接口失败：继续找下一个来源，不在这里中断
            return undefined;
        }
    }

    /**
     * 本地歌词 sidecar 门面（懒初始化）。
     *
     * fs 直连 preload 的 `fsUtil`（本地 `fs/promises`，不新增 IPC）；
     * userData 目录走 `appUtil.getPath("userData")`，取不到时缓存分支自动降级为空。
     */
    private get lyricSidecar(): LyricSidecarStore {
        if (!this._lyricSidecarStore) {
            const io: ILyricSidecarFs = {
                isFile: (filePath) => fsUtil.isFile(filePath),
                readFile: async (filePath, encoding) =>
                    // preload 的 `readFile` 签名被拍平成 Buffer；带编码时运行时是 string
                    (await fsUtil.readFile(filePath, encoding as any)) as unknown as string,
                writeFile: (filePath, data, encoding) => fsUtil.writeFile(filePath, data, encoding),
                mkdir: (dirPath) => fsUtil.mkdir(dirPath),
            };
            this._lyricSidecarStore = new LyricSidecarStore(io, () => appUtil.getPath("userData"));
        }
        return this._lyricSidecarStore;
    }

    /**
     * 本地歌的取词：**sidecar → 同目录 lrc → `lyrics/` 目录 → 内嵌标签 → 关联歌词 → 在线匹配**。
     *
     * 1. **我们落盘的 sidecar**：同目录带文件头的 `<文件名>.lrc` / `-tr.lrc`，
     *    或 `.mdc` 的 `userData/lyrics-cache/<key>.lrc` —— 它是上一次在线匹配的
     *    结果，通常带时间轴，比内嵌的静态文本更好用，所以排第一；
     * 2. **用户自己放的同名 lrc**（`.lrc` / `.LRC` / `.txt` 与 `-tr`）——
     *    与第 1 步共用同一次读盘，不重复读；本地文件，零网络；
     * 3. **用户的 `lyrics/` 目录规范**（`<musicDir>/lyrics/` 下的
     *    `<title>.lrc` / `<artist>/<title>.lrc` / `<artist>/<album>/<title>.lrc`
     *    与同层 `-tr.lrc`，候选由 `buildLyricDirCandidates` 给出）：同样是本地
     *    文件、零网络，排在关联歌词 / 插件之前；
     * 4. **内嵌标签**：扫描时从 ID3 读到的 `USLT` / `SYLT`（`rawLrc`）——
     *    静态整段、没有逐行时间轴，所以排在用户整理好的本地文件之后；
     * 5. **用户手动关联的歌词**（`getLinkedLyric`）：关联到的可能是在线平台的歌，
     *    这时才可能有一次插件请求 —— 是用户显式指定的，不属于「在线搜索」；
     * 6. 条目自带 `lrc` 地址时再交给插件层（本地条目几乎不会有）。
     *
     * 本方法**不发在线搜索**；都落空时返回 `undefined`，由
     * `resolveLocalOnlineLyric` 接着按 `.mdc` 的 `$$cacheKey` 直取或按元数据搜索。
     *
     * @param item 本地歌曲
     * @param options.allowLinked 是否允许走「手动关联歌词」（预加载时关掉）
     * @returns 原始歌词（未清洗）；一条都取不到返回 `undefined`
     */
    private async resolveLocalLyric(
        item: IMusic.IMusicItem,
        options: { allowLinked?: boolean } = {},
    ): Promise<ILyric.ILyricSource | undefined> {
        /** 内容可用判据：只有制作名单（或空）的本地文件视为没命中，继续试下一层 */
        const hasUsableLyric = (content: ILyricSidecarContent): boolean =>
            hasLyricContent(stripLyricCredits(content.rawLrc)) ||
            hasLyricContent(stripLyricCredits(content.translation));

        // 同目录 lrc（我们的落盘 + 用户自带的）/ userData 缓存一次性读出
        const sidecar = await this.lyricSidecar.read(item);
        const sidecarContent = sidecar && hasUsableLyric(sidecar) ? sidecar : undefined;

        // 1) 我们落盘的 sidecar 排最前（带时间轴，比内嵌静态文本更完整）
        if (sidecarContent?.isPersisted) {
            return {
                rawLrc: sidecarContent.rawLrc,
                translation: sidecarContent.translation,
            };
        }

        // 2) 用户自己放的同名 lrc（第 1 步已读盘，这里直接用结果）
        if (sidecarContent) {
            return {
                rawLrc: sidecarContent.rawLrc,
                translation: sidecarContent.translation,
            };
        }

        // 3) 用户的 lyrics/ 目录规范（本地文件、零网络；命中后只往 userData 缓存落一份）
        const dirLyric = await this.lyricSidecar.readFromLyricDir(item, hasUsableLyric);
        if (dirLyric) {
            // **不 await**：写盘可能慢，本次歌词已经拿在手里了
            void this.persistLyricDirSidecar(item, dirLyric);
            return {
                rawLrc: dirLyric.rawLrc,
                translation: dirLyric.translation,
            };
        }

        // 4) 内嵌标签：`rawLrc` 是扫描时拼好的（可能只有制作名单，交给清洗判据）
        if (hasLyricContent(stripLyricCredits(item.rawLrc))) {
            return {
                rawLrc: item.rawLrc as string,
                lrc: item.lrc,
            };
        }

        // 5) 用户手动关联的歌词（预加载不需要，避免为下一首做额外请求）
        if (options.allowLinked === false) {
            return undefined;
        }
        const linkedLyricItem = await getLinkedLyric(item);
        if (linkedLyricItem) {
            const linked = await PluginManager.callPluginDelegateMethod(
                linkedLyricItem,
                "getLyric",
                linkedLyricItem,
            );
            if (linked) {
                return linked;
            }
        }

        // 6) 条目自带歌词地址时才交给插件层（本地条目一般没有）
        if (item.lrc) {
            return (
                (await PluginManager.callPluginDelegateMethod(item, "getLyric", item)) ?? undefined
            );
        }
        return undefined;
    }

    /**
     * 本地歌的在线回落（档 2）—— 只在本地来源（sidecar / 同目录 lrc /
     * `lyrics/` 目录 / 内嵌标签 / 关联歌词）全部落空后调用。
     *
     * 顺序由 `buildLocalOnlineLyricPlan` 决定：
     * 1. **`.mdc` 播放缓存**：`$$cacheKey`（`${platform}:${songId}:${quality}`）
     *    反解出原平台 + 原 songId → **零搜索直取**，命中即用；
     * 2. 直取没命中 / 裸文件（无 `$$cacheKey`）：按歌名 + 歌手 + 时长跨平台搜索
     *    （复用 `searchSongIdOnPlatform` 的串行节流与按平台冷却，**不另造一套**）。
     *
     * 整条链路有 `LOCAL_LYRIC_ONLINE_TIMEOUT_MS`（4s）硬上限：本地歌不能让用户
     * 盯着「加载中」比「暂无歌词」还难受；超时只让本次放弃，底层请求仍由
     * `social-search` 的 8s 过期 / 限流冷却兜住，不会打爆配额。
     *
     * @param item 本地歌曲条目
     * @returns 命中的歌词 + 命中平台/id（落盘头注释要用）；超时 / 搜不到 / 平台接口空 → `undefined`
     */
    private async resolveLocalOnlineLyric(
        item: IMusic.IMusicItem,
    ): Promise<ILocalOnlineLyricMatch | undefined> {
        const plan = buildLocalOnlineLyricPlan({
            cacheKey: item["$$cacheKey"],
            originPlatform: item["$$originPlatform"],
            originId: item["$$originId"],
            songPlatform: item.platform,
        });
        if (plan.length === 0) {
            return undefined;
        }

        const deadline = Date.now() + LOCAL_LYRIC_ONLINE_TIMEOUT_MS;
        for (const attempt of plan) {
            if (Date.now() >= deadline) {
                return undefined;
            }

            let targetId = attempt.id;
            if (!targetId) {
                targetId = await this.withDeadline(
                    searchSongIdOnPlatform(
                        {
                            platform: item.platform,
                            id: item.id,
                            title: item.title,
                            artist: item.artist,
                            duration: item.duration,
                        },
                        attempt.platform,
                    ),
                    deadline,
                );
                if (!targetId) {
                    continue;
                }
            }

            const found = await this.withDeadline(
                this.loadBuiltinLyric({ platform: attempt.platform, id: targetId }),
                deadline,
            );
            if (found) {
                logRunEvent({
                    category: "lyric",
                    status: "ok",
                    title: `本地歌在线匹配歌词 · ${attempt.platform}`,
                    detail: attempt.id
                        ? `$$cacheKey 直取 ${attempt.platform}:${targetId}（零搜索）`
                        : `元数据搜索命中 ${attempt.platform}:${targetId}`,
                    song: formatSongLabel({
                        title: item.title,
                        artist: item.artist,
                        platform: item.platform,
                        id: item.id,
                    }),
                });
                return {
                    source: found,
                    platform: attempt.platform,
                    id: targetId,
                };
            }
        }

        return undefined;
    }

    /**
     * 给任意 Promise 加一个**绝对截止时间**。
     *
     * 超时只让调用方继续往下走，底层请求不会被取消（也不该取消：它可能刚好
     * 命中缓存、立即返回）。所有需要限时的外部请求都必须走这里，
     * 别在业务分支里散写 `setTimeout`。
     *
     * @param promise 原始异步任务
     * @param deadline 绝对截止时间（`Date.now()` 口径）
     * @returns 任务结果；超时 / 已过截止时间 → `undefined`
     */
    private async withDeadline<T>(
        promise: Promise<T>,
        deadline: number,
    ): Promise<T | undefined> {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            return undefined;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), remaining);
        });
        try {
            return await Promise.race([promise, timeout]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }

    /**
     * 把**在线匹配到的**歌词落盘成 sidecar，下次这首（含断网）零网络出词。
     *
     * 位置策略见 `lyric-sidecar.ts`：
     * - 普通本地文件 → 同目录 `<文件名>.lrc` / `<文件名>-tr.lrc`
     *   （与插件层 `getLyric` 的读取口径完全一致，用户能直接看到）；
     * - `.mdc` 播放缓存 / 同目录不可写 → `userData/lyrics-cache/<key>.lrc`
     *   （`key` 优先用 `$$cacheKey` 反解出的原平台原 id，如 `wy-29764473`）。
     *
     * 只写**不存在**的文件：用户自己放的 lrc / 手动改过的歌词绝不能被覆盖。
     * 全程静默：目录只读 / 外置盘拔出 / OneDrive 锁文件都只记一行日志，
     * 不弹错、不阻塞播放 —— 调用方也不要 `await`。
     *
     * @param item 本地歌曲条目
     * @param match 在线命中的歌词 + 来源平台/id（写进文件头）
     */
    private async persistLocalLyricSidecar(
        item: IMusic.IMusicItem,
        match: ILocalOnlineLyricMatch,
    ): Promise<void> {
        await this.persistLyricContent(
            item,
            {
                rawLrc: match.source.rawLrc ?? "",
                translation: match.source.translation,
            },
            { sourceLabel: `${match.platform}:${match.id}` },
        );
    }

    /**
     * `lyrics/` 目录命中的歌词 → **只写 userData 缓存**。
     *
     * 用户按目录规范整理的文件是**他的资产**：播放器只读不写，命中后把内容
     * 落一份到自己管理的 `userData/lyrics-cache/<key>.lrc`（带文件头，识别为
     * sidecar），下次播放直接命中第 1 条、连目录都不用再看。
     *
     * @param item 本地歌曲条目
     * @param content 目录里读到的歌词
     */
    private async persistLyricDirSidecar(
        item: IMusic.IMusicItem,
        content: ILyricSidecarContent,
    ): Promise<void> {
        await this.persistLyricContent(item, content, {
            sourceLabel: "lyrics-dir",
            target: "cache",
        });
    }

    /**
     * 落盘的统一实现（在线匹配 / `lyrics/` 目录共用同一套日志口径）。
     *
     * @param item 本地歌曲条目
     * @param content 歌词正文
     * @param options.sourceLabel 写进文件头的来源
     * @param options.target `auto`（同目录 → userData）或 `cache`（只写 userData）
     */
    private async persistLyricContent(
        item: IMusic.IMusicItem,
        content: ILyricSidecarContent,
        options: { sourceLabel: string; target?: "auto" | "cache" },
    ): Promise<void> {
        try {
            const result = await this.lyricSidecar.write(item, content, {
                sourceLabel: options.sourceLabel,
                target: options.target,
            });
            if (result.written.length > 0) {
                logRunEvent({
                    category: "lyric",
                    status: "ok",
                    title: "歌词已落盘（下次离线可用）",
                    detail: result.written.join("；"),
                });
            }
            if (result.failed.length > 0) {
                logRunEvent({
                    category: "lyric",
                    status: "fail",
                    title: "歌词落盘失败（目录可能只读）",
                    detail: result.failed
                        .map((failed) => `${failed.path}：${failed.reason}`)
                        .join("；"),
                });
            }
        } catch (error) {
            // 理论上不会走到这里（store 内部已吞掉所有异常），兜底防阻塞
            logRunEvent({
                category: "lyric",
                status: "fail",
                title: "歌词落盘异常（已忽略）",
                detail: error instanceof Error ? error.message : String(error),
            });
        }
    }

    /**
     * 为**非当前歌**预取歌词（预加载队列调用）。
     *
     * 与 `fetchCurrentLyric` 的区别：不写歌词 store、不弹任何提示，只把结果
     * 放进 `lyricSourceCache`。切到那首歌时 `fetchCurrentLyric` 直接命中缓存，
     * 用户不再看到「先暂无歌词、几秒后突然出现」。
     *
     * 只取内置歌词（wy / tx）、跨平台搜索，以及本地文件的歌词（内嵌标签 / 同名 lrc / lyrics 目录）；
     * **不走插件的在线取词**：插件歌词几乎都是空，预加载走插件只会白白拖慢队列。
     *
     * @param musicItem 要预取歌词的歌曲
     */
    public async preloadLyric(musicItem?: IMusic.IMusicItem | null): Promise<void> {
        if (!musicItem?.platform || !musicItem.id) {
            return;
        }
        // 当前歌走正常流程（它可能正在跨平台取址，等 meta）
        if (this.isCurrentMusic(musicItem)) {
            return;
        }
        const key = `${musicItem.platform}:${musicItem.id}`;
        if (this.lyricSourceCache.has(key) || this.lyricPreloading.has(key)) {
            return;
        }
        this.lyricPreloading.add(key);
        const startedAt = Date.now();
        try {
            // 本地歌只读 sidecar / 文件（同目录 lrc、lyrics/ 目录、内嵌标签），不做在线搜索；其余走内置 + 跨平台搜索
            const source = isLocalLyricPlatform(musicItem.platform)
                ? await this.resolveLocalLyric(musicItem, { allowLinked: false })
                : await this.resolveBuiltinLyricForSong(musicItem);
            if (source) {
                this.lyricSourceCache.set(key, { value: source, at: Date.now() });
                logRunEvent({
                    category: "lyric",
                    status: "ok",
                    title: "歌词预加载完成",
                    song: formatSongLabel({
                        title: musicItem.title,
                        artist: musicItem.artist,
                        platform: musicItem.platform,
                        id: musicItem.id,
                    }),
                    durationMs: Date.now() - startedAt,
                });
            }
        } catch {
            // 预加载失败不影响播放；下次切到这首歌时会重新取
        } finally {
            this.lyricPreloading.delete(key);
        }
    }

    /**
     * 预加载用的内置歌词解析：直接平台 → 跨平台搜索。
     *
     * 与播放时的区别：预加载时 `currentResolveMetaStore` 属于**当前播放的歌**，
     * 不能拿来判断候选平台；所以这里按「歌曲自身平台」起手，汽水/酷狗歌
     * 直接走跨平台搜索。
     *
     * @param item 歌曲
     * @returns 原始歌词（未清洗）；拿不到返回 `undefined`
     */
    private async resolveBuiltinLyricForSong(
        item: IMusic.IMusicItem,
    ): Promise<ILyric.ILyricSource | undefined> {
        const attempts = buildLyricAttemptPlan({
            songPlatform: item.platform,
            songId: item.id,
            actualPlatform: item.platform,
            actualId: item.id,
        });

        for (const attempt of attempts) {
            let targetId = attempt.id;
            if (!targetId) {
                targetId = await searchSongIdOnPlatform(
                    {
                        platform: item.platform,
                        id: item.id,
                        title: item.title,
                        artist: item.artist,
                        duration: item.duration,
                    },
                    attempt.platform,
                );
                if (!targetId) {
                    continue;
                }
            }
            const found = await this.loadBuiltinLyric({ platform: attempt.platform, id: targetId });
            if (found) {
                return found;
            }
        }

        return undefined;
    }

    public async fetchCurrentLyric(forceLoad = false) {
        const currentMusic = this.currentMusic;

        if (!currentMusic) {
            this.setCurrentLyric(null);
            return;
        }

        const currentLyric = this.lyric;
        if (!forceLoad && currentLyric && this.isCurrentMusic(currentLyric?.parser?.musicItem)) {
            return;
        }

        // 同一首歌的并发请求只跑一次（forceLoad 是「取址完成后必须重拉」，不受此限）
        const lyricLoadingKey = `${currentMusic.platform}:${currentMusic.id}`;
        if (!forceLoad && this.lyricLoadingKey === lyricLoadingKey) {
            return;
        }
        this.lyricLoadingKey = lyricLoadingKey;

        // 诊断：开始取歌词
        const lyricStartedAt = Date.now();
        playbackLog("lyric_start", { forceLoad }, currentMusic);

        try {
            /**
             * 预加载命中：直接构造解析器，一次网络请求都不发。
             *
             * 汽水歌的歌词要先跨平台搜索（节流 1.5s + 可能排队），现场取必然
             * 「先暂无歌词、几秒后才出来」。预加载把这一步提前到上一首播放期间，
             * 切歌时就能立刻显示。
             */
            const cachedLyric = this.lyricSourceCache.get(lyricLoadingKey);
            if (!forceLoad && cachedLyric && Date.now() - cachedLyric.at < 30 * 60_000) {
                const cachedRaw = stripLyricCredits(cachedLyric.value.rawLrc);
                const cachedTranslation = cachedLyric.value.translation
                    ? stripLyricCredits(cachedLyric.value.translation)
                    : undefined;
                if (hasLyricContent(cachedRaw) || hasLyricContent(cachedTranslation)) {
                    const parser = new LyricParser(cachedRaw, {
                        musicItem: currentMusic,
                        translation: cachedTranslation,
                        charStarts: cachedLyric.value.charStarts,
                    });
                    this.setCurrentLyric({
                        parser,
                        currentLrc: parser.getPosition(this.progress.currentTime || 0),
                    });
                    playbackLog(
                        "lyric_ok",
                        { source: "preload-cache", elapsedMs: Date.now() - lyricStartedAt },
                        currentMusic,
                    );
                    logRunEvent({
                        category: "lyric",
                        status: "ok",
                        title: "歌词命中预加载缓存",
                        song: formatSongLabel({
                            title: currentMusic.title,
                            artist: currentMusic.artist,
                            platform: currentMusic.platform,
                            id: currentMusic.id,
                        }),
                    });
                    return;
                }
            }

            /**
             * 歌词**全平台拉取**，不是只看歌单来源平台。
             *
             * 内置歌词接口只有 wy / tx 两家，而汽水 / 酷狗 / 咪咕导入的歌
             * 自己那一侧根本没有歌词实现。按「来源平台」去问永远是空 ——
             * 用户看到的就是「同样的音源在别的播放器里有歌词，这里没有」。
             *
             * 优先级：
             * 1. 实际播放平台 → 歌曲自身平台（都是 wy / tx 时零搜索）；
             * 2. 都没有就去**别的平台搜同一首歌**（复用社交数字的匹配判据）；
             * 3. 仍没有才退回插件（落雪脚本基本不实现 getLyric）。
             */
            const actualSource = pickActualSongSource(
                currentMusic,
                currentResolveMetaStore.getValue(),
            );
            const attempts = buildLyricAttemptPlan({
                songPlatform: currentMusic.platform,
                songId: currentMusic.id,
                actualPlatform: actualSource.platform,
                actualId: actualSource.id,
            });
            const lyricSongLabel = formatSongLabel({
                title: currentMusic.title,
                artist: currentMusic.artist,
                platform: currentMusic.platform,
                id: currentMusic.id,
            });

            /**
             * 取址还没完成、源平台又没有内置歌词（汽水 / 酷狗…）：先等。
             *
             * 取址链路会把这类歌映射到 wy / tx，届时 `currentResolveMetaStore`
             * 变化会再次触发本方法（见 `setupEvents` 里的监听）。
             * 抢在取址完成前搜索只会和取址链路抢网易云的搜索配额。
             *
             * **本地歌例外**：它的歌词就在文件里（同目录 lrc / lyrics 目录 / 内嵌标签），
             * 等取址只会把本地歌词挡在门外 —— 由 `shouldWaitForResolve` 放行。
             */
            if (
                shouldWaitForResolve({
                    songPlatform: currentMusic.platform,
                    fromResolveMeta: actualSource.fromResolveMeta,
                }) &&
                !this.lyricResolveWaitBypassed.has(lyricLoadingKey)
            ) {
                logRunEvent({
                    category: "lyric",
                    status: "info",
                    title: "歌词等待取址完成（当前只有源平台，没有内置歌词接口）",
                    song: lyricSongLabel,
                });
                this.setCurrentLyric({});
                /**
                 * ⚠️ **不能就此返回**：取址失败时 meta 永远不会写值，而唯一的补试入口是
                 * `currentResolveMetaStore` 的值变化回调 —— 两条路都断，歌词就一次都不试。
                 * 这个定时器是那条死路的出口（见 {@link scheduleLyricResolveFallback}）。
                 */
                this.scheduleLyricResolveFallback(currentMusic, lyricLoadingKey);
                return;
            }

            let lyricSource: ILyric.ILyricSource | undefined;

            /**
             * 本地歌走**本地优先**支线：
             * sidecar → 同目录 lrc → `lyrics/` 目录 → 内嵌标签 → 关联歌词 → 在线匹配。
             *
             * 1) 前五条是「已经有词」的确定性来源，不发任何网络请求
             *    （sidecar = 我们落盘的 `<name>.lrc` 或 `userData/lyrics-cache`；
             *    同名 lrc = 用户自己放的 `.lrc/.LRC/.txt`，两者一次读盘，不会重复读；
             *    `lyrics/` 目录 = `<musicDir>/lyrics/{<title>|<artist>|<artist>/<album>}/
             *    <title>.lrc` 三层，命中后只往 userData 缓存落一份，不动用户的目录）；
             * 2) 都取不到才回落到在线匹配（`.mdc` 用 `$$cacheKey` 零搜索直取，
             *    裸文件按歌名 + 歌手 + 时长搜索），整条链路 4s 上限；
             * 3) 在线命中后落盘 sidecar，下次（含断网）直接命中第 1 条；
             * 4) 全都取不到就落空（后面统一 `setCurrentLyric({})`），不影响播放；
             * 5) 本地歌不需要等取址 —— `shouldWaitForResolve` 已把它放行。
             */
            if (isLocalLyricPlatform(currentMusic.platform)) {
                logRunEvent({
                    category: "lyric",
                    status: "info",
                    title: "开始获取本地歌词",
                    detail:
                        "顺序：sidecar（落盘）→ 同目录 lrc → lyrics/ 目录 → 内嵌标签 → " +
                        "关联歌词 → 在线匹配（限 4s）",
                    song: lyricSongLabel,
                });
                lyricSource = await this.resolveLocalLyric(currentMusic);
                if (!this.isCurrentMusic(currentMusic)) {
                    return;
                }

                let matchedOnline = false;
                if (!lyricSource) {
                    const onlineMatch = await this.resolveLocalOnlineLyric(currentMusic);
                    if (!this.isCurrentMusic(currentMusic)) {
                        return;
                    }
                    matchedOnline = Boolean(onlineMatch);
                    if (onlineMatch) {
                        lyricSource = onlineMatch.source;
                        // 命中后立刻落盘：下次这首（含断网）走 sidecar 即可。
                        // **不 await**：外置盘 / 网络路径写文件可能很慢，不能让出词等写盘
                        // （store 内部吞掉所有异常，写失败只记日志，不会抛到外面）。
                        void this.persistLocalLyricSidecar(currentMusic, onlineMatch);
                    }
                }

                logRunEvent({
                    category: "lyric",
                    status: lyricSource ? "ok" : "fail",
                    title: "本地歌词获取结果",
                    detail: lyricSource
                        ? matchedOnline
                            ? "本地都没有，在线匹配命中"
                            : "命中本地 sidecar / 文件歌词"
                        : "sidecar / 同目录 lrc / lyrics 目录 / 内嵌标签 / 关联歌词 / 在线匹配都没有",
                    song: lyricSongLabel,
                });
            } else {
                logRunEvent({
                    category: "lyric",
                    status: "info",
                    title: "开始获取歌词",
                    detail:
                        `实际播放平台=${actualSource.platform || "-"}；` +
                        `尝试计划=${attempts
                            .map((item) => (item.id ? `${item.platform}:${item.id}` : `搜${item.platform}`))
                            .join(" → ") || "无"}`,
                    song: lyricSongLabel,
                });

                /**
                 * 1) 按计划逐个平台尝试。
                 *
                 * 普通歌：直接来源 → 跨平台搜索；
                 * 汽水歌：QQ（有现成 id 就直取，否则搜索）→ 网易，
                 * 与用户「汽水歌优先从 QQ 找歌词」的要求一致。
                 */
                for (const attempt of attempts) {
                    const startedAt = Date.now();
                    let targetId = attempt.id;
                    let searched = false;

                    if (!targetId) {
                        searched = true;
                        targetId = await searchSongIdOnPlatform(
                            {
                                platform: currentMusic.platform,
                                id: currentMusic.id,
                                title: currentMusic.title,
                                artist: currentMusic.artist,
                                duration: currentMusic.duration,
                            },
                            attempt.platform,
                        );
                        if (!this.isCurrentMusic(currentMusic)) {
                            return;
                        }
                        logRunEvent({
                            category: "lyric",
                            status: targetId ? "ok" : "fail",
                            title: `跨平台搜索歌词 · ${attempt.platform}`,
                            detail: targetId
                                ? `命中 ${attempt.platform}:${targetId}`
                                : "未匹配到同曲（或被限流）",
                            song: lyricSongLabel,
                            durationMs: Date.now() - startedAt,
                        });
                        if (!targetId) {
                            continue;
                        }
                    }

                    lyricSource = await this.loadBuiltinLyric({ platform: attempt.platform, id: targetId });
                    if (!this.isCurrentMusic(currentMusic)) {
                        return;
                    }
                    logRunEvent({
                        category: "lyric",
                        status: lyricSource ? "ok" : "fail",
                        title: `歌词请求（${searched ? "跨平台" : "直接来源"}）${attempt.platform}:${targetId}`,
                        detail: lyricSource ? "拿到歌词" : "没有歌词 / 接口失败",
                        song: lyricSongLabel,
                        durationMs: Date.now() - startedAt,
                    });
                    if (lyricSource) {
                        break;
                    }
                }

                // 2) 内置拿不到，退回插件（用户装了支持歌词的插件时才有效）
                if (!lyricSource) {
                    const linkedLyricItem = await getLinkedLyric(currentMusic);
                    if (linkedLyricItem) {
                        lyricSource = await PluginManager.callPluginDelegateMethod(
                            linkedLyricItem,
                            "getLyric",
                            linkedLyricItem,
                        );
                    }
                    if (!lyricSource && this.isCurrentMusic(currentMusic)) {
                        lyricSource = await PluginManager.callPluginDelegateMethod(
                            currentMusic,
                            "getLyric",
                            currentMusic,
                        );
                    }
                }
            }

            if (!this.isCurrentMusic(currentMusic)) {
                return;
            }

            // 原始歌词写入缓存：下次切回来 / 预加载直接命中
            if (lyricSource) {
                this.lyricSourceCache.set(lyricLoadingKey, {
                    value: lyricSource,
                    at: Date.now(),
                });
            }

            /**
             * 统一清洗（内置 / 插件都过一遍）：
             * 剥掉「作词 : 某某 / 出品：某某公司 / 未经许可不得翻唱」这类制作名单，
             * 只留歌词正文。只有时间标签、或只剩名单的歌词按「没有歌词」处理。
             */
            const cleanRaw = stripLyricCredits(lyricSource?.rawLrc);
            const cleanTranslation = lyricSource?.translation
                ? stripLyricCredits(lyricSource.translation)
                : undefined;

            logRunEvent({
                category: "lyric",
                status:
                    hasLyricContent(cleanRaw) || hasLyricContent(cleanTranslation) ? "ok" : "fail",
                title: "歌词获取结果",
                detail:
                    `原始长度=${lyricSource?.rawLrc?.length ?? 0}，` +
                    `清洗后长度=${cleanRaw.length}` +
                    (cleanTranslation ? `，翻译长度=${cleanTranslation.length}` : ""),
                song: lyricSongLabel,
            });

            if (!hasLyricContent(cleanRaw) && !hasLyricContent(cleanTranslation)) {
                playbackLog(
                    "lyric_fail",
                    {
                        reason: "no-content",
                        elapsedMs: Date.now() - lyricStartedAt,
                        rawLength: lyricSource?.rawLrc?.length ?? 0,
                    },
                    currentMusic,
                );
                // 没有歌词：置空后必须中断
                this.setCurrentLyric({});
                return;
            }
            playbackLog(
                "lyric_ok",
                {
                    source: "builtin-or-plugin",
                    elapsedMs: Date.now() - lyricStartedAt,
                    hasTranslation: Boolean(cleanTranslation),
                    rawLength: cleanRaw.length,
                },
                currentMusic,
            );
            const parser = new LyricParser(cleanRaw, {
                musicItem: currentMusic,
                translation: cleanTranslation,
                charStarts: lyricSource?.charStarts,
            });

            this.setCurrentLyric({
                parser,
                currentLrc: parser.getPosition(this.progress.currentTime || 0),
            });
        } catch (e) {
            logger.logError("歌词解析失败", e);
            playbackLog(
                "lyric_fail",
                { reason: e instanceof Error ? e.message : String(e), elapsedMs: Date.now() - lyricStartedAt },
                currentMusic,
            );
            this.setCurrentLyric({});
        } finally {
            // 只清自己设的 key（切歌后可能已被新歌覆盖，别误清）
            if (this.lyricLoadingKey === lyricLoadingKey) {
                this.lyricLoadingKey = "";
            }
        }


    }

    /**
     * 「等取址完成」的**超时兜底**：等满 {@link LYRIC_RESOLVE_WAIT_TIMEOUT_MS} 仍没有
     * 取址结果，就放弃等待、直接按跨平台搜索出词。
     *
     * ## 为什么需要它（这条路径以前是死路）
     *
     * 外部平台（汽水 / 波点 / 酷狗）的歌词要靠「取址把歌映射到 wy / tx」之后才能拿到。
     * 取址成功会写 `currentResolveMetaStore`，其值变化回调（见 `setupEvents`）会补试一次 ——
     * 但**取址全失败时 meta 永远不写**，回调永远不会来。于是歌放不出、歌词也永远不出，
     * 而歌词本来是**可以**独立拿到的（跨平台搜索走另一条网络路径）。
     *
     * ## 三重保护
     *
     * 1. **同一首歌只挂一个定时器**：重复调用直接覆盖，不会叠加出多次搜索；
     * 2. **回调里复核身份**：用户已经切歌（`isCurrentMusic` 为假）就什么都不做；
     * 3. **已经有歌词就放弃**：插件 / 别的路径已经给词时不再覆盖。
     *
     * @param musicItem 当时正在播的歌（用于复核身份）
     * @param lyricKey 歌词键（`platform:id`）
     */
    private scheduleLyricResolveFallback(musicItem: IMusic.IMusicItem, lyricKey: string): void {
        if (!lyricKey) {
            return;
        }
        // 同一首歌重复进入等待分支：清掉旧定时器再挂，避免多次兜底
        this.clearLyricResolveWaitTimer(lyricKey);
        const startedAt = Date.now();
        const timer = setTimeout(() => {
            this.lyricResolveWaitTimers.delete(lyricKey);
            if (!this.isCurrentMusic(musicItem)) {
                return;
            }
            if (this.lyric?.parser) {
                return;
            }
            if (!shouldGiveUpResolveWait({ waitedMs: Date.now() - startedAt })) {
                return;
            }
            logRunEvent({
                category: "lyric",
                status: "info",
                title: "取址未完成，改走跨平台搜索出词",
                detail: `等待 ${LYRIC_RESOLVE_WAIT_TIMEOUT_MS}ms 仍没有取址结果（取址失败时 meta 永远不会写）`,
                song: formatSongLabel({
                    title: musicItem.title,
                    artist: musicItem.artist,
                    platform: musicItem.platform,
                    id: musicItem.id,
                }),
            });
            // 放行这一次：跳过「等取址」分支，走跨平台搜索。
            this.lyricResolveWaitBypassed.add(lyricKey);
            void this.fetchCurrentLyric(true);
        }, LYRIC_RESOLVE_WAIT_TIMEOUT_MS);
        // Node / 浏览器实现差异：定时器对象上可能有 `unref`（Electron 主进程有、渲染层没有）
        (timer as unknown as { unref?: () => void }).unref?.();
        this.lyricResolveWaitTimers.set(lyricKey, timer);
    }

    /**
     * 清掉某个歌词键的等待兜底定时器。
     *
     * @param lyricKey 歌词键（`platform:id`）
     */
    private clearLyricResolveWaitTimer(lyricKey: string): void {
        const timer = this.lyricResolveWaitTimers.get(lyricKey);
        if (!timer) {
            return;
        }
        clearTimeout(timer);
        this.lyricResolveWaitTimers.delete(lyricKey);
    }

    /** 清掉所有等待兜底定时器（切歌 / 卸载时调用） */
    private clearAllLyricResolveWaitTimers(): void {
        for (const timer of this.lyricResolveWaitTimers.values()) {
            clearTimeout(timer);
        }
        this.lyricResolveWaitTimers.clear();
    }


    private async fetchMediaSource(
        musicItem: IMusic.IMusicItem,
        quality?: IMusic.IQualityKey,
        exactNative?: string,
        budgetMs?: number,
    ) {
        const defaultQuality = AppConfig.getConfig("playMusic.defaultQuality");
        // R4：自动播放（下一首/连播）延续用户当前档位；manual/explicit 优先
        const targetQuality = resolvePlaybackQuality(
            quality,
            this.currentQuality,
            defaultQuality,
        );

        // 0. 已下载文件优先（回归项：本地已下载不走网络，也不写失败记录）
        //    这段必须留在 track-player 内：它依赖 fsUtil 与下载内部数据，
        //    且"本地文件失败"应走既有的本地错误提示，而不是 playFailures。
        //
        //    ⚠️ 播放缓存文件（`.mdc`）必须排除：它带 16 字节魔数，只能由
        //    `melodock-cache://` 协议读（主进程跳魔数 + 支持 Range）。
        //    扫描器不会给它写 downloadData，但列表里可能存在历史数据/未来变体，
        //    所以这里再按标记与地址兜一次底 —— 被 `file://` 抢走只会静默解码失败。
        const isCacheFileItem =
            musicItem?.["$$cacheFile"] === true || isMediaCacheUrl(musicItem?.url);
        const downloadedData = isCacheFileItem
            ? undefined
            : getInternalData<IMusic.IMusicItemInternalData>(musicItem, "downloadData");
        if (downloadedData) {
            const { quality: downloadedQuality, path: _path } = downloadedData;
            if (await fsUtil.isFile(_path)) {
                return {
                    quality: downloadedQuality,
                    mediaSource: {
                        url: fsUtil.addFileScheme(_path),
                    },
                };
            }
        }

        // 1..5 全部收敛到 MediaSourceService（本地分支 / 去重 / lx 取址 / MF 兜底 / 失败落库）
        // 返回值形状保持 { quality, mediaSource }，上层 playIndex 等**不需要改**。
        // 取址失败时它抛 MediaSourceUnavailableError，由本方法上层按 playMusic.playError 处理。
        playbackLog(
            "quality_request",
            {
                key: `${musicItem.platform}:${musicItem.id}:${targetQuality}`,
                quality: targetQuality,
                exactNative: exactNative ?? null,
                budgetMs: budgetMs ?? null,
            },
            musicItem,
        );
        const fetchResult = await MediaSourceService.fetch(musicItem, targetQuality, {
            exactNative,
            // 切档失败时音频还在放旧的，别把「当前播放来自哪个源」清掉
            preserveMetaOnFailure: Boolean(exactNative),
            budgetMs,
            /**
             * R6：失败提示聚合开启时，**单首失败不再由 media-source 逐首弹**，
             * 改由播放器在「连续失败达阈值」时统一弹一次概览（见 Error 事件处理）。
             * 关闭 flag 时保持旧行为（逐首弹）。
             */
            silentFailureToast: AppConfig.getConfig("playback.failureAggregation") !== false,
        });

        // 诊断：实测音质 / 是否发生降档（meta 只在「当前这首 + 非探测」时可信）
        try {
            const meta = currentResolveMetaStore.getValue();
            const sameSongMeta =
                meta && meta.songPlatform === musicItem.platform && meta.songId === musicItem.id
                    ? meta
                    : null;
            const actualUrl = String(fetchResult?.mediaSource?.url ?? "");
            let forwarded = false;
            try {
                forwarded = Boolean(actualUrl) && new URL(actualUrl).searchParams.has("url");
            } catch {
                forwarded = false;
            }
            playbackLog(
                "quality_actual",
                {
                    requestedQuality: targetQuality,
                    quality: fetchResult?.quality,
                    native: sameSongMeta?.nativeQuality ?? fetchResult?.mediaSource?.nativeQuality ?? null,
                    format: sameSongMeta?.measured?.codec ?? fetchResult?.measured?.codec ?? null,
                    bitrate: sameSongMeta?.measured?.bitrate ?? fetchResult?.measured?.bitrate ?? null,
                    sampleRate: sameSongMeta?.measured?.sampleRate ?? fetchResult?.measured?.sampleRate ?? null,
                    size: fetchResult?.measuredBytes ?? sameSongMeta?.measuredBytes ?? null,
                    cached: isMediaCacheUrl(actualUrl) || actualUrl.startsWith("melodock-cache://"),
                    forwarded,
                },
                musicItem,
            );
            const actualNative = sameSongMeta?.nativeQuality ?? null;
            const exactNativeMissed = Boolean(exactNative) && Boolean(actualNative) && actualNative !== exactNative;
            if (fetchResult && (fetchResult.quality !== targetQuality || exactNativeMissed)) {
                playbackLog(
                    "quality_fallback",
                    {
                        from: targetQuality,
                        to: fetchResult.quality,
                        requestedNative: exactNative ?? null,
                        actualNative,
                    },
                    musicItem,
                );
            }
        } catch {
            // 诊断失败不影响播放
        }
        return fetchResult;
    }

    // 只读数据的设置
    private setCurrentMusic(musicItem: IMusic.IMusicItem | null) {
        /**
         * **统一 override 解析（R5 收口）**：`playIndex` / `playMusic` /
         * `playMusicWithReplaceQueue` / 重启恢复全部最终落到这里。
         * 解析后的替代版本会用于：
         * - `currentMusicStore`（播放页 / 播放条展示）
         * - `MusicChanged` 事件（歌词、数据源、社交信息都读当前歌曲）
         * - `setUserPreference("currentMusic")`（重启后仍生效）
         */
        const resolved = musicItem ? applyVersionOverride(musicItem) : null;
        if (!this.isCurrentMusic(resolved)) {
            // 切歌 = 上一首的「等取址」兜底全部作废（回调里还有身份复核，这里是双保险）
            this.clearAllLyricResolveWaitTimers();
            this.lyricResolveWaitBypassed.clear();
            // T43：先结算上一段播放（此时 currentMusicStore 还是旧值），再切换到新歌。
            // 这是「切歌」这条生命周期边界的唯一埋点派发处 —— 不要在 playMusic 里再插一次，
            // 否则一次播放会被记两条（幂等由 echo/recorder 的段级重入保护保证，见该文件注释）。
            this.ee.emit(PlayerEvents.PlayEventFlush);
            currentMusicStore.setValue(resolved);
            this.ee.emit(PlayerEvents.MusicChanged, resolved);
            this.fetchCurrentLyric();
            this.setCurrentLyric(null);

            if (resolved) {
                setUserPreference("currentMusic", resolved);
            } else {
                removeUserPreference("currentMusic");
            }
        } else {
            // 相同的歌曲，不需要额外触发事件
            currentMusicStore.setValue(resolved);
        }
    }

    private setProgress(progress: CurrentTime) {
        progressStore.setValue(progress);
        setUserPreference("currentProgress", progress.currentTime);
        // T09 落地时在此处新增：positionStore 的防抖写入（每 5s 一次，写"上次播放位置"）。
        // 当前无代码，勿在此处加逻辑。
        this.ee.emit(PlayerEvents.ProgressChanged, progress);
    }

    private setCurrentQuality(quality: IMusic.IQualityKey) {
        // 最后一道护栏（E27）：上游若再传原生档位，这里也不让它落到 store / 持久化。
        const safeQuality = sanitizeUserQuality(quality, this.currentQuality);
        if (safeQuality !== quality) {
            logger.logInfo("忽略非法 currentQuality 写入", { raw: quality, applied: safeQuality });
        }
        setUserPreference("currentQuality", safeQuality);
        currentQualityStore.setValue(safeQuality);
    }

    private setCurrentLyric(lyric?: ICurrentLyric) {
        const prev = this.lyric;
        currentLyricStore.setValue(lyric);

        if (lyric?.parser !== prev?.parser) {
            this.ee.emit(PlayerEvents.LyricChanged, lyric?.parser ?? null);
        } else if (lyric?.currentLrc !== prev?.currentLrc) {
            this.ee.emit(PlayerEvents.CurrentLyricChanged, lyric?.currentLrc ?? null);
        }
    }

    private setPlayerState(playerState: PlayerState) {
        playerStateStore.setValue(playerState);
        this.ee.emit(PlayerEvents.StateChanged, playerState);
    }

    // 获取音乐在播放列表中的下标
    private findMusicIndex(musicItem?: IMusic.IMusicItem | null) {
        if (!musicItem) {
            return -1;
        }
        return this.indexMap.indexOf(musicItem);
    }


    private resetProgress() {
        resetProgress();
        removeUserPreference("currentProgress");
    }

    private setTrack(mediaSource: IPlugin.IMediaSourceResult, musicItem: IMusic.IMusicItem, options: ITrackOptions = {
        autoPlay: true,
    }) {
        this.resetProgress();
        this.currentMediaUrl = String(mediaSource?.url ?? "");
        this.currentMediaSource = mediaSource;
        this.audioController.setTrackSource(mediaSource, musicItem);

        if (options.seekTo >= 0) {
            this.audioController.seekTo(options.seekTo);
        }

        if (options.autoPlay) {
            this.audioController.play();
        }
    }


    /**
     * 设置播放上下文。
     *
     * 调用时机：用户点歌单/搜索结果/推荐卡片开始播的那一刻。
     * **不要在切歌时调用**（会覆盖成"最后切换时的上下文"，回响就分不出桶了）。
     *
     * @param context 上下文
     */
    public setPlayContext(context: IPlayContext) {
        this.playContext = {
            type: context?.type ?? "unknown",
            sheetId: context?.sheetId,
            recommendPlatform: context?.recommendPlatform,
            recommendId: context?.recommendId,
        };
    }

    /**
     * 取当前播放上下文（T30 埋点用）。
     *
     * @returns 上下文副本（防止调用方改到内部状态）
     */
    public getPlayContext(): IPlayContext {
        return { ...this.playContext };
    }

    // 判断某首歌是否是当前播放的歌曲
    public isCurrentMusic(musicItem: IMusic.IMusicItem) {
        return isSameMedia(musicItem, this.currentMusic);
    }

}


export default new TrackPlayer();

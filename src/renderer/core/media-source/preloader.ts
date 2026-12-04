/**
 * @file renderer/core/media-source/preloader.ts
 * @description
 * 预加载（T08 Block B，ARCHITECTURE §3.14 / §3.14.4）。
 *
 * ## 三条硬约束
 * 1. **只订阅既有事件**：`trackPlayer.on(PlayerEvents.MusicChanged, ...)` + `trackPlayer.getMusicQueue()`（只读）。
 *    **不改 track-player**（R-14 限定它只有 4 处改动，其中没有"为预加载加钩子"这一项）。
 * 2. **不用 `setInterval` 轮询队列**：队列的手动增删没有事件，在 `MusicChanged` 与「播放开始」两个时机重算已足够。
 *    取舍：最坏情况多预热一首旧歌，代价可忽略。
 * 3. **预加载不写失败记录、不弹 Toast、不计熔断**，被抢占（abort）也一样（D-30）。
 *
 * ## 依赖全部注入
 * `new Preloader({ bridge, player, size })` —— 生产侧注入 `lxBridge` / `trackPlayer` / 配置值；
 * 单测注入 mock，不需要起 Electron。
 */
import logger from "@shared/logger/renderer";
import { setCurrentLyricSongKey } from "@/renderer/core/track-player/lyric-source";

/** 预加载依赖的"桥"（实际是 `lx-bridge`，单测注入 mock） */
export interface IPreloadBridge {
    setPreloadQueue(items: IMusic.IMusicItem[], currentIndex: number): Promise<void>;
    cancelPreload(reason: "music-changed" | "queue-changed" | "dispose"): Promise<void>;
}

/** 预加载依赖的"播放器"（实际是 `trackPlayer`，只读） */
export interface IPreloadPlayer {
    on(event: string, listener: (item: IMusic.IMusicItem | null) => void): void;
    off(event: string, listener: (item: IMusic.IMusicItem | null) => void): void;
    /** 当前队列（只读快照） */
    getMusicQueue(): IMusic.IMusicItem[];
    /** 当前播放曲（可选；队列变化时用它重新定位下标） */
    getCurrentMusic?: () => IMusic.IMusicItem | null;
}

/** 构造参数 */
export interface IPreloaderOptions {
    bridge: IPreloadBridge;
    player: IPreloadPlayer;
    /** 预加载长度（主进程读 AppConfig 后通过 IPC 决定实际截取；这里也传一份用于本地推算） */
    size: number;
    /** `PlayerEvents.MusicChanged` 的字面值（避免 import 循环，默认 "music-changed"） */
    musicChangedEvent?: string;
    /**
     * `PlayerEvents.QueueChanged` 的字面值（默认 "queue-changed"）。
     *
     * 队列增删/追加/整批替换后要重算预加载目标（R2），否则预加载永远停在切歌那一刻的队列上。
     */
    queueChangedEvent?: string;
    onError?: (message: string, error?: unknown) => void;
    /**
     * 歌词预加载（可选）。
     *
     * 与播放地址预加载同一个时机触发：汽水歌的歌词需要跨平台搜索（节流排队），
     * 现场取会「先暂无歌词、几秒后才出来」。提前在上一首播放时取好，
     * 切歌时直接命中缓存。
     */
    preloadLyric?: (item: IMusic.IMusicItem) => void;
    /**
     * 预加载生命周期上报（诊断日志用，可选）。
     *
     * 以回调注入而不是直接 import 诊断模块，保证本文件在 Node 单测里可被无副作用加载。
     */
    onPreloadEvent?: (event: { type: "trigger" | "cancel"; reason?: string; count?: number; currentIndex?: number; upcoming?: string[] }) => void;
}

/**
 * 预加载调度器。
 *
 * 用法（在渲染进程启动时）：
 * ```ts
 * const preloader = new Preloader({ bridge: lxBridge, player: trackPlayer, size: 2 });
 * preloader.attach();   // 幂等
 * // 卸载：preloader.detach();
 * ```
 */
export class Preloader {
    private readonly bridge: IPreloadBridge;

    private readonly player: IPreloadPlayer;

    private readonly size: number;

    private readonly musicChangedEvent: string;

    private readonly queueChangedEvent: string;

    private readonly onError?: (message: string, error?: unknown) => void;

    /** 歌词预加载（可选） */
    private readonly preloadLyric?: (item: IMusic.IMusicItem) => void;

    /** 预加载生命周期上报（可选） */
    private readonly onPreloadEvent?: IPreloaderOptions["onPreloadEvent"];

    /** 是否已订阅（attach 幂等的保护位） */
    private hasAttached = false;

    /** 最近一次 MusicChanged 的当前曲（队列变化时重新定位下标用） */
    private lastCurrent: IMusic.IMusicItem | null = null;

    /** 绑定后的监听器（detach 要用同一个引用，不能每次新建） */
    private readonly handleMusicChanged = (item: IMusic.IMusicItem | null): void => {
        this.lastCurrent = item;
        /**
         * 登记「当前曲」给歌词优先级用（R7）。
         *
         * `social-search` 的歌词通道据此把当前曲的搜索插到预加载歌词前面；
         * 必须**先登记再触发预加载**，否则下一首的预加载搜索会抢在登记前入队、
         * 被误当成 `current`（高优先），反而挤掉真正的当前曲。
         *
         * 传空串 = 清空（无当前曲）。
         */
        setCurrentLyricSongKey(item?.platform && item?.id ? `${item.platform}:${item.id}` : "");
        void this.onMusicChanged(item);
    };

    /** 队列变化监听（R2）：不 cancel，直接让主进程按新队列做差集 */
    private readonly handleQueueChanged = (): void => {
        void this.onQueueChanged();
    };

    public constructor(options: IPreloaderOptions) {
        this.bridge = options.bridge;
        this.player = options.player;
        this.size = Math.max(1, options.size);
        this.musicChangedEvent = options.musicChangedEvent ?? "music-changed";
        this.queueChangedEvent = options.queueChangedEvent ?? "queue-changed";
        this.onError = options.onError;
        this.preloadLyric = options.preloadLyric;
        this.onPreloadEvent = options.onPreloadEvent;
    }

    /**
     * 开始订阅（**幂等**：重复调用不会重复订阅）。
     */
    public attach(): void {
        if (this.hasAttached) {
            return;
        }
        this.hasAttached = true;
        this.player.on(this.musicChangedEvent, this.handleMusicChanged);
        this.player.on(this.queueChangedEvent, this.handleQueueChanged);
    }

    /**
     * 取消订阅（卸载/热重载）。
     */
    public detach(): void {
        if (!this.hasAttached) {
            return;
        }
        this.hasAttached = false;
        this.player.off(this.musicChangedEvent, this.handleMusicChanged);
        this.player.off(this.queueChangedEvent, this.handleQueueChanged);
        // 卸载时清空当前曲登记（避免残留的旧曲影响后续优先级判定）
        setCurrentLyricSongKey("");
        this.onPreloadEvent?.({ type: "cancel", reason: "dispose" });
        void this.bridge.cancelPreload("dispose").catch((error: unknown) => {
            this.onError?.("取消预加载失败", error);
        });
    }

    /**
     * 是否已订阅（单测断言 `attach()` 幂等）。
     *
     * @returns 是否订阅中
     */
    public isAttached(): boolean {
        return this.hasAttached;
    }

    /**
     * 当前歌曲变化时重算预加载目标。
     *
     * 顺序固定：**先 cancel 旧队列 → 再算 upcoming → 再 setPreloadQueue**。
     * 反过来会让"旧队列的请求占着 host 串行锁"，新歌反而更慢（D-30）。
     *
     * @param item 当前曲
     */
    private async onMusicChanged(item: IMusic.IMusicItem | null): Promise<void> {
        try {
            // ① 先让位：旧的预加载立刻取消（不写失败记录、不计熔断）
            if (item) {
                this.onPreloadEvent?.({ type: "cancel", reason: "music-changed" });
            }
            await this.bridge.cancelPreload("music-changed");
            if (!item) {
                return;
            }
            // ② 从既有队列推算 upcoming（只读，不在渲染进程复制一份队列）
            const queue = this.player.getMusicQueue() ?? [];
            const currentIndex = queue.findIndex(
                (candidate) => candidate.platform === item.platform && candidate.id === item.id,
            );
            if (currentIndex < 0) {
                return;
            }
            // ③ 交给主进程**整条队列 + 当前下标**
            //
            // 这里曾经传的是「已经切好片的 upcoming + 下标 0」，
            // 而主进程取的是 `items[currentIndex + offset]`（offset 从 1 开始），
            // 于是它跳过 upcoming[0]、只预热 upcoming[1] —— 最该预热的下一首永远不预热。
            // 主进程本来就会按自己的 size 截取，这里别再切一次。
            await this.bridge.setPreloadQueue(queue, currentIndex);

            // 诊断：预加载已触发（记录接下来要预热的歌曲键）
            try {
                const upcoming: string[] = [];
                for (let offset = 1; offset <= this.size; offset += 1) {
                    const candidate = queue[currentIndex + offset];
                    if (candidate?.platform && candidate?.id) {
                        upcoming.push(`${candidate.platform}:${candidate.id}`);
                    }
                }
                this.onPreloadEvent?.({
                    type: "trigger",
                    count: upcoming.length,
                    currentIndex,
                    upcoming,
                });
            } catch {
                // 诊断失败不影响预加载
            }

            /**
             * 歌词也按同一个时机预取。
             *
             * 最多 2 首：歌词跨平台搜索要和取址链路抢同一个平台的搜索配额，
             * 预取太多反而会把限流打出来（反效果）。fire-and-forget，
             * 失败不影响播放。
             */
            if (this.preloadLyric) {
                const lyricCount = Math.min(this.size, 2);
                for (let offset = 1; offset <= lyricCount; offset += 1) {
                    const song = queue[currentIndex + offset];
                    if (song) {
                        this.preloadLyric(song);
                    }
                }
            }
        } catch (error) {
            // 预加载失败只记日志：不 Toast、不写 playFailures
            logger.logError("预加载调度失败（不影响播放）", error as Error);
            this.onError?.("预加载调度失败", error);
        }
    }

    /**
     * 队列内容变化（`addNext` / `removeMusic` / `appendMusicQueue`）后重算预加载目标（R2）。
     *
     * 与 `onMusicChanged` 的差别：**不 cancel 旧队列** —— 主进程 `setPreloadQueue`
     * 自己会按新队列做差集，取消不再需要的项；这里 cancel 反而会打断仍然有效的预热。
     *
     * @returns void
     */
    private async onQueueChanged(): Promise<void> {
        try {
            const item = this.player.getCurrentMusic?.() ?? this.lastCurrent;
            if (!item?.platform || !item?.id) {
                return;
            }
            const queue = this.player.getMusicQueue() ?? [];
            const currentIndex = queue.findIndex(
                (candidate) => candidate.platform === item.platform && candidate.id === item.id,
            );
            if (currentIndex < 0) {
                return;
            }
            this.lastCurrent = item;
            await this.bridge.setPreloadQueue(queue, currentIndex);
        } catch (error) {
            logger.logError("队列变化后重算预加载失败（不影响播放）", error as Error);
            this.onError?.("队列变化后重算预加载失败", error);
        }
    }
}

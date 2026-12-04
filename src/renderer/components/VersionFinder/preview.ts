/**
 * @file renderer/components/VersionFinder/preview.ts
 * @description
 * 「试听」的隔离播放器（R5）。
 *
 * ## 硬约束（产品口径）
 * 1. 试听**不得**改动主队列、不得改 `currentIndex` —— 所以这里只提供 `pauseMain`，
 *    连 `resume` 都不注入，类型层面就杜绝「关闭小窗顺手续播」；
 * 2. 关闭小窗 / 切换候选 / 组件卸载都只 `stop()`，**不自动继续主播放**；
 * 3. 取址必须走隔离参数（`skipPlaybackCache` + `preserveMetaOnFailure` + `probeMode`）：
 *    - `probeMode` 让主进程不写「播放缓存」、不更新 `resolve meta`、不落失败记录；
 *    - 只借一条独立 `<audio>` 播放，播完即释放。
 *
 * 逻辑全部可注入依赖，便于单测验证「不碰队列 / 关闭不续播」。
 */

/** 试听状态机 */
export type PreviewStatus = "idle" | "loading" | "playing" | "paused" | "error";

/** 对外暴露的试听快照 */
export interface IPreviewSnapshot {
    status: PreviewStatus;
    /** 当前播放到的秒数 */
    currentTime: number;
    /** 候选总时长（秒，未知时为 0） */
    duration: number;
    /** 正在试听的候选 key（`platform:id`） */
    candidateKey: string | null;
    /** 错误信息（status=error 时） */
    error: string | null;
}

/** 试听依赖（全部可 mock） */
export interface IPreviewDeps {
    /** 暂停主播放（只暂停，**不允许**续播） */
    pauseMain: () => void;
    /** 取候选的可播地址 */
    fetchSource: (
        item: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
    ) => Promise<{ url?: string } | null | undefined>;
    /** 创建独立 `<audio>` */
    createAudio: () => HTMLAudioElement;
    /** 状态变化回调 */
    onState?: (snapshot: IPreviewSnapshot) => void;
}

export interface IPreviewController {
    /** 开始试听（会自动停掉上一个候选） */
    start: (item: IMusic.IMusicItem, quality: IMusic.IQualityKey) => Promise<void>;
    /** 停止并释放 audio（状态回到 idle） */
    stop: () => void;
    /** 关闭小窗：停止 + 释放，**绝不续播** */
    close: () => void;
    /** 拖动进度 */
    seek: (seconds: number) => void;
    /** 当前快照 */
    getSnapshot: () => IPreviewSnapshot;
    /** 组件卸载：释放所有监听 */
    dispose: () => void;
}

const idleSnapshot = (): IPreviewSnapshot => ({
    status: "idle",
    currentTime: 0,
    duration: 0,
    candidateKey: null,
    error: null,
});

function clampSeek(value: number, duration: number): number {
    if (!Number.isFinite(value) || value < 0) {
        return 0;
    }
    if (duration > 0 && value > duration) {
        return duration;
    }
    return value;
}

/**
 * 创建试听控制器。
 *
 * @param deps 依赖（主播放暂停 / 取址 / audio 工厂 / 状态回调）
 */
export function createPreviewController(deps: IPreviewDeps): IPreviewController {
    let snapshot = idleSnapshot();
    let audio: HTMLAudioElement | null = null;
    /** 代际号：切换候选时旧请求迟到不能抢占新候选 */
    let generation = 0;
    /** audio 事件监听解绑函数 */
    let detach: (() => void) | null = null;

    const emit = (patch: Partial<IPreviewSnapshot>): void => {
        snapshot = { ...snapshot, ...patch };
        deps.onState?.(snapshot);
    };

    const releaseAudio = (): void => {
        if (detach) {
            detach();
            detach = null;
        }
        if (!audio) {
            return;
        }
        try {
            audio.pause();
            // 清掉 src 并 load()，让浏览器停止网络请求、释放解码器
            audio.removeAttribute("src");
            audio.load();
        } catch {
            // 某些环境（单测 fake）实现不全，忽略即可
        }
        audio = null;
    };

    const stop = (): void => {
        generation += 1;
        releaseAudio();
        emit({ ...idleSnapshot() });
    };

    const start = async (item: IMusic.IMusicItem, quality: IMusic.IQualityKey): Promise<void> => {
        const token = ++generation;
        releaseAudio();

        const candidateKey = `${item.platform}:${item.id}`;
        emit({
            status: "loading",
            currentTime: 0,
            duration: typeof item.duration === "number" && item.duration > 0 ? item.duration : 0,
            candidateKey,
            error: null,
        });

        // ① 先暂停主播放（不改队列、不改 currentIndex）
        deps.pauseMain();

        let url: string | undefined;
        try {
            const result = await deps.fetchSource(item, quality);
            url = result?.url;
        } catch (error) {
            if (token !== generation) {
                return;
            }
            emit({
                status: "error",
                error: error instanceof Error ? error.message : String(error),
            });
            return;
        }

        // ② 迟到的旧请求直接丢弃
        if (token !== generation) {
            return;
        }
        if (!url) {
            emit({ status: "error", error: "EMPTY_MEDIA_SOURCE" });
            return;
        }

        const element = deps.createAudio();
        audio = element;

        const handleTime = () => {
            if (audio !== element) {
                return;
            }
            emit({
                currentTime: Number.isFinite(element.currentTime) ? element.currentTime : 0,
                duration:
                    Number.isFinite(element.duration) && element.duration > 0
                        ? element.duration
                        : snapshot.duration,
            });
        };
        const handleDuration = () => {
            if (audio !== element) {
                return;
            }
            if (Number.isFinite(element.duration) && element.duration > 0) {
                emit({ duration: element.duration });
            }
        };
        const handlePlay = () => {
            if (audio === element) {
                emit({ status: "playing" });
            }
        };
        const handlePause = () => {
            if (audio === element && snapshot.status === "playing") {
                emit({ status: "paused" });
            }
        };
        const handleEnded = () => {
            if (audio === element) {
                emit({ status: "paused", currentTime: 0 });
            }
        };
        const handleError = () => {
            if (audio === element) {
                emit({ status: "error", error: "AUDIO_ERROR" });
            }
        };

        element.addEventListener("timeupdate", handleTime);
        element.addEventListener("loadedmetadata", handleDuration);
        element.addEventListener("durationchange", handleDuration);
        element.addEventListener("play", handlePlay);
        element.addEventListener("pause", handlePause);
        element.addEventListener("ended", handleEnded);
        element.addEventListener("error", handleError);
        detach = () => {
            element.removeEventListener("timeupdate", handleTime);
            element.removeEventListener("loadedmetadata", handleDuration);
            element.removeEventListener("durationchange", handleDuration);
            element.removeEventListener("play", handlePlay);
            element.removeEventListener("pause", handlePause);
            element.removeEventListener("ended", handleEnded);
            element.removeEventListener("error", handleError);
        };

        element.src = url;
        try {
            await element.play();
        } catch {
            // 自动播放被拦截 / 解码失败：交给 error 事件与手动点击，不打断 UI
            if (audio === element && snapshot.status === "loading") {
                emit({ status: "paused" });
            }
        }
    };

    return {
        start,
        stop,
        close: stop,
        seek(seconds: number) {
            if (!audio) {
                return;
            }
            const target = clampSeek(seconds, Number.isFinite(audio.duration) ? audio.duration : 0);
            try {
                audio.currentTime = target;
                emit({ currentTime: target });
            } catch {
                // 忽略
            }
        },
        getSnapshot: () => snapshot,
        dispose() {
            stop();
            snapshot = idleSnapshot();
        },
    };
}
/**
 * @file renderer/core/media-source/resolve-progress.ts
 * @description
 * 取址进度与失败日志（订阅主进程推来的 `onResolveProgress` 事件）。
 *
 * ## 为什么需要
 * 一首歌卡十几秒没有反应，用户不知道在干什么。主进程编排层每试一个源都会发事件：
 * `start`（开始连这个源）→ `ok` / `fail`，最后 `finish`（整首有结果）。
 * 渲染侧把这串事件聚合成：「源」弹窗里每一行的实时状态 + 一份可回看的日志。
 *
 * ## 三条纪律
 * 1. **只保留当前这首歌的实时态**：历史都进日志，`session` 随时可被新歌覆盖；
 * 2. **失败要能被看见**：「源」按钮上的红点只统计**整首失败**，不是单源失败——
 *    单源失败是常态（降档换源就是为了这个），拿它报警会天天亮红灯；
 * 3. **订阅只建一次**：在 bootstrap 里 attach，组件只读 store。
 */
import Store from "@/common/store";
import LxRuntime, { type IResolveProgressEventLike } from "@shared/lx-runtime/renderer";
import { getResolvingSongKey } from "./resolve-key";
import { formatSongLabel, logRunEvent } from "@/renderer/core/diagnostics/run-log";

/** 歌曲键（`平台:id`）——与音质探测共用同一套键，避免两处写法不一致 */
export { songKeyOf } from "./tier-probe";

/** 单个源在本轮取址中的状态 */
export interface ISourceProgress {
    sourceId: string;
    scriptName?: string;
    platform?: string;
    quality?: string;
    status: "connecting" | "ok" | "fail";
    message?: string;
    /** 更新时间（排序 / 调试用） */
    at: number;
}

/** 当前这首歌的取址会话 */
export interface IResolveSession {
    songKey: string;
    title?: string;
    artist?: string;
    /** 是否还在找 */
    active: boolean;
    /** sourceId → 状态 */
    sources: Record<string, ISourceProgress>;
}

/** 一条历史记录（一首歌一条） */
export interface IResolveLogEntry {
    id: string;
    at: number;
    songKey: string;
    title?: string;
    artist?: string;
    /** 整首最终有没有取到 */
    ok: boolean;
    /** 命中/最后尝试的源名 */
    sourceName?: string;
    platform?: string;
    quality?: string;
    attemptCount: number;
    message?: string;
}

/** 当前会话（null = 没有在取址） */
export const resolveSessionStore = new Store<IResolveSession | null>(null);

/** 历史日志（最新在前，最多 200 条） */
export const resolveLogStore = new Store<IResolveLogEntry[]>([]);

/** 未读的失败条数（「源」按钮角标） */
export const resolveFailureUnreadStore = new Store<number>(0);

/** 日志上限：再多就没人看了，还会占内存 */
const LOG_LIMIT = 200;

let nextId = 1;

/** 各源本次尝试的开始时间（算耗时；key = 歌曲|源|档位） */
const attemptStartedAt = new Map<string, number>();

/**
 * 把取址进度写进「运行日志」（设置页的小窗）。
 *
 * 与下面的 UI 会话不同：**不过滤非当前歌** —— 预加载在后台取址也是真实请求，
 * 排查「为什么播不出来」时必须看得到。
 *
 * @param event 进度事件
 */
function logProgressToRunLog(event: IResolveProgressEventLike): void {
    if (!event?.songKey) {
        return;
    }
    const separator = event.songKey.indexOf(":");
    const song = formatSongLabel({
        title: event.title,
        artist: event.artist,
        platform: separator >= 0 ? event.songKey.slice(0, separator) : event.songKey,
        id: separator >= 0 ? event.songKey.slice(separator + 1) : "",
    });
    const attemptKey = `${event.songKey}|${event.sourceId ?? "-"}|${event.quality ?? "-"}`;
    const sourceName = event.scriptName ?? event.sourceId ?? "-";
    const target = `${event.platform ?? "-"}/${event.quality ?? "-"}`;
    // 探测（音质可用性探针）与播放取址必须能一眼分开：探测会故意去试没源的平台
    const prefix = event.probe ? "[探测] " : "";

    if (event.phase === "start") {
        attemptStartedAt.set(attemptKey, Date.now());
        logRunEvent({
            category: "resolve",
            status: "pending",
            title: `${prefix}取址 ${target} · ${sourceName}`,
            song,
        });
        return;
    }

    if (event.phase === "ok") {
        logRunEvent({
            category: "resolve",
            status: "ok",
            title: `${prefix}取址成功 ${target} · ${sourceName}`,
            song,
            durationMs: elapsedOf(attemptKey),
        });
        return;
    }

    if (event.phase === "fail") {
        logRunEvent({
            category: "resolve",
            status: "fail",
            title: `${prefix}取址失败 ${target} · ${sourceName}`,
            detail: event.message,
            song,
            durationMs: elapsedOf(attemptKey),
        });
        return;
    }

    // finish：整首的最终结论
    logRunEvent({
        category: "resolve",
        status: event.ok ? "ok" : "fail",
        title: event.ok
            ? `${prefix}取址完成（命中源：${event.scriptName ?? event.sourceId ?? "-"}）`
            : `${prefix}全部音源均失败（尝试 ${event.attemptCount ?? 0} 次）`,
        detail: event.message,
        song,
    });
}

/**
 * 取并清理一次尝试的耗时。
 *
 * @param key 尝试 key
 * @returns 耗时毫秒；没有 start 记录时 `undefined`
 */
function elapsedOf(key: string): number | undefined {
    const startedAt = attemptStartedAt.get(key);
    attemptStartedAt.delete(key);
    return startedAt ? Date.now() - startedAt : undefined;
}

/**
 * 处理一条进度事件。
 *
 * @param event 主进程推来的事件
 */
function handleProgress(event: IResolveProgressEventLike): void {
    if (!event?.songKey) {
        return;
    }
    // 先写运行日志（含预加载），再走「当前歌」的 UI 会话过滤
    logProgressToRunLog(event);
    /**
     * 探测（`probeMode`）到此为止：它不是播放取址。
     *
     * 音质探测会故意试「汽水这种没有音源的平台」，必然失败。以前这些失败
     * 会进入「源」会话和历史日志，角标一直亮红、列表里成片「全部音源均失败」，
     * 用户看到的就是「好几首歌光速报所有源都无法播放」。
     */
    if (event.probe) {
        return;
    }
    // 只认「当前正在为播放而取」的那首；后台预加载的进度一律丢弃
    const resolving = getResolvingSongKey();
    if (resolving && event.songKey !== resolving) {
        return;
    }

    if (event.phase === "finish") {
        const session = resolveSessionStore.getValue();
        const isCurrent = session?.songKey === event.songKey;
        if (isCurrent && session) {
            resolveSessionStore.setValue({ ...session, active: false });
        }

        /**
         * **只记「整首全失败」**。
         *
         * 单源失败是常态（降档、换源本来就是干这个的），记进日志只会刷屏。
         * 用户要的是一条干净清单：哪些歌**所有音源所有档位都试过了还是放不出来**。
         *
         * 预加载在后台解析后面的歌时也会发 finish —— 那些失败同样要记，
         * 并且角标要亮：等播到那首时会直接跳过，用户得能看到原因。
         */
        if (event.ok === false) {
            pushLog({
                id: `log-${nextId++}`,
                at: Date.now(),
                songKey: event.songKey,
                title: event.title ?? session?.title,
                artist: event.artist ?? session?.artist,
                ok: false,
                attemptCount: event.attemptCount ?? 0,
                message: event.message,
            });
        }
        return;
    }

    const prev = resolveSessionStore.getValue();
    // 换歌了：整块重置（预加载的其它歌进度不进 UI）
    const session: IResolveSession =
        prev && prev.songKey === event.songKey
            ? prev
            : {
                songKey: event.songKey,
                title: event.title,
                artist: event.artist,
                active: true,
                sources: {},
            };

    if (!event.sourceId) {
        return;
    }

    const source: ISourceProgress = {
        sourceId: event.sourceId,
        scriptName: event.scriptName,
        platform: event.platform,
        quality: event.quality,
        status: event.phase === "start" ? "connecting" : event.phase === "ok" ? "ok" : "fail",
        message: event.message,
        at: Date.now(),
    };

    resolveSessionStore.setValue({
        ...session,
        title: session.title ?? event.title,
        artist: session.artist ?? event.artist,
        // 只要有新的 start 就重新标记为进行中
        active: event.phase === "start" ? true : session.active,
        sources: { ...session.sources, [event.sourceId]: source },
    });
}

/**
 * 追加一条日志。
 *
 * @param entry 记录
 */
function pushLog(entry: IResolveLogEntry): void {
    const list = resolveLogStore.getValue();
    resolveLogStore.setValue([entry, ...list].slice(0, LOG_LIMIT));
    if (!entry.ok) {
        resolveFailureUnreadStore.setValue(resolveFailureUnreadStore.getValue() + 1);
    }
}

/** 标记日志已读（角标清零） */
export function markResolveLogRead(): void {
    resolveFailureUnreadStore.setValue(0);
}

/** 清空日志（调试用 / 用户手动清） */
export function clearResolveLog(): void {
    resolveLogStore.setValue([]);
    resolveFailureUnreadStore.setValue(0);
}

/** 是否已订阅（幂等保护） */
let attached = false;

/**
 * 订阅取址进度（幂等，应用启动时调一次）。
 *
 * @returns 取消订阅函数（主要给单测 / 热重载用）
 */
export function attachResolveProgress(): () => void {
    if (attached) {
        return () => undefined;
    }
    attached = true;
    const off = LxRuntime.onResolveProgress(handleProgress);
    return () => {
        attached = false;
        off();
    };
}

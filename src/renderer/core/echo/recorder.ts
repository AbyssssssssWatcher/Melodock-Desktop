/**
 * @file renderer/core/echo/recorder.ts
 * @description
 * 播放事件埋点（T43，ARCHITECTURE-v2 §5.4）：把「一次播放」收成一条 `playEvents` 记录。
 *
 * ## 三条硬规则
 * 1. **`playedSec` 只来自 `PlayedTimer`**（播放态墙钟累计），绝不用 `endedAt - startedAt`；
 * 2. **门限**：`playedMs >= threshold` 才写。`threshold = duration>0 ? min(30s, duration*500) : 30s`；
 * 3. **会话切分**：`startedAt - prevEndedAt > SESSION_GAP_MS(15min)` → 新 `sessionId`，
 *    否则沿用上一条的（供 T44 算「一口气听了多久」）。
 *
 * ## 一次播放 = 一个「播放段」（segment）
 * `flush()` 是 `async`，但「消费一段播放」必须**全部同步完成**：读到 `playedMs` 后
 * 立刻 `timer.reset()`、推进 `startedAt`、推进会话锚点，再去 `await` 写库。
 *
 * 旧实现把这三项放在 `await flushPlayEvent(...)` **之后**，而 `PlayedTimer.onEnd()`
 * 只结算开区间、不清空 `accumulatedMs`。修复前一次「自然播完」会在同一个同步栈里
 * 级联 3 次结算：`onEnded` 的 `PlayEventFlush`、`setCurrentMusic` 的 `PlayEventFlush`、
 * 以及 `MusicChanged` 订阅里主动调的一次 `flush()`；三次都在第一个 `await` 返回前
 * 执行，于是三次都读到同一份累计时长、各写一条仅 `id` 不同的事件 ——
 * 这就是「回响里每首歌都显示 3 次」的根因。修复后播放器只派发 2 次 `PlayEventFlush`。
 *
 * 现在用「段号 + 一次性结算标记」做重入保护：同一段只结算一次，同一事件级联里的
 * N 次 `flush()` 复用同一个结算 Promise（最多写 1 条）。段号在
 * `handleMusicChanged` 或「结算后重新收到 `StateChanged(Playing)`」时推进 ——
 * 后者是单曲循环（自然播完不发 `MusicChanged`）的解锁点，保证不会被永久锁死。
 *
 * ## 为什么不在这里 import 播放器
 * 本文件是**纯逻辑 + 端口注入**（不碰 Dexie、不碰 track-player），单测可离线跑：
 * - 写库经 `IEchoEventWriter` 端口（生产实现在 `echo/singleton.ts`）；
 * - 播放器事件由 `singleton` 转成 `handleMusicChanged / handlePlayState / handleSeek / flush` 调用。
 */

import { ECHO } from "./consts";
import type { IPlayedTimer } from "./played-timer";

/** 播放上下文（与 `IPlayEvent.context` 对齐） */
export interface IRecordContext {
    type: "sheet" | "search" | "history" | "local" | "queue" | "recommend";
    id?: string;
}

/** 写库端口（生产用 Dexie；单测用内存数组） */
export interface IEchoEventWriter {
    /** 写入一条播放事件 */
    addPlayEvent(event: IEcho.IPlayEvent): Promise<void>;
    /** 首次播放记录（**已存在则不覆盖** `firstPlayedAt`） */
    ensureFirstSeen(key: string, firstPlayedAt: number): Promise<void>;
}

/** 埋点依赖 */
export interface IRecorderDeps {
    /** 写库端口 */
    writer: IEchoEventWriter;
    /** id 生成（默认 `nanoid` 由 singleton 注入） */
    id: () => string;
    /** 墙钟（`startedAt / endedAt / hour` 用它；默认 `Date.now`） */
    now?: () => number;
    /** 单调时钟（`playedSec` 用它；默认 `performance.now`，单测注入） */
    monoNow?: () => number;
    /** 读取当前播放上下文（生产注入 `trackPlayer.getPlayContext`） */
    getContext?: () => IRecordContext;
}

/** `flushPlayEvent` 的入参 */
export interface IFlushInput {
    /** 歌曲 */
    musicItem: IMusic.IMusicItem;
    /** 本次播放开始时间（墙钟） */
    startedAt: number;
    /** 本次播放结束时间（墙钟） */
    endedAt: number;
    /** **播放态**累计毫秒（来自 `PlayedTimer`，不含暂停） */
    playedMs: number;
    /** 播放上下文 */
    context: IRecordContext;
    /** 上一条事件的结束时间（用于会话切分） */
    prevEndedAt?: number;
    /** 上一条事件的 sessionId */
    lastSessionId?: string;
}

/**
 * 门限（毫秒）：**播放满多久才算「听了一次」**。
 *
 * - 时长已知：`min(30s, 时长的一半)` —— 20 秒的歌门限是 **10 秒**，不是 500 毫秒；
 * - 时长缺失/非法：`30s`。
 *
 * @param durationSec 歌曲时长（秒；0/undefined 视为未知）
 * @returns 门限毫秒
 */
export function computeThresholdMs(durationSec: number): number {
    const duration = Number(durationSec);
    if (Number.isFinite(duration) && duration > 0) {
        return Math.min(ECHO.LISTEN_MIN_MS, duration * 500);
    }
    return ECHO.LISTEN_MIN_MS;
}

/**
 * **纯计算**：按门限 / 完播 / 切走 / 会话切分构造一条播放事件（不写库）。
 *
 * 从 `flushPlayEvent` 拆出来的原因：`flush()` 必须在任何 `await` **之前**同步拿到
 * `sessionId`，才能同步推进 `lastEndedAt / lastSessionId`，使并发结算不可能互相覆盖
 * 会话锚点。门限、完播、切走、firstSeen 的口径与原实现逐字保持一致。
 *
 * @param input 本次播放
 * @param deps 依赖（只用到 id 生成器）
 * @returns 构造好的事件；未达门限返回 null
 */
export function buildPlayEvent(
    input: IFlushInput,
    deps: Pick<IRecorderDeps, "id">,
): IEcho.IPlayEvent | null {
    const durationSec = Number(input.musicItem?.duration) > 0 ? Number(input.musicItem.duration) : 0;
    const thresholdMs = computeThresholdMs(durationSec);

    // 门限未达：什么也不写（误触 / 试听几秒不算一次）
    if (!(input.playedMs >= thresholdMs) || input.playedMs <= 0) {
        return null;
    }

    const playedSec = Math.max(0, Math.round(input.playedMs / 1000));
    const completed = durationSec > 0 && input.playedMs >= durationSec * 1000 * ECHO.COMPLETE_RATIO;
    const skipped =
        !completed &&
        durationSec > 0 &&
        playedSec >= ECHO.SKIP_EVENT_MIN_SEC &&
        playedSec / durationSec < ECHO.SKIP_EVENT_RATIO;

    // 会话切分：与「上一条事件的结束时间」相隔超过 15min 才算另一口气
    const isNewSession =
        input.prevEndedAt === undefined ||
        !input.lastSessionId ||
        input.startedAt - input.prevEndedAt > ECHO.SESSION_GAP_MS;
    const sessionId = isNewSession ? deps.id() : (input.lastSessionId ?? deps.id());

    return {
        id: deps.id(),
        platform: input.musicItem.platform,
        musicId: input.musicItem.id,
        title: input.musicItem.title,
        artist: input.musicItem.artist,
        // 专辑名也存一份：刷歌的「专辑扩展」与回响的 TOP 专辑都靠它
        album: typeof input.musicItem.album === "string" ? input.musicItem.album : undefined,
        albumId:
            typeof input.musicItem.albumId === "string" ? input.musicItem.albumId : undefined,
        artwork: input.musicItem.artwork,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        playedSec,
        duration: durationSec,
        completed,
        skipped,
        context: input.context.type,
        contextId: input.context.id,
        // 派生字段：写事件时算好，报告期不再重复解析时间
        hour: new Date(input.startedAt).getHours(),
        sessionId,
    };
}

/**
 * 把构造好的事件落库（写事件 + 首次播放记录）。
 *
 * @param event 已构造的事件
 * @param deps 依赖（写库端口）
 */
export async function persistPlayEvent(
    event: IEcho.IPlayEvent,
    deps: Pick<IRecorderDeps, "writer">,
): Promise<void> {
    await deps.writer.addPlayEvent(event);
    // 首次播放：只在不存在时写，重复播放不覆盖（新发现占比的根基）
    await deps.writer.ensureFirstSeen(`${event.platform}:${event.musicId}`, event.startedAt);
}

/**
 * 达到门限就落一条播放事件，否则返回 `null`（不写库）。
 *
 * 保留为公开 API（`singleton.ts` 有 re-export，外部可能直接调用）。
 * `createPlayEventRecorder` 内部改用 `buildPlayEvent + persistPlayEvent`，
 * 以便在任何 `await` 之前同步消费播放段。
 *
 * @param input 本次播放
 * @param deps 依赖（端口 + 时钟 + id）
 * @returns 写入的事件；未达门限返回 null
 */
export async function flushPlayEvent(
    input: IFlushInput,
    deps: Pick<IRecorderDeps, "writer" | "id" | "now">,
): Promise<IEcho.IPlayEvent | null> {
    const event = buildPlayEvent(input, deps);
    if (!event) {
        return null;
    }
    await persistPlayEvent(event, deps);
    return event;
}

/** 播放事件记录器 */
export interface IPlayEventRecorder {
    /**
     * 切歌（`MusicChanged`）。`null` = 停止/清空。
     *
     * ⚠️ 调用顺序约定：播放器先派发 `PlayEventFlush`，再派发 `MusicChanged`。
     * 这样「先结算上一首，再开启新一首」。
     *
     * @param item 新歌曲
     */
    handleMusicChanged(item: IMusic.IMusicItem | null): void;
    /**
     * 播放态变化（`Playing` → true，其余 → false）。
     *
     * @param playing 是否在播放
     */
    handlePlayState(playing: boolean): void;
    /**
     * 进度跳转（不改变已累计时长）。
     *
     * @param to 跳转到秒数
     */
    handleSeek(to: number): void;
    /**
     * 结算当前播放（`PlayEventFlush`）。可达门限才写库。
     *
     * @returns 写入的事件；未达门限/无歌曲返回 null
     */
    flush(): Promise<IEcho.IPlayEvent | null>;
}

/**
 * 造一个播放事件记录器。
 *
 * @param deps 依赖
 * @param timer 计时器（默认新建，单测可注入）
 * @returns 记录器
 */
export function createPlayEventRecorder(
    deps: IRecorderDeps,
    timer: IPlayedTimer,
): IPlayEventRecorder {
    const now = deps.now ?? ((): number => Date.now());
    const monoNow = deps.monoNow ?? ((): number => performance.now());

    let currentItem: IMusic.IMusicItem | null = null;
    let startedAt = 0;
    let lastEndedAt: number | undefined;
    let lastSessionId: string | undefined;

    /**
     * 当前「播放段」编号（单调递增）。
     * 一段 = 当前歌从开始播放到被 `flush()` 结算为止。
     */
    let segmentSeq = 0;
    /** 一次性结算标记：已被认领结算的段号（-1 = 尚未结算过任何段） */
    let settledSeq = -1;
    /** 最近一次结算的结果，供同一段的重入 `flush()` 复用（最多写 1 条） */
    let lastSettlement: Promise<IEcho.IPlayEvent | null> | null = null;
    /**
     * 本段已结算、正等待播放器重新进入 `Playing`。
     *
     * 单曲循环（`RepeatMode.Loop`）自然播完后不会发 `MusicChanged`，只发
     * `StateChanged(Playing)`；那时必须开启新段，否则重入保护会把后续播放锁死。
     */
    let awaitingReplay = false;

    const readContext = (): IRecordContext => {
        const raw = deps.getContext?.();
        // `IPlayContext.type` 有 `unknown`（入口没标），事件口径只有六值 → 归到 queue（最中性的默认）
        if (!raw || raw.type === ("unknown" as never)) {
            return { type: "queue" };
        }
        return raw;
    };

    /** 开启新的播放段：换段号、清表、重置墙钟起点 */
    const startNewSegment = (): void => {
        segmentSeq += 1;
        awaitingReplay = false;
        timer.reset();
        startedAt = now();
    };

    return {
        handleMusicChanged(item: IMusic.IMusicItem | null): void {
            currentItem = item;
            startNewSegment();
        },

        handlePlayState(playing: boolean): void {
            if (!currentItem) {
                return;
            }
            if (playing) {
                if (awaitingReplay) {
                    // 单曲循环解锁点：结算后只再发 StateChanged(Playing)，
                    // 这里开启新段，下一次 flush 才能正常累计并写出一条事件。
                    startNewSegment();
                }
                timer.onPlay(monoNow());
            } else {
                timer.onPause(monoNow());
            }
        },

        handleSeek(to: number): void {
            if (!currentItem) {
                return;
            }
            timer.onSeek(monoNow(), to);
        },

        async flush(): Promise<IEcho.IPlayEvent | null> {
            if (!currentItem) {
                return null;
            }

            // ① 重入保护：同一播放段只结算一次（防御的是**修复前**的旧行为）。
            //    旧实现里，一次「自然播完」会在同一个同步栈里级联 3 次结算：
            //    onEnded 的 PlayEventFlush、setCurrentMusic 的 PlayEventFlush、
            //    以及 MusicChanged 订阅里主动调的那次 flush()。三次都在本函数第一次
            //    await 之前执行，都从 timer.onEnd() 读到同一份 accumulatedMs
            //    （onEnd 不清零），于是写出 3 条重复事件。
            //    现在播放器只派发 2 次 PlayEventFlush（index.ts 的 onEnded / setCurrentMusic），
            //    第三次订阅已删除；这里保留段级重入保护，保证任何同步级联最多写 1 条。
            if (settledSeq === segmentSeq && lastSettlement) {
                return lastSettlement;
            }

            const item = currentItem;
            const playedMs = timer.onEnd(monoNow());
            const endedAt = now();
            const context = readContext();
            const seq = segmentSeq;

            // ② 同步构造事件（含 sessionId）→ 同步推进会话锚点。
            //    锚点不再放在 await 之后更新，并发结算不可能互相覆盖。
            const event = buildPlayEvent(
                {
                    musicItem: item,
                    startedAt,
                    endedAt,
                    playedMs,
                    context,
                    prevEndedAt: lastEndedAt,
                    lastSessionId,
                },
                deps,
            );

            // ③ 同步消费本段：立刻清表 + 推进 startedAt。
            //    这是修复的核心 —— 「消费」必须先于任何 await 完成，
            //    后续同级联的 flush 才会命中 ① 而不是再读到同一份累计时长。
            timer.reset();
            startedAt = now();

            if (event) {
                lastEndedAt = event.endedAt;
                lastSessionId = event.sessionId;
                // 只有真正落了事件才把本段标记为「已结算」：
                // 未达门限（误触 / 试听几秒）不锁段，后续累计仍可正常结算。
                settledSeq = seq;
                awaitingReplay = true;
            }

            // ④ 异步落库，结果缓存下来给重入的 flush 复用（最多 1 条写库）。
            const settlement: Promise<IEcho.IPlayEvent | null> = event
                ? persistPlayEvent(event, deps).then((): IEcho.IPlayEvent => event)
                : Promise.resolve(null);
            lastSettlement = settlement;
            return settlement;
        },
    };
}

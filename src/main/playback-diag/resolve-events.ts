/**
 * @file main/playback-diag/resolve-events.ts
 * @description
 * 把取址编排的实时进度事件（`IResolveProgressEvent`）翻译成播放诊断日志事件。
 *
 * 主进程是取址的唯一发生地（渲染进程只是发起方），所以「取址 / 预加载」事件
 * 在主进程直接落盘，比绕回渲染进程再投递更可靠、也不受窗口是否存活影响。
 *
 * 事件映射：
 * | 进度 phase | 诊断事件 |
 * | --- | --- |
 * | 每首歌首个 `start` | `resolve_start` |
 * | `ok` / `fail`（每次尝试） | `resolve_attempt`（含 elapsedMs / verdict / budgetMs） |
 * | `ok`（整首成功） | `resolve_ok` |
 * | `finish` 且失败 | `resolve_fail`（含尝试过的平台/源/档位序列） |
 * | `finish` 且 `purpose=preload` | `preload_result` |
 *
 * 探测（`probeMode`）事件一律丢弃：它是音质探测，会故意去试没有的档位，记进来只会刷屏。
 */
import type { IResolveProgressEvent } from "@shared/lx-runtime/main/resolve-orchestrator";
import type { IPlaybackDiagInput } from "@shared/playback-diag/channels";

/** 记录出口（生产实现是 `recordPlaybackDiag`，单测注入假实现） */
export interface IResolveDiagSink {
    record: (input: IPlaybackDiagInput) => void;
}

/** 一次尝试的摘要（用于 `resolve_fail` 的尝试序列） */
interface IAttemptSummary {
    platform?: string;
    sourceId?: string;
    quality?: string;
    verdict: string;
    message?: string;
    elapsedMs?: number;
}

/** 一首歌的取址会话 */
interface ISongSession {
    /** 首次尝试开始时间（0 = 尚未开始） */
    startedAt: number;
    attempts: IAttemptSummary[];
}

/**
 * 创建取址诊断事件转换器。
 *
 * @param sink 日志出口
 * @param now  当前时间（单测注入假时钟）
 * @returns 接收进度事件的函数
 */
export function createResolveDiagEmitter(
    sink: IResolveDiagSink,
    now: () => number = Date.now,
): (event: IResolveProgressEvent) => void {
    const sessions = new Map<string, ISongSession>();
    const attemptStartedAt = new Map<string, number>();

    const attemptKey = (event: IResolveProgressEvent): string =>
        `${event.songKey}|${event.sourceId ?? "-"}|${event.quality ?? "-"}`;

    const getSession = (songKey: string): ISongSession => {
        let session = sessions.get(songKey);
        if (!session) {
            session = { startedAt: 0, attempts: [] };
            sessions.set(songKey, session);
        }
        return session;
    };

    return (event: IResolveProgressEvent): void => {
        try {
            if (!event || typeof event.songKey !== "string" || !event.songKey) {
                return;
            }
            // 探测不是播放取址，丢弃
            if (event.probe) {
                return;
            }
            const isPreload = event.purpose === "preload";
            const song = {
                songKey: event.songKey,
                title: event.title,
                artist: event.artist,
            };
            const session = getSession(event.songKey);

            if (event.phase === "start") {
                attemptStartedAt.set(attemptKey(event), now());
                // 每首歌只在第一轮尝试前发一次 resolve_start
                if (session.attempts.length === 0 && session.startedAt === 0) {
                    session.startedAt = now();
                    if (!isPreload) {
                        sink.record({
                            ...song,
                            event: "resolve_start",
                            data: {
                                quality: event.quality,
                                budgetMs: event.budgetMs,
                                purpose: event.purpose ?? "play",
                            },
                        });
                    }
                }
                return;
            }

            if (event.phase === "ok" || event.phase === "fail") {
                const key = attemptKey(event);
                const startedAt = attemptStartedAt.get(key);
                attemptStartedAt.delete(key);
                const elapsedMs = typeof startedAt === "number" ? now() - startedAt : undefined;
                const verdict = event.phase === "ok" ? "ok" : "fail";

                session.attempts.push({
                    platform: event.platform,
                    sourceId: event.sourceId,
                    quality: event.quality,
                    verdict,
                    message: event.message,
                    elapsedMs,
                });

                if (!isPreload) {
                    sink.record({
                        ...song,
                        event: "resolve_attempt",
                        data: {
                            platform: event.platform,
                            sourceId: event.sourceId,
                            quality: event.quality,
                            elapsedMs,
                            verdict,
                            budgetMs: event.budgetMs,
                            message: event.message,
                        },
                    });
                    if (event.phase === "ok") {
                        sink.record({
                            ...song,
                            event: "resolve_ok",
                            data: {
                                platform: event.platform,
                                sourceId: event.sourceId,
                                quality: event.quality,
                                elapsedMs,
                                totalElapsedMs:
                                    session.startedAt > 0
                                        ? now() - session.startedAt
                                        : elapsedMs ?? 0,
                                budgetMs: event.budgetMs,
                            },
                        });
                    }
                }
                return;
            }

            if (event.phase === "finish") {
                const elapsedMs = session.startedAt > 0 ? now() - session.startedAt : 0;
                if (isPreload) {
                    sink.record({
                        ...song,
                        event: "preload_result",
                        data: {
                            ok: event.ok === true,
                            attemptCount: event.attemptCount ?? session.attempts.length,
                            elapsedMs,
                        },
                    });
                } else if (event.ok === false) {
                    sink.record({
                        ...song,
                        event: "resolve_fail",
                        data: {
                            message: event.message,
                            attemptCount: event.attemptCount ?? session.attempts.length,
                            budgetMs: event.budgetMs,
                            elapsedMs,
                            tried: session.attempts.map((attempt) => ({
                                platform: attempt.platform,
                                sourceId: attempt.sourceId,
                                quality: attempt.quality,
                                verdict: attempt.verdict,
                                message: attempt.message,
                                elapsedMs: attempt.elapsedMs,
                            })),
                        },
                    });
                }
                sessions.delete(event.songKey);
                return;
            }
        } catch {
            // 诊断转换失败绝不影响取址主链路
        }
    };
}

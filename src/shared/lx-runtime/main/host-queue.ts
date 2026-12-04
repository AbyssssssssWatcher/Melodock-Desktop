/**
 * @file lx-runtime/main/host-queue.ts
 * @description
 * **进程级按 host 串行队列 + 优先级抢占 + 退避重试**（ARCHITECTURE §4.7b / §3.14.4 / T07 验收 3b / 17）。
 *
 * ## 为什么必须串行
 * wy 取址走 `music-api.gdstudio.xyz` 时前置 Cloudflare：突发/并发会返回
 * `403 Just a moment...` 或 `400`，冷却几十秒才恢复（T01 实测：5 轮里第 1 轮 403、后 4 轮 200）。
 *
 * ## 为什么锁要"进程级按 host 共享"
 * 多脚本共存时两个脚本可能都打同一 host。如果锁是每脚本一份，它们仍会并发 ——
 * 必须按 host 全局共享（`hostQueues` 是模块级 Map）。
 *
 * ## 抢占语义（D-30 / §3.14.4，**实现的难点**）
 * - 预加载请求带 `priority: "low"`；
 * - 任何用户主动取址（`priority: "high"`）入队时：
 *   ① 移除队列中**尚未开始**的 low 请求（reject 成 `PreemptedError`）；
 *   ② **abort 在途**的那一个 low 请求（通过注入的 signal，让 http/axios 立刻断开、锁尽快释放）；
 * - **不做「快完成了就别 abort」的优化** —— 不许看进度、不许 `if (progress > 0.8)`。
 *   无条件让位，简单可预测。
 * - 被抢占**不是失败**：不计熔断、不写 `playFailures`、不弹 Toast，只记 debug 日志。
 *
 * ## 为什么不用 `p-queue`
 * `p-queue@7` 是 **ESM-only**，本项目 `module: commonjs`（webpack + ts-loader 产物是 CJS），
 * `import PQueue` 会在运行时 `ERR_REQUIRE_ESM` —— 而这类错误**只在 Electron 里暴露，`tsc` 查不出来**。
 * 而且它没有"按 key + 优先级抢占"的组合能力，需要自己套 N 个实例。
 */

/** 队列优先级 */
export type HostTaskPriority = "high" | "low";

/** 被更高优先级抢占时抛的错误（**不是失败**，见文件头） */
export class PreemptedError extends Error {
    public readonly code = "LX-PREEMPTED";

    public constructor(message = "请求被更高优先级的取址抢占（预加载让位）") {
        super(message);
        this.name = "PreemptedError";
    }
}

/** 队列里的一个任务 */
interface IQueuedTask<T> {
    /** 任务体 */
    run: (signal: AbortSignal) => Promise<T>;
    /** 优先级 */
    priority: HostTaskPriority;
    /** 队列注入的取消信号（抢占时 abort） */
    controller: AbortController;
    /** 结果回调 */
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
}

/** 单 host 队列 */
class HostSerialQueue {
    private readonly pending: Array<IQueuedTask<unknown>> = [];

    private running = false;

    /** 当前在途任务的优先级（无在途为 null） */
    private runningPriority: HostTaskPriority | null = null;

    /**
     * 入队并等待执行。
     *
     * @param task 任务
     * @param priority 优先级
     * @param signal 调用方信号（外部取消也要能传进来）
     * @returns 任务结果
     */
    public enqueue<T>(task: (signal: AbortSignal) => Promise<T>, priority: HostTaskPriority, signal?: AbortSignal): Promise<T> {
        const controller = new AbortController();
        return new Promise<T>((resolve, reject) => {
            if (signal) {
                if (signal.aborted) {
                    reject(new PreemptedError("调用方已取消"));
                    return;
                }
                signal.addEventListener("abort", () => {
                    controller.abort();
                }, { once: true });
            }

            const item: IQueuedTask<T> = { run: task, priority, controller, resolve, reject };

            if (priority === "high") {
                // ① 移除尚未开始的 low 请求
                for (let index = this.pending.length - 1; index >= 0; index -= 1) {
                    const queued = this.pending[index];
                    if (queued.priority === "low") {
                        this.pending.splice(index, 1);
                        queued.controller.abort();
                        queued.reject(new PreemptedError("排队中被用户取址抢占"));
                    }
                }
                // ② 在途的 low 请求：abort 让它尽快释放锁（无条件，不做进度判断）
                if (this.running && this.runningPriority === "low") {
                    this.runningTaskController?.abort();
                }
                // high 插到队首（保持 high 之间的 FIFO）
                const firstLow = this.pending.findIndex((queued) => queued.priority === "low");
                if (firstLow < 0) {
                    this.pending.push(item as IQueuedTask<unknown>);
                } else {
                    this.pending.splice(firstLow, 0, item as IQueuedTask<unknown>);
                }
            } else {
                this.pending.push(item as IQueuedTask<unknown>);
            }

            void this.drain();
        });
    }

    /** 当前在途任务的 controller（供抢占时 abort） */
    private runningTaskController: AbortController | null = null;

    /**
     * 串行消费。
     */
    private async drain(): Promise<void> {
        if (this.running) {
            return;
        }
        this.running = true;
        try {
            while (this.pending.length > 0) {
                const item = this.pending.shift();
                if (!item) {
                    break;
                }
                if (item.controller.signal.aborted) {
                    item.reject(new PreemptedError("出队前已被取消"));
                    continue;
                }
                this.runningPriority = item.priority;
                this.runningTaskController = item.controller;
                try {
                    const value = await item.run(item.controller.signal);
                    item.resolve(value);
                } catch (error) {
                    item.reject(error);
                } finally {
                    this.runningPriority = null;
                    this.runningTaskController = null;
                }
            }
        } finally {
            this.running = false;
        }
    }

    /** 队列深度（诊断） */
    public depth(): number {
        return this.pending.length;
    }
}

/** host → 队列 */
const hostQueues = new Map<string, HostSerialQueue>();

/**
 * 取 host（取不到时退化为整串，保证不共用错锁）。
 *
 * @param url 地址
 * @returns host
 */
export function getHostOf(url: string): string {
    try {
        return new URL(url).host || String(url);
    } catch {
        return String(url);
    }
}

/**
 * 取（或创建）某 host 的串行队列。
 *
 * @param host host
 * @returns 队列
 */
function getQueue(host: string): HostSerialQueue {
    let queue = hostQueues.get(host);
    if (!queue) {
        queue = new HostSerialQueue();
        hostQueues.set(host, queue);
    }
    return queue;
}

/**
 * 在某个 host 的串行队列上执行任务。
 *
 * @param host host
 * @param task 任务（会收到队列注入的 abort signal）
 * @param options 优先级与外部取消信号
 * @returns 任务结果
 */
export async function withHostLock<T>(
    host: string,
    task: (signal: AbortSignal) => Promise<T>,
    options: { priority?: HostTaskPriority; signal?: AbortSignal } = {},
): Promise<T> {
    return getQueue(host).enqueue(task, options.priority ?? "high", options.signal);
}

/** 退避重试配置 */
export interface IHostRetryOptions {
    /** 最大重试次数（不含首次），默认 3 */
    maxRetries?: number;
    /** 首次退避毫秒，默认 1000（之后 2x 递增：1s→2s→4s） */
    baseDelayMs?: number;
    /** 触发重试的状态码，默认 [400, 403, 429, 500, 502, 503, 504] */
    retryOnStatus?: number[];
    /** 优先级（预加载用 low） */
    priority?: HostTaskPriority;
    /** 外部取消信号 */
    signal?: AbortSignal;
}

/** 默认重试配置（§3.4：403/400 退避 1s→2s→4s，最多 3 次） */
export const DEFAULT_HOST_RETRY: Required<Omit<IHostRetryOptions, "priority" | "signal">> = {
    maxRetries: 3,
    baseDelayMs: 1000,
    retryOnStatus: [400, 403, 429, 500, 502, 503, 504],
};

/**
 * 睡眠（可被 signal 打断）。
 *
 * @param ms 毫秒
 * @param signal 取消信号
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new PreemptedError("退避等待中被取消"));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const handle = timer as unknown as { unref?: () => void };
        if (typeof handle?.unref === "function") {
            handle.unref();
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new PreemptedError("退避等待中被抢占"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * 带退避重试地执行一次 host 串行任务。
 *
 * @param host host
 * @param task 任务（返回 `{ status }` 供判断是否重试）
 * @param options 重试与优先级选项
 * @returns 最后一次结果 + 重试次数
 */
export async function withHostLockAndRetry<T extends { status?: number }>(
    host: string,
    task: (signal: AbortSignal) => Promise<T>,
    options: IHostRetryOptions = {},
): Promise<{ result: T; retries: number }> {
    const config = { ...DEFAULT_HOST_RETRY, ...options };
    const priority = options.priority ?? "high";
    let retries = 0;
    for (;;) {
        const result = await withHostLock(host, task, { priority, signal: options.signal });
        const status = result?.status;
        const shouldRetry =
            retries < config.maxRetries && typeof status === "number" && config.retryOnStatus.includes(status);
        if (!shouldRetry) {
            return { result, retries };
        }
        retries += 1;
        // 1s → 2s → 4s
        await sleep(config.baseDelayMs * 2 ** (retries - 1), options.signal);
    }
}

/**
 * 当前有队列的 host 数量（单测断言"不泄漏"）。
 *
 * @returns 数量
 */
export function activeHostCount(): number {
    return hostQueues.size;
}

/**
 * 取某 host 的队列深度（单测断言"low 被移除"）。
 *
 * @param host host
 * @returns 深度
 */
export function hostQueueDepth(host: string): number {
    return hostQueues.get(host)?.depth() ?? 0;
}

/**
 * 清空全部 host 队列（单测 / 热重载）。
 */
export function resetHostQueues(): void {
    hostQueues.clear();
}

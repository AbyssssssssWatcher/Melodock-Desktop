/**
 * @file renderer/core/downloader/task-queue.ts
 * @description
 * 下载任务的**调度内核**（纯逻辑 + 依赖注入，Node 可测，不碰 window / Dexie / worker）。
 *
 * ## 为什么要自己写，而不是继续用 p-queue
 * 原来的实现是 `p-queue.addAll(callbacks)`：队列是个黑盒，只能整体 `pause() / clear()`，
 * **做不到「暂停第 3 行」**。用户实测的原话是「下载页里没有任何暂停/取消/继续的按钮，
 * 它一直在下，我停都停不下来」——根因就在这里。
 *
 * 换成自己维护一张任务表之后：
 * - 每个任务有独立状态（等待 / 下载中 / 已暂停 / 已取消 / 失败），可单独操作；
 * - 并发数只约束「同时在跑几个」，不再兼任「一批只准放几个」；
 * - 中止走注入的 `abort`（生产是 worker 里的 `cancelDownload`），状态机只负责记账。
 *
 * ## 三个状态迁移的关键约束
 * 1. **暂停/取消一个正在跑的任务**：先 `abort`，状态立刻改掉；等 `run` 结算回来时
 *    用 `generation` 比对，发现已经换代就**丢弃这次结算**，避免「刚点暂停又被置成失败」。
 * 2. **完成**（`run` 正常返回）→ 直接从表里移除：下载页只展示进行中的任务，
 *    完成的应该出现在「已下载」页（由 `downloaded-sheet` 维护）。
 * 3. **失败**（`run` reject）→ 保留行、状态 `error`，用户可以「继续」重试。
 *
 * @module
 */

/** 任务状态（与 UI 文案一一对应） */
export type DownloadTaskState =
    | "waiting"
    | "downloading"
    | "paused"
    | "cancelled"
    | "error";

/** 一条下载任务 */
export interface IDownloadTask<T = unknown> {
    /** 唯一键（生产用 `getMediaPrimaryKey(musicItem)`） */
    key: string;
    /** 业务数据（生产是 `IMusic.IMusicItem`） */
    payload: T;
    state: DownloadTaskState;
    downloaded?: number;
    total?: number;
    msg?: string;
}

/** 调度内核依赖 */
export interface IDownloadTaskQueueDeps<T> {
    /**
     * 真正执行一个任务。
     *
     * - 正常 resolve → 视为完成（从表里移除）；
     * - reject → 视为失败（保留行、状态 `error`）；
     * - 进度通过 `ctx.onProgress` 上报。
     */
    run: (
        task: IDownloadTask<T>,
        ctx: { onProgress: (downloaded?: number, total?: number) => void },
    ) => Promise<void>;
    /** 中止一个正在跑的任务（生产实现调 worker 的 `cancelDownload`） */
    abort: (key: string) => void | Promise<void>;
    /** 任何可见变化（状态迁移 / 进度）都回调一次，供上层刷 store |
     *  进度回调已由上层节流，这里不做限制 */
    onChange?: (snapshot: IDownloadTask<T>[]) => void;
    /** 并发上限，默认 3 */
    concurrency?: number;
    /** 出错回调（默认吞掉，生产接 logger） */
    onError?: (message: string, error: unknown) => void;
}

/** 加入队列的一项 */
export interface IDownloadTaskInput<T> {
    key: string;
    payload: T;
}

/** 调度内核 */
export interface IDownloadTaskQueue<T> {
    /** 批量加入；已在表里的（且不是 已取消/失败）会被跳过 */
    add(inputs: Array<IDownloadTaskInput<T>>): void;
    /** 暂停单个（等待中 → 暂停；下载中 → abort 后暂停） */
    pause(key: string): void;
    /** 继续单个（已暂停 / 已取消 / 失败 → 等待） */
    resume(key: string): void;
    /** 取消单个（中止但**保留行**，可再继续） */
    cancel(key: string): void;
    /** 删除单个（中止并移出列表） */
    remove(key: string): void;
    /** 全部暂停（含正在跑的） */
    pauseAll(): void;
    /** 全部继续 */
    resumeAll(): void;
    /** 全部取消（保留行） */
    cancelAll(): void;
    /** 全部删除 */
    removeAll(): void;
    /** 调整并发（立即尝试启动新任务） */
    setConcurrency(value: number): void;
    /** 当前全部任务（按加入顺序） */
    getSnapshot(): IDownloadTask<T>[];
    /** 按 key 取一条 */
    getTask(key: string): IDownloadTask<T> | undefined;
    /**
     * 当前是不是**全都**处于暂停（派生量，不是「用户按过暂停按钮」）。
     *
     * 空表返回 false。UI 用它决定要不要把「全部继续」置为高亮/可用，
     * 所以它必须能随着任意一条任务的 state 变化自动变，不能是个独立开关。
     */
    isGlobalPaused(): boolean;
    /** 当前在飞数量（测试 / 调试用） */
    getActiveCount(): number;
}

/** 每个 key 的调度元信息（不对外暴露） */
interface ITaskRuntime {
    /** 第几次执行；暂停/取消会 +1，用来丢弃过期结算 */
    generation: number;
    /** 这一代是否已经结算过（防止 resolve/reject 双触发） */
    settled: boolean;
}

const DEFAULT_CONCURRENCY = 3;

/**
 * 创建调度内核。
 *
 * @param deps 依赖
 * @returns 调度器
 */
export function createDownloadTaskQueue<T>(
    deps: IDownloadTaskQueueDeps<T>,
): IDownloadTaskQueue<T> {
    const tasks = new Map<string, IDownloadTask<T>>();
    const order: string[] = [];
    const runtime = new Map<string, ITaskRuntime>();

    let concurrency = normalizeConcurrency(deps.concurrency);
    let active = 0;
    /**
     * 这里**故意没有** `globalPaused` 这样一个全局开关。
     *
     * 曾经有过，它带来的问题比解决的还多：每个任务本来就有自己的 `paused` 状态，
     * 再加一个全局布尔等于把同一件事记了两遍，两遍必然对不上 ——
     * `pauseAll()` 置位之后只有 `resumeAll()` 能清，于是用户点过一次「全部暂停」，
     * 之后在任何页面点下载都**静默卡在 waiting**，没有任何提示。
     *
     * 现在「是不是全都暂停了」是**派生**出来的（见 `isGlobalPaused`），
     * 调度只看任务自己的 state，不存在两份状态需要同步。
     */

    function normalizeConcurrency(value?: number): number {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
            return DEFAULT_CONCURRENCY;
        }
        return Math.floor(value);
    }

    function notify(): void {
        try {
            deps.onChange?.(snapshot());
        } catch (error) {
            deps.onError?.("下载任务状态通知失败", error);
        }
    }

    function snapshot(): IDownloadTask<T>[] {
        return order
            .map((key) => tasks.get(key))
            .filter((task): task is IDownloadTask<T> => Boolean(task))
            .map((task) => ({ ...task }));
    }

    function getRuntime(key: string): ITaskRuntime {
        let item = runtime.get(key);
        if (!item) {
            item = { generation: 0, settled: false };
            runtime.set(key, item);
        }
        return item;
    }

    function detach(key: string): void {
        tasks.delete(key);
        runtime.delete(key);
        const index = order.indexOf(key);
        if (index >= 0) {
            order.splice(index, 1);
        }
    }

    /**
     * 尝试启动新任务，直到并发打满或没有等待项。
     *
     * 只看「任务自己是不是 waiting」，不查任何全局开关 —— 一个全局暂停布尔会让
     * 「点过全部暂停之后新下载静默卡死」这种 bug 反复出现（见上面 `active` 旁的说明）。
     */
    function pump(): void {
        for (const key of [...order]) {
            if (active >= concurrency) {
                return;
            }
            const task = tasks.get(key);
            if (!task || task.state !== "waiting") {
                continue;
            }
            start(task);
        }
    }

    function start(task: IDownloadTask<T>): void {
        const info = getRuntime(task.key);
        info.generation += 1;
        info.settled = false;
        const generation = info.generation;

        task.state = "downloading";
        task.msg = undefined;
        active += 1;
        notify();

        const settle = (): boolean => {
            // 这一代已经结算过，或已经换代（被暂停/取消），都丢弃
            if (info.settled || info.generation !== generation) {
                return false;
            }
            info.settled = true;
            active = Math.max(0, active - 1);
            return true;
        };

        void Promise.resolve()
            .then(() =>
                deps.run(task, {
                    onProgress: (downloaded, total) => {
                        if (info.generation !== generation) {
                            return;
                        }
                        const current = tasks.get(task.key);
                        if (!current || current.state !== "downloading") {
                            return;
                        }
                        current.downloaded = downloaded;
                        current.total = total;
                        notify();
                    },
                }),
            )
            .then(() => {
                if (!settle()) {
                    return;
                }
                // 完成的任务从「进行中」列表移除，交给「已下载」页
                detach(task.key);
                notify();
                pump();
            })
            .catch((error: unknown) => {
                if (!settle()) {
                    return;
                }
                const current = tasks.get(task.key);
                if (current) {
                    current.state = "error";
                    current.msg =
                        (error as Error)?.message ?? String(error ?? "下载失败");
                }
                deps.onError?.(`下载失败：${task.key}`, error);
                notify();
                pump();
            });
    }

    /**
     * 释放一个正在跑的任务占的并发额度，并让它这一代的结算作废。
     *
     * `active` 在这里就还回去（而不是等 `run` 的 Promise 结算），
     * 因为用户点了暂停/取消之后，让出来的额度应该**立刻**给等待中的任务用，
     * 否则并发数会平白少一个，直到下一次任意事件才恢复。
     */
    function stopRunning(key: string): void {
        const info = getRuntime(key);
        // 换代：让这一代之后的 resolve/reject 全部失效
        info.generation += 1;
        info.settled = true;
        active = Math.max(0, active - 1);
        try {
            const result = deps.abort(key);
            if (result && typeof (result as Promise<void>).catch === "function") {
                (result as Promise<void>).catch(() => {
                    // 中止失败不影响状态机
                });
            }
        } catch {
            // 同上
        }
    }

    function add(inputs: Array<IDownloadTaskInput<T>>): void {
        let changed = false;
        for (const input of inputs) {
            const existing = tasks.get(input.key);
            if (existing) {
                // 已在表里且不是「可重来」的状态 → 跳过，避免重复下载
                if (existing.state !== "cancelled" && existing.state !== "error") {
                    continue;
                }
                existing.state = "waiting";
                existing.msg = undefined;
                changed = true;
                continue;
            }
            tasks.set(input.key, {
                key: input.key,
                payload: input.payload,
                state: "waiting",
            });
            order.push(input.key);
            changed = true;
        }
        if (changed) {
            /**
             * 新增任务后直接 `pump()`：调度只看 `state === "waiting"`，
             * 所以「之前点过全部暂停」不会拦住新任务，而之前被暂停的行仍然是
             * `paused`，也不会被顺带恢复 —— 这正是用户要的语义。
             */
            notify();
            pump();
        }
    }

    function pause(key: string): void {
        const task = tasks.get(key);
        if (!task) {
            return;
        }
        if (task.state === "waiting") {
            task.state = "paused";
            notify();
            return;
        }
        if (task.state === "downloading") {
            stopRunning(key);
            task.state = "paused";
            task.downloaded = 0;
            notify();
            // 让出来的并发额度交给等待中的任务，别平白少跑一个
            pump();
        }
    }

    function resume(key: string): void {
        const task = tasks.get(key);
        if (!task) {
            return;
        }
        if (
            task.state === "paused" ||
            task.state === "cancelled" ||
            task.state === "error"
        ) {
            task.state = "waiting";
            task.downloaded = 0;
            task.msg = undefined;
            notify();
            pump();
        }
    }

    function cancel(key: string): void {
        const task = tasks.get(key);
        if (!task) {
            return;
        }
        if (task.state === "downloading") {
            stopRunning(key);
        }
        if (task.state === "downloading" || task.state === "waiting" || task.state === "paused") {
            task.state = "cancelled";
            task.downloaded = 0;
            notify();
            // 被取消的如果是正在跑的任务，额度要立刻给等待中的下一个
            pump();
        }
    }

    function remove(key: string): void {
        const task = tasks.get(key);
        if (!task) {
            return;
        }
        if (task.state === "downloading") {
            stopRunning(key);
        }
        detach(key);
        notify();
        // 同 cancel：删除正在跑的任务也要把额度还回给队列
        pump();
    }

    /**
     * 全部暂停 = 把每条任务都 `pause` 掉。
     *
     * 注意这里**不置任何全局标志**：全部暂停之后，用户再去别的页面点下载，
     * 新任务会照常开跑（`pump` 只看 state），而这些被暂停的行仍然是 `paused`，
     * 不会被顺带恢复 —— 不需要谁记得去清一个开关。
     */
    function pauseAll(): void {
        for (const key of [...order]) {
            const task = tasks.get(key);
            if (!task) {
                continue;
            }
            if (task.state === "waiting") {
                task.state = "paused";
            } else if (task.state === "downloading") {
                stopRunning(key);
                task.state = "paused";
                task.downloaded = 0;
            }
        }
        notify();
    }

    function resumeAll(): void {
        for (const key of order) {
            const task = tasks.get(key);
            if (!task) {
                continue;
            }
            if (
                task.state === "paused" ||
                task.state === "cancelled" ||
                task.state === "error"
            ) {
                task.state = "waiting";
                task.downloaded = 0;
                task.msg = undefined;
            }
        }
        notify();
        pump();
    }

    function cancelAll(): void {
        for (const key of [...order]) {
            const task = tasks.get(key);
            if (!task) {
                continue;
            }
            if (task.state === "downloading") {
                stopRunning(key);
            }
            if (task.state !== "error") {
                task.state = "cancelled";
                task.downloaded = 0;
            }
        }
        notify();
    }

    function removeAll(): void {
        for (const key of [...order]) {
            const task = tasks.get(key);
            if (task?.state === "downloading") {
                stopRunning(key);
            }
        }
        tasks.clear();
        runtime.clear();
        order.length = 0;
        notify();
    }

    function setConcurrency(value: number): void {
        concurrency = normalizeConcurrency(value);
        pump();
    }

    return {
        add,
        pause,
        resume,
        cancel,
        remove,
        pauseAll,
        resumeAll,
        cancelAll,
        removeAll,
        setConcurrency,
        getSnapshot: snapshot,
        getTask: (key) => {
            const task = tasks.get(key);
            return task ? { ...task } : undefined;
        },
        /**
         * 派生：当前是不是**全都**处于暂停。
         *
         * 空表返回 false —— 没有任务的时候谈不上「全部暂停」，
         * UI 也不该把「全部继续」显示成可点的激活态。
         */
        isGlobalPaused: () =>
            order.length > 0 &&
            order.every((key) => tasks.get(key)?.state === "paused"),
        getActiveCount: () => active,
    };
}

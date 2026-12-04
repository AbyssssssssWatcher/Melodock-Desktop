/**
 * @file renderer/core/folia/single-flight.ts
 * @description 「同一份慢取数只跑一次」的小工具（纯逻辑，可离线单测）。
 *
 * ## 为什么需要它
 *
 * Folia 的曲库快照与 `/melo/provider/*` 的答案来自**同一批**慢加载器：
 *
 * | 慢加载器 | 谁会调 |
 * | --- | --- |
 * | `loadDailyAll()` | 曲库快照的「每日推荐」+ provider `daily`（推荐页）+ `sheet:daily` 回查 |
 * | `nextShuffleBatch()` | 曲库快照的「刷歌推荐」+ provider `sheet:shuffle` 回查 |
 *
 * 进 F 模式时这几条会**同时**发生（快照预推 + 页面各 tab 挂载后取数），
 * 于是同一个日推接口被打 2~3 轮。慢网下这会把每一轮都拖过超时窗口 ——
 * 真机日志里「虚拟歌单取数超时（8000ms）」前后的大量平台重试就是这个形状。
 *
 * 合流之后：并发调用共享同一个 Promise（只打一轮），真实耗时与风控压力都降下来。
 *
 * ## 两种模式
 *
 * - **只合流**（`ttlMs: 0`）：并发调用共享结果，**结束即清**。适合「每次结果本来就
 *   该不一样」的加载器（刷歌 = 换一批，缓存住就换不动了）。
 * - **合流 + 短期缓存**（`ttlMs > 0`）：成功后 `ttlMs` 内复用结果。适合本来就带
 *   缓存语义的加载器（日推 60 秒）。
 *
 * 失败**不进缓存**：否则一次网络抖动会让界面在 TTL 内一直显示空。
 */

/** 合流器接口 */
export interface ISingleFlight<T> {
    /**
     * 跑一次任务：同一时刻的重复调用共享同一个 Promise。
     *
     * @param task 实际取数
     * @returns 任务结果
     */
    run(task: () => Promise<T>): Promise<T>;
    /** 当前可以直接复用的那一份（在跑 / 缓存命中），没有则 `null` */
    peek(): Promise<T> | null;
    /** 丢弃缓存与在跑状态（单测 / 手动刷新用） */
    clear(): void;
}

/** 构造选项 */
export interface ISingleFlightOptions {
    /** 结果复用时长（毫秒）；`0` = 只合流不缓存 */
    ttlMs?: number;
    /** 取时间戳（单测注入） */
    now?: () => number;
}

/** 内部条目：发起时刻 + 结果 + 是否还在跑 */
interface IFlightEntry<T> {
    at: number;
    promise: Promise<T>;
    pending: boolean;
}

/**
 * 创建一个合流器。
 *
 * @param options 选项
 * @returns 合流器
 */
export function createSingleFlight<T>(options: ISingleFlightOptions = {}): ISingleFlight<T> {
    const rawTtl = Number(options.ttlMs);
    const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? Math.trunc(rawTtl) : 0;
    const now = options.now ?? (() => Date.now());

    let entry: IFlightEntry<T> | null = null;

    /** 这一份现在能不能直接复用（在跑，或还在 TTL 内） */
    const reusable = (candidate: IFlightEntry<T> | null): candidate is IFlightEntry<T> => {
        if (!candidate) {
            return false;
        }
        if (candidate.pending) {
            return true;
        }
        return ttlMs > 0 && now() - candidate.at < ttlMs;
    };

    return {
        run(task) {
            if (reusable(entry)) {
                return entry.promise;
            }

            /**
             * `at` 取「发起时刻」而不是「完成时刻」：与 `loadDailyAll` 自己的缓存口径一致
             * （它也是从发起算 60 秒），避免两边窗口错位多打一轮。
             */
            const created: IFlightEntry<T> = {
                at: now(),
                pending: true,
                promise: Promise.resolve()
                    .then(task)
                    .then(
                        (value) => {
                            created.pending = false;
                            if (ttlMs === 0 && entry === created) {
                                /** 只合流模式：结束就清，保证下一次拿到新数据 */
                                entry = null;
                            }
                            return value;
                        },
                        (error: unknown) => {
                            /** 失败不进缓存：下次还能重试 */
                            if (entry === created) {
                                entry = null;
                            }
                            throw error;
                        },
                    ),
            };
            entry = created;
            return created.promise;
        },
        peek() {
            return reusable(entry) ? entry.promise : null;
        },
        clear() {
            entry = null;
        },
    };
}

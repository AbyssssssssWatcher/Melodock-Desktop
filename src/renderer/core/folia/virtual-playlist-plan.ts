/**
 * @file renderer/core/folia/virtual-playlist-plan.ts
 * @description 虚拟歌单（每日推荐 / 刷歌推荐）的**取数预算策略**（纯函数，可离线单测）。
 *
 * ## 为什么要有这个模块
 *
 * 安装版真机日志（2026-11-25 19:39）：
 *
 * ```
 * 19:39:02 曲库快照开始聚合
 * 19:39:10 [folia] 虚拟歌单取数超时（8000ms），这一项先跳过
 * 19:39:10 [folia] 刷歌候选为空，本次不生成「刷歌推荐」
 * 19:39:10 [folia] 曲库快照已推送：5 张歌单 / 2016 首歌
 * ```
 *
 * 也就是说：**本地歌单链路 1 秒内就好了，但整份快照被两个「要打网络」的虚拟歌单
 * 拖到 8 秒，而且 8 秒一到还把这一项永久丢掉**（下一次能再试要等到 60 秒缓存过期）。
 * 用户看到的是「进了 F 的资料库，推荐 / 刷歌永远是空的」。
 *
 * ## 现在的口径（三段）
 *
 * 1. **单项超时**（{@link VIRTUAL_PLAYLIST_TIMEOUT_MS}）：单项最多等 30 秒。
 *    原来的 8 秒是「资料库不能因为附加项打不开」的护栏，但它把「慢」直接判成「没有」；
 *    30 秒足够覆盖真机上「单首歌取址要 20~40 秒」这种慢链路，又不会真的挂死。
 * 2. **合流预算**（{@link VIRTUAL_SEED_JOIN_BUDGET_MS}）：**快照只等 1.2 秒**。
 *    超过就先推一份「只有本地歌单」的快照 —— 资料库立刻能看，不被网络拖住。
 * 3. **迟到补推**（{@link joinWithinBudget}）：预算内没等到的项继续在后台跑，
 *    落地后再推一次快照，把虚拟歌单补上去。这就是「不再整体跳过」的落点：
 *    慢的东西只会晚到，不会消失。
 *
 * 这些数字集中在这里、并且以参数形式暴露，方便按机器 / 网络实测调整，
 * 也方便单测注入极短的预算（不需要真的等 30 秒）。
 */

/**
 * 单个虚拟歌单的取数超时（毫秒）。
 *
 * 30 秒的依据：同一次真机运行里 `lx-runtime` 取址大量重试，单首歌跨 20~40 秒；
 * 日推 / 刷歌都要打平台接口，8 秒在慢网下必然不够。再长就没有意义了 ——
 * 用户早就离开了，且下面还有「迟到补推」兜底（超时后仍会补）。
 */
export const VIRTUAL_PLAYLIST_TIMEOUT_MS = 30_000;

/**
 * 快照等待虚拟歌单的合流预算（毫秒）。
 *
 * 取 1.2 秒：本地歌单聚合在这个量级内就能完成，超过它说明确实在等网络。
 * 资料库是「打开就要看到东西」的界面，不能为两个附加项停 8 秒。
 */
export const VIRTUAL_SEED_JOIN_BUDGET_MS = 1_200;

/** 取数预算（可被调用方覆盖，单测注入极短值） */
export interface IVirtualSeedPlan {
    /** 单项超时 */
    timeoutMs: number;
    /** 快照愿意等的合流预算 */
    joinBudgetMs: number;
}

/**
 * 解析本次使用的预算。
 *
 * @param overrides 覆盖项（单测 / 实测调参用）
 * @returns 完整预算
 */
export function resolveVirtualSeedPlan(overrides: Partial<IVirtualSeedPlan> = {}): IVirtualSeedPlan {
    const timeoutMs = Number(overrides.timeoutMs);
    const joinBudgetMs = Number(overrides.joinBudgetMs);
    return {
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : VIRTUAL_PLAYLIST_TIMEOUT_MS,
        joinBudgetMs:
            Number.isFinite(joinBudgetMs) && joinBudgetMs >= 0
                ? Math.trunc(joinBudgetMs)
                : VIRTUAL_SEED_JOIN_BUDGET_MS,
    };
}

/** {@link joinWithinBudget} 的结果 */
export interface IJoinWithinBudgetResult<T> {
    /** 预算内拿到的值；没等到为 `null` */
    value: T | null;
    /** 预算用尽时任务**还没**结束（调用方据此决定要不要补推） */
    pending: boolean;
}

/** {@link joinWithinBudget} 的可选钩子 */
export interface IJoinWithinBudgetHooks<T> {
    /** 预算用尽之后任务才结束时回调（迟到补推的入口），只回调一次 */
    onLate?: (value: T | null) => void;
}

/**
 * 在预算内等一个任务，等不到就返回 `pending: true` 并把后续结果交给 `onLate`。
 *
 * 与「超时就丢掉」的关键区别：任务**不取消**，落地后仍会通知调用方 ——
 * 慢数据只会晚到，不会被静默丢弃。
 *
 * @param task 取数任务（内部已含单项超时，失败时 resolve 成 `null`）
 * @param budgetMs 最多等多久（毫秒，`0` = 立刻返回 pending）
 * @param hooks 迟到回调
 * @returns 预算内的值 + 是否仍在跑
 */
export function joinWithinBudget<T>(
    task: Promise<T | null>,
    budgetMs: number,
    hooks: IJoinWithinBudgetHooks<T> = {},
): Promise<IJoinWithinBudgetResult<T>> {
    const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.trunc(budgetMs) : 0;
    return new Promise<IJoinWithinBudgetResult<T>>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = (value: T | null, pending: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            resolve({ value, pending });
        };

        timer = setTimeout(() => finish(null, true), budget);
        /** 预算为 0 时 `setTimeout(0)` 仍会让任务有一次同步 resolve 的机会，这里不用特判 */

        task.then(
            (value) => {
                if (settled) {
                    hooks.onLate?.(value);
                    return;
                }
                finish(value, false);
            },
            () => {
                /**
                 * 任务本身 reject 时按「这一项没有」处理：调用方的 `withTimeout`
                 * 已经把失败吞成 `null`，走到这里说明是意料之外的异常，
                 * 同样不能让它变成未处理的 Promise 拒绝。
                 */
                if (settled) {
                    hooks.onLate?.(null);
                    return;
                }
                finish(null, false);
            },
        );
    });
}

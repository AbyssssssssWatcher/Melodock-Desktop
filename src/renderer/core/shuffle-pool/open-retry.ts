/**
 * @file renderer/core/shuffle-pool/open-retry.ts
 * @description
 * 池子库**打开重试**策略（纯函数，可单测；不碰 Dexie / 不碰 React）。
 *
 * ## 为什么要重试
 *
 * 真机事故（1.1.5，Windows）根因已确认：安装器 `installer/main.js` 用
 * `taskkill /F` 强杀旧进程后**立刻**拉起新版本 —— 上一个进程的 LevelDB 句柄 /
 * 落盘还没释放完，新进程第一次 `indexedDB.open("melodock-shuffle-pool")` 就报
 * `UnknownError: Internal error opening backing store for indexedDB.open.`。
 * 池子是本版本**首次创建**的库，所以首当其冲（主库是已存在的库，受影响更小）。
 *
 * 用户实测吻合：从托盘**正常退出**再启动，一切正常。
 *
 * 也就是说这是**瞬时**的句柄/锁竞争，不是库损坏。重试几个百毫秒就能跨过那个窗口，
 * 比直接降级到内存版好得多（降级会丢掉本次会话的池子落盘）。
 *
 * ## 为什么是 300 / 600 / 900
 *
 * 首次 + 3 次重试 = 最多 4 次打开，累计等待 1.8s：
 * - 间隔递增：进程退出的收尾（Chromium 关 leveldb、OS 释放句柄）通常是
 *   几十到几百毫秒，第一次重试等太久会白等，等太短会白跑；
 * - 总时长压在 2s 内：刷歌页首屏要出歌，超过这个量级用户已经感到卡了；
 *   再长的窗口（安装器那条路径）由安装器侧的「等进程退出 + 800ms settle」负责。
 *
 * 安装器侧已从源头消除这个窗口（见 `installer/main.js` 的 `closeRunningApp`），
 * 这里的重试是**第二道防线**：用户手动结束进程、任务管理器强杀、蓝屏重启后
 * 残留状态等场景仍然存在。
 */

/**
 * 默认重试间隔（毫秒）。
 *
 * 数组长度 = **重试次数**（不含首次尝试）：`[300, 600, 900]` = 首次 + 3 次重试。
 */
export const POOL_OPEN_RETRY_DELAYS_MS = [300, 600, 900] as const;

/** 一次重试尝试的信息（日志 / 取证用） */
export interface IOpenRetryAttempt {
    /** 第几次尝试失败（1 = 首次尝试失败） */
    attempt: number;
    /** 这次失败后要等多久再试 */
    delayMs: number;
    /** 失败原因（原样透传，调用方决定怎么记） */
    error: unknown;
}

/** `withOpenRetry` 的选项 */
export interface IOpenRetryOptions {
    /** 重试间隔（默认 {@link POOL_OPEN_RETRY_DELAYS_MS}；传 `[]` = 不重试） */
    delays?: readonly number[];
    /** 睡眠实现（单测注入，避免真的等 1.8s） */
    sleep?(milliseconds: number): Promise<void>;
    /** 每次失败（且还要再试）时回调 —— 记日志用，抛错会被吞掉 */
    onRetry?(info: IOpenRetryAttempt): void;
}

/**
 * 默认睡眠实现。
 *
 * @param milliseconds 毫秒
 * @returns 到点后 resolve
 */
function defaultSleep(milliseconds: number): Promise<void> {
    return new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}

/**
 * 带重试地执行一次「打开」。
 *
 * 语义：
 * - 成功 → 立刻返回结果（**不再做任何等待**）；
 * - 失败 → 按 `delays` 依次等待后重试，直到用尽；
 * - 全部失败 → 抛出**最后一次**的原始错误（保留 `name` / `message`，
 *   这样 `diagnostics` 取到的仍是 Chromium 的原文，不被包装污染）。
 *
 * @param open 打开动作（每次调用都会真的再打开一次）
 * @param options 重试选项
 * @returns `open` 的返回值
 */
export async function withOpenRetry<T>(
    open: () => Promise<T>,
    options: IOpenRetryOptions = {},
): Promise<T> {
    const delays = options.delays ?? POOL_OPEN_RETRY_DELAYS_MS;
    const sleep = options.sleep ?? defaultSleep;
    const retries = Math.max(0, delays.length);
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
        try {
            return await open();
        } catch (error) {
            lastError = error;
            if (attempt > retries) {
                break;
            }
            const rawDelay = Number(delays[attempt - 1]);
            const delayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : 0;
            try {
                options.onRetry?.({ attempt, delayMs, error });
            } catch {
                // 记日志的回调自己炸了不该影响重试
            }
            if (delayMs > 0) {
                await sleep(delayMs);
            }
        }
    }

    if (lastError instanceof Error) {
        throw lastError;
    }
    throw new Error(
        typeof lastError === "string" ? lastError : "打开刷歌候选池失败",
    );
}

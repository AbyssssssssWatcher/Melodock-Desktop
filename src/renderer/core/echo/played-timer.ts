/**
 * @file renderer/core/echo/played-timer.ts
 * @description
 * 「本次播放累计了多久」的计时器（T43，ARCHITECTURE-v2 §5.3）。
 *
 * ## 唯一正确性要求：只累加**播放态**的墙钟
 * 用户「播 20 秒 → 暂停半小时 → 再播 15 秒」，答案必须是 **35 秒**，不是 1835 秒。
 * 所以这里只记录 `[onPlay, onPause]` 这一对**开区间**的长度，绝不使用
 * `endedAt - startedAt`（差值是「在场的总时间」，不是「在播的总时间」）。
 *
 * ## 为什么时间要注入
 * 单测要用「虚拟时钟」精确构造 20s / 30min / 15s 的序列，真实 `performance.now()`
 * 会引入几毫秒抖动，断言 `=== 35` 就会变成 `34.998` 这种噪声。
 *
 * `onSeek` 不改变累计值：跳转只改「听的是哪一段」，不改变「听了多久」。
 * 保留该入口是为了让调用方把四类播放器事件都过一遍，语义集中在这一个类里。
 */

/** 累计计时器 */
export interface IPlayedTimer {
    /**
     * 进入播放态（幂等：重复调用不会重复开区间）。
     *
     * @param at 单调时间戳（毫秒）
     */
    onPlay(at: number): void;
    /**
     * 进入暂停/缓冲态（幂等：未在播放时调用无副作用）。
     *
     * @param at 单调时间戳（毫秒）
     */
    onPause(at: number): void;
    /**
     * 进度跳转（**不改变累计值**，只更新「当前播放位置」）。
     *
     * @param at 单调时间戳（毫秒）
     * @param to 跳转到的秒数（仅记录，不参与累计）
     */
    onSeek(at: number, to: number): void;
    /**
     * 结束本次播放：结算最后一个开区间并返回累计毫秒数。
     *
     * @param at 单调时间戳（毫秒）
     * @returns 本次累计播放毫秒（不含暂停时间）
     */
    onEnd(at: number): number;
    /** 清零（新一首歌开始时调用） */
    reset(): void;
    /**
     * 当前已累计毫秒（不改状态；正在播放时把当前开区间也算进去）。
     *
     * @param at 单调时间戳（毫秒）
     * @returns 已累计毫秒
     */
    getPlayedMs(at: number): number;
    /** 是否处于播放态 */
    isRunning(): boolean;
}

/**
 * 造一个累计计时器。
 *
 * @returns 计时器
 */
export function createPlayedTimer(): IPlayedTimer {
    /** 已经结算的开区间总长 */
    let accumulatedMs = 0;
    /**
     * 当前开区间起点。
     *
     * `null` = 当前不在播放态。用 `null` 而不是 `-1`：
     * 单调时间戳可能是 0（单测从 0 开始），用 `-1` 会把 0 当「没在播」。
     */
    let activeSince: number | null = null;

    /** 把当前开区间结算进 accumulated */
    const settle = (at: number): void => {
        if (activeSince === null) {
            return;
        }
        // 防御时钟回拨（真实环境几乎不会，但单测/休眠唤醒可能）
        const delta = Math.max(0, at - activeSince);
        accumulatedMs += delta;
        activeSince = null;
    };

    return {
        onPlay(at: number): void {
            if (activeSince === null) {
                activeSince = at;
            }
        },

        onPause(at: number): void {
            settle(at);
        },

        onSeek(_at: number, _to: number): void {
            // 刻意不结算：跳转不改变「听了多久」。
            // 开区间继续跑，这样「点进度条后继续听」不会被截断成两段而丢时间。
        },

        onEnd(at: number): number {
            settle(at);
            return accumulatedMs;
        },

        reset(): void {
            accumulatedMs = 0;
            activeSince = null;
        },

        getPlayedMs(at: number): number {
            if (activeSince === null) {
                return accumulatedMs;
            }
            return accumulatedMs + Math.max(0, at - activeSince);
        },

        isRunning(): boolean {
            return activeSince !== null;
        },
    };
}

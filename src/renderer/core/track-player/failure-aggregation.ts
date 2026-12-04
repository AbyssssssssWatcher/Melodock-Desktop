/**
 * @file renderer/core/track-player/failure-aggregation.ts
 * @description
 * 播放失败提示聚合的**纯逻辑**（零 Electron / 零 store / 零 i18n / 零 React）。
 *
 * ## 为什么要聚合（R6）
 *
 * 老行为是「每首失败弹一条 Toast」：刷歌 / 弱网下一整批全挂时，用户会被几十条
 * 一模一样的「所有音源均无法播放《xx》」刷屏，真正该看的「一共失败了几首」反而被淹没。
 *
 * 新口径：
 * - **单首失败静默**（第一首失败不弹）；
 * - **连续失败达阈值**（普通队列 3 首 / 刷歌 2 首）才弹 **1 次概览**；
 * - **同一轮不重复弹** —— 概览弹过之后，除非中间成功播过一首（`reset`），否则不再弹。
 *
 * ## 「一轮」的边界
 *
 * `reset()` 由调用方在「成功起播」或「用户主动发起一次新的播放」时调用。
 * 连续失败期间不 reset，所以第 3、4、5 首失败都算同一轮，只弹 1 次。
 *
 * ## 与「自动连跳上限」是两个独立量
 *
 * - {@link FAILURE_AGGREGATION_THRESHOLD}：失败到几首时**弹提示**（普通 3 / 刷歌 2）；
 * - {@link MAX_CONSECUTIVE_SKIPS}：连续自动跳歌到几首时**暂停**（普通 3 / 刷歌 5）。
 *
 * 两者不要合并成一个数：普通队列可能「先弹提示、再跳一首才暂停」，
 * 刷歌则「很早就弹提示、但允许连跳到第 5 首才停」。
 */

/** 播放场景：普通队列 / 刷歌 */
export type PlaybackFailureMode = "normal" | "shuffle";

/** 失败提示阈值：普通队列 3 首 / 刷歌 2 首 */
export const FAILURE_AGGREGATION_THRESHOLD: Record<PlaybackFailureMode, number> = {
    normal: 3,
    shuffle: 2,
};

/**
 * 自动连跳上限：普通队列 3 首（保持原值）/ 刷歌 5 首（R6 从 3 提到 5）。
 *
 * 「上限 5」= 允许连续自动跳过 5 首，第 6 首仍失败才暂停。
 */
export const MAX_CONSECUTIVE_SKIPS: Record<PlaybackFailureMode, number> = {
    normal: 3,
    shuffle: 5,
};

/** 一条失败明细（给「查看失败明细」用） */
export interface IFailureDetail {
    /** 歌曲名（脱敏：只做展示） */
    title?: string;
    /** 平台 */
    platform?: string;
    /** 失败原因（可能较长，由 UI 截断） */
    message?: string;
}

/** 记录一次失败后的判定结果 */
export interface IFailureRecordResult {
    /** 是否应该在这一次弹「概览」 */
    notify: boolean;
    /** 本轮累计失败数 */
    count: number;
    /** 当前场景的提示阈值 */
    threshold: number;
}

/**
 * 失败聚合器。
 *
 * 纯状态机，不碰任何运行时依赖 —— 单测直接 `new FailureAggregator()` 即可。
 */
export class FailureAggregator {
    /** 本轮累计失败数 */
    private count = 0;

    /** 本轮是否已经弹过概览（同一轮不重复弹） */
    private shown = false;

    /** 本轮失败明细（供「查看失败明细」） */
    private details: IFailureDetail[] = [];

    /** 明细上限，防止长时间连续失败把内存撑爆 */
    private readonly maxDetails: number;

    constructor(maxDetails = 20) {
        this.maxDetails = Math.max(1, maxDetails);
    }

    /** 本轮已累计的失败数 */
    get failureCount(): number {
        return this.count;
    }

    /** 本轮概览是否已弹过 */
    get hasShownOverview(): boolean {
        return this.shown;
    }

    /** 当前明细快照（拷贝，调用方随便改不影响内部状态） */
    getDetails(): IFailureDetail[] {
        return this.details.slice();
    }

    /**
     * 重置为「新一轮」。
     *
     * 调用时机：成功起播（`PlayerState.Playing`）/ 用户主动发起一次新播放。
     */
    reset(): void {
        this.count = 0;
        this.shown = false;
        this.details = [];
    }

    /**
     * 记录一次失败。
     *
     * @param mode 当前场景（决定提示阈值）
     * @param detail 失败明细（可选；缺字段也能记）
     * @returns 是否需要弹概览
     */
    record(mode: PlaybackFailureMode, detail?: IFailureDetail): IFailureRecordResult {
        this.count += 1;
        if (detail && this.details.length < this.maxDetails) {
            this.details.push(detail);
        }
        const threshold = FAILURE_AGGREGATION_THRESHOLD[mode] ?? FAILURE_AGGREGATION_THRESHOLD.normal;
        if (!this.shown && this.count >= threshold) {
            this.shown = true;
            return { notify: true, count: this.count, threshold };
        }
        return { notify: false, count: this.count, threshold };
    }
}

/** 取某场景的自动连跳上限（普通 3 / 刷歌 5） */
export function resolveMaxConsecutiveSkips(mode: PlaybackFailureMode): number {
    return MAX_CONSECUTIVE_SKIPS[mode] ?? MAX_CONSECUTIVE_SKIPS.normal;
}

/** 取某场景的失败提示阈值（普通 3 / 刷歌 2） */
export function resolveFailureThreshold(mode: PlaybackFailureMode): number {
    return FAILURE_AGGREGATION_THRESHOLD[mode] ?? FAILURE_AGGREGATION_THRESHOLD.normal;
}

/**
 * @file renderer/core/echo/narrative.ts
 * @description
 * 回响文案：15 个**纯模板函数**（T45）。
 *
 * 文案原文照抄逆向报告 `app-rea/outs/04_report/03_本地推荐算法与回响.md` §2.4
 * （`ReportNarrative` 的 15 个模板）。我们做的是**填参数**，不是润色。
 *
 * 返回 `string | null`：`null` 表示「这一项没有数据」，UI 渲染「—」——
 * **不要**返回 `"0%"` / `"undefined"` / `"NaN"`，那是在数据说谎（PRD 验收 8）。
 */

/** 文案输入 */
export interface INarrativeData {
    /** 报告 */
    stats: IEcho.IEchoStats;
    /** 本期间总天数（"x 天里有 y 天在听歌" 的 x） */
    periodDays: number;
}

/**
 * 毫秒 → 人类可读时长（原文案用 `humanDuration(ms)`）。
 *
 * @param ms 毫秒
 * @returns 例如 `2 小时 5 分钟` / `18 分钟` / `40 秒`
 */
export function humanDuration(ms: number): string {
    const totalSec = Math.max(0, Math.round(Number(ms) / 1000));
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    if (hours > 0) {
        return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
    }
    if (minutes > 0) {
        return `${minutes} 分钟`;
    }
    return `${seconds} 秒`;
}

/** 当月/当年/全部的天数（daysText 的分母） */
export function periodDayCount(period: string, now: number): number {
    if (period === "ALL") {
        return 0; // ALL 没有「总天数」概念，daysText 会退化为「听了 N 天」
    }
    if (/^\d{4}-\d{2}$/.test(period)) {
        const [year, month] = period.split("-").map((part) => Number(part));
        return new Date(year, month, 0).getDate();
    }
    if (/^\d{4}$/.test(period)) {
        const year = Number(period);
        const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
        void now;
        return isLeap ? 366 : 365;
    }
    return 0;
}

/** 1 次播放 */
export function totalText(data: INarrativeData): string | null {
    const { playCount } = data.stats;
    return playCount > 0 ? `${playCount} 次播放` : null;
}

/** `${天数} 天里有 ${n} 天在听歌` */
export function daysText(data: INarrativeData): string | null {
    const { listeningDays } = data.stats;
    if (listeningDays <= 0) {
        return null;
    }
    if (data.periodDays > 0) {
        return `${data.periodDays} 天里有 ${listeningDays} 天在听歌`;
    }
    return `一共听了 ${listeningDays} 天`;
}

/** 歌手数 */
export function artistsText(data: INarrativeData): string | null {
    const { uniqueArtistCount } = data.stats;
    return uniqueArtistCount > 0 ? `听了 ${uniqueArtistCount} 位歌手` : null;
}

/** `最长连续 ${n} 天没断过` */
export function streakText(data: INarrativeData): string | null {
    const { longestStreakDays } = data.stats;
    return longestStreakDays > 0 ? `最长连续 ${longestStreakDays} 天没断过` : null;
}

/** `中间最久断了 ${n} 天` */
export function gapText(data: INarrativeData): string | null {
    const { longestGapDays } = data.stats;
    return longestGapDays > 0 ? `中间最久断了 ${longestGapDays} 天` : null;
}

/** 峰值时段 */
export function peakHourText(data: INarrativeData): string | null {
    const { peakHour } = data.stats;
    return peakHour ? `${peakHour.hour} 点是你最常听歌的时段` : null;
}

/** `一半的播放集中在 ${n} 首歌上` */
export function focusText(data: INarrativeData): string | null {
    const { focusSongCount, playCount } = data.stats;
    return playCount > 0 && focusSongCount > 0 ? `一半的播放集中在 ${focusSongCount} 首歌上` : null;
}

/** `连着放了 ${n} 遍` */
export function loopText(data: INarrativeData): string | null {
    const { topLoopSong } = data.stats;
    return topLoopSong ? `连着放了 ${topLoopSong.count} 遍` : null;
}

/** `深夜 0~5 点听了 ${n} 次` */
export function nightText(data: INarrativeData): string | null {
    const { topNightSong } = data.stats;
    return topNightSong ? `深夜 0~5 点听了 ${topNightSong.count} 次` : null;
}

/**
 * 切走榜文案（原文案原文）：
 * - `听了 ${n} 次, 只有 ${m} 次听到最后`
 * - 一次都没听完时：`听了 ${n} 次, 一次都没听到最后`
 *
 * n = `playedTimes`（总播放次数），m = `completedTimes`（完播次数）。
 */
export function skipText(data: INarrativeData): string | null {
    const { mostSkippedSong } = data.stats;
    if (!mostSkippedSong) {
        return null;
    }
    const played = mostSkippedSong.playedTimes;
    const completed = mostSkippedSong.completedTimes;
    if (completed <= 0) {
        return `听了 ${played} 次, 一次都没听到最后`;
    }
    return `听了 ${played} 次, 只有 ${completed} 次听到最后`;
}

/** 完播率 */
export function completionText(data: INarrativeData): string | null {
    const { completionRate } = data.stats;
    return completionRate === null ? null : `完播率 ${Math.round(completionRate * 100)}%`;
}

/** `其中 ${n} 首是没听过的 · 占 ${p}%` */
export function discoveryText(data: INarrativeData): string | null {
    const { newDiscovery } = data.stats;
    if (newDiscovery.count <= 0) {
        return null;
    }
    if (newDiscovery.ratio === null) {
        return `其中 ${newDiscovery.count} 首是没听过的`;
    }
    return `其中 ${newDiscovery.count} 首是没听过的 · 占 ${Math.round(newDiscovery.ratio * 100)}%`;
}

/** `最长一次连着听了 ${humanDuration}` */
export function sessionText(data: INarrativeData): string | null {
    const { longestSessionSec } = data.stats;
    return longestSessionSec > 0 ? `最长一次连着听了 ${humanDuration(longestSessionSec * 1000)}` : null;
}

/** 新收藏 */
export function newFavText(data: INarrativeData): string | null {
    const { newFavoriteCount } = data.stats;
    return newFavoriteCount > 0 ? `新增 ${newFavoriteCount} 张收藏` : null;
}

/** 环比文案的四个分支 */
export type CompareBranch = "same" | "times" | "more" | "less" | "none";

/** 环比文案结果（含分支，便于 UI 决定是否渲染变化） */
export interface ICompareTextResult {
    /** 分支；`none` = 不渲染（ALL / 无上期） */
    branch: CompareBranch;
    /** 文案；`none` 时为 null */
    text: string | null;
}

/**
 * 环比文案（`changeText` 的四个分支）。
 *
 * @param current 当前值
 * @param previous 上期值
 * @param range 范围（ALL 不环比）
 * @param prevLabel 上期称呼（"上个月" / "去年"）
 * @returns 分支 + 文案
 */
export function compareText(
    current: number,
    previous: number,
    range: IEcho.EchoRange,
    prevLabel = "上期",
): ICompareTextResult {
    if (range === "ALL") {
        return { branch: "none", text: null };
    }

    if (previous <= 0 || !Number.isFinite(previous)) {
        // 上期为 0：不能算百分比/倍数（除零）；持平就是差不多，有增长就明说「多」
        if (current <= 0) {
            return { branch: "same", text: `和${prevLabel}差不多` };
        }
        return { branch: "more", text: `比${prevLabel}多了不少` };
    }

    const ratio = current / previous;
    if (Math.abs(ratio - 1) < 0.05) {
        return { branch: "same", text: `和${prevLabel}差不多` };
    }
    if (ratio >= 2) {
        return { branch: "times", text: `是${prevLabel}的 ${Math.round(ratio * 10) / 10} 倍` };
    }
    if (current > previous) {
        return { branch: "more", text: `比${prevLabel}多 ${Math.round((ratio - 1) * 100)}%` };
    }
    return { branch: "less", text: `比${prevLabel}少 ${Math.round((1 - ratio) * 100)}%` };
}

/** 15 个模板的集合（供遍历式健壮性测试） */
export const NARRATIVE_TEMPLATES = {
    totalText,
    daysText,
    artistsText,
    streakText,
    gapText,
    peakHourText,
    focusText,
    loopText,
    nightText,
    skipText,
    completionText,
    discoveryText,
    sessionText,
    newFavText,
} as const;

export type NarrativeTemplateName = keyof typeof NARRATIVE_TEMPLATES;

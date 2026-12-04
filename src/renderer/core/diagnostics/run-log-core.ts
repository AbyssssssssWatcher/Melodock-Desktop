/**
 * @file renderer/core/diagnostics/run-log-core.ts
 * @description
 * 「单次运行日志」的纯逻辑：追加、截断、格式化（不依赖 React / 网络，可单测）。
 *
 * ## 定位
 *
 * 这是给**用户**和**AI**看的一份运行记录：播放过程中每个音源请求发生了什么
 * （取址、歌词、收藏/评论），失败原因是什么。它不是调试器，不做级别过滤，
 * 只按时间顺序如实记录。
 *
 * ## 只在内存里
 *
 * 用户明确要求「应用关闭后清理掉，只记录单次运行」：
 * 不写盘、不进 IndexedDB，`Store` 随进程销毁。导出交给用户手动点。
 */

/** 日志分类（小窗里用颜色 / 图标区分） */
export type RunLogCategory = "resolve" | "lyric" | "social" | "system";

/** 单条状态 */
export type RunLogStatus = "pending" | "ok" | "fail" | "info";

/** 一条运行日志 */
export interface IRunLogEntry {
    /** 自增 id（React key / 定位用） */
    id: number;
    /** 时间戳（毫秒） */
    at: number;
    category: RunLogCategory;
    status: RunLogStatus;
    /** 一句话标题，如 `取址 wy/320k · 某音源` */
    title: string;
    /** 明细：错误信息 / 命中 id / 码 */
    detail?: string;
    /** 关联歌曲：`歌名 - 歌手 (platform:id)` */
    song?: string;
    /** 耗时（毫秒，有配对起止时才有） */
    durationMs?: number;
}

/** 内存日志上限：再多既没人看也占内存 */
export const RUN_LOG_LIMIT = 1500;

/**
 * 追加一条日志（超出上限时丢最旧的）。
 *
 * 不修改入参数组：调用方拿到的旧快照不能被悄悄改掉。
 *
 * @param list 现有日志（时间正序，旧 → 新）
 * @param entry 新日志
 * @param limit 上限
 * @returns 新数组
 */
export function appendRunLogEntry(
    list: readonly IRunLogEntry[],
    entry: IRunLogEntry,
    limit = RUN_LOG_LIMIT,
): IRunLogEntry[] {
    const next = [...list, entry];
    return next.length > limit ? next.slice(next.length - limit) : next;
}

/**
 * 状态标签（导出的文本用）。
 *
 * @param status 状态
 * @returns 定宽标签
 */
function statusLabel(status: RunLogStatus): string {
    switch (status) {
        case "ok":
            return "OK  ";
        case "fail":
            return "FAIL";
        case "pending":
            return "....";
        default:
            return "INFO";
    }
}

/**
 * 时间戳格式化成 `HH:mm:ss.SSS`。
 *
 * @param at 毫秒时间戳
 * @returns 本地时间（日志是给人看的，不写 UTC）
 */
export function formatRunLogTime(at: number): string {
    const date = new Date(at);
    const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
        date.getMilliseconds(),
        3,
    )}`;
}

/**
 * 把日志格式化成可复制 / 可导出的纯文本。
 *
 * 每行一条，字段定宽，便于人肉扫读，也方便 AI 直接分析：
 * `[时间] [分类] [状态] (耗时) 标题 —— 歌曲 | 明细`
 *
 * @param entries 日志（时间正序）
 * @param exportedAt 导出时间（默认当前）
 * @returns 文本
 */
export function formatRunLogEntries(
    entries: readonly IRunLogEntry[],
    exportedAt = Date.now(),
): string {
    const header = [
        "MeloDock 运行日志（仅本次运行，重启即清空）",
        `导出时间：${new Date(exportedAt).toLocaleString()}`,
        `条目数：${entries.length}`,
        "----------------------------------------------------------------------",
    ];
    const lines = entries.map((entry) => {
        const segments = [
            `[${formatRunLogTime(entry.at)}]`,
            `[${entry.category}]`,
            `[${statusLabel(entry.status)}]`,
        ];
        if (typeof entry.durationMs === "number") {
            segments.push(`(${Math.round(entry.durationMs)}ms)`);
        }
        segments.push(entry.title);
        let line = segments.join(" ");
        if (entry.song) {
            line += ` —— ${entry.song}`;
        }
        if (entry.detail) {
            line += ` | ${entry.detail.replace(/\s*\r?\n\s*/g, " ")}`;
        }
        return line;
    });
    return [...header, ...lines].join("\n");
}

/**
 * 拼「歌曲标签」。
 *
 * @param input 歌名 / 歌手 / 平台 / id
 * @returns `歌名 - 歌手 (platform:id)`；字段缺失时尽量省略
 */
export function formatSongLabel(input: {
    title?: string;
    artist?: string;
    platform?: string;
    id?: string;
}): string {
    const name = [input.title, input.artist].filter(Boolean).join(" - ");
    const key = input.platform && input.id ? ` (${input.platform}:${input.id})` : "";
    return `${name || "未知歌曲"}${key}`;
}

/**
 * @file renderer/core/diagnostics/run-log.ts
 * @description
 * 运行日志的 Store 绑定（唯一写入入口）。
 *
 * 纯逻辑在 `run-log-core.ts`；这里只负责「存进 `Store` + 生成 id」，
 * 设置页的日志小窗订阅 `runLogStore` 即可实时刷新。
 *
 * 日志**只在内存**：不写盘、重启即清空（用户要求「只记录单次运行」）。
 */
import Store from "@/common/store";
import {
    appendRunLogEntry,
    formatRunLogEntries,
    RUN_LOG_LIMIT,
    type IRunLogEntry,
    type RunLogCategory,
    type RunLogStatus,
} from "./run-log-core";

/** 全部日志（时间正序：旧 → 新） */
export const runLogStore = new Store<IRunLogEntry[]>([]);

/** 自增 id */
let nextId = 1;

/**
 * 写一条运行日志。
 *
 * @param input 分类 / 状态 / 标题 / 明细 / 歌曲 / 耗时
 */
export function logRunEvent(input: {
    category: RunLogCategory;
    status: RunLogStatus;
    title: string;
    detail?: string;
    song?: string;
    durationMs?: number;
    /** 指定时间（补记历史事件时用；默认当前） */
    at?: number;
}): void {
    const entry: IRunLogEntry = {
        id: nextId++,
        at: input.at ?? Date.now(),
        category: input.category,
        status: input.status,
        title: input.title,
        detail: input.detail,
        song: input.song,
        durationMs: input.durationMs,
    };
    runLogStore.setValue(appendRunLogEntry(runLogStore.getValue(), entry, RUN_LOG_LIMIT));
}

/** 清空（用户手动点「清空」） */
export function clearRunLog(): void {
    runLogStore.setValue([]);
}

/**
 * 导出文本（复制 / 保存文件共用）。
 *
 * @returns 纯文本日志
 */
export function exportRunLogText(): string {
    return formatRunLogEntries(runLogStore.getValue());
}

export type { IRunLogEntry, RunLogCategory, RunLogStatus };
export { formatRunLogTime, formatSongLabel } from "./run-log-core";

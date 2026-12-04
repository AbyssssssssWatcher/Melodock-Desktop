/**
 * @file main/playback-diag/core.ts
 * @description
 * 播放诊断日志的**落盘核心**（纯逻辑 + 依赖注入，可直接单测，不 import electron）。
 *
 * ## 设计要点（对齐用户硬要求）
 * 1. **异步 / 批量写**：`record()` 只入内存队列并起一个 {@link DEFAULT_FLUSH_INTERVAL_MS}
 *    的定时器，真正写盘在 `flush()` 里异步进行 —— 绝不阻塞播放主链路；
 * 2. **按天轮转**：文件名由事件时间戳决定 `playback-YYYY-MM-DD.jsonl`，跨天自动分文件；
 * 3. **保留 7 天**：启动时 `prune()` 删掉早于「今天 - 6 天」的历史文件；
 * 4. **写失败只警告一次**：任何 IO 异常都被吞掉，不影响播放，也不会刷屏；
 * 5. **脱敏在落盘前**：`data` 经过 {@link redactData}，敏感信息不写盘。
 */
import path from "path";
import { redactData, shortenText } from "./redact";

/** 默认聚合间隔（毫秒）：用户要求的 200ms 批量写 */
export const DEFAULT_FLUSH_INTERVAL_MS = 200;

/** 保留天数（含今天共 7 个文件） */
export const DEFAULT_KEEP_DAYS = 7;

/** 一天毫秒数 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** 一条完整落盘记录 */
export interface IPlaybackDiagRecord {
    /** 事件时间（毫秒） */
    ts: number;
    /** 本次应用启动的 sessionId */
    sessionId: string;
    /** 歌曲键 `platform:id` */
    songKey?: string;
    title?: string;
    artist?: string;
    /** 事件名 */
    event: string;
    /** 已脱敏负载 */
    data: Record<string, unknown>;
}

/** 输入（渲染进程或主进程内部构造） */
export interface IPlaybackDiagInput {
    ts?: number;
    songKey?: string;
    title?: string;
    artist?: string;
    event: string;
    data?: Record<string, unknown>;
}

/** 写盘器依赖（全部注入，便于单测） */
export interface IPlaybackDiagWriterDeps {
    /** 本次应用启动的 sessionId */
    sessionId: string;
    /** 日志目录（惰性取，避免 app 未就绪） */
    getDir: () => string;
    /** 当前是否启用 */
    isEnabled: () => boolean;
    /** 追加写文件 */
    appendFile: (filePath: string, data: string) => Promise<void>;
    /** 递归建目录（可选） */
    mkdir?: (dir: string) => Promise<void>;
    /** 读目录（prune 用） */
    readDir?: (dir: string) => Promise<string[]>;
    /** 删文件（prune 用） */
    unlink?: (filePath: string) => Promise<void>;
    /** 内部告警（只调用一次） */
    warn?: (message: string, error?: unknown) => void;
    /** 当前时间（单测注入假时钟） */
    now?: () => number;
    /** 聚合间隔 */
    flushIntervalMs?: number;
    /** 定时器注入（单测可换成假时钟） */
    setTimer?: (callback: () => void, ms: number) => unknown;
    clearTimer?: (handle: unknown) => void;
    /** 保留天数 */
    keepDays?: number;
}

/** 取本地时区的「当天零点」 */
export function startOfLocalDay(ts: number): number {
    const date = new Date(ts);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

/**
 * 事件时间戳 → `YYYY-MM-DD`（本地时区）。
 *
 * @param ts 毫秒时间戳
 * @returns 日期键
 */
export function formatDateKey(ts: number): string {
    const date = new Date(ts);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

/**
 * 事件时间戳 → 日志文件名 `playback-YYYY-MM-DD.jsonl`。
 *
 * @param ts 毫秒时间戳
 * @returns 文件名
 */
export function playbackFileName(ts: number): string {
    return `playback-${formatDateKey(ts)}.jsonl`;
}

/**
 * 从文件名解析出该文件代表的「当天零点」。
 *
 * @param name 文件名
 * @returns 毫秒时间戳；文件名不匹配返回 `null`
 */
export function parsePlaybackFileDate(name: string): number | null {
    const match = /^playback-(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(name);
    if (!match) {
        return null;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return null;
    }
    const date = new Date(year, month - 1, day);
    // 拒绝会被 Date 自动归一化的非法日期（如 2026-02-31）
    if (
        date.getFullYear() !== year ||
        date.getMonth() !== month - 1 ||
        date.getDate() !== day
    ) {
        return null;
    }
    const ts = date.getTime();
    return Number.isFinite(ts) ? ts : null;
}

/**
 * 从目录文件列表里挑出需要删除的过期日志。
 *
 * 只认 `playback-YYYY-MM-DD.jsonl`，其它文件一律不碰（保护 `main.log` 等）。
 *
 * @param names    目录内文件名
 * @param now      当前时间
 * @param keepDays 保留天数（含今天）
 * @returns 需要删除的文件名
 */
export function selectExpiredFiles(
    names: string[],
    now: number,
    keepDays: number = DEFAULT_KEEP_DAYS,
): string[] {
    const days = Math.max(1, Math.floor(keepDays));
    const cutoff = startOfLocalDay(now) - (days - 1) * DAY_MS;
    const expired: string[] = [];
    for (const name of names) {
        const fileDate = parsePlaybackFileDate(name);
        if (fileDate !== null && fileDate < cutoff) {
            expired.push(name);
        }
    }
    return expired;
}

/**
 * 批量落盘器。
 */
export class PlaybackDiagWriter {
    private readonly deps: IPlaybackDiagWriterDeps;

    /** 待写队列（保留每条的时间戳用于分文件） */
    private pending: Array<{ ts: number; line: string }> = [];

    /** 聚合定时器句柄 */
    private timer: unknown = null;

    /** 是否正在 flush（防重入） */
    private flushing = false;

    /** 是否已经警告过（写失败只警告一次） */
    private warned = false;

    /** 是否已销毁 */
    private disposed = false;

    public constructor(deps: IPlaybackDiagWriterDeps) {
        this.deps = deps;
    }

    /** 当前时间 */
    private now(): number {
        return this.deps.now ? this.deps.now() : Date.now();
    }

    /** 聚合间隔 */
    private interval(): number {
        return Math.max(0, this.deps.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    }

    /** 只警告一次 */
    private warnOnce(message: string, error?: unknown): void {
        if (this.warned) {
            return;
        }
        this.warned = true;
        try {
            this.deps.warn?.(message, error);
        } catch {
            // 告警本身也不能抛
        }
    }

    /**
     * 投递一条事件（**同步、非阻塞**：只入队 + 起定时器）。
     *
     * @param input 事件
     */
    public record(input: IPlaybackDiagInput): void {
        if (this.disposed) {
            return;
        }
        try {
            if (!this.deps.isEnabled()) {
                return;
            }
            if (!input || typeof input.event !== "string" || !input.event) {
                return;
            }
            const ts = typeof input.ts === "number" && Number.isFinite(input.ts) ? input.ts : this.now();
            const record: IPlaybackDiagRecord = {
                ts,
                sessionId: this.deps.sessionId,
                songKey: typeof input.songKey === "string" ? shortenText(input.songKey) : undefined,
                title: typeof input.title === "string" ? shortenText(input.title) : undefined,
                artist: typeof input.artist === "string" ? shortenText(input.artist) : undefined,
                event: input.event,
                data: redactData(input.data),
            };
            const line = JSON.stringify(record);
            this.pending.push({ ts, line });
            this.schedule();
        } catch (error) {
            this.warnOnce("播放诊断日志入队失败（不影响播放）", error);
        }
    }

    /** 安排一次聚合落盘 */
    private schedule(): void {
        if (this.timer !== null) {
            return;
        }
        const setTimer = this.deps.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
        this.timer = setTimer(() => {
            this.timer = null;
            void this.flush();
        }, this.interval());
    }

    /** 取消定时器 */
    private clearScheduled(): void {
        if (this.timer === null) {
            return;
        }
        const clearTimer = this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
        try {
            clearTimer(this.timer);
        } catch {
            // 忽略
        }
        this.timer = null;
    }

    /**
     * 立即把待写队列刷到磁盘（**从不抛错**）。
     *
     * @returns 完成 Promise
     */
    public async flush(): Promise<void> {
        if (this.flushing) {
            return;
        }
        if (this.pending.length === 0) {
            return;
        }
        this.flushing = true;
        const batch = this.pending;
        this.pending = [];
        try {
            const dir = this.deps.getDir();
            if (this.deps.mkdir) {
                await this.deps.mkdir(dir);
            }
            // 按事件日期分文件（跨天时一次 flush 可能落到两个文件）
            const byFile = new Map<string, string[]>();
            for (const item of batch) {
                const fileName = playbackFileName(item.ts);
                const list = byFile.get(fileName);
                if (list) {
                    list.push(item.line);
                } else {
                    byFile.set(fileName, [item.line]);
                }
            }
            for (const [fileName, lines] of byFile) {
                await this.deps.appendFile(path.join(dir, fileName), `${lines.join("\n")}\n`);
            }
        } catch (error) {
            this.warnOnce("播放诊断日志写盘失败（不影响播放）", error);
        } finally {
            this.flushing = false;
            if (this.pending.length > 0) {
                this.schedule();
            }
        }
    }

    /**
     * 清理过期日志（保留最近 `keepDays` 天）。
     *
     * @returns 完成 Promise
     */
    public async prune(): Promise<void> {
        if (!this.deps.readDir || !this.deps.unlink) {
            return;
        }
        try {
            const dir = this.deps.getDir();
            const names = await this.deps.readDir(dir);
            const expired = selectExpiredFiles(names, this.now(), this.deps.keepDays ?? DEFAULT_KEEP_DAYS);
            for (const name of expired) {
                try {
                    await this.deps.unlink(path.join(dir, name));
                } catch {
                    // 单个文件删不掉不影响其它
                }
            }
        } catch {
            // 目录不存在 / 不可读：首次启动的正常情况，静默
        }
    }

    /** 当前待写条数（单测断言「同步入队、尚未写盘」用） */
    public pendingCount(): number {
        return this.pending.length;
    }

    /** 停止计时器并尽力把剩余队列写出去（应用退出时调用） */
    public async dispose(): Promise<void> {
        this.disposed = true;
        this.clearScheduled();
        await this.flush();
    }
}

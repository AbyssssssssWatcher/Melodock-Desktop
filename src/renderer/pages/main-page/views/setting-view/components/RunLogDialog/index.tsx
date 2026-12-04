/**
 * @file setting-view/components/RunLogDialog/index.tsx
 * @description
 * 「运行日志」小窗：把本次运行期间**所有音源请求**（取址 / 歌词 / 收藏评论）
 * 按时间列出来，支持复制、导出文件、清空。
 *
 * ## 为什么在设置里
 *
 * 用户报「播不出来 / 没歌词 / 时有时无」时，只凭界面上的「所有源都无法播放」
 * 根本判断不了是哪一步失败（取址？某个源超时？网易云限流？歌词匹配不到？）。
 * 这份日志把每一步都写下来，用户可以直接复制给开发者 / AI 分析。
 *
 * ## 只在内存
 *
 * 日志存在 `runLogStore`（内存 Store）里，不写盘 —— 用户明确要求
 * 「应用关闭后清理掉，只记录单次运行」。导出是用户主动点的动作。
 */
import { useEffect, useRef, useState } from "react";
import { toast } from "react-toastify";
import { dialogUtil, fsUtil } from "@shared/utils/renderer";
import {
    clearRunLog,
    exportRunLogText,
    formatRunLogTime,
    runLogStore,
    type IRunLogEntry,
} from "@/renderer/core/diagnostics/run-log";
import "./index.scss";

/**
 * 小窗最多渲染多少条。
 *
 * 内存里最多 1500 条，但一次性铺 1500 个 DOM 节点会让打开瞬间卡一下；
 * 只渲染最近 800 条，导出的仍是全部。
 */
const VIEW_LIMIT = 800;

/** 两位补零 */
function pad(value: number): string {
    return String(value).padStart(2, "0");
}

/** 导出文件名的时间戳：`20261115-194500` */
function fileStamp(date: Date): string {
    return (
        `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
        `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    );
}

/** 状态文案 */
function statusText(status: IRunLogEntry["status"]): string {
    switch (status) {
        case "ok":
            return "成功";
        case "fail":
            return "失败";
        case "pending":
            return "请求中";
        default:
            return "信息";
    }
}

interface IProps {
    /** 关闭小窗 */
    onClose: () => void;
}

export default function RunLogDialog(props: IProps) {
    const { onClose } = props;
    const entries = runLogStore.useValue();
    const [autoScroll, setAutoScroll] = useState(true);
    const listRef = useRef<HTMLDivElement>(null);

    const visible =
        entries.length > VIEW_LIMIT ? entries.slice(entries.length - VIEW_LIMIT) : entries;

    // 自动滚到底部（最新一条）
    useEffect(() => {
        if (!autoScroll) {
            return;
        }
        const container = listRef.current;
        if (container) {
            container.scrollTop = container.scrollHeight;
        }
    }, [entries.length, autoScroll]);

    // Esc 关闭
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [onClose]);

    async function onCopy(): Promise<void> {
        const text = exportRunLogText();
        if (!text) {
            toast.warn("还没有日志可复制");
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            toast.success("运行日志已复制到剪贴板");
        } catch {
            toast.error("复制失败，请改用「导出文件」");
        }
    }

    async function onExport(): Promise<void> {
        try {
            const now = new Date();
            const result = await dialogUtil.showSaveDialog({
                properties: ["showOverwriteConfirmation", "createDirectory"],
                filters: [{ name: "日志文件", extensions: ["log", "txt"] }],
                title: "导出运行日志",
                defaultPath: `melodock-run-log-${fileStamp(now)}.log`,
            });
            if (result.canceled || !result.filePath) {
                return;
            }
            await fsUtil.writeFile(result.filePath, exportRunLogText(), "utf-8");
            toast.success("运行日志已导出");
        } catch (error) {
            toast.error(`导出失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    return (
        <div className="run-log-dialog--mask" role="dialog" aria-label="运行日志" onClick={onClose}>
            <div className="run-log-dialog" onClick={(event) => event.stopPropagation()}>
                <header className="run-log-dialog--header">
                    <span className="run-log-dialog--title">运行日志</span>
                    <span className="run-log-dialog--count">
                        {entries.length} 条 · 仅本次运行（关闭应用后清空）
                    </span>
                    <button
                        type="button"
                        className="run-log-dialog--close"
                        onClick={onClose}
                        title="关闭"
                        aria-label="关闭"
                    >
                        ×
                    </button>
                </header>

                <div className="run-log-dialog--toolbar">
                    <button type="button" onClick={onCopy}>复制全部</button>
                    <button type="button" onClick={onExport}>导出文件</button>
                    <button
                        type="button"
                        onClick={() => {
                            clearRunLog();
                            toast.success("已清空本次运行日志");
                        }}
                    >
                        清空
                    </button>
                    <label className="run-log-dialog--auto-scroll">
                        <input
                            type="checkbox"
                            checked={autoScroll}
                            onChange={(event) => setAutoScroll(event.target.checked)}
                        />
                        自动滚动
                    </label>
                    <span className="run-log-dialog--hint">
                        记录取址 / 歌词 / 收藏评论的每一次请求与结果
                    </span>
                </div>

                <div className="run-log-dialog--body" ref={listRef}>
                    {visible.length === 0 ? (
                        <div className="run-log-dialog--empty">
                            还没有日志。播放一首歌后，这里会出现音源请求的每一步记录。
                        </div>
                    ) : (
                        visible.map((entry) => <LogRow key={entry.id} entry={entry} />)
                    )}
                </div>
            </div>
        </div>
    );
}

/** 单条日志 */
function LogRow(props: { entry: IRunLogEntry }) {
    const { entry } = props;
    return (
        <div
            className="run-log-dialog--row"
            data-status={entry.status}
            data-category={entry.category}
        >
            <span className="run-log-dialog--time">{formatRunLogTime(entry.at)}</span>
            <span className="run-log-dialog--category">{entry.category}</span>
            <span className="run-log-dialog--status">{statusText(entry.status)}</span>
            <span className="run-log-dialog--row-title">
                {entry.title}
                {typeof entry.durationMs === "number" ? (
                    <em className="run-log-dialog--duration">{Math.round(entry.durationMs)}ms</em>
                ) : null}
            </span>
            {entry.song ? <span className="run-log-dialog--song">{entry.song}</span> : null}
            {entry.detail ? <span className="run-log-dialog--detail">{entry.detail}</span> : null}
        </div>
    );
}

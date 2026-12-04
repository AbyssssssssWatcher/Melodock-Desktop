import Downloader, { type IDownloadTask } from "@/renderer/core/downloader";
import SvgAsset from "@/renderer/components/SvgAsset";
import {
    createColumnHelper,
    flexRender,
    getCoreRowModel,
    useReactTable,
} from "@tanstack/react-table";
import "./index.scss";
import { i18n } from "@/shared/i18n/renderer";
import useVirtualList from "@/hooks/useVirtualList";
import DownloadStatus from "./DownloadStatus";
import { useCallback, useMemo, useRef, useState } from "react";

const columnHelper = createColumnHelper<IDownloadTask<IMusic.IMusicItem>>();

const estimizeItemHeight = 2.6 * 13; // lineheight 2.6rem

const { t } = i18n;

/**
 * 下载中列表。
 *
 * ## 这一页为什么自己画表格，而不是用共享 `MusicList`
 * 它要的列（状态进度、任务操作）是「下载任务」独有的，共享列表里没有；
 * 而且它需要虚拟滚动 + 行内按钮，塞进通用列表反而更绕。
 *
 * ## 「来源」列已删除（用户裁决）
 * 用户原话：「把最后一列的『来源』删了，没必要表示这个。把『来源』那一列替换成
 * 操作按钮列，让每一行、每一首歌都可以单独暂停、取消和删除下载任务。」
 *
 * ## 取消 vs 删除
 * - **取消**：中止传输但**保留行**，用户可以再点「继续」重下；
 * - **删除**：中止并把这行从列表里移除。
 * 分成两个动作是因为「这次不要了」和「别再让我看见它」是两种意图。
 */
export default function Downloading() {
    const tasks = Downloader.useDownloadingTasks() ?? [];

    /** 批量编辑：开启后出现勾选列，顶部批量按钮只作用于选中项 */
    const [batchEditing, setBatchEditing] = useState(false);
    const [selected, setSelected] = useState<Set<string>>(new Set());

    /** 表格容器：用于算虚拟列表的滚动偏移（工具条 + Tab 栏的高度） */
    const tableWrapRef = useRef<HTMLDivElement>(null);

    const toggleSelect = useCallback((key: string) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(key)) {
                next.delete(key);
            } else {
                next.add(key);
            }
            return next;
        });
    }, []);

    const toggleSelectAll = useCallback(() => {
        setSelected((prev) => {
            if (prev.size === tasks.length && tasks.length > 0) {
                return new Set();
            }
            return new Set(tasks.map((task) => task.key));
        });
    }, [tasks]);

    const exitBatchEditing = useCallback(() => {
        setBatchEditing(false);
        setSelected(new Set());
    }, []);

    const columns = useMemo(() => {
        const selectColumn = columnHelper.display({
            id: "select",
            header: () => (
                <input
                    type="checkbox"
                    checked={tasks.length > 0 && selected.size === tasks.length}
                    onChange={toggleSelectAll}
                    title="全选 / 取消全选"
                />
            ),
            size: 44,
            cell: (info) => (
                <input
                    type="checkbox"
                    checked={selected.has(info.row.original.key)}
                    onChange={() => toggleSelect(info.row.original.key)}
                />
            ),
        });

        return [
            ...(batchEditing ? [selectColumn] : []),
            columnHelper.accessor((_, index) => index + 1, {
                cell: (info) => info.getValue(),
                header: () => "#",
                id: "index",
                size: 48,
            }),
            columnHelper.accessor((row) => row.payload.title, {
                id: "title",
                header: () => t("media.media_title"),
                size: 200,
                cell: (info) => <span title={info.getValue()}>{info.getValue()}</span>,
            }),
            columnHelper.accessor((row) => row.payload.artist, {
                id: "artist",
                header: () => t("media.media_type_artist"),
                size: 90,
                cell: (info) => <span title={info.getValue()}>{info.getValue()}</span>,
            }),
            columnHelper.accessor((row) => row.payload.album, {
                id: "album",
                header: () => t("media.media_type_album"),
                size: 90,
                cell: (info) => <span title={info.getValue()}>{info.getValue()}</span>,
            }),
            columnHelper.display({
                header: () => t("common.status"),
                size: 170,
                id: "status",
                cell: (info) => (
                    <DownloadStatus musicItem={info.row.original.payload}></DownloadStatus>
                ),
            }),
            /**
             * 操作列（替代原来的「来源」列）。
             *
             * 「暂停 / 继续」是同一个按钮的两种文案：只有在 `waiting | downloading`
             * 时才是「暂停」，其余状态（暂停 / 取消 / 失败）都该让用户能「继续」。
             *
             * 视觉与歌单页的 `SheetActions` 保持一致：胶囊 pill + `SvgAsset` 图标，
             * 用 `div[role="button"]` 而不是裸 `<button>`，这样悬停高亮 / 禁用态
             * 都走全局 `div[role="button"]` 那一套，不会出现两套按钮样式。
             */
            columnHelper.display({
                id: "actions",
                header: () => "操作",
                size: 196,
                cell: (info) => {
                    const task = info.row.original;
                    const canPause =
                        task.state === "waiting" || task.state === "downloading";
                    return (
                        <div className="downloading-actions">
                            <div
                                role="button"
                                className="downloading-actions--btn"
                                title={
                                    canPause
                                        ? "暂停这个任务（正在传输的请求会被真正中止）"
                                        : "重新开始这个任务"
                                }
                                onClick={() =>
                                    canPause
                                        ? Downloader.pauseTask(task.key)
                                        : Downloader.resumeTask(task.key)
                                }
                            >
                                <SvgAsset
                                    iconName={canPause ? "pause" : "play"}
                                    size={13}
                                ></SvgAsset>
                                <span>{canPause ? "暂停" : "继续"}</span>
                            </div>
                            <div
                                role="button"
                                className="downloading-actions--btn"
                                data-disabled={task.state === "cancelled"}
                                title="中止传输，但保留这一行（可以再点「继续」）"
                                onClick={() => Downloader.cancelTask(task.key)}
                            >
                                <SvgAsset iconName="x-mark" size={13}></SvgAsset>
                                <span>取消</span>
                            </div>
                            <div
                                role="button"
                                className="downloading-actions--btn downloading-actions--btn-danger"
                                title="中止并从下载列表移除这一行"
                                onClick={() => {
                                    Downloader.removeTask(task.key);
                                    setSelected((prev) => {
                                        if (!prev.has(task.key)) {
                                            return prev;
                                        }
                                        const next = new Set(prev);
                                        next.delete(task.key);
                                        return next;
                                    });
                                }}
                            >
                                <SvgAsset iconName="trash" size={13}></SvgAsset>
                                <span>删除</span>
                            </div>
                        </div>
                    );
                },
            }),
        ];
    }, [batchEditing, selected, tasks, toggleSelect, toggleSelectAll]);

    const table = useReactTable({
        debugAll: false,
        data: tasks,
        columns,
        getCoreRowModel: getCoreRowModel(),
    });

    const virtualController = useVirtualList({
        data: table.getRowModel().rows,
        scrollElementQuery: "#page-container",
        estimateItemHeight: estimizeItemHeight,
        /**
         * 工具条和 Tab 栏都在表格上方，虚拟列表必须知道这个偏移，
         * 否则滚动后行会错位（原来没传，等于把 Tab 栏高度当成了 0）。
         */
        offsetHeight: () => {
            const wrap = tableWrapRef.current;
            const page = document.querySelector("#page-container") as HTMLElement | null;
            if (!wrap || !page) {
                return 0;
            }
            return (
                wrap.getBoundingClientRect().top -
                page.getBoundingClientRect().top +
                page.scrollTop
            );
        },
    });

    /** 批量按钮作用的目标：批量编辑时只作用于选中项，否则作用于全部 */
    const targetKeys = batchEditing ? [...selected] : tasks.map((task) => task.key);
    const targetDisabled = targetKeys.length === 0;

    /**
     * 执行一次批量操作。
     *
     * 未开批量编辑时走内核的 `*All`（`pauseAllTasks` 等）而不是「逐条调用 N 次」：
     * 逐条调用会让内核每条都 `notify()` 一次，而每次 notify 都要做一份全表快照
     * （`snapshot()` 是 O(n) 拷贝），200 行就是 200 × O(n) 的对象分配，
     * 点了「全部暂停」主线程会明显顿一下。`*All` 只在结束时通知一次。
     *
     * @param one 作用于单条（批量编辑的选中项）
     * @param all 作用于全部（未开批量编辑）
     */
    const runBulk = (one: (key: string) => void, all: () => void) => {
        if (targetDisabled) {
            return;
        }
        if (batchEditing) {
            targetKeys.forEach(one);
        } else {
            all();
        }
    };

    const bulkLabel = (base: string) => (batchEditing ? `${base}选中` : `全部${base}`);

    return (
        <div className="downloading-container">
            <div className="downloading-toolbar">
                <div className="downloading-toolbar--left">
                    <div
                        role="button"
                        className="downloading-toolbar--btn"
                        data-active={batchEditing}
                        title="开启后每行出现勾选框，批量按钮只作用于勾选项"
                        onClick={() => {
                            if (batchEditing) {
                                exitBatchEditing();
                            } else {
                                setBatchEditing(true);
                            }
                        }}
                    >
                        <SvgAsset iconName="check-circle" size={14}></SvgAsset>
                        <span>{batchEditing ? "退出批量" : "批量编辑"}</span>
                    </div>
                    {batchEditing ? (
                        <span className="downloading-toolbar--hint">
                            已选 {selected.size} / {tasks.length} 项
                        </span>
                    ) : null}
                </div>

                <div className="downloading-toolbar--right">
                    <div
                        role="button"
                        className="downloading-toolbar--btn"
                        data-disabled={targetDisabled}
                        title="暂停后正在传输的请求会被真正中止，已写入的半截文件会清理"
                        onClick={() => runBulk(Downloader.pauseTask, Downloader.pauseAllTasks)}
                    >
                        <SvgAsset iconName="pause" size={14}></SvgAsset>
                        <span>{bulkLabel("暂停")}</span>
                    </div>
                    <div
                        role="button"
                        className="downloading-toolbar--btn"
                        data-disabled={targetDisabled}
                        title="已暂停 / 已取消 / 失败的任务都会重新排队"
                        onClick={() => runBulk(Downloader.resumeTask, Downloader.resumeAllTasks)}
                    >
                        <SvgAsset iconName="play" size={14}></SvgAsset>
                        <span>{bulkLabel("继续")}</span>
                    </div>
                    <div
                        role="button"
                        className="downloading-toolbar--btn"
                        data-disabled={targetDisabled}
                        title="中止传输并保留行，可以再继续"
                        onClick={() => runBulk(Downloader.cancelTask, Downloader.cancelAllTasks)}
                    >
                        <SvgAsset iconName="x-mark" size={14}></SvgAsset>
                        <span>{bulkLabel("取消")}</span>
                    </div>
                    <div
                        role="button"
                        className="downloading-toolbar--btn downloading-toolbar--btn-danger"
                        data-disabled={targetDisabled}
                        title="中止并把这些行从下载列表移除"
                        onClick={() => {
                            runBulk(Downloader.removeTask, Downloader.removeAllTasks);
                            if (batchEditing) {
                                setSelected(new Set());
                            }
                        }}
                    >
                        <SvgAsset iconName="trash" size={14}></SvgAsset>
                        <span>{bulkLabel("删除")}</span>
                    </div>
                </div>
            </div>

            {tasks.length === 0 ? (
                <div className="downloading-empty">暂无下载任务</div>
            ) : (
                <div ref={tableWrapRef} className="downloading-table-wrap">
                    <table
                        style={{
                            tableLayout: "fixed",
                            height: virtualController.totalHeight + estimizeItemHeight,
                        }}
                    >
                        <thead>
                            <tr>
                                {table.getHeaderGroups()[0].headers.map((header) => (
                                    <th
                                        key={header.id}
                                        style={{
                                            width: header.getSize(),
                                        }}
                                    >
                                        {flexRender(
                                            header.column.columnDef.header,
                                            header.getContext(),
                                        )}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody
                            style={{
                                transform: `translateY(${virtualController.startTop}px)`,
                            }}
                        >
                            {virtualController.virtualItems.map((virtualItem) => {
                                const dataItem = virtualItem.dataItem;
                                const task = dataItem.original;
                                return (
                                    <tr key={task.key}>
                                        {dataItem.getAllCells().map((cell) => (
                                            <td
                                                key={cell.id}
                                                data-column={cell.column.id}
                                                style={{
                                                    width: cell.column.getSize(),
                                                }}
                                            >
                                                {flexRender(
                                                    cell.column.columnDef.cell,
                                                    cell.getContext(),
                                                )}
                                            </td>
                                        ))}
                                    </tr>
                                );
                            })}
                        </tbody>
                        <tfoot
                            style={{
                                height:
                                    virtualController.totalHeight -
                                    virtualController.virtualItems.length *
                                        estimizeItemHeight,
                            }}
                        ></tfoot>
                    </table>
                </div>
            )}
        </div>
    );
}

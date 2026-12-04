/**
 * @file components/MusicList/row.tsx
 * @description `MusicList` 的**数据行**（`<tr>`）—— 单一职责：把给定的单元格原样渲染成一行。
 *
 * ## 为什么单独抽出来（这是 P0 修根因的关键）
 *
 * 之前 `<tr>` 里除了 `row.getVisibleCells()` 的 6 个 `<td>`，还额外插入了两个
 * `DragReceiver`（`insideTable` → 各自渲染成一个 `<td>`）。于是**数据行 8 个 td、
 * 表头只有 6 个 th**：HTML 表格会把多出来的单元格当成**新的隐式列**，
 * 而 `table-layout: fixed` 下这些隐式列又要跟「歌名 calc 列」平分剩余宽度 ——
 * 实测 1440 档表头只铺到 959.83px（容器右缘 1412.5px），右侧空白 452.67px。
 *
 * 现在拖拽放置区改成**行级 drag 事件**（见 `MusicList/index.tsx` 的 `onRowDragOver` /
 * `onRowDrop`），行里只允许出现「真实列」的单元格。本组件因此只有一件事可做：
 *
 * ```text
 * <tr>{cells}</tr>   // cells.length === 可见列数 === 表头 th 数 === colgroup col 数
 * ```
 *
 * ⚠️ **不要往这里加任何额外元素**（尤其 `<td>` / `<th>` / 拖拽接收器）：
 * 加一个 `<td>` 就多一列，表头立刻铺不满 —— 回归单测
 * `__tests__/row-structure.test.ts` 会当场变红。
 */

import { DragEventHandler, MouseEventHandler, ReactNode } from "react";

/** 落点指示：插在这一行的上边缘还是下边缘 */
export type MusicListDropEdge = "top" | "bottom";

/**
 * 本列表拖拽的 `dataTransfer.itemTag`（跨组件约定值）。
 *
 * 常量本体已挪到 `./drop-target.ts`（拖拽纯逻辑所在），这里**只做再导出**，
 * 保持 `import { MUSIC_LIST_DRAG_TAG } from "./row"` 的老写法仍然有效。
 */
export { MUSIC_LIST_DRAG_TAG } from "./drop-target";

export interface IMusicListRowProps {
    /** 行 key（透传给 `<tr key>`，仅用于 React 列表比对） */
    rowKey: string;
    /**
     * 这一行在**当前行模型**里的下标。
     *
     * 只写到 `data-row-index` 上给拖拽事件读（行级 `dragover` / `drop` 是**共用**的闭包，
     * 拿不到 varItem，只能从 `event.currentTarget.dataset.rowIndex` 取）。
     */
    rowIndex: number;
    /** **真实列**的单元格（长度必须等于可见列数）。行里不会再有任何其它单元格 */
    cells: ReactNode[];
    /** 是否处于「已选中」（右键多选 / Ctrl+A） */
    active?: boolean;
    /** 拖拽插入位置指示（`undefined` = 没有拖拽经过这一行） */
    dropEdge?: MusicListDropEdge;
    /** 整行可拖（拖拽排序）；`false` 时不挂 drag 源 */
    enableDrag?: boolean;
    onRowContextMenu?: MouseEventHandler<HTMLTableRowElement>;
    onRowClick?: MouseEventHandler<HTMLTableRowElement>;
    onRowDoubleClick?: MouseEventHandler<HTMLTableRowElement>;
    onRowDragStart?: DragEventHandler<HTMLTableRowElement>;
    onRowDragOver?: DragEventHandler<HTMLTableRowElement>;
    onRowDragLeave?: DragEventHandler<HTMLTableRowElement>;
    onRowDrop?: DragEventHandler<HTMLTableRowElement>;
    onRowDragEnd?: DragEventHandler<HTMLTableRowElement>;
}

/**
 * 按纯函数的方式数出「一行里有多少个真实单元格」。
 *
 * 给单测用：渲染结果与 `cells.length` 必须一致，**多一个都不行**。
 *
 * @param cells 传给 {@link MusicListRow} 的单元格
 * @returns 期望的 `<td>` 个数
 */
export function countRowCells(cells: ReactNode[]): number {
    return Array.isArray(cells) ? cells.length : 0;
}

/**
 * 一行数据（不包含任何拖拽接收器 / 伪列）。
 *
 * @param props 见 {@link IMusicListRowProps}
 * @returns `<tr>` 元素
 */
export default function MusicListRow(props: IMusicListRowProps) {
    const {
        rowKey,
        rowIndex,
        cells,
        active,
        dropEdge,
        enableDrag,
        onRowContextMenu,
        onRowClick,
        onRowDoubleClick,
        onRowDragStart,
        onRowDragOver,
        onRowDragLeave,
        onRowDrop,
        onRowDragEnd,
    } = props;

    return (
        <tr
            key={rowKey}
            data-row-index={rowIndex}
            data-active={active}
            /**
             * 插入位置指示：`top` / `bottom`，由 `index.scss` 给每个 `<td>`
             * 画一条 2px 的渐变线（**不加列、不占位**）。
             */
            data-drop-edge={dropEdge}
            onContextMenu={onRowContextMenu}
            onClick={onRowClick}
            onDoubleClick={onRowDoubleClick}
            draggable={enableDrag}
            onDragStart={onRowDragStart}
            onDragOver={onRowDragOver}
            onDragLeave={onRowDragLeave}
            onDrop={onRowDrop}
            onDragEnd={onRowDragEnd}
        >
            {cells}
        </tr>
    );
}
/**
 * @file components/MusicList/row-drag.ts
 * @description 行级拖拽**处理器工厂**：`dragover` / `dragleave` / `drop` / `dragend` 四件套，
 * 供 `MusicList` 挂到 `<tr>` 上（`MusicListRow` 只负责把 handler 摆到属性上）。
 *
 * ## 为什么单独抽出来
 *
 * 1. **可单测**：处理器不依赖 React state，只依赖注入的 4 个小回调，可以用假事件直接跑；
 * 2. **口径唯一**：`dataTransfer.types` 的大小写坑（QA 复审 D1）只允许在一个地方处理 ——
 *    {@link hasMusicListDragPayload}（逐项 `toLowerCase()` 后比 `itemtag`），
 *    四个 handler 全部走它，**再也不会出现「这里比 itemTag、那里比 itemtag」**；
 * 3. **不碰 DOM 结构**：放置区就是行本身，绝不往 `<tr>` 里塞任何单元格
 *    （那会多出隐式列，把表头挤成铺不满 —— task 102 的 P0）。
 *
 * ## 与既有语义的等价性
 *
 * - 指针落在行的上半 → 插到本行**之前**（旧 `DragReceiver position="top"`，`rowIndex`）；
 * - 下半 → 插到本行**之后**（旧 `position="bottom"`，`rowIndex + 1`）；
 * - `insertIndex` 的换算与列表重排数学都收在 `./drop-target`，这里只做编排。
 */

import type { MusicListDropEdge } from "./row";
import {
    DRAG_FORMAT_ITEM_INDEX,
    DRAG_FORMAT_ITEM_TAG,
    hasMusicListDragPayload,
    isMusicListDragTag,
    resolveDropInsertIndex,
} from "./drop-target";

/** 处理器需要的四个副作用（由 `MusicList` 注入；单测注入假实现） */
export interface IRowDragDeps {
    /** 当前指示线是否已经落在这一行上（`dragleave` 只在自家指示时才清） */
    isIndicatorOnRow: (rowIndex: number) => boolean;
    /** 写入指示线（同一行同一边会被上层去重，不会每帧 setState） */
    setIndicator: (rowIndex: number, edge: MusicListDropEdge) => void;
    /** 清掉指示线（幂等） */
    clearIndicator: () => void;
    /**
     * 落点：`fromIndex` = 被拖动的条目下标，`insertIndex` = 插入位（`0 ... length`）。
     *
     * 与旧 `DragReceiver.onDrop(from, to)` 同一个语义，内部走 `moveListItemTo`。
     */
    moveItem: (fromIndex: number, insertIndex: number) => void;
}

/** 四件套（`dragend` 与 `drop` 同签名，便于一起挂到行上） */
export interface IRowDragHandlers {
    onDragOver: React.DragEventHandler<HTMLTableRowElement>;
    onDragLeave: React.DragEventHandler<HTMLTableRowElement>;
    onDrop: React.DragEventHandler<HTMLTableRowElement>;
    onDragEnd: React.DragEventHandler<HTMLTableRowElement>;
}

/**
 * 从行元素读 `data-row-index`（`MusicListRow` 写在 `<tr>` 上的）。
 *
 * @param element 行元素（可能缺 dataset）
 * @returns 行下标；非法时 `-1`
 */
export function readRowIndex(element: unknown): number {
    const dataset = (element as HTMLElement | null)?.dataset;
    const raw = dataset?.rowIndex;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
}

/**
 * 指针落在行的哪一半。
 *
 * @param element 行元素
 * @param clientY 指针的视口 Y
 * @returns `top` = 插到本行之前；`bottom` = 插到本行之后
 */
export function resolveRowDropEdge(element: HTMLElement, clientY: number): MusicListDropEdge {
    const rect = element.getBoundingClientRect();
    return clientY < rect.top + rect.height / 2 ? "top" : "bottom";
}

/**
 * 造一套行级拖拽处理器。
 *
 * @param deps 四个副作用
 * @returns `{ onDragOver, onDragLeave, onDrop, onDragEnd }`
 */
export function createRowDragHandlers(deps: IRowDragDeps): IRowDragHandlers {
    const { isIndicatorOnRow, setIndicator, clearIndicator, moveItem } = deps;

    /** 只有「本列表发起的拖拽」才把整行当放置区（types 可读，getData 在 dragover 阶段被规范屏蔽） */
    const onDragOver: IRowDragHandlers["onDragOver"] = (event) => {
        if (!hasMusicListDragPayload(event.dataTransfer?.types)) {
            return;
        }
        const rowIndex = readRowIndex(event.currentTarget);
        if (rowIndex < 0) {
            return;
        }
        // 必须 preventDefault，否则浏览器不派发 drop
        event.preventDefault();
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "move";
        }
        setIndicator(rowIndex, resolveRowDropEdge(event.currentTarget, event.clientY));
    };

    /** 指针移进本行的单元格也会触发 dragleave：用 relatedTarget 过滤掉，否则指示线会闪 */
    const onDragLeave: IRowDragHandlers["onDragLeave"] = (event) => {
        const next = event.relatedTarget as Node | null;
        if (next && typeof event.currentTarget?.contains === "function" && event.currentTarget.contains(next)) {
            return;
        }
        const rowIndex = readRowIndex(event.currentTarget);
        if (rowIndex >= 0 && isIndicatorOnRow(rowIndex)) {
            clearIndicator();
        }
    };

    const onDrop: IRowDragHandlers["onDrop"] = (event) => {
        /**
         * `itemindex` 只接受**纯数字串**。
         *
         * 为什么不用 `Number(raw)`：`Number("")` 是 `0`，一旦载荷里没有下标（或为空串），
         * 会被当成「拖动第 0 首」—— 用户只是想放下，结果第一首被挪走。旧的
         * `itemIndex >= 0` 判定也有这个洞；这里顺手收紧（`startDrag` 写的一定是整数，
         * 所以真实拖拽不受影响）。
         */
        const rawIndex = event.dataTransfer?.getData(DRAG_FORMAT_ITEM_INDEX) ?? "";
        const fromIndex = /^\d+$/.test(rawIndex.trim()) ? Number(rawIndex) : -1;
        const itemTag = event.dataTransfer?.getData(DRAG_FORMAT_ITEM_TAG);
        if (!isMusicListDragTag(itemTag) || !Number.isInteger(fromIndex) || fromIndex < 0) {
            // 不是本列表的拖拽：清掉指示，交给浏览器默认行为
            clearIndicator();
            return;
        }
        const rowIndex = readRowIndex(event.currentTarget);
        const edge = resolveRowDropEdge(event.currentTarget, event.clientY);
        event.preventDefault();
        clearIndicator();
        const insertIndex = resolveDropInsertIndex(rowIndex, edge);
        if (insertIndex < 0) {
            return;
        }
        moveItem(fromIndex, insertIndex);
    };

    /** 拖拽结束（drop / 取消都算）：指示线一定收干净，避免残留 */
    const onDragEnd: IRowDragHandlers["onDragEnd"] = () => {
        clearIndicator();
    };

    return { onDragOver, onDragLeave, onDrop, onDragEnd };
}
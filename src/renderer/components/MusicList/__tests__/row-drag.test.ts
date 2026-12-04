/**
 * @file components/MusicList/__tests__/row-drag.test.ts
 * @description 行级拖拽四件套（`../row-drag.ts`）的行为单测 —— **D1 的真回归哨兵**。
 *
 * ## 守的是什么
 *
 * QA 复审（qa_round16）实测：`setData` 的 format 会被规范转小写，`dragover` 时
 * `dataTransfer.types = ["itemindex","itemtag"]`；上一版写 `types.includes("itemTag")`
 * 恒 false → `dragover` 永远早退 → `tr[data-drop-edge]` 永不写入 → 2px 指示线从不渲染
 * （排序还能成功只是因为别处有一段无条件的 `preventDefault`，属「碰巧能用」）。
 *
 * 这组用例直接把**小写 types** 喂给真实的 `onDragOver`：
 * - 命中时：调用 `preventDefault()` 并 `setIndicator(row, edge)`（生产里这就是写
 *   `data-drop-edge` 的那一步）；
 * - 不命中时：两者都不发生（不能把外部拖拽当成排序）。
 *
 * 把判定退回 `includes("itemTag")`，第一条立刻红。
 *
 * ## 为什么用「假事件」而不是 jsdom
 *
 * 仓库没有 jsdom（`node_modules/jsdom` 不存在，也不该为一个测试新增依赖）。
 * 处理器只接触 `event.{dataTransfer, currentTarget, clientY, relatedTarget,
 * preventDefault}` 五样东西，这里用**结构化假对象**喂它，跑的是**生产实现本身**
 * （`createRowDragHandlers`），不是复制粘贴的判定逻辑。
 * 「行上真的出现 `data-drop-edge`」由 `row-structure.test.ts`（真实 SSR）与
 * 真机/Electron 冒烟覆盖。
 *
 * 运行：`npx tsx --test src/renderer/components/MusicList/__tests__/row-drag.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createRowDragHandlers, readRowIndex, resolveRowDropEdge } from "../row-drag";
import type { IRowDragDeps } from "../row-drag";
import type { MusicListDropEdge } from "../row";

/** 行高与 top（偶数便于算中点：100 + 52/2 = 126） */
const ROW_TOP = 100;
const ROW_HEIGHT = 52;
const ROW_MIDDLE = ROW_TOP + ROW_HEIGHT / 2;

/** 一次调用的记录 */
interface ICalls {
    preventDefaults: number;
    indicator: Array<{ rowIndex: number; edge: MusicListDropEdge }>;
    cleared: number;
    moves: Array<{ fromIndex: number; insertIndex: number }>;
}

/**
 * 造依赖（记录所有副作用）。
 *
 * @param indicatorRow 当前指示线所在行（`-1` = 无）
 * @returns `{ deps, calls }`
 */
function makeDeps(indicatorRow = -1): { deps: IRowDragDeps; calls: ICalls } {
    const calls: ICalls = { preventDefaults: 0, indicator: [], cleared: 0, moves: [] };
    const deps: IRowDragDeps = {
        isIndicatorOnRow: (rowIndex) => rowIndex === indicatorRow,
        setIndicator: (rowIndex, edge) => calls.indicator.push({ rowIndex, edge }),
        clearIndicator: () => {
            calls.cleared += 1;
        },
        moveItem: (fromIndex, insertIndex) => calls.moves.push({ fromIndex, insertIndex }),
    };
    return { deps, calls };
}

/**
 * 造一个足够真实的拖拽事件对象（只实现处理器真正用到的那几样）。
 *
 * @param options 行下标 / 指针 Y / types / getData 数据 / 是否"指针仍在行内"
 * @returns 事件（强转成 React 的 DragEvent 形状）
 */
function makeEvent(options: {
    rowIndex: number;
    clientY: number;
    types?: string[];
    data?: Record<string, string>;
    containsNext?: boolean;
}): { event: React.DragEvent<HTMLTableRowElement>; preventDefaults: () => number } {
    let preventDefaults = 0;
    const data = options.data ?? {};
    const currentTarget = {
        dataset: { rowIndex: String(options.rowIndex) },
        getBoundingClientRect: () => ({
            top: ROW_TOP,
            height: ROW_HEIGHT,
            bottom: ROW_TOP + ROW_HEIGHT,
            left: 0,
            right: 100,
            width: 100,
            x: 0,
            y: ROW_TOP,
            toJSON: () => ({}),
        }),
        contains: () => options.containsNext === true,
        // `relatedTarget` 非空即可；`contains` 决定「是否仍在行内」
        addEventListener: (): void => undefined,
        removeEventListener: (): void => undefined,
        dispatchEvent: (): boolean => true,
    };

    const event = {
        currentTarget,
        relatedTarget: options.containsNext === undefined ? null : ({} as Node),
        clientY: options.clientY,
        preventDefault: () => {
            preventDefaults += 1;
        },
        stopPropagation: (): void => undefined,
        dataTransfer: {
            types: options.types ?? [],
            getData: (format: string) => data[format.toLowerCase()] ?? "",
            dropEffect: "none",
        },
    };

    return {
        event: event as unknown as React.DragEvent<HTMLTableRowElement>,
        preventDefaults: () => preventDefaults,
    };
}

test("[D1 回归] types = [\"itemindex\",\"itemtag\"]（规范小写）触发 dragover → preventDefault + 写落点", () => {
    const { deps, calls } = makeDeps();
    const { onDragOver } = createRowDragHandlers(deps);

    const { event, preventDefaults } = makeEvent({
        rowIndex: 3,
        clientY: ROW_TOP + 40, // 下半
        types: ["itemindex", "itemtag"],
    });
    onDragOver(event);

    assert.equal(preventDefaults(), 1, "命中载荷时必须 preventDefault（否则浏览器不派发 drop）");
    assert.deepEqual(calls.indicator, [{ rowIndex: 3, edge: "bottom" }], "必须写入落点（生产里即 data-drop-edge）");
});

test("[D1 回归] 指针在行上半 → 落点 top（插到本行之前）", () => {
    const { deps, calls } = makeDeps();
    const { onDragOver } = createRowDragHandlers(deps);

    const { event } = makeEvent({ rowIndex: 2, clientY: ROW_MIDDLE - 1, types: ["itemtag"] });
    onDragOver(event);

    assert.deepEqual(calls.indicator, [{ rowIndex: 2, edge: "top" }]);
});

test("[D1 回归] 没有本列表 tag 的 types → 不 preventDefault、不写落点", () => {
    for (const types of [[], ["text/plain"], ["itemindex"], ["files", "text/uri-list"]]) {
        const { deps, calls } = makeDeps();
        const { onDragOver } = createRowDragHandlers(deps);

        const { event, preventDefaults } = makeEvent({ rowIndex: 1, clientY: ROW_MIDDLE + 10, types });
        onDragOver(event);

        assert.equal(preventDefaults(), 0, `types=${JSON.stringify(types)} 不应 preventDefault`);
        assert.deepEqual(calls.indicator, [], `types=${JSON.stringify(types)} 不应写落点`);
    }
});

test("[drop] 本列表的拖拽：按落点边换算插入位并调用 moveItem", () => {
    const { deps, calls } = makeDeps();
    const { onDrop } = createRowDragHandlers(deps);

    // 行 3 的下半 → 插到第 4 位
    const lower = makeEvent({
        rowIndex: 3,
        clientY: ROW_TOP + 50,
        types: ["itemindex", "itemtag"],
        data: { itemindex: "1", itemtag: "musiclist" },
    });
    onDrop(lower.event);

    assert.equal(lower.preventDefaults(), 1);
    assert.deepEqual(calls.moves, [{ fromIndex: 1, insertIndex: 4 }]);
    assert.equal(calls.cleared, 1, "drop 之后指示线必须收掉");

    // 行 0 的上半 → 插到最前
    const upper = makeEvent({
        rowIndex: 0,
        clientY: ROW_TOP + 1,
        types: ["itemindex", "itemtag"],
        data: { itemindex: "2", itemtag: "musiclist" },
    });
    onDrop(upper.event);
    assert.deepEqual(calls.moves[1], { fromIndex: 2, insertIndex: 0 });
});

test("[drop] 别的组件（tag 不同）或下标非法 → 不排序，只收掉指示线", () => {
    const { deps, calls } = makeDeps();
    const { onDrop } = createRowDragHandlers(deps);

    for (const data of [
        { itemindex: "1", itemtag: "platform-like-order" },
        { itemindex: "", itemtag: "musiclist" },
        { itemindex: "-3", itemtag: "musiclist" },
    ]) {
        const { event } = makeEvent({
            rowIndex: 2,
            clientY: ROW_TOP + 30,
            types: ["itemindex", "itemtag"],
            data,
        });
        onDrop(event);
    }

    assert.deepEqual(calls.moves, [], "不是本列表的拖拽不许排序");
    assert.equal(calls.cleared, 3, "每次都要把残留指示收掉");
});

test("[dragleave] 指针仍在行内（relatedTarget 属于本行）→ 不清指示，避免闪烁", () => {
    const { deps, calls } = makeDeps(4);
    const { onDragLeave } = createRowDragHandlers(deps);

    const { event } = makeEvent({ rowIndex: 4, clientY: ROW_MIDDLE, containsNext: true });
    onDragLeave(event);

    assert.equal(calls.cleared, 0);
});

test("[dragleave] 指针离开本行 → 只清本行的指示", () => {
    // 指示在 4 号行，从 4 号行离开 → 清
    const onRow = makeDeps(4);
    const handlersOnRow = createRowDragHandlers(onRow.deps);
    handlersOnRow.onDragLeave(makeEvent({ rowIndex: 4, clientY: ROW_MIDDLE, containsNext: false }).event);
    assert.equal(onRow.calls.cleared, 1);

    // 指示在 4 号行，从 2 号行离开 → 不清（不是它挂的）
    const otherRow = makeDeps(4);
    const handlersOther = createRowDragHandlers(otherRow.deps);
    handlersOther.onDragLeave(makeEvent({ rowIndex: 2, clientY: ROW_MIDDLE, containsNext: false }).event);
    assert.equal(otherRow.calls.cleared, 0);
});

test("[dragend] 无论成败一律收掉指示线", () => {
    const { deps, calls } = makeDeps(1);
    const { onDragEnd } = createRowDragHandlers(deps);

    onDragEnd(makeEvent({ rowIndex: 1, clientY: ROW_MIDDLE }).event);
    assert.equal(calls.cleared, 1);
});

test("[工具] readRowIndex / resolveRowDropEdge 的边界", () => {
    assert.equal(readRowIndex({ dataset: { rowIndex: "7" } }), 7);
    assert.equal(readRowIndex({ dataset: { rowIndex: "-1" } }), -1);
    assert.equal(readRowIndex({ dataset: { rowIndex: "abc" } }), -1);
    assert.equal(readRowIndex({ dataset: {} }), -1);
    assert.equal(readRowIndex(null), -1);

    const element = {
        getBoundingClientRect: () => ({ top: ROW_TOP, height: ROW_HEIGHT }),
    } as unknown as HTMLElement;
    assert.equal(resolveRowDropEdge(element, ROW_TOP + 1), "top");
    assert.equal(resolveRowDropEdge(element, ROW_MIDDLE), "bottom");
    assert.equal(resolveRowDropEdge(element, ROW_TOP + ROW_HEIGHT - 1), "bottom");
});
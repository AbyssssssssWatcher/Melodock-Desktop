/**
 * @file components/MusicList/__tests__/row-structure.test.ts
 * @description 「数据行不能多出单元格」的**真实渲染**回归测试（P0 阻断项）。
 *
 * ## 守的事实（也是那次线上事故的根因）
 *
 * 线上「我喜欢」页曾出现：**数据行 8 个 `<td>`、表头只有 6 个 `<th>`**。
 * HTML 表格会把多出来的单元格当成**新的隐式列**，`table-layout: fixed` 下这些隐式列
 * 还要和「歌名 calc 列」平分剩余宽度 —— 1440 档表头只铺到 959.83px（容器右缘 1412.5px），
 * 右侧空白 452.67px。
 *
 * 现在拖拽放置区改成行级 drag 事件（`MusicList/index.tsx` 的 `handleRowDragOver` /
 * `handleRowDrop`），行里只剩**真实列**的单元格。本文件用 React 真渲染（`renderToStaticMarkup`）
 * 把 `MusicListRow` 渲染成 HTML 字符串，逐项数 `<td>` / `<th>` / `<col>`：
 *
 * - 多插一个 `<td>`（哪怕是隐藏的 0 宽拖拽接收器）→ `td 个数 === 列数` 立刻失败；
 * - 表头 / 数据行 / colgroup 三者列数不一致 → 对应的等式失败。
 *
 * 这条断言**不含任何几何计算**（node 里没有排版引擎），几何由真机 / Electron 探针验；
 * 它可以抓的正是「结构不一致」这一类根因。
 *
 * 运行：`npx tsx --test src/renderer/components/MusicList/__tests__/row-structure.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import MusicListRow, { countRowCells } from "../row";

/**
 * 统计字符串里某个标签出现次数（`<col` 要排除 `<colgroup`）。
 *
 * @param html 渲染结果
 * @param tag 小写标签名（`td` / `th` / `col`）
 * @returns 出现次数
 */
function countTags(html: string, tag: "td" | "th" | "col"): number {
    // 标签名后面必须紧跟空白、`>` 或 `/`，这样 `<colgroup` 不会被算成 `<col`
    const pattern = new RegExp(`<${tag}(?=[\\s>/])`, "gi");
    return (html.match(pattern) ?? []).length;
}

/**
 * 造 N 个「真实列」的单元格。
 *
 * @param count 单元格个数
 * @returns React 节点数组
 */
function makeCells(count: number): ReactNode[] {
    return Array.from({ length: count }, (_, index) =>
        createElement("td", { key: `cell-${index}` }, `cell-${index}`),
    );
}

/**
 * 渲染一张完整的表（colgroup + thead + 一行 tbody），列数全部取同一个 `count`。
 *
 * 之所以连表头 / colgroup 一起渲染：单看数据行看不出「8 td vs 6 th」，
 * 只有三者的列数放在一起比，结构不一致才会暴露。
 *
 * @param count 列数
 * @param enableDrag 该行是否可拖拽（**历史上正是这个开关触发了额外的 `<td>`**）
 * @returns 表格的 HTML 字符串
 */
function renderTable(count: number, enableDrag: boolean): string {
    const columns = Array.from({ length: count }, (_, index) =>
        createElement("col", { key: `col-${index}`, style: { width: "80px" } }),
    );
    const headers = Array.from({ length: count }, (_, index) =>
        createElement("th", { key: `th-${index}` }, `h${index}`),
    );

    const table = createElement(
        "table",
        { style: { tableLayout: "fixed", width: "100%" } },
        createElement("colgroup", null, columns),
        createElement("thead", null, createElement("tr", null, headers)),
        createElement(
            "tbody",
            null,
            createElement(MusicListRow, {
                rowKey: "row-0",
                rowIndex: 0,
                cells: makeCells(count),
                enableDrag,
            }),
        ),
    );

    return renderToStaticMarkup(table);
}

test("[结构] 6 列：数据行 td 数 === 表头 th 数 === colgroup col 数（可拖拽时也一样）", () => {
    for (const enableDrag of [false, true]) {
        const html = renderTable(6, enableDrag);
        const tdCount = countTags(html, "td");
        const thCount = countTags(html, "th");
        const colCount = countTags(html, "col");

        assert.equal(tdCount, 6, `enableDrag=${enableDrag}：数据行只能有 6 个 td（多一个就多一列）`);
        assert.equal(thCount, 6, `enableDrag=${enableDrag}：表头 th 数`);
        assert.equal(colCount, 6, `enableDrag=${enableDrag}：colgroup col 数`);
    }
});

test("[结构] 可拖拽行里**不允许**出现任何拖拽接收器单元格（P0 回归哨兵）", () => {
    const html = renderTable(6, true);

    assert.equal(
        html.includes("drag-receiver"),
        false,
        "行内不允许再渲染 DragReceiver / 任何额外的放置区单元格（会多出隐式列 → 表头铺不满）",
    );
    assert.equal(countTags(html, "td"), 6);
});

test("[结构] 任意列数都同构（3 / 6 / 9）：td === th === col", () => {
    for (const count of [3, 6, 9]) {
        const html = renderTable(count, true);
        assert.equal(countTags(html, "td"), count, `列数 ${count} 的 td`);
        assert.equal(countTags(html, "th"), count, `列数 ${count} 的 th`);
        assert.equal(countTags(html, "col"), count, `列数 ${count} 的 col`);
    }
});

test("[结构] 行只渲染一条 <tr>（不会因为放置区把一行拆成多行）", () => {
    const html = renderTable(6, true);
    const trCount = (html.match(/<tr(?=[\s>])/gi) ?? []).length;
    assert.equal(trCount, 2, "表头 1 行 + 数据 1 行");
});

test("[结构] countRowCells 与真实渲染的 td 数一致（纯函数与 JSX 同步）", () => {
    for (const count of [1, 6, 9]) {
        const cells = makeCells(count);
        const html = renderToStaticMarkup(
            createElement(MusicListRow, {
                rowKey: "row",
                rowIndex: 0,
                cells,
                enableDrag: true,
            }),
        );
        assert.equal(countTags(html, "td"), countRowCells(cells), `列数 ${count}`);
    }
});

test("[结构] 拖拽指示只写 data 属性，不产生额外元素/单元格", () => {
    const plain = renderToStaticMarkup(
        createElement(MusicListRow, {
            rowKey: "row",
            rowIndex: 7,
            cells: makeCells(6),
            enableDrag: true,
        }),
    );
    const withIndicator = renderToStaticMarkup(
        createElement(MusicListRow, {
            rowKey: "row",
            rowIndex: 7,
            cells: makeCells(6),
            enableDrag: true,
            dropEdge: "top",
        }),
    );

    assert.equal(withIndicator.includes('data-drop-edge="top"'), true, "落点指示写在行上");
    assert.equal(withIndicator.includes('data-row-index="7"'), true, "行下标写在行上（拖拽事件读它）");
    assert.equal(
        countTags(withIndicator, "td"),
        countTags(plain, "td"),
        "加了指示也不能改变单元格数量",
    );
});
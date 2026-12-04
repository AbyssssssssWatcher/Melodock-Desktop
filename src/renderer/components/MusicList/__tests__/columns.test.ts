/**
 * @file components/MusicList/__tests__/columns.test.ts
 * @description `MusicList` 列宽分配的纯逻辑单测（`./columns.ts`）。
 *
 * ## 守的问题
 *
 * 用户反馈「我喜欢」列表右侧有一段空白（表头分隔线止于 890px、行底却到 1190px）。
 * 根因是 `table-layout: fixed` 下**所有列都写死 px** 时，剩余宽度不会摊给已有宽度的列，
 * 于是列宽之和 < 表格宽度 → 最右侧空出一条。
 *
 * ## 现在的口径（比早先「留一列不写宽度」更强）
 *
 * 弹性列必须写成 `calc(100% - 其余列 px 之和)`，所以**列宽之和恒等于 100%**。
 * 下面的用例逐位断言这条等式 —— 任何人把弹性列也改成 px（那正是空白重现的写法），
 * 「sum === 100%」立刻变红。
 *
 * 运行：`npx tsx --test src/renderer/components/MusicList/__tests__/columns.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildFlexibleColumnWidth,
    computeMusicListColWidths,
    EXTRA_COLUMNS_HEAVY_WIDTH,
    resolveMusicListWidthMode,
} from "../columns";
import type { IMusicListColumnWidthInput, MusicListColumnWidth } from "../columns";

/** 「我喜欢」页的可见列（含新增的平台列 56px） */
const FAVORITE_HEADERS: IMusicListColumnWidthInput[] = [
    { id: "index", size: 88 },
    { id: "title", size: 320 },
    { id: "ops", size: 168 },
    { id: "album", size: 84 },
    { id: "duration", size: 62 },
    { id: "sheet-source-platform", size: 56 },
];

/** 默认五列（无追加列） */
const DEFAULT_HEADERS: IMusicListColumnWidthInput[] = FAVORITE_HEADERS.filter(
    (header) => header.id !== "sheet-source-platform",
);

/** 本地音乐页：三列文件信息（重列，合计 404px） */
const HEAVY_HEADERS: IMusicListColumnWidthInput[] = [
    ...DEFAULT_HEADERS,
    { id: "file-local-path", size: 200 },
    { id: "file-size-format", size: 116 },
    { id: "file-quality", size: 88 },
];

/**
 * 把一列宽度换算成「占表格宽度的百分比」的分子部分（px + % 两条腿相加）。
 *
 * @param width 列宽（数字 / `calc(100% - Npx)` / `undefined`）
 * @returns `{ percent, px }`；`undefined` 表示该列没有宽度（会被浏览器摊剩余）
 */
function parseWidth(width: MusicListColumnWidth): { percent: number; px: number } {
    if (typeof width === "number") {
        return { percent: 0, px: width };
    }
    assert.equal(typeof width, "string", `意外的列宽类型：${String(width)}`);
    const text = width as string;
    const flexible = /^calc\(100% - (\d+)px\)$/.exec(text);
    if (flexible) {
        return { percent: 100, px: -Number(flexible[1]) };
    }
    assert.equal(text, "100%", `只接受 calc(100% - Npx) / 100% / 数字，收到 ${text}`);
    return { percent: 100, px: 0 };
}

/**
 * 断言「列宽之和恰好等于表格宽度的 100%，且没有列是 undefined」。
 *
 * @param widths 每列宽度
 * @param label 断言失败时的上下文
 */
function assertFillsTable(widths: MusicListColumnWidth[], label: string): void {
    assert.equal(
        widths.filter((width) => width === undefined).length,
        0,
        `${label}：不允许出现没有宽度的列（剩余宽度会被浏览器按内容摊，列宽不可控）`,
    );
    const total = widths.reduce(
        (acc, width) => {
            const part = parseWidth(width);
            return { percent: acc.percent + part.percent, px: acc.px + part.px };
        },
        { percent: 0, px: 0 },
    );
    assert.equal(total.percent, 100, `${label}：相对宽度只应有一列（100%）`);
    assert.equal(total.px, 0, `${label}：px 部分必须被 calc 抵消干净，否则右侧会空出一条`);
}

test("[width-mode] 无追加列 → default；轻量追加列 → extra-light；重追加列 → extra-heavy", () => {
    assert.equal(resolveMusicListWidthMode(false, 0), "default");
    assert.equal(resolveMusicListWidthMode(true, 56), "extra-light");
    assert.equal(resolveMusicListWidthMode(true, EXTRA_COLUMNS_HEAVY_WIDTH), "extra-light");
    assert.equal(resolveMusicListWidthMode(true, EXTRA_COLUMNS_HEAVY_WIDTH + 1), "extra-heavy");
});

test("[default] 专辑列弹性（calc 100% - 其余 px），列宽之和 = 100%", () => {
    const widths = computeMusicListColWidths(DEFAULT_HEADERS, "default");
    const albumIndex = DEFAULT_HEADERS.findIndex((header) => header.id === "album");

    assertFillsTable(widths, "default");
    assert.equal(
        widths[albumIndex],
        `calc(100% - ${88 + 320 + 168 + 62}px)`,
        "默认模式由专辑列吃满剩余宽度",
    );
    widths.forEach((width, index) => {
        if (index !== albumIndex) {
            assert.equal(width, DEFAULT_HEADERS[index].size, "其余列保持 px");
        }
    });
});

test("[extra-light] 「我喜欢」平台列模式：歌名弹性，其余（含平台 56px）写 px", () => {
    const widths = computeMusicListColWidths(FAVORITE_HEADERS, "extra-light");
    const titleIndex = FAVORITE_HEADERS.findIndex((header) => header.id === "title");

    assertFillsTable(widths, "extra-light");
    assert.equal(
        widths[titleIndex],
        `calc(100% - ${88 + 168 + 84 + 62 + 56}px)`,
        "歌名列吃掉剩余宽度，右侧不会再有空白",
    );
    widths.forEach((width, index) => {
        if (index !== titleIndex) {
            assert.equal(width, FAVORITE_HEADERS[index].size, "其它列保持 px，不抢宽度");
        }
    });

    // 平台列 / 操作列必须是固定 px（否则图标会飘、♥️ 会被裁）
    const platformIndex = FAVORITE_HEADERS.findIndex(
        (header) => header.id === "sheet-source-platform",
    );
    const opsIndex = FAVORITE_HEADERS.findIndex((header) => header.id === "ops");
    assert.equal(widths[platformIndex], 56);
    assert.equal(widths[opsIndex], 168);
});

test("[default] 专辑列被隐藏时，改用歌名列弹性（默认模式也永远铺满）", () => {
    const headers = DEFAULT_HEADERS.filter((header) => header.id !== "album");
    const widths = computeMusicListColWidths(headers, "default");
    const titleIndex = headers.findIndex((header) => header.id === "title");

    assert.equal(
        widths[titleIndex],
        `calc(100% - ${88 + 168 + 62}px)`,
        "专辑列隐藏后由歌名列接管剩余宽度",
    );
    assertFillsTable(widths, "default / 隐藏专辑列");
});

test("[extra-light] 歌名列被隐藏时，改用专辑列弹性（仍然铺满，不留空白）", () => {
    const headers = FAVORITE_HEADERS.filter((header) => header.id !== "title");
    const widths = computeMusicListColWidths(headers, "extra-light");
    const albumIndex = headers.findIndex((header) => header.id === "album");

    assert.equal(
        widths[albumIndex],
        `calc(100% - ${88 + 168 + 62 + 56}px)`,
        "没有 title 时退到 album 作弹性列",
    );
    assertFillsTable(widths, "extra-light / 隐藏歌名列");
});

test("[extra-light] 标题与专辑都隐藏时，末列接管弹性（永远有且只有一个弹性列）", () => {
    const headers = FAVORITE_HEADERS.filter(
        (header) => header.id !== "title" && header.id !== "album",
    );
    const widths = computeMusicListColWidths(headers, "extra-light");
    const lastIndex = headers.length - 1;

    assert.equal(
        widths[lastIndex],
        `calc(100% - ${88 + 168 + 62}px)`,
        "末列（平台列）接管剩余宽度",
    );
    assertFillsTable(widths, "extra-light / 只剩末列");
});

test("[extra-heavy] 重追加列（本地音乐页）：全部写 px，由容器横向滚动兜住", () => {
    const widths = computeMusicListColWidths(HEAVY_HEADERS, "extra-heavy");
    assert.equal(
        widths.filter((width) => width === undefined).length,
        0,
        "重列模式不能留弹性列（否则会被压成 0 宽，最后一列看不到）",
    );
    widths.forEach((width, index) => {
        assert.equal(width, HEAVY_HEADERS[index].size, "每列都写自己的 px");
    });
});

test("[fallback] 有一列缺 size 时退回「弹性列不写宽度」（宁可浏览器摊，也不算出错的总和）", () => {
    const headers: IMusicListColumnWidthInput[] = [
        { id: "index", size: 88 },
        { id: "title", size: 320 },
        { id: "weird-extra" }, // 没有 size
    ];
    const widths = computeMusicListColWidths(headers, "extra-light");
    assert.equal(widths[1], undefined, "无法算 N 时，弹性列不写宽度（历史行为）");
    assert.equal(widths[0], 88);
    assert.equal(widths[2], undefined, "缺 size 的列同样不写宽度");
});

test("[empty] 空列数组返回空数组（不抛异常）", () => {
    assert.deepEqual(computeMusicListColWidths([], "default"), []);
});

test("[buildFlexibleColumnWidth] 0 / 非法值 → 100%，正数 → calc(100% - Npx)", () => {
    assert.equal(buildFlexibleColumnWidth(0), "100%");
    assert.equal(buildFlexibleColumnWidth(-10), "100%");
    assert.equal(buildFlexibleColumnWidth(Number.NaN), "100%");
    assert.equal(buildFlexibleColumnWidth(780), "calc(100% - 780px)");
});
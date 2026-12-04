/**
 * @file pages/main-page/views/shuffle-view/__tests__/lyric-window.test.ts
 * @description
 * 三行歌词窗口单测（**纯离线**）：正常滑窗、首尾边界用空行占位、
 * `index === -1`（还没到第一句）、空歌词表、脏下标；
 * 以及后加的「跳过空行」两个纯函数（`resolveActiveLyricIndex` /
 * `pickLyricWindowSkippingBlank`）—— 全空表、全角空格、首句前有空行、
 * 末句后有空行、`index = -1`。
 *
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/shuffle-view/__tests__/lyric-window.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    pickLyricWindow,
    pickLyricWindowSkippingBlank,
    resolveActiveLyricIndex,
} from "../lyric-window";

/** 四行歌词（够覆盖「中间行上下都有内容」） */
const LYRICS = [
    { lrc: "第一句" },
    { lrc: "第二句" },
    { lrc: "第三句" },
    { lrc: "第四句" },
];

test("中间行：上下各取一行", () => {
    assert.deepEqual(pickLyricWindow(LYRICS, 1), {
        previous: "第一句",
        current: "第二句",
        next: "第三句",
    });
});

test("首句：上一行为空行占位（不能塌成两行）", () => {
    assert.deepEqual(pickLyricWindow(LYRICS, 0), {
        previous: "",
        current: "第一句",
        next: "第二句",
    });
});

test("末句：下一行为空行占位", () => {
    assert.deepEqual(pickLyricWindow(LYRICS, 3), {
        previous: "第三句",
        current: "第四句",
        next: "",
    });
});

test("index = -1（还没唱到第一句）：中上留空，第一句出现在下方", () => {
    assert.deepEqual(pickLyricWindow(LYRICS, -1), {
        previous: "",
        current: "",
        next: "第一句",
    });
});

test("空歌词表 / 空值：三行全空（调用方负责填兜底文案）", () => {
    assert.deepEqual(pickLyricWindow([], 0), { previous: "", current: "", next: "" });
    assert.deepEqual(pickLyricWindow(null, 3), { previous: "", current: "", next: "" });
    assert.deepEqual(pickLyricWindow(undefined, -1), {
        previous: "",
        current: "",
        next: "",
    });
});

test("下标越界 / 非有限数：收敛到合法范围，不抛错", () => {
    assert.deepEqual(pickLyricWindow(LYRICS, 99), {
        previous: "第三句",
        current: "第四句",
        next: "",
    });
    assert.deepEqual(pickLyricWindow(LYRICS, Number.NaN), {
        previous: "",
        current: "",
        next: "第一句",
    });
    assert.deepEqual(pickLyricWindow(LYRICS, 2.7), {
        previous: "第二句",
        current: "第三句",
        next: "第四句",
    });
});

test("下标为负且超过 -1：三行全空（不能倒着取到末尾那行）", () => {
    assert.deepEqual(pickLyricWindow(LYRICS, -5), {
        previous: "",
        current: "",
        next: "",
    });
});

test("±Infinity 按「还没到第一句」处理，不抛错", () => {
    const expected = { previous: "", current: "", next: "第一句" };
    assert.deepEqual(pickLyricWindow(LYRICS, Number.POSITIVE_INFINITY), expected);
    assert.deepEqual(pickLyricWindow(LYRICS, Number.NEGATIVE_INFINITY), expected);
});

test("下标为小数：向零取整（-0.5 等价于 0，不抛错）", () => {
    assert.deepEqual(pickLyricWindow(LYRICS, 1.99), {
        previous: "第一句",
        current: "第二句",
        next: "第三句",
    });
    assert.deepEqual(pickLyricWindow(LYRICS, -0.5), {
        previous: "",
        current: "第一句",
        next: "第二句",
    });
});

test("单行歌词表：首行既是当前行也是唯一行", () => {
    assert.deepEqual(pickLyricWindow([{ lrc: "只有一句" }], 0), {
        previous: "",
        current: "只有一句",
        next: "",
    });
});

test("歌词行内容脏（空串 / 缺字段 / null）：占位为空串，不抛错", () => {
    // 空串是合法的「这一句没有文字」，上下行不受影响
    assert.deepEqual(pickLyricWindow([{ lrc: "上" }, { lrc: "" }, { lrc: "下" }], 1), {
        previous: "上",
        current: "",
        next: "下",
    });

    // 解析器偶尔会产出缺字段 / null 的条目（空行过滤没做干净时），不能因此崩掉
    const dirty = [{ lrc: "上" }, {}, null, { lrc: "下" }] as unknown as {
        lrc: string;
    }[];
    assert.deepEqual(pickLyricWindow(dirty, 1), {
        previous: "上",
        current: "",
        next: "",
    });
    assert.deepEqual(pickLyricWindow(dirty, 3), {
        previous: "",
        current: "下",
        next: "",
    });
});

/* ------------------------------------------------ resolveActiveLyricIndex */

/** 段落之间有空行的歌词（前奏两行空、中间一段空、结尾一行空） */
const WITH_BLANKS = [
    { lrc: "" },
    { lrc: "   " },
    { lrc: "第一句" },
    { lrc: "第二句" },
    { lrc: "" },
    { lrc: "第三句" },
    { lrc: "" },
];

test("resolveActiveLyricIndex：实词行原样返回", () => {
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, 2), 2);
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, 3), 3);
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, 5), 5);
});

test("resolveActiveLyricIndex：走到空行时退回上一句实词行（不滚动）", () => {
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, 4), 3);
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, 6), 5);
});

test("resolveActiveLyricIndex：首句前全是空行时往后找第一句实词", () => {
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, 0), 2);
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, 1), 2);
});

test("resolveActiveLyricIndex：index = -1（还没唱到第一句）返回 -1", () => {
    assert.equal(resolveActiveLyricIndex(WITH_BLANKS, -1), -1);
    assert.equal(resolveActiveLyricIndex(LYRICS, -1), -1);
});

test("resolveActiveLyricIndex：整首都是空行返回 -1", () => {
    assert.equal(resolveActiveLyricIndex([], 0), -1);
    assert.equal(
        resolveActiveLyricIndex([{ lrc: "" }, { lrc: "  " }, { lrc: "" }], 1),
        -1,
    );
    // 全角空格也算空
    assert.equal(resolveActiveLyricIndex([{ lrc: "\u3000" }], 0), -1);
});

test("resolveActiveLyricIndex：全角空格不算实词，跳到下一句", () => {
    const fullWidth = [{ lrc: "\u3000" }, { lrc: "实词" }, { lrc: "\u3000\u3000" }];
    assert.equal(resolveActiveLyricIndex(fullWidth, 0), 1);
    assert.equal(resolveActiveLyricIndex(fullWidth, 1), 1);
    assert.equal(resolveActiveLyricIndex(fullWidth, 2), 1);
});

test("resolveActiveLyricIndex：下标越界收敛（小数 / 超大 / NaN / Infinity）", () => {
    assert.equal(resolveActiveLyricIndex(LYRICS, 99), 3);
    assert.equal(resolveActiveLyricIndex(LYRICS, 2.7), 2);
    assert.equal(resolveActiveLyricIndex(LYRICS, Number.NaN), -1);
    assert.equal(resolveActiveLyricIndex(LYRICS, Number.POSITIVE_INFINITY), -1);
    assert.equal(resolveActiveLyricIndex(LYRICS, -5), -1);
});

/* ------------------------------------- pickLyricWindowSkippingBlank */

test("跳过空行：窗口里三行都是实词行", () => {
    assert.deepEqual(pickLyricWindowSkippingBlank(WITH_BLANKS, 3), {
        previous: "第一句",
        current: "第二句",
        next: "第三句",
    });
});

test("跳过空行：走到中间空行 → 高亮停在上一句，下一句是后面的实词", () => {
    assert.deepEqual(pickLyricWindowSkippingBlank(WITH_BLANKS, 4), {
        previous: "第一句",
        current: "第二句",
        next: "第三句",
    });
});

test("跳过空行：首句前有空行 → 当前句是第一句实词，上一行为空串", () => {
    assert.deepEqual(pickLyricWindowSkippingBlank(WITH_BLANKS, 0), {
        previous: "",
        current: "第一句",
        next: "第二句",
    });
});

test("跳过空行：末句后有空行 → 高亮停在末句实词，下一行为空串", () => {
    assert.deepEqual(pickLyricWindowSkippingBlank(WITH_BLANKS, 6), {
        previous: "第二句",
        current: "第三句",
        next: "",
    });
});

test("跳过空行：index = -1 保持旧语义（中上留空，第一句在下方预览）", () => {
    assert.deepEqual(pickLyricWindowSkippingBlank(LYRICS, -1), {
        previous: "",
        current: "",
        next: "第一句",
    });
    assert.deepEqual(pickLyricWindowSkippingBlank(WITH_BLANKS, -1), {
        previous: "",
        current: "",
        next: "第一句",
    });
});

test("跳过空行：空表 / 空值 / 全空行表 → 三行全空", () => {
    assert.deepEqual(pickLyricWindowSkippingBlank([], 0), {
        previous: "",
        current: "",
        next: "",
    });
    assert.deepEqual(pickLyricWindowSkippingBlank(null, 3), {
        previous: "",
        current: "",
        next: "",
    });
    assert.deepEqual(pickLyricWindowSkippingBlank(undefined, -1), {
        previous: "",
        current: "",
        next: "",
    });
    assert.deepEqual(
        pickLyricWindowSkippingBlank([{ lrc: "" }, { lrc: "\u3000" }], 1),
        { previous: "", current: "", next: "" },
    );
});

test("跳过空行：连续空行不会让窗口塌成两行（仍取最近的实词）", () => {
    const many = [
        { lrc: "甲" },
        { lrc: "" },
        { lrc: "" },
        { lrc: "" },
        { lrc: "乙" },
        { lrc: "" },
        { lrc: "" },
        { lrc: "丙" },
    ];
    assert.deepEqual(pickLyricWindowSkippingBlank(many, 2), {
        previous: "",
        current: "甲",
        next: "乙",
    });
    assert.deepEqual(pickLyricWindowSkippingBlank(many, 6), {
        previous: "甲",
        current: "乙",
        next: "丙",
    });
});

test("跳过空行：单行实词表 —— 自己就是当前行", () => {
    assert.deepEqual(pickLyricWindowSkippingBlank([{ lrc: "只有一句" }], 0), {
        previous: "",
        current: "只有一句",
        next: "",
    });
});

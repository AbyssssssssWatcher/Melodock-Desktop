/**
 * @file components/MusicList/__tests__/column-widths.test.ts
 * @description 「列宽可拖拽」的纯逻辑单测（`./columns.ts` 的第二段）。
 *
 * ## 守的四件事（与需求一一对应）
 *
 * 1. **默认宽度常量**：标题 340（历史实测 679，减半口径）、专辑 240（历史 120 加宽一倍），
 *    其余四列保持 88 / 168 / 62 / 56；
 * 2. **拖拽 clamp**：最小 48px、最大 = 容器 60%；NaN / 未知容器也不能拖出 0 或负数；
 * 3. **持久化往返**：`encode` → `decode` 逐项相等，脏数据（字符串 / 负数 / 数组 / null）被丢弃；
 * 4. **恢复默认**：单列恢复只删那一项，全部恢复得到空表。
 *
 * ## 几何口径（默认由**专辑**吸收剩余宽度）
 *
 * 1440 档真机实测容器宽 1173（来自 QA 的 `colWidths` 之和），默认 px 合计 954，
 * 差 219。这 219 给专辑 → 标题渲染 **340**（需求「减半」）、专辑渲染 240 + 219 = 459。
 * 反过来把 219 给标题就变成 559 / 240 —— 两种不可能同时精确满足。
 * 用户拖动专辑后，吸收职责交给标题列（需求 B），所以「拖小总宽 → 剩余给标题」成立。
 *
 * 运行：`npx tsx --test src/renderer/components/MusicList/__tests__/column-widths.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    clampMusicListColumnWidth,
    decodeMusicListColumnWidths,
    DEFAULT_MUSIC_LIST_COLUMN_WIDTHS,
    encodeMusicListColumnWidths,
    MUSIC_LIST_COLUMN_WIDTHS_CONFIG_KEY,
    MUSIC_LIST_MAX_COLUMN_WIDTH_RATIO,
    MUSIC_LIST_MIN_COLUMN_WIDTH,
    pickMusicListFillColumnIndex,
    resetAllMusicListColumnWidths,
    resetMusicListColumnWidth,
    resolveResizableMusicListColWidths,
} from "../columns";
import type { IMusicListColumnWidthInput, MusicListColumnWidth } from "../columns";

/** 「我喜欢」页的六列（与 index.tsx 的 columnDef / 平台列 size 一致） */
const FAVORITE_HEADERS: IMusicListColumnWidthInput[] = [
    { id: "index", size: 88 },
    { id: "title", size: 340 },
    { id: "ops", size: 168 },
    { id: "album", size: 240 },
    { id: "duration", size: 62 },
    { id: "sheet-source-platform", size: 56 },
];

/** 1440 档真机实测的表格容器宽度（QA 日志里 `colWidths` 之和 = 1173） */
const CONTAINER_1440 = 1173;

/** 下标查询（读用例时不用数格子） */
const at = (id: string): number =>
    FAVORITE_HEADERS.findIndex((header) => header.id === id);

/**
 * 把 `col` 宽度换算成「占表格宽度的百分比分子 / px」两条腿。
 *
 * @param width 列宽
 * @returns `{ percent, px }`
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
 * 断言「列宽之和恰好等于表格宽度的 100%，右侧空白 0」。
 *
 * @param widths 每列宽度
 * @param label 断言失败时的上下文
 */
function assertFillsContainer(widths: MusicListColumnWidth[], label: string): void {
    assert.equal(
        widths.filter((width) => width === undefined).length,
        0,
        `${label}：不允许出现没有宽度的列`,
    );
    const total = widths.reduce(
        (acc, width) => {
            const part = parseWidth(width);
            return { percent: acc.percent + part.percent, px: acc.px + part.px };
        },
        { percent: 0, px: 0 },
    );
    assert.equal(total.percent, 100, `${label}：只能有一列是相对宽度（100%）`);
    assert.equal(total.px, 0, `${label}：px 部分必须被 calc 抵消干净，否则右侧会空出一条`);
}

test("[defaults] 默认宽度常量：标题 340（减半）、专辑 240（加宽一倍）、其余不变", () => {
    assert.equal(MUSIC_LIST_MIN_COLUMN_WIDTH, 48);
    assert.equal(MUSIC_LIST_MAX_COLUMN_WIDTH_RATIO, 0.6);
    assert.deepEqual(DEFAULT_MUSIC_LIST_COLUMN_WIDTHS, {
        index: 88,
        title: 340,
        ops: 168,
        album: 240,
        duration: 62,
    });
    // 历史值：标题实测 679 → 340 约 -50%；专辑 120 → 240 恰好 ×2
    assert.equal(DEFAULT_MUSIC_LIST_COLUMN_WIDTHS.title, 340);
    assert.equal(DEFAULT_MUSIC_LIST_COLUMN_WIDTHS.album, 240);
});

test("[clamp] 下限 48 / 上限容器 60% / 非法值不产生 0 或负数", () => {
    // 下限
    assert.equal(clampMusicListColumnWidth(10, 1200), 48);
    assert.equal(clampMusicListColumnWidth(0, 1200), 48);
    assert.equal(clampMusicListColumnWidth(-300, 1200), 48);
    // 上限 = floor(1200 * 0.6) = 720
    assert.equal(clampMusicListColumnWidth(2000, 1200), 720);
    assert.equal(clampMusicListColumnWidth(720, 1200), 720);
    // 正常区间原样（取整）
    assert.equal(clampMusicListColumnWidth(333.4, 1200), 333);
    // NaN / Infinity → 下限（不会出现 NaN 宽度）
    assert.equal(clampMusicListColumnWidth(Number.NaN, 1200), 48);
    assert.equal(clampMusicListColumnWidth(Number.POSITIVE_INFINITY, 1200), 48);
    // 容器未知时只做下限约束（首帧还没量到宽度）
    assert.equal(clampMusicListColumnWidth(5000, 0), 5000);
    assert.equal(clampMusicListColumnWidth(10, Number.NaN), 48);
});

test("[fill] 默认（无拖拽）：标题恰好 340、专辑吸收剩余 219、右侧空白 0", () => {
    const resolved = resolveResizableMusicListColWidths(
        FAVORITE_HEADERS,
        {},
        CONTAINER_1440,
    );

    assert.equal(resolved.filled, true, "应有一列吸收剩余宽度");
    assert.equal(resolved.overflow, false, "总宽小于容器时不允许横向滚动");
    assertFillsContainer(resolved.widths, "默认 / 1173");

    assert.equal(resolved.totalPx, 954, "默认 px 之和 = 88 + 340 + 168 + 240 + 62 + 56");
    assert.equal(resolved.renderedPx[at("title")], 340, "标题按需求渲染 340（减半）");
    assert.equal(
        resolved.renderedPx[at("album")],
        CONTAINER_1440 - 714,
        "专辑 = 240 默认 + 219 吸收 = 459",
    );
    assert.equal(resolved.renderedPx[at("ops")], 168, "操作列保持 168，不被压窄");
    assert.equal(
        resolved.renderedPx.reduce((sum, width) => sum + width, 0),
        CONTAINER_1440,
        "渲染宽度之和 = 容器宽度（右侧空白 0）",
    );
});

test("[fill/B] 用户把专辑拖窄后，剩余宽度交给标题列吸收（且拖拽起点连续）", () => {
    // 拖拽起点 = 默认渲染宽度 459，用户向左拖到 400
    const resolved = resolveResizableMusicListColWidths(
        FAVORITE_HEADERS,
        { album: 400 },
        CONTAINER_1440,
    );

    assert.equal(resolved.filled, true);
    assert.equal(resolved.renderedPx[at("album")], 400, "专辑被用户精确控制");
    // 其余：88 + 168 + 62 + 56 = 374，专辑 400 → 标题 = 1173 - 774 = 399
    assert.equal(resolved.renderedPx[at("title")], CONTAINER_1440 - 374 - 400);
    assert.ok(
        resolved.renderedPx[at("title")] > DEFAULT_MUSIC_LIST_COLUMN_WIDTHS.title,
        "标题渲染宽度大于默认 340 = 它在吸收剩余宽度（需求 B）",
    );
    assert.equal(
        resolved.renderedPx.reduce((sum, width) => sum + width, 0),
        CONTAINER_1440,
    );
    assertFillsContainer(resolved.widths, "用户拖过专辑");

    // 拖拽起点恰好是默认渲染宽度时，「换成标题吸收」的切换点无跳变：
    // 标题渲染 340（= 默认值），专辑仍是用户看到的 459。
    const atSwitch = resolveResizableMusicListColWidths(
        FAVORITE_HEADERS,
        { album: 459 },
        CONTAINER_1440,
    );
    assert.equal(atSwitch.renderedPx[at("title")], 340, "切换瞬间标题仍是 340，没有跳变");
    assert.equal(atSwitch.renderedPx[at("album")], 459);
});

test("[fill] 用户拖过标题后，改由专辑列吸收；标题仍按拖拽值渲染", () => {
    const resolved = resolveResizableMusicListColWidths(
        FAVORITE_HEADERS,
        { title: 400 },
        CONTAINER_1440,
    );

    assert.equal(resolved.filled, true);
    assert.equal(resolved.renderedPx[at("title")], 400, "标题按用户拖拽的 400 渲染");
    // 其余：88 + 168 + 62 + 56 = 374，标题 400 → 专辑 = 1173 - 774 = 399
    assert.equal(resolved.renderedPx[at("album")], CONTAINER_1440 - 374 - 400);
    assert.equal(
        resolved.renderedPx.reduce((sum, width) => sum + width, 0),
        CONTAINER_1440,
    );
    assertFillsContainer(resolved.widths, "用户拖过标题");
});

test("[overflow] 总宽 ≥ 容器：全部写 px + 允许横向滚动，操作列不被裁", () => {
    const containerWidth = 800;
    const resolved = resolveResizableMusicListColWidths(FAVORITE_HEADERS, {}, containerWidth);

    assert.equal(resolved.overflow, true, "总宽 954 > 800，应允许横向滚动");
    assert.equal(resolved.filled, false, "溢出时不再有吸收列");
    resolved.widths.forEach((width, index) => {
        assert.equal(width, FAVORITE_HEADERS[index].size, "每列都写自己的 px");
    });
    assert.equal(resolved.widths[at("ops")], 168, "操作列始终 168，不被压窄");
});

test("[fill-pick] 默认吸收列是专辑；专辑被拖过后换成标题；都被拖过退到末列", () => {
    assert.equal(pickMusicListFillColumnIndex(FAVORITE_HEADERS, {}), at("album"));
    assert.equal(
        pickMusicListFillColumnIndex(FAVORITE_HEADERS, { album: 300 }),
        at("title"),
    );
    assert.equal(
        pickMusicListFillColumnIndex(FAVORITE_HEADERS, { title: 400 }),
        at("album"),
    );
    assert.equal(
        pickMusicListFillColumnIndex(FAVORITE_HEADERS, { title: 400, album: 300 }),
        FAVORITE_HEADERS.length - 1,
        "标题与专辑都被拖过 → 末列（来源平台列）接管",
    );
});

test("[persist] encode → decode 往返一致；脏数据被丢弃", () => {
    const overrides = { title: 420, album: 288 };
    const encoded = encodeMusicListColumnWidths(overrides);
    const decoded = decodeMusicListColumnWidths(encoded);
    assert.deepEqual(decoded, { title: 420, album: 288 });
    // 配置键必须稳定（改了会让老用户的宽度设置失效）
    assert.equal(MUSIC_LIST_COLUMN_WIDTHS_CONFIG_KEY, "normal.musicListColumnWidths");

    // 脏数据：字符串 / 负数 / NaN / 数组 / null / 过小
    assert.deepEqual(decodeMusicListColumnWidths(undefined), {});
    assert.deepEqual(decodeMusicListColumnWidths(null), {});
    assert.deepEqual(decodeMusicListColumnWidths([1, 2, 3]), {});
    assert.deepEqual(
        decodeMusicListColumnWidths({
            title: "420",
            album: -1,
            duration: Number.NaN,
            ops: 200,
        }),
        { ops: 200 },
        "非法条目被丢弃、合法条目保留",
    );
    // 小于下限的存档值被抬到 48
    assert.deepEqual(decodeMusicListColumnWidths({ title: 12 }), { title: 48 });
});

test("[reset] 单列恢复只删这一列；全部恢复得到空表", () => {
    const overrides = { title: 420, album: 288, ops: 200 };
    assert.deepEqual(resetMusicListColumnWidth(overrides, "album"), {
        title: 420,
        ops: 200,
    });
    // 不修改入参
    assert.deepEqual(overrides, { title: 420, album: 288, ops: 200 });
    // 恢复不存在的列 = 原样返回（新对象）
    assert.deepEqual(resetMusicListColumnWidth(overrides, "nope"), overrides);
    assert.deepEqual(resetAllMusicListColumnWidths(), {});
});

test("[reset] 恢复后重新解析：标题回到 340、专辑回到「240 + 吸收」", () => {
    const withOverride = resolveResizableMusicListColWidths(
        FAVORITE_HEADERS,
        { title: 500, album: 300 },
        CONTAINER_1440,
    );
    assert.equal(withOverride.renderedPx[at("title")], 500);

    const reset = resolveResizableMusicListColWidths(
        FAVORITE_HEADERS,
        resetAllMusicListColumnWidths(),
        CONTAINER_1440,
    );
    assert.equal(reset.renderedPx[at("title")], 340, "标题回到默认 340");
    assert.equal(reset.renderedPx[at("album")], CONTAINER_1440 - 714, "专辑回到默认吸收宽度");
});

test("[fallback] 容器宽度未知：全部 px，不填充也不溢出（首帧安全）", () => {
    const resolved = resolveResizableMusicListColWidths(FAVORITE_HEADERS, {}, 0);
    assert.equal(resolved.filled, false);
    assert.equal(resolved.overflow, false);
    assert.deepEqual(resolved.widths, [88, 340, 168, 240, 62, 56]);
});

test("[fallback] 空列数组返回空结果（不抛异常）", () => {
    const resolved = resolveResizableMusicListColWidths([], {}, 1000);
    assert.deepEqual(resolved, {
        widths: [],
        renderedPx: [],
        overflow: false,
        filled: false,
        totalPx: 0,
    });
});
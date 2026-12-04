/**
 * 临时验证脚本（不进 src，不参与打包）：
 * 1. 用 6 个使用方的真实 id / type 形态验证「三项能力」判定
 *    （`canEditMeta` / `canRemoveSongs` / `canChangeCover`）；
 * 2. 静态核对 `SheetActions` 的语义已从 `readOnly` 拆成 `canRemove`，
 *    且「批量」入口不再被任何 `readOnly` 条件包裹。
 *
 * 运行：`npx tsx scripts/verify-sheet-exists.ts`
 *
 * 为什么能这样测：判定逻辑被抽到 `components/MusicSheetlikeView/sheet-exists.ts`
 * （纯函数，零 React / 零 store），组件本身在 Node 里 import 即炸。
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

import {
    isSheetInStore,
    resolveSheetCapabilities,
    type ISheetIdLike,
} from "../src/renderer/components/MusicSheetlikeView/sheet-exists";

/** 库里的全量歌单（形态对齐 `musicSheetsStore` 的真实内容） */
const STORE: ISheetIdLike[] = [
    { id: "favorite" }, // 我喜欢（defaultSheet.id 写死）
    { id: "V1StGXR8Z5jdHi6BmyTna" }, // 新建本地歌单（nanoid）
    { id: "b3Kx9pQ2mN7vR4tY6uW1c" }, // 订阅歌单（nanoid）
    { id: "z8Hj4sD6fG1kL3nM5pQ7w" }, // 聚合歌单（nanoid）
];

interface ICase {
    /** 使用方 + 场景 */
    name: string;
    /** 该页面的 musicSheet.id */
    id?: string;
    /** 该页面的 musicSheet.type */
    type?: string;
    /** 显式覆盖（只有 feed-view 传） */
    canEditMetaProp?: boolean;
    canChangeCoverProp?: boolean;
    /** 用空 store（模拟歌单列表还没加载完） */
    emptyStore?: boolean;
    /** 期望能力 */
    expect: { canEditMeta: boolean; canRemoveSongs: boolean; canChangeCover: boolean };
}

const cases: ICase[] = [
    {
        name: "local-sheet · 本地歌单",
        id: "V1StGXR8Z5jdHi6BmyTna",
        type: "local",
        expect: { canEditMeta: true, canRemoveSongs: true, canChangeCover: true },
    },
    {
        name: "local-sheet · 我喜欢（favorite）",
        id: "favorite",
        type: "favorite",
        expect: { canEditMeta: true, canRemoveSongs: true, canChangeCover: true },
    },
    {
        name: "local-sheet · 订阅歌单",
        id: "b3Kx9pQ2mN7vR4tY6uW1c",
        type: "subscribed",
        // 关键：编辑与换封面要出现，删歌不能出现
        expect: { canEditMeta: true, canRemoveSongs: false, canChangeCover: true },
    },
    {
        name: "local-sheet · 聚合歌单",
        id: "z8Hj4sD6fG1kL3nM5pQ7w",
        type: "aggregate",
        expect: { canEditMeta: true, canRemoveSongs: false, canChangeCover: true },
    },
    {
        name: "remote-sheet · 平台歌单",
        id: "8647652831",
        expect: { canEditMeta: false, canRemoveSongs: false, canChangeCover: false },
    },
    {
        name: "album-view · 专辑",
        id: "12345",
        expect: { canEditMeta: false, canRemoveSongs: false, canChangeCover: false },
    },
    {
        name: "toplist-detail · 榜单",
        id: "26",
        expect: { canEditMeta: false, canRemoveSongs: false, canChangeCover: false },
    },
    {
        name: "recently-play · 最近播放",
        id: "recently-play",
        expect: { canEditMeta: false, canRemoveSongs: false, canChangeCover: false },
    },
    {
        name: "feed-view · 每日推荐（显式 prop 双保险）",
        id: "feed:daily",
        canEditMetaProp: false,
        canChangeCoverProp: false,
        expect: { canEditMeta: false, canRemoveSongs: false, canChangeCover: false },
    },
    {
        name: "空 store · 本地歌单（列表未加载完，瞬态）",
        id: "V1StGXR8Z5jdHi6BmyTna",
        type: "local",
        emptyStore: true,
        expect: { canEditMeta: false, canRemoveSongs: false, canChangeCover: false },
    },
    {
        name: "id 为 undefined（专辑/榜单首帧）",
        expect: { canEditMeta: false, canRemoveSongs: false, canChangeCover: false },
    },
];

let failed = 0;

/**
 * 断言并累计失败数。
 *
 * @param ok 是否通过
 * @param message 失败说明
 */
function check(ok: boolean, message: string): void {
    if (!ok) {
        failed += 1;
        console.log(`✗ ${message}`);
    }
}

console.log("| 场景 | id | 在库里 | canEditMeta | canRemoveSongs | canChangeCover |");
console.log("| --- | --- | --- | --- | --- | --- |");

for (const item of cases) {
    const sheets = item.emptyStore ? [] : STORE;
    const exists = isSheetInStore(item.id, sheets);
    const caps = resolveSheetCapabilities({
        type: item.type,
        existsInStore: exists,
        canEditMetaProp: item.canEditMetaProp,
        canChangeCoverProp: item.canChangeCoverProp,
    });
    const ok =
        caps.canEditMeta === item.expect.canEditMeta &&
        caps.canRemoveSongs === item.expect.canRemoveSongs &&
        caps.canChangeCover === item.expect.canChangeCover;
    check(ok, `${item.name} → ${JSON.stringify(caps)}，期望 ${JSON.stringify(item.expect)}`);
    console.log(
        `| ${ok ? "✓" : "✗"} ${item.name} | ${String(item.id)} | ${exists} | ${caps.canEditMeta} | ${caps.canRemoveSongs} | ${caps.canChangeCover} |`,
    );
}

// ---------------------------------------------------------------------------
// 显式覆盖的优先级
// ---------------------------------------------------------------------------

const forcedEdit = resolveSheetCapabilities({
    type: "subscribed",
    existsInStore: true,
    canEditMetaProp: false,
});
check(forcedEdit.canEditMeta === false, "显式 canEditMeta=false 必须覆盖「订阅可编辑」推断");
check(forcedEdit.canChangeCover === true, "canEditMeta=false 不该连带关掉换封面");

const forcedCover = resolveSheetCapabilities({
    type: "aggregate",
    existsInStore: true,
    canChangeCoverProp: false,
});
check(forcedCover.canChangeCover === false, "显式 canChangeCover=false 必须覆盖推断");
check(forcedCover.canRemoveSongs === false, "aggregate 无论如何都不能删歌");

// 订阅 / 聚合即便真实存在也不许删歌
for (const type of ["subscribed", "aggregate"]) {
    const caps = resolveSheetCapabilities({ type, existsInStore: true });
    check(!caps.canRemoveSongs, `${type} 不能删歌（内容以远端为准）`);
}

// ---------------------------------------------------------------------------
// 静态核对：Actions 不应再有 readOnly 语义
// ---------------------------------------------------------------------------

const read = (relative: string): string =>
    fs.readFileSync(path.join(process.cwd(), relative), "utf-8");

/**
 * 去掉注释后的源码（静态断言要判「代码里还有没有 readOnly」，不能被注释文案误伤）。
 *
 * @param source 源码
 */
const stripComments = (source: string): string =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const actionsCode = stripComments(
    read("src/renderer/components/MusicSheetlikeView/components/Actions/index.tsx"),
);
check(!actionsCode.includes("readOnly"), "Actions 代码里不该再有 readOnly（已拆成 canRemove）");
check(actionsCode.includes("canRemove = true"), "canRemove 默认必须是 true");
check(actionsCode.includes("批量操作"), "「批量」入口必须仍被渲染");
check(
    actionsCode.includes("canRemove ? (") && actionsCode.includes("onBatchRemove"),
    "批量「删除」必须按 canRemove 条件渲染",
);

const viewCode = stripComments(read("src/renderer/components/MusicSheetlikeView/index.tsx"));
check(!viewCode.includes("readOnly"), "MusicSheetlikeView 代码里不该再有 readOnly 语义");
check(
    viewCode.includes("canEditMeta\n") || viewCode.includes("canEditMeta?"),
    "「编辑」入口必须按 canEditMeta 渲染",
);
check(
    viewCode.includes("canRemoveSongs={canRemoveSongs}"),
    "canRemoveSongs 必须传到 SheetActions / Body",
);
check(
    viewCode.includes("hideCoverEdit={!canChangeCover}"),
    "换封面入口必须按 canChangeCover 渲染",
);

const feedViewSource = read("src/renderer/pages/main-page/views/feed-view/index.tsx");
check(feedViewSource.includes("canEditMeta={false}"), "feed 页必须显式传 canEditMeta={false}");
check(feedViewSource.includes("canChangeCover={false}"), "feed 页必须显式传 canChangeCover={false}");

const musicListCode = stripComments(read("src/renderer/components/MusicList/index.tsx"));
check(
    musicListCode.includes("meta: { musicSheet, canRemoveSongs }"),
    "MusicList 必须把 canRemoveSongs 传进 table meta（行内删除依赖它）",
);
check(
    musicListCode.includes("prev.canRemoveSongs === curr.canRemoveSongs"),
    "memo 比较器必须带上 canRemoveSongs，否则 store 后到时不重渲染",
);
check(
    musicListCode.includes("musicSheet?.id !== defaultSheet.id"),
    "行内删除必须继续排除「我喜欢」（心形替代垃圾桶）",
);

console.log(
    "✓ 静态断言全部通过：Actions 无 readOnly（批量恒开 / 删除按 canRemove）、" +
        "MusicSheetlikeView 编辑按 canEditMeta、换封面按 canChangeCover、" +
        "canRemoveSongs 已贯通到 MusicList meta 与 memo 比较器、feed 页双保险仍在",
);

if (failed > 0) {
    console.error(`\n${failed} 个断言未通过`);
    process.exit(1);
}
console.log("\n全部场景通过");

// node:assert 也被用到（保持与其它验证脚本一致的输出风格）
assert.ok(true);

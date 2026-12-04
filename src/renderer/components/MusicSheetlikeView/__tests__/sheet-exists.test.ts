/**
 * @file components/MusicSheetlikeView · 「这个歌单页有哪些能力」判定单测
 * @description
 * 运行：`npx tsx --test src/renderer/components/MusicSheetlikeView/__tests__/sheet-exists.test.ts`
 *
 * `sheet-exists.ts` 是零依赖纯函数（不碰 React / store / Dexie），所以可以直接在 Node 里跑。
 *
 * 本批（收藏 / 订阅语义重构第一批）的核心断言是**只读语义按 `(type, aggregateMode)` 两维算**：
 *
 * | 用户说法 | 落库形态 | canRemoveSongs |
 * | --- | --- | --- |
 * | 收藏 | `local` | true |
 * | 收藏 | `aggregate` + `snapshot`（含缺省 `undefined`） | true |
 * | 订阅 | `subscribed` | false |
 * | 订阅 | `aggregate` + `subscribe` | false |
 *
 * 其中最容易写错的是「聚合 + 缺省」：老数据没有 `aggregateMode` 字段，
 * 必须落到**可编辑**那一侧（缺省 = snapshot）；写成 `aggregateMode !== "snapshot"`
 * 会把它误判成订阅，等于「聚合依旧恒只读」，与用户要求相反。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    isSheetInStore,
    resolveRemoveMusicTarget,
    resolveSheetCapabilities,
    type ISheetCapabilityInput,
} from "../sheet-exists";
import { FAVORITE_SHEET_ID } from "@/common/constant";

/** 造一份入参（默认：库里有真实行的本地歌单） */
function input(overrides: Partial<ISheetCapabilityInput> = {}): ISheetCapabilityInput {
    return { type: "local", existsInStore: true, ...overrides };
}

test("收藏 · 本地歌单（local）可以删歌", () => {
    const caps = resolveSheetCapabilities(input({ type: "local" }));

    assert.equal(caps.canRemoveSongs, true);
    assert.equal(caps.canEditMeta, true);
    assert.equal(caps.canChangeCover, true);
});

test("收藏 · 我喜欢（favorite）与本地歌单同口径", () => {
    const caps = resolveSheetCapabilities(input({ type: "favorite" }));

    assert.equal(caps.canRemoveSongs, true);
    assert.equal(caps.canEditMeta, true);
    assert.equal(caps.canChangeCover, true);
});

test("订阅 · 订阅歌单（subscribed）不能删歌，但能改名 / 换封面", () => {
    const caps = resolveSheetCapabilities(input({ type: "subscribed" }));

    assert.equal(caps.canRemoveSongs, false);
    assert.equal(caps.canEditMeta, true);
    assert.equal(caps.canChangeCover, true);
});

test("收藏 · 聚合快照（aggregate + snapshot）**可以**删歌", () => {
    const caps = resolveSheetCapabilities(
        input({ type: "aggregate", aggregateMode: "snapshot" }),
    );

    assert.equal(caps.canRemoveSongs, true);
    assert.equal(caps.canEditMeta, true);
    assert.equal(caps.canChangeCover, true);
});

test("收藏 · 聚合缺省 aggregateMode（老数据）按 snapshot 处理，可以删歌", () => {
    // 老库里的聚合歌单根本没有这个字段；升级后应立刻变成可编辑
    const caps = resolveSheetCapabilities(input({ type: "aggregate" }));

    assert.equal(caps.canRemoveSongs, true);
    assert.equal(caps.canEditMeta, true);
    assert.equal(caps.canChangeCover, true);
});

test("订阅 · 聚合订阅（aggregate + subscribe）不能删歌，但能改名 / 换封面", () => {
    const caps = resolveSheetCapabilities(
        input({ type: "aggregate", aggregateMode: "subscribe" }),
    );

    assert.equal(caps.canRemoveSongs, false);
    assert.equal(caps.canEditMeta, true);
    assert.equal(caps.canChangeCover, true);
});

test("aggregateMode 对非聚合歌单没有副作用", () => {
    // 脏数据：本地歌单上挂了 subscribe（不该出现），语义仍由 type 决定
    const local = resolveSheetCapabilities(
        input({ type: "local", aggregateMode: "subscribe" }),
    );
    assert.equal(local.canRemoveSongs, true);

    // 反过来，订阅歌单挂 snapshot 也不会变成可删
    const subscribed = resolveSheetCapabilities(
        input({ type: "subscribed", aggregateMode: "snapshot" }),
    );
    assert.equal(subscribed.canRemoveSongs, false);
});

test("虚拟歌单（库里没有这一行）三项能力全否", () => {
    // 平台歌单 / 专辑 / 榜单 / 最近播放 / feed 都是临时造的 musicSheet
    const virtual = resolveSheetCapabilities(input({ type: undefined, existsInStore: false }));
    assert.deepEqual(virtual, {
        canEditMeta: false,
        canRemoveSongs: false,
        canChangeCover: false,
    });

    // 即便 type 是 local / aggregate，只要库里没有行也不许删（会产幽灵数据）
    for (const type of ["local", "favorite", "subscribed", "aggregate"]) {
        const caps = resolveSheetCapabilities(input({ type, existsInStore: false }));
        assert.equal(caps.canRemoveSongs, false, `type=${type} 虚拟歌单不该能删歌`);
        assert.equal(caps.canEditMeta, false);
        assert.equal(caps.canChangeCover, false);
    }
});

test("显式覆盖 canEditMeta / canChangeCover 时优先用覆盖值，且不影响 canRemoveSongs", () => {
    const caps = resolveSheetCapabilities(
        input({
            type: "subscribed",
            existsInStore: true,
            canEditMetaProp: false,
            canChangeCoverProp: false,
        }),
    );

    assert.deepEqual(caps, {
        canEditMeta: false,
        canRemoveSongs: false,
        canChangeCover: false,
    });

    // feed 页显式传 canEditMeta: false 作双保险（聚合快照仍然可删歌）
    const feed = resolveSheetCapabilities(
        input({
            type: "aggregate",
            aggregateMode: "snapshot",
            existsInStore: true,
            canEditMetaProp: false,
        }),
    );
    assert.equal(feed.canEditMeta, false);
    assert.equal(feed.canRemoveSongs, true);
});

test("isSheetInStore：只认库里的 id（nanoid / favorite），undefined 与非库 id 一律 false", () => {
    const sheets = [{ id: "V1StGXR8_Z5jdHi6B-myT" }, { id: "favorite" }];

    assert.equal(isSheetInStore("V1StGXR8_Z5jdHi6B-myT", sheets), true);
    assert.equal(isSheetInStore("favorite", sheets), true);
    // 平台歌单 / 专辑 id（数字短串）不可能撞上库内 id
    assert.equal(isSheetInStore("3778678", sheets), false);
    assert.equal(isSheetInStore(undefined, sheets), false);
    assert.equal(isSheetInStore("", sheets), false);
    assert.equal(isSheetInStore("favorite", null), false);
    assert.equal(isSheetInStore("favorite", undefined), false);
});

// ---------------------------------------------------------------------------
// 批量移除的落点（「我喜欢」必须走 removeMusicFromFavorite）
// ---------------------------------------------------------------------------

test("resolveRemoveMusicTarget：「我喜欢」→ favorite；普通歌单 / 缺失 id → sheet", () => {
    // 用共享常量断言（与 `default-sheet.ts` 的 id 同源，避免测试里再造一份字面量）
    assert.equal(resolveRemoveMusicTarget(FAVORITE_SHEET_ID), "favorite");
    // 再按字面量锁一次：常量若被人改成别的值，这里会立刻红（提醒同步改 default-sheet）
    assert.equal(resolveRemoveMusicTarget("favorite"), "favorite");

    // 普通本地歌单（nanoid）/ 平台歌单 / 专辑 / 榜单 / 最近播放 / feed 一律走通用删除
    assert.equal(resolveRemoveMusicTarget("V1StGXR8_Z5jdHi6B-myT"), "sheet");
    assert.equal(resolveRemoveMusicTarget("3778678"), "sheet");
    assert.equal(resolveRemoveMusicTarget("recently-play"), "sheet");
    assert.equal(resolveRemoveMusicTarget("feed:daily"), "sheet");
    assert.equal(resolveRemoveMusicTarget("favorite2"), "sheet");
    assert.equal(resolveRemoveMusicTarget(" favorite"), "sheet", "不做 trim：id 是精确匹配");
});

test("resolveRemoveMusicTarget：id 缺失（undefined / null / 空串）→ sheet（不猜）", () => {
    assert.equal(resolveRemoveMusicTarget(undefined), "sheet");
    assert.equal(resolveRemoveMusicTarget(null), "sheet");
    assert.equal(resolveRemoveMusicTarget(""), "sheet");
});

test("resolveRemoveMusicTarget 是纯函数：同一入参恒同一结果（无隐式状态）", () => {
    for (let index = 0; index < 3; index += 1) {
        assert.equal(resolveRemoveMusicTarget(FAVORITE_SHEET_ID), "favorite");
        assert.equal(resolveRemoveMusicTarget("other"), "sheet");
    }
});

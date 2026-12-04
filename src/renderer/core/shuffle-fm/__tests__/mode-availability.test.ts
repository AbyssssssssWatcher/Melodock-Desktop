/**
 * @file renderer/core/shuffle-fm/__tests__/mode-availability.test.ts
 * @description
 * 「某个模式 / 场景取不到歌」的会话级记忆（纯内存，无 IO）。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-fm/__tests__/mode-availability.test.ts`
 *
 * 覆盖：
 * - 选择键归一（空 mode / 空 scene → 空串，平台无关地稳定）；
 * - 默认流（双空）**永不**被标记（它取不到歌是另一类问题）；
 * - 按平台清理 / 全清；
 * - 「整份目录都兑现不了」的判据（目录层据此收起模式分组）。
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
    consumeFmFallbackNotice,
    fmSelectionKey,
    getFmCatalogUnavailableReason,
    isFmCatalogExhausted,
    isFmCatalogUnavailable,
    isFmSelectionUnavailable,
    markFmCatalogUnavailable,
    markFmSelectionUnavailable,
    resetFmSelectionAvailability,
    setFmFallbackNotice,
} from "../mode-availability";

/** 每个用例前清空记忆（模块级 Set，同进程用例会互相污染） */
beforeEach(() => {
    resetFmSelectionAvailability();
});

test("fmSelectionKey：空串与 undefined 一律归一成同一把键", () => {
    assert.equal(fmSelectionKey("wy", "FAMILIAR", null), "wy|FAMILIAR|");
    assert.equal(fmSelectionKey("wy", "FAMILIAR", undefined), "wy|FAMILIAR|");
    assert.equal(fmSelectionKey("wy", "  FAMILIAR  ", ""), "wy|FAMILIAR|");
    assert.equal(fmSelectionKey("wy", null, "CURE"), "wy||CURE");
    assert.equal(fmSelectionKey("wy"), "wy||");
});

test("标记后能被同键查询命中，其它档不受影响", () => {
    markFmSelectionUnavailable("wy", "SCENE_RCMD", "CURE");
    assert.equal(isFmSelectionUnavailable("wy", "SCENE_RCMD", "CURE"), true);
    assert.equal(isFmSelectionUnavailable("wy", "SCENE_RCMD", "RELAX"), false, "别的场景不受影响");
    assert.equal(isFmSelectionUnavailable("wy", "FAMILIAR", null), false);
    assert.equal(isFmSelectionUnavailable("tx", "SCENE_RCMD", "CURE"), false, "平台之间互不影响");
});

test("默认流（mode / scene 都空）不会被记住 —— 那是「真没数据」，不该影响目录", () => {
    markFmSelectionUnavailable("wy", null, null);
    markFmSelectionUnavailable("wy", "", "");
    assert.equal(isFmSelectionUnavailable("wy", null, null), false);
});

test("按平台清理只清自己，不影响其它平台", () => {
    markFmSelectionUnavailable("wy", "FAMILIAR");
    markFmSelectionUnavailable("tx", "guessYouLike", "1001");
    resetFmSelectionAvailability("wy");
    assert.equal(isFmSelectionUnavailable("wy", "FAMILIAR"), false);
    assert.equal(isFmSelectionUnavailable("tx", "guessYouLike", "1001"), true);
});

test("全清（不传平台）把记忆重置为空", () => {
    markFmSelectionUnavailable("wy", "EXPLORE");
    markFmSelectionUnavailable("kg", "small");
    resetFmSelectionAvailability();
    assert.equal(isFmSelectionUnavailable("wy", "EXPLORE"), false);
    assert.equal(isFmSelectionUnavailable("kg", "small"), false);
});

test("isFmCatalogExhausted：全不可用才算「耗尽」，空目录不算", () => {
    const selections = [
        { mode: "FAMILIAR" },
        { mode: "EXPLORE" },
        { mode: "SCENE_RCMD", scene: "CURE" },
    ];
    assert.equal(isFmCatalogExhausted("wy", selections), false, "都没标记时不算耗尽");
    assert.equal(isFmCatalogExhausted("wy", []), false, "空目录不算耗尽（没有可选内容≠不可用）");

    markFmSelectionUnavailable("wy", "FAMILIAR");
    markFmSelectionUnavailable("wy", "EXPLORE");
    assert.equal(isFmCatalogExhausted("wy", selections), false, "还有一档可用");
    markFmSelectionUnavailable("wy", "SCENE_RCMD", "CURE");
    assert.equal(isFmCatalogExhausted("wy", selections), true, "三档都不可用 = 耗尽");
});

test("整组不可用：标记后查询命中，原因码可按平台读回，平台之间互不影响", () => {
    assert.equal(isFmCatalogUnavailable("wy"), false);
    markFmCatalogUnavailable("wy", "mode-empty");
    assert.equal(isFmCatalogUnavailable("wy"), true);
    assert.equal(isFmCatalogUnavailable("tx"), false);
    assert.equal(getFmCatalogUnavailableReason("wy"), "mode-empty");
    assert.equal(getFmCatalogUnavailableReason("tx"), "", "没标记时原因为空串");
});

test("整组不可用：按平台清理 / 全清都会一起复位", () => {
    markFmCatalogUnavailable("wy", "mode-error");
    markFmCatalogUnavailable("tx", "pool-empty");

    resetFmSelectionAvailability("wy");
    assert.equal(isFmCatalogUnavailable("wy"), false);
    assert.equal(isFmCatalogUnavailable("tx"), true, "只清自己");

    resetFmSelectionAvailability();
    assert.equal(isFmCatalogUnavailable("tx"), false);
});

test("回落提示：同平台覆盖、一次性消费，清理时一起复位", () => {
    setFmFallbackNotice("kg", "第一档已回到默认");
    setFmFallbackNotice("kg", "第二档已回到默认");
    assert.equal(consumeFmFallbackNotice("kg"), "第二档已回到默认", "同平台只留最后一条");
    assert.equal(consumeFmFallbackNotice("kg"), null, "消费后清空，不重复弹");

    setFmFallbackNotice("kg", "再来一次");
    resetFmSelectionAvailability("kg");
    assert.equal(consumeFmFallbackNotice("kg"), null, "按平台清理要连带清提示");

    setFmFallbackNotice("wy", "别的平台");
    resetFmSelectionAvailability();
    assert.equal(consumeFmFallbackNotice("wy"), null, "全清也要连带清提示");
});
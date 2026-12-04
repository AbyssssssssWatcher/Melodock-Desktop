/**
 * @file renderer/core/navigation/__tests__/right-click-back.test.ts
 * @description
 * 「右键返回上一页」的判定逻辑（排除规则的优先级）+ 右键菜单标记的时效性。
 *
 * 这些用例只打纯逻辑，不碰 DOM：DOM 适配（`closest` / `isContentEditable` /
 * 滚动条几何）在 `shouldHandleContextMenu` 里，属于薄封装；真正的策略全在
 * `decideRightClickBack` 这一张布尔表里，任何一条排除规则被删掉这里都会变红。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    decideRightClickBack,
    type IRightClickFacts,
} from "../right-click-back";
import {
    isMenuRequestJustShown,
    markContextMenuRequest,
    resetContextMenuRequest,
} from "../context-menu-request";

/** 全部条件都成立：一次「干净的」页面空白右键 */
const CLEAN: IRightClickFacts = {
    defaultPrevented: false,
    button: 2,
    inEditable: false,
    onScrollbar: false,
    inCustomMenuTarget: false,
    menuJustShown: false,
    canGoBack: true,
};

describe("decideRightClickBack", () => {
    it("空白处右键且能后退 → 执行返回", () => {
        const result = decideRightClickBack({ ...CLEAN });
        assert.equal(result.handle, true);
        assert.equal(result.reason, "handled");
    });

    it("业务已经 preventDefault（自有菜单写法之一）→ 不接管", () => {
        const result = decideRightClickBack({ ...CLEAN, defaultPrevented: true });
        assert.equal(result.handle, false);
        assert.equal(result.reason, "already-prevented");
    });

    it("非右键（键盘菜单 / button=0）→ 不接管", () => {
        const result = decideRightClickBack({ ...CLEAN, button: 0 });
        assert.equal(result.handle, false);
        assert.equal(result.reason, "not-right-button");
    });

    it("输入框 / textarea / contenteditable → 不接管", () => {
        const result = decideRightClickBack({ ...CLEAN, inEditable: true });
        assert.equal(result.handle, false);
        assert.equal(result.reason, "editable");
    });

    it("落在自带右键菜单的元素里 → 不接管", () => {
        const result = decideRightClickBack({ ...CLEAN, inCustomMenuTarget: true });
        assert.equal(result.handle, false);
        assert.equal(result.reason, "custom-menu");
    });

    it("落在滚动条上 → 不接管", () => {
        const result = decideRightClickBack({ ...CLEAN, onScrollbar: true });
        assert.equal(result.handle, false);
        assert.equal(result.reason, "scrollbar");
    });

    it("这一下刚被业务菜单接管 → 不接管", () => {
        const result = decideRightClickBack({ ...CLEAN, menuJustShown: true });
        assert.equal(result.handle, false);
        assert.equal(result.reason, "menu-request");
    });

    it("没有上一页（历史 idx=0）→ 不接管、也不 preventDefault", () => {
        const result = decideRightClickBack({ ...CLEAN, canGoBack: false });
        assert.equal(result.handle, false);
        assert.equal(result.reason, "no-history");
    });

    it("多条排除规则同时命中时按优先级返回（先命中先返回）", () => {
        const result = decideRightClickBack({
            ...CLEAN,
            defaultPrevented: true,
            inEditable: true,
            onScrollbar: true,
        });
        assert.equal(result.reason, "already-prevented");
        assert.equal(decideRightClickBack({ ...CLEAN, inEditable: true, onScrollbar: true }).reason, "editable");
        assert.equal(
            decideRightClickBack({ ...CLEAN, inCustomMenuTarget: true, menuJustShown: true }).reason,
            "custom-menu",
        );
    });
});

describe("context menu request marker", () => {
    it("同一坐标、同一时刻 → 认作业务菜单接管", () => {
        resetContextMenuRequest();
        markContextMenuRequest(320, 240, 1000);
        assert.equal(isMenuRequestJustShown(320, 240, 1000), true);
        // 小幅抖动（±3px）仍在容差内
        assert.equal(isMenuRequestJustShown(322, 237, 1005), true);
    });

    it("坐标差超出容差 → 不是同一次右键", () => {
        resetContextMenuRequest();
        markContextMenuRequest(320, 240, 1000);
        assert.equal(isMenuRequestJustShown(340, 240, 1000), false);
        assert.equal(isMenuRequestJustShown(320, 200, 1000), false);
    });

    it("标记已过期 → 不再影响后续右键", () => {
        resetContextMenuRequest();
        markContextMenuRequest(320, 240, 1000);
        assert.equal(isMenuRequestJustShown(320, 240, 1000 + 301), false);
    });

    it("系统时钟回拨（now 早于标记时刻）→ 视为过期", () => {
        resetContextMenuRequest();
        markContextMenuRequest(320, 240, 1000);
        assert.equal(isMenuRequestJustShown(320, 240, 900), false);
    });

    it("reset 之后不再命中", () => {
        resetContextMenuRequest();
        markContextMenuRequest(320, 240, 1000);
        resetContextMenuRequest();
        assert.equal(isMenuRequestJustShown(320, 240, 1000), false);
    });

    it("非法坐标不会写入标记（避免整页右键都被吃掉）", () => {
        resetContextMenuRequest();
        markContextMenuRequest(Number.NaN, 240, 1000);
        assert.equal(isMenuRequestJustShown(Number.NaN, 240, 1000), false);
        assert.equal(isMenuRequestJustShown(0, 240, 1000), false);
    });
});
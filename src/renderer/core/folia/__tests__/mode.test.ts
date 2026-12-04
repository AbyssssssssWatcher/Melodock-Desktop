/**
 * @file renderer/core/folia/__tests__/mode.test.ts
 * @description
 * Folia 模式开关的契约测试。
 *
 * 这三条是「进 Folia 后原页面不见了 / 退出能回到来源页 / 窗口尺寸不变」的
 * 状态前提 —— 窗口尺寸本身由「同窗口切换」这个设计保证（代码里没有 setSize），
 * 能离线锁住的只有状态机本身。
 */

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
    enterFoliaMode,
    exitFoliaMode,
    foliaActiveStore,
    foliaBackRequestStore,
    foliaOriginStore,
    isFoliaModeActive,
    requestFoliaBack,
} from "../mode";

describe("Folia 模式开关", () => {
    beforeEach(() => {
        // store 是模块级单例，用例之间必须复位，否则顺序一变就互相污染
        foliaActiveStore.setValue(false);
        foliaOriginStore.setValue("main");
    });

    it("默认不在模式里", () => {
        assert.equal(isFoliaModeActive(), false);
        assert.equal(foliaOriginStore.getValue(), "main");
    });

    it("从主页进入：origin=main，主动开关为真", () => {
        enterFoliaMode();
        assert.equal(isFoliaModeActive(), true);
        assert.equal(foliaOriginStore.getValue(), "main");
    });

    it("从刷歌页进入：origin=shuffle（退出要回到刷歌页，而不是主页）", () => {
        enterFoliaMode("shuffle");
        assert.equal(isFoliaModeActive(), true);
        assert.equal(foliaOriginStore.getValue(), "shuffle");
    });

    it("退出只关开关，origin 保留（供上层判断回到哪个壳）", () => {
        enterFoliaMode("shuffle");
        exitFoliaMode();
        assert.equal(isFoliaModeActive(), false);
        assert.equal(foliaOriginStore.getValue(), "shuffle");
    });

    it("重复进入是幂等的，只刷新 origin", () => {
        enterFoliaMode("main");
        enterFoliaMode("shuffle");
        enterFoliaMode("shuffle");
        assert.equal(isFoliaModeActive(), true);
        assert.equal(foliaOriginStore.getValue(), "shuffle");
    });
});

describe("Folia 内部返回信号（右键 / 旧页面的 melo-back）", () => {
    beforeEach(() => {
        foliaActiveStore.setValue(false);
        foliaOriginStore.setValue("main");
        foliaBackRequestStore.setValue(0);
    });

    it("每次请求都自增：连按两次返回各触发一次", () => {
        requestFoliaBack();
        requestFoliaBack();
        assert.equal(foliaBackRequestStore.getValue(), 2);
    });

    it("与音箱开关无关：请求返回不会改变 F 模式的开 / 关", () => {
        enterFoliaMode("main");
        requestFoliaBack();
        assert.equal(isFoliaModeActive(), true);
        assert.equal(foliaActiveStore.getValue(), true);
    });
});

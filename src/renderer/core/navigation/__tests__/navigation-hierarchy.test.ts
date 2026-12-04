/**
 * @file renderer/core/navigation/__tests__/navigation-hierarchy.test.ts
 * @description
 * 层级导航运行时容器的行为测试：层级栈推进、滚动记忆、状态记忆、层级返回。
 *
 * 纯规则在 `page-levels.test.ts` 里覆盖；这里只测「容器」把规则与记忆接起来之后
 * 的行为（尤其是返回时把滚动位置挂到待恢复队列上）。
 */

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
    clearPendingScrollRestore,
    hasPendingScrollRestore,
    navigateBack,
    navigationHierarchyStore,
    peekPendingScrollRestore,
    readPageMemory,
    readPageScroll,
    recordPageScroll,
    resetNavigationHierarchy,
    syncNavigationHierarchy,
    writePageMemory,
} from "../navigation-hierarchy";
import { HOME_PATH } from "../page-levels";

beforeEach(() => {
    resetNavigationHierarchy();
});

describe("层级栈同步 syncNavigationHierarchy", () => {
    it("一级页之间切换会重置层级栈", () => {
        syncNavigationHierarchy("/main/recently_play", "");
        syncNavigationHierarchy("/main/home", "");
        assert.equal(navigationHierarchyStore.getValue().root?.path, HOME_PATH);
        assert.deepEqual(navigationHierarchyStore.getValue().stack, []);
    });

    it("进入二级页后根保留、二级页入栈", () => {
        syncNavigationHierarchy("/main/home", "");
        syncNavigationHierarchy("/main/musicsheet/kg/1", "");
        const hierarchy = navigationHierarchyStore.getValue();
        assert.equal(hierarchy.root?.path, HOME_PATH);
        assert.deepEqual(
            hierarchy.stack.map((entry) => entry.path),
            ["/main/musicsheet/kg/1"],
        );
    });

    it("查询串参与路由键（搜索结果页的关键词不会丢）", () => {
        syncNavigationHierarchy("/main/search/keyword", "?page=2");
        assert.equal(navigationHierarchyStore.getValue().root?.path, "/main/search/keyword?page=2");
    });
});

describe("滚动记忆", () => {
    it("记录 / 读取 / 清空", () => {
        recordPageScroll("/main/home", 512.4);
        assert.equal(readPageScroll("/main/home"), 512.4);
        recordPageScroll("/main/home", -12);
        assert.equal(readPageScroll("/main/home"), 0);
        resetNavigationHierarchy();
        assert.equal(readPageScroll("/main/home"), 0);
    });

    it("非法值按 0 处理", () => {
        recordPageScroll("/main/home", Number.NaN);
        assert.equal(readPageScroll("/main/home"), 0);
        recordPageScroll("", 100);
        assert.equal(readPageScroll(""), 0);
    });
});

describe("一级页状态记忆", () => {
    it("写入后可以按 key 读回，reset 之后清空", () => {
        writePageMemory("home:selectedPlatform", "kg");
        assert.equal(readPageMemory("home:selectedPlatform"), "kg");
        resetNavigationHierarchy();
        assert.equal(readPageMemory("home:selectedPlatform"), undefined);
    });

    it("不同 key 互不影响", () => {
        writePageMemory("toplist:platform", "wy");
        writePageMemory("recommend-sheets:platform", "kg");
        assert.equal(readPageMemory("toplist:platform"), "wy");
        assert.equal(readPageMemory("recommend-sheets:platform"), "kg");
    });
});

describe("navigateBack", () => {
    it("二级页返回父级页：用 replace，并把父页滚动位置挂到待恢复队列", () => {
        syncNavigationHierarchy("/main/home", "");
        recordPageScroll(HOME_PATH, 640);
        syncNavigationHierarchy("/main/musicsheet/kg/1", "");

        const calls: Array<{ to: unknown; options?: { replace?: boolean } }> = [];
        const target = navigateBack("/main/musicsheet/kg/1", (to, options) => {
            calls.push({ to, options });
        });

        assert.equal(target.kind, "parent");
        assert.equal(target.path, HOME_PATH);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].to, HOME_PATH);
        assert.equal(calls[0].options?.replace, true);

        // 滚动位置没有立即被取走：要等父页真正铺开后再设置
        assert.equal(hasPendingScrollRestore(HOME_PATH), true);
        assert.equal(peekPendingScrollRestore(HOME_PATH), 640);
        clearPendingScrollRestore();
        assert.equal(peekPendingScrollRestore(HOME_PATH), null);
    });

    it("父页没有滚动记录时不会产生待恢复任务", () => {
        syncNavigationHierarchy("/main/home", "");
        syncNavigationHierarchy("/main/musicsheet/kg/1", "");
        navigateBack("/main/musicsheet/kg/1", () => undefined);
        assert.equal(hasPendingScrollRestore(HOME_PATH), false);
    });

    it("首页返回不做任何导航", () => {
        syncNavigationHierarchy("/main/home", "");
        const calls: unknown[] = [];
        const target = navigateBack(HOME_PATH, (to) => {
            calls.push(to);
        });
        assert.equal(target.kind, "none");
        assert.equal(calls.length, 0);
    });

    it("一级页返回首页（不会退回上一个一级页）", () => {
        syncNavigationHierarchy("/main/recently_play", "");
        const calls: Array<{ to: unknown; options?: { replace?: boolean } }> = [];
        navigateBack("/main/recently_play", (to, options) => {
            calls.push({ to, options });
        });
        assert.equal(calls[0]?.to, HOME_PATH);
        assert.notEqual(calls[0]?.to, "/main/recently_play");
    });

    it("二级页之间返回会把栈裁到目标位置，不会把上一级二级页重复压栈", () => {
        syncNavigationHierarchy("/main/home", "");
        syncNavigationHierarchy("/main/musicsheet/kg/42", "");
        syncNavigationHierarchy("/main/artist/kg/7", "");
        syncNavigationHierarchy("/main/album/kg/900", "");

        navigateBack("/main/album/kg/900", () => undefined);
        assert.deepEqual(
            navigationHierarchyStore.getValue().stack.map((entry) => entry.path),
            ["/main/musicsheet/kg/42", "/main/artist/kg/7"],
        );

        // 模拟 watcher 收到路由回到歌手页：不能再次压栈
        syncNavigationHierarchy("/main/artist/kg/7", "");
        assert.deepEqual(
            navigationHierarchyStore.getValue().stack.map((entry) => entry.path),
            ["/main/musicsheet/kg/42", "/main/artist/kg/7"],
        );

        // 再从歌手页返回歌单页
        navigateBack("/main/artist/kg/7", () => undefined);
        assert.deepEqual(
            navigationHierarchyStore.getValue().stack.map((entry) => entry.path),
            ["/main/musicsheet/kg/42"],
        );
    });
});
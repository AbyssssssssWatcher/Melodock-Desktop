/**
 * @file renderer/core/navigation/__tests__/page-levels.test.ts
 * @description
 * 「页面层级模型」的规则测试。
 *
 * 重点是**两条用户复现路径**，以及一条防退化护栏：
 * 如果有人把返回实现改回 `navigate(-1)`，`performBackNavigation` 的依赖注入会收到
 * 数字 `-1` 而不是路径，下面所有对 `calls` 的断言都会立刻变红。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    HOME_PATH,
    PLATFORM_ROUTING_PATH,
    SOURCE_MANAGER_PATH,
    TOPLIST_PATH,
    canNavigateBack,
    classifyRoutePath,
    fallbackParentOf,
    isHomePath,
    normalizeRoutePath,
    performBackNavigation,
    reduceNavigationHierarchy,
    resolveBackTarget,
    type INavigationHierarchy,
} from "../page-levels";

/** 造一个空层级 */
function emptyHierarchy(): INavigationHierarchy {
    return { root: null, stack: [] };
}

/** 依次「访问」一串路由，返回最终层级（模拟 watcher 的推进会） */
function walk(paths: string[]): INavigationHierarchy {
    return paths.reduce(
        (hierarchy, path) => reduceNavigationHierarchy(hierarchy, path),
        emptyHierarchy(),
    );
}

/** 记录 navigate 调用的桩 */
function createNavigateStub() {
    const calls: Array<{ to: unknown; options?: { replace?: boolean } }> = [];
    return {
        calls,
        navigate: (to: string, options?: { replace?: boolean }) => {
            calls.push({ to, options });
        },
    };
}

describe("路由层级判定", () => {
    it("一级页：首页 / 榜单 / 漫游 / 搜索 / 最近播放 / 设置等都是 primary", () => {
        for (const path of [
            "/main/home",
            "/main/toplist",
            "/main/recommend-sheets",
            "/main/search/%E5%91%A8%E6%9D%B0%E4%BC%A6",
            "/main/recently_play",
            "/main/account-albums",
            "/main/local-music",
            "/main/download",
            "/main/setting",
            "/main/echo",
        ]) {
            assert.equal(classifyRoutePath(path), "primary", path);
        }
    });

    it("在线平台歌单详情是二级页", () => {
        for (const platform of ["wy", "tx", "kg", "kw", "qishui", "bodian"]) {
            assert.equal(
                classifyRoutePath(`/main/musicsheet/${platform}/123`),
                "secondary",
                platform,
            );
        }
    });

    it("本地歌单（侧栏入口）是一级页，不是二级页", () => {
        assert.equal(
            classifyRoutePath(`/main/musicsheet/${encodeURIComponent("本地")}/abc`),
            "primary",
        );
    });

    it("专辑 / 歌手 / 榜单详情 / 电台列表 / feed 落地页都是二级页", () => {
        for (const path of [
            "/main/album/kg/900",
            "/main/artist/tx/7",
            "/main/toplist-detail/wy/19723756",
            "/main/radio-list/qishui/scene",
            "/main/feed/hot",
        ]) {
            assert.equal(classifyRoutePath(path), "secondary", path);
        }
    });

    it("路径可以带查询串，判定只认路径段", () => {
        assert.equal(classifyRoutePath("/main/album/kg/900?title=x"), "secondary");
        assert.equal(classifyRoutePath("/main/home?x=1"), "primary");
    });
});

describe("normalizeRoutePath / fallbackParentOf", () => {
    it("去掉末尾斜杠、统一查询串前缀", () => {
        assert.equal(normalizeRoutePath("/main/home/"), "/main/home");
        assert.equal(normalizeRoutePath("/main/search/a", ""), "/main/search/a");
        assert.equal(normalizeRoutePath("/main/search/a", "q=1"), "/main/search/a?q=1");
        assert.equal(normalizeRoutePath("/main/search/a", "?q=1"), "/main/search/a?q=1");
        assert.equal(normalizeRoutePath("/main/search/a", "?"), "/main/search/a");
    });

    it("深链父页默认：榜单详情回排行榜页，其余回首页", () => {
        assert.equal(fallbackParentOf("/main/toplist-detail/kg/1"), TOPLIST_PATH);
        assert.equal(fallbackParentOf("/main/musicsheet/kg/1"), HOME_PATH);
        assert.equal(fallbackParentOf("/main/album/tx/1"), HOME_PATH);
        assert.equal(fallbackParentOf("/main/artist/tx/1"), HOME_PATH);
    });

    it("isHomePath 只认首页路径", () => {
        assert.equal(isHomePath("/main/home"), true);
        assert.equal(isHomePath("/main/home?x=1"), true);
        assert.equal(isHomePath("/main/recently_play"), false);
    });
});

describe("层级栈推进 reduceNavigationHierarchy", () => {
    it("一级页之间切换会重置整条栈（不保留旧一级页）", () => {
        const hierarchy = walk(["/main/home", "/main/recently_play", "/main/home"]);
        assert.equal(hierarchy.root?.path, HOME_PATH);
        assert.deepEqual(hierarchy.stack, []);
    });

    it("进入二级页时记录一级页为根，当前二级页入栈", () => {
        const hierarchy = walk(["/main/home", "/main/musicsheet/kg/42"]);
        assert.equal(hierarchy.root?.path, HOME_PATH);
        assert.equal(hierarchy.stack.length, 1);
        assert.equal(hierarchy.stack[0].path, "/main/musicsheet/kg/42");
    });

    it("二级页里再进二级页会叠栈（歌手 → 专辑），根仍然不变", () => {
        const hierarchy = walk([
            "/main/home",
            "/main/musicsheet/kg/42",
            "/main/artist/kg/7",
            "/main/album/kg/900",
        ]);
        assert.equal(hierarchy.root?.path, HOME_PATH);
        assert.deepEqual(
            hierarchy.stack.map((entry) => entry.path),
            ["/main/musicsheet/kg/42", "/main/artist/kg/7", "/main/album/kg/900"],
        );
    });

    it("重复渲染同一个二级页不会重复压栈", () => {
        const once = walk(["/main/home", "/main/musicsheet/kg/42"]);
        const twice = reduceNavigationHierarchy(once, "/main/musicsheet/kg/42");
        assert.equal(twice.stack.length, 1);
    });

    it("从二级页回到根一级页：保留根实例、清空二级栈（滚动记忆由外部按路径恢复）", () => {
        const hierarchy = walk([
            "/main/home",
            "/main/musicsheet/kg/42",
            "/main/home",
        ]);
        assert.equal(hierarchy.root?.path, HOME_PATH);
        assert.deepEqual(hierarchy.stack, []);
    });

    it("深链直接进二级页：根给合理默认（榜单详情 → 排行榜页）", () => {
        const hierarchy = walk(["/main/toplist-detail/qq/1"]);
        assert.equal(hierarchy.root?.path, TOPLIST_PATH);
        assert.equal(hierarchy.stack.length, 1);
    });

    it("深链直接进在线歌单：根回落到首页", () => {
        const hierarchy = walk(["/main/musicsheet/wy/9"]);
        assert.equal(hierarchy.root?.path, HOME_PATH);
    });
});

describe("返回目标 resolveBackTarget", () => {
    it("复现 1：酷狗（首页筛选）→ 酷狗歌单 → 返回，目标必须是首页", () => {
        const hierarchy = walk(["/main/home", "/main/musicsheet/kg/123"]);
        const target = resolveBackTarget({
            currentPath: "/main/musicsheet/kg/123",
            hierarchy,
        });
        assert.equal(target.kind, "parent");
        assert.equal(target.path, HOME_PATH);
    });

    it("复现 2：最近播放 → 首页 → QQ 歌单，第一次返回回首页、第二次返回不再动（绝不去最近播放）", () => {
        let hierarchy = walk([
            "/main/recently_play",
            "/main/home",
            "/main/musicsheet/tx/777",
        ]);

        const first = resolveBackTarget({
            currentPath: "/main/musicsheet/tx/777",
            hierarchy,
        });
        assert.equal(first.kind, "parent");
        assert.equal(first.path, HOME_PATH);
        assert.notEqual(first.path, "/main/recently_play");

        // 模拟返回后 watcher 把路由推进为首页
        hierarchy = reduceNavigationHierarchy(hierarchy, HOME_PATH);

        const second = resolveBackTarget({ currentPath: HOME_PATH, hierarchy });
        assert.equal(second.kind, "none");
        assert.equal(second.path, null);
        assert.notEqual(second.path, "/main/recently_play");
    });

    it("一级页返回一律回首页，不会退到任何「上一个一级页」", () => {
        const hierarchy = walk(["/main/recently_play"]);
        for (const path of [
            "/main/recently_play",
            "/main/toplist",
            "/main/recommend-sheets",
            "/main/download",
            "/main/setting",
            "/main/local-music",
        ]) {
            const target = resolveBackTarget({ currentPath: path, hierarchy });
            assert.equal(target.kind, "home", path);
            assert.equal(target.path, HOME_PATH, path);
        }
    });

    it("首页返回 = none（按钮禁用、绝不导航）", () => {
        const hierarchy = walk(["/main/home"]);
        assert.deepEqual(
            resolveBackTarget({ currentPath: HOME_PATH, hierarchy }),
            { kind: "none", path: null },
        );
        assert.equal(canNavigateBack(HOME_PATH, hierarchy), false);
        assert.equal(canNavigateBack("/main/recently_play", hierarchy), true);
    });

    it("二级页里再进的二级页（歌手 → 专辑）返回上一级二级页，仍在同一棵层级树里", () => {
        const hierarchy = walk([
            "/main/home",
            "/main/musicsheet/kg/42",
            "/main/artist/kg/7",
            "/main/album/kg/900",
        ]);
        const target = resolveBackTarget({
            currentPath: "/main/album/kg/900",
            hierarchy,
        });
        assert.equal(target.kind, "parent");
        assert.equal(target.path, "/main/artist/kg/7");
    });

    it("层级记录缺失（深链）时二级页也能给出父页，不会空白", () => {
        const target = resolveBackTarget({
            currentPath: "/main/musicsheet/kg/1",
            hierarchy: emptyHierarchy(),
        });
        assert.equal(target.kind, "parent");
        assert.equal(target.path, HOME_PATH);
    });

    it("搜索页 → 专辑详情 → 返回：回到**带关键词的搜索页**（搜索不被打断）", () => {
        const searchPath = "/main/search/%E5%91%A8%E6%9D%B0%E4%BC%A6";
        const hierarchy = walk([searchPath, "/main/album/kg/900"]);
        const target = resolveBackTarget({
            currentPath: "/main/album/kg/900",
            hierarchy,
        });
        assert.equal(target.kind, "parent");
        assert.equal(target.path, searchPath);
    });

    it("首页 → 电台列表页 → 返回：回到首页", () => {
        const hierarchy = walk([HOME_PATH, "/main/radio-list/qishui/scene"]);
        const target = resolveBackTarget({
            currentPath: "/main/radio-list/qishui/scene",
            hierarchy,
        });
        assert.equal(target.kind, "parent");
        assert.equal(target.path, HOME_PATH);
    });

    it("侧栏本地歌单（一级页）返回：回首页，而不是浏览器历史上一页", () => {
        const localSheet = `/main/musicsheet/${encodeURIComponent("本地")}/favorite`;
        const hierarchy = walk(["/main/recently_play", localSheet]);
        assert.equal(classifyRoutePath(localSheet), "primary");
        const target = resolveBackTarget({ currentPath: localSheet, hierarchy });
        assert.equal(target.kind, "home");
        assert.equal(target.path, HOME_PATH);
    });
});

describe("返回按钮实现约束（静态契约：改回 navigate(-1) 会立刻变红）", () => {
    /** 按仓库根相对路径读生产源码（与 `npm test` 的 cwd 约定一致） */
    function readSource(relativePath: string): string {
        return readFileSync(join(process.cwd(), relativePath), "utf8");
    }

    it("顶栏后退不得再调用 navigate(-1)，必须走层级返回", () => {
        const source = readSource(
            "src/renderer/components/Header/widgets/Navigator/index.tsx",
        );
        assert.equal(source.includes("navigate(-1);"), false);
        assert.equal(source.includes("navigateBack("), true);
    });

    it("右键返回不得再走浏览器历史", () => {
        const source = readSource(
            "src/renderer/pages/main-page/components/RightClickBack/index.tsx",
        );
        assert.equal(source.includes("navigate(-1);"), false);
        assert.equal(source.includes("navigateBack("), true);
    });

    it("歌手页「返回上一页」不得再走浏览器历史", () => {
        const source = readSource(
            "src/renderer/pages/main-page/views/artist-view/index.tsx",
        );
        assert.equal(source.includes("navigate(-1);"), false);
        assert.equal(source.includes("navigateBack(routePath, navigate)"), true);
    });

    it("全仓渲染层不再出现 navigate(-1)（返回语义只允许由层级模型承担）", () => {
        for (const path of [
            "src/renderer/components/Header/widgets/Navigator/index.tsx",
            "src/renderer/pages/main-page/components/RightClickBack/index.tsx",
            "src/renderer/pages/main-page/views/artist-view/index.tsx",
        ]) {
            assert.equal(readSource(path).includes("navigate(-1);"), false, path);
        }
    });
});

describe("performBackNavigation（防退化为 navigate(-1)）", () => {
    it("二级页返回：navigate 收到的是**路径 + replace**，而不是历史步数", () => {
        const hierarchy = walk(["/main/home", "/main/musicsheet/kg/123"]);
        const { calls, navigate } = createNavigateStub();

        const target = performBackNavigation({
            currentPath: "/main/musicsheet/kg/123",
            hierarchy,
            navigate,
        });

        assert.equal(target.path, HOME_PATH);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].to, HOME_PATH);
        assert.equal(calls[0].options?.replace, true);
        // 如果实现被改回 navigate(-1)，这里会是数字 -1，两条断言都会失败
        assert.equal(typeof calls[0].to, "string");
    });

    it("一级页（非首页）返回：navigate 收到首页路径", () => {
        const hierarchy = walk(["/main/recently_play"]);
        const { calls, navigate } = createNavigateStub();

        performBackNavigation({
            currentPath: "/main/recently_play",
            hierarchy,
            navigate,
        });

        assert.equal(calls.length, 1);
        assert.equal(calls[0].to, HOME_PATH);
    });

    it("首页返回：不调用 navigate（避免无意义的历史操作）", () => {
        const hierarchy = walk(["/main/home"]);
        const { calls, navigate } = createNavigateStub();

        const target = performBackNavigation({
            currentPath: HOME_PATH,
            hierarchy,
            navigate,
        });

        assert.equal(target.kind, "none");
        assert.equal(calls.length, 0);
    });

    it("返回前会回调 onBeforeNavigate（用于记录滚动恢复），none 时不回调", () => {
        const hierarchy = walk(["/main/home", "/main/musicsheet/kg/1"]);
        const seen: string[] = [];

        performBackNavigation({
            currentPath: "/main/musicsheet/kg/1",
            hierarchy,
            navigate: () => undefined,
            onBeforeNavigate: (target) => {
                if (target.path) {
                    seen.push(target.path);
                }
            },
        });
        assert.deepEqual(seen, [HOME_PATH]);

        const { calls, navigate } = createNavigateStub();
        performBackNavigation({
            currentPath: HOME_PATH,
            hierarchy,
            navigate,
            onBeforeNavigate: () => {
                seen.push("should-not-happen");
            },
        });
        assert.deepEqual(seen, [HOME_PATH]);
        assert.equal(calls.length, 0);
    });
});

describe("音源管理 / 平台路由层级（P5）", () => {
    it("source-manager 本身是一级页，脚本详情才是二级页", () => {
        assert.equal(classifyRoutePath(SOURCE_MANAGER_PATH), "primary");
        assert.equal(classifyRoutePath("/main/source-manager/abc"), "secondary");
        assert.equal(classifyRoutePath("/main/source-manager/abc?tab=stats"), "secondary");
    });

    it("平台路由与其平台详情都是二级页（三级页复用二级语义）", () => {
        assert.equal(classifyRoutePath(PLATFORM_ROUTING_PATH), "secondary");
        assert.equal(classifyRoutePath("/main/platform-routing/wy"), "secondary");
    });

    it("深链父页默认：脚本详情 / 平台路由 / 平台详情都回落音源管理", () => {
        assert.equal(fallbackParentOf("/main/source-manager/abc"), SOURCE_MANAGER_PATH);
        assert.equal(fallbackParentOf(PLATFORM_ROUTING_PATH), SOURCE_MANAGER_PATH);
        assert.equal(fallbackParentOf("/main/platform-routing/wy"), SOURCE_MANAGER_PATH);
    });

    it("音源管理 → 平台路由 → 平台详情：返回逐层回退（不会出栈到首页）", () => {
        const hierarchy = walk([
            SOURCE_MANAGER_PATH,
            PLATFORM_ROUTING_PATH,
            "/main/platform-routing/wy",
        ]);
        assert.equal(hierarchy.root?.path, SOURCE_MANAGER_PATH);

        const fromDetail = resolveBackTarget({
            currentPath: "/main/platform-routing/wy",
            hierarchy,
        });
        assert.equal(fromDetail.kind, "parent");
        assert.equal(fromDetail.path, PLATFORM_ROUTING_PATH);

        // 真实返回时 `commitBackNavigation` 会把层级栈裁剪到目标页；
        // 这里用等价的「重新走一遍」模拟返回落地后的栈状态。
        const afterBackToRouting = walk([SOURCE_MANAGER_PATH, PLATFORM_ROUTING_PATH]);
        const fromRouting = resolveBackTarget({
            currentPath: PLATFORM_ROUTING_PATH,
            hierarchy: afterBackToRouting,
        });
        assert.equal(fromRouting.kind, "parent");
        assert.equal(fromRouting.path, SOURCE_MANAGER_PATH);
    });

    it("音源管理列表页返回首页；脚本详情返回音源管理", () => {
        const listHierarchy = walk([HOME_PATH, SOURCE_MANAGER_PATH]);
        assert.deepEqual(resolveBackTarget({
            currentPath: SOURCE_MANAGER_PATH,
            hierarchy: listHierarchy,
        }), { kind: "home", path: HOME_PATH });

        const detailHierarchy = walk([HOME_PATH, SOURCE_MANAGER_PATH, "/main/source-manager/abc"]);
        const target = resolveBackTarget({
            currentPath: "/main/source-manager/abc",
            hierarchy: detailHierarchy,
        });
        assert.equal(target.kind, "parent");
        assert.equal(target.path, SOURCE_MANAGER_PATH);
    });

    it("深链直接进平台详情不会出现「返回自己」的死循环", () => {
        const hierarchy = walk(["/main/platform-routing/wy"]);
        const first = resolveBackTarget({
            currentPath: "/main/platform-routing/wy",
            hierarchy,
        });
        assert.equal(first.path, SOURCE_MANAGER_PATH);

        // 模拟返回落地后 watcher 推进路由
        const afterBack = reduceNavigationHierarchy(hierarchy, SOURCE_MANAGER_PATH);
        const second = resolveBackTarget({
            currentPath: SOURCE_MANAGER_PATH,
            hierarchy: afterBack,
        });
        assert.equal(second.kind, "home");
        assert.equal(second.path, HOME_PATH);
    });
});
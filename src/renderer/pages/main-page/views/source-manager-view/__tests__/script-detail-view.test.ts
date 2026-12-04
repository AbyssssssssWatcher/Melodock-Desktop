/**
 * @file renderer/pages/main-page/views/source-manager-view/__tests__/script-detail-view.test.ts
 * @description
 * P6a 音源详情页的静态契约测试（仓库没有 jsdom，按 P5 的做法读源码断言）。
 * 任何一条关键行为被删（读脚本与统计、开关调 `setSourceEnabled`、删除后层级返回、
 * 无样本显示「样本不足」），都会立刻变红。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

function readSource(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf8");
}

const VIEW = "src/renderer/pages/main-page/views/source-manager-view/script-detail.tsx";
const MODEL = "src/renderer/pages/main-page/views/source-manager-view/script-detail-model.ts";
const SCSS = "src/renderer/pages/main-page/views/source-manager-view/script-detail.scss";

describe("P6a 数据来源契约", () => {
    it("从 useScripts 拿脚本（含 sources），并直接读 get-source-stats", () => {
        const view = readSource(VIEW);
        assert.ok(view.includes("useScripts"), "必须用 useScripts 拿脚本");
        assert.ok(view.includes("script.sources"), "源必须来自 script.sources");
        assert.ok(
            view.includes("SourceRegistryClient.getSourceStats"),
            "统计必须走 P2 的 getSourceStats",
        );
        assert.ok(view.includes("buildScriptDetailRows"), "每平台行必须由纯函数构建");
    });

    it("统计 key 口径是 source:<sourceId>@<platform>（不改 P2 数据层）", () => {
        const model = readSource(MODEL);
        assert.ok(model.includes("`source:${sourceId}@${platform}`"));
        assert.ok(model.includes("sourceStatKey"));
        assert.ok(model.includes("mergeStatSummaries"));
        assert.ok(model.includes("sampled"));
    });
});

describe("P6a 开关与底部操作契约", () => {
    it("行尾开关调 setSourceEnabled（逐个 sourceId），并 refresh 反映状态", () => {
        const view = readSource(VIEW);
        assert.ok(view.includes("SourceRegistryClient.setSourceEnabled"));
        assert.ok(view.includes("row.sourceIds.map"), "同一平台多个源要一起写");
        assert.ok(view.includes("await refresh()"), "写入后必须刷新脚本状态");
        assert.ok(view.includes("togglingRows"), "开关需要 loading/防重复态");
    });

    it("检查更新走 P7 的 updateFromGitHub，删除调 uninstallScript", () => {
        const view = readSource(VIEW);
        assert.ok(view.includes("SourceRegistryClient.updateFromGitHub"));
        assert.ok(view.includes("SourceRegistryClient.uninstallScript"));
        assert.ok(view.includes("outcome.status === \"fallback\""));
        assert.ok(view.includes("outcome.status === \"error\""));
        assert.ok(view.includes("outcome.updateAvailable"));
        assert.ok(view.includes("applyResult"));
    });

    it("删除成功后走层级返回（navigateBack），回到音源管理", () => {
        const view = readSource(VIEW);
        assert.ok(view.includes("navigateBack(routePath, navigate)"));
        assert.ok(view.includes("handleBack()"), "删除成功后必须返回上一级");
        assert.ok(view.includes("normalizeRoutePath"));
    });
});

describe("P6a 无样本与字段展示契约", () => {
    it("无样本显示「样本不足」，不使用 0% 兜底", () => {
        const view = readSource(VIEW);
        assert.ok(view.includes("t(\"source_manager.stat_insufficient\")"));
        assert.ok(view.includes("successRateText(row.stat)"));
        assert.ok(view.includes("avgLatencyText(row.stat)"));
        assert.equal(/successRate\s*\*\s*100/.test(view), false, "页面不得自己算成功率（口径归 P2）");
        assert.equal(/avgLatencyMs\s*\/\s*1000/.test(view), false, "页面不得自己换算延迟");
    });

    it("三个统计字段与平台/档位都渲染（成功次数已从 UI 删除）", () => {
        const view = readSource(VIEW);
        for (const key of [
            "\"source_manager.stat_requests\"",
            "\"source_manager.stat_success_rate\"",
            "\"source_manager.stat_avg_latency\"",
            "\"source_manager.detail_declared\"",
            "\"source_manager.detail_stats_title\"",
            "\"source_manager.detail_platform_switch\"",
            "\"source_manager.detail_back\"",
        ]) {
            assert.ok(view.includes(key), `缺少 UI 文案 ${key}`);
        }
        // 与平台路由同口径：请求次数 / 成功率 / 平均延迟，不再展示「成功次数」
        assert.equal(
            view.includes("\"source_manager.stat_successes\""),
            false,
            "脚本详情页不得再渲染「成功次数」",
        );
        assert.equal(view.includes("row.stat.successes"), false, "页面不得再读取 successes 展示");
    });

    it("页面风格（圆角卡片 / 主题变量）与 P5 一致", () => {
        const scss = readSource(SCSS);
        assert.match(scss, /\.script-detail--card\s*\{[^}]*border-radius:\s*16px/s);
        assert.match(scss, /\.script-detail--card\s*\{[^}]*var\(--dividerColor\)/s);
        assert.ok(scss.includes("var(--wujie-surfaceElevated"));
        assert.ok(scss.includes("var(--primaryColor)"));
    });
});

describe("P6a 返回一级页的滚动位置契约", () => {
    /**
     * 「二级页返回一级页、一级页滚动位置不重置」靠的是两件事：
     * 1. `NavigationHierarchySync` 捕获滚动时，只认 `.page-container` 这个类
     *    （见 `components/NavigationHierarchy/index.tsx` 的 `isPageScrollElement`）；
     * 2. 返回时 `navigateBack` 把记下的 scrollTop 交给 watcher 重试恢复。
     *
     * 第 1 条是**静默失效**的：卡片容器少写一个类，功能就没了，但没有任何运行时错误。
     * 因此这里用源码断言把它钉住（一级页滚动容器、二级页自身容器都要认这个类）。
     */
    const LEVEL1_VIEW = "src/renderer/pages/main-page/views/source-manager-view/index.tsx";

    it("一级页的滚动容器（卡片区）带 page-container 类", () => {
        const view = readSource(LEVEL1_VIEW);
        assert.ok(
            view.includes("source-manager--cards page-container"),
            "卡片容器必须同时带 page-container，否则返回后一级页滚动位置不会恢复",
        );
    });

    it("二级页自身也是 page-container（自己的滚动位按路由记录）", () => {
        const view = readSource(VIEW);
        assert.ok(view.includes("page-container script-detail-container"));
    });

    it("返回走层级导航（navigateBack + 规范化路由），不得用 navigate(-1)", () => {
        const view = readSource(VIEW);
        assert.equal(view.includes("navigate(-1)"), false, "不得用浏览器历史返回");
        assert.match(view, /navigateBack\(\s*routePath\s*,\s*navigate\s*\)/);
    });
});
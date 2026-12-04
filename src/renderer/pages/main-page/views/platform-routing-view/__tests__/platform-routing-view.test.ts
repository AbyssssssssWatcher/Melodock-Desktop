/**
 * @file renderer/pages/main-page/views/platform-routing-view/__tests__/platform-routing-view.test.ts
 * @description
 * 平台路由两级页面 + 源面板的**静态契约**测试（仓库无 jsdom，按 P5/P6a 的做法读源码断言）：
 * 数据来源、双栏结构（W1）、选中态、开关 / 排序 / 拖拽接线、层级返回、无样本态、
 * 样式与 i18n 三语齐。
 *
 * 任何一条关键行为被删（点平台跳走而不是切换右栏、开关不写 routing、拖动不切 manual、
 * 页面自己写一套排序、三级页忘记 `setSourceEnabled`、「恢复自动」清空手动顺序、
 * i18n 少 key），都会立刻变红。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

function readSource(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf8");
}

const LEVEL2 = "src/renderer/pages/main-page/views/platform-routing-view/index.tsx";
const LEVEL3 = "src/renderer/pages/main-page/views/platform-routing-view/platform-detail.tsx";
const PANEL = "src/renderer/pages/main-page/views/platform-routing-view/platform-source-panel.tsx";
const STATUS = "src/renderer/pages/main-page/views/platform-routing-view/routing-mode-status.tsx";
const MODEL = "src/renderer/pages/main-page/views/platform-routing-view/routing-model.ts";
const SCSS = "src/renderer/pages/main-page/views/platform-routing-view/platform-routing.scss";
const LOCALES = ["zh-CN", "en-US", "zh-TW"].map((lang) => ({
    lang,
    path: `res/lang/${lang}.json`,
}));

describe("W1 双栏结构与数据来源（二级页）", () => {
    it("从 get-routing / set-routing 与 get-source-stats 取数", () => {
        const view = readSource(LEVEL2);
        assert.ok(view.includes("SourceRegistryClient.getRouting"), "路由必须走 getRouting");
        assert.ok(view.includes("SourceRegistryClient.setRouting"), "写盘必须走 setRouting");
        assert.ok(view.includes("SourceRegistryClient.getSourceStats"), "统计必须走 getSourceStats");
        assert.ok(view.includes("useScripts"), "平台集合必须来自已安装脚本");
        assert.ok(view.includes("buildPlatformRows"), "平台卡片必须由纯函数构建（统一排序口径）");
        assert.ok(view.includes("buildPlatformSourceRows"), "右侧源列表必须复用三级页的构建函数");
        assert.ok(view.includes("splitRoutingStats"), "原始统计 key 必须先拆分");
    });

    it("主体是 split 双栏：左平台列 + 右 <PlatformSourcePanel>", () => {
        const view = readSource(LEVEL2);
        assert.ok(view.includes("PlatformSourcePanel"), "右列必须复用抽出的源面板");
        assert.ok(view.includes("platform-routing--split"), "主体必须是双栏容器");
        assert.ok(view.includes("platform-routing--platform-column"), "左列是平台卡列表");
        assert.ok(view.includes("platform-routing--detail-pane"), "右列是源面板容器");
    });

    it("点平台只切换右侧，不再 navigate 下钻三级页", () => {
        const view = readSource(LEVEL2);
        assert.ok(view.includes("selectedPlatform"), "必须持有选中平台状态");
        assert.ok(view.includes("setSelectedPlatform"), "点击平台必须更新选中项");
        assert.ok(view.includes("selectPlatform("), "卡片点击 / 键盘必须走 selectPlatform");
        assert.equal(view.includes("openPlatform"), false, "不得保留「打开三级页」入口");
        assert.equal(
            view.includes("navigate(`/main/platform-routing/${encodeURIComponent("),
            false,
            "平台卡片不得再 navigate 到三级路由",
        );
        assert.ok(
            view.includes("aria-pressed={selected}"),
            "选中态必须对读屏暴露（aria-pressed）",
        );
    });

    it("选中项随 rows 变化校正：消失则回退第一项", () => {
        const view = readSource(LEVEL2);
        assert.ok(
            /useEffect\(\(\) => \{\s*setSelectedPlatform\(/.test(view),
            "必须有 rows → selectedPlatform 的校正 effect",
        );
        assert.ok(view.includes("rows[0]?.platform ?? \"\""), "无选中项时回退第一项");
    });
});

describe("P6b 平台开关与排序（二级页）", () => {
    it("开关写 platformRoute.enabled，且点击开关不会切换/跳页", () => {
        const view = readSource(LEVEL2);
        assert.ok(view.includes("withPlatformEnabled"));
        assert.ok(view.includes("handleTogglePlatform"));
        assert.ok(
            view.includes("event.stopPropagation()"),
            "开关 / 手柄的点击必须阻止冒泡，否则会误选中平台",
        );
    });

    it("开关还要拦 keydown：空格拨开关不能顺带切换右侧面板", () => {
        const view = readSource(LEVEL2);
        const labelAt = view.indexOf('className="platform-routing-switch"');
        assert.notEqual(labelAt, -1, "未找到平台开关");
        const guardAt = view.indexOf("onKeyDown={(event) => {", labelAt);
        const inputAt = view.indexOf("<input", labelAt);
        assert.ok(guardAt > labelAt, "开关的 label 必须声明 onKeyDown");
        assert.ok(
            guardAt < inputAt,
            "keydown 拦截必须挂在 label 上（input 的 keydown 同样会冒泡到卡片）",
        );
    });

    it("平台级只有一个排序状态 chip（不再有两种自动 / 独立的恢复自动按钮）", () => {
        const view = readSource(LEVEL2);
        // 状态 chip 由共用组件渲染，页面不再自己拼按钮组
        assert.ok(view.includes("RoutingModeStatus"), "平台级必须复用共用状态 chip");
        assert.ok(view.includes("onRestoreAuto={handleRestoreAuto}"), "手动态点击恢复自动");
        assert.ok(view.includes("handleRestoreAuto"), "页面必须只保留一个恢复自动入口");
        // 手动顺序保留：恢复自动只调 withPlatformRouteMode
        assert.ok(view.includes("withPlatformRouteMode"));
        assert.ok(view.includes('withPlatformRouteMode(routingRef.current, "auto_success")'));
        assert.equal(view.includes('handleMode("auto_latency")'), false, "不得再提供延迟优先按钮");
    });

    it("右侧面板复用同一个状态 chip，不再自带排序按钮组", () => {
        const panel = readSource(PANEL);
        assert.ok(panel.includes("RoutingModeStatus"), "源级必须复用共用状态 chip");
        assert.ok(panel.includes("onRestoreAuto"), "手动态点击恢复自动");
        assert.equal(panel.includes("onModeChange"), false, "旧的回调名必须清理干净");
        assert.equal(panel.includes("platform-routing--mode-btns"), false, "不得残留按钮组容器");
        assert.equal(panel.includes("routing_mode_auto_success"), false, "不得残留两种自动按钮");
        assert.equal(panel.includes("routing_mode_auto_latency"), false, "不得残留延迟优先按钮");
    });

    it("状态 chip 契约：自动静态 / 手动可点 / 保存中禁用", () => {
        const status = readSource(STATUS);
        assert.ok(status.includes("modeStatusKey"), "文案必须来自 model 的 modeStatusKey");
        assert.ok(status.includes('data-routing-mode="auto"'), "自动态需要稳定钩子");
        assert.ok(status.includes('data-routing-mode="manual"'), "手动态需要稳定钩子");
        assert.ok(status.includes('aria-live="polite"'), "自动态变化需对读屏播报");
        assert.ok(status.includes("aria-disabled"), "自动态不可交互");
        assert.ok(status.includes("onRestoreAuto"), "手动态点击调用恢复自动");
        assert.ok(status.includes("disabled={saving}"), "保存中禁用，避免重复写盘");
        assert.ok(status.includes("routing_restore_auto_hint"), "手动态 tooltip 说明保留顺序");
    });

    it("页面不再出现旧自动模式文案 / key（单一自动模式）", () => {
        for (const path of [LEVEL2, LEVEL3, PANEL, STATUS]) {
            const view = readSource(path);
            for (const key of [
                "routing_mode_auto_success",
                "routing_mode_auto_latency",
                '"source_manager.routing_restore_auto"',
                "modeLabelKey",
            ]) {
                assert.equal(view.includes(key), false, `${path} 不得再引用 ${key}`);
            }
        }
        // 状态 chip 的文案由 model 的 modeStatusKey 统一产出
        const model = readSource(MODEL);
        assert.ok(model.includes("routing_mode_status_auto"));
        assert.ok(model.includes("routing_mode_status_manual"));
    });
});

describe("P6b 拖动切手动（两级页 + 面板）", () => {
    it("二级页拖动平台：tag 校验 + 补齐隐藏平台 + 切 manual 一次写盘", () => {
        const view = readSource(LEVEL2);
        assert.ok(view.includes("startDrag(event, index, PLATFORM_DRAG_TAG)"));
        assert.ok(view.includes("buildPlatformManualOrderAfterDrag"));
        assert.ok(view.includes("withPlatformRouteManualOrderAndManual"));
        assert.ok(view.includes("moveItem(visibleOrder, fromIndex, targetIndex)"));
    });

    it("源面板拖动：独立 tag + 只回调重排后的 sourceId 顺序", () => {
        const panel = readSource(PANEL);
        assert.ok(panel.includes("startDrag(event, index, SOURCE_DRAG_TAG)"));
        assert.ok(panel.includes("moveItem(rows.map((row) => row.sourceId), fromIndex, targetIndex)"));
        assert.ok(panel.includes("onDropSource("));
    });

    it("两级页都把它写成 platformSource[platform].manualOrder 并切 manual", () => {
        for (const path of [LEVEL2, LEVEL3]) {
            const view = readSource(path);
            assert.ok(view.includes("withPlatformSourceManualOrderAndManual"), `${path} 未写手动顺序`);
            assert.ok(view.includes("onDropSource={handleDropSource}"), `${path} 未接面板拖拽`);
        }
    });

    it("模型里两种 tag 必须不同，避免与其它拖拽串台", () => {
        const model = readSource(MODEL);
        assert.ok(model.includes("PLATFORM_DRAG_TAG"));
        assert.ok(model.includes("SOURCE_DRAG_TAG"));
        assert.ok(
            model.includes("PLATFORM_DRAG_TAG = \"platform-routing-platform-order\""),
        );
        assert.ok(model.includes("SOURCE_DRAG_TAG = \"platform-routing-source-order\""));
    });
});

describe("P6b 三级页数据与开关", () => {
    it("用 buildPlatformSourceRows + get-routing + get-source-stats", () => {
        const view = readSource(LEVEL3);
        assert.ok(view.includes("buildPlatformSourceRows"));
        assert.ok(view.includes("SourceRegistryClient.getRouting"));
        assert.ok(view.includes("SourceRegistryClient.getSourceStats"));
        assert.ok(view.includes("useScripts"));
    });

    it("源×平台开关调 setSourceEnabled 并 refresh 反映状态", () => {
        const view = readSource(LEVEL3);
        assert.ok(view.includes("SourceRegistryClient.setSourceEnabled"));
        assert.ok(view.includes("await refresh()"));
        assert.ok(view.includes("toggling"));
    });

    it("三级页主体全宽复用同一个源面板，不再自带卡片渲染", () => {
        const view = readSource(LEVEL3);
        assert.ok(view.includes("<PlatformSourcePanel"));
        assert.equal(view.includes("renderSourceCard"), false, "不得保留第二份源卡片实现");
        assert.equal(view.includes("platform-routing--source-card"), false, "卡片渲染必须搬进面板");
        assert.equal(view.includes("startDrag"), false, "拖动实现必须搬进面板");
        assert.equal(view.includes("SvgAsset"), false, "手柄图标由面板渲染");
    });

    it("平台分组走 canonicalPlatformKey（qs → qishui），避免引擎能播而 UI 漏平台", () => {
        const model = readSource(MODEL);
        assert.ok(
            model.includes('from "@/common/platform-alias"'),
            "平台路由必须复用引擎同一份别名归一表",
        );
        assert.ok(model.includes("canonicalPlatformKey"));
    });

    it("页面与模型都不自己排序：展示顺序走 order*ForDisplay，引擎排序不外泄到 UI", () => {
        for (const path of [LEVEL2, LEVEL3, PANEL, STATUS]) {
            const view = readSource(path);
            assert.equal(view.includes("rankSources("), false, `${path} 不得直接排序`);
            assert.equal(view.includes("rankPlatforms("), false, `${path} 不得直接排序`);
            assert.equal(/(?<!\/\/)\b\.sort\(/.test(view), false, `${path} 不得自定义 sort`);
        }
        const model = readSource(MODEL);
        assert.ok(model.includes("UNIVERSAL_POOL"), "平台基线来自 UNIVERSAL_POOL");
        assert.ok(model.includes("orderPlatformsForDisplay"));
        assert.ok(model.includes("orderSourcesForDisplay"));
        // 解耦的核心：模型不得再 import / 调用引擎排序函数
        assert.equal(/from "@shared\/source-routing\/rank"/.test(model), true, "仍需要统计类型");
        assert.equal(/import[^;]*\brankPlatforms\b/.test(model), false, "model 不得 import rankPlatforms");
        assert.equal(/import[^;]*\brankSources\b/.test(model), false, "model 不得 import rankSources");
        assert.equal(model.includes("rankPlatforms("), false, "model 不得调用 rankPlatforms");
        assert.equal(model.includes("rankSources("), false, "model 不得调用 rankSources");
    });
});

describe("P6b 源卡片展示（面板）", () => {
    it("卡片展示脚本名 + 版本 + 3 项统计字段（不再有「成功次数」）", () => {
        const panel = readSource(PANEL);
        for (const key of [
            "{row.scriptName}",
            "row.scriptVersion",
            '"source_manager.stat_requests"',
            '"source_manager.stat_success_rate"',
            '"source_manager.stat_avg_latency"',
        ]) {
            assert.ok(panel.includes(key), `源面板缺少 ${key}`);
        }
        // W3：成功次数在 UI 上删除，平台头与源卡一次收敛
        assert.equal(
            panel.includes('"source_manager.stat_successes"'),
            false,
            "面板不得再渲染「成功次数」",
        );
        assert.equal(panel.includes("summary?.successes"), false, "面板不得再读取 successes 展示");
    });

    it("平台头展示图标 / 名称 / 说明 + 该平台 best-source 统计", () => {
        const panel = readSource(PANEL);
        assert.ok(panel.includes("PlatformIcon"));
        assert.ok(panel.includes("getPlatformMeta"));
        assert.ok(panel.includes('"source_manager.platform_detail_description"'));
        assert.ok(panel.includes("renderMetrics(stat)"));
    });

    it("成功率 / 延迟复用 P6a 的格式化（样本不足显示「样本不足」）", () => {
        const panel = readSource(PANEL);
        assert.ok(panel.includes("successRateText"));
        assert.ok(panel.includes("avgLatencyText"));
        assert.ok(panel.includes("stat_insufficient"));
        assert.equal(/successRate\s*\*\s*100/.test(panel), false, "面板不得自己算成功率");
        assert.equal(/avgLatencyMs\s*\/\s*1000/.test(panel), false, "面板不得自己换算延迟");

        // W3：二级页平台卡新增 3 项统计，必须复用同一份格式化（不得自己算）
        const view = readSource(LEVEL2);
        assert.ok(view.includes("successRateText"), "平台卡成功率复用 P6a 格式化");
        assert.ok(view.includes("avgLatencyText"), "平台卡延迟复用 P6a 格式化");
        assert.ok(
            view.includes("from \"../source-manager-view/script-detail-model\""),
            "平台卡统计必须复用 P6a 的格式化函数",
        );
        assert.equal(/successRate\s*\*\s*100/.test(view), false, "平台卡不得自己算成功率");
        assert.equal(/avgLatencyMs\s*\/\s*1000/.test(view), false, "平台卡不得自己换算延迟");

        // 三级页仍是「主体全宽复用面板」，不再自己渲染统计
        const level3 = readSource(LEVEL3);
        assert.equal(level3.includes("successRateText"), false, `${LEVEL3} 不应再自己渲染统计`);
        assert.equal(level3.includes("avgLatencyText"), false, `${LEVEL3} 不应再自己渲染统计`);
    });

    it("W3：平台卡展示 row.stat 三项，样式为 3 列 + 紧凑变体", () => {
        const view = readSource(LEVEL2);
        assert.ok(view.includes("renderPlatformMetrics(row)"), "平台卡必须渲染统计区");
        assert.ok(view.includes("row.stat.requests"), "平台卡请求次数取 row.stat");
        assert.ok(view.includes("is-compact"), "平台卡指标需要紧凑变体");

        const scss = readSource(SCSS);
        assert.match(
            scss,
            /\.platform-routing--metrics\s*\{[^}]*grid-template-columns:\s*repeat\(3,/s,
            "指标区必须改为 3 列",
        );
        assert.equal(/repeat\(4,/.test(scss), false, "不得残留 4 列指标");
        assert.match(scss, /\.platform-routing--metrics\.is-compact\s*\{/s);
    });
});

describe("P6b 返回与滚动位置", () => {
    it("两级页都用层级返回（navigateBack + 规范化路由），不用 navigate(-1)", () => {
        for (const path of [LEVEL2, LEVEL3]) {
            const view = readSource(path);
            assert.ok(view.includes("normalizeRoutePath"), `${path} 缺少 routePath 规范化`);
            assert.match(view, /navigateBack\(\s*routePath\s*,\s*navigate\s*\)/);
            assert.equal(view.includes("navigate(-1)"), false, "不得依赖浏览器历史返回");
        }
    });

    it("两级页根节点都带 page-container（滚动记忆认这个类）", () => {
        for (const path of [LEVEL2, LEVEL3]) {
            const view = readSource(path);
            assert.ok(
                view.includes('id="page-container"') && view.includes("page-container platform-routing-container"),
                `${path} 必须是 page-container 滚动容器（否则返回后滚动位置丢失）`,
            );
        }
    });
});

describe("P6b 无样本态与展示口径", () => {
    it("模型对「关闭的平台 / 源」仍产出行（便于重新打开）", () => {
        const model = readSource(MODEL);
        assert.ok(model.includes("enabled: item.source.enabled !== false"));
        assert.ok(model.includes("enabled: route.enabled?.[platform] !== false"));
    });

    it("面板空态区分 pending / 平台无源", () => {
        const panel = readSource(PANEL);
        assert.ok(panel.includes('t("source_manager.routing_loading")'));
        assert.ok(panel.includes('t("source_manager.platform_detail_empty_title")'));
        assert.ok(panel.includes('t("source_manager.platform_detail_empty_hint")'));
    });
});

describe("W1 双栏样式契约", () => {
    it("卡片与 P5/P6a 共用主题变量与圆角", () => {
        const scss = readSource(SCSS);
        assert.match(scss, /\.platform-routing--card\s*\{[^}]*border-radius:\s*16px/s);
        assert.match(scss, /\.platform-routing--card\s*\{[^}]*var\(--dividerColor\)/s);
        assert.ok(scss.includes("var(--wujie-surfaceElevated"));
        assert.ok(scss.includes("var(--primaryColor)"));
        assert.ok(scss.includes(".platform-routing-switch--slider"));
    });

    it("宽屏两列网格 + 两列各自纵向滚动", () => {
        const scss = readSource(SCSS);
        assert.match(
            scss,
            /\.platform-routing--split\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*minmax\(248px,\s*304px\)\s+minmax\(0,\s*1fr\)/s,
            "宽屏必须是 minmax(248px,304px) + minmax(0,1fr) 两列",
        );
        assert.match(
            scss,
            /\.platform-routing--platform-column\s*\{[^}]*overflow-y:\s*auto/s,
            "平台列必须自己纵向滚动",
        );
        assert.match(
            scss,
            /\.platform-routing--detail-pane\s*\{[^}]*overflow-y:\s*auto/s,
            "源面板列必须自己纵向滚动",
        );
    });

    it("窄屏（≤960px）回退单列，平台列横向滚动", () => {
        const scss = readSource(SCSS);
        assert.match(scss, /@media\s*\(max-width:\s*960px\)/);
        const narrowAt = scss.indexOf("@media (max-width: 960px)");
        assert.notEqual(narrowAt, -1, "必须有 960px 断点");
        const tail = scss.slice(narrowAt);
        assert.match(
            tail,
            /\.platform-routing--split\s*\{[^}]*grid-template-columns:\s*1fr/s,
            "窄屏必须单列堆叠",
        );
        assert.match(
            tail,
            /\.platform-routing--platform-column\s*\{[^}]*flex-direction:\s*row[^}]*overflow-x:\s*auto/s,
            "窄屏平台列必须变成横向滚动的一条",
        );
    });

    it("选中平台有独立视觉（primary 竖条 + 浅底）", () => {
        const scss = readSource(SCSS);
        assert.match(
            scss,
            /\.platform-routing--platform-card\.is-selected\s*\{[^}]*var\(--primaryColor\)/s,
        );
    });

    it("二级页容器与三级页的滚动分工", () => {
        const scss = readSource(SCSS);
        assert.match(
            scss,
            /\.platform-routing-container\.page-container\s*\{[^}]*height:\s*100%[^}]*overflow:\s*hidden/s,
            "二级页容器不滚动（滚动交给两列）",
        );
        assert.match(
            scss,
            /\.platform-detail-container\.page-container\s*\{[^}]*overflow-y:\s*auto/s,
            "三级页沿用页面自身滚动",
        );
    });
});

describe("P6b i18n 三语齐", () => {
    /** 从页面源码里收集 `source_manager.*` key（含 t() 字面量与运行时拼的常量） */
    function collectKeys(source: string): string[] {
        const matches = source.match(/source_manager\.[a-z0-9_]+/g) ?? [];
        return [...new Set(matches)].sort();
    }

    const keys = [
        ...new Set([
            ...collectKeys(readSource(LEVEL2)),
            ...collectKeys(readSource(LEVEL3)),
            ...collectKeys(readSource(PANEL)),
            ...collectKeys(readSource(STATUS)),
        ]),
    ].sort();

    it("页面引用了足够多的文案 key（防止有人把文案硬编码）", () => {
        assert.ok(keys.length >= 20, `收集到的 key 只有 ${keys.length} 个`);
    });

    for (const { lang, path } of LOCALES) {
        it(`${lang} 覆盖全部 key 且非空`, () => {
            const locale = JSON.parse(readSource(path)) as {
                source_manager: Record<string, string>;
            };
            const missing = keys.filter((key) => {
                const short = key.slice("source_manager.".length);
                const value = locale.source_manager?.[short];
                return typeof value !== "string" || value.length === 0;
            });
            assert.deepEqual(missing, [], `${lang} 缺少 ${missing.join(", ")}`);
        });
    }

    it("状态 chip 的两条文案在三语中齐全且非空", () => {
        for (const { lang, path } of LOCALES) {
            const locale = JSON.parse(readSource(path)) as {
                source_manager: Record<string, string>;
            };
            for (const key of ["routing_mode_status_auto", "routing_mode_status_manual"]) {
                const value = locale.source_manager?.[key];
                assert.equal(typeof value, "string", `${lang} 缺少 ${key}`);
                assert.ok((value ?? "").length > 0, `${lang} 的 ${key} 不能为空`);
            }
            // 「恢复自动」的提示必须说明保留手动顺序
            assert.equal(
                typeof locale.source_manager?.routing_restore_auto_hint,
                "string",
                `${lang} 缺少 routing_restore_auto_hint`,
            );
        }
    });

    it("占位文案 key 已从三语中移除（页面已真实实现）", () => {
        for (const { path } of LOCALES) {
            const locale = JSON.parse(readSource(path)) as {
                source_manager: Record<string, string>;
            };
            assert.equal(locale.source_manager.routing_placeholder, undefined);
            assert.equal(locale.source_manager.platform_detail_placeholder, undefined);
        }
    });
});
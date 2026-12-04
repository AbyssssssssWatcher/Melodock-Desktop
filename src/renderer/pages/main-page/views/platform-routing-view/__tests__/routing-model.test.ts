/**
 * @file renderer/pages/main-page/views/platform-routing-view/__tests__/routing-model.test.ts
 * @description
 * P6b 纯逻辑测试：统计拆分、平台卡片 / 源卡片的构建与**排序口径**、
 * 拖拽重排、路由配置的不可变变更。
 *
 * UI V2（W2）起最关键的一条：**页面顺序与引擎顺序刻意解耦**。
 * - 展示：自动 = `UNIVERSAL_POOL` / `source.order` 固定基线，手动 = `manualOrder`；
 * - 引擎：`rankPlatforms` / `rankSources` 按实测统计决定「先试谁」。
 *
 * 所以这里不再把输入交给引擎函数算期望值（那会把「顺序必须一致」重新写死），
 * 而是直接断言：**统计怎么变都不动卡片顺序**，拖动写入才是顺序的唯一来源。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type IStatSummary } from "@shared/source-routing/rank";
import { UNIVERSAL_POOL } from "@shared/lx-runtime/main/platform-priority";
import {
    buildPlatformManualOrderAfterDrag,
    buildPlatformRows,
    buildPlatformSourceRows,
    emptyStat,
    isManualMode,
    modeStatusKey,
    moveItem,
    orderPlatformsForDisplay,
    orderSourcesForDisplay,
    parseSourceStatKey,
    platformStatKey,
    platformSourceSettingOf,
    sourceStatKey,
    splitRoutingStats,
    withPlatformEnabled,
    withPlatformRouteManualOrderAndManual,
    withPlatformRouteMode,
    withPlatformSourceManualOrderAndManual,
    withPlatformSourceMode,
} from "../routing-model";

/** 造一个统计摘要 */
function stat(partial: Partial<IStatSummary>): IStatSummary {
    const requests = partial.requests ?? 0;
    const successes = partial.successes ?? 0;
    return {
        requests,
        successes,
        successRate: partial.successRate ?? (requests > 0 ? successes / requests : 0),
        avgLatencyMs: partial.avgLatencyMs ?? 0,
        sampled: partial.sampled ?? requests >= 3,
    };
}

/** 造一个脚本（`sources` 里的 order 即基线顺序） */
function script(
    scriptId: string,
    name: string,
    sources: Array<{ platform: string; order?: number; enabled?: boolean; version?: string }>,
): ISource.IScript {
    return {
        scriptId,
        name,
        version: sources[0]?.version,
        kind: "lx",
        state: "ok",
        hash: scriptId,
        sources: sources.map((item, index) => ({
            sourceId: `${scriptId}::${item.platform}`,
            scriptId,
            sourceKey: item.platform,
            displayName: item.platform,
            kind: "lx",
            actions: ["musicUrl"],
            qualities: ["320k"],
            enabled: item.enabled !== false,
            order: item.order ?? index,
        })),
    } as ISource.IScript;
}

/** 空路由配置 */
function emptyRouting(): ISource.ISourceRoutingConfig {
    return {
        version: 1,
        platformRoute: { mode: "auto_success", manualOrder: [], enabled: {} },
        platformSource: {},
    };
}

describe("P6b 统计 key 与拆分", () => {
    it("key 生成与 P2 同口径", () => {
        assert.equal(platformStatKey("wy"), "platform:wy");
        assert.equal(sourceStatKey("s1::wy", "wy"), "source:s1::wy@wy");
    });

    it("解析源 key：按最后一个 @ 切分，脏 key 返回 null", () => {
        assert.deepEqual(parseSourceStatKey("source:s1::a@b@wy"), {
            sourceId: "s1::a@b",
            platform: "wy",
        });
        assert.equal(parseSourceStatKey("source:nope"), null);
        assert.equal(parseSourceStatKey("source:@wy"), null);
        assert.equal(parseSourceStatKey("source:s1@"), null);
        assert.equal(parseSourceStatKey("platform:wy"), null);
    });

    it("拆分出源维度；平台维度按 best-source 派生，忽略脏值", () => {
        const raw = {
            // 平台级混算 key：诊断 / 兼容用途，**不得**参与平台排序
            [platformStatKey("wy")]: stat({ requests: 4, successes: 3 }),
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 2, successes: 1 }),
            [sourceStatKey("s1::tx", "tx")]: stat({ requests: 5, successes: 5 }),
            "platform:": stat({ requests: 9 }),
            "source:broken": stat({ requests: 9 }),
            junk: null as unknown as IStatSummary,
        };
        const split = splitRoutingStats(raw);
        assert.deepEqual(Object.keys(split.byPlatform).sort(), ["tx", "wy"]);
        // best-source：wy 的摘要来自 `source:s1::wy@wy`（2 次），不是 `platform:wy` 的混算（4 次）
        assert.equal(split.byPlatform.wy.requests, 2);
        assert.equal(split.byPlatform.tx.requests, 5);
        assert.deepEqual(Object.keys(split.bySource).sort(), ["s1::tx", "s1::wy"]);
        assert.equal(split.bySource["s1::tx"].requests, 5);
    });

    it("byPlatform 采用 best-source 口径：同平台多源取成功率最高者的摘要", () => {
        const split = splitRoutingStats({
            // 平台混算成功率很高，也不得覆盖 best-source 结果
            [platformStatKey("wy")]: stat({ requests: 10, successes: 10, avgLatencyMs: 10 }),
            [sourceStatKey("s-low::wy", "wy")]: stat({
                requests: 10,
                successes: 2,
                avgLatencyMs: 50,
            }),
            [sourceStatKey("s-best::wy", "wy")]: stat({
                requests: 10,
                successes: 9,
                avgLatencyMs: 300,
            }),
        });
        assert.deepEqual(Object.keys(split.byPlatform), ["wy"]);
        assert.equal(split.byPlatform.wy.successes, 9, "应取成功率最高的源");
        assert.equal(split.byPlatform.wy.avgLatencyMs, 300);
        // 源维度仍是各自原始摘要，不参与 best 合并
        assert.equal(split.bySource["s-low::wy"].successes, 2);
        assert.equal(split.bySource["s-best::wy"].successes, 9);
    });

    it("byPlatform 平局按延迟升序，输出确定（与主进程共享函数一致）", () => {
        const split = splitRoutingStats({
            [sourceStatKey("s-b::wy", "wy")]: stat({
                requests: 10,
                successes: 10,
                avgLatencyMs: 800,
            }),
            [sourceStatKey("s-a::wy", "wy")]: stat({
                requests: 10,
                successes: 10,
                avgLatencyMs: 120,
            }),
        });
        assert.equal(split.byPlatform.wy.avgLatencyMs, 120, "成功率相同时取延迟最低者");
    });

    it("null / 非对象输入返回两个空映射（不抛错）", () => {
        const inputs: unknown[] = [null, undefined, 0, "x"];
        for (const input of inputs) {
            const split = splitRoutingStats(input as never);
            assert.deepEqual(split.byPlatform, {});
            assert.deepEqual(split.bySource, {});
        }
    });
});

describe("P6b 平台卡片（二级页）", () => {
    it("无音源的平台不展示；关闭的平台仍展示", () => {
        const scripts = [script("s1", "A", [{ platform: "wy" }, { platform: "tx" }])];
        /**
         * 平台开关只看 `platformRoute.enabled`（缺省 = 启用），
         * 与「源自身的 enabled」是两套开关（后者是源×平台，见三级页 / P6a）。
         */
        const routing: ISource.ISourceRoutingConfig = {
            ...emptyRouting(),
            platformRoute: { mode: "auto_success", manualOrder: [], enabled: { tx: false } },
        };
        const rows = buildPlatformRows(scripts, routing, splitRoutingStats({}));
        assert.deepEqual(rows.map((row) => row.platform), ["wy", "tx"]);
        assert.equal(rows[0].enabled, true);
        assert.equal(rows[1].enabled, false, "关闭的平台必须保留（便于重新打开）");
    });

    it("冷启动（无样本）按 UNIVERSAL_POOL 基线顺序", () => {
        const scripts = [
            script("s1", "A", [
                { platform: "kg" },
                { platform: "wy" },
                { platform: "tx" },
            ]),
        ];
        const rows = buildPlatformRows(scripts, emptyRouting(), splitRoutingStats({}));
        assert.deepEqual(rows.map((row) => row.platform), ["wy", "tx", "kg"]);
    });

    it("auto_success：统计全反着给，平台顺序仍是 UNIVERSAL_POOL 基线（展示与引擎解耦）", () => {
        const scripts = [
            script("s1", "A", [
                { platform: "kg" },
                { platform: "wy" },
                { platform: "tx" },
            ]),
        ];
        const split = splitRoutingStats({
            // kg 成功率最高、延迟最低 —— 引擎（rankPlatforms）会最先试 kg；
            // 但卡片顺序不得因此改变，否则统计每刷新一次就跳位。
            [sourceStatKey("s1::kg", "kg")]: stat({ requests: 10, successes: 10, avgLatencyMs: 10 }),
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 10, successes: 0, avgLatencyMs: 900 }),
            [sourceStatKey("s1::tx", "tx")]: stat({ requests: 10, successes: 1, avgLatencyMs: 800 }),
        });

        const rows = buildPlatformRows(scripts, emptyRouting(), split);
        assert.deepEqual(rows.map((row) => row.platform), ["wy", "tx", "kg"]);
        // 解耦不等于丢统计：卡片仍显示各自的实测值
        assert.equal(rows.find((row) => row.platform === "kg")?.stat.successes, 10);
        assert.equal(rows.find((row) => row.platform === "wy")?.stat.successes, 0);
    });

    it("legacy auto_latency：展示顺序同样按基线，且 model 不改写配置", () => {
        const scripts = [
            script("s1", "A", [
                { platform: "kw" },
                { platform: "wy" },
                { platform: "tx" },
            ]),
        ];
        const routing: ISource.ISourceRoutingConfig = {
            ...emptyRouting(),
            platformRoute: { mode: "auto_latency", manualOrder: [], enabled: {} },
        };
        const split = splitRoutingStats({
            [sourceStatKey("s1::kw", "kw")]: stat({ requests: 10, successes: 10, avgLatencyMs: 10 }),
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 10, successes: 10, avgLatencyMs: 800 }),
            [sourceStatKey("s1::tx", "tx")]: stat({ requests: 10, successes: 10, avgLatencyMs: 900 }),
        });

        const rows = buildPlatformRows(scripts, routing, split);
        assert.deepEqual(rows.map((row) => row.platform), ["wy", "tx", "kw"]);
        assert.equal(routing.platformRoute.mode, "auto_latency", "展示层不得偷偷改写配置");
    });

    it("manual：按 manualOrder，缺项按基线补齐", () => {
        const scripts = [
            script("s1", "A", [
                { platform: "wy" },
                { platform: "tx" },
                { platform: "kg" },
            ]),
        ];
        const routing: ISource.ISourceRoutingConfig = {
            ...emptyRouting(),
            platformRoute: { mode: "manual", manualOrder: ["kg", "wy", "tx"], enabled: {} },
        };
        const rows = buildPlatformRows(scripts, routing, splitRoutingStats({}));
        assert.deepEqual(rows.map((row) => row.platform), ["kg", "wy", "tx"]);
    });

    it("orderPlatformsForDisplay：手动顺序缺项按基线补尾，非池 / 脏 key 丢弃", () => {
        assert.deepEqual(
            orderPlatformsForDisplay(["wy", "tx", "kg", "spotify", "", "nope"], {
                ...emptyRouting(),
                platformRoute: { mode: "manual", manualOrder: ["kg", "spotify", "nope"], enabled: {} },
            }),
            ["kg", "wy", "tx"],
        );
    });

    it("平台卡片统计取 best-source 摘要；无源样本给空摘要（sampled=false）", () => {
        const scripts = [
            script("s1", "A", [{ platform: "wy" }, { platform: "tx" }]),
        ];
        const split = splitRoutingStats({
            // 平台卡片展示的统计 = 该平台 best-source（与主进程同口径）
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 6, successes: 5, avgLatencyMs: 100 }),
        });
        const rows = buildPlatformRows(scripts, emptyRouting(), split);
        const wy = rows.find((row) => row.platform === "wy");
        const tx = rows.find((row) => row.platform === "tx");
        assert.equal(wy?.stat.requests, 6);
        assert.equal(wy?.stat.sampled, true);
        assert.deepEqual(tx?.stat, emptyStat());
        assert.equal(tx?.stat.sampled, false);
    });

    it("非通用池的自定义平台不展示（引擎也不受该路由控制）", () => {
        const scripts = [script("s1", "A", [{ platform: "spotify" }, { platform: "wy" }])];
        const rows = buildPlatformRows(scripts, emptyRouting(), splitRoutingStats({}));
        assert.deepEqual(rows.map((row) => row.platform), ["wy"]);
    });

    it("qs 归一到 qishui：平台卡出现、源被收集、统计按归一 key 挂载（sourceId 保持原样）", () => {
        // 真实脚本（墨渊 / 星海）把汽水声明成 `qs`；引擎已归一为 qishui 可播
        const scripts = [script("s1", "汽水脚本", [{ platform: "qs" }])];

        const rows = buildPlatformRows(scripts, emptyRouting(), splitRoutingStats({}));
        assert.deepEqual(rows.map((row) => row.platform), ["qishui"], "平台卡必须是 qishui");
        assert.equal(rows[0].sourceCount, 1);
        assert.equal(rows[0].scriptCount, 1);

        const sourceRows = buildPlatformSourceRows(
            "qishui",
            scripts,
            emptyRouting(),
            splitRoutingStats({}),
        );
        assert.deepEqual(
            sourceRows.map((row) => row.sourceId),
            ["s1::qs"],
            "sourceId 必须保持脚本原始 key（脚本内部按自己的 key 路由）",
        );

        // 引擎统计 key 用的是归一后的平台（`source:<id>@qishui`）
        const split = splitRoutingStats({
            [sourceStatKey("s1::qs", "qishui")]: stat({
                requests: 6,
                successes: 5,
                avgLatencyMs: 120,
            }),
        });
        assert.equal(
            buildPlatformRows(scripts, emptyRouting(), split)[0].stat.successes,
            5,
            "平台卡统计不得因归一而丢失",
        );
        assert.equal(
            buildPlatformSourceRows("qishui", scripts, emptyRouting(), split)[0].stat.requests,
            6,
            "源统计按 sourceId 取，不受平台 key 影响",
        );
    });

    it("qs 与 qishui 同时声明：归一到同一张卡、两个源都保留", () => {
        const scripts = [
            script("s1", "A", [{ platform: "qs" }]),
            script("s2", "B", [{ platform: "qishui" }]),
        ];
        const rows = buildPlatformRows(scripts, emptyRouting(), splitRoutingStats({}));
        assert.deepEqual(rows.map((row) => row.platform), ["qishui"]);
        assert.equal(rows[0].sourceCount, 2);
        assert.equal(rows[0].scriptCount, 2);

        const sourceRows = buildPlatformSourceRows(
            "qishui",
            scripts,
            emptyRouting(),
            splitRoutingStats({}),
        );
        assert.deepEqual(
            sourceRows.map((row) => row.sourceId).sort(),
            ["s1::qs", "s2::qishui"],
        );
    });

    it("自定义平台 key 不被归一（mycustom 原样返回，仍不展示）", () => {
        assert.deepEqual(
            orderPlatformsForDisplay(["mycustom", "qs"], emptyRouting()),
            ["qishui"],
            "只有官方别名才归一；自定义平台不并入任何官方平台",
        );
    });

    it("同一平台多脚本：脚本数与源数分开统计", () => {
        const scripts = [
            script("s1", "A", [{ platform: "wy" }]),
            script("s2", "B", [{ platform: "wy" }]),
        ];
        const rows = buildPlatformRows(scripts, emptyRouting(), splitRoutingStats({}));
        assert.equal(rows.length, 1);
        assert.equal(rows[0].sourceCount, 2);
        assert.equal(rows[0].scriptCount, 2);
    });

    it("没有脚本 → 空列表", () => {
        assert.deepEqual(buildPlatformRows([], emptyRouting(), splitRoutingStats({})), []);
        assert.deepEqual(
            buildPlatformRows(null, null, splitRoutingStats({})),
            [],
            "null 输入也不抛错",
        );
    });
});

describe("P6b 源卡片（三级页）", () => {
    const scripts = () => [
        script("s1", "Alpha", [{ platform: "wy", order: 0, version: "1.2.0" }]),
        script("s2", "Beta", [{ platform: "wy", order: 1 }]),
        script("s3", "Gamma", [{ platform: "wy", order: 2, enabled: false }]),
        script("s4", "Other", [{ platform: "tx", order: 0 }]),
    ];

    it("只取该平台的源；脚本名 / 版本透传；关闭的源仍展示", () => {
        const rows = buildPlatformSourceRows(
            "wy",
            scripts(),
            emptyRouting(),
            splitRoutingStats({}),
        );
        assert.deepEqual(
            rows.map((row) => row.scriptName),
            ["Alpha", "Beta", "Gamma"],
        );
        assert.equal(rows[0].scriptVersion, "1.2.0");
        assert.equal(rows[0].enabled, true);
        assert.equal(rows[2].enabled, false);
    });

    it("auto_success：统计全反着给，源顺序仍是 order + sourceId（展示与引擎解耦）", () => {
        const split = splitRoutingStats({
            // 引擎（rankSources）会先试 s2；卡片必须仍按 order 0/1/2 排列
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 10, successes: 1, avgLatencyMs: 900 }),
            [sourceStatKey("s2::wy", "wy")]: stat({ requests: 10, successes: 10, avgLatencyMs: 10 }),
            [sourceStatKey("s3::wy", "wy")]: stat({ requests: 10, successes: 5, avgLatencyMs: 200 }),
            // 其它平台的样本绝不能串进来
            [sourceStatKey("s4::tx", "tx")]: stat({ requests: 99, successes: 99 }),
        });
        const rows = buildPlatformSourceRows("wy", scripts(), emptyRouting(), split);
        assert.deepEqual(
            rows.map((row) => row.sourceId),
            ["s1::wy", "s2::wy", "s3::wy"],
        );
        // 统计仍如实挂在各自卡片上
        assert.equal(rows[1].stat.successes, 10);
        assert.equal(rows[0].stat.successes, 1);
    });

    it("legacy auto_latency：源顺序同样按基线（不改写配置）", () => {
        const split = splitRoutingStats({
            [sourceStatKey("s1::wy", "wy")]: stat({ requests: 10, successes: 10, avgLatencyMs: 900 }),
            [sourceStatKey("s2::wy", "wy")]: stat({ requests: 10, successes: 10, avgLatencyMs: 100 }),
            [sourceStatKey("s3::wy", "wy")]: stat({ requests: 10, successes: 10, avgLatencyMs: 500 }),
        });
        const routing: ISource.ISourceRoutingConfig = {
            ...emptyRouting(),
            platformSource: { wy: { mode: "auto_latency", manualOrder: [] } },
        };
        const rows = buildPlatformSourceRows("wy", scripts(), routing, split);
        assert.deepEqual(
            rows.map((row) => row.sourceId),
            ["s1::wy", "s2::wy", "s3::wy"],
        );
        assert.equal(routing.platformSource.wy.mode, "auto_latency", "展示层不得改写配置");
    });

    it("orderSourcesForDisplay：手动顺序 → order 补尾；同 order 按 sourceId 稳定", () => {
        assert.deepEqual(
            orderSourcesForDisplay(
                [
                    { sourceId: "b::wy", order: 0 },
                    { sourceId: "a::wy", order: 0 },
                    { sourceId: "c::wy", order: 2 },
                ],
                { mode: "auto_success", manualOrder: [] },
            ),
            ["a::wy", "b::wy", "c::wy"],
        );
        assert.deepEqual(
            orderSourcesForDisplay(
                [
                    { sourceId: "b::wy", order: 0 },
                    { sourceId: "a::wy", order: 0 },
                    { sourceId: "c::wy", order: 2 },
                ],
                { mode: "manual", manualOrder: ["c::wy", "nope"] },
            ),
            ["c::wy", "a::wy", "b::wy"],
        );
    });

    it("manual：按该平台的手动顺序（manualOrder 优先）", () => {
        const routing: ISource.ISourceRoutingConfig = {
            ...emptyRouting(),
            platformSource: {
                wy: { mode: "manual", manualOrder: ["s3::wy", "s1::wy", "s2::wy"] },
            },
        };
        const rows = buildPlatformSourceRows(
            "wy",
            scripts(),
            routing,
            splitRoutingStats({}),
        );
        assert.deepEqual(
            rows.map((row) => row.sourceId),
            ["s3::wy", "s1::wy", "s2::wy"],
        );
    });

    it("缺失平台 / 无源 → 空列表", () => {
        assert.deepEqual(
            buildPlatformSourceRows("kg", scripts(), emptyRouting(), splitRoutingStats({})),
            [],
        );
        assert.deepEqual(
            buildPlatformSourceRows("wy", null, null, splitRoutingStats({})),
            [],
        );
    });

    it("无样本：统计为空摘要（sampled=false），不抛错", () => {
        const rows = buildPlatformSourceRows(
            "wy",
            scripts(),
            emptyRouting(),
            splitRoutingStats({ "platform:wy": stat({ requests: 10, successes: 9 }) }),
        );
        for (const row of rows) {
            assert.equal(row.stat.requests, 0);
            assert.equal(row.stat.sampled, false);
        }
    });
});

describe("P6b 拖拽重排", () => {
    it("moveItem 是插入语义，且不修改入参", () => {
        const list = ["a", "b", "c", "d"];
        assert.deepEqual(moveItem(list, 0, 2), ["b", "c", "a", "d"]);
        assert.deepEqual(moveItem(list, 3, 1), ["a", "d", "b", "c"]);
        assert.deepEqual(list, ["a", "b", "c", "d"], "入参不能被改动");
    });

    it("moveItem 越界 / 非整数 / 原地 → 返回副本", () => {
        const list = ["a", "b"];
        assert.deepEqual(moveItem(list, 0, 0), ["a", "b"]);
        assert.deepEqual(moveItem(list, -1, 1), ["a", "b"]);
        assert.deepEqual(moveItem(list, 0, 5), ["a", "b"]);
        assert.deepEqual(moveItem(list, Number.NaN, 1), ["a", "b"]);
        assert.notEqual(moveItem(list, 0, 0), list, "必须返回新数组（React 才认状态变化）");
    });

    it("平台手动顺序：可见平台在前，未展示平台沿用旧顺序，再按基线补齐", () => {
        const order = buildPlatformManualOrderAfterDrag(
            ["kg", "wy"],
            ["kw", "wy", "kg", "qishui"],
        );
        assert.deepEqual(order, ["kg", "wy", "kw", "qishui", "tx", "bodian", "mg"]);
    });

    it("平台手动顺序：脏 key 与非池平台被丢弃", () => {
        const order = buildPlatformManualOrderAfterDrag(
            ["spotify", "wy", "wy", ""],
            ["nope", "kw"],
        );
        assert.deepEqual(order, ["wy", "kw", "tx", "kg", "qishui", "bodian", "mg"]);
    });

    it("平台手动顺序：无可见平台时等于基线（不丢平台）", () => {
        assert.deepEqual(buildPlatformManualOrderAfterDrag([], []), [...UNIVERSAL_POOL]);
    });
});

describe("P6b 路由配置纯变更", () => {
    it("开关：只改目标平台，其余字段原样保留", () => {
        const base: ISource.ISourceRoutingConfig = {
            version: 1,
            platformRoute: {
                mode: "auto_latency",
                manualOrder: ["tx", "wy"],
                enabled: { kg: false },
            },
            platformSource: { wy: { mode: "manual", manualOrder: ["a"] } },
        };
        const next = withPlatformEnabled(base, "wy", false);
        assert.equal(next.platformRoute.enabled?.wy, false);
        assert.equal(next.platformRoute.enabled?.kg, false, "其它平台的开关不能被清掉");
        assert.equal(next.platformRoute.mode, "auto_latency");
        assert.deepEqual(next.platformRoute.manualOrder, ["tx", "wy"]);
        assert.deepEqual(next.platformSource.wy, { mode: "manual", manualOrder: ["a"] });
        assert.equal(base.platformRoute.enabled?.wy, undefined, "入参不能被打补丁");
    });

    it("切换排序模式不清空 manualOrder（切回自动也要记住）", () => {
        const base: ISource.ISourceRoutingConfig = {
            ...emptyRouting(),
            platformRoute: { mode: "manual", manualOrder: ["kg", "wy"], enabled: {} },
        };
        const next = withPlatformRouteMode(base, "auto_success");
        assert.equal(next.platformRoute.mode, "auto_success");
        assert.deepEqual(next.platformRoute.manualOrder, ["kg", "wy"]);
    });

    it("拖动平台 → mode=manual 且写入完整手动顺序", () => {
        const next = withPlatformRouteManualOrderAndManual(emptyRouting(), [
            "kg",
            "wy",
            "tx",
        ]);
        assert.equal(next.platformRoute.mode, "manual");
        assert.deepEqual(next.platformRoute.manualOrder, ["kg", "wy", "tx"]);
    });

    it("三级页模式：只改该平台，另一个平台的设置不动", () => {
        const base: ISource.ISourceRoutingConfig = {
            ...emptyRouting(),
            platformSource: {
                wy: { mode: "manual", manualOrder: ["a", "b"] },
                tx: { mode: "auto_latency", manualOrder: ["c"] },
            },
        };
        const next = withPlatformSourceMode(base, "wy", "auto_latency");
        assert.equal(next.platformSource.wy.mode, "auto_latency");
        assert.deepEqual(next.platformSource.wy.manualOrder, ["a", "b"]);
        assert.deepEqual(next.platformSource.tx, { mode: "auto_latency", manualOrder: ["c"] });
    });

    it("拖动源 → 该平台 mode=manual 且顺序落盘；缺省平台自动补设置", () => {
        const next = withPlatformSourceManualOrderAndManual(emptyRouting(), "kg", [
            "s2::kg",
            "s1::kg",
        ]);
        assert.deepEqual(next.platformSource.kg, {
            mode: "manual",
            manualOrder: ["s2::kg", "s1::kg"],
        });
        assert.equal(platformSourceSettingOf(next, "kg").mode, "manual");
        assert.deepEqual(platformSourceSettingOf(next, "wy"), {
            mode: "auto_success",
            manualOrder: [],
        });
    });

    it("null 路由的纯变更也能得到合法配置", () => {
        const next = withPlatformEnabled(null, "wy", false);
        assert.equal(next.version, 1);
        assert.equal(next.platformRoute.mode, "auto_success");
        assert.equal(next.platformRoute.enabled?.wy, false);
        assert.deepEqual(next.platformSource, {});
    });
});

describe("P6b 展示辅助", () => {
    it("手动模式判定与状态 chip 文案 key", () => {
        assert.equal(isManualMode("manual"), true);
        assert.equal(isManualMode("auto_success"), false);
        assert.equal(isManualMode("auto_latency"), false, "legacy 延迟模式视为自动");
        assert.equal(isManualMode(undefined), false);

        assert.equal(modeStatusKey("manual"), "source_manager.routing_mode_status_manual");
        assert.equal(modeStatusKey("auto_success"), "source_manager.routing_mode_status_auto");
        assert.equal(
            modeStatusKey("auto_latency"),
            "source_manager.routing_mode_status_auto",
            "UI 只保留一种自动模式",
        );
        assert.equal(modeStatusKey(undefined), "source_manager.routing_mode_status_auto");
    });
});
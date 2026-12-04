/**
 * @file renderer/pages/main-page/views/platform-routing-view/routing-model.ts
 * @description
 * 平台路由二级页（`/main/platform-routing`）与平台三级页
 * （`/main/platform-routing/:platform`）的**纯逻辑模型**（P6b / UI V2 W2）。
 *
 * ## 展示顺序 ≠ 引擎取址顺序（UI V2 需求 4，先读再改）
 *
 * 用户看到的是「一份稳定的清单」，引擎要的是「这次该先试谁」——两者刻意解耦：
 *
 * | 层 | 平台顺序 | 平台内源顺序 | 是否看统计 |
 * | --- | --- | --- | --- |
 * | **UI 自动模式** | `UNIVERSAL_POOL` 固定基线（只展示有源的平台） | `source.order` 升序 → `sourceId` 字典序兜底 | **否** |
 * | **UI 手动模式** | `platformRoute.manualOrder` 有效项 → 未列出的按基线追加 | `platformSource[p].manualOrder` 有效项 → 未列出的按 `source.order` 追加 | **否** |
 * | **引擎取址** | `rankPlatforms`（`auto_success`：成功率↓ → 延迟↑ → 随机 → 基线） | `rankSources`（同口径，按 `sourceId` 维度统计） | **是** |
 *
 * 因此本模块**不调用** `rankPlatforms` / `rankSources`：
 * - 统计每刷新一次（每首歌的成败都会变）就重排列表，卡片会在用户眼皮下跳位，
 *   既难点击也难建立「我排好的顺序」的心智模型；
 * - 用户需要的确定性是「位置不跳」，引擎需要的确定性是「按实测优先」，
 *   让同一份顺序同时满足两者是不可能的。
 *
 * 页面只负责把配置整理成**稳定的展示顺序**，统计仍如实展示在卡片上；
 * 真正的尝试顺序由 `lx-runtime/main/index.ts` 按 `rankPlatforms/rankSources` 决定。
 * 拖动是用户表达「我要固定顺序」的唯一入口 —— 写入 `manualOrder` 并把该层切到
 * `manual`，此后展示顺序才与用户操作一一对应。
 *
 * ## 单一自动模式
 *
 * 历史上有 `auto_success` / `auto_latency` 两种自动模式。UI V2 收口为**一种**
 * 自动（成功率优先，平局看延迟）：legacy 的 `auto_latency` 在展示层视为自动，
 * 持久层由 `SourceRegistry.normalizeRouting()` 一次性迁移为 `auto_success`
 * （见 `src/shared/source-registry/main/index.ts`）。`rank.ts` 保留该类型只是
 * 为了不无谓地改动引擎与历史测试。
 *
 * ## 统计 key 口径与平台摘要（best-source，与主进程同口径）
 *
 * `get-source-stats` 返回的是**原始 key 记录**：
 * - `platform:<platform>`：平台维度混算（诊断 / 兼容），**不参与**排序；
 * - `source:<sourceId>@<platform>`：源维度（`sourceId = ${scriptId}::${sourceKey}`）。
 *
 * **平台摘要**由共享纯函数 {@link derivePlatformSummariesFromSourceKeys}
 * 从 `source:` key 派生「该平台下成功率最高的那个源」的摘要 —— 与主进程
 * `SourceStatsStore.getPlatformSummaries()` **同一份实现**，否则卡片上的统计
 * 与聚合口径漂移。
 *
 * 本文件不碰 React / IPC / DOM，可在 Node 里直接单测。
 *
 * ## 平台 key 归一（与引擎同口径）
 *
 * 脚本声明的 `sourceKey` 可能不是 MeloDock 的逻辑平台 key（实测「墨渊 / 星海」等
 * 脚本把汽水声明成 `qs`）。引擎已用 `canonicalPlatformKey(sourceKey)` 做平台匹配
 * （`qs → qishui`、`netease → wy` …），所以这里的分组 / 匹配必须走**同一个**
 * 归一函数，否则「引擎能播、界面却看不到这张平台卡 / 这条源」。
 *
 * 归一**只用于分组的 key**：`sourceId = ${scriptId}::${sourceKey}` 保持原样，
 * 统计 key（`source:<sourceId>@<canonical>`）与 `manualOrder` 都不受影响。
 */

import { type IStatSummary, type RoutingMode } from "@shared/source-routing/rank";
import { derivePlatformSummariesFromSourceKeys } from "@shared/source-stats/summary";
import { UNIVERSAL_POOL } from "@shared/lx-runtime/main/platform-priority";
import { canonicalPlatformKey } from "@/common/platform-alias";

/** 平台统计 key 前缀（与 `source-stats/main/index.ts` 的 `makePlatformStatKey` 同口径；仅诊断 / 兼容） */
export const PLATFORM_STAT_PREFIX = "platform:";

/** 源统计 key 前缀（与 `source-stats/main/index.ts` 的 `makeSourceStatKey` 同口径） */
export const SOURCE_STAT_PREFIX = "source:";

/**
 * 平台卡片拖拽的 `dataTransfer` tag。
 *
 * 与 `MusicList`（`"musiclist"`）/ `PlatformLikeManager`（`"platform-like-order"`）
 * 以及本页源卡片（{@link SOURCE_DRAG_TAG}）都不同，互不串台。
 */
export const PLATFORM_DRAG_TAG = "platform-routing-platform-order";

/** 平台内「源卡片」拖拽的 `dataTransfer` tag（与二级页的平台拖拽隔开） */
export const SOURCE_DRAG_TAG = "platform-routing-source-order";

/** 无样本时的空摘要（每次返回新对象，避免调用方误改共享常量） */
export function emptyStat(): IStatSummary {
    return {
        requests: 0,
        successes: 0,
        successRate: 0,
        avgLatencyMs: 0,
        sampled: false,
    };
}

/** 生成平台维度统计 key：`platform:<platform>` */
export function platformStatKey(platform: string): string {
    return `${PLATFORM_STAT_PREFIX}${platform}`;
}

/** 生成源维度统计 key：`source:<sourceId>@<platform>` */
export function sourceStatKey(sourceId: string, platform: string): string {
    return `${SOURCE_STAT_PREFIX}${sourceId}@${platform}`;
}

/**
 * 解析源维度统计 key。
 *
 * `sourceId` 里若含 `@`，按**最后一个** `@` 切分（平台 key 不含 `@`）——
 * 与主进程 `parseSourceStatKey` 逐字同口径。
 *
 * @param key 形如 `source:s1::wy@wy`
 * @returns `{ sourceId, platform }`；非源 key 返回 null
 */
export function parseSourceStatKey(key: string): { sourceId: string; platform: string } | null {
    if (typeof key !== "string" || !key.startsWith(SOURCE_STAT_PREFIX)) {
        return null;
    }
    const rest = key.slice(SOURCE_STAT_PREFIX.length);
    const at = rest.lastIndexOf("@");
    if (at <= 0 || at >= rest.length - 1) {
        return null;
    }
    return { sourceId: rest.slice(0, at), platform: rest.slice(at + 1) };
}

/** 拆好的统计摘要：平台维度 + 源维度 */
export interface IRoutingStatsSplit {
    /** key = 平台 key（**best-source** 摘要，供卡片展示；与主进程同口径） */
    byPlatform: Record<string, IStatSummary>;
    /** key = sourceId（可供诊断 / 源卡片；与主进程 `getSourceSummaries()` 一致） */
    bySource: Record<string, IStatSummary>;
}

/**
 * 把 `get-source-stats` 的原始 key 记录拆成「平台维度 + 源维度」两份映射。
 *
 * - **`byPlatform`（best-source 口径）**：直接委托共享纯函数
 *   {@link derivePlatformSummariesFromSourceKeys}，只消费 `source:` key，
 *   每个平台取「成功率最高的源」的摘要 —— 与主进程 `getPlatformSummaries()`
 *   逐字同口径。`platform:<platform>` 混算 key **不参与**（诊断 / 兼容用途）。
 * - **`bySource`**：仍按 `source:<sourceId>@<platform>` 的 `sourceId` 取原始摘要
 *   （等价主进程 `getSourceSummaries()`）。
 *
 * 脏数据（非对象 / 空平台 / 畸形 key）一律丢弃，**不抛错**：
 * 统计故障只应让页面退化为「样本不足」，不能把整页打挂。
 *
 * @param raw `SourceRegistryClient.getSourceStats()` 的返回值
 */
export function splitRoutingStats(
    raw: Record<string, IStatSummary> | null | undefined,
): IRoutingStatsSplit {
    // 平台维度：与主进程共用同一份派生实现（best-source）
    const byPlatform = derivePlatformSummariesFromSourceKeys(raw);
    const bySource: Record<string, IStatSummary> = {};

    if (!raw || typeof raw !== "object") {
        return { byPlatform, bySource };
    }

    for (const [key, value] of Object.entries(raw)) {
        if (!value || typeof value !== "object") {
            continue;
        }
        const parsed = parseSourceStatKey(key);
        if (parsed) {
            // 同一 sourceId 理论上只属于一个平台；若历史数据出现多平台同名 id，
            // 后者覆盖前者 —— 与主进程 `getSourceSummaries()` 的行为一致。
            bySource[parsed.sourceId] = value;
        }
    }

    return { byPlatform, bySource };
}

/* ------------------------------------------------------------------ 配置纯变更 */

/** 平台路由的缺省值（与 `normalizeRouting` 的兜底一致） */
function basePlatformRoute(routing: ISource.ISourceRoutingConfig | null | undefined) {
    return (
        routing?.platformRoute ?? {
            mode: "auto_success" as RoutingMode,
            manualOrder: [] as string[],
            enabled: {} as Record<string, boolean>,
        }
    );
}

/**
 * 复制一份路由配置（只做浅层不可变更新用）。
 *
 * 保留 `version`（缺省 1）与未涉及的其它平台设置 —— 页面每次写盘都带整份配置，
 * 少一个字段就等价于把别人设置清空。
 */
function cloneRouting(routing: ISource.ISourceRoutingConfig | null | undefined): ISource.ISourceRoutingConfig {
    return {
        version: routing?.version ?? 1,
        platformRoute: {
            mode: routing?.platformRoute?.mode ?? "auto_success",
            manualOrder: Array.isArray(routing?.platformRoute?.manualOrder)
                ? [...routing.platformRoute.manualOrder]
                : [],
            enabled:
                routing?.platformRoute?.enabled && typeof routing.platformRoute.enabled === "object"
                    ? { ...routing.platformRoute.enabled }
                    : {},
        },
        platformSource:
            routing?.platformSource && typeof routing.platformSource === "object"
                ? Object.fromEntries(
                      Object.entries(routing.platformSource).map(([platform, setting]) => [
                          platform,
                          {
                              mode: setting?.mode ?? "auto_success",
                              manualOrder: Array.isArray(setting?.manualOrder)
                                  ? [...setting.manualOrder]
                                  : [],
                          },
                      ]),
                  )
                : {},
    };
}

/**
 * 设置某个平台的启用开关（`platformRoute.enabled[platform]`）。
 *
 * 语义与引擎一致：**缺省 = 启用**，只有显式 `false` 才是关闭；
 * 这里写入显式布尔值，方便用户随时改回来。
 */
export function withPlatformEnabled(
    routing: ISource.ISourceRoutingConfig | null | undefined,
    platform: string,
    enabled: boolean,
): ISource.ISourceRoutingConfig {
    const next = cloneRouting(routing);
    next.platformRoute.enabled = { ...next.platformRoute.enabled, [platform]: enabled };
    return next;
}

/**
 * 设置平台级排序模式（`platformRoute.mode`）。
 *
 * UI V2 起页面只有「恢复自动」这一个调用点，传的永远是 `auto_success`；
 * `manual` 只能由拖动进入（{@link withPlatformRouteManualOrderAndManual}）。
 */
export function withPlatformRouteMode(
    routing: ISource.ISourceRoutingConfig | null | undefined,
    mode: RoutingMode,
): ISource.ISourceRoutingConfig {
    const next = cloneRouting(routing);
    next.platformRoute.mode = mode;
    return next;
}

/**
 * 设置平台级手动顺序（`platformRoute.manualOrder`）。
 *
 * **只写顺序，不动 mode**：调用方负责同时切到 `manual`
 * （见 {@link withPlatformRouteManualOrderAndManual}）。
 */
export function withPlatformRouteManualOrder(
    routing: ISource.ISourceRoutingConfig | null | undefined,
    manualOrder: readonly string[],
): ISource.ISourceRoutingConfig {
    const next = cloneRouting(routing);
    next.platformRoute.manualOrder = manualOrder.map((item) => String(item));
    return next;
}

/** 拖动平台卡片后：写入新顺序**并**切到 `manual`（一次写盘） */
export function withPlatformRouteManualOrderAndManual(
    routing: ISource.ISourceRoutingConfig | null | undefined,
    manualOrder: readonly string[],
): ISource.ISourceRoutingConfig {
    const next = withPlatformRouteManualOrder(routing, manualOrder);
    next.platformRoute.mode = "manual";
    return next;
}

/** 读取某平台的内源设置（缺省 `auto_success` + 空手动顺序） */
export function platformSourceSettingOf(
    routing: ISource.ISourceRoutingConfig | null | undefined,
    platform: string,
): ISource.IPlatformSourceSetting {
    const setting = routing?.platformSource?.[platform];
    return {
        mode: setting?.mode ?? "auto_success",
        manualOrder: Array.isArray(setting?.manualOrder) ? [...setting.manualOrder] : [],
    };
}

/** 设置某平台内源的排序模式（`platformSource[platform].mode`） */
export function withPlatformSourceMode(
    routing: ISource.ISourceRoutingConfig | null | undefined,
    platform: string,
    mode: RoutingMode,
): ISource.ISourceRoutingConfig {
    const next = cloneRouting(routing);
    const setting = platformSourceSettingOf(next, platform);
    next.platformSource[platform] = { ...setting, mode };
    return next;
}

/** 拖动源卡片后：写入新顺序**并**把该平台切到 `manual` */
export function withPlatformSourceManualOrderAndManual(
    routing: ISource.ISourceRoutingConfig | null | undefined,
    platform: string,
    manualOrder: readonly string[],
): ISource.ISourceRoutingConfig {
    const next = cloneRouting(routing);
    const setting = platformSourceSettingOf(next, platform);
    next.platformSource[platform] = {
        ...setting,
        mode: "manual",
        manualOrder: manualOrder.map((item) => String(item)),
    };
    return next;
}

/* ------------------------------------------------------------------ 展示顺序（与引擎解耦） */

/**
 * 平台在 UI 上的展示顺序（**不看统计**，只由基线 / 手动顺序决定）。
 *
 * - 只保留 `UNIVERSAL_POOL` 内、且确实存在音源的平台（非池平台不可播、也不受
 *   路由控制，不展示；脏 key 一律丢弃）；
 * - 自动（`auto_success` / legacy `auto_latency`）→ `UNIVERSAL_POOL` 基线；
 * - 手动 → `manualOrder` 中仍在展示集合内的有效项，其余按基线追加。
 *
 * @param platforms 候选平台（通常来自「脚本声明的源」集合）
 * @param routing 归一化路由配置
 */
export function orderPlatformsForDisplay(
    platforms: readonly string[],
    routing: ISource.ISourceRoutingConfig | null | undefined,
): string[] {
    const available = new Set<string>();
    for (const raw of Array.isArray(platforms) ? platforms : []) {
        // 调用方可能直接传脚本原始 key（`qs`）；归一后再与池比较，避免漏平台
        const key = canonicalPlatformKey(raw);
        if (key && UNIVERSAL_POOL.includes(key)) {
            available.add(key);
        }
    }
    /** 固定基线（只含有源的平台） */
    const baseline = UNIVERSAL_POOL.filter((platform) => available.has(platform));
    const route = basePlatformRoute(routing);
    if (!isManualMode(route.mode)) {
        return baseline;
    }

    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(route.manualOrder) ? route.manualOrder : []) {
        const key = String(raw ?? "").trim();
        if (!key || seen.has(key) || !available.has(key)) {
            continue;
        }
        seen.add(key);
        ordered.push(key);
    }
    for (const platform of baseline) {
        if (!seen.has(platform)) {
            ordered.push(platform);
        }
    }
    return ordered;
}

/** 源展示排序需要的输入（`order` = 脚本声明的旧优先级，缺省 0） */
export interface IDisplaySourceRef {
    sourceId: string;
    order?: number;
}

/**
 * 源在 UI 上的展示顺序（**不看统计**）。
 *
 * - 自动 → `source.order` 升序，同 `order` 按 `sourceId` 字典序兜底（保证稳定）；
 * - 手动 → `manualOrder` 有效项在前，未列出的按 `source.order` 追加。
 *
 * @param sources 该平台下的源引用
 * @param setting 该平台内源设置（mode + manualOrder）
 */
export function orderSourcesForDisplay(
    sources: readonly IDisplaySourceRef[],
    setting: ISource.IPlatformSourceSetting | null | undefined,
): string[] {
    const list: IDisplaySourceRef[] = [];
    const known = new Set<string>();
    for (const item of Array.isArray(sources) ? sources : []) {
        const sourceId = String(item?.sourceId ?? "").trim();
        if (!sourceId || known.has(sourceId)) {
            continue;
        }
        known.add(sourceId);
        list.push({ sourceId, order: Number(item?.order ?? 0) || 0 });
    }

    const baseline = list
        .slice()
        .sort((left, right) => {
            const byOrder = (left.order ?? 0) - (right.order ?? 0);
            if (byOrder !== 0) {
                return byOrder;
            }
            return left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0;
        })
        .map((item) => item.sourceId);

    if (!isManualMode(setting?.mode)) {
        return baseline;
    }

    const manualOrder: readonly string[] = Array.isArray(setting?.manualOrder)
        ? (setting?.manualOrder ?? [])
        : [];
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const raw of manualOrder) {
        const key = String(raw ?? "").trim();
        if (!key || seen.has(key) || !known.has(key)) {
            continue;
        }
        seen.add(key);
        ordered.push(key);
    }
    for (const sourceId of baseline) {
        if (!seen.has(sourceId)) {
            ordered.push(sourceId);
        }
    }
    return ordered;
}

/* ------------------------------------------------------------------ 展示模型 */

/** 平台卡片（二级页） */
export interface IPlatformCardRow {
    /** 平台 key */
    platform: string;
    /** 是否启用（缺省即启用） */
    enabled: boolean;
    /** 该平台下声明了 `musicUrl` 的源数量 */
    sourceCount: number;
    /** 该平台下参与的脚本数量 */
    scriptCount: number;
    /** 平台维度统计（无样本时 `sampled=false`） */
    stat: IStatSummary;
}

/** 源卡片（三级页 / 右侧面板） */
export interface IPlatformSourceRow {
    /** 源 id（`${scriptId}::${sourceKey}`） */
    sourceId: string;
    /** 所属脚本 id */
    scriptId: string;
    /** 脚本名称 */
    scriptName: string;
    /** 脚本版本（可能没有） */
    scriptVersion?: string;
    /** 该源是否启用 */
    enabled: boolean;
    /** 源维度统计（无样本时 `sampled=false`） */
    stat: IStatSummary;
}

/** 从脚本列表里统计每个平台的源数 / 脚本数（平台 key 走 `canonicalPlatformKey` 归一） */
function countDeclaredSources(
    scripts: readonly ISource.IScript[] | null | undefined,
): Map<string, { sourceCount: number; scripts: Set<string> }> {
    const counts = new Map<string, { sourceCount: number; scripts: Set<string> }>();
    for (const script of Array.isArray(scripts) ? scripts : []) {
        for (const source of Array.isArray(script?.sources) ? script.sources : []) {
            // `qs` / `netease` 等别名归一到逻辑平台 key（与引擎同口径）
            const platform = canonicalPlatformKey(source?.sourceKey ?? "");
            if (!platform) {
                continue;
            }
            const entry = counts.get(platform) ?? { sourceCount: 0, scripts: new Set<string>() };
            entry.sourceCount += 1;
            entry.scripts.add(script.scriptId);
            counts.set(platform, entry);
        }
    }
    return counts;
}

/**
 * 构建二级页的平台卡片（顺序 = {@link orderPlatformsForDisplay}）。
 *
 * - **关闭的平台仍保留**：过滤条件是「有没有源」，不是「是否启用」；
 * - **统计只用于展示**：`row.stat` 是该平台 best-source 摘要，不参与排位 ——
 *   刷新统计不会让卡片跳位（UI V2 需求 4）。
 *
 * @param scripts 脚本列表（`useScripts()`）
 * @param routing 归一化路由配置（`getRouting()`）
 * @param stats 拆好的统计摘要
 */
export function buildPlatformRows(
    scripts: readonly ISource.IScript[] | null | undefined,
    routing: ISource.ISourceRoutingConfig | null | undefined,
    stats: IRoutingStatsSplit | null | undefined,
): IPlatformCardRow[] {
    const counts = countDeclaredSources(scripts);
    if (counts.size === 0) {
        return [];
    }

    const route = basePlatformRoute(routing);
    const ordered = orderPlatformsForDisplay([...counts.keys()], routing);

    const rows: IPlatformCardRow[] = [];
    for (const platform of ordered) {
        const entry = counts.get(platform);
        if (!entry) {
            // 没有音源的平台不可播，不展示（否则开关「关不掉任何东西」）
            continue;
        }
        rows.push({
            platform,
            enabled: route.enabled?.[platform] !== false,
            sourceCount: entry.sourceCount,
            scriptCount: entry.scripts.size,
            stat: stats?.byPlatform?.[platform] ?? emptyStat(),
        });
    }
    return rows;
}

/** 该平台下所有「声明了源」的脚本×平台条目（用于三级页 / 右侧面板；平台 key 已归一） */
function collectPlatformSources(
    platform: string,
    scripts: readonly ISource.IScript[] | null | undefined,
): Array<{ source: ISource.IScriptSource; script: ISource.IScript }> {
    const target = canonicalPlatformKey(platform);
    if (!target) {
        return [];
    }
    const list: Array<{ source: ISource.IScriptSource; script: ISource.IScript }> = [];
    for (const script of Array.isArray(scripts) ? scripts : []) {
        for (const source of Array.isArray(script?.sources) ? script.sources : []) {
            // 两侧都归一：调用方传 `qishui`、脚本声明 `qs` 时才能命中同一条源
            if (canonicalPlatformKey(source?.sourceKey ?? "") !== target) {
                continue;
            }
            list.push({ source, script });
        }
    }
    return list;
}

/** 某平台是否至少有一个音源（三级页「不存在」判据） */
export function hasPlatformSources(
    platform: string,
    scripts: readonly ISource.IScript[] | null | undefined,
): boolean {
    return collectPlatformSources(platform, scripts).length > 0;
}

/**
 * 构建三级页 / 右侧面板的源卡片（顺序 = {@link orderSourcesForDisplay}）。
 *
 * - **关闭的源仍展示**（否则用户无法重新打开），由开关 + 视觉状态区分；
 * - **统计只用于展示**：`row.stat` 不参与排位，刷新统计不会让源卡片跳位；
 * - 未知 / 脏 id 防御性追加到末尾，避免源「消失」（消失比顺序不准更糟）。
 *
 * @param platform 平台 key
 * @param scripts 脚本列表
 * @param routing 归一化路由配置
 * @param stats 拆好的统计摘要
 */
export function buildPlatformSourceRows(
    platform: string,
    scripts: readonly ISource.IScript[] | null | undefined,
    routing: ISource.ISourceRoutingConfig | null | undefined,
    stats: IRoutingStatsSplit | null | undefined,
): IPlatformSourceRow[] {
    const list = collectPlatformSources(platform, scripts);
    if (list.length === 0) {
        return [];
    }

    const setting = platformSourceSettingOf(routing, platform);
    const ordered = orderSourcesForDisplay(
        list.map((item) => ({
            sourceId: item.source.sourceId,
            order: Number(item.source.order ?? 0),
        })),
        setting,
    );

    const byId = new Map(list.map((item) => [item.source.sourceId, item]));
    const toRow = (item: { source: ISource.IScriptSource; script: ISource.IScript }): IPlatformSourceRow => ({
        sourceId: item.source.sourceId,
        scriptId: item.script.scriptId,
        scriptName: item.script.name,
        scriptVersion: item.script.version,
        enabled: item.source.enabled !== false,
        stat: stats?.bySource?.[item.source.sourceId] ?? emptyStat(),
    });

    const rows: IPlatformSourceRow[] = [];
    const emitted = new Set<string>();
    for (const sourceId of ordered) {
        const item = byId.get(sourceId);
        if (!item || emitted.has(sourceId)) {
            continue;
        }
        emitted.add(sourceId);
        rows.push(toRow(item));
    }
    for (const item of list) {
        if (!emitted.has(item.source.sourceId)) {
            emitted.add(item.source.sourceId);
            rows.push(toRow(item));
        }
    }
    return rows;
}

/* ------------------------------------------------------------------ 拖拽 */

/**
 * 把列表中的一项从 `from` 移到 `to`（**插入语义**，不是交换）。
 *
 * 越界 / 非整数 / 原地不动 一律返回副本（不抛错）——拖拽事件在极端情况下
 * 会给出 `NaN`（`getData` 拿不到值时），页面不能因此崩掉。
 *
 * @param list 原列表
 * @param from 源下标
 * @param to 目标下标（落点位置，元素会插入到该位置）
 */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
    const copy = Array.isArray(list) ? [...list] : [];
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
        return copy;
    }
    if (from < 0 || from >= copy.length || to < 0 || to >= copy.length || from === to) {
        return copy;
    }
    const [item] = copy.splice(from, 1);
    copy.splice(to, 0, item);
    return copy;
}

/**
 * 拖动平台卡片后要写入的完整 `manualOrder`。
 *
 * 二级页只展示「有音源」的平台子集，但引擎按完整 `UNIVERSAL_POOL` 排序，
 * 所以这里要把**未展示的平台**补在末尾：
 * 1. 先沿用上一次手动顺序里仍然有效的平台（保住用户之前排好的位置）；
 * 2. 再按 `UNIVERSAL_POOL` 基线补齐从未出现过的平台。
 *
 * 不在 `UNIVERSAL_POOL` 的脏 key 一律丢弃（引擎也不认）。
 *
 * @param visibleOrder 拖动后的可见平台顺序
 * @param prevManualOrder 当前配置里的手动顺序
 */
export function buildPlatformManualOrderAfterDrag(
    visibleOrder: readonly string[],
    prevManualOrder: readonly string[] | null | undefined,
): string[] {
    const visible: string[] = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(visibleOrder) ? visibleOrder : []) {
        const key = String(raw ?? "").trim();
        if (!key || seen.has(key) || !UNIVERSAL_POOL.includes(key)) {
            continue;
        }
        seen.add(key);
        visible.push(key);
    }

    const rest: string[] = [];
    for (const raw of Array.isArray(prevManualOrder) ? prevManualOrder : []) {
        const key = String(raw ?? "").trim();
        if (!key || seen.has(key) || rest.includes(key) || !UNIVERSAL_POOL.includes(key)) {
            continue;
        }
        rest.push(key);
    }
    for (const platform of UNIVERSAL_POOL) {
        if (!seen.has(platform) && !rest.includes(platform)) {
            rest.push(platform);
        }
    }

    return [...visible, ...rest];
}

/* ------------------------------------------------------------------ 展示辅助 */

/**
 * 是否手动模式。
 *
 * legacy `auto_latency` **视为自动**（UI V2 只剩一种自动），页面据此决定
 * 显示「当前·自动模式」还是可点击的「当前·手动模式」。
 */
export function isManualMode(mode: RoutingMode | null | undefined): boolean {
    return mode === "manual";
}

/** 状态 chip 的 i18n key（legacy `auto_latency` 与未知值都视为自动） */
export function modeStatusKey(mode: RoutingMode | null | undefined): string {
    return mode === "manual"
        ? "source_manager.routing_mode_status_manual"
        : "source_manager.routing_mode_status_auto";
}
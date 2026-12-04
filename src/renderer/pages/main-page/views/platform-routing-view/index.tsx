/**
 * @file renderer/pages/main-page/views/platform-routing-view/index.tsx
 * @description
 * 平台路由二级页（`/main/platform-routing`）。
 *
 * 页面结构（W1 双栏 / W2 单一状态）：
 * - 页头：标题 / 说明 + 平台级排序**状态 chip**（自动 = 静态；手动 = 可点恢复自动）；
 * - 左列：每个**有音源**的平台一张宽松卡片（拖拽手柄 + 平台图标 + 名称 +
 *   `source_count` + 3 项运行统计 + 停用徽章 + 平台开关）；关闭的平台卡片**仍然展示**，
 *   便于重新打开；卡片语义 = 「可选中 + 展示该平台 best-source 统计」；
 * - 右列：选中平台下的音源脚本面板（{@link PlatformSourcePanel}），
 *   无选中项时显示空态；
 * - 点平台卡片 = **选中并切换右侧**（不再跳三级页）；键盘 Enter/Space 同样只选中。
 *
 * 三级路由 `/main/platform-routing/:platform` 仍保留为深链兼容入口，
 * 内部渲染同一个面板（`platform-detail.tsx`）。
 *
 * ## 排序为什么不在本文件里写
 *
 * 展示顺序由 `routing-model.ts` 的 `orderPlatformsForDisplay` /
 * `orderSourcesForDisplay` 决定 —— **基线或手动顺序，不看统计**，统计变化不会让
 * 卡片跳位。引擎的取址顺序仍由 `rankPlatforms` / `rankSources` 在运行时决定，
 * 两者刻意解耦（详见 `routing-model.ts` 文件头）。页面只负责「渲染 + 把用户操作
 * 翻译成一次 `setRouting`」。
 */

import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type DragEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { SourceRegistryClient, useScripts } from "@shared/source-registry/renderer";
import type { IStatSummary } from "@shared/source-routing/rank";
import PlatformIcon from "@renderer/components/PlatformIcon";
import SvgAsset from "@renderer/components/SvgAsset";
import { startDrag } from "@renderer/components/DragReceiver";
import { getPlatformMeta } from "@/common/platform-meta";
import { normalizeRoutePath } from "@renderer/core/navigation/page-levels";
import { navigateBack } from "@renderer/core/navigation/navigation-hierarchy";
import { avgLatencyText, successRateText } from "../source-manager-view/script-detail-model";
import PlatformSourcePanel from "./platform-source-panel";
import RoutingModeStatus from "./routing-mode-status";
import {
    buildPlatformManualOrderAfterDrag,
    buildPlatformRows,
    buildPlatformSourceRows,
    emptyStat,
    moveItem,
    PLATFORM_DRAG_TAG,
    platformSourceSettingOf,
    splitRoutingStats,
    withPlatformEnabled,
    withPlatformRouteManualOrderAndManual,
    withPlatformRouteMode,
    withPlatformSourceManualOrderAndManual,
    withPlatformSourceMode,
    type IPlatformCardRow,
    type IPlatformSourceRow,
} from "./routing-model";
import "./platform-routing.scss";

export default function PlatformRoutingView() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const location = useLocation();
    const { scripts, pending, error, refresh } = useScripts();

    /** 当前路由键（层级返回 + 滚动记忆用） */
    const routePath = useMemo(
        () => normalizeRoutePath(location.pathname, location.search),
        [location.pathname, location.search],
    );

    const [routing, setRouting] = useState<ISource.ISourceRoutingConfig | null>(null);
    const [routingFailed, setRoutingFailed] = useState(false);
    const [rawStats, setRawStats] = useState<Record<string, IStatSummary>>({});
    const [statsFailed, setStatsFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    /** 正在切换开关的源（源 id） */
    const [toggling, setToggling] = useState<Record<string, boolean>>({});
    /** 右侧面板当前展示的平台（rows 变化时自动校正到第一项） */
    const [selectedPlatform, setSelectedPlatform] = useState<string>("");

    /**
     * 最新路由快照。
     *
     * 拖动 / 开关是异步回调，闭包里的 `routing` 可能是上一次渲染的值；
     * 写盘时以 ref 为准，避免「连续两次操作」时后一次覆盖前一次的写入。
     */
    const routingRef = useRef<ISource.ISourceRoutingConfig | null>(null);
    routingRef.current = routing;

    /** 是否存在「刚刚拖过」的状态（防止拖拽结束后误触发卡片点击） */
    const draggedRef = useRef(false);

    const refreshRouting = useCallback(async () => {
        try {
            const next = await SourceRegistryClient.getRouting();
            setRouting(next);
            setRoutingFailed(false);
        } catch {
            setRoutingFailed(true);
        }
    }, []);

    const refreshStats = useCallback(async () => {
        try {
            const next = await SourceRegistryClient.getSourceStats();
            setRawStats(next && typeof next === "object" ? next : {});
            setStatsFailed(false);
        } catch {
            setRawStats({});
            setStatsFailed(true);
        }
    }, []);

    useEffect(() => {
        void refreshRouting();
        void refreshStats();
    }, [refreshRouting, refreshStats]);

    const stats = useMemo(() => splitRoutingStats(rawStats), [rawStats]);
    const rows = useMemo(() => buildPlatformRows(scripts, routing, stats), [scripts, routing, stats]);

    /** 选中项校正：仍在列表里就保留，否则回退第一项；没有平台则清空 */
    useEffect(() => {
        setSelectedPlatform((prev) => {
            if (prev && rows.some((row) => row.platform === prev)) {
                return prev;
            }
            return rows[0]?.platform ?? "";
        });
    }, [rows]);

    /**
     * 渲染用的当前平台：state 尚未被校正（首帧）时直接取列表第一项，
     * 避免右侧面板闪一帧「该平台暂无可用音源」。
     */
    const activePlatform = selectedPlatform || rows[0]?.platform || "";

    /** 右侧面板的源卡片（复用三级页同一份构建逻辑） */
    const sourceRows = useMemo(
        () => buildPlatformSourceRows(activePlatform, scripts, routing, stats),
        [activePlatform, scripts, routing, stats],
    );
    const sourceMode = useMemo(
        () => platformSourceSettingOf(routing, activePlatform).mode,
        [routing, activePlatform],
    );
    const selectedStat = useMemo(
        () => (activePlatform ? stats.byPlatform[activePlatform] ?? emptyStat() : emptyStat()),
        [activePlatform, stats],
    );

    /**
     * 写入整份路由配置。
     *
     * 主进程 `setRouting` 会归一化并**立即推给运行时**（不需要重启），
     * 返回值就是实际生效的配置 —— 直接回填，避免界面与真实配置漂移。
     */
    const persistRouting = useCallback(
        async (next: ISource.ISourceRoutingConfig | null, failedKey: string) => {
            if (!next) {
                return;
            }
            setSaving(true);
            try {
                const saved = await SourceRegistryClient.setRouting(next);
                setRouting(saved);
            } catch (e) {
                toast.warn(
                    t(failedKey, {
                        message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                    }),
                );
            } finally {
                setSaving(false);
            }
        },
        [t],
    );

    /** 平台开关：关闭后不再向任何脚本请求该平台（引擎侧零请求） */
    const handleTogglePlatform = (row: IPlatformCardRow, enabled: boolean) => {
        if (saving) {
            return;
        }
        void persistRouting(
            withPlatformEnabled(routingRef.current, row.platform, enabled),
            "source_manager.routing_save_failed",
        );
    };

    /**
     * 平台级「恢复自动」：只把 mode 切回 `auto_success`。
     *
     * **不清空 `manualOrder`** —— 用户再拖一次仍能回到原来的相对位置。
     * `auto_latency` 已由持久层一次性迁移（`normalizeRouting`），页面不再提供第二
     * 种自动模式。
     */
    const handleRestoreAuto = () => {
        if (saving) {
            return;
        }
        void persistRouting(
            withPlatformRouteMode(routingRef.current, "auto_success"),
            "source_manager.routing_save_failed",
        );
    };

    /**
     * 源×平台开关（右侧面板）：直接调 P3 的 `setSourceEnabled`。
     *
     * 主进程写入后立即推给运行时（`sourceEnabledOverride` → `resolveByPlatform`
     * 只返回启用的源），因此「关掉后不再向该脚本请求该平台」无需重启。
     * 写完 `refresh()` 重读脚本列表，让开关状态与真实配置一致。
     */
    const handleToggleSource = async (row: IPlatformSourceRow, enabled: boolean) => {
        if (toggling[row.sourceId]) {
            return;
        }
        setToggling((prev) => ({ ...prev, [row.sourceId]: true }));
        try {
            await SourceRegistryClient.setSourceEnabled(row.sourceId, enabled);
            await refresh();
        } catch (e) {
            toast.warn(
                t("source_manager.toggle_failed", {
                    message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                }),
            );
        } finally {
            setToggling((prev) => {
                const next = { ...prev };
                delete next[row.sourceId];
                return next;
            });
        }
    };

    /** 该平台内源的「恢复自动」（只改 mode，保留 manualOrder） */
    const handleSourceRestoreAuto = () => {
        if (saving || !activePlatform) {
            return;
        }
        void persistRouting(
            withPlatformSourceMode(routingRef.current, activePlatform, "auto_success"),
            "source_manager.routing_save_failed",
        );
    };

    /** 右侧面板拖动结束：写入该平台内的手动顺序并切 manual（一次写盘） */
    const handleDropSource = (nextOrder: readonly string[]) => {
        if (saving || !activePlatform || nextOrder.length === 0) {
            return;
        }
        void persistRouting(
            withPlatformSourceManualOrderAndManual(
                routingRef.current,
                activePlatform,
                nextOrder,
            ),
            "source_manager.routing_save_failed",
        );
    };

    /** 拖动落点：重排可见平台 → 补齐未展示平台 → 切 manual → 一次写盘 */
    const handleDrop = (event: DragEvent, targetIndex: number) => {
        event.preventDefault();
        event.stopPropagation();
        const fromIndex = Number(event.dataTransfer.getData("itemIndex"));
        const tag = event.dataTransfer.getData("itemTag");
        if (tag !== PLATFORM_DRAG_TAG || !Number.isInteger(fromIndex)) {
            return;
        }
        if (fromIndex === targetIndex) {
            return;
        }
        const visibleOrder = rows.map((row) => row.platform);
        const nextVisible = moveItem(visibleOrder, fromIndex, targetIndex);
        const manualOrder = buildPlatformManualOrderAfterDrag(
            nextVisible,
            routingRef.current?.platformRoute?.manualOrder,
        );
        void persistRouting(
            withPlatformRouteManualOrderAndManual(routingRef.current, manualOrder),
            "source_manager.routing_save_failed",
        );
    };

    const currentMode = routing?.platformRoute?.mode ?? "auto_success";

    /** 选中平台（拖拽刚结束时忽略随后的 click） */
    const selectPlatform = (platform: string) => {
        if (draggedRef.current) {
            draggedRef.current = false;
            return;
        }
        setSelectedPlatform(platform);
    };

    /**
     * 平台卡 3 项运行统计（与右侧面板同口径：请求次数 / 成功率 / 平均延迟）。
     *
     * `row.stat` 是 `routing-model` 已构建好的 best-source 摘要，这里**只渲染**、
     * 不参与排序；格式化一律复用 P6a 的 `successRateText` / `avgLatencyText`，
     * 样本不足时显示「样本不足」，避免 0% / 0ms 的误导。
     */
    const renderPlatformMetrics = (row: IPlatformCardRow) => {
        const rate = successRateText(row.stat);
        const latency = avgLatencyText(row.stat);
        return (
            <div className="platform-routing--metrics is-compact">
                <div className="platform-routing--metric">
                    <span className="platform-routing--metric-label">
                        {t("source_manager.stat_requests")}
                    </span>
                    <span className="platform-routing--metric-value">
                        {row.stat.requests}
                    </span>
                </div>
                <div className="platform-routing--metric">
                    <span className="platform-routing--metric-label">
                        {t("source_manager.stat_success_rate")}
                    </span>
                    <span
                        className={
                            rate
                                ? "platform-routing--metric-value"
                                : "platform-routing--metric-value is-insufficient"
                        }
                    >
                        {rate ?? t("source_manager.stat_insufficient")}
                    </span>
                </div>
                <div className="platform-routing--metric">
                    <span className="platform-routing--metric-label">
                        {t("source_manager.stat_avg_latency")}
                    </span>
                    <span
                        className={
                            latency
                                ? "platform-routing--metric-value"
                                : "platform-routing--metric-value is-insufficient"
                        }
                    >
                        {latency ?? t("source_manager.stat_insufficient")}
                    </span>
                </div>
            </div>
        );
    };

    /**
     * 左列平台卡：手柄 + 图标 + 名称 + 源数量 + 3 项统计 + 停用徽章 + 平台开关。
     * 统计来自 `row.stat`（best-source），与右侧面板头同源、同口径。
     */
    const renderCard = (row: IPlatformCardRow, index: number) => {
        const meta = getPlatformMeta(row.platform);
        const selected = row.platform === activePlatform;

        return (
            <div
                className={`platform-routing--card platform-routing--platform-card${
                    selected ? " is-selected" : ""
                }`}
                key={row.platform}
                data-platform={row.platform}
                data-enabled={row.enabled}
                data-selected={selected}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`${meta.name} · ${t("source_manager.routing_open_hint")}`}
                title={t("source_manager.routing_open_hint")}
                onClick={() => selectPlatform(row.platform)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        selectPlatform(row.platform);
                    }
                }}
                onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                }}
                onDrop={(event) => handleDrop(event, index)}
            >
                <div className="platform-routing--card-head">
                    <span className="platform-routing--handle" aria-hidden="true">
                        <span
                            className="platform-routing--handle-inner"
                            draggable={!saving}
                            role="button"
                            tabIndex={-1}
                            title={t("source_manager.routing_drag_hint")}
                            onClick={(event) => {
                                // 手柄不触发「选中平台」
                                event.stopPropagation();
                            }}
                            onDragStart={(event) => {
                                event.stopPropagation();
                                draggedRef.current = true;
                                startDrag(event, index, PLATFORM_DRAG_TAG);
                            }}
                            onDragEnd={() => {
                                // 让 click 事件先看到「刚拖过」，随后自动复位
                                window.setTimeout(() => {
                                    draggedRef.current = false;
                                }, 0);
                            }}
                        >
                            <SvgAsset iconName="list-bullet" size={16}></SvgAsset>
                        </span>
                    </span>

                    <PlatformIcon platform={row.platform} size={24} />

                    <span className="platform-routing--card-title">
                        <span className="platform-routing--card-name">{meta.name}</span>
                        <span className="platform-routing--card-sub">
                            {t("source_manager.routing_source_count", {
                                count: row.sourceCount,
                            })}
                        </span>
                    </span>

                    {row.enabled ? null : (
                        <span className="platform-routing--badge danger">
                            {t("source_manager.routing_disabled_badge")}
                        </span>
                    )}

                    <label
                        className="platform-routing-switch"
                        title={t("source_manager.detail_platform_switch")}
                        data-platform={row.platform}
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => {
                            /**
                             * 空格 / 回车在复选框上会触发切换，但 keydown 会冒泡到卡片根节点，
                             * 那里会把空格 / 回车当成「选中平台」——必须在这里拦住，
                             * 否则键盘用户每次拨开关都会顺带切换右侧面板。
                             */
                            event.stopPropagation();
                        }}
                    >
                        <input
                            type="checkbox"
                            checked={row.enabled}
                            disabled={saving}
                            onChange={(event) =>
                                handleTogglePlatform(row, event.target.checked)
                            }
                        />
                        <span className="platform-routing-switch--slider" />
                    </label>
                </div>

                {renderPlatformMetrics(row)}
            </div>
        );
    };

    return (
        <div id="page-container" className="page-container platform-routing-container">
            <button
                className="platform-routing--back"
                onClick={() => navigateBack(routePath, navigate)}
            >
                <span aria-hidden="true">‹</span> {t("source_manager.detail_back")}
            </button>

            <header className="platform-routing--header is-split">
                <div className="platform-routing--header-main">
                    <span className="platform-routing--eyebrow">
                        {t("source_manager.routing_eyebrow")}
                    </span>
                    <h1 className="wj-t-title2">{t("source_manager.routing_title")}</h1>
                    <p className="platform-routing--desc">
                        {t("source_manager.routing_description")}
                    </p>
                </div>

                {/* 平台级排序状态：单一 chip（自动静态 / 手动可点恢复自动） */}
                <div className="platform-routing--header-aside">
                    {saving ? (
                        <span className="platform-routing--saving">
                            {t("source_manager.routing_saving")}
                        </span>
                    ) : null}
                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <RoutingModeStatus
                            mode={currentMode}
                            saving={saving}
                            onRestoreAuto={handleRestoreAuto}
                            scope="platform"
                        />
                    </div>
                </div>
            </header>

            {routingFailed ? (
                <div className="platform-routing--error">
                    {t("source_manager.routing_load_failed")}
                </div>
            ) : null}
            {error ? <div className="platform-routing--error">{error}</div> : null}

            {rows.length > 0 ? (
                <div className="platform-routing--split">
                    <aside
                        className="platform-routing--platform-column"
                        data-drag-tag={PLATFORM_DRAG_TAG}
                    >
                        {rows.map(renderCard)}
                    </aside>

                    <section className="platform-routing--detail-pane">
                        {activePlatform ? (
                            <PlatformSourcePanel
                                platform={activePlatform}
                                rows={sourceRows}
                                mode={sourceMode}
                                stat={selectedStat}
                                saving={saving}
                                pending={pending}
                                statsFailed={statsFailed}
                                toggling={toggling}
                                onToggleSource={handleToggleSource}
                                onRestoreAuto={handleSourceRestoreAuto}
                                onDropSource={handleDropSource}
                            />
                        ) : (
                            <div className="platform-routing--empty">
                                <p className="wj-t-subhead">
                                    {pending
                                        ? t("source_manager.routing_loading")
                                        : t("source_manager.platform_detail_empty_title")}
                                </p>
                                {pending ? null : (
                                    <p className="wj-t-caption">
                                        {t("source_manager.platform_detail_empty_hint")}
                                    </p>
                                )}
                            </div>
                        )}
                    </section>
                </div>
            ) : (
                <div className="platform-routing--empty">
                    <p className="wj-t-subhead">
                        {pending
                            ? t("source_manager.routing_loading")
                            : t("source_manager.routing_empty_title")}
                    </p>
                    {pending ? null : (
                        <p className="wj-t-caption">
                            {t("source_manager.routing_empty_hint")}
                        </p>
                    )}
                </div>
            )}
        </div>
    );
}
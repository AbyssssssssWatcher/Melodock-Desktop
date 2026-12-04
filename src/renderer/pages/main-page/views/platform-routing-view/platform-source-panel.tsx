/**
 * @file renderer/pages/main-page/views/platform-routing-view/platform-source-panel.tsx
 * @description
 * 「某平台下的音源脚本」面板（W1 从三级页抽出的可复用展示组件）。
 *
 * 使用方：
 * - 二级页（平台路由）右列：左侧选中平台后，右侧渲染本面板；
 * - 三级页（`/main/platform-routing/:platform` 深链）：全宽渲染**同一个**面板。
 *
 * ## 为什么抽出来
 *
 * 二级页右侧与三级页需要完全一致的「平台头 + 3 项统计 + 源排序状态 chip + 源卡片
 * （脚本名 / 版本 / 3 项统计 / 开关 / 拖动）」。复制一份必然漂移（改一处漏一处），
 * 所以这里只保留**渲染 + 拖拽手势**，所有取数 / 写盘回调由页面注入。
 *
 * ## 受控边界
 *
 * - 纯展示：不读 IPC、不读 store、不写配置；
 * - 拖动结束只把「重排后的 sourceId 顺序」回调给页面（`onDropSource`），
 *   由页面写成 `platformSource[platform].manualOrder` 并切 `manual`；
 * - UI V2 起排序区只有一个**状态 chip**（{@link RoutingModeStatus}）：
 *   自动 = 静态，手动 = 可点恢复自动（只改 mode，保留 manualOrder）。
 */

import { useRef, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import type { IStatSummary, RoutingMode } from "@shared/source-routing/rank";
import PlatformIcon from "@renderer/components/PlatformIcon";
import SvgAsset from "@renderer/components/SvgAsset";
import { startDrag } from "@renderer/components/DragReceiver";
import { getPlatformMeta } from "@/common/platform-meta";
import { avgLatencyText, successRateText } from "../source-manager-view/script-detail-model";
import RoutingModeStatus from "./routing-mode-status";
import { moveItem, SOURCE_DRAG_TAG, type IPlatformSourceRow } from "./routing-model";
import "./platform-routing.scss";

export interface IPlatformSourcePanelProps {
    /** 平台 key（wy / tx / kg ...） */
    platform: string;
    /** 该平台下的源卡片（已由 `buildPlatformSourceRows` 排好序） */
    rows: readonly IPlatformSourceRow[];
    /** 该平台内源的排序模式（`platformSource[platform].mode`） */
    mode: RoutingMode;
    /** 平台维度统计（best-source，与引擎平台摘要同口径） */
    stat: IStatSummary;
    /** 是否有写盘请求在进行中 */
    saving: boolean;
    /** 脚本列表是否仍在加载（空态文案用） */
    pending: boolean;
    /** 统计读取失败（面板头提示） */
    statsFailed: boolean;
    /** 正在切换开关的源（sourceId → true） */
    toggling: Record<string, boolean>;
    /** 源×平台开关 */
    onToggleSource: (row: IPlatformSourceRow, enabled: boolean) => void;
    /** 该平台内源的「恢复自动」（只改 mode，保留 manualOrder） */
    onRestoreAuto: () => void;
    /** 拖动结束后要写入的新顺序（sourceId 列表） */
    onDropSource: (nextOrder: string[]) => void;
}

export default function PlatformSourcePanel(props: IPlatformSourcePanelProps) {
    const {
        platform,
        rows,
        mode,
        stat,
        saving,
        pending,
        statsFailed,
        toggling,
        onToggleSource,
        onRestoreAuto,
        onDropSource,
    } = props;
    const { t } = useTranslation();

    /**
     * 是否真的发起过内部拖拽。
     *
     * `dataTransfer` 的 tag 已经能挡住其它拖拽源，这里再加一道「本次交互确实
     * 从本面板的卡片开始」的保险：外部程序（或浏览器默认拖拽）伪造同名 tag
     * 时不会误改用户配置。
     */
    const draggedRef = useRef(false);

    const meta = getPlatformMeta(platform);

    /**
     * 3 项运行统计（平台头与源卡片共用同一段渲染）。
     *
     * 口径：请求次数 / 成功率 / 平均延迟。**不再展示「成功次数」** —— 它与成功率
     * 信息重复，且平台头与源卡共用本函数，删一次即两处同时收敛。
     * 内部 `IStatSummary.successes` 保留（成功率计算依赖），只是不再出 UI。
     *
     * 成功 / 延迟的格式化必须复用 P6a 的 `successRateText` / `avgLatencyText`：
     * 样本不足时显示「样本不足」，不展示会误导的 0% / 0ms。
     */
    const renderMetrics = (summary: IStatSummary | undefined) => {
        const rate = successRateText(summary);
        const latency = avgLatencyText(summary);
        return (
            <div className="platform-routing--metrics">
                <div className="platform-routing--metric">
                    <span className="platform-routing--metric-label">
                        {t("source_manager.stat_requests")}
                    </span>
                    <span className="platform-routing--metric-value">
                        {summary?.requests ?? 0}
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

    /** 拖动落点：只计算顺序，写盘交给页面 */
    const handleDrop = (event: DragEvent, targetIndex: number) => {
        event.preventDefault();
        event.stopPropagation();
        const fromIndex = Number(event.dataTransfer.getData("itemIndex"));
        const tag = event.dataTransfer.getData("itemTag");
        const internal = draggedRef.current;
        draggedRef.current = false;
        if (!internal || tag !== SOURCE_DRAG_TAG || !Number.isInteger(fromIndex)) {
            return;
        }
        if (fromIndex === targetIndex) {
            return;
        }
        onDropSource(moveItem(rows.map((row) => row.sourceId), fromIndex, targetIndex));
    };

    const renderSourceCard = (row: IPlatformSourceRow, index: number) => {
        const busy = !!toggling[row.sourceId] || saving;

        return (
            <div
                className="platform-routing--card platform-routing--source-card"
                key={row.sourceId}
                data-source-id={row.sourceId}
                data-enabled={row.enabled}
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
                            draggable={!busy}
                            role="button"
                            tabIndex={-1}
                            title={t("source_manager.platform_detail_drag_hint")}
                            onDragStart={(event) => {
                                draggedRef.current = true;
                                startDrag(event, index, SOURCE_DRAG_TAG);
                            }}
                            onDragEnd={() => {
                                // 让 drop 先看到「本次是内部拖拽」，随后自动复位
                                window.setTimeout(() => {
                                    draggedRef.current = false;
                                }, 0);
                            }}
                        >
                            <SvgAsset iconName="list-bullet" size={16}></SvgAsset>
                        </span>
                    </span>

                    <span className="platform-routing--card-title">
                        <span className="platform-routing--card-name">
                            {row.scriptName}
                        </span>
                        <span className="platform-routing--card-sub">
                            {row.scriptVersion
                                ? row.scriptVersion
                                : t("source_manager.platform_detail_no_version")}
                        </span>
                    </span>

                    {row.enabled ? null : (
                        <span className="platform-routing--badge danger">
                            {t("source_manager.routing_disabled_badge")}
                        </span>
                    )}

                    <label
                        className="platform-routing-switch"
                        title={t("source_manager.platform_source_switch")}
                        data-source-id={row.sourceId}
                    >
                        <input
                            type="checkbox"
                            checked={row.enabled}
                            disabled={busy}
                            onChange={(event) =>
                                onToggleSource(row, event.target.checked)
                            }
                        />
                        <span className="platform-routing-switch--slider" />
                    </label>
                </div>

                {renderMetrics(row.stat)}
            </div>
        );
    };

    return (
        <div className="platform-routing--panel" data-platform={platform}>
            {/* 平台头：图标 + 名称 + 说明 + best-source 3 项统计 */}
            <section className="platform-routing--panel-head">
                <div className="platform-routing--panel-head-top">
                    <PlatformIcon platform={platform} size={26} />
                    <h2 className="platform-routing--panel-title">{meta.name}</h2>
                    {/* 源级排序状态：单一 chip 放面板头右侧 */}
                    <div style={{ marginLeft: "auto" }}>
                        <RoutingModeStatus
                            mode={mode}
                            saving={saving}
                            onRestoreAuto={onRestoreAuto}
                            scope="source"
                        />
                    </div>
                </div>
                <p className="platform-routing--panel-desc">
                    {t("source_manager.platform_detail_description")}
                </p>
                {renderMetrics(stat)}
            </section>

            {statsFailed ? (
                <div className="platform-routing--warn">
                    {t("source_manager.detail_stats_load_failed")}
                </div>
            ) : null}

            <h2 className="platform-routing--section-title platform-routing--sources-title">
                {t("source_manager.platform_detail_sources_title")}
            </h2>

            {rows.length > 0 ? (
                <div className="platform-routing--cards is-list" data-drag-tag={SOURCE_DRAG_TAG}>
                    {rows.map(renderSourceCard)}
                </div>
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
        </div>
    );
}
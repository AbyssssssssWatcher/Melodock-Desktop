/**
 * @file renderer/pages/main-page/views/platform-routing-view/platform-detail.tsx
 * @description
 * 平台路由三级页（`/main/platform-routing/:platform` 深链兼容入口）。
 *
 * W1 起主体**全宽复用** {@link PlatformSourcePanel}（二级页右列用的是同一个组件）：
 * - 平台头 / 4 项统计 / 源排序**状态 chip** / 源卡片（脚本名 + 版本 + 4 项统计 + 开关 + 拖动）
 *   全部由面板渲染，本页只保留深链数据加载、返回与页头；
 * - 拖动仍由面板计算新顺序，本页负责写 `platformSource[platform].manualOrder` 并切 `manual`。
 *
 * 二级页（`index.tsx`）与三级页共享同一份面板，避免两处渲染实现漂移。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { toast } from "react-toastify";
import { SourceRegistryClient, useScripts } from "@shared/source-registry/renderer";
import type { IStatSummary } from "@shared/source-routing/rank";
import PlatformIcon from "@renderer/components/PlatformIcon";
import { getPlatformMeta } from "@/common/platform-meta";
import { normalizeRoutePath } from "@renderer/core/navigation/page-levels";
import { navigateBack } from "@renderer/core/navigation/navigation-hierarchy";
import PlatformSourcePanel from "./platform-source-panel";
import {
    buildPlatformSourceRows,
    emptyStat,
    platformSourceSettingOf,
    splitRoutingStats,
    withPlatformSourceManualOrderAndManual,
    withPlatformSourceMode,
    type IPlatformSourceRow,
} from "./routing-model";
import "./platform-routing.scss";

export default function PlatformRoutingDetailView() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const location = useLocation();
    const params = useParams<{ platform?: string }>();
    const { scripts, pending, error, refresh } = useScripts();

    /** 路由参数（React Router v6 已解码一次，这里再兜一次，畸形转义不抛错） */
    const platform = useMemo(() => {
        const raw = params.platform ?? "";
        try {
            return decodeURIComponent(raw);
        } catch {
            return raw;
        }
    }, [params.platform]);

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

    /**
     * 最新路由快照（拖动 / 开关是异步回调，闭包里的 `routing` 可能落后一次渲染）。
     */
    const routingRef = useRef<ISource.ISourceRoutingConfig | null>(null);
    routingRef.current = routing;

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
    const rows = useMemo(
        () => buildPlatformSourceRows(platform, scripts, routing, stats),
        [platform, scripts, routing, stats],
    );
    const currentMode = useMemo(
        () => platformSourceSettingOf(routing, platform).mode,
        [routing, platform],
    );
    const platformStat = useMemo(
        () => (platform ? stats.byPlatform[platform] ?? emptyStat() : emptyStat()),
        [platform, stats],
    );

    /** 写整份路由配置（主进程归一化 + 立即生效，返回值回填） */
    const persistRouting = useCallback(
        async (next: ISource.ISourceRoutingConfig | null) => {
            if (!next) {
                return;
            }
            setSaving(true);
            try {
                const saved = await SourceRegistryClient.setRouting(next);
                setRouting(saved);
            } catch (e) {
                toast.warn(
                    t("source_manager.routing_save_failed", {
                        message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                    }),
                );
            } finally {
                setSaving(false);
            }
        },
        [t],
    );

    /** 该平台内源的「恢复自动」：只改 mode，保留 manualOrder（与二级页同口径） */
    const handleRestoreAuto = () => {
        if (saving) {
            return;
        }
        void persistRouting(
            withPlatformSourceMode(routingRef.current, platform, "auto_success"),
        );
    };

    /**
     * 源×平台开关：直接调 P3 的 `setSourceEnabled`（与 P6a 同一条 IPC）。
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

    /** 面板拖动结束：写入该平台内的手动顺序并切 manual（一次写盘） */
    const handleDropSource = (nextOrder: readonly string[]) => {
        if (saving || nextOrder.length === 0) {
            return;
        }
        void persistRouting(
            withPlatformSourceManualOrderAndManual(routingRef.current, platform, nextOrder),
        );
    };

    const meta = getPlatformMeta(platform);

    return (
        <div
            id="page-container"
            className="page-container platform-routing-container platform-detail-container"
        >
            <button
                className="platform-routing--back"
                onClick={() => navigateBack(routePath, navigate)}
            >
                <span aria-hidden="true">‹</span> {t("source_manager.platform_detail_back")}
            </button>

            <header className="platform-routing--header">
                <span className="platform-routing--eyebrow">
                    {t("source_manager.platform_detail_title")}
                </span>
                <div className="platform-routing--title-row">
                    <PlatformIcon platform={platform} size={26} />
                    <h1 className="wj-t-title2">{meta.name}</h1>
                </div>
                <p className="platform-routing--desc">
                    {t("source_manager.platform_detail_description")}
                </p>
            </header>

            {routingFailed ? (
                <div className="platform-routing--error">
                    {t("source_manager.routing_load_failed")}
                </div>
            ) : null}
            {error ? <div className="platform-routing--error">{error}</div> : null}

            <PlatformSourcePanel
                platform={platform}
                rows={rows}
                mode={currentMode}
                stat={platformStat}
                saving={saving}
                pending={pending}
                statsFailed={statsFailed}
                toggling={toggling}
                onToggleSource={handleToggleSource}
                onRestoreAuto={handleRestoreAuto}
                onDropSource={handleDropSource}
            />
        </div>
    );
}
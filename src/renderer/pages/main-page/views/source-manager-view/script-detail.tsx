/**
 * @file renderer/pages/main-page/views/source-manager-view/script-detail.tsx
 * @description
 * 音源二级页（`/main/source-manager/:scriptId`，P6a）。
 *
 * 数据结构（`docs/SOURCE-ROUTING-DESIGN.md` 图 A 的 B 节点）：
 * - 顶部：脚本名称 + 版本；
 * - 「声明能力」卡：该脚本各平台声明的音质档位（来自 `script.sources[].qualities`，只读）；
 * - 「运行统计」卡：每个平台一行，展示最近 100 次请求的请求数 / 成功数 / 成功率 / 平均延迟
 *   （来自 P2 的 `get-source-stats`），行尾开关直接调 `setSourceEnabled`；
 * - 底部：检查更新 / 删除脚本（复用 P5/P7 的同一批 IPC）。
 *
 * 统计 key 是 `source:<sourceId>@<platform>`，`sourceId = ${scriptId}::${sourceKey}`，
 * 所以按脚本聚合**不需要前缀扫描**，exact key 查询即可（见 `script-detail-model.ts`）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { toast } from "react-toastify";
import { useScripts, SourceRegistryClient } from "@shared/source-registry/renderer";
import type { IStatSummary } from "@shared/source-routing/rank";
import { getPlatformMeta } from "@/common/platform-meta";
import { shellUtil } from "@shared/utils/renderer";
import { normalizeRoutePath } from "@renderer/core/navigation/page-levels";
import { navigateBack } from "@renderer/core/navigation/navigation-hierarchy";
import {
    avgLatencyText,
    buildScriptDetailRows,
    successRateText,
    type IScriptDetailRow,
} from "./script-detail-model";
import "./script-detail.scss";

/** 原生音质档位 → i18n key（不认识的档位原样显示） */
const QUALITY_LABEL_KEYS: Record<string, string> = {
    "128k": "source_manager.quality_128k",
    "192k": "source_manager.quality_192k",
    "320k": "source_manager.quality_320k",
    flac: "source_manager.quality_flac",
    flac24bit: "source_manager.quality_flac24bit",
    hires: "source_manager.quality_hires",
    atmos: "source_manager.quality_atmos",
    atmos_plus: "source_manager.quality_atmos_plus",
    master: "source_manager.quality_master",
    jymaster: "source_manager.quality_jymaster",
};

export default function SourceScriptDetailView() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const location = useLocation();
    const params = useParams<{ scriptId?: string }>();
    const { scripts, pending, error, refresh } = useScripts();

    /** 当前路由键：删除后返回一级页时复用层级模型（不会丢一级页滚动位置） */
    const routePath = useMemo(
        () => normalizeRoutePath(location.pathname, location.search),
        [location.pathname, location.search],
    );

    /**
     * 路由参数：React Router v6 已解码一次，这里再做一次安全解码兜底。
     * scriptId 可能是文件名 / hash（不含特殊字符），两种形态都匹配一下，避免深链打不开。
     */
    const decodedScriptId = useMemo(() => {
        const raw = params.scriptId ?? "";
        try {
            return decodeURIComponent(raw);
        } catch {
            return raw;
        }
    }, [params.scriptId]);

    const script = useMemo(
        () =>
            scripts.find(
                (item) => item.scriptId === params.scriptId || item.scriptId === decodedScriptId,
            ),
        [scripts, params.scriptId, decodedScriptId],
    );

    /** P2 统计（key = `source:..@..` / `platform:..`） */
    const [stats, setStats] = useState<Record<string, IStatSummary>>({});
    const [statsFailed, setStatsFailed] = useState(false);

    const refreshStats = useCallback(async () => {
        try {
            const next = await SourceRegistryClient.getSourceStats();
            setStats(next && typeof next === "object" ? next : {});
            setStatsFailed(false);
        } catch {
            setStats({});
            setStatsFailed(true);
        }
    }, []);

    useEffect(() => {
        void refreshStats();
    }, [refreshStats]);

    /** 每平台一行的展示模型 */
    const rows = useMemo(
        () => (script ? buildScriptDetailRows(script.sources ?? [], stats) : []),
        [script, stats],
    );

    /** 正在切换开关的行（按平台 key） */
    const [togglingRows, setTogglingRows] = useState<Record<string, boolean>>({});
    const [checking, setChecking] = useState(false);
    const [deleting, setDeleting] = useState(false);

    /** 返回音源管理（层级返回，会恢复一级页滚动位置） */
    const handleBack = () => {
        navigateBack(routePath, navigate);
    };

    /**
     * 行尾开关：一个平台可能对应多个源（当前实际是 1:1），
     * 关闭时把该组所有源一起关掉，保证「不再向该脚本请求该平台」。
     * 主进程写入后立即生效（P3/P4 已在 `setSourceEnabled` 里推给运行时），
     * UI 通过 `refresh()` 重新读 `script.sources[].enabled`。
     */
    const handleTogglePlatform = async (row: IScriptDetailRow, enabled: boolean) => {
        if (togglingRows[row.platform]) {
            return;
        }
        setTogglingRows((prev) => ({ ...prev, [row.platform]: true }));
        try {
            await Promise.all(
                row.sourceIds.map((sourceId) =>
                    SourceRegistryClient.setSourceEnabled(sourceId, enabled),
                ),
            );
            await refresh();
        } catch (e) {
            toast.warn(
                t("source_manager.toggle_failed", {
                    message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                }),
            );
        } finally {
            setTogglingRows((prev) => {
                const next = { ...prev };
                delete next[row.platform];
                return next;
            });
        }
    };

    /**
     * 检查更新：与 P5 单个脚本「检查更新」同一套主进程逻辑（P7），
     * 唯一差别是本页在更新成功后重新拉一次 script（名称 / 版本 / 源可能变化）。
     */
    const handleCheckUpdate = async () => {
        if (!script || checking) {
            return;
        }
        const target = script.updateUrl;
        if (!target) {
            toast.info(t("source_manager.update_no_url"));
            return;
        }
        setChecking(true);
        try {
            const outcome = await SourceRegistryClient.updateFromGitHub(script.scriptId);

            // 非常规链接 / 无 Release / 多 .js / 限流 / 网络失败 → 回退浏览器
            if (outcome.status === "fallback") {
                shellUtil.openExternal(target);
                toast.info(
                    t("source_manager.update_fallback_opened", { message: outcome.message }),
                );
                return;
            }

            // 已确认可更新但落盘/注册失败（程序错误，不再打开浏览器）
            if (outcome.status === "error") {
                toast.error(
                    t("source_manager.update_failed", { message: outcome.message }),
                );
                return;
            }

            if (!outcome.updateAvailable) {
                toast.success(t("source_manager.update_latest"));
                return;
            }

            if (outcome.applyResult && outcome.applyResult.state === "error") {
                toast.warn(
                    t("source_manager.update_loaded_error", {
                        message:
                            outcome.applyResult.errorMessage ??
                            t("source_manager.update_syntax_error"),
                    }),
                );
                await refresh();
                return;
            }

            const versionText = outcome.version ? outcome.version.replace(/^v/i, "") : "";
            toast.success(
                versionText
                    ? t("source_manager.update_done", { version: versionText })
                    : t("source_manager.update_done_plain"),
            );
            await refresh();
            await refreshStats();
        } catch (e) {
            toast.error(
                t("source_manager.update_check_failed", {
                    message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                }),
            );
        } finally {
            setChecking(false);
        }
    };

    /** 删除脚本：成功后走层级返回（回到音源管理，并恢复一级页滚动位置） */
    const handleDelete = async () => {
        if (!script || deleting) {
            return;
        }
        const confirmed = window.confirm(
            t("source_manager.confirm_uninstall", { name: script.name }),
        );
        if (!confirmed) {
            return;
        }
        setDeleting(true);
        try {
            await SourceRegistryClient.uninstallScript(script.scriptId);
            toast.success(t("source_manager.uninstalled"));
            handleBack();
        } catch (e) {
            toast.warn(
                t("source_manager.uninstall_failed", {
                    message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                }),
            );
            setDeleting(false);
        }
    };

    /** 档位展示名（未知档位原样输出） */
    const qualityLabel = (quality: string): string => {
        const key = QUALITY_LABEL_KEYS[quality];
        return key ? t(key) : quality;
    };

    /**
     * 脚本还没加载出来（或已被删除）时的两态：
     * - `pending`：显示加载；
     * - 否则显示「不存在」+ 返回按钮（深链 / 删除后刷新都会到这里）。
     */
    if (!script) {
        return (
            <div id="page-container" className="page-container script-detail-container">
                <button className="script-detail--back" onClick={handleBack}>
                    <span aria-hidden="true">‹</span> {t("source_manager.detail_back")}
                </button>
                {pending ? (
                    <div className="script-detail--empty">{t("source_manager.loading")}</div>
                ) : (
                    <div className="script-detail--empty">
                        <p className="wj-t-subhead">{t("source_manager.detail_not_found")}</p>
                        {error ? <p className="wj-t-caption">{error}</p> : null}
                        <button className="script-detail--btn" onClick={handleBack}>
                            {t("source_manager.detail_back")}
                        </button>
                    </div>
                )}
            </div>
        );
    }

    const isError = script.state === "error";

    return (
        <div id="page-container" className="page-container script-detail-container">
            <button className="script-detail--back" onClick={handleBack}>
                <span aria-hidden="true">‹</span> {t("source_manager.detail_back")}
            </button>

            <header className="script-detail--header">
                <span className="script-detail--eyebrow">
                    {t("source_manager.detail_title")}
                </span>
                <div className="script-detail--title-row">
                    <h1 className="wj-t-title2">{script.name}</h1>
                    {script.version ? (
                        <span className="script-detail--version">{script.version}</span>
                    ) : null}
                    {isError ? (
                        <span className="script-detail--badge danger">
                            {t("source_manager.card_load_failed")}
                        </span>
                    ) : null}
                </div>
            </header>

            {error ? <div className="script-detail--error">{error}</div> : null}

            {/* 声明能力（只读）：平台 + 音质档位 */}
            <section className="script-detail--card">
                <h2 className="script-detail--section-title">
                    {t("source_manager.detail_declared")}
                </h2>
                {rows.length > 0 ? (
                    <div className="script-detail--declared">
                        {rows.map((row) => (
                            <span className="script-detail--declared-chip" key={row.platform}>
                                <b>{getPlatformMeta(row.platform).name}</b>
                                <span className="script-detail--declared-qualities">
                                    {row.qualities.length > 0
                                        ? row.qualities.map(qualityLabel).join(" / ")
                                        : "—"}
                                </span>
                            </span>
                        ))}
                    </div>
                ) : (
                    <p className="script-detail--note">
                        {t("source_manager.detail_no_sources")}
                    </p>
                )}
            </section>

            {/* 每平台一行：最近 100 次请求统计 + 源×平台开关 */}
            <section className="script-detail--card">
                <div className="script-detail--section-head">
                    <h2 className="script-detail--section-title">
                        {t("source_manager.detail_stats_title")}
                    </h2>
                    {statsFailed ? (
                        <span className="script-detail--warn">
                            {t("source_manager.detail_stats_load_failed")}
                        </span>
                    ) : null}
                </div>
                <p className="script-detail--note">{t("source_manager.detail_stats_note")}</p>

                <div className="script-detail--rows">
                    {rows.map((row) => {
                        const rate = successRateText(row.stat);
                        const latency = avgLatencyText(row.stat);
                        const toggling = !!togglingRows[row.platform];
                        return (
                            <div
                                className="script-detail--row"
                                key={row.platform}
                                data-enabled={row.enabled}
                            >
                                <div className="script-detail--row-platform">
                                    <span className="script-detail--row-name">
                                        {getPlatformMeta(row.platform).name}
                                    </span>
                                    <span className="script-detail--row-qualities">
                                        {row.qualities.length > 0
                                            ? row.qualities.map(qualityLabel).join(" / ")
                                            : "—"}
                                    </span>
                                </div>

                                <div className="script-detail--metrics">
                                    <div className="script-detail--metric">
                                        <span className="script-detail--metric-label">
                                            {t("source_manager.stat_requests")}
                                        </span>
                                        <span className="script-detail--metric-value">
                                            {row.stat.requests}
                                        </span>
                                    </div>
                                    <div className="script-detail--metric">
                                        <span className="script-detail--metric-label">
                                            {t("source_manager.stat_success_rate")}
                                        </span>
                                        <span
                                            className={
                                                rate
                                                    ? "script-detail--metric-value"
                                                    : "script-detail--metric-value is-insufficient"
                                            }
                                        >
                                            {rate ?? t("source_manager.stat_insufficient")}
                                        </span>
                                    </div>
                                    <div className="script-detail--metric">
                                        <span className="script-detail--metric-label">
                                            {t("source_manager.stat_avg_latency")}
                                        </span>
                                        <span
                                            className={
                                                latency
                                                    ? "script-detail--metric-value"
                                                    : "script-detail--metric-value is-insufficient"
                                            }
                                        >
                                            {latency ?? t("source_manager.stat_insufficient")}
                                        </span>
                                    </div>
                                </div>

                                <label
                                    className="script-detail-switch"
                                    title={t("source_manager.detail_platform_switch")}
                                >
                                    <input
                                        type="checkbox"
                                        checked={row.enabled}
                                        disabled={toggling}
                                        onChange={(event) =>
                                            handleTogglePlatform(row, event.target.checked)
                                        }
                                    />
                                    <span className="script-detail-switch--slider" />
                                </label>
                            </div>
                        );
                    })}
                </div>
            </section>

            {/* 底部操作：检查更新 / 删除脚本 */}
            <footer className="script-detail--card script-detail--footer">
                <button
                    className="script-detail--btn"
                    onClick={handleCheckUpdate}
                    disabled={checking || deleting}
                >
                    {checking
                        ? t("source_manager.card_checking")
                        : t("source_manager.card_check_update")}
                </button>
                <button
                    className="script-detail--btn danger"
                    onClick={handleDelete}
                    disabled={checking || deleting}
                >
                    {t("source_manager.card_uninstall")}
                </button>
            </footer>
        </div>
    );
}
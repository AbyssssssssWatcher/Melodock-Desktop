import { useMemo, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { useScripts, useAllSources, SourceRegistryClient } from "@shared/source-registry/renderer";
import type { IGitHubUpdateOutcome } from "@shared/source-registry/renderer";
import { runSerialUpdates } from "@shared/source-registry/main/github-update";
import type { IBatchImportItem, IBatchImportSummary } from "@shared/source-registry/main/index";
import { dialogUtil, shellUtil } from "@shared/utils/renderer";
import { showModal } from "@/renderer/components/Modal";
import "./index.scss";

/** 从绝对路径取文件名（跨平台） */
function fileBaseName(filePath: string): string {
    return String(filePath ?? "").split(/[\\/]/).pop() || filePath;
}

/** 空的批量汇总 */
function emptyBatchSummary(): IBatchImportSummary {
    return { total: 0, succeeded: 0, duplicated: 0, failed: 0, replaced: 0, keptNewer: 0, items: [] };
}

/** 把一段批量结果并入累计汇总（含 zip 解压统计） */
function mergeBatchSummary(target: IBatchImportSummary, part: IBatchImportSummary): void {
    target.total += part.total;
    target.succeeded += part.succeeded;
    target.duplicated += part.duplicated;
    target.failed += part.failed;
    target.replaced += part.replaced ?? 0;
    target.keptNewer += part.keptNewer ?? 0;
    target.items.push(...part.items);
    if (part.extract) {
        const prev = target.extract ?? {
            rejectedUnsafe: [],
            skippedByExtension: 0,
            rejectedOversize: [],
            directories: 0,
        };
        target.extract = {
            rejectedUnsafe: [...prev.rejectedUnsafe, ...part.extract.rejectedUnsafe],
            skippedByExtension: prev.skippedByExtension + part.extract.skippedByExtension,
            rejectedOversize: [...prev.rejectedOversize, ...part.extract.rejectedOversize],
            directories: prev.directories + part.extract.directories,
        };
    }
    if (part.folder) {
        const prev = target.folder ?? {
            root: part.folder.root,
            scanned: 0,
            skippedNonSource: 0,
            truncated: false,
            depthLimited: false,
            unreadableDirs: [],
        };
        target.folder = {
            root: prev.root || part.folder.root,
            scanned: prev.scanned + part.folder.scanned,
            skippedNonSource: prev.skippedNonSource + part.folder.skippedNonSource,
            truncated: prev.truncated || part.folder.truncated,
            depthLimited: prev.depthLimited || part.folder.depthLimited,
            unreadableDirs: [...prev.unreadableDirs, ...part.folder.unreadableDirs],
        };
    }
}

/**
 * 音源管理一级页（P5 改版）。
 *
 * 页面结构（`docs/SOURCE-ROUTING-DESIGN.md` 图 A）：
 * - 左上角页面标题；
 * - 「管理按钮卡片」承载 5 个管理动作（导入文件 / 平台路由 / 导入文件夹 / 导入链接 / 检查全部更新）；
 * - 卡片容器**内部**滚动、两列网格；卡片只保留脚本名称 + 版本与操作按钮。
 *
 * 注意：本页不提供「上移 / 下移」入口。`scriptMeta.order` 仍由主进程维护，
 * 继续用于卡片稳定排序（列表顺序即 `useScripts()` 返回的顺序）。
 */
export default function SourceManagerView() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const { scripts, pending, error, refresh } = useScripts();
    const { sources, refresh: refreshSources } = useAllSources();

    /** 正在导入中（防重复点击） */
    const [installing, setInstalling] = useState(false);

    /** 批量导入进度（active=true 时显示进度条） */
    const [batchProgress, setBatchProgress] = useState<{
        active: boolean;
        total: number;
        done: number;
        current: string;
    }>({ active: false, total: 0, done: 0, current: "" });

    /** 最近一次批量导入的结果（用于结果汇总面板） */
    const [batchResult, setBatchResult] = useState<IBatchImportSummary | null>(null);

    /** 按 scriptId 把源分组（脚本级启用开关要逐个源写） */
    const sourcesByScript = useMemo(() => {
        const map = new Map<string, ISource.IScriptSource[]>();
        for (const source of sources) {
            const list = map.get(source.scriptId) ?? [];
            list.push(source);
            map.set(source.scriptId, list);
        }
        return map;
    }, [sources]);

    /** 统一刷新 */
    const refreshAll = async () => {
        await refresh();
        await refreshSources();
    };

    /** 正在检查更新的 scriptId 集合（按钮 loading 态） */
    const [checking, setChecking] = useState<Record<string, boolean>>({});

    /** 单个脚本一次更新的结果分类（供批量统计） */
    type UpdateRunOutcome = "updated" | "latest" | "fallback" | "error";

    /**
     * 对单个脚本执行一次「检查 + 自动更新」。
     *
     * 单个「检查更新」与「检查全部更新」共用本函数，唯一差别是回退策略：
     * - 单个：`openBrowserOnFallback=true`，回退时立即打开浏览器并提示原因；
     * - 批量：`openBrowserOnFallback=false`，把回退计入汇总，避免一次弹出大量浏览器标签。
     *
     * 真正的「识别 + 调 GitHub API + 下载 + 校验 + 覆盖」都在主进程
     * （`SourceRegistryClient.updateFromGitHub`）里完成，渲染层只负责交互与提示。
     */
    const runUpdateForScript = async (
        script: ISource.IScript,
        options: { openBrowserOnFallback: boolean; silent: boolean },
    ): Promise<UpdateRunOutcome> => {
        const target = script.updateUrl;
        if (!target) {
            if (!options.silent) {
                toast.info(t("source_manager.update_no_url"));
            }
            return "error";
        }

        let outcome: IGitHubUpdateOutcome;
        try {
            outcome = await SourceRegistryClient.updateFromGitHub(script.scriptId);
        } catch (error) {
            if (!options.silent) {
                toast.error(
                    t("source_manager.update_check_failed", {
                        message: (error as Error).message,
                    }),
                );
            }
            return "error";
        }

        // 非常规链接 / 无 Release / 多 .js / 限流 / 网络失败 → 回退浏览器
        if (outcome.status === "fallback") {
            if (options.openBrowserOnFallback) {
                shellUtil.openExternal(target);
                toast.info(
                    t("source_manager.update_fallback_opened", { message: outcome.message }),
                );
            }
            return "fallback";
        }

        // 已确认可更新但落盘/注册失败（属于程序错误，不再打开浏览器）
        if (outcome.status === "error") {
            if (!options.silent) {
                toast.error(
                    t("source_manager.update_failed", { message: outcome.message }),
                );
            }
            return "error";
        }

        if (!outcome.updateAvailable) {
            if (!options.silent) {
                toast.success(t("source_manager.update_latest"));
            }
            return "latest";
        }

        if (outcome.applyResult && outcome.applyResult.state === "error") {
            if (!options.silent) {
                toast.warn(
                    t("source_manager.update_loaded_error", {
                        message:
                            outcome.applyResult.errorMessage ??
                            t("source_manager.update_syntax_error"),
                    }),
                );
            }
            return "error";
        }

        if (!options.silent) {
            const versionText = outcome.version ? outcome.version.replace(/^v/i, "") : "";
            toast.success(
                versionText
                    ? t("source_manager.update_done", { version: versionText })
                    : t("source_manager.update_done_plain"),
            );
        }
        return "updated";
    };

    /** 检查单个脚本是否有新版本，并在是 GitHub 仓库时直接自动更新 */
    const checkUpdate = async (script: ISource.IScript) => {
        if (checking[script.scriptId]) {
            return;
        }
        setChecking((prev) => ({ ...prev, [script.scriptId]: true }));
        try {
            const result = await runUpdateForScript(script, {
                openBrowserOnFallback: true,
                silent: false,
            });
            if (result === "updated") {
                await refreshAll();
            }
        } finally {
            setChecking((prev) => {
                const next = { ...prev };
                delete next[script.scriptId];
                return next;
            });
        }
    };

    /**
     * 一键检查全部更新：**严格串行**（避免并发打爆 GitHub 限流），并用一条 toast 显示进度。
     *
     * 批量模式下不做「回退即打开浏览器」（否则会一次弹出多个标签页），
     * 而是在结束时的汇总里告知「N 个需手动更新」，用户可再逐条点「检查更新」打开。
     */
    const checkAllUpdates = async () => {
        const targets = scripts.filter((script) => !!script.updateUrl);
        if (!targets.length) {
            toast.info(t("source_manager.check_all_none"));
            return;
        }

        const toastId = "source-manager-check-all";
        let updated = 0;
        let latest = 0;
        let fallback = 0;
        let failed = 0;

        toast.loading(t("source_manager.check_all_start", { total: targets.length }), { toastId });
        try {
            await runSerialUpdates(
                targets,
                async (script, index) => {
                    toast.update(toastId, {
                        render: t("source_manager.check_all_progress", {
                            current: index + 1,
                            total: targets.length,
                            name: script.name,
                        }),
                        isLoading: true,
                    });
                    const result = await runUpdateForScript(script, {
                        openBrowserOnFallback: false,
                        silent: true,
                    });
                    if (result === "updated") {
                        updated++;
                    } else if (result === "latest") {
                        latest++;
                    } else if (result === "fallback") {
                        fallback++;
                    } else {
                        failed++;
                    }
                },
                // 每两个脚本之间留 300ms，对 GitHub 的二级限流更友好
                { delayMs: 300 },
            );
        } finally {
            const parts = [t("source_manager.check_all_updated", { count: updated })];
            if (latest) {
                parts.push(t("source_manager.check_all_latest", { count: latest }));
            }
            if (fallback) {
                parts.push(t("source_manager.check_all_fallback", { count: fallback }));
            }
            if (failed) {
                parts.push(t("source_manager.check_all_failed", { count: failed }));
            }
            toast.update(toastId, {
                render: t("source_manager.check_all_done", { summary: parts.join(" · ") }),
                type: updated || latest ? "success" : "info",
                isLoading: false,
                autoClose: 5000,
            });
            if (updated) {
                await refreshAll();
            }
        }
    };

    /** 启用 / 停用整个脚本（停用 = 它下面所有源都不可用） */
    const toggleScript = async (script: ISource.IScript, enabled: boolean) => {
        const list = sourcesByScript.get(script.scriptId) ?? [];
        if (!list.length) {
            return;
        }
        await Promise.all(
            list.map((source) =>
                SourceRegistryClient.setSourceEnabled(source.sourceId, enabled),
            ),
        );
        await refreshAll();
    };

    /**
     * 收尾：退出进度态、展示汇总、按结果弹 toast。
     *
     * 文件 / 压缩包 / 文件夹三个入口共用，避免三处提示口径漂移。
     *
     * @param aggregate 累计汇总
     */
    const finishBatchImport = async (aggregate: IBatchImportSummary) => {
        setInstalling(false);
        setBatchProgress({ active: false, total: 0, done: 0, current: "" });
        setBatchResult(aggregate);

        // W6：同名替换 / 保留旧版只在计数 > 0 时拼接，避免正常导入被多余文案干扰
        const extraParts: string[] = [];
        if (aggregate.replaced > 0) {
            extraParts.push(
                t("source_manager.import_done_replaced", { count: aggregate.replaced }),
            );
        }
        if (aggregate.keptNewer > 0) {
            extraParts.push(
                t("source_manager.import_done_kept_newer", { count: aggregate.keptNewer }),
            );
        }
        const extra = extraParts.length > 0 ? `，${extraParts.join("，")}` : "";

        if (aggregate.failed > 0) {
            toast.warn(
                t("source_manager.import_done_warn", {
                    succeeded: aggregate.succeeded,
                    duplicated: aggregate.duplicated,
                    failed: aggregate.failed,
                }) + extra,
            );
        } else if (aggregate.succeeded > 0 || aggregate.duplicated > 0) {
            toast.success(
                t("source_manager.import_done_ok", {
                    succeeded: aggregate.succeeded,
                    duplicated: aggregate.duplicated,
                }) + extra,
            );
        } else if (aggregate.keptNewer > 0) {
            toast.warn(
                t("source_manager.import_done_kept_newer", { count: aggregate.keptNewer }),
            );
        } else {
            toast.info(t("source_manager.import_none"));
        }
    };

    /**
     * 批量导入编排：把选中的文件分成「普通脚本文件」与「zip 压缩包」两批。
     *
     * - 普通文件逐个调用 `installFromFiles([单个])`，好让进度条能一个一个往前走；
     * - zip 一次调用 `installFromZip`（解压 + 逐个导入在主进程内完成）；
     * - 单条失败不影响后续，最后统一刷新 + 展示汇总。
     */
    const runImport = async (filePaths: string[]) => {
        if (!filePaths.length) {
            return;
        }
        const zipPaths = filePaths.filter((p) => /\.zip$/i.test(p));
        const loosePaths = filePaths.filter((p) => !/\.zip$/i.test(p));

        setInstalling(true);
        setBatchResult(null);
        setBatchProgress({ active: true, total: filePaths.length, done: 0, current: "" });
        const aggregate = emptyBatchSummary();
        try {
            for (const filePath of loosePaths) {
                setBatchProgress((prev) => ({ ...prev, current: fileBaseName(filePath) }));
                try {
                    const summary = await SourceRegistryClient.installFromFiles([filePath]);
                    mergeBatchSummary(aggregate, summary);
                } catch (e) {
                    mergeBatchSummary(aggregate, {
                        total: 1,
                        succeeded: 0,
                        duplicated: 0,
                        failed: 1,
                        replaced: 0,
                        keptNewer: 0,
                        items: [
                            {
                                name: fileBaseName(filePath),
                                ok: false,
                                duplicated: false,
                                state: "error",
                                errorMessage: (e as Error)?.message ?? t("source_manager.unknown_error"),
                            },
                        ],
                    });
                }
                setBatchProgress((prev) => ({ ...prev, done: prev.done + 1 }));
            }

            for (const zipPath of zipPaths) {
                setBatchProgress((prev) => ({
                    ...prev,
                    current: t("source_manager.progress_zip", { name: fileBaseName(zipPath) }),
                }));
                try {
                    const summary = await SourceRegistryClient.installFromZip(zipPath);
                    mergeBatchSummary(aggregate, summary);
                } catch (e) {
                    mergeBatchSummary(aggregate, {
                        total: 1,
                        succeeded: 0,
                        duplicated: 0,
                        failed: 1,
                        replaced: 0,
                        keptNewer: 0,
                        items: [
                            {
                                name: fileBaseName(zipPath),
                                ok: false,
                                duplicated: false,
                                state: "error",
                                errorMessage:
                                    (e as Error)?.message ?? t("source_manager.zip_extract_failed"),
                            },
                        ],
                    });
                }
                setBatchProgress((prev) => ({ ...prev, done: prev.done + 1 }));
            }

            await refreshAll();
        } finally {
            await finishBatchImport(aggregate);
        }
    };

    /**
     * 从文件夹一次性导入：主进程递归扫 `.js` / `.json` 后逐个入库。
     *
     * 单个脚本失败不影响后续（主进程汇总里带 `failed`），这里只负责展示。
     *
     * @param folderPath 文件夹绝对路径
     */
    const runImportFolder = async (folderPath: string) => {
        setInstalling(true);
        setBatchResult(null);
        setBatchProgress({
            active: true,
            total: 1,
            done: 0,
            current: t("source_manager.progress_folder", { name: fileBaseName(folderPath) }),
        });
        const aggregate = emptyBatchSummary();
        try {
            const summary = await SourceRegistryClient.installFromFolder(folderPath);
            mergeBatchSummary(aggregate, summary);
            await refreshAll();
        } catch (e) {
            mergeBatchSummary(aggregate, {
                total: 1,
                succeeded: 0,
                duplicated: 0,
                failed: 1,
                replaced: 0,
                keptNewer: 0,
                items: [
                    {
                        name: fileBaseName(folderPath),
                        ok: false,
                        duplicated: false,
                        state: "error",
                        errorMessage:
                            (e as Error)?.message ?? t("source_manager.folder_import_failed"),
                    },
                ],
            });
        } finally {
            await finishBatchImport(aggregate);
        }
    };

    /** 从本地文件 / 压缩包导入（支持一次多选 + zip） */
    const handleImportFile = async () => {
        if (installing) {
            return;
        }
        try {
            const result = await dialogUtil.showOpenDialog({
                title: t("source_manager.dialog_file_title"),
                buttonLabel: t("source_manager.dialog_file_button"),
                properties: ["openFile", "multiSelections"],
                filters: [
                    {
                        extensions: ["js", "json", "zip"],
                        name: t("source_manager.filter_bundle"),
                    },
                    { extensions: ["js"], name: t("source_manager.filter_lx") },
                    { extensions: ["json"], name: t("source_manager.filter_json") },
                    { extensions: ["zip"], name: t("source_manager.filter_zip") },
                ],
            });
            if (result.canceled || !result.filePaths?.length) {
                return;
            }
            await runImport(result.filePaths);
        } catch (e) {
            toast.warn(
                t("source_manager.import_failed", {
                    message: (e as Error)?.message ?? t("source_manager.invalid_script"),
                }),
            );
        }
    };

    /** 选择一个文件夹，递归导入其中的 .js / .json 音源脚本 */
    const handleImportFolder = async () => {
        if (installing) {
            return;
        }
        try {
            const result = await dialogUtil.showOpenDialog({
                title: t("source_manager.dialog_folder_title"),
                buttonLabel: t("source_manager.dialog_folder_button"),
                properties: ["openDirectory"],
            });
            const folderPath = result.filePaths?.[0];
            if (result.canceled || !folderPath) {
                return;
            }
            await runImportFolder(folderPath);
        } catch (e) {
            toast.warn(
                t("source_manager.import_failed", {
                    message: (e as Error)?.message ?? t("source_manager.folder_unreadable"),
                }),
            );
        }
    };

    /** 从链接导入 */
    const handleImportUrl = () => {
        showModal("SimpleInputWithState", {
            title: t("source_manager.dialog_url_title"),
            placeholder: t("source_manager.dialog_url_placeholder"),
            maxLength: 2048,
            onOk: async (value: string) => {
                const url = String(value ?? "").trim();
                if (!/^https?:\/\//i.test(url)) {
                    toast.warn(t("source_manager.url_invalid"));
                    return;
                }
                try {
                    setInstalling(true);
                    const installResult = await SourceRegistryClient.installFromUrl(url);
                    if (installResult.duplicated) {
                        toast.info(t("source_manager.import_duplicated"));
                    } else if (installResult.keptExistingOnError) {
                        // W6：新脚本跑不起来，已回滚并保留能用的旧版
                        toast.warn(t("source_manager.import_kept_existing_on_error"));
                    } else if (installResult.keptNewer) {
                        toast.warn(
                            t("source_manager.import_kept_newer", {
                                version: installResult.keptNewer.version ?? "",
                            }),
                        );
                    } else if (installResult.replaced && installResult.replaced.length > 0) {
                        toast.info(
                            t("source_manager.import_replaced_same_name", {
                                version: installResult.replaced[0].version ?? "",
                            }),
                        );
                    } else if (installResult.state === "error") {
                        toast.warn(
                            t("source_manager.import_failed", {
                                message:
                                    installResult.errorMessage ??
                                    t("source_manager.invalid_script"),
                            }),
                        );
                    } else {
                        toast.success(t("source_manager.import_success"));
                    }
                    await refreshAll();
                } catch (e) {
                    toast.warn(
                        t("source_manager.import_failed", {
                            message: (e as Error)?.message ?? t("source_manager.download_failed"),
                        }),
                    );
                } finally {
                    setInstalling(false);
                }
            },
        });
    };

    /** 卸载脚本 */
    const handleUninstall = async (script: ISource.IScript) => {
        const confirmed = window.confirm(
            t("source_manager.confirm_uninstall", { name: script.name }),
        );
        if (!confirmed) {
            return;
        }
        try {
            await SourceRegistryClient.uninstallScript(script.scriptId);
            toast.success(t("source_manager.uninstalled"));
            await refreshAll();
        } catch (e) {
            toast.warn(
                t("source_manager.uninstall_failed", {
                    message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                }),
            );
        }
    };

    /** 切换脚本整体启用状态（逐个源写入） */
    const handleToggleScript = async (script: ISource.IScript, enabled: boolean) => {
        try {
            await toggleScript(script, enabled);
        } catch (e) {
            toast.warn(
                t("source_manager.toggle_failed", {
                    message: (e as Error)?.message ?? t("source_manager.unknown_error"),
                }),
            );
        }
    };

    /** 打开音源二级页（脚本详情） */
    const openScriptDetail = (script: ISource.IScript) => {
        navigate(`/main/source-manager/${encodeURIComponent(script.scriptId)}`);
    };

    /** 进入平台路由二级页 */
    const openPlatformRouting = () => {
        navigate("/main/platform-routing");
    };

    /** 卡片内的按钮 / 开关不触发「打开详情」 */
    const stopCardClick = (event: MouseEvent<HTMLElement>) => {
        event.stopPropagation();
    };

    /** 卡片整块可点：键盘 Enter / Space 等价于点击（只认卡片自身，避免吞掉内部按钮的键盘操作） */
    const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>, script: ISource.IScript) => {
        if (event.target !== event.currentTarget) {
            return;
        }
        if (event.key !== "Enter" && event.key !== " ") {
            return;
        }
        event.preventDefault();
        openScriptDetail(script);
    };

    return (
        <div id="page-container" className="source-manager-container">
            <header className="source-manager--header">
                <h1 className="wj-t-title2">{t("source_manager.title")}</h1>
                <p className="source-manager--desc">{t("source_manager.description")}</p>
            </header>

            {/* 管理按钮卡片：导入文件 / 平台路由 / 导入文件夹 / 导入链接 / 检查全部更新（共 5 个） */}
            <section
                className="source-manager--actions-card"
                aria-label={t("source_manager.actions_title")}
            >
                <div className="source-manager--actions">
                    <button
                        className="source-manager--btn primary"
                        onClick={handleImportFile}
                        disabled={installing}
                    >
                        {installing
                            ? t("source_manager.actions_importing")
                            : t("source_manager.actions_import_file")}
                    </button>
                    <button
                        className="source-manager--btn is-highlight"
                        onClick={openPlatformRouting}
                    >
                        {t("source_manager.actions_platform_routing")}
                    </button>
                    <button
                        className="source-manager--btn"
                        onClick={handleImportFolder}
                        disabled={installing}
                    >
                        {t("source_manager.actions_import_folder")}
                    </button>
                    <button
                        className="source-manager--btn"
                        onClick={handleImportUrl}
                        disabled={installing}
                    >
                        {t("source_manager.actions_import_url")}
                    </button>
                    <button
                        className="source-manager--btn"
                        onClick={checkAllUpdates}
                        disabled={installing || scripts.length === 0}
                    >
                        {t("source_manager.actions_check_all")}
                    </button>
                </div>
            </section>

            {error ? <div className="source-manager--error">{error}</div> : null}

            {batchProgress.active ? (
                <div className="source-manager--batch source-manager--batch-progress">
                    <div className="source-manager--batch-head">
                        <span>
                            {t("source_manager.progress_text", {
                                done: batchProgress.done,
                                total: batchProgress.total,
                            })}
                            {batchProgress.current
                                ? t("source_manager.progress_current", {
                                    current: batchProgress.current,
                                })
                                : ""}
                        </span>
                    </div>
                    <div className="source-manager--bar">
                        <div
                            className="source-manager--bar-fill"
                            style={{
                                width: `${
                                    batchProgress.total
                                        ? Math.round((batchProgress.done / batchProgress.total) * 100)
                                        : 0
                                }%`,
                            }}
                        />
                    </div>
                </div>
            ) : null}

            {batchResult ? (
                <div className="source-manager--batch source-manager--batch-result">
                    <div className="source-manager--batch-head">
                        <span>
                            {t("source_manager.batch_result", {
                                succeeded: batchResult.succeeded,
                            })}
                            {batchResult.duplicated ? (
                                <>
                                    {" "}
                                    {t("source_manager.batch_duplicated", {
                                        count: batchResult.duplicated,
                                    })}
                                </>
                            ) : null}
                            {batchResult.replaced > 0 ? (
                                <>
                                    {" "}
                                    ·{" "}
                                    {t("source_manager.import_done_replaced", {
                                        count: batchResult.replaced,
                                    })}
                                </>
                            ) : null}
                            {batchResult.keptNewer > 0 ? (
                                <>
                                    {" "}
                                    ·{" "}
                                    {t("source_manager.import_done_kept_newer", {
                                        count: batchResult.keptNewer,
                                    })}
                                </>
                            ) : null}
                            {batchResult.failed ? (
                                <>
                                    {" "}
                                    {t("source_manager.batch_failed", {
                                        count: batchResult.failed,
                                    })}
                                </>
                            ) : null}
                        </span>
                        <button
                            className="source-manager--batch-close"
                            onClick={() => setBatchResult(null)}
                        >
                            {t("source_manager.batch_close")}
                        </button>
                    </div>

                    {batchResult.extract &&
                    (batchResult.extract.rejectedUnsafe.length > 0 ||
                        batchResult.extract.rejectedOversize.length > 0 ||
                        batchResult.extract.skippedByExtension > 0) ? (
                            <div className="source-manager--batch-note">
                                {t("source_manager.batch_zip_note_skipped", {
                                    count: batchResult.extract.skippedByExtension,
                                })}
                                {batchResult.extract.rejectedUnsafe.length
                                    ? ` ${t("source_manager.batch_zip_note_unsafe", {
                                        count: batchResult.extract.rejectedUnsafe.length,
                                    })}`
                                    : ""}
                                {batchResult.extract.rejectedOversize.length
                                    ? ` ${t("source_manager.batch_zip_note_oversize", {
                                        count: batchResult.extract.rejectedOversize.length,
                                    })}`
                                    : ""}
                            </div>
                        ) : null}

                    {batchResult.folder ? (
                        <div className="source-manager--batch-note">
                            {t("source_manager.batch_folder_scanned", {
                                count: batchResult.folder.scanned,
                            })}
                            {batchResult.folder.skippedNonSource
                                ? ` ${t("source_manager.batch_folder_skipped", {
                                    count: batchResult.folder.skippedNonSource,
                                })}`
                                : ""}
                            {batchResult.folder.truncated
                                ? ` ${t("source_manager.batch_folder_truncated")}`
                                : ""}
                            {batchResult.folder.depthLimited
                                ? ` ${t("source_manager.batch_folder_depth")}`
                                : ""}
                            {batchResult.folder.unreadableDirs.length
                                ? ` ${t("source_manager.batch_folder_unreadable", {
                                    count: batchResult.folder.unreadableDirs.length,
                                })}`
                                : ""}
                        </div>
                    ) : null}

                    {batchResult.failed > 0 ? (
                        <ul className="source-manager--batch-failures">
                            {batchResult.items
                                .filter((item: IBatchImportItem) => !item.ok)
                                .map((item, index) => (
                                    <li key={`${item.name}-${index}`}>
                                        <span className="source-manager--batch-fname">
                                            {item.name}
                                        </span>
                                        <span className="source-manager--batch-freason">
                                            {item.errorMessage ??
                                                t("source_manager.unknown_error")}
                                        </span>
                                    </li>
                                ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}

            {/* 卡片容器：页面本身不滚动，只有这里滚动；两列网格 */}
            <div className="source-manager--cards page-container">
                {pending && scripts.length === 0 ? (
                    <div className="source-manager--empty">{t("source_manager.loading")}</div>
                ) : null}

                {!pending && scripts.length === 0 ? (
                    <div className="source-manager--empty">
                        <p className="wj-t-subhead">{t("source_manager.empty_title")}</p>
                        <p className="wj-t-caption">{t("source_manager.empty_hint")}</p>
                    </div>
                ) : null}

                {scripts.map((script) => {
                    const isError = script.state === "error";
                    return (
                        <section
                            className="source-card"
                            key={script.scriptId}
                            data-state={script.state}
                            data-enabled={script.state !== "disabled"}
                            role="button"
                            tabIndex={0}
                            title={t("source_manager.card_open_detail")}
                            onClick={() => openScriptDetail(script)}
                            onKeyDown={(event) => handleCardKeyDown(event, script)}
                        >
                            <div className="source-card--head">
                                <div className="source-card--title-row">
                                    <span className="source-card--name">{script.name}</span>
                                    {script.version ? (
                                        <span className="source-card--badge">{script.version}</span>
                                    ) : null}
                                    {isError ? (
                                        <span className="source-card--badge danger">
                                            {t("source_manager.card_load_failed")}
                                        </span>
                                    ) : null}
                                </div>

                                {/* 右侧操作：检查更新 / 启用开关（不再提供 ↑↓ 排序） */}
                                <div className="source-card--actions">
                                    <button
                                        className="source-act source-act--check"
                                        title={t("source_manager.card_check_update")}
                                        disabled={!!checking[script.scriptId]}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            void checkUpdate(script);
                                        }}
                                    >
                                        {checking[script.scriptId]
                                            ? t("source_manager.card_checking")
                                            : t("source_manager.card_check_update")}
                                    </button>
                                    <label
                                        className="source-switch"
                                        title={t("source_manager.card_enabled")}
                                        onClick={stopCardClick}
                                    >
                                        <input
                                            type="checkbox"
                                            checked={script.state !== "disabled"}
                                            onChange={(event) =>
                                                handleToggleScript(script, event.target.checked)
                                            }
                                        />
                                        <span className="source-switch--slider" />
                                    </label>
                                </div>
                            </div>

                            {isError && script.errorMessage ? (
                                <div className="source-card--error">{script.errorMessage}</div>
                            ) : null}

                            {/* 卸载按钮自身阻止冒泡；容器空白处与卡片其它区域一样可进详情 */}
                            <div className="source-card--foot">
                                <button
                                    className="source-card--remove"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        void handleUninstall(script);
                                    }}
                                >
                                    {t("source_manager.card_uninstall")}
                                </button>
                            </div>
                        </section>
                    );
                })}
            </div>
        </div>
    );
}
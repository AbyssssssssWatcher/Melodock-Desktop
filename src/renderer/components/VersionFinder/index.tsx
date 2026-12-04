/**
 * @file renderer/components/VersionFinder/index.tsx
 * @description
 * 「查找其它版本」小窗（R5）。
 *
 * ## 交互口径（用户已拍板）
 * 1. 六个平台全搜，先「歌名 + 第一位歌手」，无结果用「歌名」再试一次；
 * 2. 试听时暂停主播放，但**不改队列、不改 currentIndex**；关闭小窗**不自动继续**主播放；
 * 3. 选用候选后自动用新版本重播，覆盖**只存在本地**（不调任何平台写接口），并可恢复原版本。
 *
 * ## 与主播放的隔离
 * 试听走独立 `<audio>` + `MediaSourceService.fetch(..., probeMode)`：
 * `probeMode` 让主进程不写播放缓存、不更新 resolve meta、不落失败记录，
 * 不污染「当前播放」的音源与会话状态。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import { useAllSources } from "@shared/source-registry/renderer";
import type { IPlatformSearchResult, IRemoteSong } from "@shared/platform-adapter/main/types";
import { MediaSourceService } from "@renderer/core/media-source/singleton";
import trackPlayer from "@renderer/core/track-player";
import { getPlatformMeta } from "@/common/platform-meta";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import SvgAsset from "@/renderer/components/SvgAsset";
import {
    clearVersionOverride,
    findOverrideForItem,
    musicItemKey,
    replaceQueueItem,
    setVersionOverride,
    subscribeVersionOverride,
    type IVersionOverrideRecord,
} from "@renderer/core/version-override";
import {
    aggregateVersionCandidates,
    buildSearchKeywords,
    canPreviewPlatform,
    VERSION_FINDER_PLATFORMS,
    type IVersionCandidate,
    type VersionMatchLevel,
} from "./search-candidates";
import {
    createPreviewController,
    type IPreviewSnapshot,
} from "./preview";
import "./index.scss";

interface IProps {
    /** 要找版本的歌曲（**原版元信息**：已替代时由调用方回退成最初那首） */
    originalMusic: IMusic.IMusicItem;
    /** 关闭小窗 */
    onClose: () => void;
}

/** 初始试听快照（与 `preview.ts` 的 idle 一致） */
const IDLE_PREVIEW: IPreviewSnapshot = {
    status: "idle",
    currentTime: 0,
    duration: 0,
    candidateKey: null,
    error: null,
};

/** 秒 → `m:ss` */
function formatSeconds(value: number): string {
    if (!Number.isFinite(value) || value <= 0) {
        return "0:00";
    }
    const total = Math.floor(value);
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** 匹配级别 → i18n key */
function matchLevelKey(level: VersionMatchLevel): string {
    if (level === "strong") {
        return "version_finder.match_strong";
    }
    if (level === "weak") {
        return "version_finder.match_weak";
    }
    return "version_finder.match_unknown";
}

export default function VersionFinder(props: IProps) {
    const { originalMusic, onClose } = props;
    const { t } = useTranslation();
    const { sources } = useAllSources();

    /** 搜索基准（props 对象可能每次渲染重建，用 ref 固定本次会话的基准） */
    const originalRef = useRef(originalMusic);
    originalRef.current = originalMusic;
    const originalKey = musicItemKey(originalMusic);

    const [phase, setPhase] = useState<"searching" | "ready" | "error">("searching");
    const [candidates, setCandidates] = useState<IVersionCandidate[]>([]);
    const [searchError, setSearchError] = useState<string | null>(null);
    /** 是否用过回退关键词（用于提示「已按歌名重试」） */
    const [usedFallback, setUsedFallback] = useState(false);
    const [previewState, setPreviewState] = useState<IPreviewSnapshot>(IDLE_PREVIEW);
    const [overrideRecord, setOverrideRecord] = useState<IVersionOverrideRecord | null>(() =>
        findOverrideForItem(originalMusic),
    );
    const [applying, setApplying] = useState(false);

    /** 试听控制器（依赖注入，便于单测；关闭只 stop，不 resume） */
    const preview = useMemo(
        () =>
            createPreviewController({
                pauseMain: () => trackPlayer.pause(),
                fetchSource: async (item, quality) => {
                    const result = await MediaSourceService.fetch(item, quality, {
                        // 隔离三件套：不写播放缓存 + 失败不清 meta + 探测模式（不写 meta / 不落失败记录）
                        skipPlaybackCache: true,
                        preserveMetaOnFailure: true,
                        probeMode: true,
                    });
                    const url = result?.mediaSource?.url;
                    return url ? { url } : null;
                },
                createAudio: () => new Audio(),
                onState: setPreviewState,
            }),
        [],
    );

    useEffect(() => {
        return () => {
            preview.dispose();
        };
    }, [preview]);

    /** 覆盖记录变化时刷新「已替代」状态 */
    useEffect(() => {
        return subscribeVersionOverride(() => {
            setOverrideRecord(findOverrideForItem(originalRef.current));
        });
    }, []);

    /** 搜索：六平台并发，任一平台失败不影响其它平台 */
    const runSearch = useCallback(async (keyword: string): Promise<IVersionCandidate[]> => {
        const settled = await Promise.allSettled(
            VERSION_FINDER_PLATFORMS.map((platform) =>
                PlatformAdapter.searchPlatform(platform, keyword, 1),
            ),
        );
        const results = settled.reduce<IPlatformSearchResult[]>((acc, item) => {
            if (item.status === "fulfilled" && Array.isArray(item.value)) {
                acc.push(...item.value);
            }
            return acc;
        }, []);
        return aggregateVersionCandidates(originalRef.current, results);
    }, []);

    /**
     * 完整搜索：精确关键词 → 无结果再用歌名重试一次。
     *
     * 抽成单独函数的原因：首次进入（effect）与「失败重试」按钮必须走**同一条**路径，
     * 否则重试时容易漏掉回退关键词、或把「已回退」状态显示错。
     */
    const runFullSearch = useCallback(async (): Promise<{
        list: IVersionCandidate[];
        fallback: boolean;
    }> => {
        const keywords = buildSearchKeywords(originalRef.current);
        let list = await runSearch(keywords.precise);
        let fallback = false;
        if (!list.length && keywords.fallback && keywords.fallback !== keywords.precise) {
            list = await runSearch(keywords.fallback);
            fallback = true;
        }
        return { list, fallback };
    }, [runSearch]);

    const startSearch = useCallback(async () => {
        setPhase("searching");
        setSearchError(null);
        setUsedFallback(false);
        try {
            const { list, fallback } = await runFullSearch();
            setCandidates(list);
            setUsedFallback(fallback);
            setPhase("ready");
        } catch (error) {
            setSearchError(error instanceof Error ? error.message : String(error));
            setPhase("error");
        }
    }, [runFullSearch]);

    useEffect(() => {
        let cancelled = false;
        void (async () => {
            setPhase("searching");
            setSearchError(null);
            setUsedFallback(false);
            try {
                const { list, fallback } = await runFullSearch();
                if (!cancelled) {
                    setCandidates(list);
                    setUsedFallback(fallback);
                    setPhase("ready");
                }
            } catch (error) {
                if (!cancelled) {
                    setSearchError(error instanceof Error ? error.message : String(error));
                    setPhase("error");
                }
            }
        })();
        return () => {
            cancelled = true;
        };
        // 只在「换了一首歌」时重新搜索
    }, [originalKey, runFullSearch]);

    /** 关闭：停止试听 + 释放 audio，**不续播主播放** */
    const handleClose = useCallback(() => {
        preview.close();
        onClose();
    }, [onClose, preview]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                handleClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => {
            window.removeEventListener("keydown", onKeyDown);
        };
    }, [handleClose]);

    /** 试听 / 停止试听 */
    const handlePreview = useCallback(
        async (candidate: IVersionCandidate) => {
            const key = musicItemKey(candidate.song);
            const active =
                previewState.candidateKey === key &&
                (previewState.status === "loading" ||
                    previewState.status === "playing" ||
                    previewState.status === "paused");
            if (active) {
                preview.stop();
                return;
            }
            const quality = (originalRef.current.quality ?? "standard") as IMusic.IQualityKey;
            await preview.start(candidate.song, quality);
        },
        [preview, previewState.candidateKey, previewState.status],
    );

    /**
     * 选用该版本：写本地覆盖 + 替换队列中当前项 + 用新版本重播。
     *
     * - 覆盖记录的原歌**永远是最初那首**（连续换两次版本不会把「原版」丢成第一次的候选）；
     * - 不调用任何平台写接口。
     */
    const handleUseVersion = useCallback(
        async (candidate: IVersionCandidate) => {
            if (applying) {
                return;
            }
            setApplying(true);
            try {
                const existing = findOverrideForItem(originalRef.current);
                const baseOriginal = existing?.original ?? originalRef.current;
                setVersionOverride(baseOriginal, candidate.song);
                preview.close();

                const current = trackPlayer.currentMusic;
                const queue = trackPlayer.musicQueue;
                const nextQueue =
                    (current
                        ? replaceQueueItem(queue, musicItemKey(current), candidate.song)
                        : null) ?? [candidate.song];
                await trackPlayer.playMusicWithReplaceQueue(nextQueue, candidate.song);
                toast.success(t("version_finder.applied_toast"));
                onClose();
            } catch (error) {
                toast.error(
                    `${t("version_finder.apply_failed")}${
                        error instanceof Error ? `: ${error.message}` : ""
                    }`,
                );
            } finally {
                setApplying(false);
            }
        },
        [applying, onClose, preview, t],
    );

    /** 恢复原版本：删覆盖记录 + 换回原曲并重播 */
    const handleRestore = useCallback(async () => {
        const record = findOverrideForItem(originalRef.current) ?? overrideRecord;
        if (!record || applying) {
            return;
        }
        setApplying(true);
        try {
            clearVersionOverride(record.originalKey);
            preview.close();

            const current = trackPlayer.currentMusic;
            const queue = trackPlayer.musicQueue;
            const nextQueue =
                (current
                    ? replaceQueueItem(queue, musicItemKey(current), record.original)
                    : null) ?? [record.original];
            await trackPlayer.playMusicWithReplaceQueue(nextQueue, record.original);
            toast.success(t("version_finder.restored_toast"));
            onClose();
        } catch (error) {
            toast.error(
                `${t("version_finder.restore_failed")}${
                    error instanceof Error ? `: ${error.message}` : ""
                }`,
            );
        } finally {
            setApplying(false);
        }
    }, [applying, onClose, overrideRecord, preview, t]);

    const hasOverride = Boolean(overrideRecord);
    const previewCandidateKey = previewState.candidateKey;

    const panel = (
        <div className="version-finder">
            <div className="version-finder--mask" onClick={handleClose} />
            <div
                className="version-finder--panel"
                role="dialog"
                aria-modal="true"
                aria-label={t("version_finder.title")}
            >
                <header className="version-finder--header">
                    <div className="version-finder--heading">
                        <div className="version-finder--title">{t("version_finder.title")}</div>
                        <div className="version-finder--subtitle">
                            {t("version_finder.search_scope")}
                        </div>
                    </div>
                    <button
                        className="version-finder--icon-btn"
                        onClick={handleClose}
                        title={t("version_finder.close")}
                        aria-label={t("version_finder.close")}
                    >
                        <SvgAsset iconName="x-mark" />
                    </button>
                </header>

                <div className="version-finder--source">
                    <span className="version-finder--source-title">
                        {t("version_finder.original")}
                    </span>
                    <span className="version-finder--source-name" title={originalMusic.title}>
                        {originalMusic.title}
                    </span>
                    <span className="version-finder--source-artist">{originalMusic.artist}</span>
                    {hasOverride ? (
                        <span className="version-finder--badge">
                            {t("version_finder.replaced_badge")}
                        </span>
                    ) : null}
                    {hasOverride ? (
                        <button
                            className="version-finder--restore"
                            onClick={handleRestore}
                            disabled={applying}
                        >
                            {t("version_finder.restore_original")}
                        </button>
                    ) : null}
                </div>

                <div className="version-finder--body">
                    {phase === "searching" ? (
                        <div className="version-finder--state">
                            <i className="version-finder--spinner" />
                            <span>{t("version_finder.searching")}</span>
                        </div>
                    ) : null}

                    {phase === "error" ? (
                        <div className="version-finder--state" data-tone="error">
                            <span>
                                {t("version_finder.search_failed")}
                                {searchError ? `：${searchError}` : ""}
                            </span>
                            <button className="version-finder--retry" onClick={() => void startSearch()}>
                                {t("version_finder.retry")}
                            </button>
                        </div>
                    ) : null}

                    {phase === "ready" && candidates.length === 0 ? (
                        <div className="version-finder--state">
                            <span>{t("version_finder.empty")}</span>
                            {usedFallback ? (
                                <span className="version-finder--hint">
                                    {t("version_finder.tried_by_title")}
                                </span>
                            ) : null}
                        </div>
                    ) : null}

                    {phase === "ready" && candidates.length > 0 ? (
                        <div className="version-finder--list">
                            {candidates.map((candidate) => {
                                const song = candidate.song as IRemoteSong;
                                const candidateKey = musicItemKey(song);
                                const previewable = canPreviewPlatform(candidate.platform, sources);
                                const isPreviewing =
                                    previewCandidateKey === candidateKey &&
                                    previewState.status !== "idle";
                                const platformMeta = getPlatformMeta(candidate.platform);
                                return (
                                    <div
                                        className="version-finder--item"
                                        key={candidateKey}
                                        data-previewing={isPreviewing}
                                    >
                                        <div className="version-finder--cover">
                                            {song.artwork ? (
                                                <img src={song.artwork} alt="" loading="lazy" />
                                            ) : (
                                                <span className="version-finder--cover-fallback">
                                                    <PlatformIcon platform={candidate.platform} size={20} />
                                                </span>
                                            )}
                                        </div>

                                        <div className="version-finder--meta">
                                            <div className="version-finder--song-title" title={song.title}>
                                                {song.title}
                                            </div>
                                            <div className="version-finder--song-sub">
                                                <span>{song.artist || t("version_finder.unknown_artist")}</span>
                                                {song.album ? <span> · {song.album}</span> : null}
                                            </div>
                                            <div className="version-finder--tags">
                                                <span className="version-finder--tag" data-kind="platform">
                                                    <PlatformIcon
                                                        platform={candidate.platform}
                                                        size={12}
                                                    />
                                                    {platformMeta.name}
                                                </span>
                                                <span className="version-finder--tag">
                                                    {formatSeconds(Number(song.duration) || 0)}
                                                </span>
                                                <span
                                                    className="version-finder--tag"
                                                    data-kind={`match-${candidate.matchLevel}`}
                                                >
                                                    {t(matchLevelKey(candidate.matchLevel))}
                                                </span>
                                                <span
                                                    className="version-finder--tag"
                                                    data-kind={previewable ? "ok" : "muted"}
                                                >
                                                    {previewable
                                                        ? t("version_finder.previewable")
                                                        : t("version_finder.no_source")}
                                                </span>
                                            </div>
                                        </div>

                                        <div className="version-finder--actions">
                                            <button
                                                className="version-finder--action"
                                                onClick={() => void handlePreview(candidate)}
                                                disabled={!previewable && !isPreviewing}
                                                title={
                                                    previewable
                                                        ? t("version_finder.preview")
                                                        : t("version_finder.no_source")
                                                }
                                            >
                                                {isPreviewing &&
                                                previewState.status === "playing"
                                                    ? t("version_finder.stop_preview")
                                                    : t("version_finder.preview")}
                                            </button>
                                            <button
                                                className="version-finder--action"
                                                data-kind="primary"
                                                onClick={() => void handleUseVersion(candidate)}
                                                disabled={applying}
                                            >
                                                {t("version_finder.use_this")}
                                            </button>
                                        </div>

                                        {isPreviewing ? (
                                            <div className="version-finder--preview">
                                                <button
                                                    className="version-finder--preview-stop"
                                                    onClick={() => preview.stop()}
                                                    title={t("version_finder.stop_preview")}
                                                >
                                                    <SvgAsset iconName="square" />
                                                </button>
                                                <input
                                                    className="version-finder--progress"
                                                    type="range"
                                                    min={0}
                                                    max={Math.max(
                                                        previewState.duration,
                                                        Number(song.duration) || 0,
                                                        1,
                                                    )}
                                                    step={1}
                                                    value={Math.min(
                                                        previewState.currentTime,
                                                        Math.max(
                                                            previewState.duration,
                                                            Number(song.duration) || 0,
                                                            1,
                                                        ),
                                                    )}
                                                    onChange={(event) =>
                                                        preview.seek(Number(event.target.value))
                                                    }
                                                    disabled={previewState.status === "loading"}
                                                    aria-label={t("version_finder.preview_progress")}
                                                />
                                                <span className="version-finder--preview-time">
                                                    {formatSeconds(previewState.currentTime)} /{" "}
                                                    {formatSeconds(
                                                        previewState.duration ||
                                                            Number(song.duration) ||
                                                            0,
                                                    )}
                                                </span>
                                                {previewState.status === "error" ? (
                                                    <span className="version-finder--preview-error">
                                                        {previewState.error === "EMPTY_MEDIA_SOURCE"
                                                            ? t("version_finder.preview_no_url")
                                                            : t("version_finder.preview_failed")}
                                                    </span>
                                                ) : null}
                                                {previewState.status === "loading" ? (
                                                    <span className="version-finder--preview-hint">
                                                        {t("version_finder.preview_loading")}
                                                    </span>
                                                ) : null}
                                            </div>
                                        ) : null}
                                    </div>
                                );
                            })}
                        </div>
                    ) : null}
                </div>

                <footer className="version-finder--footer">
                    <span className="version-finder--footer-tip">
                        {t("version_finder.local_only_hint")}
                    </span>
                    <span className="version-finder--quality">
                        {t("version_finder.preview_quality")}
                    </span>
                </footer>
            </div>
        </div>
    );

    return createPortal(panel, document.body);
}
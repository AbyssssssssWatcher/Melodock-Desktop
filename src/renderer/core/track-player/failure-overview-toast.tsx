/**
 * @file renderer/core/track-player/failure-overview-toast.tsx
 * @description
 * 「连续播放失败」概览 Toast（R6）。
 *
 * ## 为什么单独一个模块、且由 track-player 惰性 require
 *
 * `track-player/index.ts` 会在 Node 单测里被间接评估（虽然真正可测的纯逻辑都在
 * `queue-append` / `dedupe-across-platforms` / `failure-aggregation` 里），但这里
 * 依赖 React / react-i18next / react-toastify 这些**渲染层运行时**。所以本模块
 * 不被 track-player 顶层静态 import，而是在真要弹提示时 `require(...)` ——
 * 这样单测环境永远不会加载 JSX。
 *
 * ## 内容
 *
 * - 标题：`N 首歌曲播放失败`
 * - 「查看失败明细」：就地展开本轮失败列表（歌名 + 平台 + 原因），不跳页；
 * - 刷歌场景额外给「换一批」：等价于点刷歌页的换一批（由调用方注入回调）。
 *
 * 明细**只读内存里这一轮**的失败；持久化的 `playFailures` 记录不受影响（由
 * `media-source` 的 `recordFailure` 继续落库）。
 */

import React, { useState } from "react";
import { toast } from "react-toastify";
import { useTranslation } from "react-i18next";
import type { IFailureDetail, PlaybackFailureMode } from "./failure-aggregation";

/** 概览 Toast 的选项 */
export interface IFailureOverviewOptions {
    /** 场景：普通队列 / 刷歌（决定是否显示「换一批」） */
    mode: PlaybackFailureMode;
    /** 刷歌场景下「换一批」的回调 */
    onShuffleRefresh?: () => void;
}

interface IFailureOverviewContentProps {
    entries: IFailureDetail[];
    options: IFailureOverviewOptions;
    closeToast?: () => void;
}

function FailureOverviewContent(props: IFailureOverviewContentProps) {
    const { entries, options, closeToast } = props;
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);

    const title = t("playback_failure.overview_title", { count: entries.length });

    const buttonStyle: React.CSSProperties = {
        border: "none",
        background: "rgba(255,255,255,0.18)",
        color: "inherit",
        borderRadius: 6,
        padding: "2px 8px",
        fontSize: 12,
        cursor: "pointer",
        lineHeight: 1.6,
    };

    return (
        <div style={{ fontSize: 13, lineHeight: 1.6 }}>
            <div style={{ fontWeight: 600 }}>{title}</div>
            <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
                <button
                    type="button"
                    style={buttonStyle}
                    onClick={() => setExpanded((value) => !value)}
                >
                    {expanded
                        ? t("playback_failure.hide_details")
                        : t("playback_failure.view_details")}
                </button>
                {options.mode === "shuffle" && options.onShuffleRefresh ? (
                    <button
                        type="button"
                        style={buttonStyle}
                        onClick={() => {
                            try {
                                options.onShuffleRefresh?.();
                            } finally {
                                closeToast?.();
                            }
                        }}
                    >
                        {t("playback_failure.shuffle_refresh")}
                    </button>
                ) : null}
            </div>
            {expanded ? (
                <ul
                    style={{
                        margin: "6px 0 0",
                        paddingLeft: 18,
                        maxHeight: 180,
                        overflowY: "auto",
                    }}
                >
                    {entries.map((entry, index) => (
                        <li key={index} style={{ fontSize: 12, opacity: 0.92 }}>
                            {t("playback_failure.item_line", {
                                title: entry.title || t("playback_failure.unknown_title"),
                                message: entry.message || t("playback_failure.unknown_reason"),
                            })}
                        </li>
                    ))}
                </ul>
            ) : null}
        </div>
    );
}

/**
 * 弹一次「连续失败概览」。
 *
 * @param entries 本轮失败明细（为空时不弹，避免弹一个空概览）
 * @param options 场景与动作
 */
export function showFailureOverviewToast(
    entries: IFailureDetail[],
    options: IFailureOverviewOptions,
): void {
    if (!entries || entries.length === 0) {
        return;
    }
    toast.error(<FailureOverviewContent entries={entries} options={options} />, {
        autoClose: 8000,
        closeOnClick: false,
        draggable: false,
    });
}

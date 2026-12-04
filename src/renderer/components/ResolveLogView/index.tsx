import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
    resolveLogStore,
    markResolveLogRead,
    clearResolveLog,
} from "@renderer/core/media-source/resolve-progress";
import "./index.scss";

interface IResolveLogViewProps {
    /** 返回按钮（不传则不显示返回，用于「已经整块就是日志」的场景） */
    onBack?: () => void;
    /**
     * 配色基调。
     *
     * - `auto`（默认）：跟着主题 token 走 —— 给播放栏那种浅/深都可能的浮层用；
     * - `dark`：固定白字深底 —— 播放页的源弹层底色是恒定的 `rgba(28,28,28,.95)`，
     *   在浅色主题下用 token 会变成「深字压深底」，所以那边显式传 `dark`。
     */
    tone?: "auto" | "dark";
}

/**
 * 播放失败记录（源取址日志）
 *
 * 抽出来的原因：这个视图在**两个地方**都要用 —— 播放页的源弹层、播放栏的源弹层。
 * 之前只有播放页有，出现日志角标时用户必须进播放页才能看，绕了一大圈。
 *
 * 打开即已读：进来就把未读角标清掉（`markResolveLogRead`），
 * 与「看过了就不该再提醒」的直觉一致。
 */
export default function ResolveLogView(props: IResolveLogViewProps) {
    const { onBack, tone = "auto" } = props;
    const { t } = useTranslation();
    const logs = resolveLogStore.useValue();

    useEffect(() => {
        markResolveLogRead();
    }, []);

    return (
        <div className="resolve-log" data-tone={tone}>
            <div className="resolve-log--head">
                {onBack ? (
                    <button type="button" className="resolve-log--back" onClick={onBack}>
                        {t("resolve_log.back")}
                    </button>
                ) : (
                    <span />
                )}
                <span>{t("resolve_log.title")}</span>
                <button type="button" className="resolve-log--clear" onClick={() => clearResolveLog()}>
                    {t("common.clear")}
                </button>
            </div>

            {logs.length === 0 ? (
                <div className="resolve-log--empty">{t("resolve_log.empty")}</div>
            ) : (
                <div className="resolve-log--list">
                    {logs.map((entry) => (
                        <div className="resolve-log--item" data-ok={entry.ok} key={entry.id}>
                            <div className="resolve-log--item-title">
                                <span className="resolve-log--item-name">
                                    {entry.title ?? t("resolve_log.unknown_song")}
                                    {entry.artist ? (
                                        <em className="resolve-log--item-artist">{entry.artist}</em>
                                    ) : null}
                                </span>
                                <span className="resolve-log--item-flag" data-ok={entry.ok}>
                                    {entry.ok ? t("resolve_log.ok") : t("resolve_log.skipped")}
                                </span>
                            </div>
                            <div className="resolve-log--item-meta">
                                {new Date(entry.at).toLocaleTimeString()}
                                {` · ${t("resolve_log.tried", { count: entry.attemptCount })}`}
                                {entry.message ? ` · ${entry.message}` : ""}
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

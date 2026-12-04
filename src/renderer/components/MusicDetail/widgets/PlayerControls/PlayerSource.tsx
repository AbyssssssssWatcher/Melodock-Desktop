import { useState } from "react";
import { useTranslation } from "react-i18next";
import { getPlatformMeta } from "@/common/platform-meta";
import { useActualSongSource } from "@renderer/core/media-source/useActualSongSource";
import { useSourcePicker } from "./useSourcePicker";
import {
    resolveSessionStore,
    resolveFailureUnreadStore,
    songKeyOf,
    type ISourceProgress,
} from "@renderer/core/media-source/resolve-progress";
import ResolveLogView from "@/renderer/components/ResolveLogView";
import VersionFinder from "@/renderer/components/VersionFinder";
import { useVersionBaseMusic } from "@/renderer/components/VersionFinder/use-version-base-music";
import "./index.scss";

/**
 * 音源标识（播放页）
 *
 * 三个状态：
 * - 常态：小圆点按钮，悬停显示当前音源名；
 * - 取址中：按钮转圈，点开能看到**每个源**在干什么（连接中 / 已找到 / 未取到）；
 * - 有失败：按钮右上角红点显示失败条数，进日志看过就清掉。
 *
 * 数据全部来自 `resolve-progress` 的实时事件流，组件只读 store。
 */
export default function PlayerSource() {
    const { t } = useTranslation();
    const { currentMusic, uniqueSources, activeScriptId, activeName, pickSource, nameOf } =
        useSourcePicker();
    const [open, setOpen] = useState(false);
    const [showLog, setShowLog] = useState(false);
    /** 「查找其它版本」小窗 */
    const [showVersionFinder, setShowVersionFinder] = useState(false);
    const session = resolveSessionStore.useValue();
    const unread = resolveFailureUnreadStore.useValue();
    /** 弹层底部「当前平台」显示**实际取址平台**（跨平台兜底后是网易云/QQ） */
    const actualSource = useActualSongSource(currentMusic);
    const currentPlatformName = getPlatformMeta(
        actualSource.platform || currentMusic?.platform,
    ).name;

    const songKey = songKeyOf(currentMusic);

    /**
     * 搜索基准：已替代时回退到最初那首。
     * 复用与播放条相同的 hook（按原曲 key 反查 + 订阅变化），避免两处各写一份。
     */
    const { baseMusic: versionBaseMusic } = useVersionBaseMusic(currentMusic);
    /** 只有「当前这首歌」的会话才算数，预加载别的歌不算 */
    const live = session && session.songKey === songKey ? session : null;
    const resolving = Boolean(live?.active);

    /**
     * 某个脚本在本轮里的状态。
     *
     * 会话是按「源」记的（一个脚本有 5 个平台源），这里聚合成脚本级：
     * 只要它下面有任意一个源成功，就算这个脚本成功；否则取最新一条。
     */
    const statusOf = (scriptId: string): ISourceProgress | null => {
        const entries = Object.values(live?.sources ?? {}).filter((item) =>
            item.sourceId.startsWith(`${scriptId}::`),
        );
        if (!entries.length) {
            return null;
        }
        const hit = entries.find((item) => item.status === "ok");
        if (hit) {
            return hit;
        }
        return entries.sort((left, right) => right.at - left.at)[0];
    };

    const statusText = (status: ISourceProgress): string => {
        if (status.status === "connecting") {
            return status.quality ? `正在连接 · ${status.quality}` : "正在连接…";
        }
        if (status.status === "ok") {
            return "已找到";
        }
        return "未取到";
    };

    return (
        <div className="player-source">
            <button
                className="pc-round player-source--trigger"
                data-resolving={resolving}
                title={activeName || "音源"}
                onClick={() => setOpen((prev) => !prev)}
            >
                {resolving ? <i className="player-source--spin" /> : "源"}
                {unread > 0 ? (
                    <span className="player-source--dot">{unread > 99 ? "99+" : unread}</span>
                ) : null}
            </button>

            {open ? (
                <>
                    <div
                        className="player-source--mask"
                        onClick={() => {
                            setOpen(false);
                            setShowLog(false);
                        }}
                    />

                    <div className="player-source--panel">
                        {showLog ? (
                            <ResolveLogView tone="dark" onBack={() => setShowLog(false)} />
                        ) : (
                            <>
                                <div className="player-source--title">
                                    音源
                                    {resolving ? (
                                        <span className="player-source--hint">正在搜寻…</span>
                                    ) : null}
                                </div>

                                {uniqueSources.length === 0 ? (
                                    <div className="player-source--empty">还没有导入音源</div>
                                ) : (
                                    <div className="player-source--list">
                                        {uniqueSources.map((source) => {
                                            const isActive =
                                                Boolean(activeScriptId) &&
                                                source.scriptId === activeScriptId;
                                            const status = statusOf(source.scriptId);
                                            return (
                                                <button
                                                    key={source.scriptId}
                                                    className="player-source--item"
                                                    data-active={isActive}
                                                    onClick={async () => {
                                                        setOpen(false);
                                                        await pickSource(source);
                                                    }}
                                                >
                                                    <span className="player-source--name">
                                                        {nameOf(source)}
                                                    </span>
                                                    {status ? (
                                                        <span
                                                            className="player-source--status"
                                                            data-status={status.status}
                                                        >
                                                            {status.status === "connecting" ? (
                                                                <i className="player-source--spin" />
                                                            ) : null}
                                                            {statusText(status)}
                                                        </span>
                                                    ) : isActive ? (
                                                        <span className="player-source--badge">
                                                            使用中
                                                        </span>
                                                    ) : null}
                                                </button>
                                            );
                                        })}
                                    </div>
                                )}

                                <div className="player-source--footer">
                                    <span>
                                        当前平台：{currentPlatformName}
                                    </span>
                                    <div className="player-source--footer-actions">
                                        <button
                                            className="player-source--log-btn"
                                            onClick={() => setShowLog(true)}
                                        >
                                            查看日志
                                            {unread > 0 ? (
                                                <span className="player-source--dot player-source--dot--inline">
                                                    {unread}
                                                </span>
                                            ) : null}
                                        </button>
                                        <button
                                            className="player-source--log-btn"
                                            disabled={!versionBaseMusic}
                                            title={t("version_finder.entry_hint")}
                                            onClick={() => {
                                                if (!versionBaseMusic) {
                                                    return;
                                                }
                                                // 先收起「源」面板，避免两个浮层叠在一起
                                                setOpen(false);
                                                setShowLog(false);
                                                setShowVersionFinder(true);
                                            }}
                                        >
                                            {t("version_finder.entry")}
                                        </button>
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                </>
            ) : null}

            {showVersionFinder && versionBaseMusic ? (
                <VersionFinder
                    originalMusic={versionBaseMusic}
                    onClose={() => setShowVersionFinder(false)}
                />
            ) : null}
        </div>
    );
}

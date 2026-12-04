/**
 * @file pages/main-page/views/shuffle-view/queue-sheet.tsx
 * @description
 * 刷歌页底部弹出的**「播放队列」**（半屏）。
 *
 * ## 为什么要单独做一份弹层，而不是复用 Panel 里的 `PlayList`
 *
 * `components/Panel/templates/PlayList` 是主窗口那套 **460px 居中浮层**：尺寸、
 * 坐标系、遮罩层级都是按横屏桌面窗口设计的，放进刷歌页这块「固定画布 640×960 +
 * cqw 等比缩放」的独立窗口里会整体错位（宽 460 的固定面板在窄窗里横出窗外）。
 * 所以这里只**复用数据源与行视觉语言**：
 * - 数据：`useMusicQueue()` / `useCurrentMusic()`（与 `PlayList` 同一份
 *   `track-player` 队列，无需自己再维护一份）；
 * - 当前曲判定：`isSameMedia`（与 `PlayList` 同一套，避免浮点 / 字段差异误判）。
 * 外壳按刷歌页自己的画布坐标系重画（见 `queue-sheet.scss`），与评论弹层
 * `comment-sheet.tsx` 是同一个套路。
 *
 * ## 为什么要露队列
 *
 * 用户要看「现在刷歌队列里已经加载了多少首、都加载了什么」，用来验证
 * 无限加载（每播到倒数第 5 首后台再补 5 首，队列会一直变长）。所以：
 * - 头部显示**实时条数**（队列一变就跟着变）；
 * - 列出**全部已加载歌曲**（不裁剪），末尾就是最新补进来的那几首；
 * - 点任意一行直接跳到那首歌（`trackPlayer.playMusic`，与 `PlayList` 双击行为一致）。
 *
 * ## 不 portal 到 body
 *
 * 必须渲染在 `.shuffle-view` 内：`u()` 换算成 `cqw`，依赖根节点的
 * `container-type: size`；portal 出去之后 `cqw` 会参考视口，尺寸全乱。
 */

import { useCallback, useEffect } from "react";
import trackPlayer from "@renderer/core/track-player";
import { useCurrentMusic, useMusicQueue } from "@renderer/core/track-player/hooks";
import { isSameMedia } from "@/common/media-util";
import SvgAsset from "@renderer/components/SvgAsset";
import "./queue-sheet.scss";

export interface IQueueSheetProps {
    /** 是否展开 */
    open: boolean;
    /** 关闭回调（遮罩点击 / 关闭按钮 / Esc） */
    onClose: () => void;
}

/**
 * 秒 → `mm:ss`。队列里个别平台歌曲没有时长（`duration` 缺失 / 非有限值），
 * 这种情况返回空串，由调用方决定显示 `--`。
 *
 * @param seconds 秒（可能是小数 / Infinity / undefined）
 * @returns 形如 `03:27`；不可用时返回 `--`
 */
function formatDuration(seconds: number | undefined): string {
    if (!Number.isFinite(seconds) || (seconds as number) < 0) {
        return "--";
    }
    const total = Math.floor(seconds as number);
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/**
 * 播放队列底部弹层。
 *
 * @param props 展开态 + 关闭回调
 */
export default function QueueSheet(props: IQueueSheetProps): JSX.Element {
    const { open, onClose } = props;
    const queue = useMusicQueue();
    const currentMusic = useCurrentMusic();

    /* Esc 关闭：只在打开时挂监听，避免刷歌页常驻一个 keydown */
    useEffect(() => {
        if (!open) {
            return;
        }
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => {
            window.removeEventListener("keydown", onKeyDown);
        };
    }, [open, onClose]);

    /**
     * 滚轮 / 触摸滚动**不要传到根节点**。
     *
     * `.shuffle-view` 根上挂着「滚轮切歌」，不拦住的话在队列里往下滚一屏
     * 就会跳到下一首歌。这里和评论弹层 `CommentSheet` 是同一个思路。
     */
    const stopPropagation = useCallback((event: React.SyntheticEvent): void => {
        event.stopPropagation();
    }, []);

    return (
        <>
            {/* 遮罩：极淡黑，点击关闭；关闭时完全让出点击 */}
            <div
                className="shuffle-queue-sheet--mask"
                data-open={open ? "true" : "false"}
                onClick={onClose}
                aria-hidden="true"
            />

            <section
                className="shuffle-queue-sheet"
                data-open={open ? "true" : "false"}
                role="dialog"
                aria-label="播放队列"
                aria-hidden={open ? "false" : "true"}
                onWheel={stopPropagation}
                onTouchMove={stopPropagation}
            >
                {/*
                 * 只在打开时才渲染内容：队列可能有上百首，关着的时候没必要每帧
                 * （播放进度驱动的高频重渲染）都去 map 一遍 —— 与评论弹层
                 * `CommentSheet` 只在 open 时挂 `SheetBody` 是同一个思路。
                 */}
                {open ? (
                    <>
                        <header className="shuffle-queue-sheet--header">
                            <span className="shuffle-queue-sheet--title">播放队列</span>
                            <span
                                className="shuffle-queue-sheet--total"
                                title={`当前队列共 ${queue.length} 首`}
                            >
                                {queue.length} 首
                            </span>
                            <button
                                type="button"
                                className="shuffle-queue-sheet--close"
                                onClick={onClose}
                                title="关闭"
                                aria-label="关闭"
                            >
                                ×
                            </button>
                        </header>

                        <div className="shuffle-queue-sheet--scroll">
                            {queue.length === 0 ? (
                                <p className="shuffle-queue-sheet--empty">队列为空</p>
                            ) : (
                                queue.map((song, index) => {
                                    const active = isSameMedia(song, currentMusic);
                                    return (
                                        <button
                                            type="button"
                                            // 队列里可能有重复曲目（不同批次补进来），下标参与 key 才能稳定
                                            key={`${index}-${song.platform}-${song.id}`}
                                            className="shuffle-queue-sheet--row"
                                            data-active={active ? "true" : "false"}
                                            title={song.title}
                                            onClick={() => {
                                                trackPlayer.playMusic(song);
                                            }}
                                        >
                                            <span className="shuffle-queue-sheet--index">
                                                {active ? (
                                                    <SvgAsset iconName="play" />
                                                ) : (
                                                    index + 1
                                                )}
                                            </span>
                                            <span className="shuffle-queue-sheet--cover" data-empty={!song.artwork}>
                                                {song.artwork ? (
                                                    <img src={song.artwork} alt="" loading="lazy" draggable={false} />
                                                ) : (
                                                    <SvgAsset iconName="musical-note" />
                                                )}
                                            </span>
                                            <span className="shuffle-queue-sheet--meta">
                                                <span className="shuffle-queue-sheet--song-title">
                                                    {song.title ?? "-"}
                                                </span>
                                                <span className="shuffle-queue-sheet--artist">
                                                    {song.artist ?? "-"}
                                                </span>
                                            </span>
                                            <span className="shuffle-queue-sheet--duration">
                                                {formatDuration(song.duration)}
                                            </span>
                                        </button>
                                    );
                                })
                            )}
                        </div>
                    </>
                ) : null}
            </section>
        </>
    );
}

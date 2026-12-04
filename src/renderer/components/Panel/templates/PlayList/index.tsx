import "./index.scss";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import trackPlayer from "@renderer/core/track-player";
import Condition, { IfTruthy } from "@/renderer/components/Condition";
import Empty from "@/renderer/components/Empty";
import { getMediaPrimaryKey, isSameMedia } from "@/common/media-util";
import MusicFavorite from "@/renderer/components/MusicFavorite";
import SvgAsset from "@/renderer/components/SvgAsset";
import useVirtualList from "@/hooks/useVirtualList";
import { rem } from "@/common/constant";
import { showMusicContextMenu } from "@/renderer/components/MusicList";
import MusicDownloaded from "@/renderer/components/MusicDownloaded";
import Base from "../Base";
import hotkeys from "hotkeys-js";
import { Trans, useTranslation } from "react-i18next";
import DragReceiver, { startDrag } from "@/renderer/components/DragReceiver";
import { useCurrentMusic, useMusicQueue } from "@renderer/core/track-player/hooks";
import { useLocation, useNavigate } from "react-router-dom";
import ArtistLinks from "@/renderer/components/ArtistLinks";
import { toSheetPlatform } from "@/renderer/core/artist";
import { hidePanel } from "../..";

/**
 * 行高（与 `index.scss` 里的 `$queue-row-height` **必须一致**）。
 *
 * 虚拟列表靠这个常量算总高度和可见区间；SCSS 那边负责真实渲染高度。
 * 两个值一旦不一致，滚动条长度就是错的，滚到底会出现一块空白 ——
 * 这类 bug 在长队列里很难一眼看出来，所以两边都用 `4rem` 这一个数。
 */
const ROW_HEIGHT_REM = 4;
const estimateItemHeight = ROW_HEIGHT_REM * rem;

const DRAG_TAG = "Playlist";

/** 「已经贴在顶部」的判定容差（px）：滚动位置和理论位置差得比这还小就算到位 */
const AT_TOP_TOLERANCE = 4;

interface IProps {
    coverHeader?: boolean;
}

export default function PlayList(props: IProps) {
    const { coverHeader } = props;
    const musicQueue = useMusicQueue();
    const currentMusic = useCurrentMusic();
    const scrollElementRef = useRef<HTMLDivElement>();
    const [activeItems, setActiveItems] = useState<Set<number>>(new Set());
    const lastActiveIndexRef = useRef(0);
    /** 当前播放曲目是否已经贴在列表第一行（决定「定位到播放」是否可点） */
    const [currentAtTop, setCurrentAtTop] = useState(false);

    const { t } = useTranslation();

    const virtualController = useVirtualList({
        estimateItemHeight: estimateItemHeight,
        data: musicQueue,
        getScrollElement() {
            return scrollElementRef.current;
        },
        fallbackRenderCount: 0,
    });

    /**
     * 当前播放曲目在队列里的下标。
     *
     * `-1` 表示这首歌已经不在队列里（比如用户删掉了正在播的那首），
     * 此时「定位到播放」应当禁用而不是滚到 0。
     */
    const currentIndex = useMemo(
        () => musicQueue.findIndex((it) => isSameMedia(it, currentMusic)),
        [musicQueue, currentMusic],
    );

    useEffect(() => {
        virtualController.setScrollElement(scrollElementRef.current);
        const music = trackPlayer.currentMusic;
        if (music) {
            const queue = trackPlayer.musicQueue;
            const index = queue.findIndex((it) => isSameMedia(it, music));
            if (index > 4) {
                virtualController.scrollToIndex(index - 4);
            }
        }

        const ctrlAHandler = (evt: Event) => {
            evt.preventDefault();
            const queue = trackPlayer.musicQueue;
            setActiveItems(new Set(Array.from({ length: queue.length }, (_, i) => i)));
        };
        hotkeys("Ctrl+A", "play-list", ctrlAHandler);

        return () => {
            hotkeys.unbind("Ctrl+A", ctrlAHandler);
        };
    }, []);

    /**
     * 路由一变就收起播放列表面板。
     *
     * 面板是带遮罩的浮层，队列里的歌手名现在可以点击跳歌手页 ——
     * 但 `ArtistLink` 要等一次异步解析才真正跳转，**不能在点击当下就关面板**：
     * 面板一关这个组件就卸载了，`ArtistLink` 内部「已卸载就别再跳转」的保护
     * 会把这次点击吃掉（表现就是点了没反应）。
     *
     * 所以改成监听路由：跳转成功（`pathname` 变了）之后再关面板，
     * 用户才能看到新的页面，而不是被遮罩挡在原地。
     */
    const location = useLocation();
    const navigate = useNavigate();
    const lastPathRef = useRef(location.pathname);

    useEffect(() => {
        if (lastPathRef.current === location.pathname) {
            return;
        }
        lastPathRef.current = location.pathname;
        hidePanel();
    }, [location.pathname]);

    /**
     * 跟踪滚动位置，判断当前曲目是否已经贴在顶部。
     *
     * 为什么不只在点击后设置：用户可能自己滚走了，按钮要能重新变成可点。
     */
    useEffect(() => {
        const element = scrollElementRef.current;
        if (!element) {
            return undefined;
        }
        const sync = () => {
            if (currentIndex < 0) {
                setCurrentAtTop(false);
                return;
            }
            /**
             * 「点了会不会有变化」的判据 = 当前滚动位置是否已经等于**点完之后的位置**。
             *
             * 目标位置要按可滚动上限夹一下：末尾几首歌根本顶不到第一行，
             * 直接拿 `index * 行高` 比会永远判「没到位」，按钮点了却没反应。
             * 夹完之后，末尾曲目在底部时会被正确判为「已到位」而禁用。
             */
            const target = currentIndex * estimateItemHeight;
            const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight);
            const effectiveTarget = Math.min(target, maxScroll);
            setCurrentAtTop(Math.abs(element.scrollTop - effectiveTarget) <= AT_TOP_TOLERANCE);
        };
        sync();
        element.addEventListener("scroll", sync, { passive: true });
        return () => {
            element.removeEventListener("scroll", sync);
        };
    }, [currentIndex]);

    const locateCurrent = useCallback(() => {
        if (currentIndex < 0) {
            return;
        }
        // 只是把这首歌滚到第一行，**不动队列顺序**
        virtualController.scrollToIndex(currentIndex, "smooth");
    }, [currentIndex, virtualController]);

    const onDrop = (fromIndex: number, toIndex: number) => {
        if (fromIndex === toIndex) {
            // 没有移动
            return;
        }
        const newData = musicQueue
            .slice(0, fromIndex)
            .concat(musicQueue.slice(fromIndex + 1));
        newData.splice(
            fromIndex > toIndex ? toIndex : toIndex - 1,
            0,
            musicQueue[fromIndex],
        );
        trackPlayer.setMusicQueue(newData);
    };

    useEffect(() => {
        setActiveItems(new Set());
    }, [musicQueue]);

    const canLocate = currentIndex >= 0 && !currentAtTop;

    return (
        <Base width={"460px"} scrollable={false} coverHeader={coverHeader} floating>
            <div className="playlist--header">
                <div className="playlist--title">
                    <Trans
                        i18nKey={"panel.play_list_song_num"}
                        values={{
                            number: musicQueue.length,
                        }}
                    ></Trans>
                </div>
                <div className="playlist--header-actions">
                    <div
                        role="button"
                        className="playlist--locate"
                        data-type="normalButton"
                        data-disabled={!canLocate}
                        title={canLocate ? t("panel.play_list_locate") : "当前曲目已在第一行"}
                        onClick={() => {
                            if (!canLocate) {
                                return;
                            }
                            locateCurrent();
                        }}
                    >
                        {t("panel.play_list_locate")}
                    </div>
                    <div
                        role="button"
                        data-type="dangerButton"
                        onClick={() => {
                            trackPlayer.reset();
                        }}
                    >
                        {t("common.clear")}
                    </div>
                </div>
            </div>
            <div className="playlist--divider"></div>
            <div className="playlist--music-list-container" ref={scrollElementRef}>
                <Condition
                    condition={musicQueue.length !== 0}
                    falsy={<Empty hint={t("panel.play_list_empty")}></Empty>}
                >
                    <div
                        className="playlist--music-list-scroll"
                        style={{
                            height: virtualController.totalHeight,
                        }}
                        tabIndex={-1}
                        onFocus={() => {
                            hotkeys.setScope("play-list");
                        }}
                        onBlur={() => {
                            hotkeys.setScope("all");
                        }}
                    >
                        {virtualController.virtualItems.map((virtualItem) => {
                            const musicItem = virtualItem.dataItem;
                            const rowIndex = virtualItem.rowIndex;
                            return (
                                <div
                                    key={virtualItem.rowIndex}
                                    style={{
                                        /**
                                         * absolute + left:0 但**没有 right/width** 时，宽度会退化成
                                         * 「按内容收缩」，行内的 `flex:1` 就没有可分配的剩余空间，
                                         * 三个操作按钮于是紧贴在歌名后面。
                                         * 补上 `right: 0` 让行铺满面板宽度，按钮才会被推到最右。
                                         */
                                        position: "absolute",
                                        left: 0,
                                        right: 0,
                                        top: virtualItem.top,
                                    }}
                                    draggable
                                    onDragStart={(e) => {
                                        startDrag(e, rowIndex, DRAG_TAG);
                                    }}
                                    onDoubleClick={() => {
                                        trackPlayer.playMusic(musicItem);
                                    }}
                                    onContextMenu={(e) => {
                                        if (
                                            activeItems.size > 1
                                        ) {
                                            const selectedItems: IMusic.IMusicItem[] = [];

                                            activeItems.forEach(item => {
                                                selectedItems.push(musicQueue[item]);
                                            });

                                            showMusicContextMenu(
                                                selectedItems,
                                                e.clientX,
                                                e.clientY,
                                                { isPlayQueue: true, navigate },
                                            );
                                        } else {
                                            lastActiveIndexRef.current = virtualItem.rowIndex;
                                            setActiveItems(new Set([virtualItem.rowIndex]));
                                            showMusicContextMenu(
                                                musicItem,
                                                e.clientX,
                                                e.clientY,
                                                { isPlayQueue: true, navigate },
                                            );
                                        }
                                    }}
                                    onClick={() => {
                                        // 如果点击的时候按下shift
                                        if (hotkeys.shift) {
                                            let start = lastActiveIndexRef.current;
                                            let end = virtualItem.rowIndex;

                                            if (start >= end) {
                                                [start, end] = [end, start];
                                            }

                                            if (end > musicQueue.length) {
                                                end = musicQueue.length - 1;
                                            }
                                            setActiveItems(
                                                new Set(
                                                    Array.from({ length: end - start + 1 }, (_, i) => start + i),
                                                ),
                                            );
                                        } else if (hotkeys.ctrl) {
                                            const newSet = new Set(activeItems);

                                            if (newSet.has(virtualItem.rowIndex)) {
                                                newSet.delete(virtualItem.rowIndex);
                                            } else {
                                                newSet.add(virtualItem.rowIndex);
                                            }
                                            setActiveItems(newSet);
                                        } else {
                                            setActiveItems(new Set([virtualItem.rowIndex]));
                                            lastActiveIndexRef.current = virtualItem.rowIndex;
                                        }
                                    }}
                                >
                                    <PlayListMusicItem
                                        key={getMediaPrimaryKey(musicItem)}
                                        isPlaying={isSameMedia(currentMusic, musicItem)}
                                        isActive={
                                            activeItems.has(virtualItem.rowIndex)
                                        }
                                        musicItem={musicItem}
                                    ></PlayListMusicItem>

                                    <IfTruthy condition={rowIndex === 0}>
                                        <DragReceiver
                                            position="top"
                                            rowIndex={0}
                                            tag={DRAG_TAG}
                                            insideTable
                                            onDrop={onDrop}
                                        ></DragReceiver>
                                    </IfTruthy>
                                    <DragReceiver
                                        position="bottom"
                                        rowIndex={rowIndex + 1}
                                        tag={DRAG_TAG}
                                        onDrop={onDrop}
                                    ></DragReceiver>
                                </div>
                            );
                        })}
                    </div>
                </Condition>
            </div>
        </Base>
    );
}

interface IPlayListMusicItemProps {
    isPlaying: boolean;
    musicItem: IMusic.IMusicItem;
    isActive?: boolean;
}

/**
 * 队列的一行 —— 布局**刻意对齐歌单列表**（`MusicList` 的标题单元格）：
 * 36px 圆角封面 + 歌名/作者上下两行，行尾三个操作按钮。
 *
 * 与歌单列表唯一的差别：操作按钮**常显**，不做 hover 才淡入。
 * 队列是操作密集的地方（听完就删、顺手收藏），藏起来要多一次悬停动作。
 */
function _PlayListMusicItem(props: IPlayListMusicItemProps) {
    const { isPlaying, musicItem, isActive } = props;
    const { t } = useTranslation();

    if (!musicItem) {
        return null;
    }

    const artwork = musicItem.artwork;

    return (
        <div
            className="play-list--music-item-container"
            style={{
                color: `var(--${isPlaying ? "primaryColor" : "textColor"})`,
            }}
            data-active={isActive}
            data-playing={isPlaying}
        >
            <div className="playlist--cover" data-empty={!artwork}>
                {artwork ? (
                    <img src={artwork} alt="" loading="lazy" draggable={false} />
                ) : (
                    <SvgAsset iconName="musical-note"></SvgAsset>
                )}
            </div>
            <div className="playlist--text-group">
                <div className="playlist--title" title={musicItem?.title}>
                    {musicItem?.title ?? "-"}
                </div>
                <div className="playlist--artist" title={musicItem?.artist}>
                    {/*
                     * 歌手名可点击进歌手页。
                     *
                     * 外层 `.playlist--artist` 与 `title` 保留（`index.scss` 的字号/次级色/
                     * 单行省略都挂在这里）；没有歌手时仍显示 `-`，和原来一致。
                     */}
                    {musicItem?.artist ? (
                        <ArtistLinks
                            artist={musicItem.artist}
                            songTitle={musicItem.title}
                        />
                    ) : (
                        "-"
                    )}
                </div>
            </div>
            <div className="playlist--ops">
                <div className="playlist--op">
                    <MusicFavorite musicItem={musicItem} size={16}></MusicFavorite>
                </div>
                <div className="playlist--op">
                    <MusicDownloaded musicItem={musicItem} size={16}></MusicDownloaded>
                </div>
                <button
                    type="button"
                    className="playlist--op playlist--op-btn"
                    title={t("common.remove")}
                    onClick={(e) => {
                        // 别让点击冒泡到行上（会把这一行选中、甚至触发双击播放）
                        e.stopPropagation();
                        trackPlayer.removeMusic(musicItem);
                    }}
                >
                    <SvgAsset iconName="x-mark" size={16}></SvgAsset>
                </button>
            </div>
        </div>
    );
}

const PlayListMusicItem = memo(
    _PlayListMusicItem,
    (prev, curr) =>
        prev.isPlaying === curr.isPlaying &&
        prev.musicItem === curr.musicItem &&
        prev.isActive === curr.isActive,
);

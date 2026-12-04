import { useCurrentMusic, usePlayerState, useRepeatMode } from "@renderer/core/track-player/hooks";
import { PlayerState, RepeatMode } from "@/common/constant";
import trackPlayer from "@renderer/core/track-player";
import SvgAsset from "@/renderer/components/SvgAsset";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import MusicFavorite from "@/renderer/components/MusicFavorite";
import CountBadge from "@/renderer/components/CountBadge";
import { useSongSocial } from "@renderer/core/media-source/useSongSocial";
import { useActualSongSource } from "@renderer/core/media-source/useActualSongSource";
import { formatBadgeCount, parseCountText } from "@/renderer/utils/format-count";
import { getPlatformMeta } from "@/common/platform-meta";
import { showPanel } from "@/renderer/components/Panel";
import { enterFoliaMode } from "@renderer/core/folia/mode";
/* 只引 store：PlayerControls 是 MusicDetail 的子组件，直接 import 父组件会成环 */
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import PlayerProgress from "./PlayerProgress";
import PlayerVolume from "./PlayerVolume";
import PlayerQuality from "./PlayerQuality";
import PlayerSource from "./PlayerSource";

import "./index.scss";

/**
 * 播放页底部控制条（按 QQ音乐排布）
 *
 * 左：喜欢、评论
 * 中：播放模式、上一首、播放/暂停、下一首、音量；下方是进度条
 * 右：音质、速、词、播放队列、平台标签、音源
 */
export default function PlayerControls() {
    const playerState = usePlayerState();
    const currentMusic = useCurrentMusic();
    const repeatMode = useRepeatMode();

    /**
     * 收藏数 / 评论数：一次解析同时拿两个（收藏数固定走 QQ 音乐，
     * 评论数走有评论能力的平台，跨平台时先搜同曲）。见 `useSongSocial`。
     */
    const { favoriteText, commentCount } = useSongSocial(currentMusic);
    /**
     * 平台标签显示**实际取址平台**，不是歌单来源平台。
     *
     * 汽水歌单里的歌跨平台兜底到网易云时，这里必须显示「网易云」——
     * 和播放条上的 `PlatformPill` 保持一致；显示「汽水」会让人误以为汽水能直接播放。
     */
    const actualSource = useActualSongSource(currentMusic);
    const platformMeta = getPlatformMeta(actualSource.platform || currentMusic?.platform);
    const commentBadgeText =
        typeof commentCount === "number" && commentCount > 0
            ? formatBadgeCount(commentCount)
            : "";

    const favoriteCount = parseCountText(favoriteText);
    const favoriteBadgeText =
        favoriteCount === null ? "" : formatBadgeCount(favoriteCount);

    const isPlaying = playerState === PlayerState.Playing;


    return (
        <div className="player-controls">
            <div className="player-controls--row">
                {/* 左组 */}
                <div className="player-controls--side player-controls--left">
                    {/*
                     * 收藏数（平台侧收藏人数，只读）压在红心右上角，不再单独占一格。
                     * 只有 QQ 音乐有这份数据；拿不到时角标不渲染，红心位置不变。
                     */}
                    <span
                        className="pc-favorite-with-badge"
                        title={favoriteText ? `收藏 ${favoriteText}` : undefined}
                    >
                        <MusicFavorite
                            musicItem={currentMusic}
                            size={18}
                            color="rgba(255,255,255,0.78)"
                            activeColor="var(--detailPrimary)"
                        ></MusicFavorite>
                        <CountBadge text={favoriteBadgeText}></CountBadge>
                    </span>
                    <button
                        className="pc-btn pc-comment-btn"
                        title={commentBadgeText ? `评论 ${commentBadgeText}` : "评论"}
                        onClick={() => {
                            showPanel("MusicComment", {
                                musicItem: currentMusic,
                            });
                        }}
                    >
                        <SvgAsset iconName="chat-bubble-left-ellipsis" />
                        <CountBadge text={commentBadgeText}></CountBadge>
                    </button>
                </div>

                {/* 中间：播放模式 + 三个主按钮 + 音量；下方进度条 */}
                <div className="player-controls--center">
                    <div className="player-controls--center-row">
                        {/* 播放模式：放在上一首左边 */}
                        <button
                            className="pc-btn"
                            title={
                                repeatMode === RepeatMode.Loop
                                    ? "单曲循环"
                                    : repeatMode === RepeatMode.Shuffle
                                        ? "随机播放"
                                        : "列表循环"
                            }
                            onClick={() => {
                                const next =
                                    repeatMode === RepeatMode.Loop
                                        ? RepeatMode.Shuffle
                                        : repeatMode === RepeatMode.Shuffle
                                            ? RepeatMode.Queue
                                            : RepeatMode.Loop;
                                trackPlayer.setRepeatMode(next);
                            }}
                        >
                            <SvgAsset
                                iconName={
                                    // 注意图标名和内容是反的：带数字 1 的是 repeat-song.svg
                                    repeatMode === RepeatMode.Loop
                                        ? "repeat-song"
                                        : repeatMode === RepeatMode.Shuffle
                                            ? "shuffle"
                                            : "repeat-song-1"
                                }
                            />
                        </button>

                        <button
                            className="pc-btn pc-btn--skip"
                            title="上一首"
                            onClick={() => trackPlayer.skipToPrev("prev")}
                        >
                            <SvgAsset iconName="skip-left" />
                        </button>
                        <button
                            className="pc-btn pc-btn--play"
                            title={isPlaying ? "暂停" : "播放"}
                            onClick={() => {
                                if (isPlaying) {
                                    trackPlayer.pause("button");
                                } else {
                                    trackPlayer.resume();
                                }
                            }}
                        >
                            <SvgAsset iconName={isPlaying ? "pause" : "play"} />
                        </button>
                        <button
                            className="pc-btn pc-btn--skip"
                            title="下一首"
                            onClick={() => trackPlayer.skipToNext("next")}
                        >
                            <SvgAsset iconName="skip-right" />
                        </button>

                        {/* 音量：放在下一首右边 */}
                        <PlayerVolume />
                    </div>
                    <PlayerProgress />
                </div>

                {/* 右组 */}
                <div className="player-controls--side player-controls--right">
                    {/* 音质切换（原来是音量的位置） */}
                    <PlayerQuality />

                    {/* 平台标签：显示**实际取址平台**（跨平台兜底后是目标平台） */}
                    {currentMusic ? (
                        <span className="pc-platform" title={platformMeta.name}>
                            {/*
                             * 只放原生 app icon —— 与播放条（`MusicBar/widgets/Extra`）保持一致：
                             * 平台名去掉，鼠标悬停仍能通过 title 看到全名。
                             * 改造前是「app icon + 平台名」两段，会把右组挤宽。
                             */}
                            <PlatformIcon
                                platform={actualSource.platform || currentMusic.platform}
                                size={16}
                            />
                        </span>
                    ) : null}

                    <button
                        className="pc-btn"
                        title="播放队列"
                        onClick={() => showPanel("PlayList")}
                    >
                        <SvgAsset iconName="playlist" />
                    </button>

                    {/* 音源：显示当前用的是哪个脚本 */}
                    <PlayerSource />

                    {/* Folia：切换成整窗歌词可视化模式（同窗口，尺寸不变）。
                        必须先把播放页收起来：MusicDetail 是挂在 body 上的 fixed 覆盖层，
                        它不关的话 Folia 画面会被整块盖住，用户以为「点了没反应」。 */}
                    <button
                        className="pc-btn pc-folia-btn"
                        title="Folia 歌词可视化"
                        onClick={() => {
                            musicDetailShownStore.setValue(false);
                            enterFoliaMode("main");
                        }}
                    >
                        <span className="pc-folia-letter">F</span>
                    </button>
                </div>
            </div>
        </div>
    );
}

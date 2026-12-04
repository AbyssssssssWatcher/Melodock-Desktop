import SvgAsset from "@/renderer/components/SvgAsset";
import "./index.scss";
import trackPlayer from "@renderer/core/track-player";
import { useTranslation } from "react-i18next";
import { PlayerState, RepeatMode } from "@/common/constant";
import { usePlayerState, useRepeatMode, useVolume } from "@renderer/core/track-player/hooks";
import SwitchCase from "@/renderer/components/SwitchCase";
import Slider from "rc-slider";
import { useState } from "react";
import Condition from "@/renderer/components/Condition";

/**
 * 播放控件（居中区域）
 *
 * 排布：循环 · 上一首 · 播放/暂停 · 下一首 · 音量
 *
 * 循环与音量原来在右侧「其它按钮」区，按参考稿挪到播放键两侧 ——
 * 它们属于「播放控制」，和音质/源这类「信息与选择」不是一类。
 */
export default function Controller() {
    const playerState = usePlayerState();
    const { t } = useTranslation();

    return (
        <div className="music-controller">
            <RepeatBtn />
            <div
                className="skip controller-btn"
                title={t("music_bar.previous_music")}
                onClick={() => {
                    trackPlayer.skipToPrev("prev");
                }}
            >
                <SvgAsset iconName="skip-left"></SvgAsset>
            </div>
            <div
                className="play-or-pause controller-btn primary-btn"
                onClick={() => {
                    if (playerState === PlayerState.Playing) {
                        trackPlayer.pause("button");
                    } else {
                        trackPlayer.resume();
                    }
                }}
            >
                <SvgAsset iconName={playerState !== PlayerState.Playing ? "play" : "pause"}></SvgAsset>
            </div>
            <div
                className="skip controller-btn"
                title={t("music_bar.next_music")}
                onClick={() => {
                    trackPlayer.skipToNext("next");
                }}
            >
                <SvgAsset iconName="skip-right"></SvgAsset>
            </div>
            <VolumeBtn />
        </div>
    );
}

/** 播放模式：单曲循环 → 列表循环 → 随机 */
function RepeatBtn() {
    const repeatMode = useRepeatMode();
    const { t } = useTranslation();

    return (
        <div
            className="controller-btn"
            onClick={() => {
                trackPlayer.toggleRepeatMode();
            }}
            title={
                repeatMode === RepeatMode.Loop
                    ? t("media.music_repeat_mode_loop")
                    : repeatMode === RepeatMode.Queue
                        ? t("media.music_repeat_mode_queue")
                        : t("media.music_repeat_mode_shuffle")
            }
        >
            <SwitchCase.Switch switch={repeatMode}>
                <SwitchCase.Case case={RepeatMode.Loop}>
                    {/* 图标名和内容是反的：带数字 1 的其实是 repeat-song.svg */}
                    <SvgAsset iconName="repeat-song" size={20}></SvgAsset>
                </SwitchCase.Case>
                <SwitchCase.Case case={RepeatMode.Queue}>
                    <SvgAsset iconName="repeat-song-1" size={20}></SvgAsset>
                </SwitchCase.Case>
                <SwitchCase.Case case={RepeatMode.Shuffle}>
                    <SvgAsset iconName="shuffle" size={20}></SvgAsset>
                </SwitchCase.Case>
            </SwitchCase.Switch>
        </div>
    );
}

/** 音量：悬停出竖向滑条，点击静音/恢复 */
function VolumeBtn() {
    const volume = useVolume();
    const [showBubble, setShowBubble] = useState(false);
    const { t } = useTranslation();

    return (
        <div
            className="controller-btn"
            role="button"
            onMouseOver={() => {
                setShowBubble(true);
            }}
            onMouseOut={() => {
                setShowBubble(false);
            }}
            /**
             * 滚轮调节音量（用户反馈：主页播放栏音量不跟滚轮）。
             *
             * 步长 5%：触控板一次滚动 deltaY 常常只有 1~3，按像素线性调会「滚不动」，
             * 所以统一按方向走固定步长；`stopPropagation` 防止同时滚动页面。
             */
            onWheel={(event) => {
                event.stopPropagation();
                if (event.deltaY === 0) {
                    return;
                }
                const step = event.deltaY > 0 ? -0.05 : 0.05;
                const next = Math.min(1, Math.max(0, volume + step));
                trackPlayer.setVolume(Number(next.toFixed(2)));
            }}
            onClick={() => {
                trackPlayer.setVolume(volume === 0 ? 1 : 0);
            }}
        >
            <Condition condition={showBubble}>
                <div
                    className="volume-bubble-container shadow backdrop-color"
                    onClick={(event) => {
                        event.stopPropagation();
                    }}
                >
                    <div className="volume-slider-container">
                        <Slider
                            vertical
                            min={0}
                            max={1}
                            step={0.01}
                            onChange={(value) => {
                                trackPlayer.setVolume(value as number);
                            }}
                            value={volume}
                            styles={{
                                track: { background: "var(--primaryColor)" },
                                handle: {
                                    height: 12,
                                    width: 12,
                                    marginLeft: -4,
                                    borderColor: "var(--primaryColor)",
                                },
                                rail: { background: "#d8d8d8" },
                            }}
                        ></Slider>
                    </div>
                    <div className="volume-slider-tag">{(volume * 100).toFixed(0)}%</div>
                </div>
            </Condition>
            <SvgAsset
                title={volume === 0 ? t("music_bar.unmute") : t("music_bar.mute")}
                iconName={volume === 0 ? "speaker-x-mark" : "speaker-wave"}
                size={20}
            ></SvgAsset>
        </div>
    );
}

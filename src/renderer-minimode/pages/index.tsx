import { useEffect, useState } from "react";
import SvgAsset from "@/renderer/components/SvgAsset";
import DefaultCover from "@/renderer/components/DefaultCover";
import { PlayerState } from "@/common/constant";

import "./index.scss";
import { useTranslation } from "react-i18next";
import { useUserPreference } from "@/renderer/utils/user-perference";
import { appWindowUtil } from "@shared/utils/renderer";
import messageBus, { useAppStatePartial } from "@shared/message-bus/renderer/extension";


export default function MinimodePage() {
    const [hover, setHover] = useState(false);
    const currentMusicItem = useAppStatePartial("musicItem");
    const playerState = useAppStatePartial("playerState");
    const lyricItem = useAppStatePartial("parsedLrc");

    const { t } = useTranslation();
    const [showTranslation] = useUserPreference("showTranslation");

    /** 封面缺失 / 加载失败 → 用代码绘制的主题化占位图（不再用固定内置图片） */
    const [coverFailed, setCoverFailed] = useState(false);
    useEffect(() => {
        setCoverFailed(false);
    }, [currentMusicItem?.id, currentMusicItem?.artwork]);
    const hasCover = Boolean(currentMusicItem?.artwork) && !coverFailed;

    const textContent = (
        <div className="text-container">
            <span>
                {lyricItem?.lrc || currentMusicItem?.title || t("media.unknown_title")}
            </span>
            {showTranslation ? <span>{lyricItem?.translation}</span> : null}
        </div>
    );

    const options = (
        <div className="options-container">
            <div
                role="button"
                className="close-button"
                onClick={() => {
                    appWindowUtil.setMinimodeWindow(false);
                    appWindowUtil.showMainWindow();
                }}
            >
                <SvgAsset iconName="x-mark"></SvgAsset>
            </div>
            <div
                role="button"
                className="option-item"
                onClick={() => {
                    messageBus.sendCommand("SkipToPrevious");
                }}
            >
                <SvgAsset iconName="skip-left"></SvgAsset>
            </div>
            <div
                role="button"
                className="option-item"
                onClick={() => {
                    messageBus.sendCommand(
                        "TogglePlayerState",
                    );
                }}
            >
                <SvgAsset
                    iconName={playerState === PlayerState.Playing ? "pause" : "play"}
                ></SvgAsset>
            </div>

            <div
                role="button"
                className="option-item"
                onClick={() => {
                    messageBus.sendCommand("SkipToNext");
                }}
            >
                <SvgAsset iconName="skip-right"></SvgAsset>
            </div>
        </div>
    );

    return (
        <div className="minimode-page-container">
            <div
                className="minimode-header-container"
                onMouseEnter={() => {
                    setHover(true);
                }}
                onMouseLeave={() => {
                    setHover(false);
                }}
            >
                <div className="mini-mode-header-background-mask"></div>
                <div
                    className="mini-mode-header-background"
                    style={{
                        backgroundImage: hasCover ? `url(${currentMusicItem?.artwork})` : undefined,
                    }}
                ></div>
                {hasCover ? (
                    <img
                        title={
                            (currentMusicItem?.title || t("media.unknown_title")) +
                            " - " +
                            (currentMusicItem?.artist || t("media.unknown_artist"))
                        }
                        draggable="false"
                        className="album-container"
                        src={currentMusicItem?.artwork}
                        onError={() => setCoverFailed(true)}
                        onDoubleClick={() => {
                            appWindowUtil.showMainWindow();
                        }}
                    />
                ) : (
                    <DefaultCover className="album-container" variant="song" />
                )}
                <div className="body-container">{hover ? options : textContent}</div>
            </div>
        </div>
    );
}

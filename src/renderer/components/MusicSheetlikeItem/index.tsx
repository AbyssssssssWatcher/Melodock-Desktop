import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import "./index.scss";
import albumImg from "@/assets/imgs/album-cover.jpg";
import Condition from "../Condition";
import dayjs from "dayjs";
import SvgAsset from "../SvgAsset";
import PlatformCoverBadge from "../PlatformCoverBadge";
import { normalizeNumber } from "@/common/normalize-util";
import { memo } from "react";
import { isCN } from "@/shared/i18n/renderer";

interface IMusicSheetlikeItemProps {
    mediaItem: IMusic.IMusicSheetItem;
    onClick?: (mediaItem: IMusic.IMusicSheetItem) => void;
    /**
     * 是否在**封面右上角**标注来源平台（原生 app icon）。
     *
     * 给所有多平台混排的调用方开：搜索页（专辑 / 歌单结果四平台混在一个网格里，
     * 不标来源时同名专辑会出现好几张一模一样的卡片）、首页「猜你喜欢」/「收藏歌单」。
     *
     * 本地 / 未知平台没有官方图标，`PlatformCoverBadge` 返回 `null`，不留空角标。
     */
    showPlatform?: boolean;
}

function MusicSheetlikeItem(props: IMusicSheetlikeItemProps) {
    const { mediaItem, onClick, showPlatform = false } = props;

    return (
        <div
            className="components--albumlike-item-container"
            role="button"
            onClick={() => {
                onClick?.(mediaItem);
            }}
        >
            <div className="album-img-wrapper">
                <img
                    src={mediaItem?.artwork || mediaItem?.coverImg || albumImg}
                    onError={setFallbackAlbum}
                    loading='lazy'
                ></img>
                {/* 来源平台角标：封面右上角，原生 icon + 半透明底（见 PlatformCoverBadge） */}
                {showPlatform ? (
                    <PlatformCoverBadge platform={mediaItem?.platform} />
                ) : null}
                <Condition
                    condition={
                        mediaItem?.playCount || mediaItem?.worksNum || mediaItem?.createAt
                    }
                >
                    <div className="album-play-info">
                        {mediaItem?.createAt ? (
                            dayjs(mediaItem.createAt).format("YYYY-MM-DD")
                        ) : (
                            <div></div>
                        )}
                        <div className="play-count">
                            <Condition condition={mediaItem?.playCount}>
                                <SvgAsset iconName={"headphone"} size={14}></SvgAsset>
                                {normalizeNumber(mediaItem?.playCount, !isCN())}
                            </Condition>
                        </div>
                    </div>
                </Condition>
            </div>
            <div className="media-info">
                <div className="title" title={mediaItem?.title}>
                    {mediaItem?.title}
                </div>
                <div className="author" title={mediaItem?.artist ?? mediaItem?.description}>
                    <span className="author-text">
                        {mediaItem?.artist ?? mediaItem?.description ?? ""}
                    </span>
                </div>
            </div>
        </div>
    );
}

export default memo(
    MusicSheetlikeItem,
    (prev, curr) =>
        prev.mediaItem === curr.mediaItem &&
        prev.onClick === curr.onClick &&
        // 不比较这个布尔的话，搜索页把 showPlatform 打开后卡片不会重渲染，角标永远不出现
        prev.showPlatform === curr.showPlatform,
);

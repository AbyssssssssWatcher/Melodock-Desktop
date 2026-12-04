import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import "./index.scss";
import albumImg from "@/assets/imgs/album-cover.jpg";
import PlatformIcon from "../PlatformIcon";
import { memo } from "react";

interface IArtistItemProps {
    artistItem: IArtist.IArtistItem;
    onClick?: (artistItem: IArtist.IArtistItem) => void;
    /**
     * 是否在歌手名旁标注**来源平台角标**。
     *
     * 只给搜索页用：同一个歌手在四个平台上各有一条记录，不标来源时
     * 看起来像同一个人被重复列了好几遍。
     */
    showPlatform?: boolean;
}

function ArtistItem(props: IArtistItemProps) {
    const { artistItem, onClick, showPlatform = false } = props;

    return (
        <div
            className="components--artist-item-container"
            role="button"
            onClick={() => {
                onClick?.(artistItem);
            }}
        >
            <div className="artist-img-wrapper">
                <img
                    src={artistItem?.avatar || albumImg}
                    onError={setFallbackAlbum}
                ></img>
                {/* <Condition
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
                {normalizeNumber(mediaItem?.playCount)}
              </Condition>
            </div>
          </div>
        </Condition> */}
            </div>
            <div className="media-info">
                <div className="title-row">
                    <span className="title" title={artistItem?.name}>
                        {artistItem?.name}
                    </span>
                    {showPlatform ? (
                        <PlatformIcon
                            className="title-platform"
                            platform={artistItem?.platform}
                            size={14}
                        />
                    ) : null}
                </div>
                <div className="desc" title={artistItem?.description?.replace?.("\\n", "\n")}>
                    {(artistItem?.description ?? "").split("\\n").map((item, index) => (
                        <div key={index}>{item}</div>
                    ))}
                </div>
            </div>
        </div>
    );
}

export default memo(
    ArtistItem,
    (prev, curr) =>
        prev.artistItem === curr.artistItem &&
        prev.onClick === curr.onClick &&
        // 不比较这个布尔的话，搜索页把 showPlatform 打开后卡片不会重渲染，角标永远不出现
        prev.showPlatform === curr.showPlatform,
);

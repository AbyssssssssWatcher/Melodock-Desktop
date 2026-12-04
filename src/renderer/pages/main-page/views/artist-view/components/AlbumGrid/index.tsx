/**
 * @file artist-view/components/AlbumGrid/index.tsx
 * @description
 * 专辑分区的网格卡片：封面 + 专辑名 + 年份，点击进专辑页。
 *
 * 卡片样式对齐 `recommend-sheets-view` 的歌单卡片（同一套 `aspect-ratio: 1` 封面、
 * 同样的悬停位移与字号），这样两个页面的网格观感一致，不另发明一套。
 */

import type {
    IRemoteAlbum,
    IRemoteAlbumBrief,
} from "@shared/platform-adapter/main/types";
import PlatformCoverBadge from "@/renderer/components/PlatformCoverBadge";
import SvgAsset from "@/renderer/components/SvgAsset";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import { resolveAlbumYear } from "../../hooks/artist-sections";
import "./index.scss";

interface IAlbumGridProps {
    /**
     * 专辑列表（已去重）。
     *
     * 只读这里的展示字段（platform / id / title / artwork / publishDate），
     * 所以接收**摘要**而不是完整专辑 —— 首页「私藏专辑」只有摘要，
     * 完整的 `IRemoteAlbum` 结构上兼容摘要，两个调用方共用同一个组件。
     */
    albums: readonly (IRemoteAlbum | IRemoteAlbumBrief)[];
    /** 打开某张专辑 */
    onOpen: (album: IRemoteAlbum | IRemoteAlbumBrief) => void;
    /**
     * 封面右上角是否显示来源平台图标（原生 app icon，默认 `false`）。
     *
     * 只有**多平台混排**的调用方需要开：首页「私藏专辑」、搜索结果的专辑 / 歌单、
     * 「专辑」页（`/main/account-albums`）。歌手页的专辑天然同平台（页头就是平台名），
     * 开了纯属噪声。
     *
     * 未知平台 / 本地专辑没有官方图标，`PlatformCoverBadge` 返回 `null`，不留空角标。
     */
    showPlatform?: boolean;
}

/**
 * 专辑网格。
 *
 * @param props 网格属性
 * @returns 卡片网格
 */
export default function AlbumGrid(props: IAlbumGridProps) {
    const { albums, onOpen, showPlatform = false } = props;

    return (
        <div className="artist-view--album-grid">
            {albums.map((album) => {
                const year = resolveAlbumYear(album.publishDate);
                return (
                    <button
                        key={`${album.platform}:${album.id}`}
                        type="button"
                        className="artist-view--album-card"
                        title={album.title}
                        onClick={() => {
                            onOpen(album);
                        }}
                    >
                        <div className="artist-view--album-cover">
                            {album.artwork ? (
                                <img
                                    src={album.artwork}
                                    alt=""
                                    loading="lazy"
                                    draggable={false}
                                    onError={setFallbackAlbum}
                                />
                            ) : (
                                <div className="artist-view--album-cover-fallback">
                                    <SvgAsset iconName="album" />
                                </div>
                            )}
                            {/* 封面右上角的平台角标：不占位、不改封面比例 */}
                            {showPlatform ? (
                                <PlatformCoverBadge platform={album.platform} />
                            ) : null}
                        </div>
                        <span className="artist-view--album-title">{album.title}</span>
                        {/*
                         * 年份**始终渲染**（拿不到时是空串）：
                         * 网格是 `align-items: stretch`，同排卡片靠内容撑高；没有年份的卡
                         * 若整行不渲染就会比邻居矮一行。空串 + `min-height` 占位既能等高，
                         * 又不会留下可见的「未知年份」噪音。
                         */}
                        <span className="artist-view--album-year">{year ?? ""}</span>
                    </button>
                );
            })}
        </div>
    );
}

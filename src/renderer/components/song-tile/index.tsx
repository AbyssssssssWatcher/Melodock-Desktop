/**
 * @file components/song-tile/index.tsx
 * @description
 * 首页账号卡片区（猜你喜欢 / 私人FM）用的**歌曲卡片**。
 *
 * 之前这段 JSX 直接写死在 `home-view/index.tsx` 里（inline `song-tile`），
 * 第二个调用方出现时就变成了两份样式、两份键盘处理。这里抽成公共组件：
 * 样式独立成 `index.scss`，行为（点击 / Enter / 空格）只写一次。
 *
 * ## 为什么用 `div[role=button]` 而不是 `<button>`
 *
 * 歌手名要渲染成可点击的 `ArtistLinks`（内部是 `<button>`），
 * `<button>` 里嵌 `<button>` 是非法 DOM 嵌套 —— React 会在开发环境报
 * validateDOMNesting，读屏/键盘语义也会乱。整块可点的行在项目里统一用
 * `div[role=button]`（见 `MusicList` 的行），这里对齐同一套写法。
 */

import ArtistLinks from "../ArtistLinks";
import PlatformCoverBadge from "../PlatformCoverBadge";
import SvgAsset from "../SvgAsset";
import "./index.scss";

export interface ISongTileProps {
    /** 要展示的歌曲 */
    musicItem: IMusic.IMusicItem;
    /** 点击整块（播放 / 选中），由调用方决定行为 */
    onClick?: (musicItem: IMusic.IMusicItem) => void;
    /**
     * 是否在封面右上角标注来源平台（原生 app icon，20×20 圆角小方块）。
     *
     * 跨平台混排时必须开：`wy` / `tx` / `kg` 的条目挨在一起，
     * 不标来源时用户点开才发现音源对不上。未知平台（插件音源 / 本地）
     * 没有官方图标，`PlatformCoverBadge` 返回 `null`，不会留下空角标。
     */
    showPlatform?: boolean;
    /** 额外 class（调用方控制宽度 / 排列） */
    className?: string;
}

/**
 * 歌曲卡片：封面 + 歌名 + 可点击歌手名。
 *
 * @param props 组件属性
 * @returns 卡片元素
 */
export default function SongTile(props: ISongTileProps) {
    const { musicItem, onClick, showPlatform = false, className } = props;
    const { title, artist, artwork, platform } = musicItem;

    return (
        <div
            className={`song-tile ${className ?? ""}`.trim()}
            role="button"
            tabIndex={0}
            onClick={() => {
                onClick?.(musicItem);
            }}
            onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                    // 空格默认会滚动页面，先拦掉再当成「按下」
                    event.preventDefault();
                    onClick?.(musicItem);
                }
            }}
            title={`${title} - ${artist}`}
        >
            <div className="song-tile--cover">
                {artwork ? (
                    <img src={artwork} alt="" loading="lazy" draggable={false} />
                ) : (
                    <div className="song-tile--cover-fallback">
                        <SvgAsset iconName="musical-note" />
                    </div>
                )}
                {showPlatform ? <PlatformCoverBadge platform={platform} /> : null}
            </div>
            <div className="song-tile--meta">
                <span className="song-tile--title">{title}</span>
                {/* 歌手名可点击进歌手页；外层 span 只负责排版与省略 */}
                <span className="song-tile--artist">
                    <ArtistLinks artist={artist} songTitle={title} />
                </span>
            </div>
        </div>
    );
}
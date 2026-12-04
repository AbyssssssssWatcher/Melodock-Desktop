/**
 * @file renderer/components/MusicFavoriteCount/index.tsx
 * @description
 * 收藏数（红心 + 数字），样式参考 QQ 音乐：紧挨收藏按钮的一颗小心 + 一串小字。
 *
 * ## 只读展示，不可点击
 * 这是**平台侧的收藏人数**，不是「我收藏了没有」（那个是 `MusicFavorite`）。
 * 两者长得像但语义完全不同，所以这里不做任何交互。
 *
 * ## 数据只有 QQ 音乐有，但不再只对 QQ 的歌曲可见
 * 收藏数接口是 QQ 音乐独占的（`wy` / `kw` 网页端没有这个数字）。以前这里只查
 * 「实际播放平台」，于是网易云的歌永远没有收藏数；现在 `useSongSocial`
 * 会先跨平台找到 QQ 音乐上的同曲再取数。
 *
 * 拿不到（没匹配到同曲 / 请求失败）时返回 `null` —— **不显示 0、不显示占位、
 * 不在界面上解释平台差异**：解释了反而是噪音。
 */
import SvgAsset from "@/renderer/components/SvgAsset";
import { useSongSocial } from "@/renderer/core/media-source/useSongSocial";
import "./index.scss";

interface IMusicFavoriteCountProps {
    /** 歌曲（跨平台匹配需要 `title` / `artist` / `duration`） */
    musicItem?: IMusic.IMusicItem | null;
    /** 字号（默认 12px）：要比歌名小一档，不能抢视觉 */
    size?: number;
    /** 颜色（默认次级正文色；深色播放页要显式给白色系） */
    color?: string;
}

export default function MusicFavoriteCount(props: IMusicFavoriteCountProps) {
    const { musicItem, size = 12, color } = props;
    // 收藏数固定来自 QQ 音乐；不是 QQ 的歌会先跨平台搜同曲（见 `useSongSocial`）
    const { favoriteText } = useSongSocial(musicItem);

    // 平台没有这个数据（或还在加载）：整块不渲染，不留空位
    if (!favoriteText) {
        return null;
    }

    return (
        <span
            className="music-favorite-count"
            title={`收藏 ${favoriteText}`}
            style={{ fontSize: size, color: color ?? "var(--textColor)" }}
        >
            {/*
             * 心形复用现有 SvgAsset（`heart`），不新画 SVG。
             * 尺寸/颜色走 CSS（`svg { width: 1em }` + `color: inherit`）：
             * SvgAsset 的 memo 只比较 iconName，改 size/color 不会重新渲染。
             */}
            <SvgAsset iconName="heart" />
            <span className="music-favorite-count--text">{favoriteText}</span>
        </span>
    );
}

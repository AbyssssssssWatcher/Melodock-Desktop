import SvgAsset from "../SvgAsset";
import MusicSheet from "@/renderer/core/music-sheet";

interface IMusicFavoriteProps {
    musicItem: IMusic.IMusicItem;
    size: number;
    /** 未收藏时的颜色（默认跟随正文色）。播放页深色底上要显式给白色 */
    color?: string;
    /** 已收藏时的颜色（默认红色） */
    activeColor?: string;
}

export default function MusicFavorite(props: IMusicFavoriteProps) {
    const { musicItem, size, color, activeColor } = props;
    const isFav = MusicSheet.frontend.useMusicIsFavorite(musicItem);

    /**
     * 只有这里（用户**主动点♥️**）才让「同步到平台账号」弹提示。
     *
     * 其它落点（Folia 收藏命令 / 批量收藏 / 备份恢复）一律静默同步：
     * 那几处要么有自己的反馈，要么一提示就是几十条 toast。
     */
    const syncOptions = { notify: true } as const;

    return (
        <div
            role="button"
            onClick={(e) => {
                e.stopPropagation();
                if (isFav) {
                    MusicSheet.frontend.removeMusicFromFavorite(musicItem, syncOptions);
                } else {
                    MusicSheet.frontend.addMusicToFavorite(musicItem, syncOptions);
                }
            }}
            onDoubleClick={(e) => {
                e.stopPropagation();
            }}
            style={{
                color: isFav ? activeColor ?? "#ff4d4f" : color ?? "var(--textColor)",
                width: size,
                height: size,
            }}
        >
            <SvgAsset
                iconName={isFav ? "heart" : "heart-outline"}
                size={size}
            ></SvgAsset>
        </div>
    );
}

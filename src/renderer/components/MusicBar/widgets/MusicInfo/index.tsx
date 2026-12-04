import SvgAsset from "@/renderer/components/SvgAsset";
import DefaultCover from "@/renderer/components/DefaultCover";
import "./index.scss";

import { useEffect, useState } from "react";
import { secondsToDuration } from "@/common/time-util";
import MusicFavorite from "@/renderer/components/MusicFavorite";
import MusicDetail, { useMusicDetailShown } from "@/renderer/components/MusicDetail";
import { useTranslation } from "react-i18next";
import { useCurrentMusic, useProgress } from "@renderer/core/track-player/hooks";
import { useSongSocial } from "@renderer/core/media-source/useSongSocial";
import CountBadge from "@renderer/components/CountBadge";
import {
    formatBadgeCount,
    formatCount,
    parseCountText,
} from "@/renderer/utils/format-count";
import { hidePanel, showPanel } from "@renderer/components/Panel";
import MusicDownloaded from "@renderer/components/MusicDownloaded";
import ArtistLinks from "@/renderer/components/ArtistLinks";
import MarqueeText from "@/renderer/components/MarqueeText";

export default function MusicInfo() {
    const musicItem = useCurrentMusic();
    const musicDetailShown = useMusicDetailShown();

    /**
     * 封面加载失败标记。
     *
     * 没有封面时**不再塞一张固定图片**（旧的内置图与白蓝主题冲突、也跟不上
     * 用户自定义主题色），改用 `DefaultCover` 按主题变量现画；
     * 地址存在但加载失败（平台图挂了 / 本地文件被移走）同样落到占位图。
     */
    const [coverFailed, setCoverFailed] = useState(false);
    useEffect(() => {
        setCoverFailed(false);
    }, [musicItem?.id, musicItem?.artwork]);

    /**
     * 评论数 / 收藏数：一次解析同时拿两个（见 `useSongSocial`）。
     *
     * 以前是两个 hook，各自只问「实际播放平台」—— 于是网易云的歌只有评论数、
     * QQ 的歌只有收藏数，每首歌永远缺一半。现在收藏数固定走 QQ 音乐、
     * 评论数走有评论能力的平台，跨平台时先搜同曲再取数。
     *
     * hook 放在组件顶层（不能在 `musicItem` 的空判断之后调用）：
     * `musicItem` 为 `null` 时它自己会返回空对象。
     */
    const { favoriteText, commentCount } = useSongSocial(musicItem);
    /**
     * 只有**大于 0** 才拿文案去渲染。
     *
     * `formatCount` 是纯格式化函数：`formatCount(0)` 就是 `"0"`（0 条评论是真实值，
     * 不该在格式化层被吞掉）。而展示上「0 条评论」既没信息又白占位置，
     * 所以「要不要显示 0」这个决定放在这里 —— 判 `"0"` 的真假是不行的，它是真值。
     */
    const commentCountText =
        typeof commentCount === "number" && commentCount > 0
            ? formatCount(commentCount)
            : "";
    /**
     * 角标文案（压在图标右上角）。
     *
     * 和上面的 tooltip 文案**不是一套规则**：角标位置只有 4 个字符，
     * 超过 100 万一律封顶 `99w+`（见 `formatBadgeCount`）；tooltip 里
     * 保留精确的 `1.2万`，悬浮时才看得见。
     */
    const commentBadgeText =
        typeof commentCount === "number" && commentCount > 0
            ? formatBadgeCount(commentCount)
            : "";

    /**
     * 收藏数：平台给的是 `"5700w+"` 这种已经压缩过的文案，先还原成数字
     * 再走 `formatBadgeCount` 封顶。解析不了（没匹配到 QQ 音乐的同曲）就是空串 → 不显示角标。
     */
    const favoriteCount = parseCountText(favoriteText);
    const favoriteBadgeText =
        favoriteCount === null ? "" : formatBadgeCount(favoriteCount);

    const { t } = useTranslation();

    function toggleMusicDetail() {
        if (musicDetailShown) {
            MusicDetail.hide();
        } else {
            MusicDetail.show();
            hidePanel();
        }
    }

    return (
        <div className="music-info-outer-container">
            <div data-detail-shown={musicDetailShown} className="music-info-content-container">
                <div className="music-info-container">
                    {!musicItem ? null : (
                        <>
                            {musicItem.artwork && !coverFailed ? (
                                <img
                                    role="button"
                                    className="music-cover"
                                    crossOrigin="anonymous"
                                    src={musicItem.artwork}
                                    onError={() => setCoverFailed(true)}
                                />
                            ) : (
                                <DefaultCover className="music-cover" variant="song" />
                            )}

                            <div
                                className="open-detail"
                                role="button"
                                title={musicDetailShown ? t("music_bar.close_music_detail_page") : t("music_bar.open_music_detail_page")}
                                onClick={toggleMusicDetail}
                            >
                                <SvgAsset
                                    iconName={
                                        musicDetailShown ? "chevron-double-down" : "chevron-double-up"
                                    }
                                ></SvgAsset>
                            </div>
                            <div className="music-info">
                                <div className="music-title">
                                    {/*
                                     * 歌名：超出可视区后循环左滚。
                                     *
                                     * 容器（`.music-title`）由 grid 的第一列限宽，右沿正好停在
                                     * 收藏按钮的左沿 —— 歌名再长也不会盖到收藏 / 评论上面。
                                     */}
                                    <MarqueeText>
                                        <span
                                            role="button"
                                            onClick={toggleMusicDetail}
                                            title={musicItem.title}
                                        >
                                            {musicItem.title}
                                        </span>
                                    </MarqueeText>
                                </div>
                                <div className="music-artist">
                                    {/*
                                     * 歌手名：与歌名同一套跑马灯，同一列宽。
                                     *
                                     * 可点击进歌手页的能力由 `ArtistLinks` 提供；它不渲染外层容器，
                                     * 所以外层宽度约束交给 `.music-artist`（grid 第一列）与
                                     * `MarqueeText`（`flex: 1; min-width: 0`）。
                                     */}
                                    <MarqueeText>
                                        <ArtistLinks
                                            artist={musicItem.artist}
                                            songTitle={musicItem.title}
                                        />
                                    </MarqueeText>
                                </div>

                                {/*
                                 * 动作按钮**整体**是一块不可压缩的独立节点（grid 第二列，
                                 * 宽度由内容决定）。歌名 / 歌手名都在第一列里，右沿天然对齐到
                                 * 这一块的左沿，长文本既不会重叠按钮，也不会把按钮挤出可视区。
                                 */}
                                <div className="music-info-actions">
                                    {/*
                                     * 收藏数（平台侧的「收藏人数」，只读）压在收藏图标的右上角。
                                     * 以前是一颗小心 + 一串数字并排，现在数字叠在图标外沿（用户参考图），
                                     * 不再额外占宽度 —— 歌手名的可用空间反而更宽了。
                                     * 只有 QQ 音乐有这份数据，其余平台不渲染角标。
                                     */}
                                    <span
                                        className="music-favorite-with-badge"
                                        title={favoriteText ? `收藏 ${favoriteText}` : undefined}
                                    >
                                        <MusicFavorite musicItem={musicItem} size={18}></MusicFavorite>
                                        <CountBadge text={favoriteBadgeText}></CountBadge>
                                    </span>
                                    {/* 评论入口：和收藏同一行、同尺寸，垂直方向自然对齐 */}
                                    <div
                                        className="music-comment-btn"
                                        role="button"
                                        title={
                                            commentCountText
                                                ? `查看评论（${commentCountText}）`
                                                : "查看评论"
                                        }
                                        onClick={() => {
                                            showPanel("MusicComment", {
                                                musicItem: musicItem,
                                                coverHeader: true,
                                            });
                                        }}
                                    >
                                        <SvgAsset iconName="chat-bubble-left-ellipsis" size={18}></SvgAsset>
                                        {/*
                                         * 评论数：角标贴在图标右上角（绝对定位，不占布局）。
                                         * 拿不到就整块不渲染（不显示 0 / 不显示 `--`）。
                                         */}
                                        <CountBadge text={commentBadgeText}></CountBadge>
                                    </div>
                                </div>
                            </div>
                        </>
                    )}
                </div>
            </div>
            <div data-detail-shown={musicDetailShown}
                className="music-info-content-container music-info-operations-container">
                <div
                    className="open-detail"
                    role="button"
                    title={musicDetailShown ? t("music_bar.close_music_detail_page") : t("music_bar.open_music_detail_page")}
                    onClick={toggleMusicDetail}
                >
                    <SvgAsset
                        iconName={
                            musicDetailShown ? "chevron-double-down" : "chevron-double-up"
                        }
                    ></SvgAsset>
                </div>
                <MusicFavorite musicItem={musicItem} size={22}></MusicFavorite>
                <MusicDownloaded musicItem={musicItem} size={22}></MusicDownloaded>
                <div role="button"
                    className="music-info-op-comment"
                    /*
                     * 评论入口。
                     *
                     * 以前这里有 `data-disabled={!PluginManager.isSupportFeatureMethod(platform, "getMusicComments")}`，
                     * 而全局样式 `div[role="button"][data-disabled]` 会带上 `pointer-events: none` ——
                     * 落雪音源脚本全都不实现 `getMusicComments`，所以这个按钮对所有脚本歌曲
                     * **永远点不动**（而且看起来只是灰了一点，很难发现是逻辑问题）。
                     *
                     * 现在评论走平台适配器，能不能取到只有请求后才知道，事先无法判定，
                     * 所以不再预先禁用；取不到时由面板显示「无法获取评论」。
                     *
                     * 传的是 `musicItem`（当前播放的歌）：面板内部会用
                     * `useActualSongSource` 换成**实际播放平台**再查，所以这里不需要预处理。
                     */
                    onClick={() => {
                        showPanel("MusicComment", {
                            musicItem: musicItem,
                            coverHeader: true,
                        });
                    }}>
                    <SvgAsset iconName="chat-bubble-left-ellipsis" size={22}></SvgAsset>
                    {/* 评论数角标：压在图标右上角，绝对定位不改变 22×22 的命中区 */}
                    <CountBadge text={commentBadgeText}></CountBadge>
                </div>
                <div className="music-info-operation-divider"></div>
                <Progress></Progress>
            </div>
        </div>
    );
}

function Progress() {
    const { currentTime, duration } = useProgress();
    return (
        <div className="progress">
            {isFinite(duration)
                ? `${secondsToDuration(currentTime)}/${secondsToDuration(duration)}`
                : null}
        </div>
    );
}

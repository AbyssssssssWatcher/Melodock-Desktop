import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import albumImg from "@/assets/imgs/album-cover.jpg";
import "./index.scss";
import Condition, { IfTruthy } from "@/renderer/components/Condition";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import dayjs from "dayjs";
import SvgAsset from "@renderer/components/SvgAsset";
import { showModal } from "@renderer/components/Modal";
import MusicSheet from "@renderer/core/music-sheet";
import { dialogUtil } from "@shared/utils/renderer";
import { toast } from "react-toastify";
import { getPlatformMeta } from "@/common/platform-meta";
import PlatformIcon from "@renderer/components/PlatformIcon";
import ArtistLinks from "@/renderer/components/ArtistLinks";
import { toSheetPlatform } from "@/renderer/core/artist";

interface IProps {
    musicSheet: IMusic.IMusicSheetItem;
    musicList: IMusic.IMusicItem[];
    hidePlatform?: boolean;
    /**
     * 隐藏「更换封面」入口。
     *
     * 只给**没有落库实体**的虚拟歌单用（首页 feed 页）：
     * 那里的 songSheet 是临时造的，换封面无处保存。默认 `false`，其它页面行为不变。
     */
    hideCoverEdit?: boolean;
    /** 操作按钮组：挂在封面右侧信息栏的底部，与封面底边齐平 */
    actions?: React.ReactNode;
}

export default function Header(props: IProps) {
    const { musicSheet, musicList, hidePlatform, hideCoverEdit = false, actions } = props;
    const containerRef = useRef<HTMLDivElement>();
    const { t } = useTranslation();

    /**
     * 任何歌单都能换封面。
     *
     * 值写进 `customCover` 而不是 `artwork`：订阅/聚合歌单同步时会被平台的
     * 封面覆盖回来，写 artwork 等于白改。展示时 customCover 优先。
     *
     * `hideCoverEdit` 是给虚拟歌单（feed 页）的显式开关 —— 那里没有可写的歌单实体。
     */
    const canEditCover = Boolean(musicSheet?.id) && !hideCoverEdit;

    /** 平台胶囊（与播放栏同款：品牌色 + 中文名；不再显示 wy/tx 代号） */
    const platformMeta = musicSheet?.platform ? getPlatformMeta(musicSheet.platform) : null;

    /**
     * 换封面。
     *
     * 存进去的是 `melodock-file://` 协议地址而不是 `file:///`：
     * 页面加载 file:// 资源会被跨域策略拦掉（静默不出图）。
     */
    const pickLocalCover = async () => {
        try {
            const result = await dialogUtil.showOpenDialog({
                title: "选择歌单封面",
                buttonLabel: "使用",
                filters: [
                    { extensions: ["jpg", "jpeg", "png", "webp", "gif"], name: "图片" },
                ],
            });
            if (result.canceled || !result.filePaths?.[0]) {
                return;
            }
            const filePath = result.filePaths[0].replace(/\\/g, "/");
            const url = `melodock-file://local/?p=${encodeURIComponent(filePath)}`;
            // 交给裁剪器：用户自己缩放、定位，确定后写回 customCover
            showModal("ImageCropper", {
                src: url,
                onDone: async (dataUrl: string) => {
                    await MusicSheet.frontend.updateSheet(musicSheet.id, {
                        customCover: dataUrl,
                    });
                    toast.success("封面已更新");
                },
            });
        } catch (e) {
            toast.error(`更换失败：${(e as Error)?.message ?? "未知错误"}`);
        }
    };

    /**
     * 打开封面选择：本地图片 **或** 歌单内歌曲封面。
     *
     * 用户明确要求「除了本地图片，也能用歌单里某首歌的封面」。歌曲封面直接取
     * `musicList[i].artwork`（远程 URL / 本地地址都能直接当 `customCover`），
     * 不需要再裁一次。
     */
    const openCoverPicker = () => {
        showModal("SongCoverPicker", {
            musicList,
            onPickLocal: () => {
                void pickLocalCover();
            },
            onDone: async (cover: string) => {
                try {
                    await MusicSheet.frontend.updateSheet(musicSheet.id, {
                        customCover: cover,
                    });
                    toast.success("封面已更新");
                } catch (e) {
                    toast.error(`更换失败：${(e as Error)?.message ?? "未知错误"}`);
                }
            },
        });
    };

    return (
        <div className="music-sheetlike-view--header-container" ref={containerRef}>
            <div className="sheet-cover-container">
                <img
                    draggable={false}
                    src={
                        musicSheet?.customCover ??
                        musicSheet?.artwork ??
                        musicSheet?.coverImg ??
                        albumImg
                    }
                    onError={setFallbackAlbum}
                    alt={musicSheet?.title}></img>
                {canEditCover ? (
                    <button
                        type="button"
                        className="sheet-cover-edit"
                        title="更换封面"
                        onClick={openCoverPicker}
                    >
                        <SvgAsset iconName="pencil-square"></SvgAsset>
                        <span>更换封面</span>
                    </button>
                ) : null}
            </div>
            <div className="sheet-info-container">
                <div className="title-container">
                    <div className="title">
                        {musicSheet?.title ?? t("media.unknown_title")}
                    </div>
                </div>

                {/* 简介行：平台标识放在行首（原生 app icon + 平台名，改造前是自绘的彩色描边文字） */}
                <div className="description-line">
                    {platformMeta && !hidePlatform ? (
                        <span className="sheet-platform-tag" title={platformMeta.name}>
                            <PlatformIcon
                                platform={musicSheet?.platform}
                                size={14}
                                showLabel
                                short={false}
                            />
                        </span>
                    ) : null}
                    {musicSheet?.description ? (
                        <div
                            className="info-container description-container"
                            data-fold="true"
                            title={musicSheet.description}
                            onClick={(e) => {
                                const dataset = e.currentTarget.dataset;
                                dataset.fold = dataset.fold === "true" ? "false" : "true";
                            }}
                        >
                            {t("media.media_description")}： {musicSheet.description}
                        </div>
                    ) : null}
                </div>

                <Condition condition={musicSheet?.createAt || musicSheet?.playCount}>
                    <div className="info-container">
                        <IfTruthy condition={musicSheet?.playCount}>
                            <span>{t("media.media_play_count")} {musicSheet?.playCount}</span>
                        </IfTruthy>

                        <IfTruthy condition={musicSheet?.createAt}>
                            <span>{t("media.media_create_at")} {dayjs(musicSheet?.createAt).format("YYYY-MM-DD")}</span>
                        </IfTruthy>
                    </div>
                </Condition>

                <Condition condition={musicSheet?.artist}>
                    <div className="info-container">
                        {/*
                         * 专辑页 / 歌单页页头的歌手名可点击进歌手页。
                         * 「歌手：」这个前缀标签和 `.info-container` 的排版保持不变，
                         * 只把后面的纯文本换成 `ArtistLinks`（多人会被拆开并逐个可点）。
                         */}
                        <span>
                            {t("media.media_type_artist")}{" "}
                            {/* 歌单/专辑页头没有「当前播放哪首歌」的上下文，传不了 songTitle，
                                只能单靠名字解析（歧义消解那层用不上）。 */}
                            <ArtistLinks artist={musicSheet?.artist} />
                        </span>
                    </div>
                </Condition>

                {/* 按钮组贴底：CSS 用 margin-top:auto 把它压到封面底边 */}
                {actions ? <div className="sheet-actions-slot">{actions}</div> : null}
            </div>


        </div>
    );
}

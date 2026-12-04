import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import Base from "../Base";
import "./index.scss";
import { toast } from "react-toastify";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import albumImg from "@/assets/imgs/album-cover.jpg";
import addImg from "@/assets/imgs/add.png";
import { hideModal, showModal } from "../..";
import { Trans, useTranslation } from "react-i18next";

interface IAddMusicToSheetProps {
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[];
}

export default function AddMusicToSheet(props: IAddMusicToSheetProps) {
    const { musicItems } = props;
    const { t } = useTranslation();

    const allSheets = MusicSheet.frontend.useAllSheets();
    return (
        <Base withBlur={false}>
            <div className="modal--add-music-to-sheet-container shadow backdrop-color">
                <Base.Header>
                    <span>
                        {t("modal.add_to_my_sheets")}{" "}
                        <span className="music-length">
                            (
                            <Trans
                                i18nKey={"modal.total_music_num"}
                                values={{
                                    number: Array.isArray(musicItems) ? musicItems.length : 1,
                                }}
                            ></Trans>
                            )
                        </span>
                    </span>
                </Base.Header>
                <div className="music-sheets">
                    <div
                        className="sheet-item"
                        role="button"
                        onClick={() => {
                            showModal("AddNewSheet", {
                                initMusicItems: musicItems,
                            });
                        }}
                    >
                        <img src={addImg}></img>
                        <span>{t("modal.create_local_sheet")}</span>
                    </div>
                    {allSheets.map((sheet) => (
                        <div
                            className="sheet-item"
                            key={sheet.id}
                            role="button"
                            onClick={() => {
                                /**
                                 * ⚠️ 不能 fire-and-forget（原先是直接调用、立刻 `hideModal()`）。
                                 *
                                 * 那种写法有两个静默失败：
                                 * 1. 加歌抛错时没人 catch，用户看到的是「弹层关了 = 成功了」，
                                 *    实际一首都没进去；
                                 * 2. 无条件关弹层，失败后用户还得从入口重新点一遍，才能选另一个歌单。
                                 *
                                 * 现在：**成功才关**，失败留在弹层上并给出原因 —— 用户可以直接
                                 * 点旁边的歌单重试。成功**不**弹 toast：这个模板的入口不止一处
                                 * （`MusicList` 行操作与右键菜单、`MusicSheetlikeView` 批量添加、
                                 * 专辑页收藏、导入弹层、插件管理页），成功提示会到处冒泡。
                                 */
                                MusicSheet.frontend
                                    .addMusicToSheet(musicItems, sheet.id)
                                    .then(() => {
                                        hideModal();
                                    })
                                    .catch((error) => {
                                        toast.error(
                                            `加入歌单失败：${
                                                (error as Error)?.message ?? "未知错误"
                                            }`,
                                        );
                                    });
                            }}
                        >
                            <img
                                src={sheet.artwork ?? albumImg}
                                onError={setFallbackAlbum}
                            ></img>
                            <span>
                                {sheet.id === defaultSheet.id
                                    ? t("media.default_favorite_sheet_name")
                                    : sheet.title}
                            </span>
                        </div>
                    ))}
                </div>
            </div>
        </Base>
    );
}

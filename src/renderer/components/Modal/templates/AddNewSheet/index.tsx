import { useCallback } from "react";
import MusicSheet from "@/renderer/core/music-sheet";
import debounce from "@/common/debounce";
import { toast } from "react-toastify";
import { hideModal } from "../..";
import SimpleInputWithState from "../SimpleInputWithState";
import { useTranslation } from "react-i18next";
import { CommonConst } from "@/common/constant";

interface IProps {
    initMusicItems: IMusic.IMusicItem | IMusic.IMusicItem[];
}

export default function AddNewSheet(props: IProps) {
    const { t } = useTranslation();

    const onCreateNewSheetClick = useCallback(
        debounce(async (newSheetName) => {
            try {
                const newSheet = await MusicSheet.frontend.addSheet(newSheetName);
                /**
                 * `frontend.addSheet` 内部是 `try { ... } catch {}`：建库失败时
                 * **不抛错，而是返回 `undefined`**。不判这一下，下一行就会抛一个
                 * `Cannot read properties of undefined` —— 用户看到的仍然只有
                 * 一句「创建失败」，还是不知道到底哪里错了。
                 */
                if (!newSheet?.id) {
                    throw new Error("新建歌单失败，请稍后重试");
                }
                if (props?.initMusicItems) {
                    await MusicSheet.frontend.addMusicToSheet(
                        props.initMusicItems,
                        newSheet.id,
                    );
                }
                // 全部成功才关弹层
                hideModal();
            } catch (error) {
                /**
                 * 原来是 `catch { console.log("创建失败") }` —— 纯静默：
                 * 用户点了「创建」，弹层没关、也没有任何提示，只能靠猜。
                 * 现在给出原因并**保持弹层打开**（用户可以直接改名重试，
                 * 关掉等于让他从入口再走一遍）。
                 */
                toast.error(
                    `创建歌单失败：${(error as Error)?.message ?? "未知错误"}`,
                );
            }
        }, 500),
        [],
    );

    return (
        <SimpleInputWithState
            title={t("modal.create_local_sheet")}
            onOk={onCreateNewSheetClick}
            placeholder={t("modal.create_local_sheet_placeholder")}
            maxLength={CommonConst.NEW_SHEET_NAME_LENGTH_LIMIT}
            okText={t("common.create")}
        ></SimpleInputWithState>
    );
}

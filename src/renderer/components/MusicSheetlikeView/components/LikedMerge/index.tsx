/**
 * @file components/MusicSheetlikeView/components/LikedMerge/index.tsx
 * @description
 * 「我喜欢」页头入口按钮：**「平台♥️歌曲管理」**。
 *
 * ## 改造史（别再改回去）
 *
 * 改造前这里是一个「点一下就把各平台『我喜欢』拉进来并合并」的直接按钮。
 * 用户真机反馈第 4 条要求把它升级成**可配置的管理弹窗**：
 * 先选平台顺序 / 勾选要拉哪几家 / 开不开同步，再点「同步」才真正拉取合并。
 *
 * 所以本组件现在**只负责一个按钮 + 打开弹窗**，真正的配置与同步在
 * `../PlatformLikeManager`（弹窗内容）与 `core/like-sync/merge-liked.ts`（编排）里。
 *
 * ## 只在这个页面出现
 *
 * 由 `MusicSheetlikeView` 按 `musicSheet.id === defaultSheet.id` 决定是否挂载
 * （见 `index.tsx` 的 `favoriteAction`）—— 平台歌单 / 专辑 / 榜单上摆这个按钮语义是错的。
 */

import { useTranslation } from "react-i18next";

import SvgAsset from "@/renderer/components/SvgAsset";
import { showModal } from "@/renderer/components/Modal";

import PlatformLikeManagerDialog from "../PlatformLikeManager";

interface ILikedMergeActionProps {
    /**
     * 本地「我喜欢」当前条目（可选）。
     *
     * 弹窗内部优先用 `useMusicSheet` 的实时列表；这里仅作首帧兜底。
     */
    localSongs?: IMusic.IMusicItem[];
}

/**
 * 「平台♥️歌曲管理」入口按钮。
 *
 * @param props 见 {@link ILikedMergeActionProps}
 * @returns 按钮元素
 */
export default function LikedMergeAction(props: ILikedMergeActionProps) {
    const { localSongs = [] } = props;
    const { t } = useTranslation();

    const openManager = (): void => {
        showModal("Base", {
            defaultClose: true,
            withBlur: false,
            children: <PlatformLikeManagerDialog localSongs={localSongs} />,
        });
    };

    return (
        <div
            role="button"
            data-type="normalButton"
            title={t("like_sync.platform_manager_entry_tooltip")}
            onClick={openManager}
        >
            <SvgAsset iconName="heart"></SvgAsset>
            <span>{t("like_sync.platform_manager_entry_button")}</span>
        </div>
    );
}

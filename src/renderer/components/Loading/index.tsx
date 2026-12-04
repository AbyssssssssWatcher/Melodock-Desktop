import { useTranslation } from "react-i18next";
import BrandLoading from "@/renderer/components/BrandLoading";
import "./index.scss";

/**
 * 整页 / 整块的加载占位。
 *
 * 图形部分用品牌动画（三音符跳动，见 `BrandLoading`）：整页加载是最显眼的等待场景，
 * 用品牌 mark 比三个竖条转圈更能说明「这是 MeloDock 在加载」。
 * 节奏与原先的竖条一致（1.2s 一轮），换成动画后等待感不会变慢。
 *
 * 搜索页首屏（`search-view` 的 `falsy={<Loading />}`）与歌单详情首屏
 * （`MusicSheetlikeView` 的 `falsy={<Loading />}`）都挂在它上面。
 */
interface ILoadingProps {
    text?: string
}
export default function Loading(props: ILoadingProps) {
    const { t } = useTranslation();

    return (
        <div className="loading-container">
            <div className="loading-container--glyph">
                <BrandLoading size={36} label={props.text ?? t("common.loading")} />
            </div>
            <span>{props.text ?? t("common.loading")}</span>
        </div>
    );
}

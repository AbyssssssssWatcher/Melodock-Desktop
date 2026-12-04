import SvgAsset, { SvgAssetIconNames } from "@/renderer/components/SvgAsset";
import "./index.scss";

interface IProps {
    selected?: boolean;
    onClick?: () => void;
    onContextMenu?: (...args: any) => void;
    iconName?: SvgAssetIconNames;
    /** 用图片代替图标（歌单列表拿封面当图标用） */
    iconUrl?: string;
    title?: string;
}

export default function ListItem(props: IProps) {
    const { selected, onClick, iconName, iconUrl, title, onContextMenu } = props ?? {};
    return (
        <div
            onClick={onClick}
            onContextMenu={onContextMenu}
            title={title}
            role="button"
            className="side-bar--list-item-container"
            data-selected={selected}
        >
            {iconUrl ? (
                <img className="side-bar--list-item-cover" src={iconUrl} alt="" />
            ) : iconName ? (
                <SvgAsset iconName={iconName}></SvgAsset>
            ) : null}
            <span>{title ?? ""}</span>
        </div>
    );
}

/**
 * @file artist-view/components/Placeholder/index.tsx
 * @description
 * 歌手页的通用空态 / 加载失败态（内容是「一块灰底 + 图标 + 一句话 + 可选按钮」）。
 *
 * 这一页有 5 处需要它：空壳歌手、地址不完整、没有歌曲、没有专辑、没有全部歌曲列表。
 * 之前这些样式散在 `index.scss` 里、结构在各处复制，改一次文案要动好几处；
 * 收成一个组件之后，新增一种空态只是多传一句话。
 */

import type { ReactNode } from "react";
import SvgAsset, { type SvgAssetIconNames } from "@/renderer/components/SvgAsset";
import "./index.scss";

interface IPlaceholderProps {
    /** 图标名 */
    icon: SvgAssetIconNames;
    /** 标题（可选；空壳歌手用，其余只有一句话） */
    title?: string;
    /** 正文 */
    desc: string;
    /** 第二行小字（可选） */
    sub?: string;
    /** 右下角的操作按钮（可选） */
    action?: ReactNode;
    /** 是否撑满一屏（整页空态用；列表位置的空态不用） */
    fullHeight?: boolean;
}

/**
 * 空态块。
 *
 * @param props 空态属性
 * @returns 空态
 */
export default function Placeholder(props: IPlaceholderProps) {
    const { icon, title, desc, sub, action, fullHeight = false } = props;

    return (
        <div
            className="artist-view--placeholder"
            data-full-height={fullHeight ? "true" : "false"}
        >
            <span className="artist-view--placeholder-icon">
                <SvgAsset iconName={icon} />
            </span>
            {title ? <h1 className="artist-view--placeholder-title">{title}</h1> : null}
            <p className="artist-view--placeholder-desc">{desc}</p>
            {sub ? <p className="artist-view--placeholder-sub">{sub}</p> : null}
            {action}
        </div>
    );
}

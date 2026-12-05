/**
 * @file renderer/components/FeedSourcePicker/FeedSourceEntry.tsx
 * @description
 * feed 页（每日推荐 / 热歌速递 / 新歌推荐）工具行里的「来源」入口。
 *
 * 点击后打开**小窗**（`showModal("Base", …)` + `FeedSourceWindow`），
 * 不再是原来的气泡：气泡放不下 5 个带原生图标的来源 + 拖动手柄。
 *
 * 这里只负责「打开窗口」，配置读写全在窗口里（见 {@link ./FeedSourceWindow}）。
 */

import { useTranslation } from "react-i18next";

import SvgAsset from "@renderer/components/SvgAsset";
import { showModal } from "@renderer/components/Modal";
import type { FeedKind } from "@renderer/core/home-feed";

import FeedSourceWindow from "./FeedSourceWindow";
import "./index.scss";

export interface IFeedSourceEntryProps {
    /** 栏目（决定窗口里列出哪些来源） */
    kind: FeedKind;
    /** 窗口关闭且期间改过配置时触发一次（调用方清缓存 + 重取） */
    onChanged?: (next: string[]) => void;
}

export default function FeedSourceEntry(props: IFeedSourceEntryProps) {
    const { kind, onChanged } = props;
    const { t } = useTranslation();

    return (
        <div
            role="button"
            className="option-button feed-source-entry--trigger"
            data-type="normalButton"
            title={t("feed.source_window_title")}
            onClick={() => {
                showModal("Base", {
                    defaultClose: true,
                    withBlur: false,
                    children: <FeedSourceWindow kind={kind} onChanged={onChanged} />,
                });
            }}
        >
            <SvgAsset iconName="language" />
            <span>{t("feed.source_short")}</span>
        </div>
    );
}

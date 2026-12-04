import "./index.scss";
import ListItem from "../ListItem";
import { useMatch, useNavigate } from "react-router-dom";
import { Disclosure } from "@headlessui/react";
import MusicSheet from "@/renderer/core/music-sheet";
import { localPluginName } from "@/common/constant";
import { showContextMenu } from "@/renderer/components/ContextMenu";
import { useTranslation } from "react-i18next";
import { showModal } from "@/renderer/components/Modal";
import SvgAsset from "@/renderer/components/SvgAsset";

/**
 * 「我的订阅」分组。
 *
 * 之前这里显示的是旧版 `starredMusicSheets`（平台歌单收藏），
 * 导致通过「收藏到订阅歌单」保存的歌单反而出现在「我的收藏」里。
 * 现在统一按 `type === "subscribed"` 归类。
 *
 * **聚合歌单（`type === "aggregate"`）也归到这一组**：它是多个来源的组合，
 * 语义上属于「订阅」而不是「收藏」（聚合为收藏的形态仍然可手动删歌，
 * 但那由歌单页的 `aggregateMode` 能力开关控制，不影响侧栏归类）。
 */
export default function StarredSheets() {
    const sheetIdMatch = useMatch("/main/musicsheet/:platform/:sheetId");
    const currentPlatform = sheetIdMatch?.params?.platform;
    const currentSheetId = sheetIdMatch?.params?.sheetId;

    const allSheets = MusicSheet.frontend.useAllSheets();
    /** 排序与封面沿用现有逻辑：聚合歌单只是「多一个入口」，不额外排序 */
    const subscribedSheets = allSheets.filter(
        (item) =>
            item.type === "subscribed" ||
            item.type === "aggregate" ||
            item.sourceUrl ||
            item.sourceListId ||
            (item.platform && item.platform !== localPluginName),
    );
    const navigate = useNavigate();
    const { t } = useTranslation();

    return (
        <div className="side-bar-container--starred-sheets">
            <Disclosure defaultOpen>
                <Disclosure.Button className="title" as="div" role="button">
                    <div
                        className="my-sheets"
                        title="我的订阅是在线歌单：启动 / 打开 / 点「更新」时同步源歌单的增删，不能手动改内容"
                    >
                        {t("side_bar.starred_sheets")}
                    </div>
                    <div
                        role="button"
                        className="option-btn"
                        title="新增聚合歌单：勾选歌单合并；全选订阅时可选择「聚合为订阅」持续同步"
                        onClick={(e) => {
                            e.stopPropagation();
                            showModal("CreateAggregateSheet");
                        }}
                    >
                        <SvgAsset iconName="plus-circle" size={16}></SvgAsset>
                    </div>
                </Disclosure.Button>
                <Disclosure.Panel>
                    {subscribedSheets.map((item) => (
                        <ListItem
                            key={item.id}
                            iconUrl={item.customCover || item.artwork || undefined}
                            iconName="musical-note"
                            onClick={() => {
                                if (
                                    !(
                                        currentSheetId === item.id &&
                                        currentPlatform === item.platform
                                    )
                                ) {
                                    navigate(
                                        `/main/musicsheet/${item.platform}/${item.id}`,
                                        { state: { sheetItem: item } },
                                    );
                                }
                            }}
                            onContextMenu={(e) => {
                                showContextMenu({
                                    x: e.clientX,
                                    y: e.clientY,
                                    menuItems: [
                                        {
                                            // 聚合歌单没有「订阅」关系（它是本地生成的多源组合），
                                            // 这里只能整条删除，措辞要跟上，别让用户以为还能恢复订阅。
                                            title:
                                                item.type === "aggregate"
                                                    ? "删除聚合歌单"
                                                    : "取消订阅",
                                            icon: "trash",
                                            onClick() {
                                                MusicSheet.frontend.removeSheet(item.id);
                                            },
                                        },
                                    ],
                                });
                            }}
                            selected={
                                currentSheetId === item.id &&
                                currentPlatform === item.platform
                            }
                            title={item.title}
                        ></ListItem>
                    ))}
                </Disclosure.Panel>
            </Disclosure>
        </div>
    );
}

import { Tab } from "@headlessui/react";
import "./index.scss";
import Downloaded from "./components/Downloaded";
import Downloading from "./components/Downloading";
import { useTranslation } from "react-i18next";
import { usePageStateMemory } from "@renderer/core/navigation/navigation-hierarchy";

/**
 * 下载管理。
 *
 * Tab 选中项走**会话级记忆**：离开下载页（例如点进某首歌的专辑页）再回来，
 * 仍停在原来的「已下载 / 下载中」页签（需求：一级页返回不重置 tab）。
 */
export default function DownloadView() {
    const { t } = useTranslation();
    const [tabIndex, setTabIndex] = usePageStateMemory<number>("download:tab", 0);

    return (
        <div
            id="page-container"
            className="page-container download-view--container"
        >
            <Tab.Group selectedIndex={tabIndex} onChange={setTabIndex}>
                <Tab.List className="tab-list-container">
                    <Tab as="div" className="tab-list-item">
                        {t("common.downloaded")}
                    </Tab>
                    <Tab as="div" className="tab-list-item">
                        {t("common.downloading")}
                    </Tab>
                </Tab.List>
                <Tab.Panels className={"tab-panels-container"}>
                    <Tab.Panel className="tab-panel-container">
                        <Downloaded></Downloaded>
                    </Tab.Panel>
                    <Tab.Panel className="tab-panel-container">
                        <Downloading></Downloading>
                    </Tab.Panel>
                </Tab.Panels>
            </Tab.Group>
        </div>
    );
}

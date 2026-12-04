import RadioGroupSettingItem from "../../components/RadioGroupSettingItem";
import CheckBoxSettingItem from "../../components/CheckBoxSettingItem";

import "./index.scss";
import { useTranslation } from "react-i18next";
import { getGlobalContext } from "@/shared/global-context/renderer";

/**
 * 常规设置。
 *
 * 只保留四项：关闭行为、任务栏缩略图（仅 Windows）、右键返回、最大历史长度。
 * 语言、软件更新、自动加载更多、歌单隐藏列已从界面移除：
 * - 语言固定中文（由主进程 i18n 初始化决定，见 `src/main/index.ts`）；
 * - 更新检查与自动加载更多不再提供开关，走默认行为。
 */
export default function Normal() {
    const { t } = useTranslation();

    return (
        <div className="setting-view--normal-container">
            <RadioGroupSettingItem
                label={t("settings.normal.close_behavior")}
                keyPath="normal.closeBehavior"
                options={[
                    "exit_app",
                    "minimize",
                ]}
                renderItem={(item) => t("settings.normal." + item)}
            ></RadioGroupSettingItem>
            {getGlobalContext().platform === "win32" ? (
                <RadioGroupSettingItem
                    label={t("settings.normal.taskbar_thumb")}
                    keyPath="normal.taskbarThumb"
                    options={[
                        "artwork",
                        "window",
                    ]}
                    renderItem={item => {
                        if (item === "artwork") {
                            return t("settings.normal.current_artwork");
                        } else {
                            return t("settings.normal.main_window");
                        }
                    }}

                ></RadioGroupSettingItem>
            ) : null}
            <CheckBoxSettingItem
                label={t("settings.normal.right_click_back")}
                keyPath="normal.rightClickBack"
            ></CheckBoxSettingItem>
            <RadioGroupSettingItem
                label={t("settings.normal.max_history_length")}
                keyPath="normal.maxHistoryLength"
                options={[15, 30, 50, 100, 200]}
            ></RadioGroupSettingItem>
        </div>
    );
}

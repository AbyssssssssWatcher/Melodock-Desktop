import "./index.scss";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { getGlobalContext } from "@/shared/global-context/renderer";
import checkUpdate from "@/renderer/utils/check-update";

/**
 * 软件更新页
 *
 * 默认不自动联网、不后台下载：只有用户点「检测更新」才发起一次检查。
 * 托管清单 URL 由环境变量 MELODOCK_UPDATE_MANIFEST_URL 注入（见 common/constant.ts），
 * 未配置时主进程的 appUpdateSources 为空数组，检查直接返回「无新版本」，
 * 界面降级为「提示手动下载新安装包覆盖安装」。
 *
 * 检测到新版本时复用已有的 `Modal/templates/Update` 弹窗：由用户确认是否更新，
 * 可「跳过此版本」或点「更新」打开下载链接（shellUtil.openExternal）。
 */
type CheckState = "idle" | "checking" | "found" | "none" | "error";

export default function Update() {
    const { t } = useTranslation();

    // 版本号与数据目录都取自主进程注入的全局上下文，不写死任何字面量：
    // 版本号跟随 package.json，userData 路径跟随系统账户与安装形态。
    const { appVersion, appPath } = getGlobalContext();
    const [state, setState] = useState<CheckState>("idle");

    const onCheck = async () => {
        if (state === "checking") return;
        setState("checking");
        try {
            // forceCheck=true：手动检查忽略「跳过此版本」，每次都如实报告。
            const found = await checkUpdate(true);
            setState(found ? "found" : "none");
        } catch {
            setState("error");
        }
    };

    const statusText =
        state === "found" ? t("settings.update.status_found")
        : state === "none" ? t("settings.update.status_none")
        : state === "error" ? t("settings.update.status_error")
        : null;

    return (
        <div className="setting-view--update-container">
            <div className="update-info-list">
                <div className="update-info-row">
                    <span className="update-info-label">
                        {t("settings.update.current_version")}
                    </span>
                    <span className="update-info-value">{appVersion}</span>
                </div>
                <div className="update-info-row">
                    <span className="update-info-label">
                        {t("settings.update.data_dir")}
                    </span>
                    <span className="update-info-value update-info-value--path">
                        {appPath.userData}
                    </span>
                </div>
            </div>

            <div className="update-check-row">
                <button
                    type="button"
                    className="update-check-button"
                    onClick={() => void onCheck()}
                    disabled={state === "checking"}
                >
                    {state === "checking"
                        ? t("settings.update.checking")
                        : t("settings.update.check_button")}
                </button>
                {statusText && (
                    <span className="update-check-status" data-state={state}>
                        {statusText}
                    </span>
                )}
            </div>

            <div className="update-block-title">
                {t("settings.update.how_to_update_title")}
            </div>
            <p className="update-paragraph">
                {t("settings.update.how_to_update")}
            </p>
            <p className="update-paragraph">{t("settings.update.data_kept")}</p>
            <p className="update-paragraph">{t("settings.update.clear_hint")}</p>

            <p className="update-note">{t("settings.update.uninstall_note")}</p>
        </div>
    );
}

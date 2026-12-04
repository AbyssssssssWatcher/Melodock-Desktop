// MeloDock：由「设置 → 软件更新」页的「检测更新」按钮手动调用（forceCheck=true）。
// 不自动联网、不后台下载；未配置托管清单 URL 时主进程 appUpdateSources 为空，
// 这里返回 false，界面降级为「提示手动下载新安装包覆盖安装」。
// 命中新版本时复用 Modal/templates/Update 弹窗，由用户确认是否更新。
import { compare } from "compare-versions";
import { showModal } from "../components/Modal";
import { getUserPreference } from "./user-perference";
import { appUtil } from "@shared/utils/renderer";

export default async function checkUpdate(forceCheck?: boolean) {
    /** checkupdate */
    const updateInfo = await appUtil.checkUpdate();
    if (updateInfo.update) {
        const skipVersion = getUserPreference("skipVersion");
        if (
            !forceCheck &&
      skipVersion &&
      compare(updateInfo.version, skipVersion, "<=")
        ) {
            return false;
        }
        showModal("Update", {
            currentVersion: updateInfo.version,
            update: updateInfo.update,
        });
        return true;
    }
    return false;
}

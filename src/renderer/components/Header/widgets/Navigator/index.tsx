import SvgAsset from "@/renderer/components/SvgAsset";
import "./index.scss";
import { useLocation, useNavigate } from "react-router-dom";
import MusicDetail, { isMusicDetailShown } from "@/renderer/components/MusicDetail";
import { useTranslation } from "react-i18next";
import { canNavigateBack, normalizeRoutePath } from "@renderer/core/navigation/page-levels";
import {
    navigateBack,
    navigationHierarchyStore,
} from "@renderer/core/navigation/navigation-hierarchy";

/**
 * 顶栏的「后退 / 前进」。
 *
 * ## 后退为什么不再用 `navigate(-1)`
 *
 * 浏览器历史是访问流水，不是页面层级。用户实测两类错误：
 * - 酷狗（首页筛选到酷狗）→ 某酷狗歌单 → 返回：回到首页但筛选/滚动被重置；
 * - 最近播放 → 首页 → QQ 某歌单 → 两次返回：第二次退回了「最近播放」，
 *   即从一个一级页返回另一个一级页。
 *
 * 现在后退走 {@link navigateBack} 的**层级模型**：二级页回父级页（并恢复滚动），
 * 一级页回首页；可点状态也由层级决定（首页禁用）。详见
 * `core/navigation/page-levels.ts`。
 *
 * ## 前进保留浏览器历史语义
 *
 * 返回用 `replace` 不新增历史条；前进按钮仍按真实历史判断，
 * 用户手动前进时回到之前真实访问过的页面（不会被层级模型伪造）。
 */
export default function HeaderNavigator() {
    const navigate = useNavigate();
    const location = useLocation();

    /**
     * `history.state` 可能是 `null`。
     *
     * 两类场景会遇到：
     * 1. **深链接启动**（`musicfree://...`，主进程 `handleDeepLink`）：窗口还没走过
     *    任何 `pushState`，state 就是空的；
     * 2. 外部脚本 / 调试工具直接改 `location.hash`，绕过了 react-router 的 `pushState`。
     *
     * 以前这里直接 `history.state.idx`，一旦为空整个 `<Header>` 抛错、
     * React 卸载整棵树，症状是**打开就是一片报错遮罩**，而报错信息只说
     * 「Cannot read properties of null」指不到根因。取不到就当 0（不能后退），
     * 比让整页崩掉合理得多。
     */
    const historyIdx = history.state?.idx ?? 0;
    const canGo = historyIdx < history.length - 1;

    /** 当前路由键 + 层级栈：共同决定「后退」是否可点 */
    const routePath = normalizeRoutePath(location.pathname, location.search);
    const hierarchy = navigationHierarchyStore.useValue();
    const canBack = canNavigateBack(routePath, hierarchy);

    const { t } = useTranslation();

    return (
        <div className="header-navigator">
            <div
                className="navigator-btn"
                data-disabled={!canBack}
                title={canBack ? t("app_header.nav_back") : undefined}
                role="button"
                onClick={() => {
                    if (isMusicDetailShown()) {
                        MusicDetail.hide();
                    } else {
                        // 层级返回：二级页 → 父级页（恢复滚动），一级页 → 首页
                        navigateBack(routePath, navigate);
                    }
                }}
            >
                <SvgAsset iconName="chevron-left"></SvgAsset>
            </div>
            <div
                className="navigator-btn"
                data-disabled={!canGo}
                title={canGo ? t("app_header.nav_forward") : undefined}
                onClick={() => {
                    if (isMusicDetailShown()) {
                        MusicDetail.hide();
                    } else {
                        navigate(1);
                    }
                }}
            >
                <SvgAsset iconName="chevron-right"></SvgAsset>
            </div>
        </div>
    );
}
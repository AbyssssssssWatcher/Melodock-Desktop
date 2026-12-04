import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import useAppConfig from "@/hooks/useAppConfig";
import MusicDetail, { isMusicDetailShown } from "@renderer/components/MusicDetail";
import { shouldHandleContextMenu } from "@renderer/core/navigation/right-click-back";
import { canNavigateBack, normalizeRoutePath } from "@renderer/core/navigation/page-levels";
import {
    navigateBack,
    navigationHierarchyStore,
} from "@renderer/core/navigation/navigation-hierarchy";

/**
 * 右键返回上一页（MD 主窗口）。
 *
 * - 只在 `MainPage` 的**常规布局**里挂载：Folia 模式与刷歌模式在 `MainPage`
 *   顶部就整窗接管了，不会渲染到它；F 页面是 `<webview>`，里面的事件也不会冒泡上来。
 * - 行为与顶栏返回按钮保持一致：全屏播放详情打开时先收起详情，再回上一页。
 * - 「能不能返回」「返回到哪」都由**层级模型**决定（`core/navigation/page-levels.ts`），
 *   不再看浏览器历史 —— 否则会把「一级页 → 另一个一级页」退回来。
 * - 默认开启；`normal.rightClickBack === false` 时整个监听都不挂（不是「挂上再忽略」），
 *   这样关掉开关后连 `preventDefault` 都不会碰。
 * - 输入框 / 自定义菜单 / 弹窗 / 滚动条等排除规则见 `core/navigation/right-click-back.ts`。
 */
export default function RightClickBack(): null {
    const navigate = useNavigate();
    const location = useLocation();
    const enabled = useAppConfig("normal.rightClickBack");

    /** 当前路由键（右键时按它做层级返回） */
    const routePath = normalizeRoutePath(location.pathname, location.search);

    useEffect(() => {
        // 只有显式关掉才不生效；旧配置文件没这个键时 `undefined` → 当作开启
        if (enabled === false) {
            return;
        }

        const handleContextMenu = (event: MouseEvent) => {
            /**
             * 和顶栏返回按钮同口径：全屏播放详情不受层级限制（按钮在首页时
             * 也是「先收详情」），退化了也不会把用户卡在详情里。
             */
            const detailShown = isMusicDetailShown();
            const canGoBack =
                detailShown ||
                canNavigateBack(routePath, navigationHierarchyStore.getValue());

            if (!shouldHandleContextMenu(event, canGoBack)) {
                return;
            }

            // 页面里没有 native 右键菜单，preventDefault 主要是让行为显式且不吃到默认手势
            event.preventDefault();

            if (detailShown) {
                MusicDetail.hide();
                return;
            }

            navigateBack(routePath, navigate);
        };

        // 冒泡阶段：必须让业务 `onContextMenu` 先跑完，标记 / preventDefault 才可见
        window.addEventListener("contextmenu", handleContextMenu);
        return () => {
            window.removeEventListener("contextmenu", handleContextMenu);
        };
    }, [enabled, navigate, routePath]);

    return null;
}
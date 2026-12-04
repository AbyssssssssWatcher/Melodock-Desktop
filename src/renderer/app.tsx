import "./app.scss";
import { Outlet } from "react-router";
import PanelComponent from "./components/Panel";
import MusicDetail from "@renderer/components/MusicDetail";
import FoliaTransitionOverlay from "@renderer/components/FoliaTransitionOverlay";
import { useTheme } from "@renderer/core/theme";

/**
 * 应用外壳
 *
 * 布局分工（对齐参考稿）：
 * - 侧栏从窗口**最左上**开始，LOGO 在侧栏顶部，不再被顶栏压在下面；
 * - 顶栏（返回/搜索/窗口按钮）只占**右侧内容列**的宽度，
 *   与侧栏顶部齐平，视觉上是一条完整的横条。
 *
 * 所以顶栏不在这里，而是由 `MainPage` 放进内容列 —— 它需要知道侧栏宽度。
 */
export default function App() {
    // 主题在这里初始化一次：写入配色变量、背景图与透明/模糊
    useTheme();

    return (
        <div className="app-container">
            <div className="app-body">
                <Outlet></Outlet>
                <PanelComponent></PanelComponent>
            </div>
            <MusicDetail></MusicDetail>
            {/* Folia ↔ MD 整窗切换的模糊过渡（时长跟着真实加载时间走） */}
            <FoliaTransitionOverlay />
        </div>
    );
}

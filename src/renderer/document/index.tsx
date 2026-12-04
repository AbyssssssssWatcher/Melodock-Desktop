import ReactDOM from "react-dom/client";
import App from "../app";
import "animate.css";
import ModalComponent from "../components/Modal";
import bootstrap from "./bootstrap";
import { HashRouter, Route, Routes } from "react-router-dom";
import MainPage from "../pages/main-page";
import { ContextMenuComponent } from "../components/ContextMenu";
import { ToastContainer } from "react-toastify";

import "rc-slider/assets/index.css";
import "react-toastify/dist/ReactToastify.css";
import "./styles/index.scss"; // 全局样式
import { toastDuration } from "@/common/constant";
import useBootstrap from "./useBootstrap";
import logger from "@shared/logger/renderer";
import { ErrorBoundary } from "react-error-boundary";
import Fallback from "@renderer/document/fallback";
import AppConfig from "@shared/app-config/renderer";
import trackPlayer from "../core/track-player";
import FoliaSnapshotBridge from "@renderer/core/folia/snapshot-bridge";

logger.logPerf("Create Bundle");
bootstrap().then(() => {
    logger.logPerf("Bundle Bootstrap Ready");
    ReactDOM.createRoot(document.getElementById("root")).render(<ErrorBoundary
        FallbackComponent={Fallback} onReset={() => {
            // 删除软件配置
            AppConfig.reset();
            trackPlayer.reset();
        }}><Root></Root></ErrorBoundary>);
});

function Root() {
    return (
        <>
            <HashRouter>
                <BootstrapComponent></BootstrapComponent>
                {/*
                 * Folia 播放快照推送：主窗口常驻、无 UI。
                 * 独立 Folia 窗口没有 trackPlayer（尤其没有歌词 parser / QRC 逐字数据），
                 * 只能由这里把快照推给主进程的 Now Playing WS。不能放进路由页：
                 * 换页 / 不打开 Folia 时推送就会停，独立窗口画面会永远空着。
                 */}
                <FoliaSnapshotBridge></FoliaSnapshotBridge>
                <Routes>
                    <Route path="/" element={<App></App>}>
                        <Route path="main/*" element={<MainPage></MainPage>}></Route>
                        <Route path="*" element={<MainPage></MainPage>}></Route>
                    </Route>
                </Routes>
                <ModalComponent></ModalComponent>
            </HashRouter>
            <ContextMenuComponent></ContextMenuComponent>
            <ToastContainer
                draggable={false}
                closeOnClick={false}
                limit={5}
                pauseOnFocusLoss={false}
                hideProgressBar
                autoClose={toastDuration.short}
                newestOnTop
            ></ToastContainer>
        </>
    );
}

function BootstrapComponent(): null {
    useBootstrap();

    return null;
}

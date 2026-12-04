/**
 * @file pages/main-page/views/folia-view/index.tsx
 * @description
 * Folia 歌词可视化**画面 + 工具条**（独立窗口专用，纯展示）。
 *
 * ## 与旧版（主窗口内路由页）的区别
 *
 * 旧版本页同时承担两件事：显示 Folia 画面、每 500ms 把 trackPlayer 的播放快照
 * 推给主进程 Now Playing 服务。改成独立 BrowserWindow 后，独立渲染进程里
 * **没有 trackPlayer**（appState 只有可序列化字段，没有歌词 parser / QRC 逐字
 * 时间轴），所以：
 *
 * - 快照推送已上移到主窗口常驻的 `FoliaSnapshotBridge`（唯一推送源）；
 * - 本组件只负责显示、设置与窗口控制，`start()` / `status()` 仍幂等可调用；
 * - 主窗口内 `/main/folia` 路由已移除，本文件保留供独立窗口复用（避免复制
 *   17 种动画模式、URL 参数、工具条与样式）。
 *
 * ## 数据流
 *
 * ```
 * 主窗口 FoliaSnapshotBridge → @main/folia/update → 主进程 Now Playing WS
 *   → 本页 <webview> 加载的 Folia 页面（歌词动画）
 * ```
 *
 * ## 页面来源
 *
 * - **内置**：随应用打包的 Folia 前端（`res/folia/index.html`，离线可用）；
 * - **在线**：自定义 Folia Web 地址（默认社区演示站），网络不通时切回内置即可。
 *
 * 两种形态都靠 URL 参数指定 Now Playing 地址和外观，Folia 不需要改代码。
 */

import { createElement, useEffect, useState } from "react";
import messageBus, {
    useAppStatePartial,
} from "@shared/message-bus/renderer/extension";
import { useUserPreference } from "@/renderer/utils/user-perference";
import { shellUtil } from "@shared/utils/renderer";
import {
    requestCloseFoliaWindow,
    requestToggleFoliaFullscreen,
} from "@renderer/core/folia/window";
import { FOLIA_DEFAULT_REMOTE_URL, useFoliaStage } from "@renderer/core/folia/use-folia-stage";
import "./index.scss";

/** 内置可视化模式（与 Folia `src/types/visualizerModes.ts` 对齐） */
const VISUALIZER_MODES = [
    "classic",
    "cadenza",
    "cappella",
    "claddagh",
    "diorama",
    "fume",
    "hanabi",
    "lumiere",
    "machi",
    "monet",
    "nebbia",
    "partita",
    "pendolo",
    "sonnet",
    "still",
    "tempera",
    "tilt",
] as const;

/**
 * Folia 画面与工具条（**独立窗口专用**；当前正式入口是 `mode-view.tsx`）。
 *
 * 无边框窗口里整条工具条兼作拖窗热区（见 `index.scss` 的
 * `-webkit-app-region`），所有交互控件单独设成 `no-drag`。
 */
export default function FoliaView() {
    const [pageSource, setPageSource] = useUserPreference("foliaPageSource");
    const [remoteUrl, setRemoteUrl] = useUserPreference("foliaRemoteUrl");
    const [visualizer, setVisualizer] = useUserPreference("foliaVisualizer");
    const [transparent, setTransparent] = useUserPreference("foliaTransparent");
    const [daylight, setDaylight] = useUserPreference("foliaDaylight");

    const source = pageSource === "remote" ? "remote" : "builtin";
    const mode = visualizer ?? "classic";
    const isTransparent = transparent === true;
    const isDaylight = daylight === true;

    /**
     * 工具条副标题的「正在播放」。
     *
     * 这个窗口是扩展窗口，appState 由主窗口经 messageBus 的 MessagePort 同步；
     * 端口是 `WindowCreated` 事件建的，订阅请求在端口连上前会被 preload 缓存，
     * 连上后自动补发，所以这里不需要自己处理竞态。
     */
    const currentMusic = useAppStatePartial("musicItem");
    useEffect(() => {
        messageBus.subscribeAppState(["musicItem"]);
    }, []);

    /** 当前是否全屏（按钮文案跟着变） */
    const [fullscreen, setFullscreen] = useState(false);

    /**
     * 画面装载（服务启动 / 连接数 / URL 拼参 / 加载状态）统一走公共 hook，
     * 与 `mode-view.tsx` 共用同一份实现，避免两个宿主看到不同的效果。
     */
    const stage = useFoliaStage({
        pageSource: source,
        remoteUrl,
        visualizer: mode,
        transparent: isTransparent,
        daylight: isDaylight,
    });
    const src = stage.src;

    /** 切换全屏（F11 与工具条按钮共用同一个 IPC，状态不会两处漂移） */
    const handleToggleFullscreen = (): void => {
        void requestToggleFoliaFullscreen().then((next) => setFullscreen(next));
    };

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key !== "F11") {
                return;
            }
            event.preventDefault();
            void requestToggleFoliaFullscreen().then((next) => setFullscreen(next));
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

    return (
        <div className="folia-view">
            <div className="folia-toolbar">
                {/* 独立窗口没有「返回」：改成关闭窗口 */}
                <button
                    className="folia-close"
                    onClick={() => void requestCloseFoliaWindow()}
                    title="关闭 Folia 窗口"
                >
                    ×
                </button>
                <div className="folia-title">
                    <span className="folia-title-text">Folia</span>
                    <span className="folia-subtitle">
                        {currentMusic
                            ? `${currentMusic.title ?? ""}${currentMusic.artist ? ` · ${currentMusic.artist}` : ""}`
                            : "暂无播放"}
                    </span>
                </div>

                <label className="folia-field">
                    <span>动画</span>
                    <select
                        value={mode}
                        onChange={(event) => setVisualizer(event.target.value)}
                    >
                        {VISUALIZER_MODES.map((item) => (
                            <option key={item} value={item}>
                                {item}
                            </option>
                        ))}
                    </select>
                </label>

                <label className="folia-field folia-check">
                    <input
                        type="checkbox"
                        checked={isTransparent}
                        onChange={(event) => setTransparent(event.target.checked)}
                    />
                    <span>透明</span>
                </label>

                <label className="folia-field folia-check">
                    <input
                        type="checkbox"
                        checked={isDaylight}
                        onChange={(event) => setDaylight(event.target.checked)}
                    />
                    <span>浅色</span>
                </label>

                <label className="folia-field">
                    <span>页面</span>
                    <select
                        value={source}
                        onChange={(event) =>
                            setPageSource(event.target.value === "remote" ? "remote" : "builtin")
                        }
                    >
                        <option value="builtin">内置</option>
                        <option value="remote">在线</option>
                    </select>
                </label>

                {source === "remote" ? (
                    <input
                        className="folia-url"
                        value={remoteUrl ?? ""}
                        placeholder={FOLIA_DEFAULT_REMOTE_URL}
                        onChange={(event) => setRemoteUrl(event.target.value)}
                    />
                ) : null}

                <button className="folia-action" onClick={stage.reload}>
                    刷新
                </button>

                <button className="folia-action" onClick={handleToggleFullscreen} title="全屏（F11）">
                    {fullscreen ? "退出全屏" : "全屏"}
                </button>

                {/* Folia 是 AGPL-3.0 项目，页面里保留来源入口（也方便用户查动画说明） */}
                <button
                    className="folia-action folia-source"
                    title="Folia 项目主页（AGPL-3.0）"
                    onClick={() =>
                        shellUtil.openExternal("https://github.com/chthollyphile/folia-major")
                    }
                >
                    Folia · AGPL
                </button>

                <span className={`folia-status ${stage.clients > 0 ? "is-connected" : ""}`}>
                    {stage.port ? `:${stage.port} · ${stage.clients} 个画面` : "服务未启动"}
                </span>
            </div>

            <div className="folia-stage">
                {src ? (
                    createElement("webview", {
                        key: stage.webviewKey,
                        ref: stage.attachWebview,
                        src,
                        className: "folia-webview",
                        // 允许 file:// 页面连接 ws://127.0.0.1，并关闭后台节流
                        webpreferences: "allowRunningInsecureContent=yes,backgroundThrottling=no",
                        allowpopups: false,
                    })
                ) : (
                    <div className="folia-placeholder">
                        {stage.port
                            ? "正在准备 Folia 页面…"
                            : "本地服务未启动，请确认主进程日志（设置 → 关于 → 查看运行日志）"}
                    </div>
                )}
                {stage.loading && src ? <div className="folia-loading">Folia 加载中…</div> : null}
            </div>
        </div>
    );
}

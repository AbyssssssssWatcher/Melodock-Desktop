/**
 * @file renderer/core/folia/use-folia-stage.ts
 * @description
 * Folia 画面（`<webview>`）的**装载逻辑**，被两个宿主共用：
 *
 * - `views/folia-view/index.tsx`：独立 BrowserWindow 里的纯展示页（当前无入口，保留）；
 * - `views/folia-view/mode-view.tsx`：主窗口内的 Folia 模式（当前正式入口）。
 *
 * ## 为什么要抽出来
 *
 * 「启动本地 Now Playing 服务 → 轮询连接数 → 拼 URL 参数 → 监听加载状态」
 * 这四件事和宿主形态无关，抄两份的话——17 种可视化模式、`obs/obsSource/host/
 * visualizer/themeMode/transparent/daylight/lang` 十个参数——任何一处漏改都会
 * 变成「两个入口看到的效果不一样」。
 *
 * ## 数据流
 *
 * ```
 * 主窗口 FoliaSnapshotBridge → @main/folia/update → 主进程 Now Playing WS
 *   → 本 hook 产出的 webview 里加载的 Folia 页面（歌词动画）
 * ```
 *
 * 本 hook **只读**服务状态，不推快照。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** 社区演示站（官方没有公共演示站；可在设置里改成自己的部署地址） */
export const FOLIA_DEFAULT_REMOTE_URL = "https://folia.tangbot.xyz/";

/** 状态轮询间隔（毫秒） */
const STATUS_POLL_MS = 3000;

/**
 * Folia「播放页透明背景」在 `<webview>` 里的补丁脚本。
 *
 * ## 为什么需要它
 *
 * Folia 自己清 `html / body` 背景色的那段代码带一个前置条件：`!!window.electron`
 * （用它判断「我是不是跑在桌面 Electron 窗口里」）。在 MeloDock 里 Folia 跑在
 * `<webview>` 中，没有 Folia 自己的 preload，`window.electron` 是 `undefined`，
 * 于是「播放页透明背景」打开后，它**仍然保留** `html / body` 的不透明底色
 * （实测 `rgb(9, 9, 11)`）。宿主这边把窗口、`.folia-mode`、`<webview>` 都做成透明，
 * 用户看到的还是一片深色 —— 这就是「打开后一片黑」的第二层原因。
 *
 * 这里不改 Folia 源码，只在客人页面里补一个等价效果：读它自己持久化的
 * `transparent_player_background`，为真时把 `html / body` 的背景色置为
 * `transparent`，关掉时还原。
 *
 * 生效时机：
 * 1. 注入时先应用一次（页面刚加载完）；
 * 2. 包一层 `localStorage.setItem` —— 用户在 Folia 面板里一改这个键就立刻生效；
 * 3. 1.5s 兜底轮询，防止某些路径绕过 `setItem` 直接同步 store。
 *
 * ⚠️ 只在「这个键为 true」时动手；关掉时只清掉**我们自己写进去的** transparent
 * （`style.backgroundColor === "transparent"` 才清理），不会覆盖 Folia 自己的主题色。
 */
const FOLIA_TRANSPARENT_BRIDGE_SCRIPT = String.raw`(() => {
    const KEY = "transparent_player_background";
    if (window.__meloTransparentBridgeReady) {
        return "already";
    }
    window.__meloTransparentBridgeReady = true;
    const apply = () => {
        const html = document.documentElement;
        const body = document.body;
        if (!html || !body) {
            return;
        }
        const on = window.localStorage.getItem(KEY) === "true";
        if (on) {
            html.style.backgroundColor = "transparent";
            body.style.backgroundColor = "transparent";
            return;
        }
        if (html.style.backgroundColor === "transparent") {
            html.style.backgroundColor = "";
            body.style.backgroundColor = "";
        }
    };
    try {
        const nativeSetItem = window.localStorage.setItem.bind(window.localStorage);
        window.localStorage.setItem = (key, value) => {
            nativeSetItem(key, value);
            if (key === KEY) {
                apply();
            }
        };
    } catch (error) {
        // localStorage.setItem 被冻结时忽略：下面的轮询仍然生效
    }
    apply();
    window.setInterval(apply, 1500);
    return "ok";
})()`;

/**
 * 给 Folia 页面拼 URL 参数。
 *
 * @param base 页面地址（`file://` 或 `https://`）
 * @param params 参数表
 * @returns 带参数的地址；`base` 为空时返回空串
 */
export function appendFoliaParams(base: string, params: Record<string, string>): string {
    if (!base) {
        return "";
    }
    try {
        const url = new URL(base);
        Object.entries(params).forEach(([key, value]) => {
            url.searchParams.set(key, value);
        });
        return url.toString();
    } catch {
        return base;
    }
}

/**
 * 这次装载要露出哪个表面（`?melo=`）。
 *
 * 这个参数是 **Folia 侧所有「宿主模式」判据的唯一来源**：关掉「STAGE · 等待外部输入」
 * 卡片、关掉它自己的登录入口、不推 `等待本地 Now Playing 服务输入` 状态提示，
 * 都只认 `isMeloHosted()`（读的就是这里的 `melo`）。
 */
export type FoliaSurface = "stage" | "settings" | "library" | "player";

/** {@link buildFoliaStageParams} 的输入 */
export interface IFoliaStageParamsInput {
    /** 要露出的表面 */
    surface: FoliaSurface;
    /** 页面来源：内置（随应用打包）/ 在线 */
    pageSource: "builtin" | "remote";
    /** 本地 Now Playing 服务端口（`host` 参数用） */
    port: number;
    /** 歌词样式（只有在线页面消费） */
    visualizer: string;
    /** 背景样式（只有在线页面消费） */
    background?: string;
    /** 字幕层离底像素 */
    subtitleBottomPx: number;
    /** 透明背景（只有在线页面消费） */
    transparent: boolean;
    /** 浅色主题（只有在线页面消费） */
    daylight: boolean;
}

/**
 * 拼 Folia 页面的 URL 参数。
 *
 * ## 为什么单独抽成纯函数
 *
 * `melo` 是宿主模式的唯一开关。**任何一个分支漏掉它，Folia 侧就会退回「桌面版」行为**
 * —— 播放页重新长出「STAGE · NOW PLAYING / 等待外部输入」卡片、登录入口、状态提示。
 * 这种「修过但没生效」的观感极难从界面上分辨，所以参数构造必须能被单测逐个分支检查
 * （见 `__tests__/stage-params.test.ts`），而不是散在几个 `return` 里靠人肉比对。
 *
 * @param input 当前偏好与端口
 * @returns 交给 {@link appendFoliaParams} 的参数表
 */
export function buildFoliaStageParams(input: IFoliaStageParamsInput): Record<string, string> {
    /**
     * 在线页面（`pageSource === "remote"`）也**必须**带 `melo`。
     *
     * 它以前是唯一漏掉的一条分支：用户把「页面来源」切到在线之后，整套宿主守卫
     * 静默失效，卡片和状态提示一起回来 —— 这正是「明明修过又出现」的那个洞。
     * 在线页面同样是 Folia（只是换了个部署地址），认这个参数；万一是个老版本、
     * 不认 `melo`，行为也只和以前一样（忽略未知参数），不会更糟。
     */
    if (input.pageSource === "remote") {
        return {
            melo: input.surface,
            obs: "1",
            obsSource: "now-playing",
            host: `127.0.0.1:${input.port}`,
            visualizer: input.visualizer,
            bg: input.background || "latent",
            subtitleBottom: String(Math.round(input.subtitleBottomPx)),
            subtitleBg: "0",
            themeMode: "builtin",
            transparent: input.transparent ? "1" : "0",
            daylight: input.daylight ? "1" : "0",
            lang: "zh-CN",
        };
    }

    if (input.surface === "settings") {
        return { melo: "settings" };
    }
    if (input.surface === "library") {
        return { melo: "library" };
    }
    // Folia 的**整页**播放界面（不是 OBS 源）：控制栏、右下角侧边面板、顶部窗口按钮
    // 都由 Folia 自己画，宿主只负责把 now-playing 状态喂进去。
    if (input.surface === "player") {
        return { melo: "player", lang: "zh-CN" };
    }

    // 舞台读本机的设置 store（`obsLocal=1`），不再从 URL 逐个带外观参数：
    // 大棚和舞台同源，面板改完这边自动跟上。只有宿主控制栏相关的高度还走参数。
    // 标成宿主模式还有个副作用：入口 HTML 会据此注销 Folia 自带的 Service Worker，
    // 否则 workbox 会继续用旧缓存里的 bundle —— 升级后舞台还是上一版界面。
    return {
        melo: "stage",
        obs: "1",
        obsSource: "now-playing",
        host: `127.0.0.1:${input.port}`,
        obsLocal: "1",
        subtitleBottom: String(Math.round(input.subtitleBottomPx)),
        subtitleBg: "0",
        lang: "zh-CN",
    };
}

/**
 * 装载参数（全部来自用户偏好）
 *
 * @see buildFoliaStageParams
 */
export interface IFoliaStageOptions {
    /**
     * 这次装载要露出哪个表面。
     *
     * - `stage`（默认）：歌词舞台，由 MeloDock 推 now-playing；
     * - `settings`：Folia 原生的「歌词样式大棚」（17 种样式 + 6 种背景的全部参数）；
     * - `library`：Folia 原生资料库（走本地 Subsonic 端点）。
     *
     * 三个表面同源，共用 localStorage：大棚里改一个滑杆，舞台立刻跟上。
     */
    surface?: FoliaSurface;
    /** 页面来源：内置（随应用打包）/ 在线 */
    pageSource: "builtin" | "remote";
    /** 在线地址（`pageSource === "remote"` 时才用） */
    remoteUrl?: string;
    /** 歌词样式：Folia 的 17 种动画之一，或 `random`（每首歌从 17 种里另抽一种）。在线页面才用 */
    visualizer?: string;
    /** 背景样式：Folia 的 6 种背景之一（common / latent / monet / nomand / sora / url） */
    background?: string;
    /** 透明背景（在线页面才用） */
    transparent?: boolean;
    /** 浅色主题（在线页面才用） */
    daylight?: boolean;
    /**
     * 字幕层离底像素。
     *
     * 宿主（Folia 模式 / 独立窗口）底部都有自己的播放控制栏，字幕必须让开：
     * Folia 播放页在有控制条时用 112（32 基线 + 80 净空），OBS 页自己只给 32。
     * 不传时用 112，和桌面版播放页一致。
     */
    subtitleBottomPx?: number;
}

/** `useFoliaStage` 的返回值 */
export interface IFoliaStage {
    /** 最终 webview 地址；空串表示还在准备（服务未起 / 没有页面地址） */
    src: string;
    /** 本地服务端口；0 表示未启动 */
    port: number;
    /** 已连上的 Folia 画面数（用来显示「已连接」） */
    clients: number;
    /** webview 是否在加载 */
    loading: boolean;
    /** 强制刷新（重建 webview） */
    reload: () => void;
    /**
     * webview 的 ref 回调。
     *
     * 传 `ref={stage.attachWebview}` 即可 —— 内部负责登记元素并挂
     * `did-start-loading` / `did-stop-loading`，不要自己再挂一遍。
     */
    attachWebview: (element: HTMLElement | null) => void;
    /** 重建用的 key（`` `${src}#${tick}` ``），贴在 webview 上强制换实例 */
    webviewKey: string;
}

/**
 * 装载 Folia 画面。
 *
 * @param options 用户偏好（任一变化都会重建 URL）
 * @returns 画面装载状态
 */
/** 字幕默认离底：与 Folia 播放页「有控制条」时的基线一致（32 + 80） */
export const FOLIA_DEFAULT_SUBTITLE_BOTTOM_PX = 112;

export function useFoliaStage(options: IFoliaStageOptions): IFoliaStage {
    const { surface = "stage", pageSource, remoteUrl, visualizer = "classic", background, transparent = false, daylight = false } = options;
    const subtitleBottomPx = options.subtitleBottomPx ?? FOLIA_DEFAULT_SUBTITLE_BOTTOM_PX;

    const [server, setServer] = useState<{ port: number; builtinPageUrl: string } | null>(null);
    const [clients, setClients] = useState(0);
    const [reloadTick, setReloadTick] = useState(0);
    const [loading, setLoading] = useState(true);

    const webviewRef = useRef<HTMLElement | null>(null);

    // 启动本地 Now Playing 服务（幂等：主窗口快照桥也会调，拿到的是同一个端口）
    useEffect(() => {
        const bridge = window["@main/folia"];
        if (!bridge) {
            return;
        }
        let disposed = false;
        bridge
            .start()
            .then((result) => {
                if (!disposed) {
                    setServer(result);
                }
            })
            .catch(() => {
                /* 启动失败时页面会提示「服务未启动」 */
            });
        const timer = setInterval(() => {
            bridge
                .status()
                .then((status) => {
                    if (!disposed) {
                        setClients(status.clients);
                    }
                })
                .catch(() => {});
        }, STATUS_POLL_MS);
        return () => {
            disposed = true;
            clearInterval(timer);
        };
    }, []);

    const pageUrl =
        pageSource === "remote"
            ? remoteUrl || FOLIA_DEFAULT_REMOTE_URL
            : server?.builtinPageUrl ?? "";

    const src = useMemo(() => {
        if (!pageUrl || !server?.port) {
            return "";
        }
        return appendFoliaParams(
            pageUrl,
            buildFoliaStageParams({
                surface,
                pageSource,
                port: server.port,
                visualizer,
                background,
                subtitleBottomPx,
                transparent,
                daylight,
            }),
        );
    }, [pageUrl, server?.port, surface, pageSource, visualizer, background, subtitleBottomPx, transparent, daylight]);

    /**
     * 登记 webview 元素并挂加载状态监听。
     *
     * 依赖 `src`：`key` 里带 src，URL 一变就是新元素，
     * 必须重新挂监听（旧元素已被销毁，监听会随之失效）。
     */
    const attachWebview = useCallback((element: HTMLElement | null) => {
        webviewRef.current = element;
    }, []);

    useEffect(() => {
        const element = webviewRef.current;
        if (!element) {
            return;
        }
        const handleStart = (): void => setLoading(true);
        const handleStop = (): void => setLoading(false);
        /**
         * 注入「播放页透明背景」桥（见 {@link FOLIA_TRANSPARENT_BRIDGE_SCRIPT}）。
         *
         * `dom-ready` 时客人页面的 `document.body` 已就绪，是唯一可靠的注入点；
         * `did-stop-loading` 再补一次（旧元素被复用 / 事件早于监听时兜底）。
         * 注入失败（页面正在导航）静默忽略 —— 下一次事件会再试。
         */
        const view = element as HTMLElement & {
            executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
        };
        const applyTransparentBridge = (): void => {
            if (typeof view.executeJavaScript !== "function") {
                return;
            }
            void view.executeJavaScript(FOLIA_TRANSPARENT_BRIDGE_SCRIPT).catch(() => {
                /* 页面尚未就绪：交给下一次 dom-ready / did-stop-loading */
            });
        };
        const handleStopWithBridge = (): void => {
            handleStop();
            applyTransparentBridge();
        };
        element.addEventListener("dom-ready", applyTransparentBridge);
        element.addEventListener("did-start-loading", handleStart);
        element.addEventListener("did-stop-loading", handleStopWithBridge);
        return () => {
            element.removeEventListener("dom-ready", applyTransparentBridge);
            element.removeEventListener("did-start-loading", handleStart);
            element.removeEventListener("did-stop-loading", handleStopWithBridge);
        };
    }, [src, reloadTick]);

    const reload = useCallback(() => setReloadTick((tick) => tick + 1), []);

    return {
        src,
        port: server?.port ?? 0,
        clients,
        loading,
        reload,
        attachWebview,
        webviewKey: `${src}#${reloadTick}`,
    };
}

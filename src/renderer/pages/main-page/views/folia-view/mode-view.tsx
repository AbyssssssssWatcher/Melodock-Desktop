/**
 * @file pages/main-page/views/folia-view/mode-view.tsx
 * @description
 * **Folia 模式**：整窗只放 Folia 画面 + 悬浮 chrome，隐藏侧栏 / 顶栏 / 播放条。
 *
 * ## 与独立窗口版（`./index.tsx`）的关系
 *
 * 两者共用 `core/folia/use-folia-stage` 装载画面；本文件负责「模式内」的交互：
 * - 顶部：**只留穿透 / 窗口按钮（全屏·最小化·最大化·关闭）/ 退出**。
 *   左侧那块（常驻返回 + 品牌 + 当前曲目）与「资料库」「外观设置」两颗按钮已按用户要求
 *   移除：返回走右键与 Folia 自己的悬浮返回，曲目看底部胶囊（`melo=player` 自带控制栏）；
 * - 底部：胶囊播放控制栏（悬停展开，移开收窄）；
 * - 外观：**Folia 原生「歌词样式大棚」**（另一个 webview，17 种样式 + 随机、6 种背景，
 *   每一页的参数都是 Folia 自己的滑杆，不做仿制面板）；
 * - 资料库：**Folia 原生书库页**，数据来自 MeloDock 伪装的 Subsonic 端点。
 *
 * ⚠️ 2026-11-19：顶栏的「资料库」「外观设置」两颗按钮已按用户要求删除，这两块浮层
 * **暂时没有宿主入口**（对外说：右键 / Folia 自己的返回回到书库，设置面板里有大棚入口）。
 * 组件、状态与渲染分支全部保留 —— 将来若要接别的入口，不必重写。
 *
 * ## 三个 webview 怎么分工
 *
 * | surface | 参数 | 作用 |
 * | --- | --- | --- |
 * | 舞台 | `melo=stage&obs=1&obsLocal=1` | 只画歌词与背景，外观从本机 store 现读 |
 * | 大棚 | `melo=settings` | Folia 设置弹窗直接开到「歌词样式」，改完关掉时舞台重建一次 |
 * | 资料库 | `melo=library` | 书库墙 / 专辑页 / 搜索，点播回传宿主 |
 *
 * ## 外观参数怎么生效
 *
 * 大棚和舞台同源（都由 MeloDock 的本地 HTTP 服务托管），共用 `localStorage`。大棚里改一个
 * 滑杆，值就落在 Folia 自己的 store 持久化里；关掉大棚时宿主 `stage.reload()` 一次，
 * 舞台重新读 store —— 不需要 MeloDock 在中间翻译参数，也不用另造一套同步协议。
 *
 * ## 播放控制为什么直接调 trackPlayer
 *
 * 方案 1：播放核心归 MeloDock，Folia 只是外观形态。本组件跑在主窗口渲染进程里，
 * 直接读 `useCurrentMusic / useProgress / usePlayerState`、直接调
 * `trackPlayer.pause() / resume() / skipToNext() / seekTo()` —— 队列、音质、
 * 回响统计都不分叉，也不需要跨进程同步。
 *
 * ## 为什么不做窗口尺寸处理
 *
 * 用户要求「从主页 / 播放页进，尺寸和主页一致；从刷歌页进，F 舞台也要用主页横屏尺寸」。
 * 同窗口切换 + 进入时还原窗口来满足：
 * - 主页 / 播放页进 → 窗口尺寸一个像素都没动；
 * - 刷歌页进 → 进入前先把 2:3 竖屏窗口还原成主页横屏 bounds（见
 *   `shuffle-view/more-menu.tsx` 的 `handleEnterFolia`），退出 F 再变回竖屏
 *   （见下方 `exit` 回调 + `core/shuffle-window`）。
 */

import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { PlayerState } from "@/common/constant";
import SvgAsset from "@renderer/components/SvgAsset";
import { useCurrentMusic, usePlayerState, useProgress } from "@renderer/core/track-player/hooks";
import trackPlayer from "@renderer/core/track-player";
import {
    exitFoliaMode,
    foliaBackRequestStore,
    foliaOriginStore,
    foliaPanelCloseStore,
    foliaStageReadyStore,
} from "@renderer/core/folia/mode";
import { requestEnterShuffleWindow } from "@renderer/core/shuffle-window";
import { pushFoliaLibrary, setupFoliaHostCommands } from "@renderer/core/folia/library-snapshot";
import { setupFoliaProviderSource } from "@renderer/core/folia/provider-source";
import {
    FOLIA_DEFAULT_REMOTE_URL,
    useFoliaStage,
} from "@renderer/core/folia/use-folia-stage";
import { useUserPreference } from "@/renderer/utils/user-perference";
import { readFoliaTransparentState, applyFoliaTransparentAttribute } from "./folia-transparent";
import { shellUtil } from "@shared/utils/renderer";
import {
    requestCloseMainWindow,
    requestMinimizeMainWindow,
    requestToggleFullscreenMainWindow,
    requestToggleMaximizeMainWindow,
} from "@renderer/core/window-control";
import "./mode-view.scss";

/**
 * 17 种歌词样式（内建清单，与 Folia `src/types/visualizerModes.ts` 逐字对齐）。
 *
 * 顺序也照抄：Folia 的选择器按这个顺序排，MeloDock 的面板跟着排，
 * 两边看到的第 N 项才是同一个样式。
 */
const VISUALIZER_MODES = [
    "cadenza",
    "cappella",
    "claddagh",
    "classic",
    "diorama",
    "nebbia",
    "fume",
    "hanabi",
    "lumiere",
    "machi",
    "monet",
    "partita",
    "pendolo",
    "sonnet",
    "still",
    "tempera",
    "tilt",
] as const;

/** 随机：每首歌从上面 17 种里另抽一种（Folia 的「随机」项） */
const VISUALIZER_RANDOM = "random";

/** 6 种背景样式（`bg` URL 参数） */
const BACKGROUND_MODES = ["common", "latent", "monet", "nomand", "sora", "url"] as const;

/**
 * 回读 Folia「播放页透明背景」的间隔（毫秒）。
 *
 * 开关由 Folia 自己写进 webview 的 localStorage，宿主跨源读不到，只能问页面；
 * 1s 是「用户拨完开关几乎立刻看到桌面」与「每秒一次字符串比较」之间的折中
 * （探针只是一次 `getItem`，没有 DOM 操作，页面在播放时也感知不到）。
 */
const FOLIA_TRANSPARENT_POLL_MS = 1000;

/**
 * 把秒格式化成 `m:ss`（超过一小时给 `h:mm:ss`）。
 *
 * @param seconds 秒数（负数 / NaN 按 0 处理）
 * @returns 时长文案
 */
function formatTime(seconds: number): string {
    const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
    const hour = Math.floor(total / 3600);
    const minute = Math.floor((total % 3600) / 60);
    const second = total % 60;
    if (hour > 0) {
        return `${hour}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
    }
    return `${minute}:${String(second).padStart(2, "0")}`;
}

/**
 * Folia 模式主视图。
 */
export default function FoliaModeView() {
    /**
     * 这几项是「独立窗口版」时代留下的偏好在读，**不再有写入方**：
     * 外观现在由 Folia 自己的 store 决定（大棚里改），这里只把值透给 `useFoliaStage`
     * 拼 URL —— `obsLocal=1` 时舞台并不消费它们，留着是为了 remote 页签那条老路径。
     */
    const [visualizer] = useUserPreference("foliaVisualizer");
    const [background] = useUserPreference("foliaBackground");
    const [transparent] = useUserPreference("foliaTransparent");
    const [daylight] = useUserPreference("foliaDaylight");

    /**
     * ⚠️ 只加载**内置**页面（`res/folia`），不再读 `foliaPageSource`。
     *
     * 在线页面（`https://folia.tangbot.xyz/`）是部署在别处的**另一份 bundle**：它不认识
     * `?melo=` 参数里的守卫（空态卡片、宿主静音、回传通道都不同步）。一旦偏好里残留
     * `remote`，F 播放页就会重新长出「STAGE · 等待外部输入」那张卡 —— 上一轮修的
     * 「remote 分支缺 melo=」也只是让它带上参数，线上那份旧代码照样不认。
     *
     * 用户要求「任何进入方式都不出现该卡片」，所以入口只有内置这一条。
     */
    const source = "builtin" as const;
    const mode =
        visualizer === VISUALIZER_RANDOM ||
        (visualizer && (VISUALIZER_MODES as readonly string[]).includes(visualizer))
            ? visualizer
            : "classic";
    const backgroundMode =
        background && (BACKGROUND_MODES as readonly string[]).includes(background)
            ? background
            : "latent";
    const isTransparent = transparent === true;
    const isDaylight = daylight === true;

    /** 是否打开 Folia 原生外观面板（歌词样式大棚） */
    const [panelOpen, setPanelOpen] = useState(false);
    /**
     * 是否打开 Folia 原生资料库（书库墙 / 专辑页 / 搜索）。
     *
     * ⚠️ 2026-11-19 起顶栏那颗「资料库」按钮已按用户要求删除，本浮层**暂无宿主入口**
     * （页面内的书库由 Folia 自己画，走右键 / Esc 返回即可到达）。状态与渲染分支保留：
     * 刷新按钮、`runMeloBack` 的层级判断都挂着它，将来若能找到其它入口不必重写。
     */
    const [libraryOpen, setLibraryOpen] = useState(false);
    /**
     * 资料库 webview 的句柄。
     *
     * 顶栏的「刷新资料库」按钮（用户反馈：原来那颗圆钮位置放错了，要在顶栏窗口按钮那一排）
     * 只能把动作转进页面里执行 —— 重取入口挂在 Folia 侧的 `melo/boot`（`window.__meloLibraryRefresh`）。
     */
    const libraryWebviewRef = useRef<HTMLElement | null>(null);
    /** webview 的 ref 回调（身份稳定：内联箭头每次渲染都会先 null 再挂一遍） */
    const attachLibraryWebview = useCallback((element: HTMLElement | null) => {
        libraryWebviewRef.current = element;
    }, []);
    /** 外观大棚 webview 的句柄（返回 / 右键要按「最上层」找它） */
    const appearanceWebviewRef = useRef<HTMLElement | null>(null);
    const attachAppearanceWebview = useCallback((element: HTMLElement | null) => {
        appearanceWebviewRef.current = element;
    }, []);
    /** 资料库刷新：正在重取（按钮转圈，不能再点） */
    const [libraryRefreshBusy, setLibraryRefreshBusy] = useState(false);
    /** 资料库刷新：冷却到什么时候（`Date.now()` 口径；0 = 现在就能点） */
    const [libraryRefreshReadyAt, setLibraryRefreshReadyAt] = useState(0);
    /** 冷却倒计时的驱动（只在冷却期每 500ms 走一次） */
    const [libraryRefreshNow, setLibraryRefreshNow] = useState(() => Date.now());
    /** 鼠标穿透（桌面壁纸模式）：窗口不吃鼠标，只在顶部热区接管 */
    const [clickThrough, setClickThrough] = useState(false);
    /** 穿透状态下光标是否停在顶部热区（此时把 chrome 显出来，其余时候整屏只剩画面；**由主进程推来**） */
    const [hotspot, setHotspot] = useState(false);
    /**
     * Folia「播放页透明背景」是否打开。
     *
     * 这个开关属于 **Folia**（播放页右下角侧边面板），时值只能从 webview 里回读
     * （见 {@link readFoliaTransparentState}）。宿主把它同步成两处：
     * ① `<html data-folia-transparent="1">` —— 真正驱动 `app.scss` 收掉
     *    `.app-container` 的皮肤底色 / 背景图（见下面那个 effect）；
     * ② `.folia-mode` 上的同名属性 —— 只是 DOM 钩子（探针 / 排障用），不参与样式。
     */
    const [pageTransparent, setPageTransparent] = useState(false);

    const currentMusic = useCurrentMusic();
    const progress = useProgress();
    const playerState = usePlayerState();
    const isPlaying = playerState === PlayerState.Playing;

    const stage = useFoliaStage({
        // 整页播放界面：控制栏（收起 / 展开）、右下角侧边面板、字幕调节、可视化快捷切换
        // 全是 Folia 原装的，宿主不再自绘。播放状态仍由 MeloDock 通过 now-playing 推过去。
        surface: "player",
        pageSource: source,
        visualizer: mode,
        background: backgroundMode,
        transparent: isTransparent,
        daylight: isDaylight,
    });

    /**
     * 把「舞台画出来了没有」告诉切换过渡层。
     *
     * 判据是 `src` 已拼好且 `loading` 结束 —— 这才是用户真的能看见 Folia 画面的时刻。
     * 首次启动要等整个前端加载（几秒），之后切换几乎瞬时，过渡时长因此自动跟着走。
     */
    useEffect(() => {
        foliaStageReadyStore.setValue(Boolean(stage.src) && !stage.loading);
    }, [stage.src, stage.loading]);

    /** 卸载（退出 F 模式）时复位，下次进来重新等一次 */
    useEffect(() => () => foliaStageReadyStore.setValue(false), []);

    /**
     * 舞台 webview 的句柄。
     *
     * 宿主收不到 webview 里的鼠标事件，右键只能由页面自己绑（`index.html` → `__meloBack`）；
     * 但**宿主自绘区域的右键**与「旧页面回传的 melo-back」要由宿主代跑一次同样的返回，
     * 所以这里要留一个自己的引用（`useFoliaStage.attachWebview` 内部那份不对外）。
     */
    const stageWebviewRef = useRef<HTMLElement | null>(null);
    const attachStageWebview = useCallback(
        (element: HTMLElement | null) => {
            stageWebviewRef.current = element;
            stage.attachWebview(element);
        },
        [stage.attachWebview],
    );

    /**
     * 同步 Folia「播放页透明背景」开关到宿主。
     *
     * 两条触发：① 挂载 / 换页面（`webviewKey`）/ 加载结束（`loading`）时立即读一次；
     * ② 之后每秒轮询 —— 用户在 Folia 面板里拨开关不会通知宿主，只能靠回读发现。
     *
     * `readFoliaTransparentState` 返回 `null`（页面正在导航、执行被拒）时**保留上一次**的
     * 结论：加载过程中若直接按「关」处理，背景图会闪一下再消失，观感比晚 1s 生效更糟。
     */
    useEffect(() => {
        let disposed = false;
        const sync = async (): Promise<void> => {
            const view = stageWebviewRef.current as
                | (HTMLElement & {
                      executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
                  })
                | null;
            const next = await readFoliaTransparentState(view);
            if (!disposed && next !== null) {
                setPageTransparent(next);
            }
        };
        void sync();
        const timer = window.setInterval((): void => {
            void sync();
        }, FOLIA_TRANSPARENT_POLL_MS);
        return () => {
            disposed = true;
            window.clearInterval(timer);
        };
    }, [stage.webviewKey, stage.loading]);

    /**
     * 把「播放页透明背景」落到 `<html data-folia-transparent="1">` 上。
     *
     * 只把标记挂在 `.folia-mode` 不够：宿主真正的底色画在更外层的 `.app-container`
     * （皮肤底色 + 色斑渐变 + `::before` 的自定义背景图），那一层与 `.folia-mode`
     * 没有共同的可选祖先，只能靠根元素上的属性去命中（见 `app.scss`）。
     *
     * 卸载时（退出 Folia 模式）一定要删掉这个属性，否则回到主页后 `.app-container`
     * 依旧是透明 —— 用户会看到一块直接透出桌面的空白。
     */
    useEffect(() => {
        applyFoliaTransparentAttribute(document.documentElement, pageTransparent);
        return () => applyFoliaTransparentAttribute(document.documentElement, false);
    }, [pageTransparent]);

    /**
     * 歌词样式大棚。
     *
     * 和舞台同源（都从本机 HTTP 服务加载），共用 localStorage，所以这里改一个滑杆，
     * 后面那个舞台下一次读 store 就跟上了 —— 不需要 MeloDock 在中间翻译参数。
     */
    const appearancePanel = useFoliaStage({
        surface: "settings",
        pageSource: source,
    });

    /**
     * 资料库。
     *
     * 走的是「MeloDock 伪装成 Subsonic 服务器」那条路：打开前先把歌单聚合成快照推给主进程，
     * 页面里的书库墙、专辑页、搜索全是 Folia 原生 UI，数据是 MeloDock 自己的。
     * 点播不回 Folia 自己播 —— 它会回传到宿主，由 `trackPlayer` 执行（见 library-snapshot）。
     */
    const libraryStage = useFoliaStage({
        surface: "library",
        pageSource: source,
    });

    // 宿主模式下的播放指令只在这里订阅：资料库页是唯一的发起方。
    useEffect(() => setupFoliaHostCommands(), []);

    /**
     * 资料库的数据请求也在这里应答。
     *
     * 主进程收到 `/melo/provider/*` 后通过 IPC 问本窗口，这里从 IndexedDB /
     * 推荐引擎取数再回传（见 `core/folia/provider-source`）。
     */
    useEffect(() => setupFoliaProviderSource(), []);

    /**
     * 曲库快照先在后台推一份。
     *
     * 资料库的 webview 一挂载就去问 `/rest/getAlbumList2`，而快照聚合要读歌单（几百到几千首，
     * 真机上要一两秒）。如果等用户点开资料库才推，页面会先拿到空书架再自己刷新不出来 ——
     * 进模式就推，用户点开时数据早就在主进程里了。
     */
    useEffect(() => {
        void pushFoliaLibrary();
    }, []);

    /**
     * 大棚里点了关闭（‹ 返回 / × / Esc）：把 webview 收掉。
     *
     * 面板自己只能关掉里面那层弹窗，外面这块是宿主的，所以要靠这条信号。
     */
    const panelCloseSignal = foliaPanelCloseStore.useValue();
    useEffect(() => {
        if (panelCloseSignal > 0) {
            setPanelOpen(false);
        }
    }, [panelCloseSignal]);

    /**
     * 关掉大棚后刷新舞台。
     *
     * 大棚和舞台是两个 `<webview>`（各自的 JS 上下文），共享的只有 localStorage：
     * 面板里改的参数写进去了，但舞台那边的 store 实例不会收到通知，画面还停在旧参数上。
     * 关面板时重建一次舞台，读到的就是刚改的值 —— 比在两侧之间再造一套同步协议简单得多。
     */
    const stageReload = stage.reload;
    const panelWasOpen = useRef(false);
    useEffect(() => {
        if (panelOpen) {
            panelWasOpen.current = true;
            return;
        }
        // 只在「刚关掉」时重建；首次挂载时舞台自己会加载，不必多刷一遍。
        if (panelWasOpen.current) {
            panelWasOpen.current = false;
            stageReload();
        }
    }, [panelOpen, stageReload]);

    const duration = Math.max(0, currentMusic?.duration ?? 0);
    const currentTime = Math.max(0, progress?.currentTime ?? 0);
    const ratio = duration > 0 ? Math.min(1, currentTime / duration) : 0;

    /** 退出模式：**只有右上角那颗圆形按钮**（用户 2026-11-18 定义） */
    const exit = useCallback(() => {
        /**
         * 从刷歌页进来的：进入 F 时窗口已被还原成「MD 主页横屏尺寸」
         * （见 `more-menu.tsx` 的 `handleEnterFolia`），退出 F 要再变回 2:3 竖屏
         * 才能和刷歌页对齐。顺序：先是窗口逐帧收窄（此时 F 画面还在，能平滑缩放），
         * 收窄完再切回刷歌页 —— 反过来的话 ShuffleView 会先在横窗里渲染一帧变形。
         *
         * 从主页 / 播放页进来的（origin `main`）：窗口尺寸本来就没动过，直接切回。
         */
        if (foliaOriginStore.getValue() === "shuffle") {
            void (async () => {
                const resized = await requestEnterShuffleWindow();
                exitFoliaMode();
                /**
                 * 极少数情况下（用户连点退出、上一次窗口动画还没跑完）主进程会因
                 * `animating` 直接返回 false，窗口仍是横屏。切回刷歌页后稍等一拍再补
                 * 一次竖屏变形 —— 刷歌页在横窗里只是「暂时偏宽」，补上就归位，不阻断。
                 */
                if (!resized) {
                    window.setTimeout(() => {
                        void requestEnterShuffleWindow();
                    }, 460);
                }
            })();
            return;
        }
        exitFoliaMode();
    }, []);

    /**
     * 把「返回」交给某个 webview 里挂好的 `window.__meloBack`。
     *
     * 执行器在 Folia 的 `src/melo/back.ts`，规则由 `App` 接到导航 actions 上：
     * 书库任一分页 → 播放页、播放页 → 书库、歌单/专辑/歌手详情 → 书库；
     * 永远不会退出 F。页面还没挂上执行器（旧产物）时返回 false，让宿主走兜底。
     */
    const runWebviewBack = useCallback(async (element: HTMLElement | null): Promise<boolean> => {
        const view = element as
            | (HTMLElement & { executeJavaScript?: (code: string, gesture?: boolean) => Promise<unknown> })
            | null;
        if (!view?.executeJavaScript) {
            return false;
        }
        try {
            const handled = await view.executeJavaScript(
                "(typeof window.__meloBack === 'function') ? (window.__meloBack(), true) : false",
                true,
            );
            return handled === true;
        } catch {
            return false;
        }
    }, []);

    /**
     * 左上角返回 / 鼠标右键的**宿主侧入口**：只做 F 内部导航，永不退出模式。
     *
     * 层级（与界面的叠放顺序一致）：大棚 → 资料库层 → 舞台。
     * - 大棚开着：返回 = 收起大棚（与它自己的 ‹ 返回一致）；
     * - 资料库层开着：返回 = 收起这一层，露出下面的播放页；
     * - 其余：交给舞台页面的执行器（`melo=player` 里 书库 ↔ 播放页）。
     */
    const runMeloBack = useCallback(() => {
        if (panelOpen) {
            setPanelOpen(false);
            return;
        }
        if (libraryOpen) {
            setLibraryOpen(false);
            return;
        }
        void runWebviewBack(stageWebviewRef.current);
    }, [libraryOpen, panelOpen, runWebviewBack]);

    /**
     * 页面回传的 `melo-back`（旧产物的 `back-to-md` 也被主进程翻译成它）。
     *
     * webview 里的右键优先由页面自己处理（`index.html` 直接调 `__meloBack`）；
     * 这条路径是「执行器还没挂上」时的兜底 —— 宿主代跑同一套返回，**不再退出 F**。
     */
    const backSignal = foliaBackRequestStore.useValue();
    useEffect(() => {
        if (backSignal > 0) {
            runMeloBack();
        }
    }, [backSignal, runMeloBack]);

    /**
     * 右键 = 左上角返回（用户 2026-11-18 定义）。
     *
     * 只覆盖**宿主自己画的**区域（顶栏、占位符、加载层）。webview 里那一大片画面的
     * 右键宿主收不到 —— 那条手势由 Folia 页面自己接（`index.html` 里绑 `contextmenu`
     * → `window.__meloBack()`），两边合起来是「整个 F 模式窗口任意位置右键 = 返回」。
     */
    const handleContextMenu = useCallback(
        (event: React.MouseEvent<HTMLDivElement>) => {
            event.preventDefault();
            runMeloBack();
        },
        [runMeloBack],
    );

    // 穿透开关落到窗口上；退出模式时一定还原，否则窗口会「点不动」。
    useEffect(() => {
        window["@main/folia"]?.clickThrough?.(clickThrough);
        return () => window["@main/folia"]?.clickThrough?.(false);
    }, [clickThrough]);

    /**
     * 穿透状态下「顶栏是否浮出来」：**只读**主进程推来的状态。
     *
     * 为什么不在渲染层自己监听 `mousemove`（旧实现）：
     * ① 开启穿透的那颗按钮本身就在顶部 56px 热区里，点完的第一次 mousemove 会立刻
     *    判定「光标在热区」→ 发一次 `clickThrough(false)`，穿透开了又马上关掉，
     *    用户看到的就是「点穿透没有任何效果」；
     * ② 窗口穿透后 `{ forward: true }` 的 mousemove 转发并不可靠（最大化 / 无边框透明窗 /
     *    指针停在 `<webview>` 客层上都可能收不到），一旦收不到窗口就再也收不回来。
     *
     * 现在热区交给主进程每 80ms 采一次光标屏幕坐标（`now-playing.ts` 的
     * `setWindowClickThrough`）：离开过热区后再次进入并停留 200ms 才收回窗口，
     * 这里只负责跟着 `hotspot` 收起 / 放出 chrome。
     */
    useEffect(() => {
        if (!clickThrough) {
            setHotspot(false);
            return undefined;
        }
        const unsubscribe = window["@main/folia"]?.onClickThroughState?.((state) => {
            setHotspot(Boolean(state?.enabled && state?.hotspot));
        });
        return () => unsubscribe?.();
    }, [clickThrough]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key !== "Escape") {
                return;
            }
            // 设置面板里的输入框正在编辑时不抢 Esc（让用户先退出输入）
            const active = document.activeElement;
            if (active instanceof HTMLInputElement || active instanceof HTMLSelectElement) {
                return;
            }
            event.preventDefault();
            // Esc 也是「返回」：和大棚 / 资料库的关闭、书库 ↔ 播放页同一条逻辑。
            // **不退出 F** —— 退出只有右上角那颗按钮（用户 2026-11-18 定义）。
            runMeloBack();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [runMeloBack]);

    /**
     * 点进度条跳转。
     *
     * 用 `getBoundingClientRect` 算比例而不是读 `offsetX`：
     * 进度条有圆角与内边距，`offsetX` 相对的是 padding box，会和视觉位置差几像素。
     */
    const handleSeek = useCallback(
        (event: React.MouseEvent<HTMLDivElement>) => {
            if (duration <= 0) {
                return;
            }
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) {
                return;
            }
            const nextRatio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
            trackPlayer.seekTo(nextRatio * duration);
        },
        [duration],
    );

    /**
     * 资料库刷新：把动作转进资料库页面里执行。
     *
     * 一次调用的真实语义在 Folia 侧（`melo/boot` 的 `exposeHostedLibraryRefresh`）：
     * 先问主进程的 60 秒风控闸门（`/melo/provider/refresh`）→ 没被拒就把歌单 / 收藏专辑 /
     * 电台 / 探索四类数据各重读一遍。这里只负责按下、等回答、按回答记冷却。
     *
     * 回答形状 `{ ok, throttled, retryAfterMs }`；读不到（页面还没加载完、旧版页面没有这个入口）
     * 时按「什么也没发生」处理 —— 按钮不报错，只按 60 秒冷却，避免用户连点。
     */
    const handleLibraryRefresh = useCallback(async () => {
        const view = libraryWebviewRef.current as
            | (HTMLElement & { executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown> })
            | null;
        if (!view?.executeJavaScript || libraryRefreshBusy || libraryRefreshReadyAt > Date.now()) {
            return;
        }
        setLibraryRefreshBusy(true);
        try {
            const answer = (await view.executeJavaScript(
                "(typeof window.__meloLibraryRefresh === 'function') ? window.__meloLibraryRefresh() : null",
                true,
            )) as { ok?: boolean; throttled?: boolean; retryAfterMs?: number } | null;
            const retryAfterMs = Number(answer?.retryAfterMs);
            const waitMs = Math.max(60_000, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
            setLibraryRefreshReadyAt(Date.now() + waitMs);
            if (answer?.ok === false && answer.throttled !== true) {
                // 没有重取入口（未登录 / 平台没有账户）：不弹错，只记一行，按钮按冷却变灰。
                console.info("[Folia] 资料库刷新没有重取入口（未登录或首页未挂上）");
            }
        } catch (error) {
            console.warn("[Folia] 资料库刷新执行失败", error);
            setLibraryRefreshReadyAt(Date.now() + 60_000);
        } finally {
            setLibraryRefreshBusy(false);
        }
    }, [libraryRefreshBusy, libraryRefreshReadyAt]);

    /** 冷却倒计时（只在冷却期走；冷却结束自己停，不留常驻定时器） */
    useEffect(() => {
        if (libraryRefreshReadyAt <= Date.now()) {
            return undefined;
        }
        const timer = window.setInterval(() => {
            const now = Date.now();
            setLibraryRefreshNow(now);
            if (now >= libraryRefreshReadyAt) {
                window.clearInterval(timer);
            }
        }, 500);
        return () => window.clearInterval(timer);
    }, [libraryRefreshReadyAt]);

    const libraryRefreshRemainingMs = Math.max(0, libraryRefreshReadyAt - libraryRefreshNow);
    const libraryRefreshCooling = libraryRefreshRemainingMs > 0;
    const libraryRefreshSeconds = Math.ceil(libraryRefreshRemainingMs / 1000);

    return (
        <div
            className="folia-mode"
            data-daylight={isDaylight ? "true" : "false"}
            data-through={clickThrough ? "true" : "false"}
            /*
              Folia「播放页透明背景」的宿主侧状态：
              真正的颜色收敛写在 `<html data-folia-transparent="1">`（`app.scss` 收
              `.app-container`，`mode-view.scss` 收 `html / body / #root`）；
              这里这个同名属性只是 DOM 钩子，方便探针确认当前状态。
            */
            data-folia-transparent={pageTransparent ? "true" : "false"}
            /* 右键 = 返回 MeloDock（webview 内部那部分由 Folia 页面自己回传） */
            onContextMenu={handleContextMenu}
            /*
              播放界面由 Folia 自己画（`melo=player`）：底部控制栏、右下侧边面板都是它的，
              宿主的胶囊 dock 必须让位，否则两条进度条会叠在一起。
              顶部条仍然留着 —— 窗口按钮在 webview 里没有 `window.electron`，只能宿主画。
            */
            data-native-dock="true"
            /* 壁纸模式：鼠标不在顶部热区时，整屏只剩画面 */
            data-chrome={clickThrough && !hotspot ? "hidden" : "shown"}
        >
            {/* 画面 */}
            <div className="folia-mode--stage">
                {stage.src ? (
                    createElement("webview", {
                        key: stage.webviewKey,
                        ref: attachStageWebview,
                        src: stage.src,
                        className: "folia-mode--webview",
                        // 允许 file:// 页面连接 ws://127.0.0.1，并关闭后台节流
                        webpreferences:
                            "allowRunningInsecureContent=yes,backgroundThrottling=no",
                        allowpopups: false,
                    })
                ) : (
                    <div className="folia-mode--placeholder">
                        {stage.port
                            ? "正在准备 Folia 画面…"
                            : "本地服务未启动，请确认主进程日志（设置 → 关于 → 查看运行日志）"}
                    </div>
                )}
                {stage.loading && stage.src ? (
                    <div className="folia-mode--loading">Folia 加载中…</div>
                ) : null}
            </div>

            {/*
              顶部条：**只剩右侧一排**（悬停显现）。

              用户 2026-11-19 要求把左侧整块「常驻返回 + FOLIA 字样 + 当前播放歌曲名」删掉，
              并且不留空位 —— 所以这里不再有品牌 / 曲目标签，靠 `justify-content: flex-end`
              把按钮贴到右边；左半条仍是 `-webkit-app-region: drag` 的拖窗热区（从 `left: 132px`
              起，左上角 120×120 还给 Folia 自己的悬浮返回按钮）。
            */}
            <div className="folia-mode--top">
                {/*
                  穿透（桌面壁纸模式的开关）：本批**保留** —— 它是窗口级行为开关，
                  用户没有要求删，而且删掉后没有任何其它入口。
                */}
                <button
                    className="folia-mode--win folia-mode--through"
                    data-active={clickThrough ? "true" : "false"}
                    onClick={() => setClickThrough((on) => !on)}
                    title={
                        clickThrough
                            ? "鼠标穿透：开（整个窗口是桌面壁纸，鼠标贴顶才回来）"
                            : "鼠标穿透：关（点一下变成桌面壁纸）"
                    }
                >
                    <SvgAsset iconName={clickThrough ? "lock-open" : "lock-closed"} />
                </button>
                {/*
                  资料库的「刷新」：用户反馈——原来那颗圆钮画在 Folia 页面右上角，位置错了，
                  要和全屏 / 最小化 / 最大化 / 关闭同一排。所以放在这一排的最前，只在资料库
                  打开时出现（与原来「只在资料库首页显示」大致同一条可见条件：不打开资料库就没有
                  这一块可刷新的数据）。
                  按下 → 资料库页面里的 `window.__meloLibraryRefresh()`（见 handleLibraryRefresh）；
                  冷却中显示剩余秒数，正在刷新时图标自转。
                */}
                {libraryOpen ? (
                    <button
                        className="folia-mode--win folia-mode--lib-refresh"
                        data-folia-library-refresh={
                            libraryRefreshBusy ? "refreshing" : libraryRefreshCooling ? "cooling" : "idle"
                        }
                        disabled={libraryRefreshBusy || libraryRefreshCooling}
                        onClick={() => void handleLibraryRefresh()}
                        title={
                            libraryRefreshBusy
                                ? "资料库：正在刷新…"
                                : libraryRefreshCooling
                                    ? `资料库：刚刷新过，${libraryRefreshSeconds} 秒后可再刷新`
                                    : "刷新资料库（重新读取歌单 / 收藏专辑 / 电台 / 探索）"
                        }
                        aria-label={
                            libraryRefreshCooling
                                ? `资料库：刚刷新过，${libraryRefreshSeconds} 秒后可再刷新`
                                : "刷新资料库"
                        }
                    >
                        {libraryRefreshCooling ? (
                            <span className="folia-mode--lib-refresh-count">{libraryRefreshSeconds}</span>
                        ) : (
                            <SvgAsset iconName="arrow-path" />
                        )}
                    </button>
                ) : null}
                {/*
                  窗口按钮：照 Folia 桌面版播放页右上角那一排（全屏 / 最小化 / 最大化 / 关闭）。
                  Folia 那边这些按钮活在它自己的 Electron preload 里（`window.electron`），
                  我们这边是 webview，只能由宿主画 —— 但形状、顺序、悬停手感照抄，
                  验收时看起来才是同一个播放器。
                */}
                <button
                    className="folia-mode--win"
                    onClick={() => void requestToggleFullscreenMainWindow()}
                    title="进入全屏（F11）"
                >
                    <SvgAsset iconName="fullscreen-window" />
                </button>
                <button
                    className="folia-mode--win"
                    onClick={() => void requestMinimizeMainWindow()}
                    title="最小化"
                >
                    <SvgAsset iconName="minus" />
                </button>
                <button
                    className="folia-mode--win"
                    onClick={() => void requestToggleMaximizeMainWindow()}
                    title="最大化 / 还原"
                >
                    <SvgAsset iconName="square" />
                </button>
                <button
                    className="folia-mode--win folia-mode--win-close"
                    onClick={() => void requestCloseMainWindow()}
                    title="关闭"
                >
                    <SvgAsset iconName="x-mark" />
                </button>
                {/* 退出的是「模式」，不是窗口：这一颗留在最右，用圆形和窗口按钮区分 */}
                <button className="folia-mode--exit" onClick={exit} title="退出 Folia 模式（Esc）">
                    <SvgAsset iconName="arrow-left-end-on-rectangle" />
                </button>
            </div>

            {/* 资料库：Folia 原生书库页（数据来自 MeloDock 的 Subsonic 端点） */}
            {libraryOpen && libraryStage.src ? (
                createElement("webview", {
                    key: libraryStage.webviewKey,
                    // 顶栏「刷新资料库」要往页面里执行一次 `__meloLibraryRefresh()`，所以留句柄。
                    ref: attachLibraryWebview,
                    src: libraryStage.src,
                    className: "folia-mode--library-webview",
                    webpreferences: "allowRunningInsecureContent=yes,backgroundThrottling=no",
                    allowpopups: false,
                })
            ) : null}

            {/* 歌词样式大棚：Folia 原生面板（17 种样式 + 6 种背景的全部参数） */}
            {panelOpen && appearancePanel.src ? (
                createElement("webview", {
                    key: appearancePanel.webviewKey,
                    ref: attachAppearanceWebview,
                    src: appearancePanel.src,
                    className: "folia-mode--appearance-webview",
                    webpreferences: "allowRunningInsecureContent=yes,backgroundThrottling=no",
                    allowpopups: false,
                })
            ) : null}

            {/* 底部胶囊：悬停展开成完整控制栏 */}
            <div className="folia-mode--dock-zone">
                <div className="folia-mode--dock">
                    {/* 收起时只留封面 + 播放键（和 Folia 桌面版的紧凑胶囊同一个形态），悬停才展开整条 */}
                    {currentMusic?.artwork ? (
                        <img
                            className="dock-cover"
                            src={currentMusic.artwork}
                            alt=""
                            draggable={false}
                        ></img>
                    ) : null}
                    <button
                        className="dock-btn dock-btn--skip dock-extra"
                        title="上一首"
                        onClick={() => trackPlayer.skipToPrev("prev")}
                    >
                        <SvgAsset iconName="skip-left" />
                    </button>
                    <button
                        className="dock-btn dock-btn--play"
                        title={isPlaying ? "暂停" : "播放"}
                        onClick={() => {
                            if (isPlaying) {
                                trackPlayer.pause("button");
                            } else {
                                trackPlayer.resume();
                            }
                        }}
                    >
                        <SvgAsset iconName={isPlaying ? "pause" : "play"} />
                    </button>
                    <button
                        className="dock-btn dock-btn--skip dock-extra"
                        title="下一首"
                        onClick={() => trackPlayer.skipToNext("next")}
                    >
                        <SvgAsset iconName="skip-right" />
                    </button>

                    <div className="dock-extra dock-meta">
                        <span className="dock-meta--title" title={currentMusic?.title ?? ""}>
                            {currentMusic?.title ?? "暂无播放"}
                        </span>
                        <span className="dock-meta--artist" title={currentMusic?.artist ?? ""}>
                            {currentMusic?.artist ?? ""}
                        </span>
                    </div>

                    <div
                        className="dock-progress"
                        onClick={handleSeek}
                        role="slider"
                        aria-label="播放进度"
                        aria-valuemin={0}
                        aria-valuemax={Math.round(duration)}
                        aria-valuenow={Math.round(currentTime)}
                        tabIndex={0}
                        onKeyDown={(event) => {
                            if (duration <= 0) {
                                return;
                            }
                            if (event.key === "ArrowRight") {
                                event.preventDefault();
                                trackPlayer.seekTo(Math.min(duration, currentTime + 5));
                            } else if (event.key === "ArrowLeft") {
                                event.preventDefault();
                                trackPlayer.seekTo(Math.max(0, currentTime - 5));
                            }
                        }}
                    >
                        <span className="dock-progress--fill" style={{ width: `${ratio * 100}%` }} />
                        <span className="dock-progress--thumb" style={{ left: `${ratio * 100}%` }} />
                    </div>

                    <span className="dock-time dock-extra">
                        {formatTime(currentTime)} / {formatTime(duration)}
                    </span>
                </div>
            </div>

        </div>
    );
}

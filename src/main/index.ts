import { app, BrowserWindow, globalShortcut, protocol } from "electron";
import fs from "fs";
import path from "path";
import { setAutoFreeze } from "immer";
import { setupGlobalContext } from "@/shared/global-context/main";
import { setupI18n } from "@/shared/i18n/main";
import { handleDeepLink } from "./deep-link";
import logger from "@shared/logger/main";
import { PlayerState } from "@/common/constant";
import ThumbBarUtil from "@/common/thumb-bar-util";
import windowManager from "@main/window-manager";
import AppConfig from "@shared/app-config/main";
import TrayManager from "@main/tray-manager";
import WindowDrag from "@shared/window-drag/main";
import { IAppConfig } from "@/types/app-config";
import axios from "axios";
import { HttpsProxyAgent } from "https-proxy-agent";
import PluginManager from "@shared/plugin-manager/main";
import ServiceManager from "@shared/service-manager/main";
import utils from "@shared/utils/main";
import messageBus from "@shared/message-bus/main";
import shortCut from "@shared/short-cut/main";
import voidCallback from "@/common/void-callback";
import { setupLxRuntimeIpc } from "@shared/lx-runtime/main/ipc";
import { createCrossMatchProvider } from "@main/cross-match-provider";
import { setupPlatformAdapterIpc } from "@shared/platform-adapter/main/ipc";
import { setupPlatformAuth } from "@main/platform-auth-setup";
import { setupRemoteApi } from "@main/remote-api-setup";
import { setupImageColorIpc } from "@shared/image-color/ipc";
import { setupSystemFontIpc } from "@shared/system-font/ipc";
import { bootSourceRegistry } from "@shared/source-registry/main/ipc";
import { getSourceStatsStore, flushSourceStats } from "@shared/source-stats/main/io";
import { configurePlatformHttp } from "@shared/platform-http/main/index";
import { setupMediaProbeIpc } from "@shared/media-probe/main/ipc";
import { setupMediaCacheIpc } from "@shared/media-cache/main/ipc";
import { setupPlaybackDiag, recordPlaybackDiag } from "@main/playback-diag";
import { setupPlaybackDiagIpc } from "@main/playback-diag/ipc";
import { createResolveDiagEmitter } from "@main/playback-diag/resolve-events";
import { setupSkinWindowIpc } from "@shared/skin-window/main";
import { setupShuffleWindowIpc } from "@main/shuffle-window";
import { setupWindowChromeIpc, setupWindowControlIpc } from "@main/window-control";
import { setupFoliaIpc } from "@main/folia/now-playing";
import { setupFoliaWindowIpc } from "@main/folia/window";
import qqApiManager from "@main/qq-api/manager";
import { bindTxSessionToPlatformAuth } from "@main/qq-api/session-bridge";
import { setupQqApiIpc } from "@main/qq-api/ipc";
import { setupLocalAssetProtocol } from "@shared/local-asset/main";
import {
    applyCacheConfig,
    registerMediaCacheProtocol,
} from "@shared/media-cache/main";
import type { LxLogger } from "@shared/lx-runtime/main/sandbox";
import { handleSquirrelStartup, ensureSquirrelShortcuts } from "./squirrel-startup";

/**
 * Squirrel.Windows 的安装/卸载事件必须**最先**处理。
 *
 * 命中时本进程是安装器拉起来的"临时进程"，函数内部会 `app.exit(0)`，
 * 后面的所有初始化（单实例锁、协议登记、窗口）都不应该再跑 ——
 * 否则安装过程中会闪一个窗口，单实例锁还会把正常的实例顶掉。
 */
handleSquirrelStartup();

// portable
if (process.platform === "win32") {
    try {
        const appPath = app.getPath("exe");
        const portablePath = path.resolve(appPath, "../portable");
        const portableFolderStat = fs.statSync(portablePath);
        if (portableFolderStat.isDirectory()) {
            const appPathNames = ["appData", "userData"];
            appPathNames.forEach((it) => {
                app.setPath(it, path.resolve(portablePath, it));
            });
        }
    } catch (e) {
        // pass
    }
}

setAutoFreeze(false);

/**
 * 调试用 CDP 端口。
 *
 * 设置环境变量 `MELODOCK_DEBUG_PORT=9222` 后启动，Electron 会监听 9222，
 * 外部（脚本 / Chrome DevTools）就能通过 Chrome DevTools 协议接管界面 ——
 * 自动化截图、切路由、读控制台报错都靠它。
 *
 * **默认不开**：这是本地监听端口，正常使用不该暴露。
 * 只在开发/验证时通过环境变量临时打开，不影响打包产物。
 *
 * 必须在 `app.whenReady()` 之前调用 `appendSwitch`，ready 之后再设无效。
 */
const debugPort = process.env.MELODOCK_DEBUG_PORT;
if (debugPort) {
    app.commandLine.appendSwitch("remote-debugging-port", debugPort);
    // 让 CDP 的 target 列表稳定可读（默认值在有多个 webview 时会变）
    app.commandLine.appendSwitch("remote-allow-origins", "*");
}

/** 界面固定语言：设置页已移除语言切换，i18n 不再跟随 `normal.language` */
const FIXED_LANG = "zh-CN";


if (process.defaultApp) {
    if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient("musicfree", process.execPath, [
            path.resolve(process.argv[1]),
        ]);
    }
} else {
    app.setAsDefaultProtocolClient("musicfree");
}

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
        app.quit();
    }
});

app.on("activate", () => {
    // On OS X it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) {
        windowManager.showMainWindow();
    }
});

if (!app.requestSingleInstanceLock()) {
    app.exit(0);
}

app.on("second-instance", (_evt, commandLine) => {
    if (windowManager.mainWindow) {
        windowManager.showMainWindow();
    }

    if (process.platform !== "darwin") {
        handleDeepLink(commandLine.pop());
    }
});

app.on("open-url", (_evt, url) => {
    handleDeepLink(url);
});

app.on("will-quit", () => {
    globalShortcut.unregisterAll();
});

/**
 * 退出前硬杀 QQ API 子进程。
 *
 * Windows 没有进程组语义，父进程退出**不会**带走孩子；而上游自己 `server.close()`
 * 也退不掉（axios keepAlive socket 还挂着）。不在这里 kill，每重启一次应用就会
 * 残留一个占着随机端口的 node 进程。
 */
app.on("before-quit", () => {
    qqApiManager.killNow();
});

// P2：退出前把未落盘的源统计 flush（去抖 3s，退出时可能还没写）。
// 统计是设备本地运行指标，写失败只记日志，绝不影响退出。
app.on("before-quit", () => {
    flushSourceStats();
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
/**
 * 自定义缓存协议必须在 **app ready 之前**登记特权，
 * 否则 `stream` / Range 不生效，音频拖动进度条会卡死。
 */
/**
 * 自定义协议要在 app ready **之前**一次性登记完。
 *
 * 注意：这个 API 多次调用时行为不完全一致（可能互相覆盖），
 * 所以两个 scheme 写在同一次调用里。
 */
protocol.registerSchemesAsPrivileged([
    {
        scheme: "melodock-cache",
        /**
         * `corsEnabled` + handler 里的 `Access-Control-Allow-Origin` 是配套的：
         * 只给 `corsEnabled` 不给 ACAO，`fetch()` 反而从「protocol 不支持 fetch」
         * 变成「CORS 拦下」，两种都是 `TypeError: Failed to fetch`。
         *
         * 媒体元素是 no-cors 请求，不依赖这两项；但 `fetch()` 要读到
         * `Content-Range` 之类的响应头（探针 / 将来的对外导出）就必须有。
         */
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true,
        },
    },
    {
        // 皮肤背景图读本地文件用（file:/// 会被跨域策略拦掉）
        scheme: "melodock-file",
        privileges: { standard: true, secure: true, supportFetchAPI: true },
    },
]);

/**
 * 任务栏身份（AppUserModelID）。
 *
 * 必须在 `whenReady` **之前**设（Windows 用它把窗口归到某个任务栏项）：
 * - 不设时，开发模式的窗口会被算到 `electron.exe` 名下，任务栏拿的是 Electron 的
 *   图标 —— 看起来就是「图标没换」；
 * - 与安装器写进快捷方式的 `APP_USER_MODEL_ID`（`com.melodock.desktop`）保持一致，
 *   安装版的固定项、跳转列表才不会分裂成两条。
 */
app.setAppUserModelId("com.melodock.desktop");

app.whenReady().then(async () => {
    logger.logPerf("App Ready");
    /**
     * 内置 QQ 音乐 API 子进程（P0-1）。
     *
     * 只负责「把 93 条 QQ 路由的服务跑起来」，数据面（`/melo/provider/*`）还没接。
     * 刻意**不 await**：最坏情况要等 20s ready 超时，不能把首屏拖成黑屏；
     * `startIfNeeded()` 内部已把异常收敛成 `null` + 日志，所以这里不需要 catch。
     * 登录页第一次请求 `/melo/qq/login/*` 时还有一次按需拉起兜底。
     */
    void qqApiManager.startIfNeeded();
    /**
     * 补建快捷方式：Squirrel 的 Setup.exe 实测不会触发 `--squirrel-install`，
     * 不补的话装完桌面/开始菜单都没有图标。只在首次启动生效，详见函数注释。
     */
    ensureSquirrelShortcuts();
    setupGlobalContext();
    await AppConfig.setup(windowManager);

    // 播放缓存：协议 + IPC（配置就绪后才能拿到缓存目录与上限）
    applyCacheConfig();
    registerMediaCacheProtocol();
    setupMediaCacheIpc();
    // 播放诊断日志：批量异步落盘 + IPC（配置就绪后才能计算开关默认值）
    setupPlaybackDiag();
    setupPlaybackDiagIpc();
    // 首页账号卡片区（猜你喜欢 / 收藏歌单 / 私藏专辑 / 私人FM）：QQ 音乐数据面 IPC
    setupQqApiIpc();

    // 皮肤设置窗口：主窗口点「皮肤」按钮时开一个独立小窗
    setupSkinWindowIpc();
    // 刷歌模式：窗口变形成 2:3 竖屏并锁定比例（退出时精确还原）
    setupShuffleWindowIpc(() => windowManager.mainWindow);
    // 最小化主窗口：去任务栏还是收进托盘，由主进程按任务栏当前状态自动判断
    setupWindowControlIpc(() => windowManager.mainWindow);
    setupWindowChromeIpc(() => windowManager.mainWindow);
    // Folia：歌词可视化页面的 Now Playing 桥（懒启动，打开页面才监听端口）
    setupFoliaIpc();
    // Folia 独立窗口：点 F 打开，默认尺寸取主窗口当前 getSize()（刷歌竖屏先还原）
    setupFoliaWindowIpc({
        getMainWindow: () => windowManager.mainWindow,
        showFoliaWindow: (size) => windowManager.showFoliaWindow(size),
        closeFoliaWindow: () => windowManager.closeFoliaWindow(),
        toggleFoliaFullscreen: () => windowManager.toggleFoliaFullscreen(),
    });
    // 本地图片协议：皮肤背景图走它读取（file:// 会被跨域策略拦掉）
    setupLocalAssetProtocol();

    /**
     * 界面语言固定中文。
     *
     * 设置页已经去掉语言切换项，但历史配置里可能残留 `en-US`。
     * 这里先把配置纠正成 zh-CN（插件 env.lang 等直接读配置的地方也就对上了），
     * `getDefaultLang` 则不再读配置，确保界面一定是中文。
     * 配置键本身保留不删，避免配置迁移报错。
     */
    if (AppConfig.getConfig("normal.language") !== FIXED_LANG) {
        AppConfig.setConfig({ "normal.language": FIXED_LANG });
    }

    await setupI18n({
        getDefaultLang() {
            return FIXED_LANG;
        },
        onLanguageChanged(lang) {
            AppConfig.setConfig({
                "normal.language": lang,
            });
            if (process.platform === "win32") {

                ThumbBarUtil.setThumbBarButtons(windowManager.mainWindow, messageBus.getAppState().playerState === PlayerState.Playing);
            }
        },
    });
    utils.setup(windowManager);
    PluginManager.setup(windowManager);
    TrayManager.setup(windowManager);
    WindowDrag.setup();
    shortCut.setup().then(voidCallback);
    logger.logPerf("Create Main Window");
    // Setup message bus & app state
    messageBus.onAppStateChange((_, patch) => {
        if ("musicItem" in patch) {
            TrayManager.buildTrayMenu();
            const musicItem = patch.musicItem;
            const mainWindow = windowManager.mainWindow;

            if (mainWindow) {
                const thumbStyle = AppConfig.getConfig("normal.taskbarThumb");
                if (process.platform === "win32" && thumbStyle === "artwork") {
                    ThumbBarUtil.setThumbImage(mainWindow, musicItem?.artwork);
                }
                if (musicItem) {
                    mainWindow.setTitle(
                        musicItem.title + (musicItem.artist ? ` - ${musicItem.artist}` : ""),
                    );
                } else {
                    mainWindow.setTitle(app.name);
                }
            }
        } else if ("playerState" in patch) {
            TrayManager.buildTrayMenu();
            const playerState = patch.playerState;

            if (process.platform === "win32") {
                ThumbBarUtil.setThumbBarButtons(windowManager.mainWindow, playerState === PlayerState.Playing);
            }
        } else if ("repeatMode" in patch) {
            TrayManager.buildTrayMenu();
        } else if ("lyricText" in patch && process.platform === "darwin") {
            if (AppConfig.getConfig("lyric.enableStatusBarLyric")) {
                TrayManager.setTitle(patch.lyricText);
            } else {
                TrayManager.setTitle("");
            }
        }
    });

    // T24：平台账号扫码登录（网易云 / QQ 音乐）。
    //
    // ⚠️ **必须排在 `showMainWindow()` 之前**，原因不是性能而是正确性：
    // `registerPlatformAuthIpc()` 是 `setupPlatformAuth()` 的最后一步，
    // 而渲染进程一 `loadURL` 就可能挂载完成并首拉 `get-accounts`。
    // 若窗口先建、handler 后注册，首拉会 reject（"No handler registered for ..."）；
    // 更糟的是**它不会自愈** —— 启动时的账号恢复是「恢复」不是「变更」，
    // 不会广播 `accountsChanged`，于是侧栏整个会话停在「未登录」，
    // 症状和「重启掉登录态」一模一样，排查时极易误判。
    //
    // 代价只是首屏晚几十毫秒（要读 accounts.json + credential-handles.json + DPAPI 解密），
    // 换来「窗口出现时登录态一定已就绪」，对所有渲染层消费者（侧栏 / 设置页）都成立。
    try {
        const platformAuth = await setupPlatformAuth();
        /**
         * P4-a：把 MD 的 QQ 音乐登录态**同步进** qq-api 子进程。
         *
         * 登录入口仍然只有 MD 一个（手机 QQ 扫码），子进程不弹第二张码；
         * 这里挂上账号变更订阅，登录 / 登出 / 换号都会立刻同步或清除会话。
         */
        bindTxSessionToPlatformAuth(platformAuth);
    } catch (error) {
        // 登录不可用不能拖垮启动：反向验收 8 要求「任何登录失败都按未登录继续」
        logger.logError("platform-auth", error as Error);
    }

    /**
     * 统一请求桥（汽水 / 波点 / 酷狗）。
     *
     * ⚠️ **必须在 `setupPlatformAuth()` 之后**：桥的唯一凭证来源是
     * `PlatformAuth` 的 `CredentialService`，太早装配会拿到空镜像
     * （= 首屏所有账号操作都被判「未登录」）。
     *
     * 单独 try：桥不可用只是「这三家不能登录 / 不能同步收藏」，
     * 不能让已经就绪的 wy / tx 跟着一起挂。
     */
    try {
        await setupRemoteApi();
    } catch (error) {
        logger.logError("remote-api", error as Error);
    }

    messageBus.setup(windowManager);

    windowManager.showMainWindow();

    /**
     * 任务栏图标（Windows）：只设 `app.setAppUserModelId()` 还不够。
     *
     * 安装版「卸载重装仍是旧 Electron 原子图标」的 Shell 侧根因有三条：固定项
     * .lnk 不更新、图标缓存以「路径+文件大小」为键（换 .rsrc 后大小恒定）、
     * AppID 没有显式图标。安装器收尾会统一处理（见 installer/windows-shell.js），
     * 这里补上**窗口级**的显式图标与显示名，让运行按钮 / 新固定的显示也有
     * 正确来源。`relaunchCommand` 与 `relaunchDisplayName` 必须成对设置，否则
     * Electron 会忽略两者。
     */
    if (process.platform === "win32") {
        const mainWindow = BrowserWindow.getAllWindows()[0];
        if (mainWindow) {
            mainWindow.setAppDetails({
                appId: "com.melodock.desktop",
                appIconPath: process.execPath,
                appIconIndex: 0,
                relaunchCommand: `"${process.execPath}"`,
                relaunchDisplayName: "MeloDock",
            });
        }
    }

    bootstrap();

});

async function bootstrap() {
    ServiceManager.setup(windowManager);

    const downloadPath = AppConfig.getConfig("download.path");
    if (!downloadPath) {
        AppConfig.setConfig({
            "download.path": app.getPath("downloads"),
        });
    }

    const minimodeEnabled = AppConfig.getConfig("private.minimode");

    if (minimodeEnabled) {
        windowManager.showMiniModeWindow();
    }

    /** 一些初始化设置 */
    // 初始化桌面歌词
    const desktopLyricEnabled = AppConfig.getConfig("lyric.enableDesktopLyric");

    if (desktopLyricEnabled) {
        windowManager.showLyricWindow();
    }

    AppConfig.onConfigUpdated((patch) => {
        // 桌面歌词锁定状态
        if ("lyric.lockLyric" in patch) {
            const lyricWindow = windowManager.lyricWindow;
            const lockState = patch["lyric.lockLyric"];

            if (!lyricWindow) {
                return;
            }
            if (lockState) {
                lyricWindow.setIgnoreMouseEvents(true, {
                    forward: true,
                });
            } else {
                lyricWindow.setIgnoreMouseEvents(false);
            }
        }
        if ("shortCut.enableGlobal" in patch) {
            const enableGlobal = patch["shortCut.enableGlobal"];
            if (enableGlobal) {
                shortCut.registerAllGlobalShortCuts();
            } else {
                shortCut.unregisterAllGlobalShortCuts();
            }
        }
    });


    // 初始化代理
    const proxyConfigKeys: Array<keyof IAppConfig> = [
        "network.proxy.enabled",
        "network.proxy.host",
        "network.proxy.port",
        "network.proxy.username",
        "network.proxy.password",
    ];

    AppConfig.onConfigUpdated((patch, config) => {
        let proxyUpdated = false;
        for (const proxyConfigKey of proxyConfigKeys) {
            if (proxyConfigKey in patch) {
                proxyUpdated = true;
                break;
            }
        }

        if (proxyUpdated) {
            if (config["network.proxy.enabled"]) {
                handleProxy(true, config["network.proxy.host"], config["network.proxy.port"], config["network.proxy.username"], config["network.proxy.password"]);
            } else {
                handleProxy(false);
            }
            // T05：platform-http 的代理必须跟随设置实时更新。
            // 它的默认值是 `proxy: false`（直连），**从不读 HTTP_PROXY/HTTPS_PROXY** 环境变量。
            configurePlatformHttp({ proxy: resolveLxProxyConfig() });
        }
    });

    handleProxy(
        AppConfig.getConfig("network.proxy.enabled"),
        AppConfig.getConfig("network.proxy.host"),
        AppConfig.getConfig("network.proxy.port"),
        AppConfig.getConfig("network.proxy.username"),
        AppConfig.getConfig("network.proxy.password"),
    );

    // T05：平台请求层（platform-http）的代理与超时，**唯一来源是设置页**。
    // cookieProvider（登录态注入）在下面的 setupPlatformAuth() 里接，
    // 因为它依赖 CredentialService 已经 bootstrap 完。
    configurePlatformHttp({
        proxy: resolveLxProxyConfig(),
        timeoutMs: 15000,
        retries: 2,
    });

    // T24 的平台账号登录装配已上移到 `app.whenReady()` 里、`showMainWindow()` 之前
    // （IPC handler 必须先于窗口存在，否则渲染层首拉 `get-accounts` 会打空且不自愈）。

    // 落雪运行时 IPC（T07）。
    // 代理**只来自设置页**（network.proxy.*），绝不读 HTTP_PROXY / HTTPS_PROXY 环境变量 ——
    // 否则会复现「昨天能跑今天全挂、换台机器又好了」（ARCHITECTURE §4.7a）。
    // 注意：代理在脚本初始化时注入，改代理后需要对已注册脚本调一次 retryScript 才生效。
    try {
        /**
         * 跨平台匹配（歌单来源平台 ↔ 播放取址平台解耦的接线点）。
         *
         * 音源脚本只覆盖 wy / tx，而歌单可能来自汽水 / 酷狗 / 酷我 —— 不给这条实现，
         * 编排层走到跨平台分支只会记一条 `noCrossMatch` 然后跳过，汽水歌单一首也播不出来。
         *
         * ⚠️ `getLxRuntime` 是**单例**，options 只在**首次构造**时生效。本函数里
         * `setupLxRuntimeIpc` 是第一个构造点（在 `bootSourceRegistry` 之前），
         * 但它下面的 `bootSourceRegistry` 也会透传 options（防以后调换顺序时静默丢实现）。
         */
        const matchMusicItem = createCrossMatchProvider({
            onWarn: (message, extra) => logger.logInfo(`[lx-runtime][warn] ${message}`, extra),
            onInfo: (message, extra) => logger.logInfo(`[lx-runtime] ${message}`, extra),
        });
        // P2：源 / 平台运行统计（读盘 + 供排序 / IPC / 采集共用同一个单例）。
        // 必须在 setupLxRuntimeIpc 之前创建：LxRuntime 是单例，options 只在首次构造生效。
        const sourceStatsStore = getSourceStatsStore();
        const sourceStatsOptions = {
            onSourceStat: (sample: { sourceId: string; platform: string; ok: boolean; ms: number }) =>
                sourceStatsStore.record(sample),
            getSourceStatSummary: () => ({
                sources: sourceStatsStore.getSourceSummaries(),
                platforms: sourceStatsStore.getPlatformSummaries(),
            }),
        };
        setupLxRuntimeIpc({
            proxy: resolveLxProxyConfig(),
            logger: createLxRuntimeLogger(),
            matchMusicItem,
            ...sourceStatsOptions,
            // 取址 / 预加载进度 → 播放诊断日志（主进程直接落盘，不绕渲染进程）
            onResolveProgress: createResolveDiagEmitter({ record: recordPlaybackDiag }),
        });
        // 流探测 IPC：渲染进程不能自己 fetch 探测（会有两套判据），统一经主进程
        setupMediaProbeIpc();
        // 平台适配器 IPC（T11/T12）：搜索与歌单解析。
        // 落雪音源脚本只提供 musicUrl，不提供 search —— 搜索只能走这里。
        setupPlatformAdapterIpc();
        setupImageColorIpc();
        setupSystemFontIpc();
        // 音源注册表（T06）：注册 IPC + 扫盘加载用户导入的脚本。
        // 必须 await —— T10 的音源管理页一打开就要有数据，晚一步会「空列表闪一下」。
        const registrySetup = await bootSourceRegistry({
            proxy: resolveLxProxyConfig(),
            logger: createLxRuntimeLogger(),
            matchMusicItem,
        });
        logger.logInfo(
            "source-registry: 启动加载完成",
            `扫描 ${registrySetup.scanned} 个文件 / 新注册 ${registrySetup.registered} / 跳过 ${registrySetup.skipped} / 失败 ${registrySetup.failed} / 耗时 ${registrySetup.elapsedMs}ms`,
        );
    } catch (error) {
        logger.logError("lx-runtime", error as Error);
    }
}

/**
 * 把项目 logger 适配成落雪运行时需要的 `LxLogger` 形态。
 *
 * `@shared/logger/main` 暴露的是 `logInfo / logError / logPerf`，
 * 而运行时（可单测、不依赖 electron）用的是 `info / warn / error / debug`。
 *
 * @returns 适配后的日志器
 */
function createLxRuntimeLogger(): LxLogger {
    return {
        info: (message: string, extra?: unknown) => logger.logInfo(`[lx-runtime] ${message}`, extra),
        warn: (message: string, extra?: unknown) => logger.logInfo(`[lx-runtime][warn] ${message}`, extra),
        error: (message: string, error?: unknown) =>
            logger.logError(
                "lx-runtime",
                error instanceof Error ? error : new Error(String(error ?? message)),
                { message },
            ),
        debug: () => undefined,
    };
}

/**
 * 把设置页的 `network.proxy.*` 转成 lx 运行时需要的代理配置。
 *
 * @returns 代理配置；未启用时返回 false（= 直连）
 */
function resolveLxProxyConfig(): false | { protocol: string; host: string; port: number } {
    if (!AppConfig.getConfig("network.proxy.enabled")) {
        return false;
    }
    const host = String(AppConfig.getConfig("network.proxy.host") ?? "").trim();
    const port = Number(AppConfig.getConfig("network.proxy.port") ?? 0);
    if (!host || !port) {
        return false;
    }
    // host 可能是 `http://127.0.0.1` 或 `127.0.0.1`，统一拆成 protocol + hostname
    try {
        const parsed = new URL(host.includes("://") ? host : `http://${host}`);
        return { protocol: parsed.protocol, host: parsed.hostname, port };
    } catch {
        return { protocol: "http:", host, port };
    }
}


function handleProxy(enabled: boolean, host?: string | null, port?: string | null, username?: string | null, password?: string | null) {
    try {
        if (!enabled) {
            axios.defaults.httpAgent = undefined;
            axios.defaults.httpsAgent = undefined;
        } else if (host) {
            const proxyUrl = new URL(host);
            proxyUrl.port = port;
            proxyUrl.username = username;
            proxyUrl.password = password;
            const agent = new HttpsProxyAgent(proxyUrl);

            axios.defaults.httpAgent = agent;
            axios.defaults.httpsAgent = agent;
        } else {
            throw new Error("Unknown Host");
        }
    } catch (e) {
        axios.defaults.httpAgent = undefined;
        axios.defaults.httpsAgent = undefined;
    }
}

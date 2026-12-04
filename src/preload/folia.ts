/**
 * @file preload/folia.ts
 * @description
 * Folia 页面桥。
 *
 * 两个 preload 都会引入本文件：
 * - 主窗口（`src/preload/index.ts`）：`FoliaSnapshotBridge` 用 `update()` 推快照、
 *   `start()` 懒启动 Now Playing 服务；
 * - Folia 独立窗口（`src/preload/folia-window.ts`）：只用 `start()` / `status()`
 *   拿实际端口与内置页地址来拼 webview URL，**不调 `update()`**。
 *
 * `start()` 在主进程侧幂等（含并发去重），两边都调也只会监听一个端口。
 * 通道名与 `@main/folia/now-playing` 的 `FOLIA_IPC_CHANNELS` **逐字一致**
 * （preload 独立打包，不 import 主进程模块）。
 */

import { contextBridge, ipcRenderer } from "electron";

const CHANNELS = {
    start: "@main/folia/start",
    update: "@main/folia/update",
    status: "@main/folia/status",
    clickThrough: "@main/folia/click-through",
    clickThroughState: "@main/folia/click-through-state",
    library: "@main/folia/library",
    hostCommand: "@main/folia/host-command",
    providerRequest: "@main/folia/provider-request",
    providerResponse: "@main/folia/provider-response",
    songDetails: "@main/folia/song-details",
    manualRefresh: "@main/folia/manual-refresh",
} as const;

const mod = {
    /**
     * 启动本地 Now Playing 服务（幂等）。
     *
     * @returns 实际端口与内置 Folia 页面地址
     */
    start: (): Promise<{ port: number; builtinPageUrl: string }> =>
        ipcRenderer.invoke(CHANNELS.start),

    /**
     * 推送当前播放快照（歌曲 / 歌词 / 进度）。
     *
     * @param snapshot 快照对象
     */
    update: (snapshot: unknown): void => {
        ipcRenderer.send(CHANNELS.update, snapshot);
    },

    /** 查询服务状态（端口 / 已连接的 Folia 页面数） */
    status: (): Promise<{ port: number; clients: number }> =>
        ipcRenderer.invoke(CHANNELS.status),

    /**
     * 开关鼠标穿透。
     *
     * 打开后整个窗口不吃鼠标（`forward: true` 仍转发 mousemove），画面就像桌面壁纸；
     * 但画面上那些 Folia 自己的按钮也点不到了，所以退出要在窗口边缘留一个热区。
     *
     * @param enabled 是否让鼠标穿过窗口
     */
    clickThrough: (enabled: boolean): void => {
        ipcRenderer.send(CHANNELS.clickThrough, enabled);
    },

    /**
     * 订阅穿透状态（主进程采样光标后推过来）。
     *
     * 热区判定在主进程（`screen.getCursorScreenPoint()` + 窗口 bounds，80ms 一次），
     * 渲染层只按 `hotspot` 收起 / 放出顶栏 —— **不要**再自己监听 mousemove：
     * 开启按钮就在热区里，自己算会在点开的一瞬间把穿透关掉（表现为「点了没反应」）。
     *
     * @param listener 收到状态的回调
     * @returns 取消订阅
     */
    onClickThroughState: (listener: (state: IFoliaClickThroughState) => void): (() => void) => {
        const handler = (_event: unknown, state: IFoliaClickThroughState): void => listener(state);
        ipcRenderer.on(CHANNELS.clickThroughState, handler);
        return () => ipcRenderer.off(CHANNELS.clickThroughState, handler);
    },

    /**
     * 推送曲库快照。
     *
     * 主进程把它当 Subsonic 服务器的数据源：Folia 的资料库页
     * （`<webview>` 里的 `?melo=library`）靠它拿到 MeloDock 的歌单与歌曲。
     *
     * @param snapshot 曲库快照
     * @param options `refreshFolia: true` = 这是**迟到补推**（虚拟歌单刚算完），
     *   主进程会把已打开的资料库页刷一次（否则页面不知道快照换了，仍显示空书库）
     */
    setLibrary: (snapshot: unknown, options?: { refreshFolia?: boolean }): void => {
        ipcRenderer.send(CHANNELS.library, snapshot, options);
    },

    /**
     * 订阅「Folia 页面对宿主发起的播放动作」。
     *
     * @param listener 收到指令的回调
     * @returns 取消订阅
     */
    onHostCommand: (listener: (command: unknown) => void): (() => void) => {
        const handler = (_event: unknown, command: unknown): void => listener(command);
        ipcRenderer.on(CHANNELS.hostCommand, handler);
        return () => ipcRenderer.off(CHANNELS.hostCommand, handler);
    },

    /**
     * 订阅「主进程要资料库数据」的请求。
     *
     * 主进程收到 Folia 的 `/melo/provider/*` 后交给这条通道，渲染层取完数
     * 再用 {@link respondProvider} 回传。
     *
     * @param listener 收到请求的回调
     * @returns 取消订阅
     */
    onProviderRequest: (listener: (payload: unknown) => void): (() => void) => {
        const handler = (_event: unknown, payload: unknown): void => listener(payload);
        ipcRenderer.on(CHANNELS.providerRequest, handler);
        return () => ipcRenderer.off(CHANNELS.providerRequest, handler);
    },

    /**
     * 回答一次资料库数据请求。
     *
     * @param payload `{ id, data }`
     */
    respondProvider: (payload: unknown): void => {
        ipcRenderer.send(CHANNELS.providerResponse, payload);
    },

    /**
     * 按 Folia 的 raw 歌曲 id 补详情（`tx::<songmid>` 等）。
     *
     * 资料库点播回传的 id 只有字符串，标题 / 歌手 / 封面 / 时长都在主进程的 QQ 歌曲池里；
     * 播放队列要靠这份详情才建得起来。
     *
     * @param ids raw 歌曲 id 列表
     * @returns 取到的 Folia 歌曲 raw（拿不到的不会出现在结果里）
     */
    resolveSongs: (ids: string[]): Promise<unknown[]> =>
        ipcRenderer.invoke(CHANNELS.songDetails, ids),

    /**
     * 手动刷新的 60 秒记账（**不发任何平台请求**）。
     *
     * 主进程持有全应用唯一的一份计时器，F 资料库的刷新按钮（HTTP
     * `POST /melo/provider/refresh`）与这里打的是同一份记账 —— 两个界面因此共享
     * 同一个 60 秒窗口，不会一分钟内各打一轮平台请求。
     *
     * 调用方拿到 `ok:true` 后**自己**去重取数据；`throttled:true` 时应按
     * `retryAfterMs` 提示「还需等 N 秒」。
     *
     * @returns 节流结果
     */
    manualRefresh: (): Promise<IManualRefreshResult> =>
        ipcRenderer.invoke(CHANNELS.manualRefresh),
};

/** 穿透状态（与主进程 `now-playing.ts` 的同名类型一致） */
export interface IFoliaClickThroughState {
    /** 穿透是否打开 */
    enabled: boolean;
    /** 光标此刻是否停在顶部热区（`true` = 窗口已收回，顶栏可点） */
    hotspot: boolean;
}

/** 手动刷新的节流结果（与主进程 `IRefreshPayload` 同构） */
export interface IManualRefreshResult {
    /** 本次刷新是否被受理（`true` = 可以去重取数据了） */
    ok: boolean;
    /** 是否因为太频繁被节流 */
    throttled: boolean;
    /** 距离下次可刷新还剩多少毫秒（`0` = 现在就可以） */
    retryAfterMs: number;
}

contextBridge.exposeInMainWorld("@main/folia", mod);

/**
 * 刷新记账的独立手柄。
 *
 * 与 `window["@main/folia"].manualRefresh()` 是**同一个函数**，只是让 UI 侧能按
 * 「这件事一格桥」的方式接入（刷新冷却与播放快照无关，不必进那个大对象）。
 * 两个名字任选其一，别同时用。
 */
contextBridge.exposeInMainWorld("@main/folia/refresh", {
    manual: mod.manualRefresh,
});

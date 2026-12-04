interface Window {
  path: typeof import("node:path");
  /**
   * 刷歌模式的窗口桥（`src/preload/shuffle-window.ts` 暴露）。
   *
   * 可选：只有在主窗口的 preload 里才会注入，扩展窗口 / 单测环境里没有。
   */
  "@main/window/shuffle"?: {
    /** 进入刷歌模式：窗口 2:3 竖屏 + 锁定比例 */
    enter: () => Promise<boolean>;
    /** 退出刷歌模式：还原进入前的尺寸与位置 */
    exit: () => Promise<boolean>;
  };
  /**
   * 主窗口控制的窗口桥（`src/preload/window-control.ts` 暴露）。
   *
   * 可选：只有在主窗口的 preload 里才会注入，扩展窗口 / 单测环境里没有。
   */
  "@main/window/control"?: {
    /**
     * 最小化主窗口。去处由主进程决定：
     * 任务栏有图标 → 最小化到任务栏；没有图标 → 收进托盘。
     *
     * @returns 实际去了哪里（`none` = 窗口不存在 / 已销毁）
     */
    minimize: () => Promise<"taskbar" | "tray" | "none">;
    /**
     * 最大化 / 还原主窗口。
     *
     * @returns 切换后的状态（`null` = 窗口不存在 / 已销毁）
     */
    toggleMaximize: () => Promise<boolean | null>;
    /**
     * 真全屏 / 窗口 切换（等同 F11）。
     *
     * @returns 切换后的全屏状态（`null` = 窗口不存在 / 已销毁）
     */
    toggleFullscreen: () => Promise<boolean | null>;
    /**
     * 关闭主窗口。
     *
     * @returns 是否真的发起了关闭
     */
    close: () => Promise<boolean>;
  };
  /**
   * Folia 桥（`src/preload/folia.ts` 暴露）。
   *
   * 主进程跑一个 Now Playing WebSocket 服务，把播放快照推给 Folia 页面。
   *
   * **注入范围**：主窗口 preload（`src/preload/index.ts`）与 Folia 独立窗口
   * preload（`src/preload/folia-window.ts` 里 `import "./folia"`）**都会注入**。
   * 前者用 `update()` 推快照 + `start()` 懒启动；后者只用 `start()` / `status()`
   * 拿端口与内置页地址来拼 URL（独立窗口绝不能调 `update()`）。
   * 可选：单测环境 / 其它扩展窗口里没有。
   */
  "@main/folia"?: {
    /** 启动服务（幂等），返回实际端口与内置页面地址 */
    start: () => Promise<{ port: number; builtinPageUrl: string }>;
    /** 推送当前播放快照（只应由主窗口的 FoliaSnapshotBridge 调用） */
    update: (snapshot: unknown) => void;
    /** 查询服务状态 */
    status: () => Promise<{ port: number; clients: number }>;
    /**
     * 开关鼠标穿透（桌面壁纸模式）。
     *
     * 打开后窗口不吃鼠标；「什么时候把窗口收回来」由主进程采样光标决定
     * （顶部 56px 热区停留 200ms），结果经 {@link onClickThroughState} 推回来。
     */
    clickThrough?: (enabled: boolean) => void;
    /**
     * 订阅穿透状态（`{ enabled, hotspot }`）。
     *
     * 渲染层**不要**自己监听 mousemove 判定热区：开启按钮就在热区里，
     * 自己算会在点开的一瞬间把穿透关掉（表现为「点了没反应」）。
     *
     * @param listener 收到状态的回调
     * @returns 取消订阅
     */
    onClickThroughState?: (listener: (state: { enabled: boolean; hotspot: boolean }) => void) => () => void;
    /**
     * 推送曲库快照。
     *
     * 主进程把它当 Subsonic 服务器的数据源 —— Folia 的资料库页（`<webview>` 里的
     * `?melo=library`）就是靠它拿到 MeloDock 的歌单与歌曲。
     *
     * @param snapshot 曲库快照（结构见 `main/folia/subsonic.ts`）
     * @param options `refreshFolia: true` = 迟到补推，主进程会通知已打开的资料库页刷新
     */
    setLibrary?: (snapshot: unknown, options?: { refreshFolia?: boolean }) => void;
    /**
     * 订阅「Folia 页面向宿主发起播放动作」。
     *
     * 资料库里的点播走本地 HTTP → 主进程 → 这里，宿主再交给自己的播放器，
     * 保证播放核心始终只有 MeloDock 一个。
     *
     * @param listener 收到指令的回调
     * @returns 取消订阅
     */
    onHostCommand?: (listener: (command: unknown) => void) => () => void;
    /**
     * 订阅「主进程要资料库数据」的请求。
     *
     * 主进程收到 Folia 的 `/melo/provider/*` 后会通过这条通道问主窗口，
     * 渲染层取完数再用 `respondProvider` 回传。
     *
     * @param listener 收到请求的回调（`{ id, action, params }`）
     * @returns 取消订阅
     */
    onProviderRequest?: (listener: (payload: unknown) => void) => () => void;
    /**
     * 回答一次资料库数据请求。
     *
     * @param payload `{ id, data }`（id 原样带回）
     */
    respondProvider?: (payload: unknown) => void;
    /**
     * 按 Folia 的 raw 歌曲 id（`tx::<songmid>` 等）补歌曲详情。
     *
     * 主进程持有 QQ 歌曲池；资料库点播回传的 id 只有字符串，队列要靠这份详情重建。
     *
     * @param ids raw 歌曲 id 列表
     * @returns 取到的 Folia 歌曲 raw（拿不到的不会出现在结果里）
     */
    resolveSongs?: (ids: string[]) => Promise<unknown[]>;
    /**
     * 手动刷新的 60 秒记账（**不发任何平台请求**）。
     *
     * 主进程持有全应用唯一的一份计时器，F 资料库的刷新按钮（HTTP
     * `POST /melo/provider/refresh`）与这里打的是同一份记账 —— 两个界面共享同一个
     * 60 秒窗口。拿到 `ok:true` 后调用方自己去重取数据。
     *
     * @returns 节流结果（`throttled:true` 时按 `retryAfterMs` 提示剩余秒数）
     */
    manualRefresh?: () => Promise<{ ok: boolean; throttled: boolean; retryAfterMs: number }>;
  };
  /**
   * 刷新记账的独立手柄（`src/preload/folia.ts` 暴露）。
   *
   * 与 `window["@main/folia"]?.manualRefresh()` 是**同一个函数**，两个名字任选其一。
   * 可选：单测环境 / 其它扩展窗口里没有。
   */
  "@main/folia/refresh"?: {
    /** 与 `window["@main/folia"]?.manualRefresh()` 等价 */
    manual: () => Promise<{ ok: boolean; throttled: boolean; retryAfterMs: number }>;
  };
  /**
   * 内置 QQ 音乐数据面桥（`src/preload/qq-api.ts` 暴露）。
   *
   * 只服务首页账号卡片区的四个取数，全部走 IPC（主进程持有子进程与账号凭证）。
   * 可选：只有主窗口 preload 注入，扩展窗口 / 单测环境里没有。
   */
  "@main/qq-api"?: {
    /** 猜你喜欢（最多 10 条） */
    getGuessYouLike: () => Promise<QqApi.IMeloPage<QqApi.IMeloSong>>;
    /** 猜你喜欢模式目录（主模式 + 场景，供刷歌页模式菜单） */
    getGuessYouLikeModes: () => Promise<QqApi.IMeloGuessYouLikeCatalog>;
    /** 按模式目录条目的 `poolId` 取一批歌 */
    getGuessYouLikeTracks: (
      poolId: string,
      limit?: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloSong>>;
    /** 账号收藏的歌单 */
    getUserPlaylists: (
      page?: number,
      limit?: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloPlaylist>>;
    /** 账号收藏的专辑 */
    getUserAlbums: (
      page?: number,
      limit?: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloAlbum>>;
    /** 私人 FM */
    getPersonalFm: (
      page?: number,
      limit?: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloSong>>;
    /** 账号日推（5 分类聚合器） */
    getDaily: () => Promise<QqApi.IMeloPage<QqApi.IMeloSong>>;
    /** 推荐歌单（5 分类聚合器） */
    getRecommendPlaylists: (
      page?: number,
      limit?: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloPlaylist>>;
    /** 我喜欢的歌曲（5 分类聚合器） */
    getLikedSongs: (
      page?: number,
      limit?: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloSong>>;
  };
  /**
   * Folia 独立窗口控制桥（`src/preload/folia-window-bridge.ts` 暴露）。
   *
   * 主窗口与 Folia 独立窗口的 preload 都会注入：前者用 `open()` 打开窗口，
   * 后者用 `close()` / `toggleFullscreen()` 控制自己。
   * 可选：单测环境 / 其它扩展窗口里没有。
   */
  "@main/folia/window"?: {
    /** 打开独立窗口（单例：已存在则只 focus，不改尺寸） */
    open: () => Promise<{
      created: boolean;
      size: { width: number; height: number; maximized: boolean };
    }>;
    /** 关闭独立窗口 */
    close: () => Promise<void>;
    /** 切换全屏，返回切换后是否全屏 */
    toggleFullscreen: () => Promise<boolean>;
  };
}

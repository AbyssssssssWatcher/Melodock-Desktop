interface _IAppConfig {
    "$schema-version": number;
    "normal.closeBehavior": "exit_app" | "minimize";
    /**
     * 页面空白处右键 = 返回上一页。默认开启。
     *
     * 只在 MD 主窗口渲染层生效（`MainPage` 常规布局里的 `RightClickBack`）；
     * 输入框 / contenteditable / 自带右键菜单的元素 / 弹窗 / 滚动条上不接管。
     * Folia（F 页）的右键由 F 自己处理，与本开关无关。
     */
    "normal.rightClickBack": boolean;
    "normal.maxHistoryLength": number;
    "normal.checkUpdate": boolean;
    "normal.autoLoadMore": boolean;
    "normal.taskbarThumb": "window" | "artwork";
    "normal.musicListColumnsShown": Array<"duration" | "platform">;
    /**
     * 用户拖拽后的列宽（列 id → px）。
     *
     * 只保存**用户主动拖过**的列；没有的列一律用默认宽度
     * （见 `renderer/components/MusicList/columns.ts` 的 `DEFAULT_MUSIC_LIST_COLUMN_WIDTHS`）。
     * 「恢复全部默认列宽」= 把这里写成 `{}`。
     */
    "normal.musicListColumnWidths": Record<string, number>;
    "normal.language": string;
    /** 沉浸光感（首页/播放页背景取色，P1） */
    "normal.ambientColor": boolean;
    /** 动态封面 / 音频可视化（默认关，省 CPU） */
    "normal.audioVisualizer": boolean;
    /**
     * 左上角品牌区展示哪个身份。
     *
     * 取值有三种，含义**不能混**：
     * - `""`         —— 从没选过（默认值）。界面按 MeloDock 展示，但它不是「显式选择」，
     *                   以后若要做「首次启动引导」这类判断，靠这个值区分；
     * - `"__melo__"` —— 用户在下拉里主动选了内置的 MeloDock（见
     *                   `renderer/utils/platform-account.ts` 的 `MELO_BRAND_PLATFORM`）；
     * - 其它         —— 平台 key（`wy` / `tx` / `kg` …）。
     *
     * ⚠️ 不要把它当成可选值去回落到「第一个已登录账号」—— 用户没主动选过时，
     * 左上角必须还是 MeloDock。
     *
     * 该平台退出登录后这里**不清空**：UI 会先回落到 MeloDock，等用户重新扫码登录后
     * 自动恢复展示，省得再选一次。
     */
    "normal.brandAccountPlatform": string;
    /**
     * MeloDock（内置身份）的自定义头像，`dataURL`；空串 = 默认渐变 logo。
     *
     * 存 dataURL 而不是文件路径：用户移动 / 删除原文件后头像不能变空白。
     * 写入前会被压到 256×256 以内（`renderer/utils/avatar-image.ts`），
     * 避免把 app-config 的 JSON 落盘文件撑大、拖慢启动。
     */
    "normal.brandCustomAvatar": string;

    // ===========================
    // 外观（MeloDock 自定义主题）
    // ===========================
    /** 主题模式：浅色 / 深色 / 跟随系统 */
    "theme.mode": "light" | "dark" | "system";
    /** 自定义背景图（本地文件路径；空串 = 不使用） */
    "theme.bgImage": string;
    /** 侧栏背景不透明度（0-100，100 = 完全不透明） */
    "theme.sidebarOpacity": number;
    /** 侧栏背景模糊半径（px，0-30） */
    "theme.sidebarBlur": number;
    /**
     * 侧栏底色不透明度（0-100，100 = 完全不透明）。
     * 数值越小背景图/主题色越能透上来，沉浸感越强。默认 34。
     */
    "theme.sidebarAlpha": number;
    /** 主内容区背景不透明度（0-100） */
    "theme.contentOpacity": number;
    /** 主内容区背景模糊半径（px，0-30） */
    "theme.contentBlur": number;
    /**
     * 纯色背景（十六进制，如 #CFE7E1）；空串 = 使用默认的浅色色斑底。
     * 背景图存在时以背景图为准。
     */
    "theme.bgColor": string;
    /** 自定义背景图的模糊半径（px，0-40） */
    "theme.bgImageBlur": number;

    // ---- 顶栏 / 播放条（皮肤面板可调） ----
    /** 顶栏高度（px，40-80） */
    "theme.headerHeight": number;
    /** 顶栏基础模糊半径（px，0-40）；加重层按 5 倍自动叠加 */
    "theme.headerBlur": number;
    /** 顶栏边缘羽化宽度（占高度百分比，0-100） */
    "theme.headerFeather": number;
    /** 播放条高度（px，96-200；低于 96 会挤掉进度条） */
    "theme.barHeight": number;
    /** 播放条基础模糊半径（px，0-40） */
    "theme.barBlur": number;
    /** 播放条边缘羽化宽度（占高度百分比，0-100） */
    "theme.barFeather": number;

    // ---- 顶栏 / 播放条「效果」二选一（皮肤面板可切） ----
    /**
     * 顶栏与播放条用哪套效果。
     *
     * - `"blur"`  —— **默认**。MeloDock 原来那套「纯磨砂」：两层 `backdrop-filter`
     *   只做模糊 + 提亮，不铺纸色、不画描边、不做折射。选它时外观与引入玻璃前**完全一致**；
     * - `"glass"` —— 液态玻璃：纸色底 + 1px 描边 + SVG 噪声位移场折射（见
     *   `renderer/components/glass/`），参数由下面四个 `theme.glass*` 控制。
     *
     * 默认必须是 `"blur"`：老用户升级上来看到「突然变成一块玻璃」会以为坏了。
     */
    "theme.chromeEffect": "blur" | "glass";
    /** 玻璃效果的模糊半径（px，0-20）；只对 `glass` 生效 */
    "theme.glassBlur": number;
    /** 玻璃效果的饱和度（1.0-2.0，1 = 不调）；只对 `glass` 生效 */
    "theme.glassSaturate": number;
    /**
     * 玻璃折射强度（SVG `feDisplacementMap` 的 `scale`，0-24）。
     *
     * 0 = 完全不做折射（退回成一块磨砂 + 纸色）；14 是真机上量出来的折中值
     * （顶栏 50px 高、配 8px 模糊）：再小看不出折射，再大封面会被拧成一团。
     */
    "theme.glassRefraction": number;
    /**
     * 玻璃纸色不透明度（%，0-100）。
     *
     * 这一条同时管顶栏与播放条：顶栏直接用该值，播放条在此基础上更实一档
     * （按钮和进度都落在播放条上，必须压得住背景）。默认 28 → 播放条 76，
     * 与引入可调参数前的观感一致。
     */
    "theme.glassPaper": number;

    // ---- 播放队列面板（皮肤面板可调） ----
    /**
     * 播放队列面板的不透明度（%，0-100）。100 = 完全不透明。
     *
     * 与 `theme.queueBlur` 配合构成磨砂玻璃；深色主题下是黑透、浅色下是白透，
     * 具体色值由 SCSS 按 `html[data-theme]` 决定，这里只控制「透多少」。
     */
    "theme.queueOpacity": number;
    /** 播放队列面板的背景模糊半径（px，0-40） */
    "theme.queueBlur": number;

    // ---- 播放页歌词外观（沉浸设置） ----
    /** 歌词字号（rem，0.9-2.2） */
    "theme.lyricFontSize": number;
    /** 歌词字体：system / serif / sans / mono / kai */
    "theme.lyricFontFamily": string;
    /** 歌词对齐方式 */
    "theme.lyricAlign": "left" | "center" | "right";
    /** 歌词行高（倍数，1.0-2.4） */
    "theme.lyricLineHeight": number;

    /** 歌单内搜索区分大小写 */
    "playMusic.caseSensitiveInSearch": boolean;
    /** 默认播放音质 */
    "playMusic.defaultQuality": IMusic.IQualityKey;
    /** 默认播放音质缺失时 */
    "playMusic.whenQualityMissing": "higher" | "lower" | "skip";
    /** 双击音乐列表时 */
    "playMusic.clickMusicList": "normal" | "replace";
    /** 播放失败时 */
    "playMusic.playError": "pause" | "skip";
    /** 是否允许跨源补档（默认关：一首歌绑定一个源） */
    "playMusic.crossSourceQuality": boolean;
    /** 是否启用播放缓存（播过的歌落盘，下次直接读本地） */
    "cache.enableMediaCache": boolean;
    /** 缓存占用上限（MB），超限时按 LRU 清掉最久未访问的 50% */
    "cache.maxSizeMB": number;
    /** 缓存目录；空串 = 默认（%LOCALAPPDATA%\MeloDock\media-cache） */
    "cache.dir": string;
    /** 输出设备 */
    "playMusic.audioOutputDevice": MediaDeviceInfo | null;
    /** 设备变化时 */
    "playMusic.whenDeviceRemoved": "pause" | "play";
    /** 记忆播放位置（P0-8，按曲记忆，非全局进度） */
    "playMusic.rememberPosition": boolean;
    /**
     * 订阅歌单自动同步总开关（P0-13）。
     *
     * `false` = 「启动同步」与「打开歌单同步」都不做（不发任何请求）；
     * 页面上的「更新」按钮仍然可用 —— 手动是用户在这一刻的显式意图。
     */
    "playMusic.sheetAutoSync": boolean;
    /**
     * **同一歌单两次自动同步之间的最小间隔**（分钟，<1 按 1 处理；默认 1）。
     *
     * ⚠️ 语义已随触发策略改造（2026-11）变更：这**不再是定时轮询的周期** ——
     * 每分钟轮询已被删除，同步改为事件驱动（启动 / 打开歌单 / 点「更新」）。
     * 现在的含义是「同一歌单 1 分钟内最多同步一次网络请求」的窗口长度。
     */
    "playMusic.sheetSyncMinIntervalMin": number;
    /**
     * 同步减少保护阈值（W5，默认 5）。
     *
     * 订阅歌单全量替换前，如果平台返回非空、且本地会被删掉的条目数达到该阈值，
     * 就不直接删，而是弹窗让用户选「本地保留 / 按平台删除」。
     *
     * - `<= 0` = 关闭保护（平台为准）；
     * - 缺失 / 非法 → 按 5 处理。
     */
    "playMusic.syncShrinkThreshold": number;
    /** 严格去重（D-5：fingerprint 口径，默认关闭） */
    "playMusic.strictDedup": boolean;
    /**
     * 点♥️时把这首歌同步到**它自己平台**账号的「我喜欢」（默认开启）。
     *
     * - 只同步到 `song.platform` 那一家（`wy` / `tx` / `kg`），**不做跨平台匹配**；
     * - `false` 时**完全不发任何写请求**（连 cookie 都不读），本地收藏照旧；
     * - 平台不支持（`kg`）/ 未登录 / 失败都只在用户主动点♥️时轻提示一次。
     */
    "playMusic.syncFavoriteToPlatform": boolean;
    /**
     * **点♥️时，如果这首歌所属平台不可播，是否到其它平台找同名歌曲兜底**（默认开启）。
     *
     * 与 `playMusic.syncFavoriteToPlatform` 是**两个独立开关，不许合并**：
     * - `syncFavoriteToPlatform` 管「写」：要不要把收藏同步到平台账号；
     * - 本开关管「读」：作品在 A 平台没有版权时，要不要去 B 平台找它的「另一个版本」。
     *
     * `false` = 兜底链路整体关闭（不查其它平台的「我喜欢」、不做跨平台匹配），
     * 播放失败就按 `playMusic.playError` 处理；本地收藏不受影响。
     */
    "playMusic.likeFallbackToOtherPlatforms": boolean;

    /**
     * 首页「电台」无限播放卡点击后的默认行为。
     *
     * - `"shuffle"`：进入刷歌模式（一直推新歌，默认）；
     * - `"fixed"`：只把这一批 FM 歌当作固定队列播放（不自动续歌）。
     */
    "playMusic.defaultPlayMode": "shuffle" | "fixed";

    /**
     * 跨平台同歌去重（R6，默认开启）。
     *
     * 搜索页四个平台返回同一首歌时，「播放全部 / 整表入队」按
     * 「归一歌名 + 歌手集合 + 版本词 + 时长弱证据」合并成 1 条。
     * 只改「进队列的这一份」，不写歌单库、不删平台数据。
     * `false` = 恢复旧行为（按平台分条）。
     */
    "playback.dedupeAcrossPlatforms": boolean;

    /**
     * 播放失败提示聚合（R6，默认开启）。
     *
     * 开启：单首失败静默，连续失败达阈值（普通队列 3 首 / 刷歌 2 首）只弹 1 次概览，
     * 同一轮不重复弹。`false` = 恢复旧的「每首失败逐条 Toast」行为。
     */
    "playback.failureAggregation": boolean;

    /**
     * 播放诊断日志开关。
     *
     * - `true` / `false`：用户显式开关；
     * - `null`：未设置（**开发版默认开、打包版默认关**，启动时物化为显式布尔）。
     *
     * 逐事件写 `userData/logs/playback-YYYY-MM-DD.jsonl`，按天轮转、保留 7 天；
     * 与 `main.log` 独立，写失败不影响播放。
     */
    "playback.diagnosticLog": boolean;

    /** 推荐模块总开关（P0-D：拔掉模块时置 false） */
    "recommend.enabled": boolean;
    /** wy 进首页是否拉推荐 */
    "recommend.wy.homeFeed": boolean;
    /** wy 是否参与刷歌 */
    "recommend.wy.brushFeed": boolean;
    /** tx 进首页是否拉推荐 */
    "recommend.tx.homeFeed": boolean;
    /** tx 是否参与刷歌 */
    "recommend.tx.brushFeed": boolean;
    /** 刷歌队列低水位（低于此值后台补拉，P0-21） */
    "recommend.queueLowWaterMark": number;
    /** 刷歌队列每次补拉条数 */
    "recommend.queueRefillSize": number;

    /**
     * 每日推荐要从哪些来源拉（平台 key + `md`，例 `["wy","tx","kg","bodian","md"]`）。
     *
     * 运行时只会与「已登录」的平台取交集：未勾选 / 未登录 / 无日推能力的平台一律不发请求。
     * 平台取值范围只认有账号日推能力的平台（`wy` / `tx` / `kg` / `bodian`）；
     * 残留的无效 key 由 `daily-all` 计数告警后忽略（不静默当成 0）。
     * `md` = MD 自有推荐（本地候选池），**不需要登录**，取消勾选则一首本地池都不补。
     * 数组顺序 = 用户在「来源」窗口里拖出来的顺序（歌曲按这个顺序分块拼接）。
     *
     * 与历史死配置 `recommend.enabled` / `recommend.wy.*` 等**互不相关**，不要混用。
     */
    "recommend.dailySources": string[];
    /**
     * 「热歌速递」从哪些平台取（`wy` / `tx` / `kg`，顺序即用户拖出来的顺序）。
     *
     * 只有这三家实现了 `getFeed`；波点 / MD 没有热歌语义，不在可选范围内。
     * 显式配置时**不做跨平台兜底**（未勾选的平台一个请求都不发）。
     */
    "recommend.hotSources": string[];
    /**
     * 「新歌推荐」从哪些平台取（`wy` / `tx` / `kg`，顺序即用户拖出来的顺序）。
     *
     * 口径与 {@link "recommend.hotSources"} 完全一致。
     */
    "recommend.newSources": string[];
    /**
     * 每日推荐里 MD 自有（本地/听歌历史）日推条数，默认 30。
     *
     * 未登录时仍固定用 30（guest 口径，不读本字段）；仅登录态下补充的本地池条数走本字段。
     */
    "recommend.dailyLocalCount": number;

    /** [darwin only] 显示状态栏歌词 */
    "lyric.enableStatusBarLyric": boolean;
    /** 显示桌面歌词 */
    "lyric.enableDesktopLyric": boolean;
    /** 桌面歌词置顶 */
    "lyric.alwaysOnTop": boolean;
    /** 锁定桌面歌词 */
    "lyric.lockLyric": boolean;
    /** 字体 */
    "lyric.fontData": FontData;
    /** 字体颜色 */
    "lyric.fontColor": string;
    /** 字体大小 */
    "lyric.fontSize": number;
    /** 描边颜色 */
    "lyric.strokeColor": string;

    /** 是否启用本地快捷键 */
    "shortCut.enableLocal": boolean;
    /** 是否启用全局快捷键 */
    "shortCut.enableGlobal": boolean;
    /** 快捷键映射 */
    "shortCut.shortcuts": Record<
        | "play/pause"
        | "skip-previous"
        | "skip-next"
        | "toggle-desktop-lyric"
        | "volume-up"
        | "volume-down"
        | "like/dislike",
        | "toggle-main-window-visible",
        {
            local?: string[] | null;
            global?: string[] | null;
        }
    >;

    /** 下载路径 */
    "download.path": string;
    /**
     * 默认下载音质。
     *
     * `"auto"` = 与播放一致（最高档优先 + 取不到自动降档），也是新的默认值。
     * ⚠️ `"auto"` **只在下载侧存在**，不要往 `IMusic.IQualityKey` 里加。
     */
    "download.defaultQuality": IMusic.IQualityKey | "auto";
    /**
     * @deprecated 降档策略统一由 `playMusic.whenQualityMissing` 决定（降档发生在取源服务内部，
     * 播放与下载共用一条链路）。下载页的「取不到时」控件已删除，代码不再读这个键，
     * 保留只是为了兼容旧配置文件，勿新增读取方。
     */
    "download.whenQualityMissing": "higher" | "lower";
    /** 最多同时下载 */
    "download.concurrency": number;

    /** 是否自动升级插件 */
    "plugin.autoUpdatePlugin": boolean;
    /** 是否不检测插件版本 */
    "plugin.notCheckPluginVersion": boolean;

    /** 是否启用代理 */
    "network.proxy.enabled": boolean;
    "network.proxy.host": string;
    "network.proxy.port": string;
    "network.proxy.username": string;
    "network.proxy.password": string;

    /** 恢复歌单时行为 */
    "backup.resumeBehavior": "append" | "overwrite";
    /** URL */
    "backup.webdav.url": string;
    /** 用户名 */
    "backup.webdav.username": string;
    /** 密码 */
    "backup.webdav.password": string;

    /** 本地音乐配置 */
    "localMusic.watchDir": string[];

    /** 不需要用户配置的数据 */
    "private.mainWindowSize": ICommon.ISize;
    /**
     * 主窗口上次的完整 bounds（位置 + 尺寸 + 是否最大化）。
     *
     * 为什么要有它：只有 `private.mainWindowSize` 时，位置从来没被记住，
     * 每次启动都由系统默认摆放（Windows 上是贴着屏幕左上角）。
     * 旧键继续写（兼容），但**读的时候优先这个**。
     */
    "private.mainWindowBounds": ICommon.IPoint & ICommon.ISize & {
        /** 记录时窗口是否处于最大化 */
        maximized?: boolean;
    };
    "private.lyricWindowPosition": ICommon.IPoint;
    "private.lyricWindowSize": ICommon.ISize;

    "private.minimodeWindowPosition": ICommon.IPoint;

    "private.pluginMeta": Record<string, IPlugin.IPluginMeta>;

    /** 音源脚本元数据（脚本 hash → 排序 / 各源启用状态） */
    "private.scriptMeta": ISource.IScriptMeta;
    /** 音源（源 key）元数据 */
    "private.sourceMeta": ISource.ISourceMeta;

    /**
     * P3+P4：平台 / 平台内源路由设置（新增，不改旧字段语义）。
     *
     * 旧字段 `private.scriptMeta.order` / `private.sourceMeta.order` /
     * `private.sourceMeta.enabled` **全部保留**；本键只负责「平台顺序」与
     * 「平台内源顺序」。缺省时由 source-registry 归一化填默认值（不写盘）。
     */
    "private.sourceRouting": ISource.ISourceRoutingConfig;

    "private.minimode": boolean;

}

type PartialOrNull<T> = { [P in keyof T]?: T[P] | null };
export type IAppConfig = PartialOrNull<_IAppConfig>;
export type IAppConfigKey = keyof IAppConfig;

# Folia 设置页「连接与集成 / 存储与备份」与未使用功能盘点

> 调研日期：2026-11-18
> 范围：只读调研，**未改任何代码**（MD 与 Folia 均未动）。本文只出结论与建议。
> 被调研代码：`D:/AI/Code/folia-src`（v0.7.28 fork）、`mf-desktop/src/**`。
> 判定依据来自用户给定前提：MeloDock 里 Folia **只当另一套外观 UI** —— 数据与登录来自 MD（`/melo/provider/*`）、播放核心是 MD 的 `trackPlayer`（Folia 静音）、只用 `?melo=library|player|settings` 三个表面。

---

## 0. 三条前提结论（后面所有判断都建立在这上面）

| # | 事实 | 证据（文件:行） |
|---|---|---|
| P1 | **Folia 在宿主里跑在 `<webview>` 里，没有 preload → `window.electron` 不存在 → 设置页的 `isElectron` 恒为 false**，所有 `electronOnly` 的行在宿主里**根本不渲染** | `mf-desktop/.../folia-view/mode-view.tsx` 三个 `createElement("webview", …)` 都没传 `preload`；Folia `components/modal/SettingsModal.tsx:125`（`hasElectronBridge = Boolean(window.electron)`）、`:289`、`:390` |
| P2 | **设置大棚就是 Folia 原生设置弹窗**，左侧导航在宿主里仍有「连接与集成」「存储与备份」两项 —— 用户确实点得到 | `src/melo/boot.ts:161-164`（`known` 列表含 `integration` / `storage`，`openSettings('options', subview, …)`）；`navigation/settingsNavModel.ts:75-76`（两项都不带 `electronOnly`） |
| P3 | 三个 webview **同源**（都是 MD 本地 HTTP 服务）→ 共享 `localStorage` 与 IndexedDB；但**各自独立的 JS 上下文**，zustand store **不会跨 webview 同步**。所以「在棚里改、库页生不生效」要看该值是否在库页加载时被重写 | MD `core/folia/use-folia-stage.ts:124-133`（三表面参数）；`src/melo/boot.ts:108-118`（每个表面加载时重写 `enable_now_playing_stage` / `enablePlayerCapStage`） |

> P1 + P3 合起来是一条很有用的判据：**「改了但库页/播放页读不到」的开关，等于没用**。A 节大量结论由这条推出。

---

## A. 设置页两个分组逐项

### A-1「连接与集成」（`IntegrationPage.tsx`）

页面结构：`SERVICES`（服务）→ `STREAMING`（推流/舞台）。渲染顺序见 `pages/IntegrationPage.tsx:39-129`。

| # | 控件（行） | 控制什么 | 宿主模式下实际生效? | 建议 |
|---|---|---|---|---|
| 1 | **Navidrome** 开关 + 服务器地址 / 用户名 / 密码 + 测试连接 / 清除 / 恢复预置（`:41-42` → `integration/NavidromeRows.tsx:53-90`；状态在 `SettingsModal.tsx:709-788`） | Folia 自己的 Subsonic 客户端：开启后库首页多一个「Navi」页签、搜索多一路来源 | **不生效（且不可能生效）**。`melo=library` 每次加载都执行 `seedHostedLibrary()`：写 `navidrome_enabled=false` + `setNavidromeEnabledState(false)`（`melo/boot.ts:47-48`）。棚里改的是**另一个 JS 上下文**的 store + localStorage，库页不会收到；库页下次加载又被重写成 false。Navi 页签只在 `navidromeEnabled` 时出现（`library/core/home/homeSources.ts:126`）。 | **删除（从宿主 UI 移除整组）** |
| 2 | **同步服务器（R2）** 开关 + Worker 地址 + token + 「同步主题」「同步视觉设置」「导出库」「导入库」「测试」「保存」（`:43` → `integration/SyncServerRows.tsx:26-83`；实现 `useSyncServer.ts:138-190`、`services/sync/**`） | 连用户自建的 Cloudflare Worker，同步主题 / 视觉设置 / **Folia 自己的曲库包** | **半生效**。① 视觉设置/主题同步写的是 Folia 自己的 localStorage → 宿主外观确实由它决定，**技术上有效**，但前提是用户自己部署过 Worker（国内基本没有）；② 「导出库 / 导入库」导的是 `exportSyncLibraryBundle()` —— Folia 自己的 sync library，**不是 MD 的曲库**，在宿主里没有意义。 | **删除（整组）**；若想留主题同步，至少**删掉「导出库/导入库」两钮** |
| 3 | **Discord Rich Presence**（`:44-60`） | 桌面版主进程把当前曲目发到 Discord | **不渲染**（`isElectron &&` 包裹，P1） | 无需处理（已经看不见） |
| 4 | **网易云听歌上报**（`:61-67`） | 把播放上报到网易云账号 | **恒灰、无法打开**。`canScrobble = usePlaybackReportReady()`（`services/onlineMusic/playbackReportGate.ts:71`）要求「某个 provider 声明了 `playbackReports` 且**是登录态**」；宿主禁登录（`App.tsx:3066` `!isHostedLibrary() && <LoginHost/>`）、active provider 被钉成 `melodock`（`melo/boot.ts:51`），`melodock` 不声明上报能力。 | **删除（隐藏该行）** |
| 5 | **播放页透明背景**（`:71-73`） | 播放页/舞台的页面底色变透明（OBS / 抠像 / 桌面壁纸） | **生效**。`transparentPlayerBackground` → `App.tsx:1641-1642` 的 `isPlayerPageTransparent` / `buildAppStyle({transparentBackground})`；舞台侧 `melo/localAppearance.ts:76` 也读它。MD 的主窗口与 `.folia-mode` 本身就是透明的，所以打开后能看到桌面。 | **保留**（但要在文档/提示里说明它和 MD 皮肤面板「背景图 / 不透明度」是两条独立通道） |
| 6 | **OBS 浏览器源** 开关 + 地址 + token + 客户端数 + 保持主窗口动画 + 六步指南（`:74-103`） | 桌面版起一个 OBS 可添加的浏览器源 | **不渲染**（`isElectron &&`，P1） | 无需处理 |
| 7 | **歌词接口（lyricApi）** 开关 + 地址（`:104-125`） | 桌面版对外提供 `/v1/lyric` 给第三方 | **不渲染**（`isElectron &&`，P1） | 无需处理 |
| 8 | **舞台模式** 开关 + 来源（Now Playing / PlayerCap）+ OBS 链接（`:126` → `integration/StageModeRows.tsx:187-218` `WebStageRows`） | 选择「Folia 页面从哪里取歌词」并给出可复制的 OBS 链接 | **写了但立刻被覆盖**。开关只写 `enable_now_playing_stage` / `enable_player_cap_stage`（`stores/useStageSettingsStore.ts:110-116`），而 `melo/boot.ts:108-118` 对每个表面都显式重写这两个值（player/stage = true，library/settings = false）。OBS 链接指向 Folia 页面的本地地址，**MD 不用这条路**（它用 webview）。 | **删除（连同第 9 项一起消失）** |
| 9 | **PlayerCap** 地址 / 播放器 / 时间轴 / 忽略清除（`StageModeRows.tsx:52-113`） | 连另一个播放器的 now-playing（`localhost:8765`） | **不可达**：只有第 8 项切到 `playercap` 才展开，而第 8 项的写入被覆盖；且宿主已由 MD 的 WS 提供 now-playing。 | **删除（随第 8 项隐藏）** |

**A-1 小结：9 项里 5 项该删**（#1 Navidrome、#2 R2 同步、#4 听歌上报、#8 舞台模式、#9 PlayerCap）；#3 / #6 / #7 因 `isElectron` 门槛已自动隐藏，无需处理；只有 **#5 播放页透明背景必须留**。

### A-2「存储与备份」（`StoragePage.tsx`）

页面结构：`MEDIA` → `CACHES` → `WATCH`（条件显示）→ `BACKUP`（折叠）。分组与行声明见 `storage/options.ts:8-31`。

| # | 控件（行） | 控制什么 | 宿主模式下实际生效? | 建议 |
|---|---|---|---|---|
| 1 | **缓存歌曲** 开关（`:47-50`；store `useAudioSettingsStore.ts:312` / setter `:342`） | Folia 自己把音频写进歌曲缓存（离线 / 混音提前分析） | **不生效**。宿主 `playbackAudioEnabled=false`（`App.tsx:1420`），音频桥在 `usePlaybackAudioBridge.ts:242 / 364` 直接清源、不取流；`audioCache` / `prefetchService` / `automix` 都只服务 Folia 自己的播放。缓存永远是空的。 | **删除（整组 `MEDIA`）** |
| 2 | 缓存目录 + 选择按钮（`:51-61`） | 歌曲缓存放哪个磁盘目录 | **不渲染**（`isElectron &&`，P1） | 无需处理 |
| 3 | 缓存容量上限（`:62-72`） | 歌曲缓存上限 GB | **不渲染**（`isElectron &&`，P1） | 无需处理 |
| 4 | 已缓存歌曲数 · 媒体大小（`:74-76`） | 只读统计 | 恒 `0 · 0 B`（见第 1 项） | 删除（跟第 1 项一起） |
| 5 | 六类缓存大小 + 单类「清空」（`:79-108`；统计 `services/db.ts:154 getCacheUsageByCategory`、`repositories/cacheUsage.ts:40`，清理 `SettingsModal.tsx:841-851`） | 清歌单数据 / 歌词 / 封面 / 媒体 / 分析 / 音量平衡 | **有实效，但对象是 Folia 自己的 IndexedDB，不是 MD 的缓存**。宿主里唯一稳定非零的是**歌词**（`lyric_*` 行，歌词链路照常落库）；**封面**只有 Folia 把封面存成二进制资产时才有（宿主里多数封面是远程 URL，通常为 0）；歌单 / 媒体 / 分析 / 音量平衡恒为 0（媒体统计还要 `window.electron` 的磁盘缓存桥）。 | **保留「歌词」一行即可，其余隐藏**（清的是 Folia 副本，不会清到 MD） |
| 6 | 「全部清空」+ 二次确认（`:82-85`、`:39-43`） | `clearAllData()` 删 Folia 的 IndexedDB 然后 `location.reload()`（`services/db.ts:241-253`） | **有实效，且有跨 webview 副作用**：三表面同源，在棚里清空会连**库页**的 IndexedDB 一起删（包括用户手动导入的 Folia 本地曲库目录句柄），只是棚页自己 reload。MD 的数据一点不受影响。 | **建议隐藏**（语义误导：「清空全部」听起来像清应用数据，实际只清 Folia 副本） |
| 7 | 歌词「导出」按钮（`:90-102`，`LYRIC_EXPORT_COMMAND_ID`；导出读 `lyric_*` 行，见 `services/lyricExport/collectOnlineLyrics.ts:10-21`） | 把 Folia 缓存的歌词导出成文件 | 缓存里有内容（同第 5 项），所以**不是空表**；但导出的是「已经缓存的歌词文本」，宿主的歌词本来就是 MD 那边取的，用户没有导出的用途。 | **删除（隐藏）** —— 价值低，且会让人误以为能导出 MD 的歌词库 |
| 8 | **自动扫描导入文件夹**（`:110` → `storage/FolderWatchGroup.tsx:18-70`；可用性 `storage/options.ts:11` + `services/localLibraryAutoScan.ts:102`） | 用 `FileSystemObserver` 监视 Folia 自己导入的目录，增量重扫 | **会显示，但完全无关**。宿主里 `isLocalLibraryAutoScanSupported()` 为 true（Chromium 有 FileSystemObserver），可是它监视的是 `db.ts:255-261` 里 Folia 自己保存的目录句柄；MD 的本地音乐是主进程磁盘路径模型，两套不通。 | **删除（整组 `WATCH`）** |
| 9 | **备份与导入**：导出（配置码 / JSON，可选带主题）+ 导入（粘贴配置码 → 差异确认） （`:112-114` → `storage/ConfigTransferRows.tsx:89-111`） | 把 Folia 的**视觉设置**编码成一段文本搬走/搬回（`utils/appearanceCodec`、`storage/visualConfigTransfer`、`ImportConfirmDialog`） | **生效且有用**：导的正是宿主外观赖以生效的那批 store（visualizer tunings / 主题 / 字幕 …）。 | **保留（这是本页唯一必须留的东西）** |

**A-2 小结：该删的是「缓存歌曲（含统计行）、全部清空、歌词导出、自动扫描文件夹」；「六类清空」建议收缩保留，「备份与导入」必须留。**

---

## B. Folia 里我们没用到的功能模块

分三档：**B1 完全不可达**（宿主里没有入口）、**B2 可达但无效**（点得到，但对宿主毫无作用）、**B3 可达且有用 = 不要动**。

### B1 完全不可达（入口在桌面版或独立窗口里，宿主根本进不去）

| 模块 | 代码位置（规模） | 入口 | 宿主可用? | 建议删? |
|---|---|---|---|---|
| **多平台登录**（网易云 / QQ / 酷狗 / Spotify / YTM …） | `components/login/` **23 文件 171 KB**、`services/onlineMusic/login/` 4 文件 | `App.tsx:3066`：`{!isHostedLibrary() && <LoginHost/>}` —— 宿主里**不挂载** | ❌ 无入口 | **不删代码**（已断入口；删除风险见 C） |
| **桌面分区**（桌面 / 更新 / 显卡 / 交互里的桌面项） | `pages/DesktopPage.tsx`、`GraphicsPage.tsx`、`pages/desktop/**`、`pages/graphics/**` | `settingsNavModel.ts:77` `electronOnly: true` | ❌ 侧栏不列（P1） | 不删 |
| **模组系统（mods）** | `src/mods/` **97 文件 835 KB** + `pages/ModsPage.tsx` + electron 侧 `electron/modSystem/**` | `settingsNavModel.ts:85` `electronOnly: true`；且 `window.electron` 不存在 | ❌ 无入口 | **不删**（跨层互锁，见 C-2） |
| **远程控制（手机远端 App）** | `components/remote/` **32 文件 201 KB** + `types/remoteControl` | 独立窗口 URL：`src/bootstrap.tsx:58/83-84`（`isRemoteControlSurface`），MD 只加载 `?melo=` 三表面 | ❌ 不会加载 | 不删（体积在打包里但无入口） |
| **桌面窗口播放桥 / 视频导出** | `useElectronPlaybackBridge.ts`、`services/electronVideoExport.ts`、`videoExportFramePipeline.ts` | 只在 `isElectronWindow`（`App.tsx:287`）分支里；`window.electron` 为 undefined | ❌ 不执行 | 不删 |
| **AI 主题 / 歌词分段（Gemini / OpenAI key）** | `services/aiText.ts`、`lyricSegmentationAi.ts`、`modal/theme-park/ThemeParkAiPanel.tsx` | key 存在桌面版主进程；`aiApiKeyStatus` 在无 `window.electron` 时降级 | ⚠️ 面板可见但无 key 可用 | 不删（可隐藏入口） |

### B2 可达但无效（这是最值得处理的一档）

| 模块 | 代码位置（规模） | 入口（宿主里真的能点到吗） | 为什么无效 | 建议 |
|---|---|---|---|---|
| **Navidrome / Subsonic** | `services/navidromeService.ts`、`navidromeServerPreset.ts`、`types/navidrome`、`modal/lyric-match/Navidrome*`、settings 行 | 设置页「连接与集成」第 1 组；库首页「Navi」页签（被 boot 关掉） | 见 A-1 #1（每次加载被重写为 false） | **从 UI 删（低风险）** |
| **R2 同步库** | `services/sync/` 11 文件 74 KB + `SyncServerRows` | 设置页「连接与集成」第 2 组 | 见 A-1 #2 | **从 UI 删** |
| **PlayerCap** | `services/playerCapProvider.ts`、`types/playerCap.ts`、`StageModeRows.tsx:52-113` | 只在把「舞台模式」切到 playercap 时出现 | 宿主 now-playing 由 MD 提供；且那条开关每次加载被覆盖 | **从 UI 删** |
| **Folia 自己的本地音乐** | `services/localMusicService.ts`（77 KB）、`localLibrary*.ts`（约 20 个）、`components/local-library-entity/`（8）、`local-collection-cover/`（2）、`services/db.ts` 的目录句柄 | **有入口**：库首页「本地」页签（`library/core/home/useLibraryHomeSources.ts:54-60` 的 `visibility.local` ← `useHomeLayoutSettingsStore.showHomeTabLocal`；`services/localLibraryAvailability.ts:10-22` 在 `127.0.0.1` 下判为 supported → 会显示） | **死路**：导入能成功（写 Folia 的 IndexedDB），但点播回传只认宿主 id —— `mf-desktop/.../library-snapshot.ts:380-403` 把 `ids` 交给 `resolveFoliaPlayQueue`（能解析的是 `sheet:` / 平台 id），Folia 本地的 `local:` 条目解析不出来 → 队列被过滤空 → 直接 return；同时 Folia 自己的音频桥在宿主模式是关的 → **不出声、宿主也不知道**。 | **只隐藏「本地」页签**（在 `resolveHomeTabs` 的入参里把 `local` 置 false），**不删代码** |
| **静音播放引擎**：Hifi 引擎 / 音效 / 智能过渡(automix) / 节拍特效 / 音频分析 / 音量平衡 / 预取 / 播放恢复 | `services/hifi/` 18 文件 161 KB、`audioEffects/` 8、`automix/` 24 文件 **591 KB**、`beatFx/` 5、`analysis/` 26 文件 357 KB、`volumeBalance/` 4、`playbackRecovery/` 5、`prefetchService.ts`、`audioCache.ts`、`playedTrackCache.ts` | **播放页右下角侧边面板仍在**（音量 / 音质 / 智能过渡 / 音效 / 主题 / 背景…），设置页「播放」页也能改 | 播放页是 Folia 画的，但声音是 MD 的：`playbackAudioEnabled=false`（`App.tsx:1420`）→ 这些参数只作用在一个**不出声的 `<audio>`** 上。用户能拖，画面不变、声音不变。 | **不删代码**（拆它等于拆播放页与 `App.tsx`）；若要处理，只在宿主模式隐藏面板里那几项（**中风险**，动 Folia 播放页 UI） |
| **Ponder 引导（新手提示层）** | `components/ponder/` **155 文件 1 MB**、`services/ponder/` | `App.tsx:3004` `<PonderHost/>` 无条件挂载（import 在 `:25`）→ 会在宿主里弹提示 | 不是「无效」，是**有效但用户多半觉得吵**；且提示文案里有些目标是桌面版才有的入口 | **保留**（先别动，属产品口味问题） |
| **Scratchpad（草稿台/画布）** | `components/app/scratchpad/` 31 文件 354 KB | 命令面板 / 快捷键可开；`App.tsx:3026` 挂载 | 它自己的"播放"走 Folia 队列 → 宿主静音下变哑；但作为笔记本本身能用 | 不删 |

### B3 可达且有用 —— 明确不要动

- **播放页（`?melo=player`）**：控制栏、右侧面板、字幕调节、歌词样式快捷键。用户明确要保留。
- **书库（bravais，`?melo=library`）**：整面墙 + 缝里的分页 + 标题磁贴/面板/播放全部。
- **17 种可视化 + 6 种背景 + 外观大棚（`?melo=settings`）**。
- **备份与导入（视觉设置配置码）** —— A-2 #9。
- **主题公园 / 歌词过滤 / 歌词偏移**：宿主里都作用在真实渲染结果上（歌词由 provider 给，但渲染/过滤是 Folia 的）。

> 附注：**「播客」「社区 / 分享」在 Folia 源码里没有对应模块**（无 `podcast` / `share` 目录，settingsNavModel 也没有对应分区）—— 本项无需处理，别去找。

---

## C. 删除风险评估

### C-0 总口径

- **同一份 bundle 同时服务「MD 的 Folia 模式」和「Folia 桌面版」**。凡是从 `src/**` 删代码，都是**改 Folia 上游**：下次同步上游会冲突，且 Folia 自己的 1207 个测试文件要跟着改。
- 因此三项判断分开：**（甲）只在宿主模式隐藏 UI**（改 3~5 个文件，不动逻辑）、**（乙）删代码**（动 `src/**` + 测试）、**（丙）不建议动**。
- 任一改动都要重新构建：`cd folia-src && ELECTRON=true npx vite build --outDir dist-final` → `robocopy` 到 `res/folia`（**必须带 `ELECTRON=true`**，否则 `base` 是 `/`，`file://` 全白）。

### C-1 甲档：只从 UI 移除（低风险，推荐做）

| 项 | 改动面 | 影响 `?melo=` 三表面? | 影响 Folia 构建? | 风险 | 备注 |
|---|---|---|---|---|---|
| 宿主模式隐藏「连接与集成」的 4 项（Navidrome 组 / 同步组 / 听歌上报 / 舞台模式块） | **3~4 文件**：`SettingsPageContextValue` 增一个 `hosted` 标记（`settingsPageContext.ts`）+ `IntegrationPage.tsx` 加条件 + `settingsNavModel`/`pages/index` 不动 | 只影响 `?melo=settings` 的侧栏内容；`player` / `library` 零影响 | 要重建 + 同步 `res/folia` | **低** | 不要删 `OPTIONS` 声明（搜索索引 + `settingsAnchorCoverage.test.ts` 都读它） |
| 宿主模式隐藏「存储与备份」的 4 项（媒体缓存组 / 自动扫描组 / 全部清空 / 歌词导出） | **3~4 文件**：`StoragePage.tsx` + `FolderWatchGroup` 调用处 + `storage/options.ts` 的 `available` | 同上 | 同上 | **低** | `visualSettingsImportExport.test.ts` 只测编解码，不受影响 |
| 库首页隐藏「本地」页签 | **1~2 文件**：`library/core/home/useLibraryHomeSources.ts:54-60`（`resolveHomeTabs` 入参 `local: false`） | 只影响 `?melo=library` 首页页签 | 同上 | **低** | `bravaisNavigationTransitions` 等测试可能断言页签集合，需跑一遍确认 |

### C-2 乙档：删代码（中～高风险）

| 项 | 改动面（文件数） | 影响三表面? | 风险 | 说明 |
|---|---|---|---|---|
| **Navidrome 服务** | 约 **15~20 文件** + 4 个测试（`navidrome/navidrome{Service,ServerPreset,Scrobble}.test.ts`、`library/core/navidromeHome…`） | 影响 `?melo=library`（`homeSources` / `searchSources` / `hifiEligibility` 都引 `navidromeEnabled`）与 `App.tsx:221/355/379` 的收藏加载 effect | **中高** | 引用点散在 library/home、search、hifi、settings、lyric-match；`types/navidrome` 还被 provider 契约用 |
| **R2 同步 + 同步库** | `services/sync/` 11 + `useSyncServer.ts` + `SyncServerRows.tsx` + 2 测试 | 无（只有设置页） | **中** | 相对干净，但 `services/sync` 里同时有主题/视觉设置编解码（`syncSettings` 用）与曲库包导出；删前先 grep 这两类导出的其它引用点 |
| **PlayerCap** | `playerCapProvider.ts` + `types/playerCap.ts` + `StageModeRows` 的 4 行 + `useStageSettingsStore` 的 4 个字段 | 无（宿主不可达） | **中** | store 字段与 localStorage key 已写进用户在桌面版的配置，删字段要迁移 |
| **Folia 本地音乐** | `localMusicService`(77 KB) + `localLibrary*.ts`(约 20) + `components/local-library-entity`(8) + `local-collection-cover`(2) + `services/db` 句柄 + 导入向导 + 若干测试 | **会影响** `?melo=library`（bravais 目录模型 / 实体面板 / 封面来源都掺着） | **高** | 与 `dbTypes`、`localPlaylistService`、`localSongMatch*` 深度耦合，且有 v8 迁移逻辑 |
| **静音播放引擎（hifi / automix / analysis / audioEffects / beatFx / volumeBalance / prefetch）** | **80+ 文件、1.2 MB+** | **会拆掉播放页与 `App.tsx`** | **极高** | 播放页 UI 与这些 store 同屏；`automix` 还被 `profileService` 的缓存策略引用。**不建议** |
| **多平台登录栈** | `components/login`(23) + `services/onlineMusic/login`(4) + `useOnlineProviderAccountStore` + 10 个 login 测试 | 会影响账号 UI / 上报 / provider 搜索 | **高** | 账号 store 是**全站账号唯一来源**，不是孤立模块；断入口已经够（`App.tsx:3066`） |
| **其它 9 个在线 provider 适配器** | **89 文件 / 约 890 KB**（netease 10、kugou 6、qq 22、bodian 7、ytm 12、spotify 13、qishui 11、appleMusic 6、fnmusic 2）+ 20+ 测试 | 会影响 `omni`（轮转搜索 / 能力表 / provider 摘要） | **极高** | `providerRegistry.ts:5-14` 逐个 import；`i18n/*/providerName`、`PLATFORM_NAMES`、`platformNamePlaces`、`UPSTREAMS.md`、`forbiddenImport` 都要同步；**MD 侧 `omniArchitecture` 的平台名白名单是「只降不升」口径**，删代码反而可能触发计数变化 |
| **mods（模组系统）** | `src/mods`(97) + `ModsPage` + `electron/modSystem/**` + mod 测试 | 无（electronOnly） | **高** | 渲染层与主进程互锁（`modDigest` / `modSignature` / `modStorageUsage` 等 5+ 测试），且分层 lint 规则禁止 suites 之外引用 suite |

### C-3 不建议动

- 播放页 / 书库（bravais）/ 17 种可视化 / 6 种背景 / 外观大棚 —— 用户明确要留。
- Ponder 引导层、Scratchpad、主题公园、歌词过滤 —— 有效功能，删了属产品决策而非技术清理。
- `services/db.ts` 的 IndexedDB 层 —— A-2 的清缓存依赖它，且库页复用。

---

## D. 最小清理清单（按优先级，含估时）

| 优先级 | 动作 | 类型 | 估时 | 验收要点 |
|---|---|---|---|---|
| **P0** | 宿主模式隐藏「连接与集成」：Navidrome 组、R2 同步组、听歌上报行、舞台模式 + OBS 链接 + PlayerCap 块。**保留「播放页透明背景」** | 甲（UI 隐藏，3~4 文件） | **约 40 分钟**（含重建 + 同步 `res/folia`） | 进棚能开到「连接与集成」，只剩「播放页透明背景」一行；`?melo=player` 与 `?melo=library` 无变化；`npx tsc --noEmit` 0 错；`test/unit/settings` 全绿 |
| **P1** | 宿主模式隐藏「存储与备份」的 4 项：媒体缓存组（含"已缓存歌曲"行）、自动扫描文件夹组、「全部清空」、歌词导出；**保留** 歌词清缓存（封面/歌单/媒体/分析/音量平衡五行也可隐藏）+ 备份与导入 | 甲（3~4 文件） | **约 30 分钟** | 进棚能看到导入导出能用；媒体缓存与文件夹组消失；配置码导出→粘贴→差异确认仍可走通（`visualSettingsImportExport.test.ts` 绿） |
| **P2** | 库首页隐藏「本地」页签 | 甲（1~2 文件） | **约 20 分钟** | 库首页只剩 歌单 / 电台 / 探索 / 专辑；点开任何磁贴仍能播（MD 出声）。落点：`library/core/home/useLibraryHomeSources.ts:54-60`（`resolveHomeTabs` 入参里 `local: false`），**别只改 `useHomeLayoutSettingsStore`**（那是用户在「首页」设置页的开关，可被重新打开） |
| **P3** | （可选）删 R2 同步的「导出库 / 导入库」两个按钮，保留主题/视觉设置同步 | 甲（1 文件） | **约 10 分钟** | 两个按钮消失，其余同步按钮不变 |
| **P4** | （可选，独立排期）删 `services/sync` + `useSyncServer` + `SyncServerRows` 代码 | 乙（中风险，约 14 文件） | **约 2 小时** | `tsc` 0 错 + `test/unit/settings`、`obs` 面全绿 |
| **P5** | （可选，独立排期）删 Navidrome（服务 + 设置行 + Navi 页签 + 歌词匹配入口） | 乙（中高风险，15~20 文件） | **半天** | `homeSources` / `searchSources` / `hifiEligibility` / `types/navidrome` 引用清零；4 个测试同步删；库首页/搜索/hifi 回归 |
| — | 删除 provider 适配器 / 登录栈 / mods / 静音引擎 | 乙（极高风险） | — | **本轮不做**，见 C-2 |

> 两个**可直接执行**的结论：**P0 + P1 共约 70 分钟，就能让用户只看到"还有用的那几项"**，且不碰 Folia 任何逻辑代码。P2 之后再考虑乙档。

---

## E. 一句话回报

- **文档**：`mf-desktop/docs/folia-unused-features.md`
- **两个分组里该删的**：「连接与集成」里的 **Navidrome、R2 同步、听歌上报、舞台模式（含 PlayerCap/OBS 链接）**；「存储与备份」里的 **缓存歌曲（媒体缓存整组）、自动扫描文件夹、全部清空、歌词导出** —— 而 **「播放页透明背景」与「备份与导入（配置码）」必须保留**。
- **风险最高的一项**：**删除 Folia 的在线 provider 适配器（9 个 provider / 89 文件 / 约 890 KB）**——它牵动 `providerRegistry`、`omni` 能力与轮转搜索、i18n 平台名、`UPSTREAMS.md` 与 MD 侧 `omniArchitecture` 的「平台名白名单只降不升」判定，且要连带改 20+ 个 provider 单测；其次是 `mods`（97 文件 + 主进程 modSystem 互锁）。
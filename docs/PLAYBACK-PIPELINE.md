# 播放全链路调研（只读）

> 范围：`mf-desktop` 渲染层 + 主进程；不含 Folia（`folia-src`）源码。
> 目标：回答「用户点一首歌 → 出声」每一步在哪个文件、哪个函数、输入输出是什么。
> 结论日期：2026-12-02。所有行号基于当前工作树；仓库无 git 基线，行号可能随改动漂移，函数名比行号更稳。
> 调研方式：只读源码 + 既有注释 + 类型定义，**未运行真机、未改任何 src/配置/产物**。凡是没读到的内容明确标注「未找到」，不做猜测。

---

## A. 端到端时序（文字流程图）

```
[入口]
  MD 列表双击 / 卡片 / 播放全部 / 随机 / 下一首播放 / 快捷键 / 托盘 / F 命令
      │
      ▼
[队列层] track-player
  playMusic(item)                      → 不在队列则追加到尾部再 playIndex
  playMusicWithReplaceQueue(list,it)   → 整条替换队列（Shuffle 时先洗牌）
  playIndex(index)                     → 真正起播：先 setCurrentMusic，再取址
  skipToNext/skipToPrev                → playIndex(index ± 1)，下标取模（队列首尾环绕）
  addNext(items)                       → 插到当前曲之后，不打断播放
  appendMusicQueue(items)              → 只往尾部补，不触发播放（刷歌续批）
      │
      ├── setCurrentMusic()  ──────────► 立即触发 fetchCurrentLyric()（不 await，与取址并行）
      │
      ▼
[取址层] MediaSourceService.fetch(item, mfQuality)
  ① 本地平台（local）→ local-plugin.getMediaSource → file://
  ②.5 播放缓存 melodock-cache:// 命中 → 直接返回本地文件
  ①.5 全局一个音源都没有 → 抛 MediaSourceNoSourceError（停在当前曲）
  ③ lx 取址（落雪脚本）：renderer lx-bridge → IPC → main LxRuntime.resolveMusicUrl
        platform-priority 决定平台顺序 → 逐平台（必要时 cross-match）→ 逐源 → 逐档位
        每个地址：后缀拦截（加密容器）→ 流探测（GET+Range, 3s）→ 时长校验
  ④ legacy MF 插件兜底（PluginManager.getMediaSource）
  ⑤ 全失败：落失败库 + Toast + 抛 MediaSourceUnavailableError
      │
      ▼
[缓存层]
  取址成功后 saveMediaCache(url, key) 后台下载（不阻塞本次播放）
  下次同 key 命中 → 返回 melodock-cache://local/<key>（主进程协议，206 + Range）
      │
      ▼
[播放器层] TrackPlayer.setTrack → AudioController.setTrackSource
  HTMLAudioElement：preload=auto；m3u8 走 hls.js；带 headers 走本地 RequestForwarder / blob
  事件：playing/pause/error/timeupdate/ended/volumechange（**没有 waiting/canplay/buffered 监听**）
      │
      ▼
[歌词层] 与取址并行
  本地歌：sidecar → 同目录 lrc → lyrics/ 目录 → 内嵌 → 关联 → 在线（4s 上限）
  在线歌：实际播放平台 → 歌曲自身平台（wy/tx 零搜索）→ 跨平台搜索
  汽水歌：固定 tx → wy
  外平台歌在取址完成前最多等 2.5s，再放弃等待直接搜
      │
      ▼
[预加载层]
  MusicChanged 事件 → cancelPreload("music-changed") → setPreloadQueue(整条队列, 当前下标)
  主进程 PreloadQueue 预取 next+1..next+size（默认 2），结果写 ResolveCache
  同时预取歌词（最多 2 首）+ 预探下一首音质档位（tier-probe）
```

---

## B. 逐环节：文件:行 + 函数名 + 输入/输出

### B1. 入口 → 队列

| 入口 | 位置 | 调用 | 语义 |
| --- | --- | --- | --- |
| 歌单表格双击 | `src/renderer/components/MusicList/index.tsx:1850-1874` | 读 `playMusic.clickMusicList`（默认 replace）：`trackPlayer.playMusicWithReplaceQueue(表内全部行, 双击行)`；否则 `trackPlayer.playMusic(row)` | replace = 替换整条队列 |
| 行尾「更多 → 播放」 | `MusicList/index.tsx:641-671` | `trackPlayer.playMusicWithReplaceQueue([item])` | **只把这一首放进队列** |
| 行尾「下一首播放」 | 同文件 `:655-659` | `trackPlayer.addNext(item)` | 插到当前曲之后 |
| 歌单页「播放全部」 | `components/MusicSheetlikeView/index.tsx:321-327` | `markSheetContext()` + `playMusicWithReplaceQueue(list)` | 替换 |
| 歌单页「随机」 | 同文件 `:329-337` | 先 `setRepeatMode(Shuffle)`，再 `playMusicWithReplaceQueue(list)` | 顺序很重要：先模式后替换队列 |
| 歌单页「批量播放」 | 同文件 `:345-351` | 选中优先，否则全部；`playMusicWithReplaceQueue(target)` | 替换 |
| 搜索「播放全部/随机」 | `pages/main-page/views/search-view/components/SearchResult/MusicResult/index.tsx:43-67` | `setPlayContext({type:"search"})` + `playMusicWithReplaceQueue(data)` | 替换 |
| 首页账号卡片 | `pages/main-page/views/home-view/components/AccountCards/index.tsx:295,449` | `playMusicWithReplaceQueue(songs, song)` | 替换并指定起播曲 |
| 专辑页 | `pages/main-page/views/album-view/index.tsx:212,225` | `playMusicWithReplaceQueue(songs)` | 替换 |
| 歌手页 | `pages/main-page/views/artist-view/index.tsx:331` | `playMusicWithReplaceQueue(sectionSongs)` | 替换 |
| 漫游/回响页 | `pages/main-page/views/echo-view/index.tsx:131` | `playMusicWithReplaceQueue([item], item)` | 替换成单曲 |
| 电台页 | `pages/main-page/views/radio-list-view/index.tsx:385,400` | `playMusicWithReplaceQueue(songs, songs[0])` | 替换 |
| 刷歌页 | `pages/main-page/views/shuffle-view/controller.ts:565,722` | `playMusicWithReplaceQueue(...)`；续批用 `appendMusicQueue`（`:846,881`） | 首批替换、续批追加 |
| 播放列表面板双击 | `components/Panel/templates/PlayList/index.tsx:263-265` | `trackPlayer.playMusic(musicItem)` | 队列里已存在 → 播那一项；不存在 → 追加尾部 |
| 快捷键 | `src/common/constant.ts:322-324`（`play/pause → TogglePlayerState` 等）+ `src/shared/short-cut/renderer.ts:42-66` | `messageBus.sendCommand(...)` → `document/bootstrap.ts:311-347` 落到 `skipToNext/skipToPrev/pause/resume` | 不改变「替换/追加」语义，只切当前队列 |
| 托盘 / 缩略图 / 迷你窗 / 桌面歌词 | `main/tray-manager/index.ts:183-197`、`common/thumb-bar-util.ts:30-50`、`renderer-minimode/pages/index.tsx:54-77`、`renderer-lrc/pages/index.tsx:82-104` | 发同名命令，最终同一批 `trackPlayer` 方法 | 同上 |
| Folia 资料库点播 | `renderer/core/folia/library-snapshot.ts:541` | `playMusicWithReplaceQueue(queue, wanted)` | 替换 |
| Folia 探索页点播 | `renderer/core/folia/provider-source.ts:1951-1984` | `playMusicWithReplaceQueue([song], song)`（2.5s burst 去抖） | 替换成单曲 |
| Folia 控制命令 | `main/folia/now-playing.ts:1380-1425` → renderer `library-snapshot.ts:541-589` | toggle/next/prev/seek/volume | 不改变队列，只控制 |
| 拖入文件 | `document/bootstrap.ts:235-269` | `playMusicWithReplaceQueue(validMusicList)` | 替换 |

**队列方法定义**（`src/renderer/core/track-player/index.ts`）

| 方法 | 行 | 输入 → 输出 | 要点 |
| --- | --- | --- | --- |
| `playIndex(index, options)` | `:637-710` | `{refreshSource?, restartOnSameMedia?, seekTo?, quality?}` → `void` | 取模归一下标；同曲且未 `refreshSource` 只 seek(0)+play，不重新取址；否则 `setCurrentMusic` → `PlayerState.Buffering` → `fetchMediaSource` → `setTrack` |
| `playMusic(item, options)` | `:712-732` | 歌曲 → `void` | **不在队列时追加到尾部**（源码注释 `TODO: 用add代替`），不是替换队列 |
| `playMusicWithReplaceQueue(list, item?)` | `:734-745` | 列表 → `void` | `addSortProperty` → 若当前是 Shuffle 先洗牌 → `setMusicQueue(list)` → `playMusic(item ?? list[0])` |
| `skipToNext()` / `skipToPrev()` | `:747-763` | — → `void` | `playIndex(currentIndex ± 1)`；`playIndex` 里 `(index + len) % len`，所以**首尾环绕** |
| `addNext(items)` | `:799-856` | 单曲/数组 → `void` | 插到 `currentIndex` 之后；重复项去重；不触发播放 |
| `appendMusicQueue(items)` | `:1018-1030` | 数组 → 追加条数 | 纯追加、不改 currentIndex、不触发播放；去重见 `queue-append.ts:74-106` |
| `setMusicQueue(queue)` | `:988-993` | 数组 → `void` | 写 store + IDB，并用**当前歌曲对象**重算 currentIndex |
| `setQuality(quality, exactNative?)` | `:910-967` | 档位 → `void` | 重新取址 + 5s 看门狗；失败回退 `lastGoodTrack` |
| `setRepeatMode(mode)` | `:969-978` | 模式 → `void` | 进/出 Shuffle 会重排队列 |

> **未找到**名为 `playNext` 的方法。与之对应的是 `skipToNext()` / `playIndex(index+1)`。

### B2. 音源调用：两条路 + 一条兜底

**结论先行（重要）**：**内置平台适配器（wy/tx/kg/qishui/bodian）没有 `getMusicUrl` / `getMediaSource`**。全仓检索 `getMusicUrl` 命中 0；`src/shared/platform-adapter/main/types.ts` 的能力清单里只有搜索/歌单/专辑/歌手/评论/账号源/歌词等元数据能力（`:737-1089`），没有音频地址能力。
音频地址只有两条来源：

1. **主路径：落雪（lx）音源脚本**（用户从「音源管理」导入的脚本实例）
   - `src/renderer/core/media-source/lx-bridge.ts:50-99` `resolveMusicUrl(item, mfQuality, options)`
     - 请求体：`{item:{platform,id,title,artist,album,duration}, quality, whenQualityMissing:"lower", crossPlatformResolve, skipCache, exactNative, probeMode, crossSourceQuality, preferredSourceId}`
     - IPC 通道：`src/shared/lx-runtime/main/ipc.ts:28` `@shared/lx-runtime/resolve-music-url`
   - 主进程入口：`src/shared/lx-runtime/main/index.ts:357-397` `LxRuntime.resolveMusicUrl`
     → `src/shared/lx-runtime/main/resolve-orchestrator.ts:365-876` `resolveMusicUrl(request, deps)`
   - 单源调用：`script-instance.ts:165-176` `callMusicUrl` → 脚本的 `musicUrl` action
     - **返回结构：只是一个字符串 URL**（`:170-175`）。没有 `headers` / `referer` / `userAgent` 字段。
   - 成功结果：`resolve-orchestrator.ts:662-680` `{ok:true, url, nativeQuality, sourceId, sourceKey, scriptId, scriptName, actualPlatform, actualId, verifiedAt, measured, measuredBytes, fromCache:false}`

2. **兜底路径：legacy MusicFree 插件**
   - `src/renderer/core/media-source/index.ts:374-456` `tryMfFallback(...)` → `deps.plugins.getMediaSource(platform,item,quality)`
   - 装配：`singleton.ts:44-46` → `PluginManager.getSortedSupportedPlugin("getMediaSource")` / `callPluginDelegateMethod`
   - legacy 实现：`src/shared/plugin-manager/main/plugin-methods.ts:46-94` `getMediaSource`
     - **返回 `{url, headers, userAgent}`**；`userAgent` 取自 `headers["user-agent"]`（`:66-70`）
     - 内部重试 1 次（150ms 延迟，`:83-89`）
   - 本地插件：`src/shared/plugin-manager/main/internal-plugins/local-plugin.ts:10-13`，`url = addFileScheme(musicItem.url)`

3. **本地平台分支**（不叫「音源」）
   - `media-source/index.ts:479-483`：`if (deps.isLocalPlatform(item.platform))` → `plugins.getMediaSource` 直接返回，不探测、不记失败。

**超时 / 熔断**
- 单源预算：`resolve-orchestrator.ts:70` `SOURCE_RESOLVE_TIMEOUT_MS = 10_000`；`:833-834` 同一源**所有档位共享** 10s；`:116-129` `withSourceTimeout`。
- 探测：`:573-579` `probe(url, {timeoutMs: request.probeTimeoutMs ?? 3000, signal, skipCache, collectBytes: 64KB})`。
- 熔断：`src/shared/lx-runtime/main/source-breaker.ts:25-28` `BREAKER_FAILURE_THRESHOLD=3`、`BREAKER_WINDOW_MS=60_000`；key = `sourceId#bucket`（`:80`）；`resolve-orchestrator.ts:766-792` 在**源级**判一次，`:405-425` 同曲同源最多计 1 次失败；`script-types.ts:112-119` 只有 `noUrl/blockedExt/probeFailed/probeTimeout/timeout/error` 计熔断。
- 加密容器：`src/shared/media-probe/main/suffix-guard.ts:16-45` `.mgg/.mflac/.qmc*/…` → `blockedExt`，直接换源。

### B3. 播放链获取：`getMusicUrl` → `MediaSourceService` → `MediaSource`

> **未找到** `getMusicUrl` 这个函数；对应入口是 `MediaSourceService.fetch`（`src/renderer/core/media-source/index.ts:268-285` 接口，`:324-739` 实现，生产单例 `singleton.ts:22-72`）。
> **未找到**名为 `MediaSource` 的独立类；「MediaSource」在本仓库指 `IPlugin.IMediaSourceResult`（`src/types/plugin.d.ts:102` 附近）与 `MediaSourceService`。

**调用链**
```
TrackPlayer.fetchMediaSource (track-player/index.ts:1914-1955)
  ├─ 已下载文件优先：getInternalData(item,"downloadData") + fsUtil.isFile → file://（:1930-1945）
  └─ MediaSourceService.fetch(item, targetQuality, {exactNative, preserveMetaOnFailure})
       ├─ ① 本地平台分支 (media-source/index.ts:479-483)
       ├─ ②.5 播放缓存 lookupMediaCache(mediaCacheKey(platform,id,quality)) (:485-509)
       ├─ ①.5 无任何音源守卫 (:537-553)
       ├─ ③ lx 取址 resolveMusicUrl (:555-596)
       │     └─ 成功：deps.meta.set + saveMediaCache(url,key,...)（后台）+ return {url}
       ├─ ④ MF 兜底 tryMfFallback (:598-605, :374-456)
       └─ ⑤ 全失败 commitFailure + throw (:607-636)
```

**音质候选与降档顺序**
- 用户四档：`low/standard/high/super`（`src/common/constant.ts:105-110`）。
- 原生档位：`128k < 192k < 320k < flac < flac24bit < hires < atmos < master < jymaster`（`constant.ts:119-129`；`quality-map.ts:47-57`）。
- MF 锚点：`quality-map.ts:25-30` → `low:128k / standard:320k / high:flac / super:master`。
  - ⚠️ **同仓还有第二份锚点**：`src/common/constant.ts:135-140` 写 `super: flac24bit`，`SUPER_QUALITY_PRIORITY`（`:143-150`）也与 `quality-map.ts:38-44` 顺序不同。两处都能被不同 UI 引用。
- 单源档位阶梯：`quality-map.ts:318-353` `buildSourceLadder(源声明档位, request)`
  - 源未声明档位 → `["128k"]`
  - `exactNative` 指定 → 只返回该档（不支持则空）
  - 否则用户档位是**上限** → 过滤出 ≤ 上限的原生档，**降序**返回（同源内从高往低全试）
- MF 兜底档位阶梯：`media-source/index.ts:379-388`，仅相邻退让（`super→high`、`high→standard`），受 `whenQualityMissing` 控制。
- **切换档位**：`useQualityMenu.ts:191-220`，探测结果 `tier-probe.ts:70-162` 串行探测（每次间隔 120ms），点击时 `trackPlayer.setQuality(tier.request, probedNative)`（`:217`）。

**缓存命中**
- 键：`mediaCacheKey(platform, id, quality)`（`media-cache/renderer.ts:142`；主进程 `cacheKey` 同构 `media-cache/main/index.ts:458-460`）。
- 命中：`lookupCache`（`:468-499`）返回 `melodock-cache://local/<encodeURIComponent(key)>`，并校验文件完整（`:486-489`）。
- 协议：`media-cache/main/index.ts:1011-1097` `registerMediaCacheProtocol`；**旧 `.mdc` 跳过 16 字节魔数**（`:1049-1051` `audioOffsetOf`），新格式（mp3/flac/m4a/ogg…）从 0 开始；支持 Range → 206（`:1072-1089`）；MIME 按容器嗅探（`:1053-1056`）。
- 写入：`saveToCache`（`:516-579`）—— 先写 `.part`，嗅探真实容器头（`detectAudioContainer`），再 rename；<64KB 不收（`:540-545`），HLS `#EXTM3U` 不收（`:550-554`）。
- 触发：`media-source/index.ts:575-589` 成功取址后 `saveMediaCache(...)`（**fire-and-forget**，下载不阻塞播放）。
- 缓存上限：`media-cache/main/index.ts:134` `maxBytes = 2GB`；`applyCacheConfig`（`:191-199`）读 `cache.enableMediaCache` / `cache.maxSizeMB` / `cache.dir`；LRU 淘汰到 50%（`:685-693`）。
- **与 RequestForwarder 的关系**：两者互斥。`AudioController.setTrackSource`（`audio-controller.ts:225-234`）**只有当媒体结果带 `headers`/`userAgent`（或 URL 内嵌 Basic Auth）**才走 `ServiceManager.RequestForwarderService.forwardRequest(url,"GET",headers)`；lx 路径只给裸 URL → 直接 `audio.src = url`（`:263-265`），**不经过转发器**。缓存协议地址同样不经过转发器。
- **哪些 URL 要拼 header/referer**：只有 legacy MF 插件返回的 `headers`（含 `user-agent`）会拼；`request-forwarder.js` 把目标响应头/状态码整体透传（`res/.service/request-forwarder.js:10-48`）。lx 路径没有 header 通道 —— 需要 Referer 的地址只能由脚本自己给可直接播的 URL。

### B4. 平台归属与切换

**取址候选平台顺序**（唯一真源）
`src/shared/lx-runtime/main/platform-priority.ts:96-131` `getPlatformPriority(item, {crossPlatformResolve})`

| 歌曲 platform | 返回 |
| --- | --- |
| `wy` | `["wy","tx"]` |
| `tx` | `["tx","wy"]` |
| `kg` / `kw` / `mg` / 自定义 | `[自身, "wy", "tx"]`（例：`kg`→`["kg","wy","tx"]`；自身是兜底平台时不再追加额外 kg） |
| `qishui` / `bodian` / 其它 | `[自身, "wy", "tx", "kg"]` |
| 空/非法 | `["wy","tx"]` + warning（`:103-106`） |
| `crossPlatformResolve === false` | `[自身]`（`:108-110`） |

- 兜底常量：`FALLBACK_ORDER = ["wy","tx"]`（`:52-53`）、`EXTERNAL_PLATFORM_EXTRA_FALLBACK = ["kg"]`（`:68`）。
- **平台归属判据**：`song.platform` 决定第一顺位；跨平台成功时用 `IResolveSuccess.actualPlatform/actualId`（`resolve-orchestrator.ts:662-674`）→ 渲染侧 `setResolveMeta`（`media-source/store.ts:74-102`）→ `pickActualSongSource`（`actual-source.ts:57-93`）供歌词/评论/收藏数使用。
- **什么情况下换到另一家**：`needsCrossMatch(from,target) === true`（`platform-priority.ts:142-148`）时先 `deps.matchMusicItem(item, target)`（`resolve-orchestrator.ts:731-748`），命中后用**目标平台的 id** 取址；匹配失败则跳到下一个平台。
- **跨平台匹配判据**：`cross-match.ts:239-303` `isSameSong`
  - 歌名归一化后全等；不等时允许「去括号核心名相同」，但括号内含版本信息（Live/伴奏等）**不放宽**（`:250-261`）
  - 歌手拆分后至少一个完全相等，且双方都不能只有占位歌手（`:265-276`）
  - 时长：双方已知且差 ≤ 15s（`:295-299`）；「仅核心名相同」时双方必须有时长且差 ≤ 10s（`:281-294`）
  - **严格时长目标** `STRICT_DURATION_TARGETS = ["kg","qishui","bodian"]`（`:77`）：原曲或候选缺时长直接不匹配（`:408-441`、`:543-548`）
- **跨平台目标白名单**：`CROSS_MATCH_TARGETS = ["wy","tx","kg","qishui","bodian"]`（`:63`）；缓存 TTL 24h（`:91`），搜索冷却 30s（`src/main/cross-match-provider.ts:45`）。
- **搜索词**：`核心歌名 + 第一位歌手`（`cross-match.ts:494-505`）；候选只取 5 条（`:518`）。
- **音质与平台谁优先**：**平台 > 源 > 档位**。`resolve-orchestrator.ts:710` 平台外层循环；`:822` 源循环；`:835` 档位循环。即「自身平台的低档位」优先于「别家平台的高档位」。
- **精确档位**：`lx-bridge.ts:73-80` 当 `exactNative` 存在时 `crossPlatformResolve=false`（禁止换歌）；`resolve-orchestrator.ts:816-820` 只问第一个可用源。
- **注意**：`LIKE_FALLBACK_ORDER`（`renderer/core/like-sync/fallback-order.ts:40-46`，QQ→网易云→酷狗→汽水→波点）是**点♥️写平台账号的兜底顺序**，与播放取址无关；文件头 `:7-20` 明确写了「这是兜底优先级，不是展示顺序」。

### B5. 歌词

| 环节 | 位置 | 说明 |
| --- | --- | --- |
| 触发 | `track-player/index.ts:1969`（`setCurrentMusic` 内） | `this.fetchCurrentLyric()` **不 await**；与 `playIndex` 的取址并行 |
| 切歌清空 | `:1970` | `setCurrentLyric(null)` |
| `buildLyricAttemptPlan` | `lyric-source.ts:242-263` | 普通歌：直接来源（实际播放平台 → 自身平台）+ 其余 `wy→tx` 搜索；汽水歌：固定 `tx → wy` |
| 直接来源 | `lyric-source.ts:205-229` `buildDirectLyricTargets` | 只接受 wy/tx + 有 id |
| 是否等取址 | `lyric-source.ts:122-133` `shouldWaitForResolve` | 本地/wy/tx 不等；其它平台且没有 resolve meta → 等 |
| 等取址上限 | `lyric-source.ts:155` `LYRIC_RESOLVE_WAIT_TIMEOUT_MS = 2_500`；`shouldGiveUpResolveWait:171-185` | 超时后强制走跨平台搜索；`track-player/index.ts:1852-1885` `scheduleLyricResolveFallback` |
| 主流程 | `track-player/index.ts:1498-1830` `fetchCurrentLyric` | ① 预加载缓存（30 分钟，`:1526-1555`）② 计算 attempts ③ 本地歌走本地支线 ④ 在线歌逐个 attempt：无 id 先 `searchSongIdOnPlatform` 再 `loadBuiltinLyric` |
| 内置取词 | `:1042-1063` `loadBuiltinLyric` → `PlatformAdapter.getLyric(platform,id)` | 只有 wy/tx 有内置实现（`platform-adapter/main/lyric.ts:711`） |
| 本地顺序 | `:1111-1182` `resolveLocalLyric` | ① 我们落盘 sidecar（带时间轴优先）② 用户同目录 `.lrc/.LRC/.txt`（与①同一次读盘）③ `<musicDir>/lyrics/` 三层目录 ④ 内嵌标签 `item.rawLrc` ⑤ 手动关联 `getLinkedLyric` ⑥ `item.lrc` 交插件 |
| 本地在线回落 | `:1201-1268` `resolveLocalOnlineLyric` | `.mdc` 的 `$$cacheKey` 零搜索直取；裸文件按元数据搜索；整体 4s（`lyric-source.ts:54`） |
| 本地落盘 | `:1318+` `persistLocalLyricSidecar` | 只写不存在文件，静默失败 |
| 跨平台搜词 | `media-source/social-search.ts:166-181` → `song-social.ts:230-280` | 歌名归一化**全等**（不做核心名放宽）；歌手命中；时长 ≤15s；歌手/时长至少一条有证据（`:269-274`） |
| 节流 / 冷却 | `social-search.ts:34-36,84-154` | 全局串行、间隔 ≥1500ms；限流平台冷却 60s；排队超 8s 视为过期 |
| QRC / LRC 并行 | `platform-adapter/main/lyric.ts:557-...` `getTxLyric`（`:564` `Promise.all([getTxQrc, requestTxLrc])`） | QRC（逐字）与 LRC（正文/翻译）并行；wy 只有 LRC（`getWyLyric:299`，yrc 匿名不可得） |
| 清洗 | `track-player/index.ts:1787-1808` `stripLyricCredits` / `hasLyricContent` | 只剩制作名单或空 → 视为没歌词 |
| 逐字时间轴 | `loadBuiltinLyric:1056-1057` 透传 `charStarts` | 仅 QQ QRC 有 |
| 并行性 | — | **歌词与取址并行发起**；但「外平台歌词」会先等 resolve meta 或 2.5s 超时，再搜索 —— 是「有条件并行」 |

### B6. 缓冲与播放器

`src/renderer/core/track-player/controller/audio-controller.ts`

| 项 | 行 | 说明 |
| --- | --- | --- |
| `HTMLAudioElement` | `:41-46` | `new Audio()`，`preload="auto"`，`controls=false` |
| 事件监听 | `:48-90` | `onplaying`（Playing）、`onpause`（Paused）、`onerror`（Paused + `onError(EmptyResource)`）、`ontimeupdate`（进度）、`onended`（Paused + `onEnded`）、`onvolumechange` |
| **未找到** | — | 没有 `onwaiting` / `oncanplay` / `onstalled` / `onbuffered` / `buffered` 读取；`PlayerState.Buffering` 只在 `TrackPlayer.playIndex:661` 手工置一次，之后等 `onplaying` 覆盖 |
| HLS | `:93-110, 242-249` | `.m3u8` → `hls.js` `loadSource`；`destroyHls` 只在 `destroy()` 调用 |
| headers 处理 | `:195-234` | 合并 headers/userAgent；URL 内嵌账号密码 → Basic Auth；优先 `RequestForwarder`，否则 `encodeUrlHeaders` |
| headers 失败分支 | `:250-262` | 用 `fetch` 取 blob 再 `createObjectURL`；**没有 catch**，失败时不会设置 src |
| 空 URL | `:197` vs `:236` | `new URL(trackSource.url)` 在空串校验**之前**执行 → 空 URL 会先抛 |
| 元数据 | `:155-176`（prepareTrack）、`:178-193` | `mediaSession.metadata`；无封面用主题色生成 |
| 播放错误 | `track-player/index.ts:556-558` | `audioController.onError` → `PlayerEvents.Error` |
| 播放状态 | `:538-554` | Playing 时重置连跳计数、撤销档位看门狗、记录 `lastGoodTrack` |

**预加载**（`src/renderer/core/media-source/preloader.ts`）
- 装配：`document/bootstrap.ts:121-132` `new Preloader({bridge, player: trackPlayer, size: 2, preloadLyric})`。
- 触发：**只订阅 `MusicChanged`**（`preloader.ts:96-102`），没有进度阈值 / remaining 时间触发（全仓未找到）。
- 顺序：`onMusicChanged`（`:135-179`）① `cancelPreload("music-changed")` ② `queue.findIndex(当前曲)` ③ `setPreloadQueue(整条队列, currentIndex)` ④ 预取歌词 next 1..min(size,2)。
- 主进程：`shared/lx-runtime/main/preload-queue.ts:141-196`；只取 `items[currentIndex + offset]`（offset 从 1 到 size）；结果写 `ResolveCache`（与播放共用）。
- 取消：`preload-queue.ts:198-220` 三类 reason；`preempted` 不计失败（但生产代码**从未传 `preempted`**，见 E）。
- 档位：主进程 `getQuality()` = `LxRuntime.currentQuality`，由 `bootstrap.ts:168-182` 从 `playMusic.defaultQuality` 同步；预加载 request 还硬编码 `whenQualityMissing:"lower"`、`crossPlatformResolve:true`（`preload-queue.ts:156`）。
- 歌词预加载：`track-player/index.ts:1411-1450`，跳过当前曲；写作 30 分钟缓存。
- 档位预探：`document/bootstrap.ts:146-158` 在 MusicChanged 时 `probeTiersForSong(next)`；串行、每档间隔 120ms（`tier-probe.ts:113-153`）。

**代际号**
- 歌词：`lyricLoadingKey`（platform:id，`track-player/index.ts:263,1512-1516`）+ `lyricResolveWaitTimers` 以键区分（`:296`）。
- 档位切换：`pendingSwitch.url` 作为代际（`:927-941`）。
- 取址取消：`AbortController` per preload entry（`preload-queue.ts:87,165,184`）；orchestrator 每个循环点 `assertNotPreempted`（`:427-431,711,836`）。
- **未找到**渲染侧的全局递增代数/请求序号；一致性靠「当前曲对象比对」`isCurrentMusic`（`index.ts:2071-2073`）与 store 键。

### B7. 失败与恢复

| 场景 | 位置 | 表现 / 策略 |
| --- | --- | --- |
| 没有任何音源 | `media-source/index.ts:537-553` | 抛 `MediaSourceNoSourceError`，Toast「未导入可用音源…」；`track-player/index.ts:372-375` 捕获后**暂停、不跳歌**，不重复 Toast |
| 取址全失败 | `media-source/index.ts:607-636` | 落 `playFailures` + 唯一 Toast「所有音源均无法播放…」；抛 `MediaSourceUnavailableError` |
| 手动切档失败 | `media-source/index.ts:622-629` | 传 `preserveMetaOnFailure` → 不落库/不 Toast；`setQuality` 5s 看门狗回退 `lastGoodTrack`（`track-player/index.ts:919-965`） |
| 缓存地址放不出 | `track-player/index.ts:413-437` | 仅 `onlyIfCorrupt` 作废缓存；同一首**只重取一次**（`cacheRetriedKey`） |
| 本地歌放不出 | `:386-411` | 暂停、不跳歌；`isLocalMediaMissing` 区分「文件不存在」/「读取失败」（`:153-180`） |
| 播放 error（通用） | `:341-463` | `consecutiveSkips += 1`；>3 → 暂停 + Toast「连续多首播放失败」；否则 `playError=skip` 且队列 >1 → 延迟 500ms 跳下一首 |
| 网络中断 | `audio-controller.ts:58-62` | 统一归 `ErrorReason.EmptyResource` → 同上；无独立重连/重试 |
| 风控 / 限流 | `resolve-orchestrator.ts:405-425` + `source-breaker.ts` | 失败计熔断，3 次/60s 后源级跳过；搜索限流另走 `cross-match-provider.ts:45` 30s / `social-search.ts:35` 60s 冷却 |
| 试听片段 | `resolve-orchestrator.ts:614-639` | MP3 估算 <75s 且歌曲 >150s → 判 `probeFailed` |
| 换了一首/版本 | `resolve-orchestrator.ts:641-659` | 容器时长与歌曲时长差 >30s → 判失败并换源 |
| 加密容器 | `resolve-orchestrator.ts:552-568` | `blockedExt` 直接换源（不解密） |
| 单条重试（UI） | `media-source/index.ts:663-697` `retryFailure` | ① retryCount+1 ② 清解析缓存 ③ 重置熔断 ④ `skipCache` 重跑 ⑤ 成功 `markResolved` |
| 连播保护 | `track-player/index.ts:449-462` | 连续失败 3 次暂停 |
| 队列回滚 | — | **未找到**「播放失败后把队列回滚到上一首」的实现；失败只前进/暂停 |

### B8. 关键常量与配置

| 常量 / 配置 | 值 | 位置 |
| --- | --- | --- |
| 音质四档 | `low/standard/high/super` | `common/constant.ts:105-110` |
| 原生档位表 | 128k→jymaster 9 档 | `common/constant.ts:119-129` |
| 默认播放音质 | `super` | `default-app-config.ts:12` |
| 缺档策略 | `lower` | `default-app-config.ts:10` |
| 播放失败策略 | `skip` | `default-app-config.ts:15` |
| 跨源补档 | `false`（且 `singleton.ts:67` 硬编码 false） | `default-app-config.ts:16` |
| 媒体缓存 | 开；2GB | `default-app-config.ts:17-18` |
| 单源预算 | 10s | `resolve-orchestrator.ts:70` |
| 探测超时 | 3s（默认） | `resolve-orchestrator.ts:574` |
| 探测收字节 | 64KB | `resolve-orchestrator.ts:363` |
| 解析缓存 | 10 分钟 / 200 条 | `resolve-cache.ts:52` |
| 熔断 | 3 次 / 60s | `source-breaker.ts:25-28` |
| 跨平台匹配 TTL | 24h | `cross-match.ts:91` |
| 跨平台搜索冷却 | 30s | `main/cross-match-provider.ts:45` |
| 歌词跨平台搜索 | 间隔 1.5s / 冷却 60s / 过期 8s | `social-search.ts:34-36` |
| 歌词缓存 | 30 分钟 | `track-player/index.ts:272,1527` |
| 本地歌词在线 | 4s | `lyric-source.ts:54` |
| 等取址（歌词） | 2.5s | `lyric-source.ts:155` |
| 预加载条数 | 2（硬编码于 bootstrap / 运行时默认） | `bootstrap.ts:124`；`lx-runtime/main/index.ts:151` |
| 预加载歌词条数 | min(size,2)=2 | `preloader.ts:166` |
| 档位探测间隔 | 120ms（串行） | `tier-probe.ts:152` |
| 档位回退看门狗 | 5s | `track-player/index.ts:928-958` |
| 缓存重试次数 | 1 | `track-player/index.ts:304-305,431-436` |
| 连跳上限 | 3 | `track-player/index.ts:450` |
| 缓存最小落盘 | 64KB | `media-cache/main/index.ts:540` |
| Folia 宿主播放去抖窗口 | 2.5s | `folia/provider-source.ts:1918` |
| 账号平台序列（元数据） | wy/tx/kg/kw | `common/constant.ts:74` |
| 跨平台匹配目标 | wy/tx/kg/qishui/bodian | `cross-match.ts:63` |
| 歌词内置平台 | wy/tx | `lyric-source.ts:57` |

---

## C. 平台选择决策树

```
取址请求 item.platform = P，用户档位 Q，是否精确档位 exactNative？
│
├─ P = local（本地）
│     └─ local-plugin.getMediaSource → file:// 结束（不探测、不跨平台）
│
├─ 播放缓存命中 (P,id,Q)？
│     └─ 是 → melodock-cache:// 结束（**不写 resolve meta 的实际平台**，见 E）
│
├─ 全局没有任何可用音源（lx 脚本 + legacy 插件都空）？
│     └─ 是 → MediaSourceNoSourceError（停在当前曲，不跳歌）
│
├─ lx 取址
│    platforms = getPlatformPriority(item, {crossPlatformResolve: exactNative ? false : true})
│    │
│    ├─ 对每个 platform T（顺序即优先级）
│    │    ├─ T ≠ P → 先 cross-match（CROSS_MATCH_TARGETS 内且三条件通过）
│    │    │     ├─ 未命中 → 下一个 platform
│    │    │     └─ 命中 → 用 T 平台 id 继续
│    │    ├─ T 下没有「启用且支持 musicUrl」的源 → 下一个 platform（noSource，不计熔断）
│    │    ├─ T 下源全部熔断 → 下一个 platform（breakerOpen，不计熔断）
│    │    ├─ 源顺序 = 用户设置的 source.order 升序（resolveByPlatform:283-287）
│    │    └─ 对每个源 S
│    │         ├─ 若 exactNative 且未开跨源补档 → 只试第一个可用源
│    │         ├─ ladder = buildSourceLadder(S.qualities, Q/exactNative)（同源内高→低）
│    │         └─ 对每个档位 q
│    │              ├─ 调脚本 musicUrl（源级共享 10s）
│    │              ├─ 空 URL → noUrl
│    │              ├─ 加密后缀 → blockedExt
│    │              ├─ 流探测失败/超时 → probeFailed/probeTimeout
│    │              ├─ 试听片段 / 时长差 >30s → probeFailed
│    │              └─ 成功 → 写 ResolveCache + 清熔断 → 返回
│    │
│    └─ 全失败 → attempts
│
├─ MF 兜底（仅非探测模式）
│    按插件列表顺序 × 相邻降档（super→high / high→standard）
│    每个 URL 仍要过流探测；成功写 meta → 返回
│
└─ 全失败 → 首次播放：清 meta + 落失败库 + Toast + throw
            手动切档：保留 meta + throw（由 setQuality 提示并回退）
```

**MD 与 Folia 的取址差异**

| | MD 主播放器 | Folia（宿主模式） |
| --- | --- | --- |
| 谁播 | `HTMLAudioElement`（`audio-controller.ts`） | Folia `<audio>` 播 `/melo/audio/<id>`（`provider-source.ts:1728-1736`） |
| 取址调用 | `MediaSourceService.fetch(item, Q)`（无 `skipPlaybackCache`） | `MediaSourceService.fetch(item, Q, {skipPlaybackCache:true, preserveMetaOnFailure:true})`（`provider-source.ts:2035-2038`） |
| 缓存 | 可命中 `melodock-cache://` | **必须 HTTP**（主进程 Node fetch 读不了自定义协议，`:2010-2015`） |
| 字节流 | 渲染层直接取 | 主进程 `handleAudioProxy`（`main/folia/now-playing.ts:748-749,1149-1200`）透传 Range |
| 档位 | `playMusic.defaultQuality`（见 E） | `getUserPreference("currentQuality") || default`（`provider-source.ts:1995-2001`） |

---

## D. 预加载与缓冲时序

```
用户切歌 / playIndex
   │
   ├─ setCurrentMusic(next)
   │     ├─ emit MusicChanged
   │     │     ├─ Preloader.onMusicChanged
   │     │     │     ① cancelPreload("music-changed")   ← 取消上一轮所有 pending/in-flight 预加载
   │     │     │     ② 用当前队列 + 新下标重算 targets
   │     │     │     ③ setPreloadQueue(整条队列, currentIndex)
   │     │     │     ④ preloadLyric(next+1..next+2)
   │     │     │
   │     │     ├─ bootstrap 的 MusicChanged 监听 → probeTiersForSong(next 1 首)
   │     │     │
   │     │     └─ TrackPlayer.fetchCurrentLyric()（当前曲歌词，不 await）
   │     │
   │     └─ setCurrentLyric(null)
   │
   ├─ PlayerState.Buffering（手工置位）
   ├─ audioController.prepareTrack(next)  ← 清空 src、清 mediaSession
   └─ await fetchMediaSource(next)         ← 当前曲取址（与预加载竞争同一 host 串行锁）
          │
          └─ setTrack → audio.src = url → play()

主进程 PreloadQueue（size=2）
   pending: [next+1, next+2]
   串行执行：
     entry.state=pending → resolveMusicUrl({signal: entry.controller.signal})
       成功 → ResolveCache.set(key)（与播放共用；播放时直接命中）
       失败 → 不计熔断？—— 预加载走的是普通 resolveMusicUrl，**失败会按正常规则计熔断**
       被 abort → state=preempted/aborted，不计失败
```

**何时开始预取**
- 只在**切歌事件（`MusicChanged`）**。没有「剩余 X 秒」「播放到 80%」这类进度触发（全仓未找到）。
- 播放开始前就预取「下 1~2 首」，因此在长曲播放期间有充足时间完成。
- 队列在播放中被 `addNext` / `removeMusic` / `appendMusicQueue` 改变时，**不会**重新算预加载目标（没有 `queue-changed` 触发点；`cancelPreload` 的 `queue-changed` reason 生产未使用）。直到下一次切歌才校正。

**提前量**
- 地址：2 首（`bootstrap.ts:124` + `lx-runtime/main/index.ts:151`）。
- 歌词：2 首（`preloader.ts:166`）。
- 档位探测：1 首（`bootstrap.ts:150-157`）。
- 没有时间维度的提前量，只有「首数」。

**误取消条件（重要）**
1. **每次切歌都会无条件取消上一轮预加载**（`preloader.ts:138`）——即使用户马上切回上一首，也要重新取址。`setPreloadQueue` 内部对差集 `abort()`（`preload-queue.ts:160-190`）。
2. **滑块拖动 / seek 不触发取消**（没有相关事件）。
3. **正在播放 vs 预加载共用 host 串行锁**；但生产没有传 `priority:"low"`（见 E），所以「用户取址抢占预加载」的机制实际上只靠显式 `cancelPreload`，不靠优先级。
4. 预加载失败会走正常失败路径，可能计熔断（`preload-queue.ts:298` 调 `resolveMusicUrl`，注释却写 D-30 不计熔断）。
5. `preloadLyric` 若正在取（`lyricPreloading` 集合）则跳过，不排队。

---

## E. 现有薄弱点清单（只给位置与可能 symptom，不下结论）

> 只记录「读代码看到的可疑点」。是否真影响用户，需要下一轮真机/日志验证。

| # | 位置 | 现象 / 可能 symptom |
| --- | --- | --- |
| E1 | `media-source/index.ts:504-508`（缓存命中返回 `quality: cached.native`） | 缓存里 `native` 是原生档位（如 `flac`/`master`），却按 `IMusic.IQualityKey`（`low…super`）返回；`currentQuality` 被写成非法档位。可能症状：音质标签不显示/显示未知；`setQuality` 的「档位没变就跳过」判断失效。 |
| E2 | `media-source/index.ts:591-595`（lx 成功同样把 `nativeQuality` 当 `quality` 返回） | 同上。`resolve meta` 与 `currentQuality` 语义混用；`history`/`user-perference` 里存的是原生档位，重启后 `getUserPreference("currentQuality")` 可能不认。 |
| E3 | `track-player/index.ts:665,1919-1920`（`playIndex` 不传当前档位；`fetchMediaSource` 回落 `defaultQuality`） | 用户手动切到「标准」只对当前曲生效，**下一首回到默认 `super`**；而重启恢复时又用 `currentQuality`（`:571`）。可能症状：切歌后音质变高/流量变大；重启前后档位不一致。 |
| E4 | `media-source/index.ts:495-502`（缓存命中只写 `actualPlatform: item.platform`，无 `actualId`/原始 source） | 跨平台兜底成功并缓存后，第二次播放命中缓存 → `crossPlatform=false`、`actualPlatform` 回落原平台。可能症状：播放条「来自 XX」消失；评论/收藏数拉原平台的空数据；歌词按错误平台搜索。 |
| E5 | `lx-bridge.ts:72`（`whenQualityMissing` 硬编码 `"lower"`）+ `quality-map.ts:318-353`（阶梯完全忽略 whenMissing） | 配置 `playMusic.whenQualityMissing = "skip"/"higher"` 对 lx 取址**不起作用**（只对 MF 兜底 `:379-388` 有效）。可能症状：用户设「缺档就跳过」仍会降到 128k 播放。 |
| E6 | `platform-priority.ts:44` 注释、`bootstrap.ts:168-182` | 注释称对应 `playMusic.crossPlatformResolve`，但该配置键在 `default-app-config.ts` **不存在**，`applySettings` 也**不传** `crossPlatformResolve`。实际只由 `lx-bridge.ts:80` 按 `exactNative` 决定。可能症状：用户/文档以为关掉跨平台兜底，实际一直开着。 |
| E7 | `host-queue.ts:14-21`（low 优先级抢占） vs `request-bridge.ts:378-385`（不传 priority） | 生产代码**从未传 `priority:"low"`**（仅在 `__tests__/preload-preempt.test.ts` 出现）。预加载与播放竞争同一 host 串行锁时，没有优先级抢占。可能症状：点歌后取址要等前面的预加载请求跑完（首播变慢）。 |
| E8 | `preload-queue.ts:298`（调用普通 `resolveMusicUrl`） | 预加载失败会按正常规则**计熔断/写失败统计**，与文件头「预加载不写失败记录、不计熔断（D-30）」（`:11`）相反。可能症状：后台预加载把某个源打到熔断，用户主动播放时「所有源都秒失败」。 |
| E9 | `preloader.ts:96-102,135-156`（只订阅 MusicChanged） | `addNext` / `removeMusic` / `appendMusicQueue` 改变队列后不重算预加载；刷歌每批追加后，新尾部的歌要等到下一次切歌才预热。可能症状：播到队列后段时每首都要现场取址（卡顿）。 |
| E10 | `audio-controller.ts:48-90`（无 waiting/canplay/buffered） | 网络卡顿/缓冲时状态没有反馈；`PlayerState.Buffering` 仅在 `playIndex:661` 置一次，`onplaying` 才覆盖。可能症状：界面长时间显示「播放中」但没声音；进度条不动也不提示缓冲。 |
| E11 | `audio-controller.ts:197`（`new URL` 早于 `:236` 空校验） | 空/非法 URL 会在 `new URL` 抛异常，而不是走 `onError("url is empty")`。可能症状：错误没被归一，控制台出现未处理异常，播放状态卡在 Buffering。 |
| E12 | `audio-controller.ts:250-262`（blob 分支无 catch；`:242-249` 切走 HLS 不 `destroyHls`） | 带 headers 的源 `fetch` 失败时静默不设 src；从 m3u8 切到普通源时 hls 实例仍 attach 在 audio 上。可能症状：个别源「有画面没声音/一直缓冲」；m3u8 与普通歌来回切后播放异常。 |
| E13 | `track-player/index.ts:928-958`（5s 看门狗） | 慢源（>5s 才起播）会被判「切档失败」并回退，即使最终能播。可能症状：网络慢时切档「自动跳回原音质」。 |
| E14 | `track-player/index.ts:450-462`（连续失败 3 次暂停）+ `:457`（队列 >1 且 skip 才跳） | 取址慢但未失败时不跳；失败时固定 500ms 后跳下一首，用户可能只看到「歌名闪一下」。可能症状：弱网下连跳多首。 |
| E15 | `cross-match.ts:494-505`（搜索词用核心名 + 首位歌手，只取 5 条） | 冷门歌/多版本歌可能一条都搜不到 → 外平台（汽水/波点）无法出声。可能症状：「汽水歌点了没反应」，日志 `noCrossMatch`。 |
| E16 | `cross-match-provider.ts:116` 注释仍写「cross-match 只会传 wy/tx」 | 注释与 `CROSS_MATCH_TARGETS`（5 家）不一致，后继维护者可能据此改错。属文档漂移，不是运行时缺陷。 |
| E17 | `src/common/constant.ts:135-140` vs `quality-map.ts:25-30` | 两份 `MF_QUALITY_ANCHOR`（`super` 分别是 `flac24bit`/`master`）与两份 super 优先序列。可能症状：不同入口对「超高」请求的档位不同；UI 与取址对不上。 |
| E18 | `MusicList/index.tsx:651`（「更多→播放」调 `playMusicWithReplaceQueue([item])`） | 只播一首会**把整张歌单队列替换成 1 首**；与双击/播放全部的语义完全不同。可能症状：用户以为只是「播这首」，结果队列没了，下一首没歌。 |
| E19 | `track-player/index.ts:718-728`（`playMusic` 不在队列时追加尾部，注释 `TODO`） | 从面板/外部入口点一首不在队列的歌，会被追加到队尾并立即播放；退出后队列多出一条。可能症状：队列越用越长 / 顺序不符合预期。 |
| E20 | `track-player/index.ts:604-615`（`setup` 里先 `fetchCurrentLyric()` 再 `fetchMediaSource`） | 启动恢复时歌词先按旧 meta 试一次，取址完成后再靠 meta 变化重试；若 meta 不变化会多一轮请求。可能症状：启动时歌词请求翻倍、平台限流。 |
| E21 | `track-player/index.ts:1301-1400`（`persistLyricSidecar` 写盘不 await）+ `:1144` | 写盘失败只记日志；同一首磁盘上的旧 sidecar 可能一直优先于更新的在线词。可能症状：改了平台歌词仍显示旧词。 |
| E22 | `media-cache/main/index.ts:516-579`（缓存下载无并发上限/无取消） | 快速连切多首会并发下载多个大文件（`downloading` 只按 key 去重，不限制总并发）；退出应用时下载中断留 `.part`。可能症状：切歌卡顿/磁盘写入抖动；`.part` 残留。 |
| E23 | `media-cache/main/index.ts:1053-1056`（MIME 嗅探失败可能回落 `audio/mpeg`） | FLAC 被标成 MP3 会让 `<audio>` 解码失败 → 触发 onerror → 跳歌（历史真机问题）。当前有嗅探，但 `entry.mime` 为空且嗅探失败时仍有风险。 |
| E24 | `folia/provider-source.ts:2010-2015,2035-2038`（F 必须 `skipPlaybackCache`） | F 与 MD 的缓存策略不同：MD 命中缓存可离线播，F 每次都走网络；同一首歌在 MD 能播、F 不能播时会表现为「F 点歌没声音」。 |
| E25 | `folia/provider-source.ts:1951-1957`（2.5s burst 只认第一首） | 用户在 2.5s 内连续点两首不同的歌，第二次点歌可能不触发宿主播放。可能症状：F 里「点了没反应」。 |
| E26 | `social-search.ts:102-104`（排队 >8s 丢弃） | 歌词/社交数字请求排队过久直接抛「已过期」，调用方按没找到处理。可能症状：高峰期限流时歌词长期不显示。 |
| E27 | `track-player/index.ts:676,1991-1993`（把回来的 `quality` 存成 `currentQuality`）+ `:571,607`（启动用该偏好） + `quality-map.ts:337-352`（`MF_QUALITY_ANCHOR[request.quality]` 取不到时 cap=-1） | 成功播放后 `currentQuality` 可能被写成原生档位（`flac`/`master`）并持久化；**重启后 `setup` 把它当 MF 档位传下去**，`buildSourceLadder` 的 `cap = indexOf(undefined) = -1` → **声明了 qualitys 的源**其已知档位全被 `index <= -1` 过滤掉 → 阶梯为空（只有未声明 qualitys 的源会先回落到 `["128k"]` 而不受影响）。可能症状：**重启后第一首取不到地址 / 一路失败**；缓存键也从 `super` 变 `flac/master`，全部缓存 miss。需真机日志确认 `currentQuality` 实际值。 |

---

## F. 10 条可确定事实 vs 尚需真机验证

### F1. 可确定事实（源码静态可证）

1. **内置平台适配器不提供音频地址**：`src/shared/platform-adapter/main/types.ts` 无 `getMusicUrl`/`getMediaSource`；全仓 `getMusicUrl` 命中 0。音频 URL 只来自 lx 音源脚本（主路径）或 legacy MF 插件（兜底）或本地插件。
2. **lx 取址成功只返回字符串 URL**，没有 header/referer/userAgent 通道（`script-instance.ts:165-176`）；headers 只有 legacy 插件路径有（`plugin-methods.ts:59-70`）。
3. **平台优先级第一项恒为歌曲自身平台**：`["wy","tx"]` / `["tx","wy"]` / `["kg","wy","tx"]` / 外部平台 `[自身,"wy","tx","kg"]`（`platform-priority.ts:96-131`）。
4. **循环嵌套是「平台 → 源 → 档位」**：`resolve-orchestrator.ts:710 / 822 / 835`。自身平台低档位优先于别家高档位。
5. **精确档位（exactNative）同时禁用跨平台换歌与跨源补档**：`lx-bridge.ts:73-80`、`resolve-orchestrator.ts:816-820`。
6. **播放缓存是「后台下载 + 下次命中」**：本次播放用 HTTP URL，同时 `saveMediaCache` 后台落盘；下次 `lookupCache` 返回 `melodock-cache://`（`media-source/index.ts:575-589`、`media-cache/main/index.ts:468-499`）。
7. **预加载没有进度阈值/剩余时间触发**：只订阅 `MusicChanged`（`preloader.ts:96-102`），且每次切歌先 `cancelPreload("music-changed")`。
8. **歌词与取址并行发起**：`setCurrentMusic` 内 `fetchCurrentLyric()` 未 await（`track-player/index.ts:1969`）；外平台歌会等 resolve meta 或 2.5s 超时后再跨平台搜索（`lyric-source.ts:122-133,155`）。
9. **内置歌词只有 wy/tx**（`lyric-source.ts:57`）；QQ 的 QRC 与 LRC 是并行请求（`platform-adapter/main/lyric.ts:564`）；wy 拿不到逐字（`lyric.ts:118-125`）。
10. **`LIKE_FALLBACK_ORDER` 与播放无关**：它是点♥️写平台账号的兜底顺序（`like-sync/fallback-order.ts:40-46`），文件头明确写了「不是展示顺序」；播放的平台顺序唯一真源是 `platform-priority.ts`。

补充可确定项（同源可证）：
- 11. `playMusic` 对不在队列的歌是**追加尾部**，不是替换（`track-player/index.ts:718-728`）。
- 12. `playIndex` 对同一首且 `refreshSource=false` 只 seek(0)+play，不重新取址（`:647-654`）。
- 13. 播完 `onEnded` 在 Queue/Shuffle 模式统一 `skipToNext()`，下标取模 → 队列首尾环绕（`:497-517`、`:644`）。
- 14. 缓存命中时 `mediaSource` 只返回 `{url}`，`sourceId`/`nativeQuality` 只写 meta（`media-source/index.ts:495-508`）。
- 15. `playMusic.preloadQueueSize` / `playMusic.probeTimeoutMs` / `playMusic.crossPlatformResolve` 在默认配置与类型里**未定义**（`default-app-config.ts` 全文；`bootstrap.ts:168-182`），代码里的「由 AppConfig 读取」只出现在注释（`preload-queue.ts:9,58`、`media-probe/main/index.ts:19`）。

### F2. 尚需真机验证（不能仅凭源码下结论）

1. **MD 首次点歌的真实耗时分布**：是「lx 脚本慢」「跨平台搜索慢」还是「源代码本身没问题、只是网络/Cookie 问题」。需要日志 `[resolve]`/`attempts` 与 `main.log` 时间戳。
2. **跨平台匹配的实际命中率**：`CROSS_MATCH_TARGETS` 扩到 5 家后，汽水/波点歌的 `noCrossMatch` 比例、是否误配同名不同版本（阈值未在真机验证）。
3. **`probe` 与时长校验是否误杀正常长曲**：VBR MP3 估算 <75s 的判定、30s 时长差的边界。
4. **熔断是否真的被预加载打满**：E8 是代码级疑点，需要在正常使用中看 `getDiagnostics().breaker` 与 `playFailures`。
5. **缓存命中后的 meta 丢失是否影响用户可见 UI**：E4 需要真机看「来自 XX」角标、评论数、歌词来源是否随缓存命中变化。
6. **切档后下一首回到 `super` 的用户感知**：E3 需要真机对比音量/流量/音质标签。
7. **`audio-controller` 无 waiting 处理的实际表现**：弱网/大文件/拖动进度时是否卡住、是否跳歌。
8. **HLS 切普通源后的行为**：仓库里没有内置 HLS 用例，需找真实 `.m3u8` 源验证。
9. **Folia 侧 `/melo/audio` 代理与 `skipPlaybackCache` 的组合**：MD 能播、F 不能播的差异是否真实存在（缓存命中时）。
10. **`RequestForwarder` 端口 52735 起被占用时的降级**：`request-forwarder.js:103-113` 最多重试 20 个端口；若全占，带 headers 的源会退化为 `encodeUrlHeaders`，需要真机验证是否仍可播。
11. **`playError=skip` 连跳 3 次后暂停的阈值体验**：3 是否合适，是否误伤批量缓存损坏场景。
12. **预加载实际命中率**：`ResolveCache` 的 key 含 quality+exactNative；用户切档后预加载（用 defaultQuality）与播放（当前曲用 defaultQuality、切档用 exactNative）是否对得上，需要日志 `fromCache` 比例。
13. **重启后第一首能否取址**（E27）：需要看 `%APPDATA%\MeloDock` 的偏好里 `currentQuality` 到底是 `super` 还是 `flac/master`，以及重启首播的取址 attempts 是否为空阶梯。这一条如果成立，比前面所有点都更接近「重启后播不了」类反馈。
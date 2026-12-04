# P3-a 播放方案调研：Folia 只画不发声 + MeloDock 推送频谱

> 日期：2026-11-17  
> 范围：**只做调研与方案，不改任何 src、不构建 Folia**。文中行号对应 2026-11-17 的工作区源码。  
> 目标：`?melo=player` 下的 Folia **一个音符都不发**，只负责画面；频谱由 MeloDock（下称 MD）按 30Hz 通过既有 Now Playing WebSocket 推给 Folia，后续 MD 自己的播放页复用同一份频谱源。

---

## 0. 结论先行

**推荐路线 2：保留 `?melo=player`，把 Folia 的 audio bridge 与启动自动播放断掉，由 WS 供数据。**

理由不是“更优雅”，而是代码结构决定的：

- `?melo=player` 走的是 Folia 的**主 App**（`bootstrap.tsx:77-82` 只有 `obs=1` 才进 OBS 分支），Folia 原生播放页的收起态进度胶囊、右下侧边面板、歌词样式切换/设置入口全在 `App` 这一棵树里。（顶部窗口按钮是宿主 `mode-view` 画的，不在 `App` 里；路线 1 仍会保留它们，但那不是 Folia 的播放页 chrome。）
- 路线 1 的 `?obs=1&obsSource=now-playing` 只挂 `ObsNowPlayingSourceApp → ObsWebSourceApp`，它的返回体只有 `VisualizerRenderer + ObsNowPlayingCard`，并显式 `isPlayerChromeHidden={true}`（`ObsWebSourceApp.tsx:244/262/297/300`）。**会丢掉 Folia 原生播放页 chrome**；宿主自绘的顶部条/迷你 dock 还在，但要靠宿主把上一轮已经让位的 dock 再打开，且右下侧边面板、原生收起胶囊、样式入口仍然没有。要用路线 1 就得在宿主里重新实现一遍，而这一版正是上一轮删掉的。
- 路线 2 的改动集中在“让 Folia 不发声”和“接频谱”两处；进度、seek、上一首/下一首已经有宿主回传通道（`buildAppOverlaysModel.ts:290-292/311/350-351` → `library-snapshot.ts:402-408`），不需要重写。

**最危险的 3 个风险**：

1. **`createMediaElementSource` + 跨域媒体 = 全站静音**。MD 大量播放平台 CDN / 自定义协议，媒体一旦被 CORS 污染，Web Audio 的输出就是静音，而且这个节点**一个 `<audio>` 只能建一次**，建错无法回退。
2. **Folia 的静音没断干净 = 双声源 / 宿主被暂停**。启动会话恢复会自动播上一首（`useSessionRestoreController.ts:175-186`），`/melo/provider/audioSource` 还会**先 pause MD** 再给 Folia 地址（`provider-source.ts:180-192`）。
3. **音频输出链路被 WebAudio 接管**：`setSinkId`（`audio-controller.ts:155-156`）、音量（`audio-controller.ts:277`）、以及 seek/进度双向时钟都可能被破坏；seek 回弹和输出设备失效比“没有频谱”更难接受。

---

## 1. 现状勘察

### 1.1 `?melo=player` 到底加载了哪棵树

| 事实 | 证据 |
| --- | --- |
| 只有 `obs=1` 才进 OBS 渲染根；`melo=player` 走主 App | `src/bootstrap.tsx:56-82` |
| `melo=player` 的 URL 由宿主拼成 `?melo=player&lang=zh-CN` | `mf-desktop/src/renderer/core/folia/use-folia-stage.ts:200-201` |
| boot 给 `player` 表面打开两个开关：`open_player_on_launch=true`、`enable_now_playing_stage=true` | `folia-src/src/melo/boot.ts:70-79` |
| 主 App 检测到 `?melo=player` 后自动走一次 `openStagePlayer()` | `useStagePlaybackController.ts:1074-1081` |
| `now-playing` 激活后，装载逻辑把 `audioSrc` 置 `null` | `useStagePlaybackController.ts:765-818`（关键行 `818`） |

所以**设计意图**已经是“Folia 只画”：只要 `activePlaybackContext === 'stage'` 且 `stageSource === 'now-playing'`，Folia 自己的 `<audio>` 没有 src，进度由 `getNowPlayingDisplayTime()` 外推。

但“意图”不等于“闭环”。实际会发声的路径有三条，见下。

### 1.2 `?melo=player` 下声音从哪来（三条路径）

#### 路径 A：启动会话恢复的自动播放（最可能就是你听到的那一声）

- `useSessionRestoreController` 在启动时读 `last_song / last_queue`，并调用 `restorePlaybackSourceForSong(lastSong, ...)`：
  - `useSessionRestoreController.ts:107-121`（读缓存、过滤）
  - `useSessionRestoreController.ts:175-186`（`autoPlayOnLaunch` 为真时 `shouldAutoPlayRef.current = true`，随后恢复音源）
- 这个 effect 是异步的，而 `openStagePlayer()` 的 effect 在首帧之后才跑（`useStagePlaybackController.ts:1074-1081`）。两者有竞态：恢复流程可能在 stage 切换前就把 `audioSrc` 写好并 arm 了 autoplay。
- `audioSrc` 落地后，`usePlaybackAudioBridge` 的播放 effect 会调用 `audio.play()`：
  - `usePlaybackAudioBridge.ts:333-416`（`if (audioSrc && audioRef.current)` → `audioRef.current.play()` 在 `384`，成功后 `setupAudioAnalyzer()` 在 `389`）
- 即使 `openStagePlayer()` 随后 `clearMainPlaybackContext()` 做了 `pause()`（`useStagePlaybackController.ts:352-355`），**它只 pause + currentTime=0，没有 remove src**；异步恢复晚到一步仍可能重新 `setAudioSrc` 并再次播放。

**结论**：这是 `?melo=player` 最现实的“Folia 自己发声”来源，属于启动竞态，不是稳态。

#### 路径 B：Folia 的在线 provider 播放分支（`/melo/provider/audioSource` → `/melo/audio/<id>`）

- Folia 的 `melodockProvider.playback.getAudioSource()` 请求宿主：
  - `folia-src/src/services/onlineMusic/melodock/melodockProvider.ts:161-167`
- 宿主渲染层 `resolveAudioSource()` 会：
  1. **先暂停 MD 的 trackPlayer**（`provider-source.ts:189`）
  2. 返回同源代理地址 `/melo/audio/<id>`（`provider-source.ts:192`）
  - 注册在 `provider-source.ts:337-338`
- Folia 拿到这个地址后，走自己的 `<audio>`（`usePlaybackAudioBridge.ts:333-416`）播放。

**结论**：只要 Folia 的队列/推荐/书库在宿主模式外触发了自己的 `playSong`，它就会发声；而且**会先把 MD 停掉**，表现为“Folia 有声音、MD 反而停了”。这比双声源更隐蔽。

#### 路径 C：主上下文 `<audio>` 残留

- Folia 的 `<audio>` 元素由 `App.tsx:2469-2474` 渲染，两个 automix deck 都挂在 `audioRef` 上（`usePlaybackRuntimeRefs.ts:28-30`）。
- `clearMainPlaybackContext()` 只 `pause()` + `currentTime=0`（`useStagePlaybackController.ts:352-355`），**没有清 src**。
- 因此只要任何逻辑再次调用 `play()`（队列面板、启动恢复、上一首/下一首都可能），残留的 src 就会出声。

**结论**：Folia 的静音不能只靠“now-playing 装载时 setAudioSrc(null)”，必须是**硬静音**（见 §2.2）。

#### 路径 D（对照）：`?melo=stage&obs=1&obsSource=now-playing`

`ObsNowPlayingSourceApp` 用 `useNowPlayingSource`（`ObsNowPlayingSourceApp.tsx:68`）直接连 WS，`ObsWebSourceApp` 里**没有 `<audio>`**，所以天然不发声。但它是 OBS 外壳，不是播放页（见 §2.1）。

### 1.3 Folia 的播放控制与进度链路（route 2 需要保住的）

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| 播放/暂停 | `?melo=player` 下回传宿主 `toggle` | `buildAppOverlaysModel.ts:29-30/311` |
| 上一首/下一首 | 回传宿主 `prev/next` | `buildAppOverlaysModel.ts:350-351` |
| seek | 回传宿主 `seek`（秒） | `buildAppOverlaysModel.ts:290-292` |
| 宿主执行 | `trackPlayer.pause/resume/skipToNext/skipToPrev/seekTo` | `library-snapshot.ts:354-408`（seek 在 `402-408`） |
| 进度 | now-playing 时钟外推，不读 `<audio>` | `usePlaybackVisualizerBridge.ts:340-361`；`getNowPlayingDisplayTime` 在 `useStagePlaybackController.ts` |
| 精确进度轮询 | 播放时按 `NOW_PLAYING_PROGRESS_POLL_INTERVAL_MS` 轮询 `/progress` | `useStagePlaybackController.ts:1424-1434` |

**结论**：route 2 只要保持 `isNowPlayingStageActive === true`，进度条和 seek 的“宿主权威”链路不需要重写；要补的只是 seek 后的本地即时反馈（见 §5 风险 6）。

### 1.4 MD 的 Now Playing WS 现在推什么、多快

| 事件 | data | 推送时机 | 证据 |
| --- | --- | --- | --- |
| `Track` | `{ id,title,author,album,cover,duration(秒) }` | 指纹变化时 | `now-playing.ts:339-365`（`351`） |
| `Lyric` | `{ source,title,author,duration,hasLyric,hasTranslatedLyric,hasKaraokeLyric,lrc,translatedLyric,karaokeLyric }` | 指纹变化时 | `now-playing.ts:357` |
| `PlayerPauseState` | `{ hasSong,isPaused,seekbarCurrentPosition(秒),statePercent }` | 暂停态变化时 | `now-playing.ts:362`、`buildPauseState` `962-975` |
| `PlayerProgress` | `{ progress: 毫秒 }` | **每 500ms** | `now-playing.ts:365`；`snapshot-bridge.tsx:48/130-138` |
| 连接时补发 | 当前快照的四个事件 | 每个 WS 新连接 | `now-playing.ts:948-956` |
| 信封 | `{ event, data }` | — | `now-playing.ts:984-998` |

关键点：

- **500ms 不是 30Hz**。频谱绝不能塞进 `update()` 的 500ms 快照里——那会把 `track/lyric` 大字符串按 30Hz 重复 IPC，带宽和 GC 都会爆。
- 连接时补发只发当前快照（`948-956`），所以频谱也要在 `handleConnection` 里补发最后一帧，否则新开的 webview 要等 33ms 之后才有数据（可接受，但画面会先抖一下正弦）。
- IPC 注册在 `main/index.ts:1020-1025`，新增通道需要在这里挂 `ipcMain.on`。

### 1.5 MD 的 trackPlayer 用哪个 `<audio>`，能不能拿到引用

| 问题 | 答案 | 证据 |
| --- | --- | --- |
| 实例在哪个类 | `AudioController` 的私有字段 `audio: HTMLAudioElement` | `mf-desktop/src/renderer/core/track-player/controller/audio-controller.ts:20/43` |
| 谁创建 | `TrackPlayer` 构造与 `createAudioController()` | `track-player/index.ts:231/360/431` |
| 是否单例 | 是，`export default new TrackPlayer()` | `track-player/index.ts:1462` |
| 能否拿到引用 | 源码里有一个**开发态全局**：`window.ad = this.audio` | `audio-controller.ts:94` |
| 是否有正式 getter | **没有**；生产代码不应依赖 `window.ad` | 需要新增 `getAudioElement()` |
| 播放/暂停 | `audio.play()/pause()` | `audio-controller.ts:121-129` |
| 音量 | `audio.volume = volume` | `audio-controller.ts:277` |
| 输出设备 | `audio.setSinkId(deviceId)` | `audio-controller.ts:155-156` |
| 换源 | `setTrackSource()` 里设置 `audio.src`（代理 / blob / 直链） | `audio-controller.ts:187-274`（`269` blob、`273` 直链） |

**建议**：在 `AudioController` 增加 `public getElement(): HTMLAudioElement`，在 `TrackPlayer` 增加 `getAudioElement()`；频谱源只通过这两个方法拿元素，不碰 `window.ad`。

### 1.6 Folia 现在怎么算 `audioPower / audioBands`

`usePlaybackVisualizerBridge` 的 rAF 循环里：

| 步骤 | 代码 |
| --- | --- |
| 判断是否有真实信号 | `const hasAudibleSignal = isActuallyPlaying || isTransitionAudible()`（`257` 之前，`253`） |
| 有 analyser 时取 1024 bin | `frequencyBinCount`、`getByteFrequencyData`（`258-261`） |
| 分 5 段能量 | bass 20–150、lowMid 150–400、mid 400–1200、vocal 1000–3500、treble 3500–12000（`263-278`） |
| 归一化 | `process(v, boost) = pow(v/255, boost) * 255`（`280-283`） |
| 写 motion values | `power = process((bass+lowMid)/2, 3)`；bass 1.8；lowMid/mid/treble 2；vocal 1.5（`285-290`） |
| 无信号兜底 | 正弦呼吸 `breath = (sin(now/2000)+1)*20`（`291-300`） |
| now-playing 分支 | `} else if (isNowPlayingStageActive)`，只走时钟，不写频谱（`340-361`） |

**结论**：在 `?melo=player` 的 now-playing 分支里，`isActuallyPlaying` 是 false（没有本地 `<audio>` 在播），所以现在画的是**正弦呼吸**。这正是 WS 频谱要替换的目标；同时保留这个 else 作为断线/暂停兜底。

---

## 2. 两条路线对比

### 2.1 路线 1：改用 `?obs=1&obsSource=now-playing`

**加载路径**：

- `bootstrap.tsx:56-82`：`isObsBrowserSourceSurface` 为真后只渲染 `ObsNowPlayingSourceApp`（`obsSource=now-playing`）。
- `ObsNowPlayingSourceApp.tsx:68`：`useNowPlayingSource({ enabled: true, host })`。
- `ObsWebSourceApp.tsx:244-300`：返回 `VisualizerRenderer` + `ObsNowPlayingCard`，`isPlayerChromeHidden={true}`（`297`）。

**会丢什么（逐项）**：

| 播放页能力 | 路线 1 | 证据 |
| --- | --- | --- |
| 收起态进度胶囊（封面 + 播放键 + 进度） | ❌ 没有（宿主可另开迷你 dock，但不是 Folia 原生形态） | `ObsWebSourceApp` 只渲染可视化 + Now Playing 卡 |
| 悬停展开的控制栏（上/下一首、进度、音量） | ❌ 没有 | 同上 |
| 右下侧边面板（音量/循环/智能过渡/音效/场景/歌词样式/背景/主题/音质） | ❌ 没有 | `FloatingPlayerControls` / `PlayerQueue` 不在 OBS 树里 |
| 播放页内的歌词样式/背景快速切换 | ❌ 没有（宿主顶栏「外观」仍可打开大棚，但不是同一个入口） | 设置面板在 `App` 里 |
| 顶部窗口按钮（全屏/最小/最大/关闭） | ⚠️ 宿主仍画，非 Folia 原生 | 宿主 `mode-view` 顶部条 |
| 资料库入口 | ⚠️ 宿主顶栏按钮仍在 | `melo=library` 是另一个 webview |
| 歌词可视化 / 6 种背景 | ✅ 有 | `VisualizerRenderer` |
| 不发声 | ✅ 天然（没有 `<audio>`） | `ObsWebSourceApp` 无音频元素 |

**优点**：

- 天然静音，不需要断 audio bridge。
- 数据源 `useNowPlayingSource` 已经存在，且是“纯 WS → 画面”的适配层。
- 体积小、渲染树干净，理论上 CPU 更低。

**缺点（致命）**：

- **它不是播放页，是 OBS 悬浮层。** 用户要的 Folia 原生收起态胶囊、右下侧边面板、播放页内的样式/背景快速切换都在 `App` 的 chrome 里；宿主顶栏的「外观 / 资料库 / 窗口按钮」虽然还在，但那不是 Folia 播放页本身。路线 1 要补齐这些，等于把上一轮删掉的宿主自绘播放页再做一遍，且永远追不上 Folia 上游。
- `useNowPlayingSource` 只产出 `WebLyricSource`（`state.track/lyrics/clock`），**不写 `usePlaybackStore`**，也没有队列、循环模式、seek 回传。要用它做“播放页”，还得再桥回主 App store，等于绕一圈。
- 即使把 OBS 层塞进 `App`，`bootstrap` 的 `isObsBrowserSource` 分支会先命中（`56-82`），要在宿主模式特判，反而增加分叉。

**结论：路线 1 不行，不是“效果差一点”，而是“会丢掉 Folia 原生播放页交互层”。**

### 2.2 路线 2：保留 `?melo=player`，断开它的 audio bridge

#### 需要断的点（按危险程度排序）

| # | 断点 | 现状 | 建议 | 风险 |
| --- | --- | --- | --- | --- |
| 1 | 启动会话恢复的自动播放 | `useSessionRestoreController.ts:175-186` 在 `autoPlayOnLaunch` 时 arm `shouldAutoPlayRef`，随后 `restorePlaybackSourceForSong` 写 `audioSrc` | `?melo=player` 下不恢复会话（`App.tsx:964` 的 `canRestoreSession` 加条件）。**注意**：`isMeloHostedPlayer` 目前在 `App.tsx:1615` 才定义，直接在 `964` 引用会 TDZ；要先把判据提到 `282` 附近（`isElectronWindow` 旁）或直接读 URL | **高**（碰 `App.tsx` 播放控制） |
| 2 | `usePlaybackAudioBridge` 的 `play()` / analyser | `usePlaybackAudioBridge.ts:333-416`，`play()` 在 `384`，`setupAudioAnalyzer()` 在 `389` | 传 `playbackAudioEnabled = !MELO_HOSTED_PLAYER`；false 时不 play、不建 AudioContext，并在挂载时 `pause + removeAttribute('src') + load()`；同时清 `shouldAutoPlayRef`，避免退出/切表面后补播 | **高**（全局播放桥） |
| 3 | `audioSrc` 写入 | `restorePlaybackSource.ts:222/331/425`、`loadStageSessionIntoPlayback` 的 `setAudioSrc(session.audioSrc)` | 宿主播放页里强制 `audioSrc=null`（在 bridge 里忽略写值，或在 App 层不挂恢复） | **中/高** |
| 4 | provider 取址 + 暂停 MD | `melodockProvider.ts:161-167` → `provider-source.ts:180-192`，其中 `189` **先 pause MD** | 宿主播放页不要调用 `audioSource`；即使被调用，也不要 pause MD、不要返回可播地址 | **高**（`src/services/onlineMusic/**` / 共享 provider 路径） |
| 5 | 主上下文 `<audio>` 残留 | `clearMainPlaybackContext` 只 pause（`useStagePlaybackController.ts:352-355`） | 进入 `melo=player` 时一次性 `pause + removeAttribute('src') + load()` | **低/中** |
| 6 | 队列/书库点歌走 Folia 自己的 playSong | 目前 `createLibraryPlaybackPort` 宿主模式回传 host（`createLibraryPlaybackPort.ts:41-72`），但其他入口未必都走它 | 保留 host 回传；用 bridge 硬静音兜底 | **中** |

#### 会不会连带断掉进度条 / seek 的本地逻辑

**不会，前提是“静音但 stage 仍然激活”。**

- 进度条读的是 `usePlaybackVisualizerBridge` 的 now-playing 分支（`340-361`），不是 `<audio>` 的 `currentTime`。
- seek 走 `buildAppOverlaysModel.ts:290-292` → `/melo/command` → `library-snapshot.ts:402-408`，和 Folia 的 `<audio>` 无关。
- 播放/暂停/上下一首同样已经回传宿主（`311/350-351`）。

> 关掉启动恢复后，Folia 首屏会短暂没有 `currentSong`（本地缓存不再兜底）。WS 新连接会立刻补发 `Track`（`now-playing.ts:948-956`），所以这是可接受的空窗；**不要**再用 `last_song` 给 Folia 兜底，否则又把 audio bridge 唤醒了。

**但有两个必须补的点**：

1. **seek 后的本地即时反馈**：宿主执行 seek 后，WS 的 `PlayerProgress` 最快 500ms 才到（`snapshot-bridge.tsx:48`）。如果 Folia 在 500ms 内还按旧时钟外推，进度条会先回弹再跳。建议在发出 `seek` 时本地立刻 `syncNowPlayingClock(target)`，并设 1–1.5s 的“seek latch”，期间忽略 WS progress 的逆向修正。
2. **循环 / 播完的权威**：now-playing 分支在 `hasReachedEnd` 时会本地 `setPlayerState(PAUSED)` 或重播（`340-361`）。宿主播放页应以宿主 repeat/next 为准；建议在 `MELO_HOSTED_PLAYER` 下跳过 Folia 本地 end-of-track 处理，只保留时钟外推。

#### `useNowPlayingSource` 能否直接复用为数据源

**不能直接复用。** 它是 OBS 专用适配器：

- 返回 `WebLyricSource`（`state` + `getCurrentTimeSec`），不写 `usePlaybackStore`；
- 自己解析歌词、自己维护 clock（`useNowPlayingSource.ts:26-113`）；
- 如果塞进主 App，会出现第二套歌词/时钟状态，和 `useStagePlaybackController` 的 `NowPlayingProvider` 重复。

**正确做法**：扩展底层 `NowPlayingProvider`（`services/nowPlayingProvider.ts`）增加 `onAudioSpectrum` 回调；`useStagePlaybackController` 与 `useNowPlayingSource` 都能用同一套解析，不新增第二个 WS 连接。

### 2.3 明确推荐

**路线 2。**

一句话：**路线 1 丢的是播放页本身，路线 2 丢的只是 Folia 的音频出口。**

路线 2 的改动面是“启动恢复 + 音频桥 + provider 取址”三处外科手术，且进度/seek/上下一首已经有宿主回传通道；路线 1 则要在 MeloDock 里重建 Folia 的播放页 chrome，和“用 Folia 原生 UI”这个需求直接冲突。

---

## 3. 频谱推送方案（方案 B 落地细节）

### 3.1 MD 侧取数

#### 3.1.1 元素与节点

```
AudioController.audio (HTMLAudioElement)
  → MediaElementAudioSourceNode   // 一个元素只能建一次
  → AnalyserNode (fftSize 2048, smoothing 0.6)
  → AudioContext.destination      // 必须接，否则静音
```

要点：

1. **必须 `source.connect(analyser); analyser.connect(ctx.destination)`。** 只建 `MediaElementSource` 不接 destination，会静音；这是 Electron/Chromium 的行为，不是可选优化。
2. `createMediaElementSource()` **对同一个 `<audio>` 只能调用一次**；第二次抛 `InvalidStateError`。MD 只有一个 `AudioController.audio`，所以用模块级单例 + 幂等 `ensureAttached()`。
3. `fftSize = 2048` → `frequencyBinCount = 1024`；`smoothingTimeConstant = 0.6`，与 Folia 现有 analyser 参数一致（`usePlaybackAudioBridge.ts:191-193`）。
4. `getByteFrequencyData` 的 `Uint8Array` 预分配一次复用，不要每 tick `new`。
5. 频谱计算在 MD 侧完成（5 段 + power），Folia 只消费归一化后的值；这样两端频段边界/boost 完全一致，不会因为采样率不同产生漂移。

#### 3.1.2 频段与归一化（与 Folia 现有算法对齐）

| 输出 | 算法 | 对应 Folia 行 |
| --- | --- | --- |
| bass | bins 20–150Hz 平均 | `usePlaybackVisualizerBridge.ts:274` |
| lowMid | 150–400Hz | `275` |
| mid | 400–1200Hz | `276` |
| vocal | 1000–3500Hz | `277` |
| treble | 3500–12000Hz | `278` |
| power | `(bass+lowMid)/2` | `285` |
| 归一化 | `pow(v/255, boost)*255`，bass 1.8 / lowMid 2 / mid 2 / vocal 1.5 / treble 2 / power 3 | `280-290` |

> 现有 Folia 用固定 `21.5Hz` 作为 bin 宽度；MD 侧若采样率是 48k，实际 bin 宽度约 23.4Hz，边界会轻微偏移。建议 MD 侧**按 `ctx.sampleRate / 2 / frequencyBinCount` 动态换算**，再把算好的 5 段值发过去；Folia 不再做频段换算，只做显示。这样两端不会出现“同一个鼓点 Folia 的 bass 比 MD 慢半拍”的问题。

#### 3.1.3 CORS / 同源前提（最容易翻车的地方）

`MediaElementAudioSourceNode` 对**CORS 污染的媒体输出静音**。MD 的播放地址有三类：

| 来源 | 地址形态 | MediaElementSource 是否安全 | 依据 |
| --- | --- | --- | --- |
| 本地播放缓存 | `melodock-cache://local/...` | ❌ 目前没有 `corsEnabled`/ACAO | `main/index.ts:172-181` 只注册了 standard/secure/supportFetchAPI/stream；`media-cache/main/index.ts:579` 的 `protocol.handle` 未设 ACAO |
| 在线平台（带 headers） | `http://localhost:52735/?url=...` | ✅ 代理有 `Access-Control-Allow-Origin: *` | `res/.service/request-forwarder.js:81-82` |
| 在线平台（无 headers，直链） | CDN 直链 | ❌ 多数 CDN 不带 ACAO | `audio-controller.ts:273` 直接 `audio.src = url` |
| fetch 回退 | `blob:` | ✅ 同源 | `audio-controller.ts:269` |
| HLS | `.m3u8` + hls.js | ⚠️ 代理会破坏相对分片 URL；建议跳过频谱 | `audio-controller.ts:246-252` |

**强制结论**：

- **不能“先建节点，再遇到跨域源就静音”**。节点一旦建好，这个 `<audio>` 的后续所有源都走 WebAudio；跨域源会静音，而且无法回退到元素直出。
- 因此频谱开关必须是**全有或全无**：先把所有播放地址变成 CORS-clean（代理 / blob / 带 ACAO 的 cache 协议），再创建节点；只要还有一条不安全的路径，就不要默认开启频谱。
- 最小验证顺序：
  1. 给 `melodock-cache` 加 `corsEnabled: true` + `Access-Control-Allow-Origin: *`（或让频谱跳过缓存源）；
  2. `audio-controller.ts` 对所有非 HLS 源优先走 `RequestForwarderService.forwardRequest`（即使没有 headers），并在设置 `src` **之前**设 `audio.crossOrigin = 'anonymous'`；
  3. 用 wy / tx / 本地缓存 / blob 四类源各播 30s，确认 analyser 有非零值且**能听到声音**；
  4. 任何一类失败 → 频谱 feature flag 保持关闭，先修同源，不要硬上。

#### 3.1.4 输出设备 / 音量

- `createMediaElementSource` 接管输出后，声音从 `AudioContext.destination` 出，**不一定跟随 `<audio>.setSinkId()`**（`audio-controller.ts:155-156`）。
- 需要真机 A/B：
  - 如果 `AudioContext.setSinkId()` 在 Electron 25 可用：在 `useAudioOutputDevice` 切设备时同时调用 `ctx.setSinkId(deviceId)`。
  - 如果不可用：**在用户选了非默认输出设备时关闭频谱**，优先保证“声音从正确的设备出”。
- 音量：`<audio>.volume` 在 MediaElementSource 下是否仍生效需要 A/B；若被绕过，在图上加一个 `GainNode`，由 `setVolume` 同步，避免“UI 音量条失效/双衰减”。

### 3.2 WS 消息格式与频率

#### 3.2.1 信封

沿用现有 now-playing 信封（**不要另起 `type` 字段**，否则 Folia 的 `NowPlayingProvider` 要维护两套解析）：

```json
{
  "event": "AudioSpectrum",
  "data": {
    "power": 183,
    "bands": [201, 145, 90, 60, 30],
    "spectrum": [12, 18, 25, 31, 44, 60, 71, 80],
    "available": true,
    "paused": false,
    "seq": 123456,
    "sentAtMs": 1763370000000
  }
}
```

字段说明：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `power` | 0–255 | 低频能量综合，驱动整体呼吸/缩放 |
| `bands` | 5 × 0–255 | `[bass, lowMid, mid, vocal, treble]`，顺序固定 |
| `spectrum` | 可选 `number[]` | 降采样频谱；默认 64 bin，给 Monet 等需要细谱的样式 |
| `available` | boolean | analyser 是否可用；false 时 Folia 走正弦兜底 |
| `paused` | boolean | 暂停帧，Folia 可冻结/衰减 |
| `seq` | number | 单调递增，Folia 丢弃旧帧 |
| `sentAtMs` | number | 发送时间，Folia 用于 staleness 判断 |

#### 3.2.2 频率与带宽

**30Hz（33.3ms）**，与 Folia 的 rAF 解耦；Folia 在 rAF 里读“最新一帧”，不按消息逐帧渲染。

| 载荷 | JSON 单帧（约） | 30Hz 带宽 | 说明 |
| --- | --- | --- | --- |
| `power + 5 bands + seq/时间戳` | 150–200 B | 4.5–6 KB/s（36–48 kbps） | 最小可用 |
| 再加 64 bin `spectrum` | 400–500 B | 12–15 KB/s（96–120 kbps） | **推荐默认** |
| 再加 256 bin `spectrum` | 1.2–1.4 KB | 36–42 KB/s（288–336 kbps） | 只有 Monet 需要高保真时才用 |

- 本地 loopback WS，带宽不是瓶颈；30Hz × 64 bin 对 CPU 也很轻。
- **不要**把频谱塞进 `snapshot-bridge` 的 500ms `update()`：那会每帧重复序列化 `Track/Lyric` 大对象。新增独立 IPC：
  - renderer → main：`@main/folia/spectrum`（`ipcRenderer.send`，异步、不 await）
  - main → WS：`broadcast("AudioSpectrum", payload)`
- 主进程只在 `server.clients.size > 0` 时广播；没有 Folia 页面时停掉 MD 侧定时器。
- `handleConnection` 补发最后一帧（`now-playing.ts:948-956` 旁边加一条 `this.send(socket, "AudioSpectrum", this.lastSpectrum)`）。

#### 3.2.3 MD 侧生命周期

```
首次需要（进入 Folia 模式 / MD 播放页可见）
  → ensureAudioContext()  // 用户手势内 resume
  → createMediaElementSource(audio)  // 全应用只一次
  → analyser
  → 33ms timer（只在 Playing 且 hasClient 时运行）
  → 计算 5 段 + power，post IPC
暂停 / 退出 Folia 模式
  → 停 timer，发一帧 {available:true, paused:true, power:0}
  → 不 close AudioContext（节点不能重建）
```

> `AudioContext` 不要 `close()`：一旦关闭，再对同一个 `<audio>` 调 `createMediaElementSource` 会抛错；保持 context 存活，用 timer 开关控制开销。

**后续 MD 自己的播放页**：直接复用一个 `spectrum-source` 的订阅接口（`subscribe(cb)` 或一个本地 motion signal），不要在 MD 播放页再建第二个 analyser。这样 MD 页面与 Folia 拿到的是同一帧数据，也避免“两个 `createMediaElementSource`”直接抛错。

### 3.3 Folia 侧消费

#### 3.3.1 数据层

在 `services/nowPlayingProvider.ts` 增加：

- 类型 `AudioSpectrumMessage`（`power/bands/spectrum/available/paused/seq/sentAtMs`）
- callback `onAudioSpectrum?: (payload: AudioSpectrumMessage) => void`
- `switch` 里新增 `case 'AudioSpectrum'`，**不做去重**（每帧都要），只做数值 clamp。

`useStagePlaybackController` 在 `NowPlayingProvider` 构造处（`1186-1226`）加：

```ts
onAudioSpectrum: (payload) => {
  nowPlayingSpectrumSignal.write(payload); // 模块级 object，不 setState
}
```

`?melo=player` 已经会 auto `openStagePlayer()`（`1074-1081`），所以回调天然只在 stage 活跃时有用；stage 不活跃时直接丢弃。

#### 3.3.2 视觉层

新增 `melo/spectrumSignal.ts`（零依赖、可被 rAF 直接 import）：

```ts
export const nowPlayingSpectrum = {
  power: 0, bands: [0, 0, 0, 0, 0], spectrum: [] as number[],
  available: false, paused: true, seq: 0, receivedAtMs: 0,
};
```

在 `usePlaybackVisualizerBridge` 的频谱块（`257-300`）改成三段优先级：

```
1) isNowPlayingStageActive && feed.available && !feed.paused
   && Date.now() - feed.receivedAtMs < 500
   → 直接写 feed 的 power/bands；spectrum 转 Uint8Array
2) hasAudibleSignal && analyserRef.current
   → 现有 getByteFrequencyData 逻辑（MD 主播放页 / 正常 Folia）
3) else
   → 现有正弦 breath 兜底
```

注意：

- **不要用 React state 接 30Hz**。`setState` 每帧会触发整棵播放页 re-render，1900×1056 下必卡。用模块级 object + motion values。
- `audioBands.spectrum` 是 `MotionValue<Uint8Array>`；每帧 `new Uint8Array(64)` 即可（30 × 64B = 1.9KB/s），不要复用同一个引用（MotionValue 可能不通知）。
- `usePlaybackVisualizerBridge` 的 rAF 已经在跑（`400+`），频谱读取不需要新开循环。

#### 3.3.3 兜底/降级矩阵

| 场景 | 行为 |
| --- | --- |
| WS 未连接 / `connectionStatus !== 'connected'` | `available=false` → 等 500ms 后回正弦 breath |
| WS 断线重连 | provider 重连后主进程补发最后一帧；Folia 正常续上 |
| 暂停 | 宿主发一帧 `paused=true, power=0, bands=[0..]`；Folia 冻结到 0 或继续 breath（与现有暂停观感一致） |
| 播放中 500ms 无帧 | 视为 stale → 正弦兜底，限频打印一次 warn |
| analyser 不可用（CORS/设备/不支持） | `available=false` → 全程正弦，不报错、不影响播放 |
| Folia 进入后台 / 最小化 | webview 已设 `backgroundThrottling=no`，但 rAF 可能降频；模块信号只保留最新帧，不排队 |
| 多 Folia 页面 | 主进程广播给所有 client，各自消费；MD 只算一次 |

---

## 4. 改动点清单

> 风险等级：低 = 局部、可回退；中 = 影响播放观感/性能；高 = 可能破坏现有播放或输出链路。  
> “重建 Folia” = 是否需要重新 `vite build` 并替换 `mf-desktop/res/folia`。

### 4.1 MeloDock 侧

| 文件 | 改什么 | 风险 | 重建 Folia |
| --- | --- | --- | --- |
| `src/renderer/core/track-player/controller/audio-controller.ts` | 新增 `getElement()`；`setTrackSource` 增加 CORS 安全路由（代理/blob/cache）；`this.audio.crossOrigin` 在 `src` 前设置 | **高** | 否 |
| `src/renderer/core/track-player/index.ts` | 新增 `getAudioElement()` 转发到 controller | 低 | 否 |
| `src/renderer/core/audio/spectrum-source.ts`（新） | 单例 analyser；33ms 采样；5 段 + power；`ensureAttached()` 幂等；`start/stop` | **高**（CORS/输出链路） | 否 |
| `src/renderer/core/folia/spectrum-bridge.ts`（新） | 订阅 spectrum-source；只在 Folia 模式/WS client 存在时 `ipcRenderer.send('@main/folia/spectrum')` | 中 | 否 |
| `src/renderer/core/folia/snapshot-bridge.tsx` | 启动/停止频谱桥（与 Folia 模式生命周期绑定）；不要改 500ms 快照 | 中 | 否 |
| `src/preload/folia.ts` | 新增 `updateSpectrum(payload)` → `ipcRenderer.send` | 低 | 否 |
| `src/types/preload.d.ts` | `@main/folia` 增加 `updateSpectrum` | 低 | 否 |
| `src/main/folia/now-playing.ts` | 新增 `lastSpectrum`、`updateSpectrum()`、`broadcast("AudioSpectrum")`；`handleConnection` 补发 | 低 | 否 |
| `src/main/index.ts` | `setupFoliaIpc` 里挂 `ipcMain.on(FOLIA_IPC_CHANNELS.spectrum)` | 低 | 否 |
| `src/renderer/core/folia/provider-source.ts` | **不要**再在 `resolveAudioSource` 里 `trackPlayer.pause()`；宿主播放页不应返回可播地址 | **高**（共享资料库取址） | 否 |
| `src/shared/media-cache/main/index.ts` / `src/main/index.ts` | `melodock-cache` 加 `corsEnabled: true` + ACAO，或频谱跳过缓存源 | **中/高** | 否 |
| `res/.service/request-forwarder.js` | 已带 ACAO，无需改；确认 `Range` 透传 | 低 | 否 |

### 4.2 Folia 侧

| 文件 | 改什么 | 风险 | 重建 Folia |
| --- | --- | --- | --- |
| `src/App.tsx` | `canRestoreSession`（`964`）在 `melo=player` 下为 false。**先把 `isMeloHostedPlayer` 判据提到 `282` 附近**（现在 1615 才定义，964 直接引用会 TDZ），或直接读 URL | **高**（播放控制/会话恢复） | **是** |
| `src/components/app/playback/bridges/usePlaybackAudioBridge.ts` | 增加 `playbackAudioEnabled`；false 时跳过 `play()`（`333-416`）和 `setupAudioAnalyzer()`（`177-205`）；挂载时清 src | **高** | **是** |
| `src/components/app/playback/useStagePlaybackController.ts` | `NowPlayingProvider` 增加 `onAudioSpectrum`（`1186-1226`）；写 `melo/spectrumSignal`；stage 离开时 reset | 中 | **是** |
| `src/services/nowPlayingProvider.ts` | 新增 `AudioSpectrumMessage` 类型、`onAudioSpectrum` 回调、`case 'AudioSpectrum'`（`355-455` 区域） | 中 | **是** |
| `src/components/app/playback/bridges/usePlaybackVisualizerBridge.ts` | 频谱块（`257-300`）插入 WS 优先分支；保留 analyser 与 breath 兜底 | 中 | **是** |
| `src/melo/spectrumSignal.ts`（新） | 模块级最新帧，零依赖 | 低 | **是** |
| `src/melo/boot.ts` | 可选：`melo=player` 增加 `meloNoAudio` 语义/日志；不需要改 stage 开关 | 低 | **是** |
| `src/services/onlineMusic/melodock/melodockProvider.ts` | **建议不要改**。`playback.getAudioSource`（`161-167`）是资料库播放能力的一部分，改错会让书库卡片误判“不可播” | **高**（`src/services/onlineMusic/**`） | **是** |
| `src/components/app/overlays/buildAppOverlaysModel.ts` | 已把 toggle/seek/prev/next 回传宿主（`290-292/311/350-351`），**不需要改**；若要补 seek latch，改这里或 `useStagePlaybackController` | 中 | **是** |

### 4.3 特别标出：最容易把现有功能弄坏的地方

1. **`Folia/src/services/onlineMusic/**`（尤其 `melodock/melodockProvider.ts`）**  
   `playback.getAudioSource` 不只是一个取址函数，它还参与 provider 能力判断和资料库卡片的播放状态。**不要为了静音去改它**；静音应该在 UI 层的 audio bridge 做，provider 保持原样。

2. **`Folia/src/App.tsx` 的 `canRestoreSession`（`964`）**  
   它控制“启动恢复上一首 / 队列 / autoplay / 窗口 handoff”。条件写错会让**正常桌面模式**也不恢复，或让 `melo=player` 仍恢复。改动必须只对 `melo=player` 生效，并跑桌面模式的启动回归。  
   **TDZ 陷阱**：`isMeloHostedPlayer` 现在在 `1615` 才定义，不能直接在 `964` 用；先在 `282`（`isElectronWindow` 旁）定义，或直接 `new URLSearchParams(window.location.search).get('melo') === 'player'`。

3. **`usePlaybackAudioBridge.ts`**  
   它是 Folia 全局的播放桥（暂停/恢复/automix/ReplayGain/音效/媒体缓存都挂在上面）。加 `playbackAudioEnabled=false` 只能跳过 `play()` 与 analyser，**不要**卸载 `<audio>` 或改 `audioSrc` 的通用逻辑，否则会影响正常 Folia 播放。

4. **`provider-source.ts` 的 `resolveAudioSource`**  
   它现在会 `trackPlayer.pause()`（`189`）。如果 Folia 在 `melo=player` 里仍请求 `audioSource`，MD 会被自己的资料库请求停掉——表现是“Folia 没声，MD 也没声”。这条必须断。

---

## 5. 风险与工期

### 5.1 风险清单

| # | 风险 | 触发条件 | 影响 | 缓解 |
| --- | --- | --- | --- | --- |
| 1 | `createMediaElementSource` 把跨域媒体变静音 | 直链 CDN / 无 ACAO 的 cache / HLS | **全站无声**，且不可回退（节点只能建一次） | 先做同源化；feature flag 默认关；四类源逐一 A/B |
| 2 | Folia 静音没断干净 | 启动恢复、`audioSource`、队列点歌、残留 src | 双声源 / 回声 / MD 被 pause | `canRestoreSession=false` + bridge 硬静音 + 清 src + 断 `audioSource` |
| 3 | 输出设备/音量链路被 WebAudio 接管 | `audio.setSinkId` / `audio.volume` 在 MediaElementSource 下失效 | 用户选的外置声卡/DAC 失效，或音量条异常 | 优先 `AudioContext.setSinkId`；不支持则频谱禁用；音量用 GainNode 兜底 |
| 4 | `createMediaElementSource` 重复创建 | React StrictMode 双执行 / HMR / 多入口 | `InvalidStateError`，频谱初始化失败 | 模块级单例 + `ensureAttached()` + 用 `document`/全局标记兜底 |
| 5 | seek / progress 双向循环 | 本地 seek latch 没做；WS 500ms progress 回写 | 进度条回弹、歌词跳行 | seek 时本地立即 anchor + 1.5s 忽略逆向修正；用 `seq`/目标时间比对 |
| 6 | 30Hz 频谱与 rAF 双写 | 旧 analyser 分支和 WS 分支同时写 motion values | 画面抖动、样式参数被覆盖 | 单一 writer：WS 优先时跳过 analyser/breath；用一个 `feed.available` 判定 |
| 7 | 30Hz IPC/WS CPU/GC | 每帧新建大对象、JSON 序列化 1024 bin | 播放页掉帧 | 只发 5 段 + 64 bin；Uint8Array 预分配；不塞 500ms 快照 |
| 8 | Monet 等样式依赖 1024 bin | 只发 64 bin | 细谱样式视觉变粗 | 默认 64 bin；Monet 需要时升到 256 bin；不要发 1024 |
| 9 | 循环/播完由 Folia 本地处理 | `hasReachedEnd` 分支（`340-361`）仍执行 | 宿主 repeat=all 时 Folia 本地暂停/重播，状态打架 | `MELO_HOSTED_PLAYER` 下跳过本地 end-of-track，交给宿主 |
| 10 | 打包态与开发态差异 | `res/folia` 旧 bundle / Service Worker / 自定义协议 | 改了看不到 / 协议 CORS 行为不同 | 重建并替换 `res/folia`；启动清 SW；打包态单独验 cache 源 |
| 11 | Folia 资源重建遗漏 | 只改 src 不 build | 真机仍是旧画面 | 每次 Folia 改动都跑 `vite build` + 替换 `res/folia` |
| 12 | 长稳/内存 | AudioContext 常驻、30Hz 定时器未停 | 长时间 Folia 模式内存/CPU 缓慢上升 | 退出模式停 timer；不 close context；每 30min 长稳观察 |

### 5.2 最危险的 3 个（再强调）

1. **风险 1：全站静音。** 这是唯一“一出手就把产品弄哑”的风险，必须先做同源化验证，再默认开启频谱。
2. **风险 2：Folia 没断干净。** 用户听到的“Folia 自己发声”本质是启动恢复/`audioSource` 的竞态；只改 `setAudioSrc(null)` 不够，必须断自动播放 + 硬静音 + 清残留 src。
3. **风险 3：输出设备/音量被接管。** 频谱是“锦上添花”，输出设备是“能不能听”。`setSinkId` 回归必须和频谱同一天验收，不能留到后面。

### 5.3 工期估计（人天）

| 步骤 | 内容 | 估时 | 独立验收标准 |
| --- | --- | --- | --- |
| **S1 静音闭环** | `melo=player` 下禁会话恢复 autoplay；audio bridge 硬静音；清残留 src；断 `audioSource` 的 pause 副作用 | 1.0 | 进入/退出 Folia 播放页，Folia 的 `<audio>` 始终 paused/无 src；MD 声音不被 Folia 暂停；进度/seek/上下一首正常 |
| **S2 同源化 + analyser 探针** | getter；CORS 路由（代理/blob/cache ACAO）；单例 analyser；四类源 A/B（wy/tx/本地缓存/blob） | 1.5 | 四类源都能听到声音且 analyser 非零；`setSinkId`/音量/切歌无回归；HLS 明确跳过 |
| **S3 WS 30Hz 通道** | 独立 IPC；`AudioSpectrum` 广播；`handleConnection` 补发；暂停零帧；无 client 停 timer | 1.0 | 抓 WS 帧：30±2Hz，单帧 ≤ 600B（64 bin），无 Folia 页面时 MD 定时器停止；断线重连补发 |
| **S4 Folia 消费 + 视觉** | provider 回调；`melo/spectrumSignal`；visualizer 三分支；断线/暂停兜底 | 1.5 | 5 种以上样式随鼓点响应；断 WS 500ms 后回正弦；无每帧 React re-render；17 样式/6 背景不崩 |
| **S5 端到端回归** | seek/循环/暂停/上下一首；1900×1056 CPU；全屏/壁纸；长稳 | 1.0 | 验收清单全过；CPU 增量 < 3%；30min 无内存明显上涨 |

**合计：5.0 人天（顺利）～ 6.5 人天（含 CORS/设备返工）。**  
如果 S2 发现直链/CDN 无法同源化，需额外 1–2 天做“全量音频代理”或接受“频谱只覆盖代理/blob 源”的降级方案。

---

## 6. 验收清单（建议直接拿去测）

- [ ] `?melo=player` 启动 10 次，Folia 从未发出声音（含上一首恢复、切歌、队列点歌、书库点歌）。
- [ ] Folia 播放页的收起态胶囊、展开控制栏、右下侧边面板、歌词样式切换、窗口按钮全部仍可用。
- [ ] Folia 点播放/暂停/上一首/下一首/seek，MD 的实际播放器跟随；Folia 进度条不回弹。
- [ ] MD 正常播放页/刷歌页/其它窗口的声音、音量、输出设备切换不受影响。
- [ ] 频谱在 wy / tx / 本地缓存 / 本地导入 四类源上都有响应；HLS 源明确走正弦兜底。
- [ ] 断 WS（关掉 Folia 或杀服务）后 500ms 内回正弦；重连后恢复频谱。
- [ ] 暂停时频谱冻结/归零，不继续跳；恢复播放后 1 帧内恢复。
- [ ] 1900×1056 webview 下 30Hz 频谱 CPU 增量 < 3%；长时间 30min 无持续上涨。
- [ ] 打包态（`res/folia` 替换后）与开发态表现一致，无旧 Service Worker 缓存。

---

## 7. 附：关键文件/行号索引

### Folia

| 主题 | 文件:行 |
| --- | --- |
| `?melo=player` 主 App 分支 | `src/bootstrap.tsx:56-82` |
| player 表面开关 | `src/melo/boot.ts:70-79`、`117` |
| 自动进 stage | `src/components/app/playback/useStagePlaybackController.ts:1074-1081` |
| now-playing 装载置空 audioSrc | 同上 `765-818`（`818`） |
| 清主上下文只 pause | 同上 `352-355` |
| NowPlayingProvider 构造 | 同上 `1186-1226` |
| now-playing 时钟分支 | `src/components/app/playback/bridges/usePlaybackVisualizerBridge.ts:340-361` |
| 频谱计算 | 同上 `257-290` |
| 正弦兜底 | 同上 `291-300` |
| audio bridge 播放 | `src/components/app/playback/bridges/usePlaybackAudioBridge.ts:333-416` |
| analyser 参数 | 同上 `177-205`（`191-193`） |
| 启动恢复 autoplay | `src/components/app/playback/restore/useSessionRestoreController.ts:175-186` |
| 宿主控制回传 | `src/components/app/overlays/buildAppOverlaysModel.ts:29-30/290-292/311/350-351` |
| OBS 根 | `src/components/obs/ObsNowPlayingSourceApp.tsx:68`；`ObsWebSourceApp.tsx:244/262/297/300` |
| WS 协议解析 | `src/services/nowPlayingProvider.ts:355-455` |
| provider 取址 | `src/services/onlineMusic/melodock/melodockProvider.ts:161-167` |

### MeloDock

| 主题 | 文件:行 |
| --- | --- |
| audio 元素创建 / 全局引用 | `src/renderer/core/track-player/controller/audio-controller.ts:43/94` |
| 播放/暂停/换源/音量/设备 | 同上 `121-129/187-274/277/155-156` |
| TrackPlayer 单例 | `src/renderer/core/track-player/index.ts:1462` |
| 500ms 快照 | `src/renderer/core/folia/snapshot-bridge.tsx:48/130-138` |
| WS 推送与补发 | `src/main/folia/now-playing.ts:339-365/948-956/984-998` |
| IPC 注册 | `src/main/index.ts:1020-1025` |
| Folia audioSource 暂停 MD | `src/renderer/core/folia/provider-source.ts:180-192` |
| 宿主命令落地 | `src/renderer/core/folia/library-snapshot.ts:354-408` |
| player URL | `src/renderer/core/folia/use-folia-stage.ts:200-201` |
| 代理 CORS | `res/.service/request-forwarder.js:81-82` |
| 自定义协议特权 | `src/main/index.ts:172-181` |
| 缓存协议处理器 | `src/shared/media-cache/main/index.ts:579` |
| 应用内 Folia 判据 | `src/renderer/core/folia/mode.ts`、`foliaActiveStore` |

---

**最终建议**：先做 S1（静音闭环），把“Folia 一个音符都不发”变成可验收事实；再开 S2 的 CORS/analyser 探针，确认不会把 MD 弄哑；频谱通道（S3/S4）在 S2 通过前不要默认开启。这样即使方案 B 因为 CORS 卡住，产品也停在“Folia 只画 + 正弦兜底”的可用状态，而不是“全站静音”。
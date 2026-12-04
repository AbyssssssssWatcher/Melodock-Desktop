# 本地歌曲没有歌词 —— 根因调研与三档方案

> 只读调研，本轮**未改任何代码、未构建、未重启**。
> 调研时间：2026-11-20；代码基线：当前工作区（含 R4a 之后的全部改动）。
> 证据来源：静态代码 + 一次只读运行时探针（CDP `Runtime.evaluate`，仅读 IndexedDB，未触发播放）。

---

## 结论先行

**断在「播放时的歌词取数入口」这一环，不在「有没有带歌词的文件」，也不在「能不能在线搜索」。**

`track-player.fetchCurrentLyric` 里有一条「取址还没完成就先等一等」的守卫：

```ts
// src/renderer/core/track-player/index.ts:1208
if (!actualSource.fromResolveMeta && !isBuiltinLyricPlatform(currentMusic.platform)) {
    // 「歌词等待取址完成（当前只有源平台，没有内置歌词接口）」
    this.setCurrentLyric({});
    return;
}
```

本地歌的平台名是 `本地`（`src/common/constant.ts:18`），它**永远不满足** `isBuiltinLyricPlatform`
（只有 `wy` / `tx`），而本地歌的「实际播放来源」又**永远不会**带上 `fromResolveMeta`
（本地分支在 `src/renderer/core/media-source/index.ts:479-482` 里 `deps.meta.clear()` 之后直接返回）。

于是本地歌在取词的第一步就 `return` 了：

- ❌ 读不到 ID3 内嵌歌词（虽然扫描器**已经读进了** `musicItem.rawLrc`）
- ❌ 读不到同名 `.lrc`（虽然 `plugin-methods.getLyric` **已经实现了**这段逻辑）
- ❌ 不做在线匹配（虽然跨平台搜索 `searchSongIdOnPlatform` **已经存在**）
- ❌ 连「关联歌词 / 手动绑定」也进不去（插件兜底在被 `return` 之后的第 1293 行）

一句话：**能力全都有，唯独本地歌走不到那条路上。** `.mdc` 缓存与「MD 下载的标准格式文件」都在
本地音乐库里以 `platform = 本地` 的身份出现，因此同罪。

---

## A. MD 现状（逐项证据）

### A0. 总览：一条时间线

```
播放本地歌
  └─ setCurrentMusic(item)                      index.ts:1418
       ├─ fetchCurrentLyric()                   index.ts:1426 → 1113
       │    ├─ 命中预加载缓存？                  index.ts:1141-1170   ← 只有「预加载过」才会命中
       │    ├─ buildLyricAttemptPlan({platform:"本地"})  lyric-source.ts:124 → [{wy},{tx}]（只搜索）
       │    ├─ pickActualSongSource()           actual-source.ts:57 → {platform:"本地", fromResolveMeta:false}
       │    ├─ ★ 守卫：!fromResolveMeta && !isBuiltinLyricPlatform("本地") → setCurrentLyric({}) + return
       │    │                                    index.ts:1208-1217   ★★ 本地歌断在这里 ★★
       │    ├─ （不可达）逐平台尝试 / 跨平台搜索  index.ts:1240-1290
       │    └─ （不可达）插件兜底 getLyric       index.ts:1293-1309
       └─ fetchMediaSource(item)                 index.ts:1410 → media-source/index.ts:479 本地分支 clear meta
```

### A1. 歌词链路入口：播歌时怎么取词

| 环节 | 位置 | 说明 |
| --- | --- | --- |
| 切歌触发 | `track-player/index.ts:1418-1427` | `setCurrentMusic` 里 `MusicChanged` + `fetchCurrentLyric()` + `setCurrentLyric(null)` |
| 启动恢复 | `track-player/index.ts:556` | `setup()` 末尾再拉一次 |
| 主流程 | `track-player/index.ts:1113-1355` | 预加载缓存 → 直接来源 → 跨平台搜索 → 插件 |
| 计划生成 | `track-player/lyric-source.ts:124-145` | `buildLyricAttemptPlan`；`87-111` 是 `buildDirectLyricTargets` |
| 直接来源 | `lyric-source.ts:97` | **非 wy/tx 的 id 会被直接丢弃**（`!isBuiltinLyricPlatform` → return），本地 id 在这里就被扔了 |
| 跨平台搜索 | `lyric-source.ts:132-138` | 非汽水歌固定追加 `wy → tx` 两个「无 id、需要搜索」的尝试 |
| 取歌 | `index.ts:994-1015` | `PlatformAdapter.getLyric(platform, id)`，空结果视为失败继续下一个 |
| 内置实现 | `shared/platform-adapter/main/lyric.ts:711-719` | **只有 `wy` / `tx`**，其它平台 `return buildLyricResult(platform, "", ...)` |
| 预加载 | `index.ts:1029-1111` + `media-source/preloader.ts:165-172` | 队列里后 2 首预取，**只走内置平台 + 跨平台搜索，不走插件** |

> 注意：`preloadLyric` 用的 `resolveBuiltinLyricForSong`（`index.ts:1077-1111`）**没有那条守卫**。
> 它拿 `songPlatform = "本地"` 去 `buildLyricAttemptPlan` → `[{wy},{tx}]` → 按歌名/歌手在线搜索。
> 也就是说：**同一首本地歌，作为「下一首」被预加载时可能搜到词，直接点开却没有**（命中预加载缓存时才生效，
> `index.ts:1141-1170` 在守卫之前）。这是当前实现里最容易被误判成「时好时坏」的地方。

### A2. 本地歌走哪条支线？——**没有支线，直接掉进守卫**

- **取址侧**与本地相关的专用判断只有这两组：
  - `media-source/index.ts:211-212`（`isLocalPlatform` 定义）、`479-482`（取址本地分支，`deps.meta.clear()`）
  - `track-player/index.ts:338-363`（本地歌播放失败的提示，与歌词无关）
- 歌词链路里**没有任何**「本地」判断。它先被当成「一个没有内置歌词的平台」（事实成立），
  再被 `1208` 那条守卫当成「等取址的汽水/酷狗类歌」（事实不成立）→ 提前放弃。
- 补充：即便绕过守卫、直接调 `PlatformAdapter.getLyric("本地", id)`，也会返回空
  （`lyric.ts:718`），所以修法不能只删守卫，必须给本地歌接一条**独立支线**。

### A3. 读不读 ID3 内嵌歌词（`USLT` / `SYLT`）？——**扫描时读了，播放时不看**

**扫描侧：已经读了，而且字段是齐的。**

| 位置 | 行为 |
| --- | --- |
| `src/common/file-util.ts:56` | `parseFile(filePath)`（**music-metadata 8.3.0**，项目自带依赖） |
| `file-util.ts:103-107` | GB2312 歌词转码也做了 |
| `file-util.ts:120` | `const rawLrc = common.lyrics?.join("")` → 写进 `rawLrc`（`:133`） |
| `file-util.ts:34-46, 133` | 另读 `${file}.melodock.json` sidecar，`rawLrc` 也回填 |

`music-metadata@8.3.0` 的字段映射（已核对 `node_modules`）：

| 容器 | 帧/字段 | 映射到 | 位置 |
| --- | --- | --- | --- |
| MP3 (ID3v2.3/2.4) | `USLT`（非同步） | `common.lyrics` | `lib/id3v2/ID3v24TagMapper.js:23`、`:187-189` |
| MP3 (ID3v2.3/2.4) | `SYLT`（同步） | `common.lyrics` | `lib/id3v2/ID3v24TagMapper.js:98`、`lib/id3v2/FrameParser.js:170-183` |
| FLAC/OGG | `LYRICS` (Vorbis) | `common.lyrics` | `lib/ogg/vorbis/VorbisTagMapper.js:26` |
| MP4/M4A | `©lyr` | `common.lyrics` | `lib/mp4/MP4TagMapper.js:22` |
| APE | `Lyrics` | `common.lyrics` | `lib/apev2/APEv2TagMapper.js:23` |

**两个必须知道的技术细节（会直接影响档 1 的验收观感）：**

1. **`SYLT` 的时间戳被 music-metadata 丢掉了**：`FrameParser.js:178-182` 每行取完文本后
   `offset += 5`（跳过 1 字节分隔 + 4 字节 timestamp），只 push 纯文本行。→ 读出来的是「无时间轴多行歌词」。
2. **`join("")` 会把 SYLT 的多行拼成一行**（`file-util.ts:120`）：`common.lyrics` 对 SYLT 是
   `string[]`（每行一项），`join("")` 没有分隔符 → 变成一串粘在一起的乱码。`USLT` 只有一项，不受影响。
   **这是一处确定的自伤 bug，跟守卫无关。**

**播放侧：完全没读。**

`musicItem.rawLrc` 在全仓（`src/`）只有两处消费，都在**主进程插件层**：

- `src/shared/plugin-manager/main/plugin-methods.ts:119-128`（有 `rawLrc` 就直接返回）
- `src/shared/plugin-manager/main/internal-plugins/local-plugin.ts:15-19`（`return { rawLrc: musicItem.rawLrc }`）

而它们只在 `index.ts:1293-1309` 的「插件兜底」里被调用 —— 本地歌走不到（A2）。
`renderer/` 下没有任何代码读 `currentMusic.rawLrc` 去显示。

**真机数据（只读探针，见「证据」）：本地库 15 条，`rawLrc` 非空 = 0 条。**

### A4. 读不读同名 `.lrc` / `lyrics/` 目录？——**同名 `.lrc` 已实现但不可达；`lyrics/` 目录完全没做**

已实现的同名旁车读取（`src/shared/plugin-manager/main/plugin-methods.ts:129-163`）：

```ts
const localPath = getInternalData(musicItem, "downloadData")?.path || musicItem.$$localPath;
const fileName = path.parse(localPath).name;
const exts = [".lrc", ".LRC", ".txt"];           // 同目录、同主名
// 命中后还会顺手读 `${fileName}-tr.lrc` 当翻译行（:136-152）
```

- 触发条件：走插件 `getLyric`（也就是 `index.ts:1293` 之后），本地歌不可达。
- `$$localPath` 是有的（扫描器写：`src/webworkers/local-file-watcher.ts:91`、`:64`）。
- 统一 `lyrics/` 目录（`artist/album/title.lrc`）**全仓没有任何实现**。
- `.mdc` 的特殊性：文件名是 `wy_29764473_super.mdc`（`cache-key.ts:14-21`），用户即使放同名 `.lrc`
  也几乎不可能对得上；且由于不可达，现在放不放都一样。

### A5. 在线匹配？——**有，而且写得挺讲究；但本地歌被那条守卫挡死**

- 匹配器：`src/renderer/core/media-source/social-search.ts:166-182` `searchSongIdOnPlatform`
  （歌名归一化全等 + 歌手命中 + 时长接近，`song-social.ts` 的 `pickSongMatch`）
- 节流：同文件 `:34-36`（1.5s 最小间隔、8s 过期、**按平台** 60s 冷却）、串行队列
- 调用点：`track-player/index.ts:1247-1256`（播放）、`:1090-1099`（预加载）
- 对本地歌是否禁用：**是，但方式是「意外」而不是「故意」** —— `index.ts:1208` 的守卫把本地歌当成
  「取址未完成」，直接 `return`，一行搜索都不会发。
  （如果是故意禁止，注释里应该写「本地歌不做在线匹配」，但注释写的是「汽水 / 酷狗…先等取址」。）

### A6. `.mdc` 缓存：保留原文件 ID3 了吗？还是只留音频流？

**字节层面：原样保留（没有剥元数据）；读取层面：只解析 4 个字段，歌词帧没人看。**

| 事实 | 位置 |
| --- | --- |
| 文件结构 = 16 字节魔数 `MELODOCKCACHEv1\0` + **原样 HTTP 响应字节**（边下边写，不转码、不重封装） | `shared/media-cache/main/index.ts:36`、`504-549` |
| 因此源文件里若带 ID3/Vorbis/MP4 标签，**字节都在** | 同上（纯 pipe） |
| 但元数据只取 `title / artist / album / duration` | `media-cache/main/index.ts:81-90`（`ICacheAudioMeta`）、`:757-771`（构造 meta） |
| **`common.lyrics` 被丢弃** —— 注释还明确写了「封面不走这里（实测 24 个缓存 0 封面）」，没提歌词 | `:699-711` |
| 缓存键保留**来源平台 + songId**：`${platform}:${songId}:${quality}`，并被写进本地条目 `$$cacheKey` | `media-cache/main/index.ts:399-401`、`local-music/index.ts:317-322` |
| 可反解：`splitCacheKey("wy:29764473:super") → ["wy","29764473"]` | `local-music/cache-key.ts:51-64` |

**这条最重要：`.mdc` 条目其实「知道自己原来是谁」**（`$$cacheKey` 里有原平台原 id），
所以 `.mdc` 歌的歌词完全可以**零搜索直取**（`wy` 的 id 现成）—— 现在没利用。

**下载的「标准格式」文件：**

- 下载器写 sidecar `${file}.melodock.json`，里面**有** `rawLrc`、**也有** `platform` / `id`
  （`downloader/index.ts:433-447`）
- 但扫描器回读时只用 `title/artist/album/artwork/duration/rawLrc`，**`platform` / `id` 读进来后被丢掉**
  （`file-util.ts:16-25` 的 interface 有这两个字段，`110-134` 没用它们）
- 而下载时 `musicItem.rawLrc` 通常本来就是空的（歌单条目没有歌词字段，歌词是播放时才拉的）
  → sidecar 里 `rawLrc` 基本恒为空 → 下载文件天然无内嵌词
- 另：下载目录会被自动纳入本地库监听（`local-music/index.ts:96-126`），所以下载的歌在「本地音乐」里
  是 `platform = 本地` 的独立条目；`dropCacheDuplicates` 只丢 `.mdc` 重复项（`cache-key.ts:119`）

### A7. 顺带发现的另外 6 处「有零件没接线 / 接错」

| # | 问题 | 位置 | 影响 |
| --- | --- | --- | --- |
| 1 | `common.lyrics?.join("")` 缺换行符 | `file-util.ts:120` | SYLT 多行歌词被拼成一行乱码 |
| 2 | `SYLT` 解析丢弃时间戳 | `music-metadata/lib/id3v2/FrameParser.js:178-182` | 即使读进来也只能「整段静态显示」，无法逐行滚动（需要自己补解析或接受静态） |
| 3 | 手动「搜索歌词/关联歌词」只搜 **legacy MF 歌词插件**，落雪音源不参与 | `Modal/templates/SearchLyric/hooks/useSearchLyric.ts:33`（`getSearchablePlugins("lyric")`） | 没装老插件时，UI 上「搜索歌词」点了等于空操作 |
| 4 | 关联关系只写 `musicStore`（按 `platform:id`），本地歌在 `localMusicStore` | `core/link-lyric/index.ts:36-46, 71-102` | 本地歌就算绑了也存不住；且守卫让绑定不生效 |
| 5 | `lx-runtime` 已暴露 `getLyric`（落雪脚本的歌词能力），`track-player` **从不调用** | `shared/lx-runtime/renderer.ts:112,221-223`；`main/ipc.ts:97` | 一条现成可用的补充来源被闲置（脚本实现率低，只能当兜底） |
| 6 | 歌词缓存只有内存 Map，30 分钟 TTL，不落盘 | `track-player/index.ts:248`（`lyricSourceCache`） | 断网重启后在线歌词全丢，本地歌更不可能有 |

---

## B. 行业成熟做法（各 1~2 句 + 代表软件）

### B1. 内嵌歌词（ID3 `USLT`/`SYLT`、Vorbis `LYRICS`、MP4 `©lyr`）

把歌词写进音频文件本身，随文件走、断网也有、拷贝不丢。
**Apple Music / iTunes**（M4A 的 `©lyr`，同步歌词靠 Apple 自己的逐字格式）、
**MusicBee**（默认「embed lyrics in the music file」，MP3 还能把 `USLT` / `SYLT` 分开存）是代表。
坑点与我们相同：**`USLT` 是非同步的**，只有 `SYLT` 才有时间轴；`SYLT` 的解析各家都要自己做，
否则只能「一屏静态文本」。

### B2. 同名旁车文件（`song.lrc` / `song.zh.lrc`）

音频旁边放同名 `.lrc`（同步）或 `.txt`（非同步），**只按文件名匹配**、不看标签。
**foobar2000**（Lyric Show Panel 3 / `foo_uie_lyrics3` 按文件名找本地 lrc）、
**MusicBee**（「save as an external file」：`song.lrc` / `song.txt`）、
**Navidrome**（`ND_LYRICSPRIORITY` 默认 `.lrc,.txt,embedded`，后端扫描时读同目录同名文件）都是这套。
注意 Navidrome 的教训：**后端读到了 ≠ 前端会显示** —— 它的 Web UI 至今只显示内嵌歌词，
外挂 `.lrc` 只有 Subsonic 客户端（Feishin / Supersonic）能看到。MD 修的时候别重复这个坑
（我们的 UI 与解析器是同一条链路，这点反而简单）。

### B3. 统一 `lyrics/` 目录（按 `artist/album/title.lrc`）

把歌词集中托管，便于批量抓取、备份、手动整理，也避免污染音乐目录。
**Plex**（`Lyrics/` 与媒体同级、按曲名）、**Navidrome + LRCLIB 生态**（`LRCGET` 整库抓取后导出到
音乐目录同名 `.lrc`）是常见组合。代价是「文件名规范」变成硬约束：一次改名就得同步两份。
现实里多数播放器把它当**第二优先级**（先同名、再目录），而不是唯一来源。

### B4. 在线匹配 + 本地缓存（按元数据搜索，命中落盘，下次离线可用）

用「歌名 + 歌手 + 专辑 + 时长」去歌词库精确匹配，命中后**写回本地**（内嵌或旁车），
下次完全离线。**MusicBee**（Tags(2) → auto-retrieve missing lyrics，可选「save without prompt」，provider 可排序）、
**foobar2000 + LyricsReloaded / Minilyrics**（批量抓取并 embed）、国内播放器（网易云/QQ 都是
「在线歌词 + 本地缓存文件」）都是这套。
开放数据源的代表是 **LRCLIB**（`GET https://lrclib.net/api/get?artist_name=&track_name=&album_name=&duration=`，
无鉴权、CORS 开放、`duration` 差 ±2s 内才给、返回 `syncedLyrics` / `plainLyrics`），
Navidrome 前端与 MusicBee 的 LRCLIBee 插件都在用。

### B5. 手动绑定（用户指定 lrc 文件）

自动匹配全军覆没时的兜底：让用户挑一个 `.lrc`，把「歌曲 ↔ 歌词文件」的关联存进库。
**foobar2000**（关联本地歌词文件）、**MusicBee**（Tag Editor 的 Lyrics 页粘贴/另存）、
**Plex**（手动上传歌词）都有。关键是**关联要持久化到歌曲档案里**，不能只存在内存。

### B6. 多语言 / 翻译行

两种主流做法：

1. **双语 LRC 单文件**：同一时间戳两行（原文 / 译文），播放器按「同 time 的第二行」识别为翻译
   —— 网易云、QQ 的接口就是这么给的，MD 的 `LyricParser` 也已经是「主歌词 + `translation` 双轨对齐」
   （`renderer/utils/lyric-parser.ts:60-77`），天然支持。
2. **双文件**：`song.lrc` + `song.tr.lrc`（或 `song.zh.lrc`），按语言后缀配对。
   MD 的插件层**已经按 `-tr` 后缀配对**（`plugin-methods.ts:136-152`），只是这条路走不到。

---

## C. 三档方案

> 每档都给：改哪些文件 / 工作量 / 风险 / 验收方式。
> 工作量按「一个熟悉该模块的工程师、含单测、不含真机回归」估。

### 档 1（低成本，先做）：把「已经有的」接上 —— 内嵌歌词 + 同名 `.lrc`

**目标**：本地歌（含下载的标准格式文件）**不发任何网络请求**就能出词。

**做法**：给本地平台一条独立支线，顺序固定为
`本地旁车 .lrc/.txt（含 -tr） → 内嵌 rawLrc → 交给原来的在线计划`：

1. `src/renderer/core/track-player/index.ts`
   - 把 `1208` 的守卫换成**纯函数判定**：`shouldWaitForResolve({ songPlatform, fromResolveMeta })`
     （只有汽水 / 未知外平台才等；`本地` 不等）。
   - 新增 `resolveLocalLyric(item)`：先 `PluginManager.callPluginDelegateMethod(item, "getLyric", item)`
     （它内部已实现 `rawLrc` + 同名 lrc + `-tr` 翻译），拿不到再 `setCurrentLyric({})`。
   - `preloadLyric` 对本地歌同样先走这条支线（避免「下一首有词、点开没词」的不一致）。
2. `src/renderer/core/track-player/lyric-source.ts`
   - 新增纯函数 `shouldWaitForResolve()` + 单测（可测、无 React/网络）。
3. `src/common/file-util.ts:120`
   - `common.lyrics?.join("")` → `join("\n")`（修 SYLT 粘连）。
4. （建议同时）`renderer/utils/lyric-parser.ts` 与歌词 UI：**无时间戳歌词按「静态文本」模式渲染**
   （只显示、不跟随高亮），否则所有行 `time=0` 会堆在一起（`lyric-parser.ts:246-252` 的兜底就是全 0）。

**工作量**：0.5~1 人天（改动很小，主要是单测 + 真机核对 SYLT 观感）。

**风险**：低。
- 只新增本地分支，不动在线链路；
- 主要风险是「用户期望逐字/逐行滚动，但内嵌 `SYLT` 被 music-metadata 剥了时间戳」→ 会变成静态整段。
  这是**预期内的降级**，验收时要说清楚；要逐行滚动需要档 3 里自己解析 SYLT（见下）。

**验收**：
- 建 3 个测试文件放本地目录：①带 `USLT` 的 mp3；②无标签但同目录有 `xxx.lrc`；③同目录有 `xxx-tr.lrc`。
  播 → **立即出词**，②的翻译行能被「显示翻译」开关切出来。
- 同名 `.lrc` 优先于内嵌（与 Navidrome 的 `.lrc,.txt,embedded` 默认口径一致）。
- 单测：`shouldWaitForResolve`（本地=false / 汽水=true）；`parseLocalMusicItem` 对多行 `lyrics` 用 `\n` 拼接。
- 回归：汽水 / 酷狗歌仍然「先等取址再取词」（不能因为放宽守卫把 405 打出来）。

### 档 2（在线匹配）：本地歌也走在线计划，命中后落盘成旁车

**目标**：用户真实的一堆「裸文件」（无内嵌、无 lrc）也能出词，且**只联网一次**。

**做法**：

1. `src/renderer/core/track-player/index.ts`
   - 本地支线在档 1 拿不到之后，**复用** `buildLyricAttemptPlan`，但优先给「现成的原平台 id」：
     - `.mdc`：从 `$$cacheKey` 反解（`splitCacheKey`），得到 `wy:<songId>` → **零搜索直取**
     - 下载文件：从 sidecar 的 `platform` / `id`（需先修 A6，见下）
     - 都没有：按歌名/歌手/时长跨平台搜索（现有 `searchSongIdOnPlatform`）
   - **不要另造节流**：全部走 `social-search.ts`（1.5s 串行 + 按平台 60s 冷却），否则 wy 405 会连环。
2. `src/renderer/core/local-music/index.ts`
   - `enrichCacheMusicItems` 已经把 `$$cacheKey` 写进条目（`:317-322`）→ 顺手派生成
     `$$originPlatform` / `$$originId`，供歌词与其它宿主功能复用（别在歌词里重复解析）。
   - `enrichWithDownloadedMeta`（`:367-423`）在精确路径命中时，把 `meta.platform` / `meta.id`
     一并写回条目（现在是丢掉的）。
3. `src/common/file-util.ts`
   - sidecar 的 `platform` / `id` 回读（`ILocalMetaSidecar` 已有字段，直接用）。
4. 新增主进程能力（`src/main/...` + preload + types，与现有 `fsUtil` 同层）：
   - `writeLyricSidecar({ localPath, lrc, translation? })` → 写 `<name>.lrc` / `<name>-tr.lrc`；
   - 用户目录只读时降级写到 `userData/lyrics-cache/<md5>.lrc`（**不要静默失败**，至少记日志）。
5. （可选，强烈建议）加 **LRCLIB** 作为第二在线来源：无鉴权、CORS 开放、`duration` ±2s 精确匹配，
   非常适合本地文件（本地文件时长准确，误配率比「搜索歌名」低得多）。
   建议顺序：`原平台直取（wy/tx） → 跨平台搜索（wy/tx） → LRCLIB`。

**工作量**：1.5~2.5 人天（含写盘 IPC、来源还原、单测）。

**风险**：中。
- **搜索配额**：wy 搜索 405 是既有隐患（`social-search.ts` 注释里写着实测过）。本地歌一旦批量播放，
  每首都要搜 → 必须靠节流 + 冷却 + 「命中就落盘」把重复搜索消掉。
- **误匹配**：同名不同曲。必须坚持「歌名归一化全等 + 歌手命中 + 时长接近（±2s）」，禁止只按标题匹配。
- **写盘位置**：只读目录 / 外置盘拔掉 / OneDrive 同步会锁文件 → 需要失败降级路径。
- **落盘后失效**：用户删了 lrc、改名，`$$localPath` 变了 → 关联全丢（档 3 的「重新扫描」要能兜住）。

**验收**：
- 一个纯裸 mp3（无标签无 lrc）→ 播 → 2 秒内出词；同目录出现 `<name>.lrc`；
- 断网 + 重启 → 同一首**仍然出词**（证明落盘生效）；
- `.mdc` 歌：日志里能看到「origin 直取 `wy:<id>`」而不是「搜索」（证明没浪费配额）；
- 抽 20 首人工核对是否对错曲（尤其同名曲、Live 版、remix）；
- 连续快速切 10 首本地歌 → 不出现 405 限流日志风暴。

### 档 3（完整）：`lyrics/` 目录规范 + 手动绑定 + 双语

**做法**：

1. **目录规范**（新增，读取顺序固定）：
   `同名 .lrc` → `<musicDir>/lyrics/<artist>/<album>/<title>.lrc` → `内嵌` → `在线`
   - 目录索引在本地库扫描时一次建好（别每次播放去 `stat`），watcher 的 `add/unlink` 里同步增量。
2. **手动绑定**：
   - 新增「关联本地歌词文件」入口（播放页歌词右键菜单，紧挨现有「搜索歌词」）；
   - 关联关系**存 `localMusicStore`**（按 `platform+id`），不要复用 `link-lyric` 的 `musicStore`
     （本地歌不在那张表里，这是 A7 #4）；
   - 「取消关联」与「重新关联」都要有。
3. **双语**：
   - 支持 `song.lrc` + `song.<lang>.lrc`（如 `.zh` / `.tr`）配对，走 `LyricParser` 现有 `translation` 双轨；
   - 单文件双语（同时间戳两行）继续按现有逻辑处理（`lyric-parser.ts:60-77`）。
4. **（可选）`SYLT` 自己解析**：要「内嵌也逐行滚动」，就得绕过 music-metadata 的 `common.lyrics`，
   在主进程按 `SYLT` 帧结构自行取值（编码 1B + 语言 3B + 格式 1B + 内容类型 1B + 描述 + (文本+\0+时间戳)*）。
   成本约 +0.5 天，收益是「内嵌同步歌词」体验与平台歌词一致。
5. 设置项：`本地歌词优先级`（同名 / 目录 / 内嵌）、`是否自动在线补词并落盘`、
   「重新扫描全部本地歌词」按钮。

**工作量**：3~5 人天（含 SYLT 自解析则 +0.5）。

**风险**：中高。
- 目录规范与用户既有习惯冲突（有人把 lrc 放在 `Lyrics/`、有人按 `歌手 - 歌名.lrc`），
  所以必须是**第二优先级**，不能取代同名匹配；
- 扫描性能：几万文件一次建索引要限并发（项目里 `mapWithConcurrency` 已有先例，`local-music/index.ts:226-243`）；
- 关联关系与文件改名不同步 → 需要「关联失效时提示并允许重绑」。

**验收**：
- 三种来源各放一份（同名 / `lyrics/` 规范 / 内嵌）→ 优先级可预测且可在设置里改；
- 手动绑定后重启仍在，删掉 lrc 后提示「歌词文件已失效」；
- 双语：能显示翻译且与主行时间对齐；
- 「重新扫描」1 万文件 < 3 秒且不卡 UI。

### 建议顺序：**档 1 → 档 2 → 档 3**

理由（按「收益 / 成本」排序，不是按完整度排）：

1. **档 1 是纯接线**：能力全在仓库里（`rawLrc` 已读、同名 lrc 已实现、翻译已配对），
   只是被一条守卫挡住。半天到一天就能让「有内嵌词/有 lrc 的用户」立刻有词，风险几乎为零。
2. **档 2 才是解决大多数人的问题**：用户的「裸文件」占多数（真机 15 条本地条目里 `rawLrc` 为 0 条），
   必须靠在线匹配；而 `.mdc` 已有 `$$cacheKey`、下载文件 sidecar 已有 `platform/id`，
   能**零搜索直取**，成本比想象中低。但它引入网络与写盘，必须排在档 1 的「本地读取抽象」之后，
   否则会写两套读取逻辑。
3. **档 3 是锦上添花**，且依赖前两档的「来源优先级」抽象先定型；先做会把接口改两遍。
   其中「手动绑定」可以在档 2 末期顺手做（它是档 2 误匹配的唯一兜底），「目录规范 + SYLT 自解析」最后。

合计：**约 5~8 人天**（档 1 ≈ 1、档 2 ≈ 2、档 3 ≈ 4）。

---

## D. 「MD 尿点（自己写错）」vs「产品缺失（本来就没做）」

### D1. 尿点（代码写错 / 接线错误，改起来便宜）

| # | 尿点 | 位置 | 正确做法 |
| --- | --- | --- | --- |
| 1 | 「等取址」守卫把 `本地` 当成「无内置歌词的在线平台」 | `track-player/index.ts:1208` | 按平台白名单判定，本地走独立支线 |
| 2 | `common.lyrics?.join("")` 少换行 | `common/file-util.ts:120` | `join("\n")` |
| 3 | 扫描器读到了 `rawLrc`，播放器从不读 | `file-util.ts:133` ↔ `track-player/index.ts` | 本地支线先读 `rawLrc` |
| 4 | 同名 `.lrc` / `-tr` 逻辑写好了却不可达 | `plugin-methods.ts:129-163` | 本地支线调它 |
| 5 | sidecar 写了 `platform` / `id`，回读时丢掉 | `downloader/index.ts:442-443` ↔ `file-util.ts:110-134` | 回读并保留为 `$$originPlatform/$$originId` |
| 6 | `.mdc` 元数据解析明确只取 4 字段，歌词帧被丢 | `media-cache/main/index.ts:757-771` | 至少把 `common.lyrics` 一并带出（或走档 2 的 origin 直取） |
| 7 | 预加载与前台取词行为不一致（预加载会搜在线，前台不搜） | `index.ts:1077-1111` vs `:1208` | 统一走同一支线 |
| 8 | 手动关联只写 `musicStore`，本地歌在 `localMusicStore` | `link-lyric/index.ts:36-46` | 本地歌写 `localMusicStore` |
| 9 | 「搜索歌词」只认 legacy MF 歌词插件 | `useSearchLyric.ts:33` | 接 `lx-runtime.getLyric` 或内置 wy/tx 搜索 |

### D2. 产品缺失（设计上就没做，需要新功能）

1. **没有「本地歌词」这个概念**：没有读取优先级、没有离线歌词、没有落盘缓存。
2. **没有歌词持久化**：`lyricSourceCache` 是内存 Map（30 分钟），断网重启即失效。
3. **没有 `lyrics/` 目录规范**，也没有「整库批量补词」。
4. **没有 LRCLIB 等开放歌词源**（只有 wy/tx 两家）。
5. **`SYLT` 同步歌词无法逐行**（不是 MD 的错，是 music-metadata 的已知降级；但「没补」是产品缺失）。
6. **没有「本地歌词优先级」设置项**，用户无法控制「同名 lrc 优先还是内嵌优先」。

---

## E. 附：本轮证据（可复跑）

### E1. 静态证据

见 A 节每条后的 `文件:行`。核心三行：

- `src/renderer/core/track-player/index.ts:1208-1217`（守卫）
- `src/renderer/core/media-source/index.ts:479-482`（本地分支 `meta.clear()` → `fromResolveMeta=false`）
- `src/renderer/core/track-player/lyric-source.ts:87-111`（非 wy/tx 的 id 被丢弃）

### E2. 运行时证据（只读，未改代码、未播放）

应用当时在跑（`http://127.0.0.1:9222`，主窗口 `#/main/home`）。用现成探针
`mf-desktop/tools/probe-queue-eval.mjs` 读了一次 IndexedDB 的 `localMusicStore`（Dexie 库名 `musicSheetDB`）：

```json
{
  "dbVersion": 50,
  "total": 15,
  "withRawLrc": 0,
  "cacheFiles": 5,
  "cacheFilesWithKey": 5,
  "withLocalPath": 15,
  "platforms": { "本地": 15 },
  "cacheSamples": [
    { "title": "Hold Back the River", "artist": "James Bay", "key": "wy:29764473:super", "hasRawLrc": false },
    { "title": "Like I Can", "artist": "Sam Smith", "key": "wy:28586066:super", "hasRawLrc": false }
  ],
  "lrcSamples": [],
  "taggedSamples": [
    { "title": "本末", "artist": "任素汐", "hasRawLrc": false, "hasArtwork": true },
    { "title": "DAMIDAMI", "artist": "Sihan/三Z-STUDIO/HOYO-MiX", "hasRawLrc": false, "hasArtwork": true }
  ]
}
```

三条结论：

1. **本地条目平台一律是 `本地`**（15/15）→ 全部会撞上 `1208` 守卫；
2. **`rawLrc` 非空为 0 条** → 就算把守卫删了，光靠内嵌歌词也大概率出不了词（必须做档 2）；
3. **5 个 `.mdc` 全部带 `$$cacheKey`**（如 `wy:29764473:super`）→ 档 2 的「零搜索直取」可行，
   而且这些歌原本就是网易云的 id，成功率应该很高。

### E3. 一个待真机确认的点（不影响结论）

「MD 下载的标准格式歌曲」有两个播放入口，行为不同：

| 入口 | 条目 platform | 现在有词吗 | 原因 |
| --- | --- | --- | --- |
| 「下载」页（`download-view` → `downloadedMusicListStore`） | `wy` / `tx`（原始平台） | **应该有**（走内置 wy/tx） | 平台是内置平台，`1208` 不成立 |
| 「本地音乐」页（`local-music-view` → `localMusicStore`） | `本地` | **一定没有** | 撞守卫 |

代码依据：`downloader/index.ts:419-429` 入下载列表时保留原 `platform/id`；
`local-music/index.ts:96-126` 又把下载目录自动纳入本地监听，于是同一首歌在「本地音乐」里
是另一条 `platform=本地` 的条目。

→ **如果用户是从「本地音乐」播，那 A 节的结论就是全部原因；如果他说「下载页也没有」，
需要单独再查一次**（可能是那批歌的 wy/tx 歌词接口本身空，或离线）。判定方法：播这首、
看诊断日志里有没有「歌词等待取址完成」这一行（本地入口必有；下载入口不会有）。
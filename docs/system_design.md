# MeloDock × Folia：多平台账号数据接入 — 架构设计与任务分解

> 架构师产出（只设计、不写业务代码）。所有结论来自本轮实际 grep/read 与 `.ai-handoff/notes.jsonl`。
> 引用格式 `路径:行号`。日期 2026-11-18。

## 1. 现状确认

### 1.1 已读过的关键文件
| 文件:行 | 确认内容 |
| --- | --- |
| `AGENTS.md:24-46` / `brief.md:8-9` | 本轮目标、已知坑、三账号 loggedIn 可用 |
| `main/folia/provider-api.ts:151-177` | `/melo/provider/*` **完整 action 清单**（空形状 switch）：`playlists / playlistTracks / albums / albumTracks / daily / personalFm / recommendedPlaylists / explore / search / artist / song / audioSource / lyrics`；`resolveProviderPayload:337-376` 做「QQ 优先 + 渲染层回落」，`playlists/albums` 走 `resolveMergedCollection:261`（账号+本地合并） |
| `renderer/core/folia/provider-source.ts:1062-1109` | 渲染层 `resolveProviderAction` 实际实现：`playlists / playlistTracks / albumTracks / search / artist / daily / personalFm / audioSource / lyrics / streamUrl(内部) / song`。**无 `accountFeed`、无 `recommendedPlaylists`、无 `explore`、无 `albums` resolver** |
| `shared/platform-adapter/main/types.ts:814/818/827-838` | `getAccountFeed?(kind,limit)`、`AccountFeedKind = daily\|featured\|liked\|playlists\|radio`、`IAccountFeedPage {available,needLogin,itemType,items,hasMore}` 已定义 |
| `shared/platform-adapter/main/adapters/wy.ts:2825-2915` | 网易云 5 分类**已实现且真网络通过**（featured=推荐歌单 / daily=日推 / liked=specialType5 / playlists=剔除系统歌单 / radio=私人FM） |
| `shared/platform-adapter/main/ipc.ts:31-56` | 平台适配器 IPC 通道表 —— **没有 `accountFeed` 通道** |
| `shared/platform-adapter/renderer.ts:59-68/143` | 渲染桥接口有 `getAccountDailyRecommend`，**没有 `getAccountFeed`** |
| `main/folia/provider-bridge.ts:29-32/57-79` | 通用 `request(action,params)` IPC 桥，新增 action 无需改它 |
| `folia-src/.../melodock/melodockProvider.ts:75-210` | F 唯一数据源；`capabilities` 已开 search/artists；`search` 只有 `searchSongs/Albums/Playlists`（**无 `searchArtists`**）；library/recommendations/explore/catalog 各方法映射到 provider action |
| `folia-src/.../melodock/melodockNormalize.ts:15-124` | `normalizeMelodockArtists` 对带 `id` 的歌手补 `catalogRef`（`:117-119`）—— 搜索结果能进歌手页靠这里 |
| `folia-src/src/types/onlineMusic.ts:373-395` | `ProviderSearchKind = 'song'\|'album'\|'playlist'`（**无 `artist`**）；`ProviderSearchContext` 只有 `session`（无 platform） |
| `folia-src/src/services/onlineMusic/omni.ts:622-631/1609-1625` | `getProviderSearchKinds` 由 `provider.search.*` 是否存在推导；`getSongCatalogRefs` 走 `catalogRefs.ts` |
| `folia-src/.../catalogRefs.ts:30-34/110-158` | `canResolveSongCatalogRef` 对无 resolver 的 provider 只看 `requested.id !== ''` → 假 id 会生成无效 ref |
| `folia-src/.../search/SearchTabs.tsx:11-15/45-85` | 两排 tab：sources（平台筛选）+ kinds（`KIND_LABEL_KEYS` 只有 song/album/playlist） |
| `folia-src/.../search/searchSources.ts:23-40` | 来源 = 在线 provider 账号；宿主模式下只有 `melodock` → 「平台筛选条只有 melodock」 |
| `folia-src/.../nowPlayingProvider.ts:9-34/113-114` | F 侧 WS 只解析 `Track`/`Lyric`，**无 Queue 消息** |
| `main/folia/now-playing.ts:17-25/364-366` | MD→F 的 WS 协议仅 `Track/Lyric/PlayerPauseState/PlayerProgress`，**无 queue 字段** |
| `renderer/pages/.../AccountCards/index.tsx:6-14/164-220` | MD 首页账号四区：猜你喜欢(getGuessYouLike)/收藏歌单(getUserPlaylists)/私藏专辑(getUserAlbums)/私人FM(getPersonalFm) |
| `renderer/pages/.../home-view/index.tsx:79-88` | 顶部五卡：Folia/刷歌/每日推荐/热歌速递/新歌推荐（日推走 `loadDailyAll`，现有逻辑） |

### 1.2 已有 / 缺失 结论
- **已有（不要重做）**：wy 5 分类数据层；酷狗扫码登录（`providers/kg.ts`，cookie 自动注入）；weapi（`wy-weapi.ts`）；`/melo/provider/search`（kind=song/album/playlist/artist）与 `/melo/provider/artist`（part=detail/songs/albums）—— MD 侧歌手数据**已就绪**。
- **缺失（本轮要做）**：
  1. `getAccountFeed` 未暴露到 IPC（`ipc.ts` 无通道、`renderer.ts` 无桥、无 provider action）——**接入层缺失**。
  2. 酷狗 `getAccountFeed` 未实现（kg.ts 有 `getAccountDailyRecommend:1527`、`getSheetSquare:1561`、榜单，无账号级 5 分类）。
  3. 5 分类未汇流到 F 分页：`playlists/daily/explore/albums` 的渲染层 resolver 部分缺失（`explore/albums/recommendedPlaylists` 只由 QQ primary 回答或落空）。
  4. F 三 bug 均在预期位置被证实：无 `searchArtists`、无艺术家 tab、来源只有 melodock；歌单/推荐页歌曲的 `artists` 是纯字符串（`provider-source.ts:179`）无 name-ref；MD→F WS 无 Queue 事件。

## 2. 数据流架构（两股数据源汇流）

```mermaid
flowchart TD
  subgraph A[数据源A：平台账号 5 分类]
    WY[wy.getAccountFeed ✓]
    TX[qq-api data.ts ✓]
    KG[kg.getAccountFeed 新增]
  end
  subgraph B[数据源B：MD 已有数据]
    DAILY[loadDailyAll 日推]
    SHEETS[IndexedDB 歌单/我喜欢]
    FEED[loadFeed 新歌/热歌]
    SHUF[nextShuffleBatch]
  end
  WY & TX & KG --> AGG[renderer/core/account-feed 聚合器<br/>按 kind 跨平台合成 IAccountFeedPage]
  AGG -->|新增 IPC channel| BR[platform-adapter renderer bridge]
  BR --> PSA[provider-source.resolveAccountFeed]
  DAILY & SHEETS & FEED & SHUF --> PS[provider-source 既有 resolver]
  QQ[main/provider-qq primary] --> RES
  PSA --> RES[resolveProviderPayload 汇流点]
  PS --> RES
  RES --> HTTP[/melo/provider/action]
  HTTP --> MP[melodockProvider]
  MP --> FR[F 推荐页 daily+featured]
  MP --> FP[F 歌单页 liked+playlists]
  MP --> FE[F 探索页 radio+新歌/热歌]
  MP --> FA[F 专辑页]
```

**汇流点** = `resolveProviderPayload`（`provider-api.ts:337`）：账号源（primary / 新增 accountFeed）与本地源（renderer）在此合成，F 侧无感知。

**第二股（MD 已有 → F）链路盘点**：
| MD 数据 → F 分页 | 现状 | 缺口 |
| --- | --- | --- |
| 日推 → 推荐页 | ✅ `daily`→`resolveDaily` | 无 |
| 收藏/订阅/我喜欢 → 歌单页 | ✅ `playlists`→`resolvePlaylists`+合并 | 无（账号副本同名本地优先已实现） |
| 新歌/热歌 → 探索页 | ⚠️ `explore`仅 QQ primary 回答 | 缺 renderer `resolveExplore` 注入 MD feed |
| 本地歌曲 → 本地 | ⚠️ F `local` 是自有来源（`searchSources.ts:35`） | 需明确 F 本地是否读宿主（见 §6） |
| 专辑 → 专辑 | ⚠️ `albums`仅账号合并 | MD 无「收藏专辑」功能，无法并（既有裁决） |

详细调用时序见 `docs/sequence-diagram.mermaid`，类型模型见 `docs/class-diagram.mermaid`。

## 3. 统一 5 分类模型

**kind（复用 `AccountFeedKind`，不新造）**：`daily | featured | liked | playlists | radio`。
**返回**：`IAccountFeedPage {available, needLogin, itemType:'song'|'sheet', items, hasMore}`。

| kind | 语义（归并规则） | wy | tx（qq-api） | kg | itemType |
| --- | --- | --- | --- | --- | --- |
| `daily` | 账号每日推荐 | `getAccountDailyRecommend` | `getDaily`（radar 兜底） | `everyday_song_recommend`(匿名) | song |
| `featured` | 平台推送·推荐歌单/猜你喜欢（规则 b） | `/personalized/playlist` | `getRecommendPlaylists`/radar | 新歌速递/getFeed | sheet(wy/tx)·song(kg) |
| `liked` | 平台「我喜欢」（规则 a） | specialType=5 | qq-api liked/favorites | `collection_*_2_0` 正则挑歌单 | song·sheet(kg) |
| `playlists` | 用户收藏/创建歌单（规则 a） | `/user/playlist` 剔系统 | `getUserPlaylists` | 账号收藏歌单 | sheet |
| `radio` | 电台/私人FM/刷歌/热歌榜（规则 b） | `/v1/radio/get` | `getPersonalFm` | 匿名电台/榜单 | song |

- 归并 a：用户操作歌单→`playlists`；平台自带「我喜欢」→`liked`（不混）。
- 归并 b：平台推送型歌单→`featured`；电台/FM/刷歌/榜单流→`radio`。边界（QQ 猜你喜欢归 featured）见 §6 待明确。
- **F 渲染约定**：`itemType='sheet'`→`normalizeMelodockCollection`→ProviderCollection（歌单墙/网格）；`itemType='song'`→`normalizeMelodockSong`→UnifiedSong（歌曲行/磁贴）。混合页按 `itemType` 分别渲染。
- **F 分页映射（需求二）**：`liked+playlists`→歌单页；`daily+featured`→推荐页；`radio`→探索页。

## 4. 任务分解

> 保留 8 个可独立交付小块（未压成通用 5 任务）：因增量项目跨 MD/F 两端、且上一轮「任务过大撞 200 步上限无产出」，细粒度可并行、可分别验收。每块标注前置依赖与验收点。

**T01 接入层：getAccountFeed 全链路 + 5 分类常量**（P0，依赖：无）
- 文件：`shared/platform-adapter/main/ipc.ts`、`shared/platform-adapter/preload.ts`、`shared/platform-adapter/renderer.ts`、`main/folia/provider-api.ts`、`renderer/core/folia/provider-source.ts`、`renderer/core/account-feed/index.ts`（新）
- 要点：①新增 IPC 通道 `@shared/platform-adapter/account-feed` + handler（调 `getAdapter(platform).getAccountFeed`）；②preload/renderer 暴露 `getAccountFeed(platform,kind,limit)`；③provider action `accountFeed` 空形状；④`resolveProviderAction` 加 case；⑤新建聚合器：按 kind 循环已登录平台、跳过 `available:false`、合并 items 并打平台角标。`ipc.ts`/`renderer.ts` 需配套单测。
- 验收：`tsc --noEmit` 0 错；单测覆盖通道/分派/合并；注入 wy 真 cookie 经 bridge 取 5 分类全通过。

**T02 酷狗账号级 5 分类抓取**（P0，依赖：T01）
- 文件：`shared/platform-adapter/main/adapters/kg.ts`、`shared/platform-adapter/main/adapters/kg-account-feed.test.ts`（新，仅测纯映射）、`renderer/core/account-feed/index.ts`（tx 源接入）
- 要点：按 `kg.ts` 现有签名机制实现 `getAccountFeed(kind)`：`daily`=复用 `getAccountDailyRecommend:1527`；`featured`=新歌速递/getFeed；`radio`=匿名电台/榜单；`liked`=`collection_*_2_0` 正则挑「我喜欢」歌单；`playlists`=账号收藏歌单。未登录返回 `needLogin:true`、不支持返回 `available:false`，不抛异常。**不引第三方库**。验证方法：用 DPAPI 解 `%APPDATA%\MeloDock\secrets\kg*.bin` 注入 `deps.request`，对 5 kind 真网络断言条数>0；临时凭证文件用完即删。
- 验收：wy/tx/kg 三账号 5 分类真网络全通过（不支持项明确 `available:false`）；tsc 0；`npm test` 全绿。

**T03 F 分页汇流：5 分类 → 推荐/歌单/探索**（P0，依赖：T01、T02）
- 文件：`renderer/core/folia/provider-source.ts`、`main/folia/provider-api.ts`、`folia-src/src/services/onlineMusic/melodock/melodockProvider.ts`、`folia-src/src/services/onlineMusic/melodock/melodockNormalize.ts`
- 要点：①`resolveAccountFeed` 接入 provider action；②推荐页 `getDailySongs/getRecommendedCollections` 消费 `daily+featured`；③歌单页 `getUserPlaylists` 合并 `liked+playlists`（与本地同名仍本地优先）；④探索页 `explore` 增加 radio section + renderer `resolveExplore` 注入新歌/热歌；⑤`emptyProviderPayload` 补 `accountFeed` 空形状。
- 验收：真机 F 推荐/歌单/探索三页出现对应内容；未登录/无能力平台静默隐藏；tsc 双端 0；`npm test` 全绿。

**T04 MD 首页卡片改造**（P1，依赖：T01、T02）
- 文件：`renderer/pages/main-page/views/home-view/components/AccountCards/index.tsx`、`.../index.scss`、`renderer/core/home-feed/account-cards.ts`、`renderer/pages/main-page/views/home-view/index.tsx`
- 要点：①「猜你喜欢」改吃 `featured`（新增区块，不复用 QQ guessYouLike）；②「收藏歌单」改吃 `liked+playlists`；③「私人FM」改名「电台」并吃 `radio`；④顶部「每日推荐」卡保持不变（复用 `loadDailyAll`）；⑤缓存 key 加平台维度、订阅 `onAccountsChanged` 失效。
- 验收：登录/登出两态截图正确、电台改名生效、日推卡无回归；tsc 0；npm test 全绿。

**T05 F 搜索：歌手 tab + 平台筛选**（P1，依赖：T01）
- 文件：`folia-src/src/types/onlineMusic.ts`、`folia-src/src/services/onlineMusic/omni.ts`、`folia-src/src/services/onlineMusic/melodock/melodockProvider.ts`、`folia-src/src/components/app/search/SearchTabs.tsx`、`folia-src/src/components/app/search/SearchWorkspace.tsx`、`folia-src/src/stores/useSearchNavigationStore.ts`、`renderer/core/folia/provider-source.ts`（platform 过滤）
- 要点：①`ProviderSearchKind`+`artist`、`OnlineSearchProvider.searchArtists?`，melodock 实现→`requestMelodock('search',{kind:'artist'})`（MD 侧已支持）；②`getProviderSearchKinds` 加 artist、`KIND_LABEL_KEYS` 加标签+ i18n；③`ProviderSearchContext`+`platform?`，F 搜索区加 wy/tx/kg 平台 chip，`requestMelodock` 透传，provider-source 按 platform 过滤 `FOLIA_SEARCH_PLATFORMS`。
- 验收：真机搜索页出现 4 个 kind tab，点歌手出结果；切平台结果集随之变化；tsc 双端 0。

**T06 F 歌曲块点歌手名进空页**（P1，依赖：T01）
- 文件：`renderer/core/folia/provider-source.ts`、`folia-src/src/services/onlineMusic/melodock/melodockNormalize.ts`、`folia-src/src/services/onlineMusic/melodock/melodockProvider.ts`
- 要点：根因=歌单/推荐页 `toSongRaw:179` 把歌手写成纯字符串、无 name-ref，经 `catalogRefs.ts:85-86` 生成 `<songId>-artist-N` 假 ref。修法：`toSongRaw` 的 artists 复用 provider-search 的 name-ref 编码 `{id:'artist:auto:name:<名>',name}`，使 normalize 补 `catalogRef`、宿主 `resolveArtistRef(name)` 走反查；必要时 melodock `catalog.canResolveSongCatalogRefs` 兜底。
- 验收：真机从歌单页/推荐页点歌手名 → 进歌手页有热歌/专辑；搜索页点歌手不回归；tsc 双端 0。

**T07 F 播放队列为空**（P1，依赖：T01）
- 文件：`renderer/core/folia/snapshot-bridge.tsx`、`renderer/core/folia/lyric-payload.ts`、`main/folia/now-playing.ts`、`folia-src/src/services/nowPlayingProvider.ts`、`folia-src/src/types/index.ts`、`folia-src/src/components/app/player-panel/buildPlayerPanelModel.ts`
- 要点：新增 WS 事件 `Queue`（MD→F 反向 action），payload = 当前 `trackPlayer` 队列（id/name/artist/album/cover/duration）；`now-playing.ts` 随快照广播（未知事件对 OBS 页向后兼容）；F `nowPlayingProvider` 加 `onQueue` 解析并存 queue store，player-panel / Lattice 拼贴页消费。
- 验收：真机播放后队列页 N 首、拼贴页有封面，切歌/加减歌同步；tsc 双端 0。

**T08 重建 Folia + 重启 + 一次性真机验收**（P0，依赖：T01–T07 全部）
- 文件：`D:/AI/Code/folia-src/**` → `mf-desktop/res/folia/`（约 26MB）；`scripts/run-tests.mjs`（基线回归）
- 要点：`cd D:/AI/Code/folia-src && npm run build` 重建并同步 res/folia；**主进程改动必须重启应用**（渲染 dev server 热更）；清理临时凭证文件；按 §1 验收点跑真机全清单。
- 验收：双端 `tsc --noEmit` 0 错、`npm test` 全绿（基线 1558+）；用户桌面端确认 5 分类映射、三 bug 修复全部可见。

## 5. 共享约定（跨任务必须一致）
- **新 action 命名**：`accountFeed`，参数 `{platform:'wy'|'tx'|'kg', kind:AccountFeedKind, limit}`，返回 `IAccountFeedPage`；命名与既有 `/melo/provider/*` 保持 kebab/小驼峰风格一致。
- **kind 取值**：只用 `daily|featured|liked|playlists|radio`，不新增、不改名；`itemType` 只用 `song|sheet`。
- **IPC**：通道 `@shared/platform-adapter/account-feed`；preload 与 renderer 桥方法名统一 `getAccountFeed`；provider-bridge 为通用转发，勿改。
- **id 约定（宿主内部）**：歌曲 `<platform>::<songId>`；歌单 `playlist:<platform>:<sheetId>`；歌手 `artist:<platform>:name:<编码名字>` 或 `artist:auto:name:<编码名字>`（name-ref 形态是歌手页可打开的必要条件）。
- **未登录/不支持**：统一 `{items:[], needLogin:true}` / `{available:false}`，**不抛异常**；UI 静默隐藏，用 `onAccountsChanged` 失效缓存。
- **同名去重**：账号副本与本地同名时保留本地（可管理可播），沿用 `resolveMergedCollection` 口径。
- **数据真实性铁律**：任何平台接口结论必须真网络验证；wy/tx/kg 凭证 DPAPI 解密仅用于验证，临时文件用完即删。
- **测试**：`npx --no-install tsc --noEmit -p tsconfig.json` + `npm test`（`scripts/run-tests.mjs` 分批，勿直接全量）；Folia 另跑 `tsc`。

## 6. 风险与待明确（需主理人向用户澄清）
1. **规则 b 边界**：QQ「猜你喜欢」是归 `featured`（推荐）还是单独？本设计按「平台推送歌单→featured」处理、账号 `daily` 独立；请确认。
2. **F 本地歌曲**：F 的「本地」是自有 IndexedDB 来源（`searchSources.ts:35`），与宿主本地歌曲不同源。需求四「MD 本地歌曲→F 本地」是否要求改造 F 本地页去读宿主？还是仅指歌单页里出现本地歌曲（已实现）？影响 T03/T08 范围。
3. **tx 账号源实现位置**：tx 的 5 分类数据在 qq-api 数据面而非 adapter。本设计聚合器走 qq-api 既有方法；若要求统一走 `IPlatformAdapter.getAccountFeed('tx')`，需在 tx adapter 另补（工作量+1 块），请定夺。
4. **酷狗登录 verified=false**（`providers/kg.ts:96`）：扫码→确认→落盘未完整真机验证；liked 正则依赖登录态，若真机凭证失效需先补 kg 登录闭环。
5. **无法在本环境验证的部分**：扫码、UI 观感、队列拼贴页视觉——全部需用户桌面端确认；本设计只保证数据链路与类型正确。
6. **可能的链路冲突**：T03 改 `explore` 可能与 QQ primary `buildExploreSections` 顺序冲突（谁在前）；T07 Queue 事件名需与 F 端一致，避免与 OBS 既有事件撞名。

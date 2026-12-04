# 多平台个性化能力矩阵 + 平台筛选器方案

> 调研文档（**不含实现代码，不改 src**）。
> 所有结论均来自本仓库代码检索，引用格式为 `文件:行号`。
> 调研日期：2026-11-17。

---

## 0. 一句话结论

**「猜你喜欢 / 私人FM / 收藏歌单 / 收藏专辑」这四项目前只有 QQ 音乐（tx）真正具备；网易云（wy）和酷狗（kg）只有「每日推荐」，酷我（kw）连登录都还是预留位。**
所以筛选条必须**按能力数据驱动**：先把 UI 做成「谁有能力谁出现」，等 wy / kg 的上游接口补齐后自动生效；否则切到网易云会四区全空。

**最麻烦的一点**：wy / kg 的账号个性化接口（私人FM、账号收藏歌单、账号收藏专辑、猜你喜欢）**在 MeloDock 里一行都没有**，不是「接一下就行」，而是要为两家各补 4 个上游接口 + 登录态校验 + 首次真机实测；其中网易云大概率需要 eapi/weapi 签名，酷狗需要 Android 签名与 `token/userid` 参数，风险与工作量都远大于 UI 本身。

---

## 1. 术语与范围澄清（先对齐，否则后面全错）

### 1.1 `kw` 与 `kg` 不是一回事

| key | 平台 | 适配器交付等级 | 登录能力 | 首页 feed 能力 |
| --- | --- | --- | --- | --- |
| `tx` | QQ 音乐 | tier 1 / verified | ✅ tier 1 / verified | ✅ |
| `wy` | 网易云音乐 | tier 1 / verified | ✅ tier 1 / verified | ✅ |
| `kg` | **酷狗**音乐 | tier 1 | ⚠️ tier 1 / **verified = false** | ✅ |
| `kw` | **酷我**音乐 | 仅基础接口（无 feed） | ❌ tier 2 预留（点了提示「暂不支持」） | ❌ |
| `qishui` | 汽水音乐 | tier 0（永不实现） | ❌ tier 0 | ❌ |

证据：

- `mf-desktop/src/shared/platform-adapter/main/registry.ts:37-43`：`BUILTIN_ADAPTERS` 注册 `wy / tx / kg / kw / qishui`。
- `mf-desktop/src/shared/platform-auth/main/providers/tx.ts:462-468`：`tier = 1`、`verified = true`。
- `mf-desktop/src/shared/platform-auth/main/providers/wy.ts:96-119`：`tier = 1`、`verified = true`。
- `mf-desktop/src/shared/platform-auth/main/providers/kg.ts:90-96`：`tier = 1`，但 **`verified = false`**（注释说明「出码已实测，扫码 → 确认 → 落盘未验证」）。
- `mf-desktop/src/shared/platform-auth/main/providers/kw.ts:21-27`：`tier = 2`、`verified = false`，四个方法全部抛「暂不支持」。

> **本文档按「QQ / 网易云 / 酷狗」三家可登录平台写；`kw`（酷我）单独列一节说明现状。**
> 任务描述里的「`kw`」如果指酷狗，对应的代码 key 是 `kg`；请勿在实现时把 `kw` 当成酷狗。

### 1.2 「四区」的定义

首页账号卡片区（`AccountCards`）固定四区，顺序由用户裁决：

| 区块 | 展示形态 | 数据语义 |
| --- | --- | --- |
| 猜你喜欢 | 横向歌曲行 | 平台给当前账号的个性化歌曲推荐 |
| 收藏歌单 | 歌单网格 | 当前账号「收藏 / 加入」的歌单 |
| 私藏专辑 | 专辑网格 | 当前账号「收藏」的专辑 |
| 私人FM | 横向歌曲行 | 平台私人电台（可持续续播的推荐流） |

代码位置：`mf-desktop/src/renderer/pages/main-page/views/home-view/components/AccountCards/index.tsx:6-14`（注释里的固定顺序）、`:163-234`（渲染）。

---

## 2. 平台能力矩阵

### 2.1 总表

图例：**✅ 有** / **⚠️ 部分** / **❌ 无** / **🔒 需登录**

| 能力 | tx（qq-api 子进程 / adapter） | wy（MD 现有） | kg 酷狗（MD 现有） | kw 酷我 |
| --- | --- | --- | --- | --- |
| 猜你喜欢 / 个性化推荐 | ✅ 🔒 固定 15 首<br>`data.ts:668` `getGuessYouLike()` | ❌ 无独立接口<br>（`personalized/newsong` 是「推荐新歌」，公共非账号） | ❌ 无 | ❌ 无 |
| 私人 FM | ✅ 🔒 10 首/页，page 1~100<br>`data.ts:638` `getPersonalFm()` | ❌ 无 | ❌ 无 | ❌ 无 |
| 收藏歌单（账号） | ✅ 🔒 游标分页<br>`data.ts:464` `getUserPlaylists()` | ❌ 无 | ❌ 无 | ❌ 无 |
| 收藏专辑（账号） | ✅ 🔒 offset 分页<br>`data.ts:556` `getUserAlbums()` | ❌ 无 | ❌ 无 | ❌ 无 |
| 每日推荐 | ✅ 🔒 两条链路<br>qq-api `data.ts:614` `getDaily()`<br>adapter `tx.ts:3032` `getAccountDailyRecommend()` | ✅ 匿名 31 首，登录后账号口径<br>`wy.ts:2672` `getAccountDailyRecommend()` | ⚠️ 匿名 30 首，登录后个性化<br>`kg.ts:1527` `getAccountDailyRecommend()` | ❌ 无 |
| 推荐歌单（平台） | ⚠️ 只有 qq-api 有；**adapter 没实现**<br>`data.ts:714` `getRecommendPlaylists()` | ✅ 免登录<br>`wy.ts:2387` `getRecommendPlaylists()` | ⚠️ 只有歌单广场推荐流<br>`kg.ts:1561` `getSheetSquare()`（伪标签） | ❌ 无 |

### 2.2 tx（QQ 音乐）明细

tx 的能力最全，但**分散在两条互不相通的数据链路**里，这是本次改造必须处理的结构性问题。

#### A. qq-api 子进程（`MeloPlatformData`）

主进程内置数据面，全部方法在 `mf-desktop/src/main/qq-api/data.ts`：

| 方法 | 行号 | 上游路由 | 登录 | 分页 / 限制 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `getUserPlaylists(page, limit)` | 464 | `GET /user/playlist` | 🔒 | `favoriteOffset` 游标，`limit` ≤100 | 自建 + 收藏合并去重；`page` 换成 `favoriteOffset`，且**固定带 `playCount=1`**（会按歌单数追加播放量请求，见 `data.ts:468-471`） |
| `getPlaylistTracks(tid, page, limit)` | 501 | `/user/playlist-detail` | 🔒 | `offset/limit` ≤100 | 特殊目录用 `dirid` |
| `getUserAlbums(page, limit)` | 556 | `GET /user/albums` | 🔒 | `offset/limit` ≤100 | 字段 `albumMid/albumName` |
| `getAlbumTracks(albumMid, page, limit)` | 586 | `/getAlbumInfo` | 否 | 一次给全 | 老路由，业务码在 `response.code` |
| `getDaily()` | 614 | `GET /user/daily-songs` | 🔒 | 无分页，固定 songlist | 上游 0 首时回 422 |
| `getPersonalFm(page, limit)` | 638 | `GET /user/personal-fm` | 🔒 | `page` 1~100，10 首/页 | `limit` 被硬钳 ≤10 |
| `getGuessYouLike()` | 668 | `/user/guess-you-like` | 🔒 | 固定 15 首 | 可用 `/modes` + `/tracks` 换池补量 |
| `getRecommendPlaylists(page, limit)` | 714 | `/recommend/playlists` | 否 | `limit` ≤60，**无 offset** | 不能续读 |
| `getToplists()` | 745 | `/recommend/toplists` | 否 | 无 | 4 组榜单 |
| `getToplistDetail(id)` | 767 | `/recommend/toplist` | 否 | `offset/limit` | |
| `getSongsByMids(mids)` | 816 | `/song/batch` | 否 | 10 个 mid/批 | mid → 详情 |
| `getSimilarSongs(songmid)` | 854 | `/song/similar` | 🔒 | — | 只吃数字 `songid` |
| `getRecentPlay()` | 890 | `/user/listening-rank` | 🔒 | — | 上游无此能力时返回 `needLocalHistory` |
| `getLikedSongs(page, limit)` | 913 | `/user/liked-songs` | 🔒 | `offset/limit` | |

**未登录口径（对 UI 很关键）**：所有方法**不抛异常**，而是返回空页 + `needLogin: true`（`data.ts:196-215`）。UI 靠这个字段画登录引导，不需要 try/catch。

**已登录字段的验证状态**：`docs/qqapi-routes.md:254-262` 的「登录前后能力矩阵」明确标注收藏歌单 / 收藏专辑 / 日推 / FM / 猜你喜欢在「已登录」一列是 **未实测**（探测期间无人扫码，字段名来自源码推导）。当前首页四区可正常出数据，说明主链路可用，但**字段完整性没有逐条对过真账号**，接入前应补一次真机核对。

#### B. platform-adapter 的 tx 适配器

`mf-desktop/src/shared/platform-adapter/main/adapters/tx.ts` 是渲染层统一入口（经 `platform-adapter/renderer.ts` 调用），它**只实现了日推与 feed**，没有四区能力：

| 方法 | 行号 | 上游 | 说明 |
| --- | --- | --- | --- |
| `getFeed(kind, limit)` | 2988 | 热歌 / 新歌榜单 | 公共数据 |
| `getAccountDailyRecommend(limit)` | 3032 | musicu `RecommendFeed.get_recommend_feed`（`tx.ts:2391`） | 🔒 优先「每日 30 首」，失败回落「我喜欢」 |
| ❌ `getRecommendPlaylists` | — | **未实现** | 渲染层若统一调 adapter 取 tx 推荐歌单会得到空数组 |
| ❌ `getGuessYouLike` / `getPersonalFm` / `getUserPlaylists` / `getUserAlbums` | — | **未实现** | 这四项只能走 qq-api |

> **结构性事实**：tx 的「日推」有两个不同实现 ——
> qq-api 的 `/user/daily-songs`（dirid=202，固定 songlist）与 adapter 的 musicu `RecommendFeed`（每日 30 首，失败回落「我喜欢」）。
> 两者数据不同、失败路径不同，**不能互相替代**。当前首页「每日推荐」卡走 adapter，账号四区走 qq-api，属于同一平台双链路并存。

#### C. IPC 出口（首页四区实际用的就是这四条）

`mf-desktop/src/main/qq-api/ipc.ts:39-45`：

```ts
export const QQ_API_CHANNELS = {
    guessYouLike: "qq-api:guess-you-like",
    userPlaylists: "qq-api:user-playlists",
    userAlbums: "qq-api:user-albums",
    personalFm: "qq-api:personal-fm",
} as const;
```

- 四区每区最多 10 条（`ipc.ts:47-49`）。
- 异常统一收敛成「空页 + error」，绝不把异常抛给渲染层（`ipc.ts:106-128`）。
- preload 桥：`mf-desktop/src/preload/qq-api.ts:15-21`。

**结论**：tx 四项全部具备（需登录），薄弱点是「adapter 与 qq-api 两套实现」以及「已登录字段未全量实测」。

### 2.3 wy（网易云音乐）明细

`mf-desktop/src/shared/platform-adapter/main/adapters/wy.ts` 现有公开方法：

| 方法 | 行号 | 上游 | 登录 | 结论 |
| --- | --- | --- | --- | --- |
| `getRecommendNewSongs(limit)` | 2357 | `/api/personalized/newsong` | 否 | 公共「推荐新歌」，**不是猜你喜欢** |
| `getRecommendPlaylists(limit)` | 2387 | `/api/personalized/playlist` | 否 | ✅ 平台推荐歌单 |
| `getToplists()` | 2418 | 榜单歌单 | 否 | ✅ |
| `getToplistDetail(id)` | 2461 | 榜单歌单 | 否 | ✅ |
| `getSheetTags()` | 2494 | 歌单广场标签 | 否 | ✅ |
| `getSheetSquare(query)` | 2570 | 歌单广场 | 否 | ✅ |
| `getFeed(kind, limit)` | 2637 | `daily` → `/api/v3/discovery/recommend/songs`；其余走榜单 | 否 | ✅ |
| `getAccountDailyRecommend(limit)` | 2672 | `/api/v3/discovery/recommend/songs` | 🔒（带 cookie 时账号口径） | ✅ 日推；匿名也回 31 首 |
| ❌ 猜你喜欢 | — | — | — | **无** |
| ❌ 私人 FM | — | — | — | **无** |
| ❌ 收藏歌单 | — | — | — | **无** |
| ❌ 收藏专辑 | — | — | — | **无** |

补充事实：

- 网易云日推接口匿名即可取，且**固定 31 首、无分页**（`wy.ts:2630` 注释、`wy.ts:1689`）。
- 网易云的「猜你喜欢」若要真正实现，需要账号 uid + 登录 cookie；私人FM 的 web 接口通常需要 eapi/weapi 加密（仓库内**没有**现成签名实现，`wy.ts` 只走普通 `/api/*` 明文路径）。这部分必须先写探针验证，**不能照抄 QQ 的接口形状**。

**结论**：wy 只有「日推 + 公开推荐歌单」，四区全缺。

### 2.4 kg（酷狗）明细

`mf-desktop/src/shared/platform-adapter/main/adapters/kg.ts`：

| 方法 | 行号 | 上游 | 登录 | 结论 |
| --- | --- | --- | --- | --- |
| `getFeed(kind, limit)` | 1509 | 榜单 / 每日推荐复用 | 否 | ✅ |
| `getAccountDailyRecommend(limit)` | 1527 | `everyday_song_recommend`（`kg.ts:859`） | 匿名 30 首；登录后个性化 | ⚠️ 部分 |
| `getSheetTags()` | 1541 | **无真实分类接口** | 否 | ⚠️ 伪标签「推荐歌单」 |
| `getSheetSquare(query)` | 1561 | `m.kugou.com/plist/index` | 否 | ⚠️ 固定 30 条/页、最多 20 页、`tagId` 被忽略 |
| `getToplists()` | 1628 | 榜单 | 否 | ✅ |
| `getToplistDetail(id)` | 1681 | 榜单 | 否 | ✅ |
| ❌ 猜你喜欢 | — | — | — | **无** |
| ❌ 私人 FM | — | — | — | **无** |
| ❌ 收藏歌单 | — | — | — | **无** |
| ❌ 收藏专辑 | — | — | — | **无** |

补充事实：

- 酷狗「每日推荐」的签名参数里带 `token / userid`（`kg.ts:862-882`），未登录时是 `0`，所以**匿名能给 30 首但不是个性化**；登录后才是账号口径。
- 酷狗**未开放歌单分类接口**（`kg.ts:1531-1539` 明确写了三条路都实测不通），所以「推荐歌单」只能靠歌单广场的推荐流，不能算真正的「个性化推荐歌单」。
- 酷狗 provider 的 `verified = false`（`providers/kg.ts:96`），扫码 → 确认 → 落盘没有完整真机验证；筛选条要显示「酷狗已登录」，前提是这条链路先跑通。

**结论**：kg 只有「日推（部分）+ 榜单 / 歌单广场」，四区全缺。

### 2.5 kw（酷我）现状

- adapter：`kw.ts` 只有搜索、歌单广场（`getTagPlayList`）、榜单、专辑、歌手、评论；**没有 `getFeed`、没有 `getAccountDailyRecommend`、没有 `getRecommendPlaylists`**（`kw.ts:2492-3009` 方法列表可证）。
- 登录：`KwProvider` 四个方法全部抛「酷我音乐登录暂不支持（P1 预留位）」（`providers/kw.ts:32-56`），`tier = 2`，`getLoginablePlatforms()` 只回调 `tier === 1`（`platform-auth/main/index.ts:383-390`），所以**登录弹窗里本来就不会出现酷我**。
- 首页 feed：`home-feed/platforms.ts:31-34` 的 `FEED_PLATFORMS = ["wy", "tx", "kg"]`，注释明确「`kw` 无 `getFeed`，不要放进来」。

**结论**：kw 不参与本次多平台筛选（不是「缺某一项」，而是整条账号/个性化链路都没有）。

### 2.6 现有数据链路（改造前）

```
渲染层 AccountCards
  └─ core/home-feed/account-cards.ts  (四区，缓存 key 只有区块名)
       └─ window["@main/qq-api"]      (preload/qq-api.ts)
            └─ main/qq-api/ipc.ts     (4 通道)
                 └─ MeloPlatformData  (data.ts，platform 硬编码 "tx")
                      └─ qq-api 子进程 (登录态由 session-bridge.ts 从 PlatformAuth 同步)

渲染层 每日推荐卡 / 刷歌
  └─ core/home-feed/index.ts + account-daily.ts
       └─ PlatformAdapter.getFeed / getAccountDailyRecommend (支持 wy/tx/kg)
```

两条链路互不相通：

- 四区的类型是 `MeloSong / MeloPlaylist / MeloAlbum`（`platform` 固定 `"tx"`，见 `data.ts:64-100`）；
- adapter 的类型是 `IRemoteSong / IRemoteSheetBrief / IRemoteAlbumBrief`（`platform` 是 `SheetPlatform`，见 `types.ts:29-32, 130-134, 171-175`）。

渲染层 `account-cards.ts` 已经把 QQ 类型映射成通用类型（`toMusicItem:137`、`toMusicSheetItem:157`、`toAlbumBrief:177`），**这是本次改造最好的切入点**：映射函数已经就位，只差「按平台分派」。

---

## 3. 登录态统一判定

### 3.1 现状：三套各自为政

| 判定点 | 实现 | 问题 |
| --- | --- | --- |
| tx 的 qq-api 会话 | `main/qq-api/manager.ts:514` `hasSession()` | 只表示「子进程已注入凭证」，不表示凭证仍有效 |
| 账号列表（UI 唯一真源） | `platform-auth/main/index.ts:405` `getAccounts()` → `IAccount.IPlatformAccount.status` | 三态 `guest / loggedIn / expired`，定义完整 |
| 渲染层「是否可用」 | `renderer/utils/platform-account.ts:105` `isAccountUsable()`（只认 `loggedIn`） | ✅ 已经是正确的收口，但只被左上角下拉使用 |
| 渲染层「已登录平台列表」 | `core/home-feed/account-daily.ts:59-73`：`getAccounts()` → `filter(status === "loggedIn")` → 再与 `ALLOWED = ["wy","tx","kg"]` 求交 | 逻辑正确，但**写死在日推模块里**，四区没复用 |

结论：**接口已经存在（`PlatformAuth.getAccounts()`），缺的是「按平台取状态 + 能力」的统一封装**，而不是再发明一套登录判定。

### 3.2 建议接口（渲染层唯一入口）

新增 `mf-desktop/src/renderer/core/home-feed/platform-account.ts`（或并入现有 `utils/platform-account.ts`）：

```ts
export type AccountPlatform = "wy" | "tx" | "kg";
export type AccountFeedKind = "guessYouLike" | "userPlaylists" | "userAlbums" | "personalFm";

export interface IPlatformAccountState {
    platform: AccountPlatform;
    status: IAccount.IPlatformAccount["status"];   // guest / loggedIn / expired
    usable: boolean;                                // 仅 loggedIn
    capabilities: Record<AccountFeedKind, "full" | "none">;
}

export function useAccountStates(): { states: IPlatformAccountState[]; refresh: () => void };
export function getAccountState(platform: AccountPlatform): Promise<IPlatformAccountState>;
export function pickFilterPlatforms(states: IPlatformAccountState[]): AccountPlatform[];
```

- ≤10 行签名示意，**不是实现**。
- `capabilities` 来自一份**主/渲染共用的静态常量**（建议放 `src/shared/platform-account/capabilities.ts`），不要在 UI 里写 `if (platform === "tx")`。
- `refresh` 内部订阅 `PlatformAuth.onAccountsChanged`（与 `account-cards.ts:387-404` 现有逻辑一致），登录 / 退出后同时刷新筛选条与四区。

### 3.3 判定规则（必须统一，否则 UI 会自相矛盾）

| 场景 | `status` | `usable` | 筛选条 | 区块 |
| --- | --- | --- | --- | --- |
| 从未登录 | `guest` | false | **不出现** | — |
| 已登录且校验通过 | `loggedIn` | true | 出现 | 按能力矩阵 |
| 曾登录但校验失败 | `expired` | false | **不出现**（但保留「重新登录」入口） | 全部隐藏 |
| 平台无该能力 | `loggedIn` | true | 可以出现 | 该区**整区隐藏** |
| 平台未交付（kw / qishui） | — | false | **不出现** | — |

`expired` 为什么不在筛选条出现：`utils/platform-account.ts:96-107` 已经给出理由 —— 「昵称和头像可能还在，但日推 / 收藏都会鉴权失败，拿它当身份展示会误导用户」。筛选条同理：点了只会看到空区。

### 3.4 tx 的二级健康检查（可选）

qq-api 是**独立子进程**，可能出现「PlatformAuth 显示已登录，但子进程会话注入失败 / 进程卡死」的情况（`docs/qqapi-routes.md:289` 第 17 条记录了子进程卡死）。

建议：`getAccountState("tx")` 在返回前额外调一次桥上的健康检查（若 preload 暴露），或让四区请求的 `error` 字段回传「子进程不可用」并触发一次 `ensureRunning()`。**不要把 `hasSession()` 当成 UI 判定依据** —— 它只回答「会话是否已注入」，不回答「能不能取到数据」。

---

## 4. 平台筛选器方案

### 4.1 显示哪些平台：数据驱动，而不是硬编码

规则（按优先级）：

1. 只取 `usable === true`（即 `status === "loggedIn"`）的平台；
2. 只取「四区至少有一项 `capabilities[kind] === "full"`」的平台；
3. 顺序沿用 `utils/platform-account.ts:25-29` 的 `PLATFORM_LOGIN_ORDER = ["wy", "tx", "kg"]`，保证跨设备 / 跨启动位置稳定。

按当前能力矩阵，**P0 阶段筛选条只会出现一个图标：QQ 音乐**。这不是 bug，而是真实能力决定的：

| 平台 | 四区可用项 | 筛选条是否出现 |
| --- | --- | --- |
| tx | 4 项全有 | ✅ |
| wy | 0 项（只有日推，不属于四区） | ❌ |
| kg | 0 项（日推是 `partial`，不属于四区） | ❌ |

### 4.2 未登录平台：不出现，而不是灰显

两种做法的取舍：

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| **A. 不出现**（推荐） | 筛选条永远只显示「点了有内容」的平台；符合 macOS Dock「只放常用 App」的直觉 | 用户不知道还有别的平台可登录 |
| B. 灰显 + 点击去登录 | 有推广登录的作用 | 满屏灰图标；点开是登录弹窗，与「切换平台」语义冲突；`expired` 与 `guest` 还要再分两种灰 |

**推荐 A**，理由：

1. 需求明确要求「只显示已登录平台的图标」，A 就是字面实现；
2. 登录入口已经在侧栏「添加账号」与左上角品牌菜单里（`PlatformLoginPrompt` 的「去登录」也走同一条路），筛选条不需要承担推广职责；
3. 灰显会引出「为什么灰」「点了会怎样」两类解释成本，而收益只是多一个入口。

补充：若产品坚持要有「发现更多平台」的引导，应在筛选条**右侧**放一个不参与选中态的「+」小按钮（打开 PlatformAuth 弹窗），而不是把未登录平台做成灰图标混在选中组里。

### 4.3 交互规格（参考图三的 macOS Dock 观感）

| 属性 | 规格 |
| --- | --- |
| 容器 | 横向 `inline-flex`，`gap: 10px`，`align-items: center`，高 44px（含 hover 放大空间） |
| 图标尺寸 | 32×32 圆角方块（`border-radius: 9px`），内嵌平台品牌色 + 白色字形 |
| 默认态 | `opacity: 0.72`，无边框，`transform: scale(1)` |
| hover | `transform: scale(1.12)`，`opacity: 1`，`transition: transform 150ms ease, opacity 150ms ease` |
| 选中态 | 白色描边 `box-shadow: 0 0 0 2px #fff`（或 `outline: 2px solid #fff; outline-offset: 2px`），`opacity: 1` |
| 选中 + hover | 两者叠加：`scale(1.12)` + 白描边，不做额外动画 |
| tooltip | 图标**下方** 8px 处，`background: rgba(0,0,0,.78)`，白字 12px，`border-radius: 6px`，`padding: 3px 8px`；延迟 120ms 出现、立即消失；`pointer-events: none` |
| 键盘 | `role="tablist"` + 每项 `role="tab"` + `aria-selected`；左右方向键切换，`Enter/Space` 选中；`:focus-visible` 用同款白描边 |
| 减少动效 | `@media (prefers-reduced-motion: reduce)` 下禁用 `scale` 与过渡，只保留描边 |

tooltip 文案建议：`QQ 音乐` / `网易云音乐` / `酷狗音乐`（用 `PlatformIcon` 的 `PLATFORM_STYLE[platform].label`，见 `components/PlatformIcon/index.tsx:17-24`）。

**不要**在 hover 时改变同级图标的位置（macOS Dock 的「邻居让位」在窗口顶部横条里会抖）；只放大被 hover 的那一个，用 `transform` 不影响布局。

### 4.4 位置：`AccountCards` 内部顶端，与「猜你喜欢」标题同一行

推荐 DOM 结构（描述，不是实现）：

```
.account-cards
  ├─ .account-cards--filterbar          ← 新增：筛选条容器（仅当可用平台 > 1 时渲染）
  │    └─ .account-cards--filter-item  ×N（图标 + tooltip）
  ├─ section 猜你喜欢
  │    └─ header（标题 + 可选「更多」）
  ├─ section 收藏歌单
  ├─ section 私藏专辑
  └─ section 私人FM
```

- 放在**猜你喜欢标题行上方**：与「区块标题」形成 12px 间距，视觉上属于「这一组账号内容」的总开关，不会让人误以为只控制猜你喜欢。
- **不要**塞进「猜你喜欢」的 `<header>` 里：那个 header 有 `justify-content: space-between`（`AccountCards/index.scss:21-27`），塞进去会与右侧「更多」抢位，且切区时标题行高度会跳。
- 只有 1 个可用平台时**整条不渲染**（避免出现「只有一个图标的筛选条」这种无意义控件）。这一点与「只有 tx 一人」的 P0 阶段直接相关：**P0 上线时筛选条不可见，UI 与现在完全一致**，等 wy/kg 补齐接口后自动出现。这是最安全的灰度方式。

### 4.5 切换平台 = 四个区块一起切（明确）

**筛选条控制的是「账号数据源」，不是「猜你喜欢的数据源」。** 切换后：

1. `guessYouLike` / `userPlaylists` / `userAlbums` / `personalFm` 四区的 `platform` 参数**同时**变为新平台；
2. 四区状态一起重置为 `loading`（各自独立骨架屏）；
3. 播放上下文 `recommendPlatform` 跟随当前平台（现在是写死的 `"tx"`，见 `AccountCards/index.tsx:152`；`track-player/index.ts:28` 的类型本来就是 `OnlinePlatform`，可以直接传）；
4. 卡片上的平台角标（`showPlatform`）自然变成新平台，不需要额外处理。

为什么必须一起切：如果只切猜你喜欢，会出现「猜你喜欢是网易云、收藏歌单是 QQ」的混合视图，用户无法判断当前身份；而「收藏」本质是账号维度的数据，混平台没有语义。

### 4.6 缺能力时整区隐藏（以及为什么）

规则：某平台 `capabilities[kind] === "none"` → 该 `SectionShell` 返回 `null`（现有 `SectionShell` 在 `status === "hidden"` 时已经这么做了，见 `AccountCards/index.tsx:65-67`）。

理由（三条，按重要性排序）：

1. **空壳会被误判为故障**：`account-cards.ts:12-21` 的注释已经把 `hidden` 定义为「失败 / 空列表 → 整区不渲染」，用户看到空标题会以为软件坏了，而不是「这个平台没这个功能」。
2. **未登录占位与「无能力」是两件事**：`needLogin` 有明确动作（去登录），`none` 没有任何可做的动作；把 `none` 画成占位卡会引导用户去登录一个已经登录的平台。
3. **四区都有独立骨架 / 独立失败**，隐藏其中一区不会造成布局塌陷（`account-cards` 是纵向 flex + gap，`index.scss:9-15`）。

配套要求：**区块消失后不能留下 `gap` 造成的双倍空隙**。现在 `SectionShell` 返回 `null` 时，flex `gap` 会自动跳过 null 子节点，所以无需额外处理；但如果改成渲染空 `<section>` 就会多出 26px 空隙，实现时不要那样做。

### 4.7 空态与边界

| 情况 | 表现 |
| --- | --- |
| 可用平台 0 个（全部未登录） | 筛选条不渲染；四区按现有 `needLogin` 逻辑显示登录引导（提示文案需按平台参数化，见 5.3） |
| 可用平台 1 个 | 筛选条不渲染；四区直接用该平台 |
| 可用平台 ≥2 个 | 筛选条渲染；默认选中顺序第一的平台（`wy → tx → kg`） |
| 选中平台四区全 `none` | **不应发生**：筛选条的准入条件是「至少一项 full」 |
| 切换后某区返回 `needLogin` | 该区显示登录引导（说明凭证刚失效）；同时触发 `refresh()` 重算筛选条，可能把该平台移出 |
| 切换后请求失败 | 该区 `hidden`，不弹 toast（沿用 `account-cards.ts:291-299`） |
| 快速连续切换 | 必须丢弃过期响应（按平台 + 请求序号做竞态保护，见 5.5） |

---

## 5. 数据层改造建议

### 5.1 现状问题清单

| # | 问题 | 证据 |
| --- | --- | --- |
| 1 | `MeloPlatformData` 是「tx 专用」：返回类型 `platform: "tx"` 写死 | `main/qq-api/data.ts:64-100`（`MeloSong.platform: "tx"`） |
| 2 | 缓存 key 只有区块名，没有平台 | `core/home-feed/account-cards.ts:89`（`Map<AccountCardKind, ...>`）、`:286` |
| 3 | 四区取数只认 qq-api，没有平台参数 | `account-cards.ts:224-266` 四个 `load*` 全部直接 `bridge.get*()` |
| 4 | 映射函数把 `platform: "tx"` 写死 | `account-cards.ts:140 / 160 / 179` |
| 5 | 播放上下文写死 `recommendPlatform: "tx"` | `AccountCards/index.tsx:152` |
| 6 | 收藏专辑独立页也写死 qq-api | `pages/main-page/views/account-albums-view/index.tsx`（`bridge.getUserAlbums`） |
| 7 | 登录占位卡写死 QQ | `components/PlatformLoginPrompt/index.tsx:47 / 53`（`PlatformIcon platform="tx"`、`initialPlatform: "tx"`） |
| 8 | 「更多」入口只对私藏专辑开放，且目标页只支持 tx | `AccountCards/index.tsx:204-218` |
| 9 | 四区每区固定 10 条；tx 猜你喜欢上游固定 15 条、FM 每页 10 条，无法凑满/续页 | `ipc.ts:47-49`、`docs/qqapi-routes.md` 第 6/7 节 |

### 5.2 建议的分派层（新文件，不改旧文件语义）

新增 `mf-desktop/src/renderer/core/home-feed/platform-source.ts`，把「平台 → 取数实现」收口：

```ts
export type AccountPlatform = "wy" | "tx" | "kg";
export type AccountFeedKind = "guessYouLike" | "userPlaylists" | "userAlbums" | "personalFm";

export interface IAccountFeedPage<T> { items: T[]; hasMore: boolean; nextOffset: number;
  needLogin?: boolean; unsupported?: boolean; error?: string; }

export function getAccountFeed<T>(platform: AccountPlatform, kind: "guessYouLike" | "personalFm"): Promise<IAccountFeedPage<IMusic.IMusicItem>>;
export function getAccountFeed(platform: AccountPlatform, kind: "userPlaylists"): Promise<IAccountFeedPage<IMusic.IMusicSheetItem>>;
export function getAccountFeed(platform: AccountPlatform, kind: "userAlbums"): Promise<IAccountFeedPage<IRemoteAlbumBrief>>;
```

（签名示意；重载按 kind 收窄返回类型，避免四处 `as` 断言。）

分派表：

| platform | 四区实现 | 日推实现（不在四区，供「猜你喜欢」降级时参考） |
| --- | --- | --- |
| `tx` | `window["@main/qq-api"]` 四通道（保持现状） | `PlatformAdapter.getAccountDailyRecommend("tx")` |
| `wy` | **无实现** → 返回 `{ items: [], unsupported: true }` | `PlatformAdapter.getAccountDailyRecommend("wy")` |
| `kg` | **无实现** → 返回 `{ items: [], unsupported: true }` | `PlatformAdapter.getAccountDailyRecommend("kg")` |

要点：

1. **`unsupported` 与 `hidden` 必须分开**：`unsupported` 表示「平台没有这个能力」（筛选条层面已知，不应上报为错误）；`hidden` 表示「请求失败 / 空列表」。前者用于开发期断言，后者用于 UI。
2. **类型统一后再渲染**：四区都消费 `IMusic.IMusicItem / IMusic.IMusicSheetItem / IRemoteAlbumBrief`。`toMusicItem / toMusicSheetItem / toAlbumBrief` 现在写死 `"tx"`，应改为「从入参平台透传」，并保留默认值 `"tx"` 以防旧调用点断裂。
3. **不要删 qq-api 的 `MeloPlatformData`**：它是 tx 四区唯一可行实现，且 Folia 资料库 / 点播链路也在用（见 `AGENTS.md` 的 P4-b 记录）。本次只是在它外面加一层平台分派。

### 5.3 `PlatformLoginPrompt` 平台化

现在硬编码 `tx`（`PlatformLoginPrompt/index.tsx:25-60`）：图标 `PlatformIcon platform="tx"`、按钮 `showModal("PlatformAuth", { initialPlatform: "tx" })`、默认文案「登录 QQ 音乐后显示」。

建议加两个可选 props（向后兼容，不传仍是 QQ）：

```ts
export interface IPlatformLoginPromptProps {
    platform?: OnlinePlatform;   // 默认 "tx"
    message?: string;            // 默认按 platform 生成
}
```

这样切到 wy / kg 后，`needLogin` 区块能显示正确的平台图标与登录入口，而不是「网易云区块里写着登录 QQ 音乐」。

### 5.4 缓存策略：按 `platform` 分 key

现状：`cache` 与 `inflight` 都是单 key（`account-cards.ts:89-92`），切平台会直接命中旧平台数据。

建议：

```ts
const cacheKey = (platform: AccountPlatform, kind: AccountFeedKind) => `${platform}:${kind}`;
```

| 维度 | 规则 |
| --- | --- |
| 成功数据 | TTL 5 分钟（沿用 `CACHE_TTL_MS`，`account-cards.ts:45`） |
| `needLogin` | TTL 30 秒（沿用，仅用于挡 StrictMode 双挂载） |
| `unsupported` | **不缓存**（静态能力，不产生请求；直接短路返回） |
| 请求失败 | 不缓存（沿用 `account-cards.ts:28` 的理由） |
| 切平台 | **不重复请求**：命中 `platform:kind` 缓存直接返回；未命中才发 |
| 预取 | **不做**。切到 wy/kg 的前 4 个请求只会得到 `unsupported`，预取没有收益 |
| 失效 | `onAccountsChanged` 时清空**全部平台**的缓存（登录 / 退出可能同时影响多家）；`reload()` 只清当前平台 |

额外收益：现有 `home-feed/index.ts:67-101` 的 feed 缓存已经是 `kind:platforms.join(",")` 的复合 key，本次改动与它口径一致，不会出现两套缓存规则。

### 5.5 竞态保护（切平台必做）

用户快速点 `tx → wy → kg` 时，tx 的慢请求可能在 kg 之后返回并覆盖界面。必须：

1. 每次 `loadAccountCards(platform)` 带一个自增序号；
2. 回调里比对「序号 === 当前序号 && 平台 === 当前平台」才写 state；
3. 或在 hook 里用 `AbortController` + 平台闭包；qq-api 是 `ipcRenderer.invoke`，不支持取消，所以**序号方案更现实**。

这是本次改造**唯一新增的并发正确性要求**，`account-cards.ts` 现有的 `inflight` 合并（`:281-284`）只解决同 key 重复请求，不解决跨平台的乱序返回。

### 5.6 tx 双链路的处置建议（别在本次合并）

| 链路 | 用途 | 建议 |
| --- | --- | --- |
| qq-api `/user/*` | 四区（收藏 / FM / 猜你喜欢） | **保留**，本次只加平台分派 |
| adapter `RecommendFeed` | 首页「每日推荐」卡（跨平台统一） | **保留**，不动 |

不建议本次把 tx 日推统一到 qq-api：`/user/daily-songs` 与 `RecommendFeed` 的数据不同，统一会直接改变首页日推的观感，而且 adapter 的跨平台配额分配（`account-daily.ts:93-170`）依赖三平台同构的返回。**两套并存是当前正确状态，文档记录即可，不要顺手重构。**

---

## 6. 工作量拆解（5 个可独立验收的小步）

估时单位：**人天**（1 人全职）；括号内是「可独立验收的产出」。

### 步骤 1：统一账号状态 + 能力矩阵常量（0.5~1 天）

- 新增 `src/shared/platform-account/capabilities.ts`（静态矩阵，三家 × 四项）。
- 新增 `renderer/core/home-feed/platform-account.ts`：`useAccountStates()` / `getAccountState()` / `pickFilterPlatforms()`。
- 复用 `PlatformAuth.getAccounts()` 与 `utils/platform-account.ts:105` 的 `isAccountUsable`。
- 单测：三态 × 能力矩阵的组合、`expired` 排除、顺序稳定。
- **验收**：不改任何 UI，单测通过；用现有账号调用，输出与手写预期一致（tx 可用、wy/kg 视登录情况）。

### 步骤 2：数据层按平台分派 + 缓存改 key（1~1.5 天）

- 新增 `platform-source.ts`（5.2），tx 走 qq-api、wy/kg 返回 `unsupported`。
- `account-cards.ts` 的 `loadAccountCards(platform)` 加平台参数；缓存 / inflight key 改为 `platform:kind`。
- 三个映射函数改为平台透传。
- 单测：分派表、`unsupported` 不缓存、切平台命中缓存不重复请求。
- **验收**：首页行为与现在**完全一致**（默认 tx）；单测覆盖分派与缓存；`npm test` 全绿。

### 步骤 3：筛选条 UI + 平台图标（1~1.5 天）

- 新增 `components/AccountPlatformFilter`（或 `AccountCards` 内部子组件）：横向图标、hover `scale(1.12)`、选中白描边、下方 tooltip、键盘可操作、`prefers-reduced-motion`。
- 图标复用 `components/PlatformIcon`（`PLATFORM_STYLE` 已有 wy/tx/kg 配色与短名），若 32px 观感不足再单独做一套 Dock 版图标。
- 可用平台 ≤1 时整条不渲染。
- 视觉验收：`tools/cdp-shot.mjs` 截图，对照参考图三（横向、hover 放大、白描边、tooltip）。
- **验收**：P0 只有 tx 时筛选条不可见（首页零变化）；用测试桩注入 2 个平台时，交互与截图符合规格。

### 步骤 4：四区联动 + 登录占位平台化 + 更多页（1 天）

- 切换平台 → 四区一起 `loading` → 按能力隐藏 / 显示。
- `PlatformLoginPrompt` 加 `platform` prop；`AccountCards` 的 `playSongs` 传当前平台给 `recommendPlatform`。
- `account-albums-view` 加平台参数（当前只支持 tx，其他平台显示空态或隐藏入口）。
- **验收**：桩数据下切 `tx → wy`，猜你喜欢消失、收藏歌单/专辑/FM 消失（整区无空壳）、无 26px 双倍间距；切回 tx 数据立即恢复（走缓存，不打请求）。

### 步骤 5：补 wy / kg 账号接口（**4~6 天，本次不排期，仅登记**）

这是真正的成本所在，必须单独立项：

| 平台 | 要补的接口 | 预估 | 风险 |
| --- | --- | --- | --- |
| wy | 猜你喜欢、私人FM、账号收藏歌单、账号收藏专辑 | 2~3 天 | 大概率需要 eapi/weapi 签名；仓库内无现成实现；需真账号实测字段 |
| kg | 猜你喜欢、私人FM、账号收藏歌单、账号收藏专辑 | 2~3 天 | Android 签名 + `token/userid`；`verified = false`，登录链路本身要先补真机验证 |

每家补完后，只需在 `capabilities.ts` 把对应项从 `"none"` 改成 `"full"`，筛选条与四区**自动出现**，UI 不需要再改。

### 汇总

| 范围 | 估时 |
| --- | --- |
| P0（步骤 1~2，行为不变 + 架构就绪） | 1.5~2.5 天 |
| P1（步骤 3~4，筛选条 + 联动，仍只有 tx 可选） | 2~2.5 天 |
| P2（步骤 5，wy / kg 补接口） | 4~6 天 |
| **合计** | **7.5~11 天** |

> 注：P1 结束时用户看到的效果与现在**几乎相同**（筛选条只有一个平台时不渲染）。如果产品要求「上线就能看到多平台切换」，必须先把步骤 5 做完，否则切过去就是空屏。

---

## 7. 风险与未验证项

| # | 风险 / 未验证 | 影响 | 处置 |
| --- | --- | --- | --- |
| 1 | tx 四区的**已登录返回字段未全量实测**（`docs/qqapi-routes.md:254-262`） | 可能出现某字段为空、封面缺失 | 接入前用真账号跑一遍四区，核对 `albumMid / coverUrl / publishDate` 等 |
| 2 | 酷狗 provider `verified = false`（`providers/kg.ts:96`） | 「酷狗已登录」可能是假阳性；扫码落盘未验证 | 先补 kg 登录真机闭环，再谈 kg 个性化 |
| 3 | qq-api 子进程可能卡死（`docs/qqapi-routes.md:289` 第 17 条） | 四区同时变空，但账号状态仍显示已登录 | 请求失败时保留 `error` 字段，UI 静默隐藏；必要时触发 `ensureRunning()` |
| 4 | tx 猜你喜欢固定 15 首，四区上限 10 条 | 无法凑满 10 条以外；无法翻页 | 保持现状（10 条），「更多」入口暂不开放 |
| 5 | tx 推荐歌单只有 qq-api 有，adapter 未实现 | 渲染层若统一走 adapter 会拿到空数组 | 本次不动；若将来做「推荐歌单」多平台，先补 `tx.getRecommendPlaylists` |
| 6 | 网易云个性化接口需要账号 uid / eapi 签名，未验证 | 步骤 5 可能返工 | 先写探针（`tools/probe-*.mjs`）验证匿名 / 登录两种口径再动数据层 |
| 7 | 切平台后 `recommendPlatform` 影响回响统计分桶 | 统计口径变化 | `track-player/index.ts:28` 类型已是 `OnlinePlatform`，只需传当前平台；上线后观察回响数据 |
| 8 | 首页 hero 卡（每日推荐等）与账号四区的平台**是两套逻辑** | 用户可能困惑「上面是网易云、下面是 QQ」 | 本次不改 hero 卡；筛选条只作用于四区，标题区语义需在 UI 上写清（筛选条与四区同组） |

---

## 8. 验收清单

### 架构

- [ ] UI 中不存在 `platform === "tx"` 的硬编码分支（`grep` 可验证）。
- [ ] 四区取数统一走 `platform-source.ts`，tx 仍走 qq-api。
- [ ] 能力矩阵是单一常量，主 / 渲染共用。
- [ ] 缓存 key 含 `platform`，切平台不重复请求。

### 交互

- [ ] 只有 1 个可用平台时筛选条不渲染（P0 首页零变化）。
- [ ] ≥2 个可用平台时：hover `scale(1.12)` / 150ms、选中白描边、下方 tooltip、键盘可切换。
- [ ] 切平台后四区**同时**变化，不出现混合平台视图。
- [ ] 缺能力区块整区消失，无空壳、无残留 gap。
- [ ] `expired` 平台不出现在筛选条。
- [ ] 未登录时四区显示对应平台的登录引导（不是 QQ 文案）。

### 回归

- [ ] `tsc --noEmit` 0 错。
- [ ] `npm test` 全绿（新增：能力矩阵、分派、缓存 key、竞态序号）。
- [ ] 首页在未登录 / 已登录 tx / 双平台桩数据三种状态下截图一致或符合预期。
- [ ] Folia 资料库与点播链路不受影响（`MeloPlatformData` 未改语义）。

---

## 附录 A：代码索引（按主题）

| 主题 | 文件:行 |
| --- | --- |
| tx 四区数据面 | `main/qq-api/data.ts:464 / 556 / 614 / 638 / 668 / 714` |
| tx 四区 IPC | `main/qq-api/ipc.ts:39-45`、`preload/qq-api.ts:15-21` |
| tx 会话注入 | `main/qq-api/session-bridge.ts`（`hasSession` 在 `manager.ts:514`） |
| tx 适配器日推 | `platform-adapter/main/adapters/tx.ts:3032`（`fetchRecommendFeed:2391`） |
| wy 日推 / 推荐歌单 | `platform-adapter/main/adapters/wy.ts:2672 / 2387 / 2357` |
| kg 日推 / 歌单广场 | `platform-adapter/main/adapters/kg.ts:1527 / 859 / 1541 / 1561` |
| kw 能力边界 | `platform-adapter/main/adapters/kw.ts:2492-3009`；`platform-auth/main/providers/kw.ts:21-27` |
| 平台注册表 | `platform-adapter/main/registry.ts:37-43` |
| 账号三态 | `types/account.d.ts:12-31`；`platform-auth/main/index.ts:405` |
| 可登录平台（tier 1） | `platform-auth/main/index.ts:383-390` |
| 平台登录顺序 | `renderer/utils/platform-account.ts:25-29` |
| 账号可用判定 | `renderer/utils/platform-account.ts:105` |
| 首页四区数据层 | `renderer/core/home-feed/account-cards.ts:89 / 140 / 160 / 179 / 224-266 / 286 / 325` |
| 首页四区 UI | `pages/main-page/views/home-view/components/AccountCards/index.tsx:55-94 / 163-234` |
| 四区样式 | `pages/main-page/views/home-view/components/AccountCards/index.scss:9-88` |
| 收藏专辑页（仅 tx） | `pages/main-page/views/account-albums-view/index.tsx` |
| 登录占位卡（硬编码 tx） | `components/PlatformLoginPrompt/index.tsx:25-60` |
| 平台图标表 | `components/PlatformIcon/index.tsx:17-24` |
| 跨平台日推（先例） | `renderer/core/home-feed/account-daily.ts:59-90 / 93-170` |
| feed 缓存复合 key | `renderer/core/home-feed/index.ts:67-101` |
| 播放上下文平台 | `renderer/core/track-player/index.ts:28` |
| tx 上游能力矩阵 | `docs/qqapi-routes.md:254-262`（含「未实测」标注） |
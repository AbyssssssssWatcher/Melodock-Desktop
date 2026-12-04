# qq-music-api 3.3.6 路由实测清单

> 用途：P0-2b 接数据面时**照这份文档写**，不要猜路径/参数。
> 数据来源：`@yakult-green-tea/qq-music-api@3.3.6` 源码（`dist/src/routes/manifest.js` 是唯一路由表）
> ＋ `tools/probe-qqapi-routes.mjs` 逐条真调（Electron 内置 Node 18 + crypto 垫片，端口 19864）。
> 探测日期：2026-11-17。原始响应见 `mf-desktop/.tmp-qqapi-probe/routes.json`（本地临时文件，不入库）。
>
> ## ⚠️ 实测覆盖状态（先看这个）
>
> | 类别 | 覆盖情况 |
> | --- | --- |
> | 公共接口（榜单 / 推荐歌单 / 分类 / 新歌 / 新碟 / 雷达 / 搜索 / 专辑 / 公开歌单 / 歌曲版本 / song/batch） | ✅ **全部真调过**，状态码、条数、字段名都是实测值 |
> | 受保护接口的**未登录**行为 | ✅ 全部真调过（401 / 400 的具体形状见各节） |
> | 受保护接口的**已登录**数据 | ❌ **未实测**：本次探测连续 7 张二维码（每张有效期 3~4 分钟，共约 40 分钟）都没有人扫，无法完成登录；这些接口的返回字段来自**源码推导**，已在各节标注「未实测」，P0-2b 联调时必须先补跑 `node tools/probe-qqapi-routes.mjs --login`（见 12.2） |
> | 参数校验（缺参 / 非法值 / 上限压回） | ✅ 真调过（见第 12.1 节） |

## 0. 通用约定

- **Base URL**：`http://127.0.0.1:<port>`，端口由宿主探测后通过 `MELO_QQ_API_PORT` 传入（子进程每次启动都变，**不能硬编码**）。
- **鉴权**：无 token 即匿名。token 通过三种方式之一携带，优先级：请求头 `x-qq-session` > 查询串 `?cookie=qqmusic_session=<token>` > Cookie `qqmusic_session`。
  用 `x-qq-session` 最安全（查询串会进日志）。
- **两套响应风格**（文档里逐条标明）：
  1. **新路由（标准化）**：成功 `{ code: 200, ...业务字段 }`；失败 `{ code, kind, errorKey, message, retryable }`，HTTP 状态码同步。
     例：`401 {"code":401,"kind":"auth-missing","errorKey":"auth.required","message":"Login required","retryable":false}`。
  2. **老路由（上游原样）**：`{ response: {...} }`，业务码在 `response.code`（`0` 才是成功），HTTP 一律 200（连不上上游才是 500）。
     涉及：`/getAlbumInfo`、`/getSongListDetail`、`/getSongInfo`、`/getLyric`、`/getSinger*`。
- **401 的两种形状**（写解析时别只判一种）：
  - 新路由：见上面那串带 `kind/errorKey` 的对象。
  - `/user/playlist`、`/user/albums`、`/user/liked-songs`、`/user/playlist-detail`：`{"code":401,"message":"Login required"}`。
- **登录态**：扫码成功后 `GET /login/qr/check` 返回 `code: 803` 且带 `cookie: "qqmusic_session=<token>; ..."`；
  token 必须留存并随请求回传，否则即便服务端存了会话也按匿名处理（`request.token` 为空）。
  服务端会话默认只在内存，`QQ_AUTH_SESSION_PATH` + `QQ_SESSION_SECRET` 才落盘（P0-1 已接）。
- **分页约定**：新路由多数是 `offset` + `limit`，返回 `{ total, more }`；`more = offset + 本页条数 < total`。
  `limit` 上限逐接口不同（见各节），越界会被**压到上限**，非法值回落默认值（不报错）。

---

## 1. 收藏歌单

- 请求：`GET /user/playlist?uid=<uin>&favoriteOffset=<n>&playCount=1`（需登录：**是**）
- 参数：
  - `uid`：登录后 `/login/status` 的 `data.profile.uin`。源码里 `queryRaw('uid')` 原样交给上游，**不传也能工作**（上游按凭证认人）；传了更稳。
  - `favoriteOffset`：自建+收藏歌单的翻页游标（正整数才生效；不传＝第一轮）。
  - `playCount=1`：额外算播放量（多一次聚合，默认关）。
- 返回关键字段：`{ code, playlist[], total, more, nextFavoriteOffset?, playCountComplete? }`
  - `playlist[]`：原始上游条目（**已去重**，自建在前、收藏在后）：
    `dissid | tid | dirId`（三种 id 任取其一）、`dissname`、`songcnt`、`creator{nick,uin,encrypt_uin,avatar}`、封面字段 `bigpicUrl | picUrl | picurl | coverUrl`（收藏来的条目由 service 从 `logo` 补成 `bigpicUrl/picUrl`）
  - `nextFavoriteOffset`：只在「读到上限（1000 条/轮）、确实还能继续」时给；空页/重复页不给（再读也是同一件事）。
  - `total` 语义：第一轮且收藏已读完整 → 实际条目数；否则 = 自建数 + 已知收藏数（**不是**精确总数）。
  - `playCountComplete`：只有 `playCount=1` 时可能出现，表示播放量是否都补齐。
- 实测：未登录 → `401 {code:401,message:"Login required"}`（**精简形状**，不是新路由那套）；**已登录未实测**。源码：第一轮 = 自建（`GetPlaylistByUin`）+ 收藏（`CgiGetPlaylistFavInfo`）合并去重。
- 分页：`favoriteOffset` 游标式（**不是** page/limit）：`nextFavoriteOffset` 有值才继续读；`more = bFinish === false`。
- 成本：不带 `playCount` 时只打 2 个上游接口（自建 + 收藏一页）；带 `playCount=1` 会按歌单数量追加请求，**建议只在详情页要播放量时才开**。

## 2. 歌单曲目（分页）

- 请求：`GET /user/playlist-detail?tid=<disstid>&offset=0&limit=100`（需登录：**是**）
  或 `GET /user/playlist-detail?dirid=<dirid>&offset=0&limit=100`（dirid 用于「我喜欢」等特殊目录）
- 参数：`tid` 与 `dirid` **至少给一个**（都不给 → 400 `tid or dirid is required`）；`offset` ≥0 默认 0；`limit` 1..100 默认 100。
- 返回关键字段：`{ code, songs[], total, more, play_cnt? }`
  - `songs[]`：`songlist` 原样条目 → `id, mid, name, title, singer[]{id,mid,name,title}, album{id,mid,name,title}, interval, ...`
  - `playCount=1` 时才带 `play_cnt`（「我喜欢」dirid=201 官方不显示，这里也不给）。
- 实测：缺 `tid`/`dirid` → `400 {code:400,message:"tid or dirid is required"}`（实测）；带参但未登录 → 401；**已登录未实测**（没登录就拿不到自己的 `tid`）。
- 分页：`more = hasmore || offset + songs.length < total`。

### 2.1 匿名读公开歌单（老路由，上游原样）

- 请求：`GET /getSongListDetail/<disstid>`（也接受 `?disstid=`）（需登录：**否**，公开歌单可读）
- 返回：`{ response: { code: 0, subcode: 0, cdlist: [...] } }`
  - `cdlist[0]`：`dissid, dissname, logo, songnum, songlist[], uin, nickname, desc, ctime, mtime, ...`
  - `songlist[]`：`id, mid, name, title, singer[], album{}, interval, ...`（与 playlist-detail 同形）
- 实测：`GET /getSongListDetail/9082901147` → 200，`response.code=0`，`cdlist.length=1`，`songlist.length=111`，`songnum=111`。
- **用途**：`/user/playlist-detail` 只读「自己的歌单」；读别人的/公开歌单用这条（匿名即可）。
- 注意：上游对非公开歌单匿名只给空壳（`code` 非 0），带 token 时 service 会重读一次。

## 3. 收藏专辑

- 请求：`GET /user/albums?offset=0&limit=20`（需登录：**是**）
- 参数：`offset` ≥0 默认 0；`limit` 1..100 默认 20。
- 返回关键字段：`{ code, albums[], total, more }`
  - `albums[]`：`albumMid, albumName, singerName?, coverUrl?, publishDate?, ...`（原始 `albumlist` 条目）
- 实测：未登录 → `401 {code:401,message:"Login required"}`；**已登录未实测**。源码：上游按 `sin/ein` 切片，`data.albumlist` 原样透出。
- 分页：`more = has_more === 1 || offset + albums.length < total`。

## 4. 专辑曲目

- 请求：`GET /getAlbumInfo?albummid=<albummid>`（需登录：**否**）
- 返回（老路由，上游原样）：`{ response: { code: 0, subcode: 0, data: {...} } }`
  - `data`：`mid, name, singername, singerid, singermid, company, publishDate(aDate), genre, lan, desc, total, cur_song_num, list[]`
  - `data.list[]`：`songmid, songid, songname, albummid, albumname, albumid, strMediaMid, singer[], interval, size128, size320, sizeflac, sizeape, size5_1, sizeogg, pay{payplay,paydownload,paytrackprice,...}, rate, isonly, preview, cdIdx, belongCD, ...`
  - ✅ **`data.list[]` 带 `songmid`（字符串）与 `songid`（数字）**，专辑页点播可以直接取；`pay.payplay` 提示是否需付费。
- 实测：`GET /getAlbumInfo?albummid=002KXgNZ3GkJHZ` → 200，`response.code=0`，`data.list.length=2`，`data.cur_song_num=2`，`total=2`。
- 分页：**无分页**，整张专辑一次给全（QQ 侧专辑曲目一般 <100）。
- `albummid` 来源：收藏专辑（`/user/albums`）、新碟上架（`/recommend/new-albums` 的 `albums[].mid`）、搜索专辑。

## 5. 每日推荐

- 请求：`GET /user/daily-songs`（需登录：**是**，无参数）
- 返回关键字段：`{ code: 200, songs[] }`（`songs` 就是上游 `songlist` 原样条目）
- 实测：未登录 → `401 {code:401,kind:"auth-missing",errorKey:"auth.required",...}`；**已登录未实测**。源码：`music.srfDissInfo.aiDissInfo`（dirid=202），条目是上游 `songlist` 原样（含 `mid`/`id`/`name`/`singer[]`/`album{}`）。
- 失败：未登录 401；上游成功但没有歌 → 422（`kind: not-found`）。
- 备注：固定 songlist（dirid=202），**每日 0 点换**；无分页。

## 6. 私人 FM

- 请求：`GET /user/personal-fm?page=1`（需登录：**是**）
- 参数：`page` 1..100（非法值 → 400 `input`）；不传默认 1。
- 返回关键字段：`{ code: 200, songs[] (10 首), station: "personal-fm", page, more, nextPage?, paginationLimitReached? }`
  - 与 `/recommend/radar` 同形，额外多 `station` / `nextPage`。
- 实测：未登录 → `401 {code:401,kind:"auth-missing",...}`；**已登录未实测**。源码：复用 radar 协议，`songs` 条目与榜单歌曲同形。
- 分页：`page` 递增；`more=true` 且 `page<100` 时给 `nextPage`；到 100 给 `paginationLimitReached: true`。
- ⚠️ 不自动重发失败请求（`maxRetries: 0`），超时就自己重试。

## 7. 猜你喜欢

- 请求：`GET /user/guess-you-like`（需登录：**是**，无参数）
- 返回关键字段：`{ code: 200, songs[], extras? }`（条数由源码固定 `num:15` 决定，**已登录未实测**）
- 实测：未登录 → `401 {code:401,kind:"auth-missing",...}`；**已登录未实测**。源码：`music.radioProxy.MbTrackRadioSvr.get_radio_track`（`id:99, firstplay:1, num:15`）。
- 相关：
  - `GET /user/guess-you-like/modes`（需登录）：模式目录，返回 `{ code, primaryModes[], scenes[], recommended[] }`，
    每项 `{ id, name, cover, poolId? }`（`poolId` 直接喂给 `/tracks?pool=`）；**带任何 `id/page/cursor/mode/scene_id/pool_id` 参数都会被拒**（400）。
  - `GET /user/guess-you-like/tracks?pool=<poolId>`（需登录）：按模式取 **5 首**；`pool` 必须是 `^[1-9]\d{0,9}$`。
- ⚠️ 上游 `num` 再大也只回 15 首（`num:15` 写死在 service 里）；要更多只能多次调用/换模式。

## 8. 推荐歌单（广场）

- 请求：`GET /recommend/playlists?limit=25`（需登录：**否**；有会话就带账号口径，没会话匿名）
- 参数：`limit` 1..60 默认 25（>60 压到 60）。
- 返回关键字段：`{ code, playlists[], more }`
  - `playlists[]`（已标准化）：`tid, title, desc, picurl, songnum?, play_cnt?, creator{uin?,encrypt_uin?,nick?,avatar?}`
- 实测：`limit=5` → 5 条，`more=true`（上游 `HasMore`）。
- 分页：**没有 offset**（上游 `From` 只能 0）；`more` 仅供参考，不能当续读依据。

## 9. 榜单

### 9.1 榜单列表

- 请求：`GET /recommend/toplists`（需登录：**否**，无参数）
- 返回：`{ code, groups[] }`
  - `groups[]`：`id, name, toplists[]`（实测 4 组：巅峰榜(6) / 地区榜(9) / 特色榜(11) / 全球榜(4)）
  - `toplists[]`：`id, title, intro, period, updateType, updateTime, total, listenNum, cover, preview[]{rank,title,singer}`
- 实测：200，`groups.length=4`，第一个榜单 `id=62`（飙升榜，`period=2026-11-17`，`total=100`）。
- **topid 从这里的 `groups[].toplists[].id` 取**，不要写死。

### 9.2 榜单详情

- 请求：`GET /recommend/toplist?id=62&period=&offset=0&limit=20`（需登录：**否**）
- 参数：`id` 必填（正整数）；`period` 可空（`^[0-9_-]{0,20}$`，地区榜是 `2026_46` 这种周）；`offset` ≥0；`limit` 1..100 默认 20。
- 返回：`{ code, toplist{id,title,intro,period,updateType,updateTime,total,listenNum,cover}, songs[], total, more, ranks[]{songId,rank,rankType?,rankValue?}, history{year[],subPeriod[]}? }`
- 实测：`id=62&limit=5` → `songs.length=5`，`total=100`，`more=true`，`ranks.length=5`，带 `history`。
- 分页：`more = offset + songs.length < total`（`total` 缺失时不给 `more`）。

## 10. 相似歌曲（给定 songid）

- 请求：`GET /song/similar?id=<数字 songid>`（需登录：**是**）
- 参数：`id` 必须是**纯数字 songid**（`^\d{1,15}$`，QQ 的 `songid`，**不是 songmid**）。给 mid 会 400。
- 返回：`{ code, songs[] }`，每项是上游 `track` 原样条目：`mid, id, name, title, singer[], album{mid,name}, interval, ...`
- 实测：未登录 → `401 {code:401,kind:"auth-missing",...}`（**鉴权先于参数校验**：`id=abc` 也是 401）；**已登录未实测**。源码：`music.recommend.TrackRelationServer.GetSimilarSongs`，item 取 `vecSongNew[].songs[].track`。
- 相关：`GET /song/related-playlists?id=<数字 songid>`（需登录）→ `{ code, playlists[]{tid,title,picurl,songnum?,play_cnt?,creator{nick}} }`
- ⚠️ **songid 与 songmid 是两套 id**。宿主侧只有 mid 时必须先换 id：
  - `POST /song/batch`，body **`{"songs":[{"mid":"<songmid>"}]}`**（1..20 首，可带 `id`）→
    `{"code":200,"partial":false,"results":[{"index":0,"code":200,"song":{"id":718475,"mid":"0027oMO61wWi55","name":"发如雪",…}}]}`
  - **匿名即可用**（实测 200），所以「点播放前换 songid」不会额外要求登录。
  - 单首也可以走 `/getSongInfo/<songmid>`（老路由，`{response:{...}}`）。
  - 这是 P0-2b 最容易踩的一格。

## 11. 最近播放（**确认：没有专用接口**）

- 结论：**本包没有「最近播放列表」端点**。可替代的只有两条「按统计口径」的：
  1. `GET /user/listening-rank?range=day|week|month|year&date=&token=`（需登录）
     - 返回：`{ code, range, date?, from?, token?, items[]{track{...}, listenCount} }`（**本人**听歌排行，不是时间序播放流）
     - `date` 格式：`range=day|week` → `YYYYMMDD`；`range=month` → `YYYYMM`；`year` 不接受 `date`。
     - 其它参数（`uin/page/cursor/offset/limit/type/version`）一律 400。
  2. `GET /user/daily-songs/history/dates` + `GET /user/daily-songs/history?date=YYYY-MM-DD`（需登录）
     - `dates`: `{ code, dates: ["2026-11-16", ...] }`
     - `history`: `{ code, date, songs[] }`（只给每日推荐的 30 首，不是播放记录）
- 实测：未登录 → 两条都是 401；**已登录未实测**。
- **建议**：F 的「最近播放」用 **MD 本地历史**兜底；QQ 侧只能拿「听歌排行」当近似。

---

## 12. 其它实测可用（公共，不登录）

| 能力 | 请求 | 实测 |
| --- | --- | --- |
| 歌单分类 | `GET /recommend/categories` | 200，`groups[0].categories[]` = `{id,name}`（首个 `id=59 经典`） |
| 分类下歌单 | `GET /recommend/category-playlists?id=59&page=1&limit=5` | 200，`playlists[]{tid,title,desc,picurl,play_cnt,creator}`，`total=986`，`more=true`；`page` 1 基，`limit` ≤40 |
| 新歌速递 | `GET /recommend/new-songs?area=5` | 200，`songs.length=48`，`areas[]{id,name}`（6 个地区）；`area` 默认 5 |
| 新碟上架 | `GET /recommend/new-albums?area=1&limit=3` | 200，`albums[]{mid,name,singers,id,publishDate,trackCount}`，`total=4137`，`more=true` |
| 推荐雷达（匿名） | `GET /recommend/radar?page=1` | 200，`songs.length=10`，`more=true`（**匿名也有数据**，F 探索可当兜底） |
| 搜索 | `GET /search?keyword=<kw>&type=song|album|playlist|singer&page=1&limit=3` | 200，`items[]`（**上游原始字段**）：song 命中 `998` 条、album `496`、singer `11`、playlist `299`；singer 条目 `{singerMID,singerName,singerPic,songNum,albumNum,mvNum}`，album 条目 `{albummid,name,pic,publish_date,id}` |
| 热词 | `GET /search/hot` | 200，`hotkeys[]{keyword,title,description}`（30 条） |
| 登录能力 | `GET /login/channels` | 200，`data{channels,sessionMode,configured,features}`（node 运行时含 `qq` 通道） |
| 推荐雷达分页 | `GET /recommend/radar?page=2` | 200，仍然 10 首、`more=true`（**匿名可翻页**） |
| 听歌排行 | `GET /user/listening-rank?range=day` | 401（需登录） |
| 包含某歌的歌单 | `GET /song/related-playlists?id=<songid>` | 401（需登录） |
| 猜你喜欢模式 | `GET /user/guess-you-like/modes` | 401（需登录） |
| 喜欢歌曲 | `GET /user/liked-songs?offset=0&limit=100` | 401 `{code:401,message:"Login required"}`（精简形状） |
| 歌曲版本 | `GET /song/versions?mid=<songmid>` 或 `?id=<songid>` | 200，`songs.length=10` |
| 专辑详情 | `GET /getAlbumInfo?albummid=` | 见第 4 节 |
| 公开歌单详情 | `GET /getSongListDetail/<disstid>` | 见 2.1 |

---

## 12.1 参数校验（实测）

| 场景 | 实际结果 |
| --- | --- |
| `GET /user/playlist-detail`（无 `tid`/`dirid`） | 400 `{"code":400,"message":"tid or dirid is required"}` |
| `GET /recommend/toplist`（缺 `id`） | 400 `{"code":400,"kind":"input","errorKey":"input.invalid","message":"Invalid request","retryable":false}` |
| `GET /search?type=bogus` | 400（同上 `input.invalid`） |
| `GET /recommend/playlists?limit=999` | **200，被压到上限 60 条**（`playlists.length=60`、`more=false`）——不报错 |
| `GET /user/personal-fm?page=0` | 401（**鉴权先于参数校验**，未登录看不到 400） |
| `GET /song/similar?id=abc` | 401（同上） |
| `GET /user/guess-you-like/modes?id=1` | 401（同上） |

> 结论：**受保护接口的「参数错误」只有登录后才能被观察到**；未登录时一律 401。P0-2b 的错误处理不要把 401 当成参数错误。

## 12.2 已登录态怎么补（P0-2b 联调第一件事）

```powershell
# 在 mf-desktop 目录下；用手机 QQ 扫 .tmp-qqapi-probe/login-qr.png
node tools/probe-qqapi-routes.mjs --login --login-wait=1500
```

- 扫码成功后脚本会**自动**把第 1/2/3/5/6/7/10/11 节跑一遍并把结果追加进 `.tmp-qqapi-probe/routes.json`；
  按本文档各节的「未实测」条目对照填即可。
- 登录态落在 `%TEMP%\melo-qqapi-routes\auth-session.json`（密钥是探针专用固定串），下次不带 `--login` 也能复用。
- 没有扫码条件时**不要**凭空写字段：`/user/playlist` 的 `v_playlist[]`、`/user/albums` 的 `albumlist[]`
  都是上游原样透出，字段名以实测为准（本包不做标准化）。

## 13. 登录流程（实测代码路径）

```
GET /login/qr/key                          → 200 {code:200,data:{unikey}}（48 位）
GET /login/qr/create?key=<unikey>          → 200 {code:200,data:{qrimg:"data:image/png;base64,..."}}
GET /login/qr/check?key=<unikey>  （轮询）  → code: 801 待扫描 / 802 已扫码待确认 / 803 成功 / 800 过期
                                             803 时 body 带 cookie: "qqmusic_session=<token>; ..."
GET /login/status                          → 200 {code:200,data:{profile?}}（没 profile 就是未登录）
GET /login/channels                        → 200，描述本运行时支持的通道（node 下含 qq/wechat）
GET /logout                                → 200（需 token）
```

- 轮询间隔 2s 足够；`802`（已扫码待手机确认）实测**未观察到**（本次没有任何扫码），按 QQ 官方语义它会出现。
- **803 之后必须重新取 token**：`Set-Cookie` 里也有 `qqmusic_session`，两者等价。
- 二维码有效期**实测约 3~4 分钟**（4 张码都在第 3~4 分钟回 800），过期要重新 `qr/key` + `qr/create`，且受第 15 节第 14 条的 429 退避约束。

---

## 14. 登录前后能力矩阵

| 能力 | 未登录 | 已登录 |
| --- | --- | --- |
| 收藏歌单 `/user/playlist` | 401 `{code:401,message:"Login required"}` | **未实测**（源码：`v_playlist[]` 原样） |
| 歌单曲目 `/user/playlist-detail` | 400（缺 tid）/ 401 | **未实测** |
| 公开歌单 `/getSongListDetail/<id>` | ✅ 200 | ✅ 200 |
| 收藏专辑 `/user/albums` | 401 | **未实测** |
| 专辑曲目 `/getAlbumInfo` | ✅ 200 | ✅ 200 |
| 每日推荐 `/user/daily-songs` | 401 `auth-missing` | **未实测** |
| 私人FM `/user/personal-fm` | 401 `auth-missing` | **未实测** |
| 猜你喜欢 `/user/guess-you-like` | 401 `auth-missing` | **未实测** |
| 推荐歌单 `/recommend/playlists` | ✅ 200（匿名口径） | ✅ 200（账号口径） |
| 榜单 `/recommend/toplists` + `/toplist` | ✅ 200 | ✅ 200 |
| 相似歌曲 `/song/similar` | 401 `auth-missing` | **未实测** |
| 最近播放 `/user/listening-rank` | 401 | **未实测** |
| 日推历史 `/user/daily-songs/history*` | 401 | **未实测** |

---

## 15. 坑 / 注意事项

1. **songid ≠ songmid**：`/song/similar`、`/song/related-playlists` 只吃数字 `songid`；`/getAlbumInfo`、`/getLyric`、`/song/versions` 吃 `mid`。宿主内部是 `platform:id`，跨接口前先换。
2. **参数大小写**：查询串参数全是**小写**（`albummid`、`disstid`、`songmid`、`keyword`、`pool`）。但**返回体字段**有大小写混杂：`albumMid`（收藏专辑）、`mid`（新碟/榜单歌曲）、`dissid`/`dissname`（歌单）、`HasMore`（只出现在上游，已被服务层转成 `more`）。
3. **`uid` 是数组**：`queryRaw('uid')` 在重复参数时给数组（上游行为），不要假设单值。
4. **老路由一律 HTTP 200**：`/getAlbumInfo`、`/getSongListDetail` 失败也是 200，必须看 `response.code === 0`。
5. **401 形状两套**（见第 0 节）：`/user/playlist|albums|liked-songs|playlist-detail` 是精简版，其它新路由是带 `kind/errorKey` 的完整版。
6. **`/song/similar` 匿名会被服务层直接挡成 401**；上游本身在匿名时也回「code 0 + 空清单」，所以**别指望绕过登录拿到相似推荐**（这是与网易云最大的差异点之一）。
7. **推荐歌单不能续读**：`From` 只能 0，`more` 只是一个上游提示位。
8. **`/recommend/radar` 匿名可用**（10 首/页），是「没登录时的探索」唯一可用的个性化入口。
9. **日推/日推历史至少 30 首**；`/user/daily-songs` 上游成功但 0 首会回 422（不是 200 空数组）。
10. **`/user/playlist-detail` 默认 limit=100**：一次 100 首不带分页也行，但 JSON 会很大（本地无所谓）。
11. **限流**：实测连续 ~20 次调用（含 5 次 musicu 写读）没有触发限流；但 `qr/create` 连打会 502 `failureStage=mqtt-listener`（spike 记录），**不要并发建码**。
12. **VIP / 付费**：本次**未验证**账号权益对 `/getMusicPlay`（播放地址）、`/song/batch`（歌曲详情带 `pay.payplay`）的影响；`/getAlbumInfo` 已确认会带 `pay{payplay,paydownload,paytrackprice}` 供前端判断。P0-2b 取址前必须先看 `pay.payplay`。
13. **Node 18 必须加 crypto 垫片**：`resources/qq-api/index.cjs` 已处理；绕过入口直接 require 包会让扫码 100% 失败。
14. **二维码有本地退避**：一张码过期（800）或建码失败后，`/login/qr/key` 会直接回 **429**：
    `{"code":429,"message":"QR login is temporarily backed off","retryAfterMs":14503,"failureStage":"qr-key","failureReason":"local-backoff"}`
    —— **必须按 `retryAfterMs` 等，不要热循环**（实测连打两张码就触发）。这也是「重新登录按钮连点没反应」的根因。
15. **二维码有效期实测约 3~4 分钟**（800 早于文档里写的 2 分钟）；过期只能重新 `qr/key` + `qr/create`，且受第 14 条退避约束。
16. **FM / 相似 / 猜你喜欢都不重试**（service 里 `maxRetries: 0`），上游一次超时就返回失败，宿主侧自己决定退避重试。
17. **子进程可能整体卡死**：实测遇到一次 —— 长时间二维码轮询 + 上游挂起后，连 `/recommend/toplists`（平时 350ms）都 25s 超时，事件循环被阻塞。宿主必须靠 P0-1 的 `health()` + `ensureRunning()` 兜底重启（只重启子进程，不重启整个应用）。
18. **二维码自动换码会把上游拖进退避**：连续出第 2 张码后 `/login/qr/key` 直接 429（见第 14 条），探针必须按 `retryAfterMs` 退避；宿主做「重新登录」按钮时同样要节流。
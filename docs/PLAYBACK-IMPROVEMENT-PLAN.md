# 播放链路改进方案（PLAYBACK-IMPROVEMENT-PLAN）

> **性质**：只出方案，不改代码、不改 src。
> **依据**：`docs/PLAYBACK-PIPELINE.md`（task 122 全链路调研）、task 123（6 现象诊断）、task 124（LX Music 2.12.7 / LiziAir 1.1.5 生态调研）。
> **口径**：工期一律用「迭代轮次 + 日历时间」，**禁止人日/人周**。
> **日期**：2026-12-02。

---

## 0. 结论先行（TL;DR）

- **推荐方案 B「中等重构（取址调度器）」**；把方案 A 的**回归修复**作为 B 的第 0 阶段必须先落地（A 是 B 的子集）。
- 方案 C「两段式播放链」**暂不做整包**，只保留为 B 之后的可选增量，用 feature flag 默认关闭。
- 方案 B 直接命中 6 个现象的全部直接根因：**整首总预算 + 可取消 + 先查源再跨平台 + 探测不污染主缓存 + 预加载低优先/不计熔断 + 提示聚合 + 跨平台同歌去重**；风险可控，约 3–4 周。
- 需要用户拍板 7 个选项，见第 7 节。

---

## 1. 问题 → 根因映射

### 1.1 根因编号（后续复引用）

| 编号 | 根因 | 证据 | 代码可证 |
| --- | --- | --- | --- |
| **R1** | 取址是「平台 → 源 → 档位」三层**纯串行**，且**无整首总预算** | `resolve-orchestrator.ts:710 / 822 / 835`；单源预算 `SOURCE_RESOLVE_TIMEOUT_MS = 10s`（`:70`）、同源所有档位共享 10s（`:833`） | ✅ |
| **R2** | **超时不取消底层请求**，被丢弃的请求仍占 host 串行锁 | `withSourceTimeout`（`:104-135`）注释明确「超时不会真正取消」；`callMusicUrl` 只传 `(sourceKey, musicInfo, quality)` 不传 `signal`（`lx-runtime/main/index.ts:360-366`） | ✅ |
| **R3** | **生产不传 signal/priority**，预加载与首播共用一把 host 串行锁且不可抢占 | `request-bridge.ts:378-385` `withHostLockAndRetry(host, task, {maxRetries…})` 无 `signal`、无 `priority` | ✅ |
| **R4** | **先搜后查源**：跨平台时先 `matchMusicItem` 再 `getSources`，目标平台一个源都没有也会白发一次搜索 | `resolve-orchestrator.ts:717-748`（match）先于 `:750`（getSources） | ✅ |
| **R5** | 跨平台匹配**未命中不缓存**，每首重复付费搜索；且匹配**无超时包装**（适配器 HTTP 默认 15s） | `cross-match.ts:24-34`「null 不缓存，只缓存命中」 | ✅（缓存）；超时值需真机 |
| **R6** | 单条重试只传 `skipCache`、**未传 `skipPlaybackCache`** → 重试仍命中同一坏缓存 | `media-source/index.ts:682` `{ skipCache: true }` | ✅ |
| **R7** | `cacheRetriedKey` 是**会话级**、不复位 → 单曲本次会话可能永久不可播 | `track-player/index.ts:305, 432-433` | ✅ |
| **R8** | **探测成功也写 `ResolveCache`**（`finalizeResolve` 无 `probeMode` 判断），挤占 200 条 LRU | `finalizeResolve` `:689-702`（`if(!skipCache) resolveCache.set` 无 probeMode 判断） | ✅ |
| **R9** | 预加载失败按**普通规则计熔断**，与文件头「不计熔断」相反 | `preload-queue.ts:298` 调普通 `resolve`；文件头 `:15` 写 aborted 不计，但真实失败会走普通失败统计 | ✅ |
| **R10** | 预加载只订阅 `MusicChanged`、提前 2 首；队列 `addNext/remove/append` 后**不重算** | `preloader.ts:96-102,135-156` | ✅ |
| **R11** | `AudioController` 无 `waiting/canplay/stalled/buffered`；`Buffering` 只在起播前手工置一次 | `audio-controller.ts:48-90`；`playIndex:661` | ✅ |
| **R12** | 歌词与取址并行；外平台歌等 resolve meta 最多 **2.5s**；跨平台搜词**全局串行 1.5s、平台冷却 60s、排队超 8s 直接丢弃**；预加载歌词先占队列 | `lyric-source.ts:155`；`social-search.ts:34-36,99-114` | ✅ |
| **R13** | **E27 档位回归**：`currentQuality` 可能被写成原生档位并持久化，重启后 `buildSourceLadder` 的 `cap=-1` → 声明了 qualitys 的源阶梯为空；且缓存键 quality 变化 → 全 miss | `track-player/index.ts:676,1991-1993` + `:571,607` + `quality-map.ts:337-352` | ✅（机制）；脏值需真机 |
| **R14** | 搜索页跨平台同名**不去重**：`dedupKey` 含 `platform`，4 平台同歌各一条进队列 | `search-view/hooks/search-ranking.ts:90-102`（`platform` 参与 key） | ✅ |

### 1.2 6 现象 × 根因

| 现象 | 主要根因（代码可证） | 需真机证 |
| --- | --- | --- |
| **① QQ 歌极慢 + 队列 4 首同歌** | R1（无总预算，tx→wy 两层 × 多源 × 多档）、R2/R3（超时不取消、锁不可抢占）、R4（换 wy 先白搜）、R14（跨平台不去重，播放全部入 4 条） | 实际耗时分布里 lx 慢 / 跨平台搜索 / 网络 Cookie 谁占主因；4 首同歌是否确由搜索页产生 |
| **② 汽水刷歌几乎全失败、连跳、多条提示** | R1（汽水自身无源→逐首对 wy/tx/kg 全平台全源全档串行）、R4（先搜后查源白搜）、R9（预加载计熔断把源打挂→主动播放秒失败）、R12/Toast 每首一条（无聚合）、连跳 3 次暂停（`:450-462`） | 汽水候选的平台分布；熔断计数是否真被预加载打满 |
| **③ 波点全靠酷狗、分钟级/永不播** | R1 + R4（`[bodian,wy,tx,kg]` 白搜，最终落 kg）、R5（未命中不缓存→每首重复付费）、R2/R3（被丢弃请求占锁→后续首歌排队） | 每首实际卡在哪个平台/源；是否 in-flight 锁未释放 |
| **④ 切走再切回能播** | R7（`cacheRetriedKey` 不复位）、R6（重试命中坏缓存）、失败状态粘住（meta/熔断未清） | 首次失败时是取址失败还是缓存地址放不出；`cacheRetriedKey` 实际 key 组成 |
| **⑤ 歌词长时间不出、切回就有** | R12（等 meta 2.5s + 搜词排队 8s 过期 + 预加载歌词占队列 + 失败不缓存） | 不显示时是「wait 2.5s」还是「排队 8s 过期」占主因 |
| **⑥ 以前能播现在不能** | R13（E27 档位回归→空阶梯 + 缓存键 quality 变化）、R8（探测污染缓存） | `currentQuality` 实际值是否已是 `flac/master`；缓存 miss 比例 |

---

## 2. 三套可选方案

### 2.1 方案 A —— 最小修（只修回归，不动架构）

**范围（只治「回归 / 明确缺陷」）**
1. **E27 档位回归**：`currentQuality` 固定只存用户档位；启动检测到原生档位脏值 → 回落 `defaultQuality` 并清脏值（一次性 migration）。
2. **预加载计熔断（R9）**：预加载走「不计熔断」的取址变体（失败只记 debug，不写 `playFailures`/breaker）。
3. **不可取消 / 锁（R2/R3）**：`callMusicUrl` 支持并透传 `AbortSignal`；`withHostLockAndRetry` 透传 `signal/priority`；超时后释放锁。
4. **重试坏缓存（R6/R7）**：`retryFailure` 补传 `skipPlaybackCache`；`cacheRetriedKey` 在手动重试/切歌时复位。
5. **Toast 聚合（最小版）**：短窗口内相同失败文案去重。

**改动面**：`track-player/index.ts`、`media-source/index.ts`、`preload-queue.ts`、`request-bridge.ts`、`lx-runtime/main/index.ts`、`quality-map.ts`、`resolve-orchestrator.ts`（小幅）。约 6–8 个文件 + 单测。
**风险**：低。全是缺陷修复，不改循环结构与缓存语义；唯一用户可感知变化是「重启后档位从原生档位回落到用户档位」。
**预期效果**：现象 ④⑥ 基本消除；现象 ①②③ 部分缓解（锁/熔断修好少卡几首），但**没有总预算、没有快速降级、没有跨平台去重**，QQ 慢、刷歌失败、波点靠 kg 仍会复现。
**工期**：2–3 迭代轮次 ≈ 3–5 日历天。

### 2.2 方案 B —— 中等重构：取址调度器（✅ 推荐）

在 A 全部之上，新增「取址调度器」统一预算/取消/降级/缓存语义：

1. **整首总预算 + 快速降级**：每首取址设总超时；**同平台短预算 5s**，失败才进入跨平台（预算 6s、最多 2 目标）。
2. **先查源再跨平台（R4）**：跨平台前先 `getSources(target)`，**无源直接跳过、不搜索**；匹配加 3s 超时包装（R5 补「未命中负缓存」短 TTL，避免每首重复付费）。
3. **探测与主缓存分离（R8）**：`finalizeResolve` 增 `probeMode` 判断，探测成功**不写** `ResolveCache`；只写播放缓存可用性标记。
4. **预加载调度（R2/R3/R7/R9/R10）**：显式 `priority:"low"` + 可被主动取址抢占；signal 贯穿可取消；失败不计熔断；队列 `addNext/remove/append` 后**重算**预加载。
5. **失败提示聚合**：一次用户操作一次提示；刷歌单首失败静默、连续失败达阈值一次概览。
6. **刷歌快速模式**：单首 6s 预算、自动连跳上限提高且静默、失败跳过不弹多条。
7. **歌词（R12）**：等 meta 上限 1.5s、失败负缓存 60s、预加载歌词让位、歌词搜索与社交数字分队列。
8. **队列/搜索跨平台同歌去重（R14）**：见第 3 节第 10 项。

**改动面**：`resolve-orchestrator.ts`、`preload-queue.ts`、`request-bridge.ts`、`lx-runtime/main/index.ts`、`media-source/index.ts`、`track-player/index.ts`、`preloader.ts`、`platform-priority.ts`、`cross-match.ts`、`cross-match-provider.ts`、`search-ranking.ts`、`social-search.ts`、`lyric-source.ts` + 失败提示 UI + 设置项（feature flag）。约 15–18 个文件，含新增纯函数与单测。
**风险**：中。触及取址主路径，需保住 `exactNative`/切档语义与「源优先、档位在内」的既定顺序；缓存键语义变更有一次性冷启动（用双读迁移消化）；跨平台同歌去重可能误合并（用时长/专辑弱证据 + flag 兜底）。
**预期效果**：6 现象全面改善。QQ 首播不再堆叠平台×源×档位；刷歌连续可播、失败提示收敛；波点不再固定落 kg；切回必能播；重启必能播；歌词可控降级。
**工期**：6–9 迭代轮次 ≈ 3–4 周（A 的回归修复算第 0 阶段，约占 2–3 轮）。

### 2.3 方案 C —— 激进重构：两段式播放链

在 B 之上再做：
1. **两段式起播**：先取「低档/直链」秒开出声（目标 <1.5s），后台异步升级到用户档位，拿到高码率后**无缝切换并保留进度**。
2. **媒体元素预载**：对下一首用独立 `<audio preload>` 预加载媒体（不预先取址），配合双 deck 交叉淡化（借鉴 LiziAir）；直链过期重解析 + 跳回原进度（3.5s/6s 看门狗）。

**改动面**：`track-player/index.ts` 播放状态机（双 deck / 无缝换源）、`audio-controller.ts` 大改、预加载改媒体元素、直链过期看门狗。约再 +8–12 文件。
**风险**：高。「无缝换源」极易出卡顿 / 跳回 / 双声源；直链过期重解析与现有 `lastGoodTrack` 回退冲突；对现有播放状态机改动面大，回归面广。
**预期效果**：首播更快、最终音质一致；但相对 B 的边际收益小（B 已能到 3s 级），复杂度陡增。
**工期**：12–18 迭代轮次 ≈ 2–3 个月。
**结论**：**不整包上**；作为 B 之后的独立增量，feature flag 默认关，先做 spike 验证「无缝换源」可行再决定。

---

## 3. 推荐方案 B —— 逐项决策

| # | 决策项 | 结论 |
| --- | --- | --- |
| 1 | **同平台优先 / 预算** | **保留**同平台优先（音质、元数据、歌词最准）。同平台阶段**总预算 5s**（同平台内多源共享，不按源累加）；单源单次 ≤4s。 |
| 2 | **跨平台触发 / 匹配超时** | **仅在「同平台全部失败」（无源 / 全熔断 / 全源失败）后触发**；**先查目标平台是否有可用源，无源直接跳过不搜索**（修 R4）。跨平台阶段总预算 6s、最多 2 个目标平台；**匹配超时 3s**（包装适配器默认 15s）；未命中写**负缓存 5 分钟**（R5 补充）。 |
| 3 | **每首总超时 / 播放器加载超时** | 取址**总预算 12s**（正常）/ **6s**（刷歌快速模式）；播放器拿到 URL 后 **15s 未 playing 判失败换源**；缓冲卡顿 >5s 置 `Buffering`，>15s 判 `stalled` 换源（补 R11）。 |
| 4 | **是否逐档探测 / 何时 / 是否写缓存** | **不做逐档全量探测**。单源内从用户档位往下，**第一个返回 URL 且轻探测（64KB 头 + 时长/试听判定）通过**的档位即用。**仅手动切音质时**才逐档探测（`tier-probe`）。**探测结果一律不写主 `ResolveCache`**（修 R8），只写播放缓存可用性标记。 |
| 5 | **预加载：优先级/抢占/取消/计熔断/提前几首** | 显式 **`priority:"low"` 且可被主动取址抢占**；`AbortSignal` 贯穿到 `callMusicUrl`（修 R2/R3）；预加载失败**不计熔断**（修 R9）；提前**地址 2 首、歌词 2 首**（保留），但**仅空闲时预取、不阻塞首播**；队列 `addNext/remove/append` 后**重算**（修 R10）。 |
| 6 | **失败提示聚合** | **一次用户操作只弹 1 次**（去重键 = 批次/操作 id）；单首失败**静默**；连续失败达阈值（刷歌 2 首、普通队列 3 首）弹 1 次概览并带「重试」入口。 |
| 7 | **刷歌连续可播** | 单首预算 **6s**；**自动连跳上限 5**（原 3；用户主动切歌重置计数）；失败跳过**不弹多条**；一批失败率超阈值弹 1 次概览 + 「换一批」；候选池只纳入「有可用音源覆盖」的平台歌。 |
| 8 | **歌词：等待上限 / 失败 TTL / 预加载让位** | 等 resolve meta 上限 **1.5s**（原 2.5s）；失败**负缓存 60s**（原不缓存）；**预加载歌词让位**（低优先/可取消，不占 8s 丢弃队列）；歌词搜索与「社交数字」**分队列、歌词优先**；切歌/手动刷新可重试（修 R12）。 |
| 9 | **重启档位回归修复** | `currentQuality` **只存用户档位**（`low/standard/high/super`），**永不写原生档位**；原生实际档位另存 `resolveMeta.nativeQuality` 仅作展示；启动 migration 把脏值回落 `defaultQuality`；**缓存键 quality 维度固定为用户档位**，并对旧键**双读兼容**（新键 miss 时回读旧键并迁移重写），避免全量冷启动。 |
| 10 | **队列同歌去重口径** | **展示去重 + 取址去重分离**：①搜索/榜单聚合按「归一歌名 + 歌手 +（时长弱证据）」「同一首歌跨平台合并为 1 条展示项」，内部保留各平台源作为取址候选；②队列入队按同一归一 key 去重；③「播放全部/随机/整表入队」不再把 4 平台同歌各放一条。**默认开启**，feature flag 可关回「按平台分条」。 |

---

## 4. 验收指标（可量化 + 取数日志字段）

| 指标 | 目标 | 取数字段 |
| --- | --- | --- |
| QQ 歌首播 P95 | **≤ 3s**（点击 → `playing`） | `[resolve] progress` 的 `elapsedMs` + `main.log` 时间戳；`attempt.verdict` |
| 单首取址总耗时 P99 | ≤ 12s（正常）/ ≤ 6s（刷歌） | 同上 `budgetMs/elapsedMs` |
| **重启后首播成功率** | **100%**（同批歌重启前后 AB 对比） | `[boot] currentQuality.before/after` + `attempts` 阶梯非空 |
| 单曲失败后重试恢复 | 30s 内重试可恢复 | `retryFailure` 日志 + `skipPlaybackCache` 生效标记 |
| 跨平台只在同平台全失败后触发 | 日志顺序：同平台 `noSource`/`fail` 之后才出现跨平台 `match` | `attempt{platform, verdict}` 序列 |
| 探测不污染主缓存 | probeMode 请求后 `resolveCache` 条目数不增 | `[resolve] probe` 前后 cache size |
| 预加载可抢占 | 用户取址前 `preempted` 计数 > 0 且不影响播放 | `[preload] {state, preempted, failed, breakerCounted}` |
| 刷歌连续失败 | 连续失败 **≤1 首**才提示 | 刷歌批次 id + 失败计数 |
| 一批 10 首成功率 | ≥ 8/10（弱网另计） | 批次统计 |
| 歌词（外平台）P95 | ≤ 4s；切回恢复 ≤ 1s（负缓存命中） | `[lyric] {waitMs, attempts, hitPlatform, elapsed}` |
| 缓存命中率 | 重启后同歌命中率 ≥ 90% | `mediaCache hit/miss` 计数 |

日志埋点建议统一前缀：`[resolve]`、`[preload]`、`[lyric]`、`[boot]`、`[dedupe]`，每条带 `platform/sourceId/quality/elapsedMs/budgetMs/verdict`，便于 P95 聚合。

---

## 5. 风险与回滚

| 改动 | 用户可感知变化 | 风险 | 回滚方式 |
| --- | --- | --- | --- |
| E27 档位语义 | 重启后档位可能从原生档位（flac/master）显示回用户档位（super） | 中 | `playback.currentQualitySemantics` flag 关闭走旧逻辑 |
| 缓存键 quality 维度 | 一次性 cache miss（双读迁移可消化） | 低 | flag 关闭回旧键 |
| 跨平台同歌去重 | 搜索/榜单条目数变少（4 平台同歌合 1） | 中（可能误合并） | `playback.dedupeAcrossPlatforms` 关闭 |
| 失败提示聚合 | 单曲失败不再逐条弹 | 低（个别用户想看到每首） | `playback.aggregateFailureToast` 关闭；保留「详细面板」 |
| 刷歌连跳上限 3→5 | 弱网下连跳更久才停 | 低 | 配置项可调 |
| 探测不写缓存 | 无明显变化（更准） | 低 | — |
| 两段式（若做） | 起播先低档、随后升档 | 高 | `playback.twoStageQuality` 默认关 |

**建议 feature flag 清单（走现有 AppConfig，`default-app-config.ts`）**
`playback.resolveSchedulerV2`（B 总开关）、`playback.perSongBudgetMs`、`playback.samePlatformBudgetMs`、`playback.crossPlatformAfterSamePlatformOnly`、`playback.matchTimeoutMs`、`playback.probeWritesResolveCache`（默认 false）、`playback.preloadLowPriority`、`playback.preloadCountsBreaker`（默认 false）、`playback.dedupeAcrossPlatforms`、`playback.aggregateFailureToast`、`playback.currentQualitySemantics`（v2）、`playback.lyricWaitMs`、`playback.lyricNegativeCacheMs`、`playback.twoStageQuality`（默认关）。
所有 flag 默认值取「新行为」但可一键回旧；代码保留旧 `resolveMusicUrl` 分支一个版本，flag 关闭走旧路径。

**用户设置兼容**：修 E5 后 `whenQualityMissing` 对 lx 真正生效（此前硬编码 `lower`）；修 E6 后 `crossPlatformResolve` 真正可关（此前实际一直开）。需在设置页/更新说明里注明。

---

## 6. 实施任务拆分建议（只列清单，不发布）

- **T1 回归修复包（A）**：E27 档位语义 + migration、预加载不计熔断、取消信号贯穿（`callMusicUrl`/`withHostLockAndRetry`）、`retryFailure` 补 `skipPlaybackCache` + `cacheRetriedKey` 复位。→ `track-player/index.ts`、`media-source/index.ts`、`preload-queue.ts`、`request-bridge.ts`、`lx-runtime/main/index.ts`、`quality-map.ts`、`resolve-orchestrator.ts`。
- **T2 取址调度器预算与降级**：整首总预算、同平台 5s 预算、跨平台预算、先查源再跨平台、匹配 3s 超时 + 负缓存。→ `resolve-orchestrator.ts`、`platform-priority.ts`、`cross-match.ts`、`cross-match-provider.ts`。
- **T3 探测与缓存语义**：`finalizeResolve` 判 `probeMode` 不写主缓存；缓存键 quality 维度固定 + 双读迁移。→ `resolve-orchestrator.ts`、`media-source/index.ts`、`media-cache/renderer.ts`。
- **T4 预加载调度**：low 优先级、抢占、signal 可取消、不计熔断、队列变化重算。→ `preload-queue.ts`、`request-bridge.ts`、`preloader.ts`、`bootstrap.ts`。
- **T5 失败提示聚合 + 刷歌策略**：批次去重、刷歌快速模式、连跳上限、失败概览。→ `track-player/index.ts`、`media-source/index.ts`、刷歌 `controller.ts`、Toast。
- **T6 歌词等待与负缓存**：wait 1.5s、负缓存 60s、预加载让位、搜词与社交数字分队列。→ `lyric-source.ts`、`social-search.ts`、`track-player/index.ts`。
- **T7 队列/搜索跨平台同歌去重**：`dedupKey` 去 platform + 时长弱证据 + 合并候选源。→ `search-ranking.ts`、队列入队去重、`queue-append.ts`。
- **T8 Feature flag + 设置项 + 迁移**：所有 flag 落 `default-app-config.ts` + 设置页开关 + 脏值 migration。
- **T9 真机基线与验收**：埋点日志、P95 采集、重启 AB 对比、弱网刷歌压测。
- **T10（可选）两段式/媒体预载 spike**：仅做可行性验证，默认关。

依赖：T1 先行（B-0）；T2/T3/T4 可并行（均触及取址主路径，需串行合并）；T5/T6/T7 相对独立；T8 贯穿；T9 最后。

---

## 7. 需要用户拍板的选项

1. **跨平台同歌去重是否默认开启？**（合并 4 平台同歌为 1 条展示项，会减少搜索/榜单可见条目数；不合并则队列仍可能出现多平台同歌）——建议默认开。
2. **刷歌自动连跳上限是否从 3 提到 5？**（弱网下会在更久之后才停并提示）——建议提到 5。
3. **缓存键语义变更**：接受一次性冷启动，还是必须做「双读旧键迁移」（更稳但实现稍重）——建议双读迁移。
4. **重启后档位从原生档位回落到用户档位**是否可接受（首次可能在音质标签上看到变化）——建议接受并做一次性说明。
5. **失败提示「一操作一次」的粒度**：是否保留一个可查的「本次失败明细」面板（给需要逐首排查的用户）——建议保留。
6. **预加载条数是否从 2 提到 3–4**（更流畅但增加流量与风控面）——建议先维持 2，灰度观察后再定。
7. **两段式（先低档秒开再后台升档）是否现在纳入**（收益边际小、风险高）——建议暂不纳入，作为 B 之后独立增量。

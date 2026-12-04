# 音源管理重构 + 播放优先级 —— 只读设计

> 状态：**设计稿（未改任何代码）**。本轮只产出文档与导图，落地需另行立项。
> 基准：`mf-desktop` 当前工作区（1.1.10 之后的 1.2.0 开发态）。所有行号以本轮读取为准。

---

## 0. 结论摘要

1. **用户要的「源 × 平台开关」其实已经存在**：`IScriptSource.sourceId = ${scriptId}::${sourceKey}`（`src/types/source.d.ts:26`），一个源天然只属于一个平台，所以「源×平台开关」= 现有的 `setSourceEnabled`（`src/shared/source-registry/main/index.ts:427-441`），**不需要新字段**。
2. **要新增的是三样东西**：平台总开关、两级排序模式（平台路由 / 平台内源）、以及按尝试记录的运行统计。前两者放 `private.sourceRouting`（config.json），统计放独立的 `userData/source-stats.json`（**不要写 config.json**，否则每次取址都会触发配置广播）。**（V2 口径：统计窗口 100 → 最近 10 次，平台摘要 = best-source，见 §4.2 / §4.2.1）**
3. **播放优先级只需改一处入口**：`resolve-orchestrator.ts:964-967` 现在调用 `getPlatformPriority(item, { crossPlatformResolve })`，**没传 `enabledPlatforms`**（该选项在 `platform-priority.ts:56-62` 已定义但未被接线）。把「启用的平台白名单 + 路由顺序」从这里注入，整条取址链（含预加载）自动一致。
4. **平台内源顺序不需要新机制**：编排层 `resolve-orchestrator.ts:989` 通过 `deps.getSources(platform)` 拿源，后者 = `buildOrchestratorSources` → `resolveByPlatform`，已按 `order` 升序（`src/shared/lx-runtime/main/index.ts:283-287, 635-646`）。因为源只属于一个平台，**全局 order 与平台内 order 等价**，手动拖动只需对「该平台的 sourceId 子集」重新编号。
5. **「最近 100 次」有现成底座但语义不同**：`resolve-attribution.ts:54` 已有 `RESOLVE_ATTRIBUTION_LIMIT = 200` 的内存环形缓冲，但它只记「一次取址的最终结果」，**不含每次源尝试**；要做「请求次数/成功率/平均延迟」必须补一份按尝试记录的环形统计（`onProgress` 已有 start/ok/fail，见 `resolve-orchestrator.ts:312-349`）。
6. **默认值可以做到「零行为变化」**：`platformRoute.mode = "auto_success"`，但新装无样本 → 全部「样本不足」→ 回退到 `manualOrder`（初始化成旧的 `UNIVERSAL_POOL` 顺序），于是升级后第一次播放的候选顺序与今天完全一致。
7. **一键更新**：`source-manager-view/index.tsx:192-289` 已支持 `.js` 直链自动装、`.json` 清单反查、其余开浏览器。新增的只是「识别标准 GitHub 仓库 URL → 查 releases/latest → 找 .js asset」。

---

## 1. 现状取证（设计与改动的锚点）

### 1.1 音源管理页

| 现状 | 位置 | 对本次需求的意义 |
| --- | --- | --- |
| 整页滚动（不是容器内滚动） | `views/source-manager-view/index.scss:4-10`（`.source-manager-container { overflow-y: auto }`） | 需求 1 要改成「页面不滚、卡片容器内滚」 |
| 卡片列表是单列 flex | `index.scss:98-102` | 需求 1 要改两列（宽≈容器一半） |
| 卡片圆角 16px | `index.scss:105-115` | 已满足「卡片圆角」 |
| 卡片展示 名称 + 版本 | `index.tsx:782-796` | 已满足，保留 |
| 卡片还展示 作者 / 平台+档位 / 描述 | `index.tsx:797-831` | 需求 1 要求**移除**平台/档位，作者/描述建议一并移除（拍板点外的细节） |
| ↑↓ 调整优先级 | `index.tsx:835-851` + `moveScript` `601-614` | 需求 3 要**删除**该交互 |
| 5 个管理按钮 | `index.tsx:625-653`（导入文件/压缩包、文件夹、检查全部更新、链接、粘贴代码） | 需求 2 要 +「平台路由」，共 6 个 |
| 脚本级开关 = 逐个源 `setSourceEnabled` | `index.tsx:302-315` | 与「源×平台开关」同一条 IPC，可直接复用 |
| 检查 / 一键更新 | `index.tsx:192-299` | 保留，扩展 GitHub 仓库识别 |
| 页面路由 | `pages/main-page/index.tsx:88-91`（`source-manager`） | 二级/三级页建议做成子路由，不新开窗口 |

### 1.2 排序与持久化

| 现状 | 位置 | 说明 |
| --- | --- | --- |
| 脚本级 order | `source.d.ts:86-87`；`source-registry/main/index.ts:458-500` | 决定管理页卡片顺序（**保留**） |
| 源级 order | `source.d.ts:43-44`；`source-registry/main/index.ts:502-518` | 决定取址顺序（**改造为静态基线**） |
| `sourceMeta[sourceId] = {enabled, order}` | `source.d.ts:114-117`；落 config `private.sourceMeta`（`app-config.d.ts:366`） | 「源×平台开关」直接复用 |
| 运行时覆盖表 | `lx-runtime/main/index.ts:128-132, 623-627` | 启用/排序覆盖内存生效，`setXxx` 立即生效无需重启 |
| 取某平台源 | `lx-runtime/main/index.ts:283-287`（按 order 升序） | 自动排序的注入点 |
| **`IScriptMetaEntry.sources`** | `source.d.ts:89` | **声明了但没被使用**（`toScript` 只读 `sourceMeta`，`main/index.ts:534-548`）→ 本次明确不启用，避免双真源 |

### 1.3 平台顺序 / 跨平台

| 现状 | 位置 | 说明 |
| --- | --- | --- |
| `UNIVERSAL_POOL` 固定池 | `platform-priority.ts:57` | `["wy","tx","kg","kw","qishui","bodian","mg"]`（V2：末尾追加 `mg` 咪咕；仅作自身平台/兜底候选，无搜索适配器故不进 `CROSS_MATCH_TARGETS`） |
| 平台候选顺序 | `platform-priority.ts:79-110` | 自身平台恒第一 + 池 |
| `enabledPlatforms` 选项 | `platform-priority.ts:56-62, 85-88` | **已实现，但调用方没传** |
| 编排层调用 | `resolve-orchestrator.ts:964-967` | 只传了 `crossPlatformResolve` |
| 同平台判定 | `platform-priority.ts:121-127` | 同平台不重新匹配 |

### 1.4 取址编排（预算 / 四档 / 快速路径 / 熔断 / 负缓存）

| 机制 | 常量 / 位置 |
| --- | --- |
| 整首总预算 | `resolve-orchestrator.ts:70` `DEFAULT_TOTAL_BUDGET_MS = 12_000` |
| 自身平台阶段预算 | `resolve-orchestrator.ts:78` `SAME_PLATFORM_BUDGET_MS = 5_000` |
| 单源预算 | `resolve-orchestrator.ts:98` `SOURCE_RESOLVE_TIMEOUT_MS = 10_000` |
| 跨平台匹配超时 | `resolve-orchestrator.ts:81` `MATCH_TIMEOUT_MS = 6_000` |
| 刷歌快速预算 | `shuffle-view/controller.ts:96` `SHUFFLE_RESOLVE_BUDGET_MS = 6_000` |
| MF 四档锚点 | `quality-map.ts:25-30`（low→128k / standard→320k / high→flac / super→master） |
| 原生档位表 | `quality-map.ts:47-57` |
| 快速路径（最多 2 档） | `quality-map.ts:310` `FAST_RESOLVE_MAX_ATTEMPTS = 2`；`324-331` `buildFastSourceLadder` |
| 源熔断 | `source-breaker.ts:25` 阈值 3 次 / `28` 窗口 60s |
| 跨平台负缓存 | `match-negative-cache.ts:24` TTL 60s / `54` 上限 1000 |
| 解析缓存 | `resolve-cache.ts:52` TTL 10min / 200 条 |
| 平台阶段循环 | `resolve-orchestrator.ts:971-1250` |
| 源循环 + 档位阶梯 | `resolve-orchestrator.ts:1133-1240` |
| 熔断检查（源级） | `resolve-orchestrator.ts:1008-1027` |
| 负缓存读写 | `resolve-orchestrator.ts:1049-1105` |
| 结果归因 | `resolve-orchestrator.ts:1253-1282` + `resolve-attribution.ts:32-71` |

### 1.5 本地优先（已存在，不需要重做）

| 步骤 | 位置 |
| --- | --- |
| 已下载（`downloadData`）直接播 | `track-player/index.ts:2283-2296` |
| 本地平台（`local`）直读 | `media-source/index.ts:555-559` |
| 播放缓存命中（`melodock-cache://`） | `media-source/index.ts:561-609` |
| 都没有才走 lx 取址 | `media-source/index.ts:660-704` |
| 预加载（本地歌置 `null` 占位） | `media-source/lx-bridge.ts:110-141`；`preloader.ts:1-30` |

> **结论**：需求「先本地（下载/缓存），没有才走音源」**现状已满足**，本次只需保证新的路由不改动这一段。

### 1.6 统计素材

| 素材 | 位置 | 可用性 |
| --- | --- | --- |
| 每次源尝试的实时事件 | `resolve-orchestrator.ts:312-349`（`phase: start/ok/fail/finish`，带 `sourceId/platform/quality`） | **首选**：补 `elapsedMs` 即可直接聚合 |
| 失败尝试（含 `elapsedMs`） | `IResolveAttempt`，写入点 `549-559`（`recordAttempt`），字段含 `elapsedMs`（如 `753/768/785`） | 有耗时，但只覆盖失败 |
| 结果级归因 | `resolve-attribution.ts:64-71`（内存，上限 200） | 可做「最近」但不含逐源成功样本 |
| 播放失败诊断表 | `db/music-sheet-db.ts:74` `playFailures` | 语义是「播放失败」，**不要**当成功率统计用 |
| 单源计时起点 | `resolve-orchestrator.ts:707` `const startedAt = Date.now()` | 成功路径也在作用域内，可直接产出 `elapsedMs` |

---

## 2. 图 A：界面信息架构

```mermaid
flowchart TB
    A["音源管理（一级页）<br/>路由 source-manager"]
    A --> A1["页面标题<br/>左上：音源管理"]
    A --> A2["管理按钮卡片（6 个）<br/>导入文件/压缩包 · 导入文件夹 · 从链接导入<br/>粘贴代码 · 检查全部更新 · 平台路由（新增）"]
    A --> A3["脚本卡片容器<br/>仅容器内滚动 · 容器/卡片圆角 · 两列布局<br/>卡片 = 脚本名称 + 版本（+ 启用开关 / 检查更新 / 删除）"]

    A3 -->|"点卡片"| B["音源二级页（该脚本）"]
    B --> B1["顶部：该脚本声明支持的<br/>平台 + 音质档位（只读展示）"]
    B --> B2["每个平台一行（该脚本的源）<br/>请求次数 / 成功次数 / 成功率 / 平均延迟<br/>+ 开关：关闭后不再向该脚本请求该平台"]
    B --> B3["底部：删除脚本 / 检查更新"]

    A2 -->|"平台路由"| C["平台路由二级页"]
    C --> C1["每个可播放平台一张卡片<br/>开关（关=不再向任何脚本请求该平台）<br/>+ 请求/成功/成功率/平均延迟"]
    C --> C2["说明文案<br/>排序切换：自动·按成功率 / 自动·按平均延迟（默认成功率）<br/>拖动排序 → 按钮变「手动 · 恢复自动」"]
    C -->|"点平台卡片"| D["平台三级页（该平台）"]

    D --> D1["顶部：说明 + 两种自动排序按钮<br/>（+ 手动拖动 → 手动 · 恢复自动）"]
    D --> D2["该平台下所有音源脚本卡片<br/>脚本名 + 版本 + 请求/成功/成功率/平均延迟<br/>+ 源×平台开关"]

    A3 -.->|"同一份统计口径"| C1
    D2 -.->|"最近 = 最近 10 次播放请求"| B2
```

### 2.1 每页元素清单（实现时照此核对）

| 页面 | 必备元素 | 复用来源 |
| --- | --- | --- |
| 一级 | 标题（左上）、按钮卡片（6 颗）、滚动容器（2 列卡片）、空态/错误态 | 标题与按钮：`source-manager-view/index.tsx:618-653`；卡片：`770-890` |
| 音源二级 | 平台/档位头（复用 `groupByPlatform` + `NATIVE_LABEL`，`index.tsx:84-142`）、每平台一行统计 + 开关、返回 | `setSourceEnabled`（`source-registry/main/index.ts:427-441`） |
| 平台路由二级 | 平台卡片（开关 + 统计）、说明、排序切换（3 态）、拖动把手 | **新增** |
| 平台三级 | 说明 + 排序切换、平台内脚本卡片（开关 + 统计） | 卡片样式复用 `.source-card`（`index.scss:105-115`） |

> 说明：需求原文只对「平台路由二级」明确写了拖动排序；三级页只写「同样有说明与两种自动排序按钮」。本设计按**对称**处理（三级页也可拖动、也会变「手动·恢复自动」），并列为拍板点 ①。

---

## 3. 图 B：播放取址决策流

```mermaid
flowchart TD
    S(["点播 / 自动切歌 / 预加载"]) --> L1{"① 已下载?<br/>musicItem.downloadData"}
    L1 -->|"有"| PLAY["setTrack 播放<br/>file://"]
    L1 -->|"无"| L2{"② 播放缓存命中?<br/>melodock-cache 索引 × 用户档位"}
    L2 -->|"命中"| PLAY
    L2 -->|"未命中"| L3{"③ 本地平台?<br/>platform === local"}
    L3 -->|"是"| PLAY
    L3 -->|"否"| G0{"④ 全局有启用源?<br/>enabled && musicUrl"}

    G0 -->|"否"| E1["WJ-1005<br/>无可用音源 → 提示导入"]
    G0 -->|"是"| Q1["⑤ 档位解析<br/>MF 四档 → 锚点 → 原生阶梯<br/>首次/自动走快速路径（≤2 档）"]

    Q1 --> P0["⑥ 平台顺序<br/>自身平台（若启用）+ 平台路由顺序<br/>过滤已关闭平台"]
    P0 --> STAGE["⑦ 平台阶段循环（同平台→跨平台共用）<br/>总预算 12s / 自身平台阶段 5s"]

    STAGE --> G1{"平台已启用?"}
    G1 -->|"否"| SKIP["零请求跳过<br/>不记熔断 / 不记统计"]
    G1 -->|"是"| G2{"该平台有启用源?"}
    G2 -->|"否"| NOSRC["noSource（WJ-1005）<br/>不计熔断"]
    G2 -->|"是"| SRC["⑧ 源循环<br/>平台内源顺序（auto_success / auto_latency / manual）"]

    SRC --> B1{"源熔断中?<br/>3 次失败 / 60s"}
    B1 -->|"是"| B1S["breakerOpen 跳过<br/>不计统计 / 不计请求"]
    B1 -->|"否"| S1["按档位从高到低请求脚本<br/>单源预算 10s 且 ≤ 剩余总预算"]
    S1 -->|"失败/超时/空地址"| S2["记录 attempt + 熔断计数 + 统计样本"]
    S1 -->|"拿到 URL"| S3{"后缀拦截?<br/>加密容器拒绝"}
    S3 -->|"拒绝"| S2
    S3 -->|"通过"| S4{"流探测通过?<br/>3s，可顺带解析容器头"}
    S4 -->|"否"| S2
    S4 -->|"是"| S5["写解析缓存（10min）<br/>熔断清零 + 记 resolved 源"]
    S5 --> PLAY2["播放"]
    S2 -->|"还有档位"| S1
    S2 -->|"源已用尽"| NEXT["换下一个源（同平台）"]

    NEXT -->|"该平台还有源"| SRC
    NEXT -->|"该平台用尽"| X0{"⑨ 还有下一个平台?<br/>总预算未尽?"}
    X0 -->|"否"| FIN["结束归因<br/>budget / noSource / breaker / probeFailed"]
    X0 -->|"是"| X1{"跨平台?<br/>需要重新匹配"}
    X1 -->|"否"| STAGE
    X1 -->|"是"| X2{"负缓存命中?<br/>源×平台×目标 60s"}
    X2 -->|"命中"| X2S["跳过该匹配<br/>记 noMatch"]
    X2 -->|"未命中"| X3["cross-match（6s 超时 / 严格阈值）"]
    X3 -->|"未命中"| X4["写负缓存 60s → 下一个平台"]
    X3 -->|"命中"| X5["换平台换 id（同平台阶段再走源循环）"]
    X4 --> STAGE
    X5 --> SRC
    X2S --> STAGE
    B1S --> NEXT
```

### 3.1 四档 / 预算 / 熔断 / 负缓存分别落在哪

| 机制 | 在流程图的位置 | 行为要点 |
| --- | --- | --- |
| **MF 四档 + 快速路径** | ⑤ | 用户四档 → 原生锚点（`quality-map.ts:25-30`）；「首次/自动」只试最高 + 下一档（`FAST_RESOLVE_MAX_ATTEMPTS=2`），手动选档/重试走完整阶梯 |
| **整首总预算** | ⑦ 阶段循环 + ⑨ | 12s（刷歌传 6s）；到点**不再开始新平台**，落 `WJ-1017 budget` |
| **同平台阶段预算** | ⑦ | 自身平台多源共享 5s，到点后带 `WJ-1017` 进通用池 |
| **单源预算** | ⑧ | 10s 与「剩余阶段预算」「剩余总预算」取最小值 |
| **源熔断** | ⑧ 入口 | 同源 3 次失败 / 60s 窗口 → 60s 内跳过；**同一首歌同源最多计 1 次**（`resolve-orchestrator.ts:537-547`），避免一首歌把源打到熔断 |
| **后缀拦截** | ⑧ 内部 | 加密容器一律拒绝（`D-23`），计熔断 |
| **流探测** | ⑧ 内部 | 3s；只有探测通过才算成功，写 `resolve-meta` |
| **解析缓存** | ⑤ 之前（本次流程图未画，属「预检查」） | `(platform, id, quality)` → 结果，10min/200 条；`skipCache` 的单条重试会绕过 |
| **跨平台负缓存** | ⑨ | 同一 (源, 源平台, 目标平台) 未命中 60s 内不再搜，避免「一首歌每个源都搜一遍」 |
| **跨源补档** | ⑧ 档位用尽 | 默认 **关**（`playSettings.crossSourceQuality=false`），开了才会继续问下一个源 |

### 3.2 本次必须新增的两个决策点（现状没有）

1. **平台总开关**：流程图 ⑦ 的 `G1`。关闭的平台**零请求**，且不计统计、不计熔断、不弹失败提示（用户主动关的）。
2. **平台路由顺序**：流程图 ⑥。现状是固定 `UNIVERSAL_POOL`；新模型是「自身平台（若启用）→ 路由顺序（auto/manual）」。

---

## 4. 数据模型

### 4.1 设置：`config.json` → `private.sourceRouting`（新增）

> 落在现有 `AppConfig` 体系里，**不新建存储**。类型需加到 `src/types/app-config.d.ts:364-366` 附近。
> 与它并列的是已存在的 `private.scriptMeta`（脚本卡片顺序）与 `private.sourceMeta`（源启用/基线顺序），两者都保留。

```jsonc
{
  "private.sourceRouting": {
    "version": 1,

    // ---- 平台路由（对应「平台路由二级页」）----
    "platformRoute": {
      // 平台顺序的排序模式；新增默认 "auto_success"
      "mode": "auto_success",            // "auto_success" | "auto_latency" | "manual"
      // 手动顺序（platform key 列表）。mode=manual 时生效；
      // 非 manual 时仍然保存，用于「恢复自动」后再次进入手动态时还原。
      "manualOrder": ["wy", "tx", "kg", "kw", "qishui", "bodian", "mg"],
      // 平台总开关。缺省视为 true（不写满也能工作）。
      "enabled": { "wy": true, "tx": true, "kg": true, "kw": true, "qishui": true, "bodian": true, "mg": true }
    },

    // ---- 平台内源顺序（对应「平台三级页」）----
    // key = platform key；缺省整条视为 { mode: "auto_success" }
    "platformSource": {
      "wy": {
        "mode": "auto_success",          // "auto_success" | "auto_latency" | "manual"
        "manualOrder": ["s1::wy", "s2::wy"]   // sourceId 列表（只含本平台）
      }
    }
  }
}
```

**TS 接口（建议放 `src/shared/source-routing/types.ts`）**

```ts
export type RoutingMode = "auto_success" | "auto_latency" | "manual";

export interface IPlatformRouteSetting {
    mode: RoutingMode;
    /** 平台 key 顺序（manual 生效；非 manual 时作为自动排序的兜底/平局基线） */
    manualOrder: string[];
    /** 平台开关（缺省 true） */
    enabled: Record<string, boolean>;
}

export interface IPlatformSourceSetting {
    mode: RoutingMode;
    /** 该平台内 sourceId 顺序（manual 生效） */
    manualOrder: string[];
}

export interface ISourceRoutingConfig {
    version: 1;
    platformRoute: IPlatformRouteSetting;
    /** 缺省平台 = { mode: "auto_success", manualOrder: [] } */
    platformSource: Record<string, IPlatformSourceSetting>;
}
```

**为什么不把「源×平台开关」写进这里**  
`sourceId` 已经含平台（`${scriptId}::${sourceKey}`，`source.d.ts:26`），`private.sourceMeta[sourceId].enabled` 就是「这个脚本的这个平台」的开关。再存一份 = 双真源，迟早对不上。

**为什么不复用 `IScriptMetaEntry.sources`（`source.d.ts:89`）**  
它字段形状看着像 per-source 覆盖，但 `toScript()` 只读 `sourceMeta`（`source-registry/main/index.ts:534-548`），该字段从未被消费。本次明确**不启用**它，避免出现两套真相。

### 4.2 统计：`userData/source-stats.json`（新增小文件）

```jsonc
{
  "version": 1,
  "updatedAt": 1730000000000,
  "keys": {
    // 源维度：sourceId + platform（sourceId 本身已含平台，这里仍带 platform 便于平台聚合与自愈）
    "source:s1::wy@wy": [[1730000000000, 1, 812], [1730000000500, 0, 3010]],
    // 平台维度
    "platform:wy": [[1730000000000, 1, 812], [1730000000500, 0, 3010]]
  }
}
```

- 每个样本是紧凑三元组 `[t, ok, ms]`（`ok: 0 | 1`），避免对象字段名重复占空间。
- **每个 key 最多 10 条**（V2：从 100 收敛到「最近 10 次」，见约束 1；常量 `MAX_SAMPLES_PER_KEY = 10`），超出丢最旧。旧文件里最多 100 条样本，`load()` 按常量裁剪 → 载入即收敛到最新 10 条，**无需迁移脚本**。
- **总 key 数上限 200**（约 60 个源 + 10 个平台 + 余量），超出按 `updatedAt` 淘汰最久未更新的 key。
- 体积估算：200 × 10 × ~22 B ≈ **44 KB 上限**，且正常情况远小于此（只有被真正请求过的源才有 key）。
- **只在主进程读写**（渲染层经 IPC 取），因为取址发生在主进程（`resolve-orchestrator` 在主进程）。
- **写盘去抖 3s + 退出前 flush**；不要每首歌同步写。

**为什么不用 `config.json`**  
`AppConfig.setConfig` 会广播配置变更到渲染层（`private.*` 也在同一份配置里）。取址是高频动作，每首歌都写一次配置 = 无谓的 IPC 广播风暴，且可能触发 UI 重渲染。

**为什么不用 Dexie 表**  
Dexie 在渲染层（`db/music-sheet-db.ts`），取址在主进程；跨进程逐次写 DB 反而更贵，还会把统计混进「可备份的用户数据」白名单里（`db/backup-whitelist.ts`），升级/恢复时行为不可控。`source-stats.json` 明确**不进备份**（属于设备本地运行指标）。

**派生的统计字段（UI 显示用，不持久化）**

```ts
export interface IStatSummary {
    requests: number;      // 样本数（≤10）
    successes: number;     // ok=1 的条数
    successRate: number;   // successes / requests（requests=0 → 0，UI 显示「样本不足」）
    avgLatencyMs: number;  // 只对成功样本求均值（失败耗时无意义，且会把超时拉成 10s）
    sampled: boolean;      // requests >= MIN_SAMPLES(3)
}
```

> `avgLatencyMs` **只统计成功样本**是关键取舍：失败样本包含 10s 超时，把失败算进均值会让「爱超时的源」看起来比实际更慢，而这本来应该由成功率惩罚。

### 4.2.1 平台摘要 = best-source（V2，约束 2）

**口径**：`platformSummary(p)` = 「平台 `p` 下**成功率最高**的那个源」的最近 10 次摘要，**不再是该平台所有脚本的混算**。

- 选择规则（降序）：`successRate` 降 → `avgLatencyMs` 升 → `requests`（样本数）降 → `sourceId` 字典序升（保证结果确定、可测）。
- `platform:<p>` key 仍继续写入（诊断 / 兼容），但**不参与平台排序**；派生函数完全不消费它。
- 无任何源样本的平台 → **不产出**条目（调用方按无样本处理）。
- 派生实现收敛在 `shared/source-stats/summary.ts` 的纯函数 `derivePlatformSummariesFromSourceKeys(statsByKey)`：主进程 `SourceStatsStore.getPlatformSummaries()` 与渲染层 `routing-model.splitRoutingStats()` 的 `byPlatform` **共用同一份算法**，避免「界面顺序」与「实际取址顺序」漂移。
- 性能：`SourceStatsStore` 内带摘要缓存（`record()` / `load()` / `clear()` 置 `summaryCache = null` 失效；命中直接返回浅拷贝），一首歌内多次 `applySourceRouting` 共享同一份缓存，重算成本 O(#keys × 10) 只在每首歌首次读取发生。

### 4.3 排序引擎（纯函数，主进程与渲染层共用）

建议新增 `src/shared/source-routing/rank.ts`（**无 IO、无 React、无 electron 依赖**），供三处共用：

| 调用方 | 用途 |
| --- | --- |
| 主进程 `LxRuntime.buildOrchestratorSources`（`lx-runtime/main/index.ts:635-646`） | 真正取址时的顺序 |
| 主进程 `getPlatformPriority` 的调用点（`resolve-orchestrator.ts:964-967`） | 平台顺序 |
| 渲染层管理页 | **不再复用**（UI V2 W2 起解耦，见下方「UI 展示顺序与取址顺序解耦」） |

```ts
/** 源排序：返回排好序的 sourceId */
export function rankSources(input: {
    sources: Array<{ sourceId: string; baselineOrder: number }>;
    mode: RoutingMode;
    manualOrder: string[];
    stats: Record<string, IStatSummary>;
    minSamples?: number;   // 默认 3
    rng?: () => number;    // V2：可选随机源 [0,1)；不传 = 平局按基线（旧行为）
}): string[];

/** 平台排序：返回排好序的平台 key（不含自身平台的强制前置） */
export function rankPlatforms(input: {
    platforms: string[];
    baselineOrder: string[];   // = 迁移来的 UNIVERSAL_POOL
    mode: RoutingMode;
    manualOrder: string[];
    stats: Record<string, IStatSummary>;
    minSamples?: number;
    rng?: () => number;        // V2：同上
}): string[];
```

**排序键（V2 已实现；必须写死口径，避免两处实现漂移）**

- `auto_success`：`successRate` 降序 → `avgLatencyMs` 升序 → `randomTieBreak` 升序 → `baselineOrder` 升序 → `id`。
- `auto_latency`：`avgLatencyMs` 升序 → `successRate` 降序 → `randomTieBreak` 升序 → `baselineOrder` 升序 → `id`。
- `manual`：`manualOrder` 中的在前（按数组序）；不在数组里的（新增源/新增平台）按 `baselineOrder` 追加到末尾。
- **`requests`（样本数）不再参与排序**（V2 约束 3）：仅用于判断「是否已采样」与展示，防止「先装的源靠请求数长期霸占前排」。
- **随机平局（`rng?`，V2 约束 3）**：两种自动模式在成功率/延迟都相等时，用 `randomTieBreak` 打破平局。`rng` 为可选入参（`() => number`，返回 `[0,1)`），**排序前**为每个条目只取一次 `rng()`（同一 entry 只取一次，保证一次排序内稳定）；**不传 `rng` 时** `randomTieBreak` 恒为 `0` → 退化为「`baselineOrder` → `id`」的旧确定性行为（现有单测 / UI 不受影响）。实际取址传 `Math.random`；UI 预览不传（稳定展示，避免列表抖动）。
- **样本不足（`requests < minSamples`）的项**：排序权重视为「最差」（实现上等价于把 `successRate` 当 `-1`、`avgLatency` 当 `+∞`）。由此得到两个必须成立的性质：
  - **全部都不足**（新装 / 冷启动）→ 所有项权重相同 → 由 `randomTieBreak`（若有）再 `baselineOrder` 决定；未传 `rng` 时即纯 `baselineOrder` 排序 = 旧顺序（§6.2）；
  - **部分不足**（老用户新增了一个源）→ 已采样项在前，新增源落在同一平台的末尾，不会「一装上就抢第一位」；未采样组**内部**同样先按 `randomTieBreak`（若有）再按 `baselineOrder` → `id`。

> 这个口径直接决定「新装 / 冷启动」体验，必须单测锁定（§9 验收）。

#### UI 展示顺序与取址顺序解耦（UI V2 / W2，需求 4）

`rankPlatforms` / `rankSources` **只属于引擎**（`lx-runtime/main/index.ts`）。
渲染层的平台路由页不再调用它们，展示顺序固定为：

| 层 | 平台顺序 | 平台内源顺序 | 是否看统计 |
| --- | --- | --- | --- |
| UI 自动模式 | `UNIVERSAL_POOL` 固定基线（只展示有源的平台） | `source.order` 升序 → `sourceId` 字典序兜底 | **否** |
| UI 手动模式 | `platformRoute.manualOrder` 有效项 → 未列出的按基线追加 | `platformSource[p].manualOrder` 有效项 → 未列出的按 `source.order` 追加 | 否 |
| 引擎取址 | `rankPlatforms` | `rankSources` | **是** |

理由：统计每首歌都会变，若列表跟着重排，卡片会在用户眼前跳位，既难点击也
无法建立「我排好的顺序」的心智模型；而引擎恰恰需要「按实测优先」。让同一份
顺序同时满足两者是不可能的，因此**展示稳定、取址自适应**：

- `routing-model.ts` 的 `buildPlatformRows` / `buildPlatformSourceRows` 分别走
  `orderPlatformsForDisplay` / `orderSourcesForDisplay`，二者都不接收统计；
- 统计（4 项指标）仍原样展示在卡片上，只是**不参与排位**；
- **拖动是进入手动的唯一入口**：`withPlatformRouteManualOrderAndManual` /
  `withPlatformSourceManualOrderAndManual` 一次写入 `manualOrder` + `mode=manual`；
- 状态 chip 只有两种文案：「当前·自动模式」（静态）/「当前·手动模式」（可点击
  恢复自动，**不清空** `manualOrder`）；
- **只有一种自动模式**：历史 `auto_latency` 在 `SourceRegistry.normalizeRouting()`
  一次性迁移为 `auto_success`（平台级 + 平台内源级），避免「界面显示自动、
  引擎却按延迟优先」。`rank.ts` 保留该类型只是为了不动引擎与历史测试。

### 4.4 IPC 增量

| 通道 | 方向 | 说明 |
| --- | --- | --- |
| `@shared/source-registry/get-routing` | 渲染 → 主 | 取 `private.sourceRouting`（含默认值填充） |
| `@shared/source-registry/set-routing` | 渲染 → 主 | 写设置 + 立即推给 `LxRuntime`（不需要重启） |
| `@shared/source-registry/get-source-stats` | 渲染 → 主 | 取聚合后的 `{[key]: IStatSummary}` |
| `@shared/source-registry/clear-source-stats` | 渲染 → 主 | 清空统计（二次确认在 UI） |
| `setSourceEnabled` / `setScriptOrder` / `setSourceOrder` | 已有 | 直接复用（`source-registry/renderer.ts:63-65`） |

**接线点（最小改动）**

1. `source-registry/main/ipc.ts`（现有通道表在 `44` 行附近）加 4 条。
2. `source-registry/main/index.ts` 加 `getRouting/setRouting`，`setRouting` 内调用新增的 `applyRoutingToRuntime()`（与现有 `applyPreferencesToRuntime()` 同构，`233-252`）。
3. `LxRuntime` 增加两个可选依赖：`getSourceRank?(platform): string[]`、`getPlatformRoute?(): { order: string[]; enabled: string[] }`；`buildOrchestratorSources`（`635-646`）与 `resolve`（`964-967`）各用一处。**不要在 `resolve-orchestrator` 里读配置**（它是纯编排，配置必须由调用方转成 `options`，见 `platform-priority.ts:33-34` 的注释）。

### 4.5 轮换探测游标（V2，约束 4）

**目的**：保证每个「启用且声明 `musicUrl`」的源都有被真实调用一次的机会，纠正「排序靠前的源长期霸占请求 → 尾部源永远拿不到样本 → 一旦排到后面就永远排不回来」的幸存者偏差（§7.1）。**串行、不做并发**。

- 状态（内存单例，随 `LxRuntime` 生命周期，**不落盘**）：`Map<sourceId, { attempts, lastAttemptSeq }>` + 单调递增 `seq`。落盘会引入写放大 / 迁移，重启后重新轮换可接受。
- `noteAttempt(sourceId)`：**每次真实源请求**（成功 / 失败 / 超时都算）后调用，`attempts += 1`、`lastAttemptSeq = ++seq`。由 `LxRuntime` 的 `onSourceStat` 回调透传触发。
- `pickCold(candidates, { preferPlatform?, minSamples? })`：在候选里选「最冷」的一个：
  1. `attempts` 升序 → `lastAttemptSeq` 升序（越久没被调用越靠前）；
  2. `preferPlatform`（= 歌曲自身平台）存在时，**优先**从该平台的候选里挑冷源（避免为探测额外付跨平台搜索），自身平台全暖时才从全平台挑；
  3. 若最冷源 `attempts >= minSamples`（默认 `DEFAULT_MIN_SAMPLES = 3`）→ 返回 `null`（已充分采样，本轮不注入，进入**稳态零额外请求**）。
- **注入方式**：`LxRuntime` 每次取址前 `pickCold(...)` 得到一个 `probeSourceId / probeSourcePlatform` 塞进 request；编排层只把它**提升为第一个尝试的 (platform, source)**（把该平台移到 `platforms` 首位、把该源排到该平台 `sources` 首位，仅调整本次请求的局部顺序，不改全局排序）。
- **关闭零请求**：探测平台若被路由关闭（不在 `platforms`）→ **放弃本轮探测**，不注入、零请求（尊重平台总开关）。
- **注入条件**（任一不满足即忽略）：非 `probeMode`、非 `exactNative`、无 `preferredSourceId`、`crossPlatformResolve !== false`。
- **预算封顶**：探测尝试加 `probeAttemptBudgetMs`（默认 `min(samePlatformBudget, 3000)`）封顶，避免为采样拖慢主流程。
- **N 首覆盖**：因为每次挑「attempts 最少 / 最久未调用」，连续 N 次取址（N = 启用源总数）内会依次把每个源选为探测目标一次 → 覆盖每个启用源 ≥ 1 次。
- **回滚开关**：`PROBE_CURSOR_ENABLED`（默认 `true`）可一键关闭，退化为「无探测」。

---

## 5. 与现状的差异（保留 / 改造 / 废弃）

| 现有物 | 位置 | 处置 | 说明 |
| --- | --- | --- | --- |
| `IScriptSource.order` | `source.d.ts:43-44` | **改造（语义）** | 从「唯一取址顺序」降级为「静态基线 order」：自动模式下由 `rankSources` 覆盖（内存计算，**不回写**持久值），样本不足/manual 缺项时仍用它 |
| `private.scriptMeta[scriptId].order` | `source.d.ts:86-87`；`main/index.ts:458-500` | **保留** | 只决定卡片展示顺序。UI 移除 ↑↓ 后不再有写入口，但历史值继续用于稳定排序 |
| `private.sourceMeta[sourceId].enabled` | `source.d.ts:114-117`；`main/index.ts:544` | **保留（直接复用）** | 就是「源×平台开关」；音源二级页每行开关直接调 `setSourceEnabled` |
| `private.sourceMeta[sourceId].order` | `main/index.ts:502-518` | **保留** | 平台三级页「手动拖动」的实现方式：对该平台的 sourceId 子集重新编号（因为源只属于一个平台） |
| `UNIVERSAL_POOL` | `platform-priority.ts:46` | **改造** | 保留为「迁移基线 + 默认手动顺序」，不再是无条件使用的顺序；实际顺序由 `enabledPlatforms` + `platformOrder` 决定 |
| `getPlatformPriority` | `platform-priority.ts:79-110` | **改造** | 新增 `platformOrder?: string[]`；`enabledPlatforms` 已有（`56-62`）但**必须接线**；自身平台若被关闭则不出现在第一项 |
| `enabledPlatforms` 选项 | `platform-priority.ts:85-88` | **启用** | 目前调用方从未传入（`resolve-orchestrator.ts:964-967`），等于死代码 |
| 预加载（preload） | `preload-queue.ts`；`lx-bridge.ts:110-141`；`preloadQueueSize` | **保留** | 预加载与手动播放走同一个 orchestrator，路由自动一致；**不需要**单独实现一套顺序。新增点：预加载的尝试是否计入统计（见拍板点 ④） |
| MF 四档 / `playMusic.defaultQuality` | `app-config.d.ts:154`；`quality-map.ts:25-30` | **保留** | 需求只是「音源二级页展示该音源的平台/音质档位」，是**展示**，不是新配置 |
| `whenQualityMissing` / `crossSourceQuality` | `app-config.d.ts:156,162`；`resolve-orchestrator.ts:260` | **保留** | 与路由正交；不要把「跨平台」和「跨源补档」混为一谈 |
| `download.defaultQuality` / `download.whenQualityMissing` | `app-config.d.ts:309-315` | **保留** | 与本次无关（下载侧） |
| `IScriptMetaEntry.sources` | `source.d.ts:89` | **废弃（不启用）** | 声明了但 `toScript` 不读；本次明确不用，避免双真源 |
| 管理页 ↑↓ | `source-manager-view/index.tsx:835-851`、`601-614` | **废弃** | 需求 3「取消音源上下顺序调整」 |
| 管理页卡片上的「平台/档位」区块 | `index.tsx:803-826` | **废弃（一级页）** | 需求 1：一级卡片只留名称+版本；平台/档位迁到音源二级页顶部 |
| 管理页整页滚动 | `index.scss:4-10` | **改造** | 页面 `overflow: hidden`，由卡片容器 `overflow-y: auto` |
| 管理页单列列表 | `index.scss:98-102` | **改造** | 两列网格（`grid-template-columns: repeat(2, 1fr)`），卡片宽≈容器一半 |
| 统计（新增） | — | **新增** | `source-stats.json` + `SourceStatsRecorder`（挂在 `resolveSourceOnce` 的成功/失败两个出口，`resolve-orchestrator.ts:707-760, 907-940`） |
| 结果归因日志 | `resolve-attribution.ts:64-71` | **保留（不动）** | 它服务「最近一次卡在哪」的诊断；统计是另一套口径，**不要合并** |

### 5.1 唯一必须改的「取址行为」代码点

```ts
// resolve-orchestrator.ts:964-967（现状）
const platforms = getPlatformPriority(request.item, {
    crossPlatformResolve: request.crossPlatformResolve,
    onWarn: deps.onWarn,
});
```

改成（示意）：

```ts
const platforms = getPlatformPriority(request.item, {
    crossPlatformResolve: request.crossPlatformResolve,
    enabledPlatforms: request.enabledPlatforms,      // 新增：平台总开关
    platformOrder: request.platformOrder,            // 新增：路由顺序
    onWarn: deps.onWarn,
});
```

其余预算 / 熔断 / 负缓存 / 档位阶梯**一行都不用改**。

---

## 6. 迁移与默认值

### 6.1 旧设置 → 新模型

| 旧 | 新 | 规则 |
| --- | --- | --- |
| `private.scriptMeta[scriptId].order` | `private.scriptMeta[scriptId].order` | 原样保留（卡片顺序）。UI 不再提供调整入口 |
| `private.sourceMeta[sourceId].enabled` | 同字段 | 原样保留 = 源×平台开关 |
| `private.sourceMeta[sourceId].order` | 同字段 | 原样保留 = 自动排序的**基线 order** |
| 平台顺序（旧为固定 `UNIVERSAL_POOL`，无用户配置） | `platformRoute.manualOrder` 初始化为 `["wy","tx","kg","kw","qishui","bodian","mg"]` | V2：末尾追加 `mg`，其余与旧行为逐项一致 |
| 平台开关（旧不存在） | `platformRoute.enabled` 全部 `true` | 不改变任何现有可播性 |
| 平台内源顺序（旧 = 全局 order） | `platformSource[p].mode = "auto_success"`，`manualOrder` 由该平台现有源按 `sourceMeta.order` 生成 | 冷启动无样本 → 回退 `manualOrder` → 与旧顺序一致 |
| 已导入的脚本 / 源 | 不动 | 不重装、不重扫 |

### 6.2 「默认按成功率」如何做到零行为变化

这是本设计最关键的一处自洽性：

1. 新装 / 升级后第一次启动，`stats` 为空。
2. `auto_success` 排序时，全部条目 `requests < 3` → 视为「样本不足」→ 统一按 `baselineOrder`（= 迁移来的旧顺序）排列。
3. 于是第一次播放的候选顺序 = 今天的行为（自身平台 + wy→tx→kg→kw→qishui→bodian）。
4. 用户播放越多，样本越足，排序才逐步向「真实成功率」迁移 —— 这正好是用户想要的「自动·按成功率」，而不是「新装即乱序」。

**同时必须承认它的代价**：排序会随播放历史缓慢变化。若用户希望「永远是旧顺序」，切到 `manual` 即可（`manualOrder` 已初始化成旧顺序）。

### 6.3 默认值汇总

| 项 | 默认 |
| --- | --- |
| `platformRoute.mode` | `auto_success` |
| `platformRoute.enabled[*]` | `true` |
| `platformRoute.manualOrder` | `["wy","tx","kg","kw","qishui","bodian","mg"]` |
| `platformSource[p].mode` | `auto_success` |
| `platformSource[p].manualOrder` | 该平台现有源按 baseline order |
| 统计样本窗口 | 每 key 10 条（V2 从 100 收敛；`MAX_SAMPLES_PER_KEY = 10`） |
| `MIN_SAMPLES`（参与自动排名的阈值） | 3 |
| 统计写盘去抖 | 3s（+ 退出 flush） |

---

## 7. 风险与取舍

### 7.1 样本不足 / 冷启动 / 幸存者偏差

- **冷启动**：见 §6.2，回退基线顺序，不会出现「新装就乱」。
- **幸存者偏差（最值得警惕）**：排序靠前的源先被试，靠后的源很少有机会累计样本 → 一旦排到后面就永远排不回来。缓解：
  1. 现有编排在「排前源全部失败」时本来就会继续往下试（`resolve-orchestrator.ts:971-1240` 的平台/源循环），所以尾部源仍有样本；
  2. UI 明确显示 `样本 n / 10`，低于 3 标「样本不足」；
  3. 提供「重置统计」，以及（可选）「每 N 次强制探底一次」的探索策略 —— **本轮不做**，列入后续。
- **统计口径污染**：音质探测（`probe`）会故意请求该平台不存在的档位，**必须排除**（`resolve-orchestrator.ts:342-348` 已明确警告）。

### 7.2 脚本切换（更新 / 新增 / 卸载）

- 卸载：现有代码清理 `scriptMeta` / `sourceMeta`（`source-registry/main/index.ts:412-420`）；本次要**追加**清理 `sourceRouting.platformRoute.manualOrder` 与各平台 `platformSource[p].manualOrder` 中的对应 `sourceId`（未知 id 一律忽略，不报错）。
- 更新（覆盖安装）：`scriptId` 通常按 hash/文件名稳定；若 `scriptId` 变化，等价于「旧源消失 + 新源出现」→ 旧统计成孤儿（自然淘汰），新源按 baseline 追加到末尾。
- 新增：不在 `manualOrder` 的源按 baseline 追加；**不要**自动插到第一位。
- 平台卡片：**关闭的平台仍然显示**（否则无法重新打开）。只有「该平台没有任何已安装源」时才从路由页隐藏。

### 7.3 手动顺序 vs 自动排序冲突

- 三态互斥：`mode` 是唯一开关；手动顺序只在 `manual` 生效。
- 拖动即切 `manual`（用户要求「拖动后按钮变『手动·恢复自动』」）。
- 「恢复自动」只切 `mode`，**不清空** `manualOrder`（下次拖动时以它为初始值，体验更好）。
- 自动模式的排序结果**不写回** `manualOrder`（否则「恢复自动→再手动」会丢掉用户原顺序）。
- 两级独立：平台路由页的 mode 与平台三级页的 mode 互不影响（拍板点 ①）。

### 7.4 全部平台关闭 / 全部源关闭

- **尊重用户**：不做「偷偷回退到全部启用」。返回明确错误（复用 `WJ-1005` 语义：无可用源），提示「所有平台已被你关闭，请到 平台路由 打开」。
- **零请求**：关闭的平台不产生任何脚本调用、不计熔断、不计统计、不弹逐源失败。
- 关闭「歌曲自身平台」：自身平台阶段**直接跳过**（不算失败），从路由顺序的第一个启用平台开始跨平台匹配。这是「关闭的平台不再向任何脚本请求」的直接推论。
- 一键「恢复默认」：全部平台开启 + `mode=auto_success` + 清空两级 `manualOrder`（回到基线）。

### 7.5 其它取舍

1. **统计是否持久化**：持久化才能让「自动排序」跨启动稳定；代价是新增一个小文件与去抖写盘。若坚持「不新建任何存储」，退化方案是复用 `resolve-attribution` 的 200 条内存环形缓冲 → 每次启动排序都回到基线（见拍板点 ②）。
2. **自动排序抖动**：10 条窗口 + 最小样本 3 已能抑制大部分抖动；相邻两项成功率相差 1~2 个百分点时仍可能来回换位。**不做**滞后/ hysteresis（会让「自动」不可解释）。平局用 random（或未传 rng 时 baseline）兜底，保证确定性。
3. **`sourceKey` 单值假设**：当前 `IScriptSource.sourceKey` 是单值（`source.d.ts:32`），「源×平台」与「源」等价。若未来出现「一个源支持多平台」，需要把 `sourceId` 拆成 `sourceId@platform`，届时 `source-stats` 的 key 设计（已带 `@platform`）不需要改 —— 这是**刻意**的前瞻。
4. **平台排序改变会不会影响歌单/搜索/漫游的平台清单**？不会：`enabledPlatforms` 只作用于**取址候选**。`RESOLVABLE_PLATFORMS`（`common/constant.ts:53`）与 UI 平台清单是另一套语义，**不要**顺手改（`platform-priority.ts:31-32` 的注释已经警告过）。
5. **GitHub 一键更新的边界**：GitHub API 未认证限流 60 次/小时（按 IP），批量「检查全部更新」串行扫 20 个脚本可能打满；且仓库可能没有 Release、或有多个 `.js` asset。默认策略：只认 **latest release 的 asset**，找不到 → 打开浏览器（与现状一致）。

---

## 8. 需用户拍板的点（8 条）

1. **平台三级页是否也支持「拖动 → 手动·恢复自动」？**  
   需求原文只对平台路由页写了拖动，三级页只写「同样有说明与两种自动排序按钮」。本设计按对称实现。若三级页不需要手动，可省掉一套持久化与 UI。
2. **统计是否持久化？**  
   A. 持久化到 `userData/source-stats.json`（推荐：跨启动排序稳定，文件 ≤ ~440KB）；  
   B. 仅本会话内存（复用现有 200 条归因缓冲，零新存储，但每次启动回到基线顺序）。
3. **「最近 100 次」的口径**  
   A. 每个统计对象（每个源、每个平台）各保留最近 100 次（推荐：每行样本足够，但总存储更大）；  
   B. 全局最近 100 次取址，各行只是子集（更贴字面，但冷门源常为 0 样本）。
4. **预加载 / 音质探测是否计入统计与排序？**  
   建议：**探测一律排除**（必然失败，会污染）；**预加载计入**（它也是真实取址）。若希望「只统计用户主动播放」，则按 `purpose` 过滤 —— 请确认。
5. **关闭「歌曲自身平台」时**：直接跳过自身阶段、走跨平台（推荐，符合「不再请求该平台」）；还是允许「自身平台仍然优先，只是不允许其它歌跨到它」？
6. **升级迁移**：若检测到用户曾手动调整过脚本顺序，是否迁移成 `manual` 保留其顺序？还是统一重置为 `auto_success`（靠「无样本回退基线」保持旧顺序）？
7. **GitHub 更新**：仓库有多个 `.js` asset / 没有 Release 时，回退「打开浏览器」（推荐）还是「尝试从默认分支 raw 拉脚本」？
8. **全部平台 / 全部源被关闭时**：拒绝播放并明确提示（推荐），还是忽略路由、临时回退到「全部启用源」？

---

## 9. 落地切分与验收口径（供后续立项参考）

| 包 | 内容 | 关键文件 | 验收（必须可自动化） |
| --- | --- | --- | --- |
| P1 | 排序引擎（纯函数） | `shared/source-routing/rank.ts`（新） | 单测：冷启动 = 基线顺序；样本不足不越位；平局确定性；manual 缺项追加末尾 |
| P2 | 统计采集 + 存储 | `resolve-orchestrator.ts` 的 `resolveSourceOnce` 成功/失败出口；`source-stats` 主进程模块（新） | 单测：成功/失败/超时都落样本；probe 不落；100 条上限；退出 flush |
| P3 | 平台开关 + 路由顺序接线 | `platform-priority.ts`（`platformOrder`）、`resolve-orchestrator.ts:964-967`、`lx-runtime/main/index.ts` | 单测：关闭的平台零请求；自身平台关闭则从下一个平台开始；`enabledPlatforms` 真正生效 |
| P4 | 平台内源排序 | `lx-runtime/main/index.ts:635-646` | 单测：auto/manual 两种 mode 下 `getSources(platform)` 顺序符合预期 |
| P5 | 一级页改造 | `source-manager-view/index.tsx` + `index.scss` | 快照/交互：容器内滚动、两列、卡片只剩名称+版本、↑↓ 消失、6 个按钮 |
| P6 | 二级/三级页 | 新组件 + 路由（`pages/main-page/index.tsx`） | 交互：开关即时生效（不重启）、统计展示、拖动切手动、恢复自动 |
| P7 | 一键更新（GitHub） | `source-manager-view/index.tsx:192-289` | 单测：仓库 URL → release asset .js；无 release → 浏览器；非 GitHub → 浏览器 |

**全局门禁（沿用仓库惯例）**：`npx tsc --noEmit` 0 错；`node scripts/run-tests.mjs` 全绿；取址相关单测必须覆盖「四档降档 / 快速路径 / 预算耗尽 / 熔断 / 负缓存」不回归（现有用例在 `lx-runtime/main/__tests__/resolve-budget.test.ts`、`quality-fastpath.test.ts`、`r1-regressions.test.ts`）。

---

## 10. 一句话总结

> 「源×平台开关」= 现有的 `sourceMeta.enabled`；「平台内源排序」= 现有的 `order` + 新排序模式；真正的新增只有 **平台总开关**、**两级排序模式** 与 **按尝试记录的最近 10 次统计**。取址行为只需要在 `resolve-orchestrator.ts:964-967` 注入「启用平台 + 平台顺序」，其余预算/熔断/负缓存/档位阶梯原样保留。

---

## 11. UI V2 落地补充（W1–W6）

本节是上面「只读设计」的**落地口径**，只记录已经写进代码的结论；详细推导见 §4.3 与 §5–§7。

### 11.1 排序与展示解耦（需求 4）

| 关注点 | 引擎取址（主进程） | 设置页展示（渲染层） |
| --- | --- | --- |
| 实现 | `rankPlatforms` / `rankSources`（`shared/source-routing/rank.ts`） | `orderPlatformsForDisplay` / `orderSourcesForDisplay`（`routing-model.ts`） |
| 自动模式依据 | 实测统计（成功率 ↓ → 延迟 ↑ → 随机平局 → 基线） | 固定基线（`UNIVERSAL_POOL` / `source.order`），**不读统计** |
| 手动模式依据 | `manualOrder` 有效项 → 基线追加 | 同一份 `manualOrder` → 基线追加 |
| 统计变化时 | 每次取址都可能变化 | **不抖位**，卡片顺序稳定 |

- 页面**不再调用** `rankPlatforms` / `rankSources`：统计只展示（成功率、延迟等），不参与排位。
- 只有一种自动模式：`auto_success`。历史 `auto_latency` 由 `SourceRegistry.normalizeRouting()` 一次性迁移，界面上不存在第二个自动按钮；`rank.ts` 保留该类型只是为了不动引擎与历史测试。
- 拖动是进入 `manual` 的唯一入口；点「当前·自动模式」chip 只把 `mode` 切回 `auto_success`，**不清空** `manualOrder`，用户再次拖动可回到原相对位置。
- UI 状态 chip 仅两态：`source_manager.routing_mode_status_auto` / `routing_mode_status_manual`（三语言齐备）。

### 11.2 咪咕（`mg`）搜索适配器（需求 3）

咪咕是**搜索型平台**：提供「按关键词搜歌曲」，不做链接解析、不做账号、不做取址。

- 能力位：`tier = 1`、`verified = true`、`importSource = false`。
  - 因此它进入 `listAdapters()`（搜索 / 跨平台匹配可用），但**不进导入歌单页的平台下拉**（`listImportAdapters()` 用 `importSource !== false` 排除）。
  - `parseSheet` / `getSheetDetail` 抛 `WJ-2004`，`parseSongId` 恒 `null`，零请求。
- 搜索契约：空关键词零请求；HTTP / 业务码 / 网络失败一律返回空页（`total:0, isEnd:true`）+ `logger.warn`，**永不抛错**，聚合搜索不会被一家拖垮。
- 分页：接口忽略 `pageSize`，每页固定 20 条，`isEnd` 按 20 计算。
- 时长补全（二级接口）：按专辑补 `length`（`mm:ss` / `hh:mm:ss`）；带 6h 缓存 + in-flight 去重 + 单页最多 15 张专辑 + 串行 + 6s 超时，失败降级为 0，不阻断搜索。
- id 口径：对外 `IRemoteSong.id` 取 `copyrightId → contentId → id`；三个 id 全部保留在 `$raw`（`songId` / `contentId` / `copyrightId` / `albumId`），真实脚本联调前不改。
- 目标清单：`CROSS_MATCH_TARGETS` = `wy / tx / kg / qishui / bodian / mg`（含 `mg`、`qishui`）；`RESOLVABLE_PLATFORMS` 仍是六家**不含 `mg`**；`UNIVERSAL_POOL` / `DEFAULT_PLATFORM_ROUTE_ORDER` 含 `mg`，平台路由页共 7 家。
- 图标：`src/renderer/assets/platforms-png/` 下 7 张官方 PNG（wy/tx/kg/kw/mg/qishui/bodian）；`PlatformIcon` 对 `mg` 判定 `kind = native`（PNG 优先，`onError` 降级，最终文字兜底）。

### 11.3 同名脚本去重（需求 6）

- **判定键**：只对「运行时展示名逐字相等」生效（`name` → `platform` → 文件名兜底解析），不看文件名本身；不同 name 的同平台脚本可并存。
- **版本比较**：`version-compare.ts` 纯函数（数字段逐段比较，容错 `v` 前缀 / 非法段），无副作用。

| 新脚本 | 旧同名 | 结果 |
| --- | --- | --- |
| 有版本，且 > 旧最高版本 | 有版本 | **替换**（`replaced`） |
| 有版本，但 ≤ 旧最高版本 / 同版本不同内容 | 有版本 | **保留旧版**（`keptNewer`），新脚本不落盘 |
| 无版本 | 有版本 | **保留旧版**（无法证明更新，不做不可逆删除） |
| 任意 | 无版本 | **替换**（「无 version 用最新导入」） |
| 双方版本不可解析 | — | **保留旧版** |

- **安全顺序**：先注册新脚本，成功后才删除同名旧版；删除失败只标 `replaceFailed`（新旧并存）并记 `warn`，不假装成功。
- **失败回滚**：新脚本注册失败且存在同名旧版 → 清理新文件、保留旧版，返回 `keptExistingOnError`，绝不「升级变砖」。
- UI 用 `replaced` / `keptNewer` / `keptExistingOnError` / `replaceFailed` 给出轻提示。
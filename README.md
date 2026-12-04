# MeloDock

![version](https://img.shields.io/badge/version-1.2.1-blue)
![platform](https://img.shields.io/badge/platform-Windows%20x64-blue)
![license](https://img.shields.io/badge/license-AGPL--3.0-green)
![stack](https://img.shields.io/badge/Electron-25%20%7C%20React-18-lightgrey)

> 本地优先、插件化音源的桌面音乐播放器。

---

## 项目介绍

**MeloDock（简称 MD）是在 [MusicFree Desktop](https://github.com/maotoumao/MusicFreeDesktop) 基础上二次开发的项目**：以 MF 的插件化播放器为底座，集成了**落雪（LX）自定义音源协议**作为音源能力层，并接入 **[Folia](https://github.com/chthollyphile/folia-major)** 作为沉浸式前端；在此之上重写了平台账号托管、跨平台匹配、取址编排、双界面过渡以及安装／卸载流程。

一句话背景：

> **MusicFree Desktop（播放器底座） + 落雪 LX 音源协议（音源能力） + Folia（沉浸式界面） → MeloDock**

MeloDock 是一款面向 Windows 的桌面音乐播放器，目标是把「找歌、听歌、管歌」都留在本地：账号凭证、收藏歌单、播放记录、皮肤设置、歌曲缓存全部存于本机，**不上传任何个人信息**。

经过持续重构，它已演化为一个独立项目（独立品牌、独立版本线与发布渠道），与上游的关系如下：

| | MusicFree Desktop（上游） | MeloDock |
| --- | --- | --- |
| 品牌 | MusicFree | MeloDock（自有 Logo、9 档 ICO、安装与卸载界面） |
| 版本线 | 上游版本 | 独立 `1.1.x → 1.2.x` 版本线 |
| 账号体系 | 由插件自行处理 | 主进程 `platform-auth` 统一托管，凭证经 `safeStorage` 加密落盘 |
| 界面 | 单一界面 | 常规主页 + Folia 沉浸式界面，双模式整页过渡 |
| 安装 / 卸载 | 上游安装方式 | 自研图形安装器 + 图形卸载页 |
| 发布渠道 | 上游仓库 | 本仓库，独立发布 |

本仓库不使用上游的仓库名、徽章与发布渠道；**代码出处、上游许可与作者署名在 README 与 [LICENSE](./LICENSE) 中完整保留**，详见「许可与致谢」。

**当前状态**：自用 + 分享给朋友，源码仓库用于版本管理与技术留存。当前版本 **1.2.1**，仅发布 Windows x64 单文件安装包；1.2.1 已构建完成（337,069,569 B），正在真机验收。

---

## 功能介绍

### 一、音源与播放

- **插件化音源**：播放器本身不内置任何平台音源，搜索、播放、歌词、歌单导入全部由使用者自行提供的落雪（LX）音源协议兼容插件完成；协议兼容层（`src/shared/lx-runtime/`）为本项目自行实现，插件运行在主进程 `node:vm` 沙箱。
- **多平台覆盖**：网易云、QQ 音乐、酷我、酷狗、汽水、咪咕（`migu` / `mg`）等（取决于所装插件）。咪咕已内置搜索适配器，可参与搜索与跨平台兜底尝试。
- **取址流水线**：平台优先级 → 档位降档 → 源遍历 → 后缀拦截 → 流探测 → 双缓存，一次 IPC 返回；`URL 非空` 不算成功，必须 `GET` + `Range: bytes=0-1` 拿到 `206` 且内容非空。
- **音源管理与平台路由**：音源管理一级页可导入 / 启停 / 卸载 / 一键更新脚本；平台路由为桌面双栏布局（左平台、右该平台音源脚本），支持按平台开关与「自动（成功率 / 延迟）／手动」排序。平台卡展示**请求次数 / 成功率 / 平均延迟**三项指标（全应用不再展示「成功次数」）。
- **歌词与封面**：逐行 / 逐字时间轴，支持 QRC 密文解密、占位文案与 base64 / JSONP 等返回形态、封面探测。已修复单段毫秒时间戳与三段 `mm:ss:cc` 时间戳的解析歧义（按文件级消歧，高亮与自动滚动跟随正确）；空歌词状态只显示「暂无歌词」，不再提供搜索歌词按钮。
- **本地文件**：解析 flac / mp3 等元数据与内嵌歌词，支持本地曲库与桌面歌词。

### 二、平台账号与跨平台匹配

- **账号登录**：网易云 / QQ 音乐 / 酷狗 / 汽水有账号体系（酷我仅作音源），QQ 音乐支持手机扫码；凭证加密存本地，数据库只存句柄。汽水登录态改为**真实校验**（进入收藏区 / 切换平台 / 刷新时校验），失效会标记未登录并提示重新登录，网络异常不会误判为掉线。
- **跨平台匹配（三级）**：**强匹配** = 歌名归一全等 + 至少一位歌手相等 + 时长差 ≤5s；**弱匹配** = 歌名核心名高相似（编辑距离 1–2 / 包含 / 拼音）+ 时长差 ≤3s + 版本词一致（不要求歌手相等，用于真名/艺名）；**版本词不一致（Live/伴奏/纯音乐/Remix/片段）硬拒绝**。取址候选池为「自身平台第一 + 通用池 wy/tx/kg/kw/qishui/bodian/mg」，不随当前所在页面漂移；咪咕（`mg`）为后接入目标，要求双方时长已知方可判为命中。
- **结果不合并**：跨平台搜索结果永不合并，Live 版不会被正常版吞掉。

### 三、曲库、歌单与下载

- 本地曲库（Dexie / IndexedDB）、统一歌单表、「我喜欢」、歌单漫游、排行榜、探索页。
- 在线歌单导入、单曲导入、播放队列、随机播放与「刷歌」全屏模式。
- 歌曲下载（音频 + `.lrc` + sidecar），**下载目录与缓存目录分离**。
- **同步减少保护**（`shrink-guard`）：订阅 / 平台收藏全量替换前，若平台侧比本地减少达到阈值（默认 5 首，可在设置中调整，`<= 0` 关闭），会弹窗列出减少的歌曲，由用户选择「本地保留」或「按平台删除」；自动同步不弹窗、不删除，仅标记跳过。

### 四、双界面与视觉体验

- 常规主页（MD）与 Folia 沉浸式界面之间、以及「刷歌 ↔ 常规主页」之间，均为整页高模糊渐变过渡（Folia 前端为 [chthollyphile/folia-major](https://github.com/chthollyphile/folia-major) 的本地 AGPL-3.0 构建产物，离线可用）。
- 迷你模式、桌面歌词、皮肤 / 主题、头像圆形裁剪器、品牌三音符加载动画。
- 品牌图标 16–256 共 9 档 ICO；安装收尾统一修复任务栏 / Alt+Tab / 桌面 / 开始菜单图标并重建图标缓存。

### 五、安装与卸载（自研）

- **图形安装器**：7zSD 单文件安装包，可选安装目录、自动补 `MeloDock` 子目录、检测已装版本并提示升级。
- **图形卸载页**：与安装页同风格，一次确认 + 两个独立勾选项 —— ① 保留账号登录 / 收藏歌单 / 播放记录 / 软件与皮肤设置；② 保留歌曲缓存。**下载歌曲永不删除**。
- 缓存目录与下载目录重合时退化为逐文件清理，绝不整目录删除用户资产。
- 卸载器运行时以解包后的 `resources/app/` 普通目录落地（而非 `app.asar`），绕开 Electron 的 `Invalid package` 问题。

### 六、隐私与数据

- 所有数据存于本机 `userData`；开发版 `localhost:3000` 与安装版 `file://` 是不同 origin，登录态互不相通。
- 软件内**不做自动更新**：设置页「软件更新」仅做手动检测，未配置更新源时提示手动下载安装包覆盖安装；「备份与恢复」当前未开放。
- 卸载时两类数据可分别选择保留或清除，并在确认页显示各自体积与路径。

---

## 技术栈

| 层 | 选型 |
| --- | --- |
| 运行时 | Electron 25 |
| 界面 | React 18 + TypeScript + Sass |
| 构建 | Electron Forge 6 + Webpack |
| 本地数据 | Dexie（IndexedDB）+ 本地 `config.json` |
| 加密 | Electron `safeStorage` |
| 主要依赖 | i18next、music-metadata、hls.js、axios、sharp、better-sqlite3 |
| 安装包 | 7zSD SFX 单文件 + 自研图形安装 / 卸载器 |
| 质量基线 | `npm test`（3256 项）+ `tsc --noEmit` |

---

## 快速开始

### 安装（推荐）

运行 `MeloDock-<版本>-Setup.exe`，按图形安装器提示完成。卸载请走「设置 → 应用和功能」，会打开图形卸载页。

### 本地开发

```bash
cd md-desktop          # 目录名以实际 clone 结果为准（本地目录名可能不同，替换即可）
npm install
npm start
```

> 主进程（`src/main/**`）改动**不热重载**，必须重启应用；渲染层由 Electron Forge dev server 热更。
> Windows 下也可双击工作区的 `启动开发模式.bat`（会临时把 PortableGit 加进 PATH）。

### 构建安装包

```bash
npm run installer
```

产出 `out/make/MeloDock-<版本>-Setup.exe`（单文件，约 317 MB）。构建需要 Git 可用，并可用环境变量 `MELODOCK_INSTALLER_OUT=<目录>` 指定中间输出目录。

### 测试

```bash
npm test
npx tsc --noEmit -p tsconfig.json
```

---

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `src/main/` | Electron 主进程、平台账号、取址编排、窗口管理 |
| `src/renderer/` | React 界面、设置页、歌单、播放条、Folia 挂载 |
| `src/renderer/pages/main-page/views/platform-routing-view/` | 平台路由桌面双栏页（平台列表 + 该平台音源脚本、统计与排序） |
| `src/renderer/core/music-sheet/sync/shrink-guard.ts` | 订阅 / 收藏同步减少保护 |
| `src/renderer/components/PlatformIcon/nativePngLogos.ts` + `src/renderer/assets/platforms-png/` | 平台原生 PNG 图标与映射 |
| `src/shared/` | 平台适配层、插件兼容层、共享类型 |
| `src/shared/platform-adapter/main/adapters/migu.ts` | 咪咕（mg）搜索适配器 |
| `installer/` | 图形安装器与图形卸载页 |
| `scripts/` | 构建、打包、品牌图标、测试脚本 |
| `resources/qq-api/` | QQ 音乐本地子进程 |
| `res/folia/` | Folia 前端构建产物（AGPL-3.0） |
| `docs/` | 设计、架构、测试与验收文档（含 `SOURCE-ROUTING-DESIGN.md`、`PLAYBACK-PIPELINE.md`、`PLAYBACK-IMPROVEMENT-PLAN.md`） |

---

## 版本

| 版本 | 主要变化 |
| --- | --- |
| 1.0.0 | 自研图形安装器替代 Squirrel 静默安装；默认装到 Program Files、选目录自动补子目录 |
| 1.1.0 – 1.1.1 | 品牌图标白边修正、9 档 ICO、安装器风格统一 |
| 1.1.2 | 整页高模糊过渡扩展到刷歌 ↔ 主页、头像圆形裁剪器、刷新按钮品牌动画 |
| 1.1.3 | 全清本地用户数据、任务栏图标 Shell 侧修复、新增图形卸载页（两类数据分别可保留） |
| 1.1.4 | 卸载器运行时改 `resources/app/` 解包、完成页报错改中文、安装页说明精简、隐藏「备份与恢复」与「软件更新」、构建期缺陷根治 |
| 1.1.5 | Folia 在线页空数据修复（取数超时 / 迟到补推 / 请求合流）、播放页进出全屏窗口几何回弹修复、刷歌池降级重建、安装器优雅关闭 |
| 1.1.6 | F 宿主判据收紧、安装器优雅关闭旧进程、刷歌池 IndexedDB 降级与重建 |
| 1.1.7 | F 空墙根治：宿主模式 `providerId` 钉死 `melodock`，静态资源全量 `no-store` |
| 1.1.8 | F 推荐 / 探索 / 专辑三页取数恢复，播放页音量双向闭环 |
| 1.1.9 | F 宿主判据统一（`isHost`）+ `/melo/diag` 诊断通道，取数链路可观测 |
| 1.1.10 | 歌词可视化更新、平台菜单 icon 化、信息条「全部平台」、换一批多平台、设置页「软件更新」入口恢复 |
| 1.2.0 | 播放链路 R1–R8 改造、音质体系与播放日志、音源管理与平台路由重构；平台路由桌面双栏、咪咕（mg）搜索适配器、平台原生 PNG 图标、同名音源脚本版本去重 |
| **1.2.1** | 歌词毫秒 / 三段 `mm:ss:cc` 时间戳修复、删除搜索歌词按钮、平台路由卡放大且仅展示请求次数 / 成功率 / 平均延迟（全应用删除「成功次数」）、汽水登录态真校验、同步减少保护（shrink-guard） |

---

## 许可与致谢

**许可证**：本项目基于 AGPL-3.0 的上游代码二次开发，整体同样以 **AGPL-3.0** 授权，完整条款见 [LICENSE](./LICENSE)。据此任何人可修改与再分发，但须：保留全部版权与许可声明、以同一许可证开源衍生作品、显著标注修改内容与日期，并向接收者提供完整的对应源代码（AGPL-3.0 对网络服务场景另有提供源码的要求）。

**关于上游作者的附加说明**：MusicFree 项目 README 另有「打包／二次分发请保留代码出处 `https://github.com/maotoumao/MusicFree`」「请勿用于商业用途」「合法合规使用代码」等请求。AGPL-3.0 本身允许商业使用，上述「非商用」属于作者的附加意愿而非许可证条款；本项目**自愿遵守** —— 定位为个人自用与技术学习，不用于商业用途，并完整保留代码出处与署名。

**非官方声明**：MeloDock 与 MusicFree、Folia、落雪（LX Music）的作者及项目均无关联，未获得其授权、背书或支持；文中提及上述名称仅用于说明技术来源与兼容性（指称性使用）。

**组件来源**：

| 组件 | 来源 | 许可 | 在本项目中的形态 |
| --- | --- | --- | --- |
| 播放器底座 | [MusicFree](https://github.com/maotoumao/MusicFree) / [MusicFreeDesktop](https://github.com/maotoumao/MusicFreeDesktop) | AGPL-3.0 | 二次开发的代码底座 |
| 沉浸式前端 | [Folia](https://github.com/chthollyphile/folia-major) | AGPL-3.0 | `res/folia/` 本地构建产物，随安装包分发 |
| 音源协议 | 落雪（LX Music）自定义音源协议 | 协议规范；LX Music 桌面版为 Apache-2.0 + 补充协议 | `src/shared/lx-runtime/` 自行实现的兼容层，**未使用 LX Music 源码**；音源脚本由使用者自备 |

**免责声明**：本仓库**不内置、不分发**任何平台音源、插件或受版权保护的内容；音源插件由使用者自行准备并自行承担合规责任。项目仅供个人学习与自用。

---

## 状态

- 当前 **1.2.1**：Windows x64 单文件安装包已构建完成（`MeloDock-1.2.1-Setup.exe`，337,069,569 B / SHA256 `459133BA…`），版本资源与 payload 验证通过，**真机验收尚在进行**。
- 1.2.0 的改动并入 1.2.1 发布，未单独出包。
- 已知约束与待办见项目内 `docs/` 与交接文档。

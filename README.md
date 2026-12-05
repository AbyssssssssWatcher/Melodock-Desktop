# MeloDock

![version](https://img.shields.io/badge/version-1.2.2-blue)

![platform](https://img.shields.io/badge/platform-Windows%20x64-blue)

![license](https://img.shields.io/badge/license-AGPL--3.0-green)

![stack](https://img.shields.io/badge/Electron-25%20%7C%20React-18-lightgrey)

> 本地优先、插件化音源的桌面音乐播放器。

---

## 项目介绍

**MeloDock（简称 MD）是在 [MusicFree Desktop](https://github.com/maotoumao/MusicFreeDesktop) 基础上二次开发的项目**：以 MF 的插件化播放器为底座，集成了**落雪（LX）自定义音源协议**作为音源能力层，并接入 **[Folia](https://github.com/chthollyphile/folia-major)** 作为沉浸式前端；在此之上重写了平台账号托管、跨平台匹配、取址编排、双界面过渡以及安装／卸载流程。

MeloDock 是一款面向 Windows 的桌面音乐播放器，目标是把「找歌、听歌、管歌」都留在本地：账号凭证、收藏歌单、播放记录、皮肤设置、歌曲缓存全部存于本机，**不上传任何个人信息**。

---

## 功能介绍

### 一、音源与播放

- **插件化音源**：播放器本身不内置任何平台音源，搜索、播放、歌词、歌单导入全部由使用者自行提供的落雪（LX）音源协议兼容插件完成；协议兼容层（`src/shared/lx-runtime/`）为本项目自行实现，插件运行在主进程 `node:vm` 沙箱。
- **多平台覆盖**：网易云、QQ 音乐、酷我、酷狗、汽水、咪咕（`migu` / `mg`）等（取决于所装插件）。
- **歌词与封面**：逐行 / 逐字时间轴，支持 QRC 密文解密、占位文案与 base64 / JSONP 等返回形态、封面探测。已修复单段毫秒时间戳与三段 `mm:ss:cc` 时间戳的解析歧义（按文件级消歧，高亮与自动滚动跟随正确）；空歌词状态只显示「暂无歌词」，不再提供搜索歌词按钮。
- **本地文件**：解析 flac / mp3 等元数据与内嵌歌词，支持本地曲库与桌面歌词。

### 二、平台账号与跨平台匹配

- **账号登录**：网易云 / QQ 音乐 / 酷狗 / 汽水有账号体；凭证加密存本地，数据库只存句柄。
- **「我喜欢」自动同步**：启动与进入「我喜欢」页时自动拉取平台收藏并增量置顶（1 分钟内重复进页只触发一次），只增不删、去重、库键覆盖校验；点♥️会按歌曲自身平台同步到平台账号的「我喜欢」。
- **跨平台匹配（三级）**：**强匹配** = 歌名归一全等 + 至少一位歌手相等 + 时长差 ≤5s；**弱匹配** = 歌名核心名高相似（编辑距离 1–2 / 包含 / 拼音）+ 时长差 ≤3s + 版本词一致（不要求歌手相等，用于真名/艺名）；**版本词不一致（Live/伴奏/纯音乐/Remix/片段）硬拒绝**。

### 三、曲库、歌单与下载

- 本地曲库（Dexie / IndexedDB）、统一歌单表、「我喜欢」、歌单漫游、排行榜、探索页。
- 在线歌单导入、单曲导入、播放队列、随机播放与「刷歌」全屏模式。
- 歌曲下载（音频 + `.lrc` + sidecar），**下载目录与缓存目录分离**。
- **首页三栏「来源」小窗口**：每日推荐 / 热歌速递 / 新歌推荐各有独立的来源窗口，用带平台原生图标的选框勾选来源（每日推荐为网易云 / QQ / 酷狗 / 波点 / **MD 本地候选池**五项，热歌与新歌为网易云 / QQ / 酷狗三项），**可拖动调整顺序**（顺序即列表分块拼接顺序）、**至少保留一项**、默认全选；未勾选的平台不会发起任何请求。
- **带日期的收藏**：把某一栏收藏到本地时，标题为 `每日推荐(YYYY-MM-DD)`（热歌 / 新歌同理），简介注明日期与来源平台；同日同名的收藏会整份刷新，跨天自动新建。
- **推荐歌单每日轮换**：首页推荐歌单按本地日期换窗 / 换页 / 打乱，同日稳定、跨天变化；每日推荐与私人 FM 不受影响。
- **列表交互**：拖拽歌曲到列表上 / 下边缘会自动滚动；歌单「更多」菜单支持「移动歌曲」（输入「移到第 N 首之前」）；滚动条加宽并避开顶栏与播放栏；「我喜欢」同步只做增量置顶、整表重排需在「平台♥️歌曲管理」中确认。
- **同步减少保护**（`shrink-guard`）：订阅 / 平台收藏全量替换前，若平台侧比本地减少达到阈值（默认 5 首，可在设置中调整，`<= 0` 关闭），会弹窗列出减少的歌曲，由用户选择「本地保留」或「按平台删除」；自动同步不弹窗、不删除，仅标记跳过。

### 四、双界面与视觉体验

- 常规主页（MD）与 Folia 沉浸式界面之间、以及「刷歌 ↔ 常规主页」之间，均为整页高模糊渐变过渡（Folia 前端为 [chthollyphile/folia-major](https://github.com/chthollyphile/folia-major) 的本地 AGPL-3.0 构建产物，离线可用）。
- 迷你模式、桌面歌词、皮肤 / 主题、头像圆形裁剪器、品牌三音符加载动画。
- 品牌图标 16–256 共 9 档 ICO；安装收尾统一修复任务栏 / Alt+Tab / 桌面 / 开始菜单图标并重建图标缓存。

## 技术栈

| 层    | 选型                                                       |
| ---- | -------------------------------------------------------- |
| 运行时  | Electron 25                                              |
| 界面   | React 18 + TypeScript + Sass                             |
| 构建   | Electron Forge 6 + Webpack                               |
| 本地数据 | Dexie（IndexedDB）+ 本地 `config.json`                       |
| 加密   | Electron `safeStorage`                                   |
| 主要依赖 | i18next、music-metadata、hls.js、axios、sharp、better-sqlite3 |
| 安装包  | 7zSD SFX 单文件 + 自研图形安装 / 卸载器                              |
| 质量基线 | `npm test`（294 文件 / 3346 项）+ `tsc --noEmit`              |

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

产出 `out/make/MeloDock-<版本>-Setup.exe`（单文件，约 321 MB）。构建需要 Git 可用，并可用环境变量 `MELODOCK_INSTALLER_OUT=<目录>` 指定中间输出目录（Windows 上旧目录的 `app.asar` 可能被占用，**建议每次换一个新目录**）。

### 测试

```bash
npm test
npx tsc --noEmit -p tsconfig.json
```

---

## 目录结构

| 路径                                                                                              | 说明                                                                                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `src/main/`                                                                                     | Electron 主进程、平台账号、取址编排、窗口管理                                                                       |
| `src/renderer/`                                                                                 | React 界面、设置页、歌单、播放条、Folia 挂载                                                                      |
| `src/renderer/components/FeedSourcePicker/`                                                     | 首页三栏「来源」小窗口（选框 + 拖动排序）与入口                                                                         |
| `src/renderer/core/home-feed/feed-sources.ts`                                                   | 三栏来源配置的纯逻辑（可选项 / 配置键 / 勾选 / 拖动 / 落盘）                                                              |
| `src/renderer/pages/main-page/views/feed-view/platform-column.tsx`                              | 三栏列表末尾的平台列（列宽可调）                                                                                  |
| `src/renderer/pages/main-page/views/platform-routing-view/`                                     | 平台路由桌面双栏页（平台列表 + 该平台音源脚本、统计与排序）                                                                   |
| `src/renderer/core/music-sheet/sync/shrink-guard.ts`                                            | 订阅 / 收藏同步减少保护                                                                                     |
| `src/renderer/components/PlatformIcon/nativePngLogos.ts` + `src/renderer/assets/platforms-png/` | 平台原生 PNG 图标与映射                                                                                    |
| `src/shared/`                                                                                   | 平台适配层、插件兼容层、共享类型                                                                                  |
| `src/shared/platform-adapter/main/adapters/migu.ts`                                             | 咪咕（mg）搜索适配器                                                                                       |
| `installer/`                                                                                    | 图形安装器与图形卸载页                                                                                       |
| `scripts/`                                                                                      | 构建、打包、品牌图标、测试脚本                                                                                   |
| `resources/qq-api/`                                                                             | QQ 音乐本地子进程                                                                                        |
| `res/folia/`                                                                                    | Folia 前端构建产物（AGPL-3.0）                                                                            |
| `docs/`                                                                                         | 设计、架构、测试与验收文档（含 `SOURCE-ROUTING-DESIGN.md`、`PLAYBACK-PIPELINE.md`、`PLAYBACK-IMPROVEMENT-PLAN.md`） |

---

## 许可与致谢

**许可证**：本项目基于 AGPL-3.0 的上游代码二次开发，整体同样以 **AGPL-3.0** 授权，完整条款见 [LICENSE](./LICENSE)。据此任何人可修改与再分发，但须：保留全部版权与许可声明、以同一许可证开源衍生作品、显著标注修改内容与日期，并向接收者提供完整的对应源代码（AGPL-3.0 对网络服务场景另有提供源码的要求）。

**关于上游作者的附加说明**：MusicFree 项目 README 另有「打包／二次分发请保留代码出处 `https://github.com/maotoumao/MusicFree`」「请勿用于商业用途」「合法合规使用代码」等请求。AGPL-3.0 本身允许商业使用，上述「非商用」属于作者的附加意愿而非许可证条款；本项目**自愿遵守** —— 定位为个人自用与技术学习，不用于商业用途，并完整保留代码出处与署名。

**非官方声明**：MeloDock 与 MusicFree、Folia、落雪（LX Music）的作者及项目均无关联，未获得其授权、背书或支持；文中提及上述名称仅用于说明技术来源与兼容性（指称性使用）。

**组件来源**：

| 组件    | 来源                                                                                                                      | 许可                                   | 在本项目中的形态                                                         |
| ----- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------- |
| 播放器底座 | [MusicFree](https://github.com/maotoumao/MusicFree) / [MusicFreeDesktop](https://github.com/maotoumao/MusicFreeDesktop) | AGPL-3.0                             | 二次开发的代码底座                                                        |
| 沉浸式前端 | [Folia](https://github.com/chthollyphile/folia-major)                                                                   | AGPL-3.0                             | `res/folia/` 本地构建产物，随安装包分发                                       |
| 音源协议  | 落雪（LX Music）自定义音源协议                                                                                                     | 协议规范；LX Music 桌面版为 Apache-2.0 + 补充协议 | `src/shared/lx-runtime/` 自行实现的兼容层，**未使用 LX Music 源码**；音源脚本由使用者自备 |

**免责声明**：本仓库**不内置、不分发**任何平台音源、插件或受版权保护的内容；音源插件由使用者自行准备并自行承担合规责任。项目仅供个人学习与自用。

---

// See the Electron documentation for details on how to use preload scripts:
import "./common-preload";
// https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts

import "@shared/service-manager/preload";
import "@shared/plugin-manager/preload";
import "@shared/lx-runtime/preload";
import "@shared/media-probe/preload";
import "@shared/media-cache/preload";
// 播放诊断日志：逐事件落盘（渲染进程 fire-and-forget 投递，主进程批量异步写）
import "@shared/playback-diag/preload";
import "@shared/message-bus/preload/main";
import "@shared/skin-window/preload";
import "@shared/short-cut/preload";
import "@shared/source-registry/preload";
// 平台适配器（T11/T12）：搜索、歌单解析。渲染进程不能直接调（主进程侧依赖 axios/node），必须走 IPC。
import "@shared/platform-adapter/preload";
// 平台账号扫码登录（T24）：主进程持有 safeStorage 与轮询状态机，渲染进程只能走 IPC。
import "@shared/platform-auth/preload";
import "@shared/image-color/preload";
import "@shared/system-font/preload";
// 刷歌模式：窗口变形成 2:3 竖屏（主进程负责 setSize / setAspectRatio）
import "./shuffle-window";
// 窗口控制：最小化主窗口（去任务栏还是托盘由主进程按任务栏状态自动判断）
import "./window-control";
// Folia：Now Playing 桥（启动本地 WS 服务 + 推送播放快照）
import "./folia";
// Folia 独立窗口控制桥：三个 F 入口调 open()，与独立窗口共用同一份通道定义
import "./folia-window-bridge";
// 内置 QQ 音乐数据面（首页账号卡片区：猜你喜欢 / 收藏歌单 / 私藏专辑 / 私人FM）
import "./qq-api";

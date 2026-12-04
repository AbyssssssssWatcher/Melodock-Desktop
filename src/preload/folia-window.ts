/**
 * @file preload/folia-window.ts
 * @description
 * **Folia 独立窗口**的 preload（独立打包产物，不 import 任何主进程模块）。
 *
 * 组合三块：
 * 1. `common-preload` —— 基础桥（含 `shellUtil.openExternal` 用的 `@shared/utils`）；
 * 2. `message-bus/extension` —— 让这个扩展窗口能读主窗口同步过来的 appState
 *    （工具条显示「正在播放」的歌名）；端口由主进程 `WindowCreated` 事件建立；
 * 3. `./folia` —— `@main/folia` 的 start / status（幂等）；
 * 4. `./folia-window-bridge` —— `@main/folia/window` 控制桥（与主窗口共用同一份定义）。
 *
 * ⚠️ **独立窗口绝不调用 `@main/folia.update()`**。
 * 播放快照只有主窗口的 `FoliaSnapshotBridge` 一个推送源（那里才有 trackPlayer
 * 的歌词 parser / QRC 逐字数据）。两个窗口同时推会让 Folia 画面来回抖，
 * 而独立窗口单独推又只会推出空快照。桥存在只是为了复用 `start/status` 的
 * 通道定义，页面实现只用这两个方法。
 */

import "./common-preload";
import "@/shared/message-bus/preload/extension";
import "./folia";
import "./folia-window-bridge";

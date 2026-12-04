/**
 * @file renderer-folia/document/index.tsx
 * @description
 * Folia 独立窗口的 renderer 入口。
 *
 * 刻意**不做** `bootstrap()`：这个窗口不加载主题包、不连音乐库、不初始化
 * trackPlayer，也不需要 i18n（工具条文案是固定中文）。它只需要：
 * - preload 注入的 `@main/folia`（start / status）与 `@main/folia/window`；
 * - `useUserPreference` 用的 localStorage（与主窗口同 origin）；
 * - `shellUtil.openExternal`（common-preload 提供）。
 *
 * 单独开 entry 而不是复用主窗口 bundle + hash 路由，是为了不让
 * `document/index.tsx` 那一整套 bootstrap（含第二个 trackPlayer 实例）
 * 在 Folia 窗口里再跑一遍 —— 那正是「两个窗口同时推快照」的根源。
 */

import ReactDOM from "react-dom/client";
import FoliaWindowPage from "../pages";
import "./styles/index.scss";

ReactDOM.createRoot(document.getElementById("root")).render(<FoliaWindowPage />);

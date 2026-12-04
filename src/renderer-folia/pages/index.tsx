/**
 * @file renderer-folia/pages/index.tsx
 * @description
 * Folia 独立窗口的根页面。
 *
 * 只渲染 Folia 画面 / 工具条（复用主窗口那份精简后的 `folia-view`）；
 * 全屏按钮与 F11 监听都在 `FoliaView` 内部，走同一个 IPC，避免两处状态漂移。
 *
 * 这里**不挂载** `FoliaSnapshotBridge`：播放快照只由主窗口的常驻桥推送，
 * 本窗口既没有 trackPlayer，也不该成为第二个推送源。
 */

import FoliaView from "@renderer/pages/main-page/views/folia-view";

export default function FoliaWindowPage() {
    return <FoliaView />;
}

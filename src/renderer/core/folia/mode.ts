/**
 * @file renderer/core/folia/mode.ts
 * @description
 * Folia 模式的**开关状态**（和刷歌模式同一套做法：一个布尔量在 `MainPage` 顶部判一次，
 * 直接换掉整个外壳，不新增路由）。
 *
 * ## 为什么不新增路由
 *
 * Folia 模式要**同时**隐藏侧边栏、顶栏、播放条，把整窗交给 Folia 画面。
 * 路由只能替换 `.body-container` 里的内容，换不掉同级外壳；而且会在历史记录里
 * 留下一条 `/main/folia`，返回键行为会变怪（上一版就是路由页，已在此处废弃）。
 *
 * ## 为什么不新开窗口
 *
 * 用户要求「进入 Folia 模式后，原主页窗口就不见了」「F 舞台和 MD 主页一样是横屏」。
 * 同窗口切换 + 进入时还原窗口来满足：
 * - 从主页 / 播放页进 → 窗口尺寸一个像素都没动；
 * - 从刷歌页进 → 先由调用方（`shuffle-view/more-menu.tsx`）把 2:3 竖屏窗口
 *   还原成主页横屏 bounds，退出时再由 `folia-view/mode-view.tsx` 变回竖屏。
 *
 * 本模块只负责**模式状态**，窗口操作用 `core/shuffle-window` 的桥在调用方做。
 * 独立窗口那套（`@main/folia/open-window` + `window-policy`）因此不再有入口，
 * 代码保留仅作「投到第二屏」的原料，见 `AGENTS.md` 的 Known Issues。
 *
 * ## 播放能力归 MeloDock（方案 1）
 *
 * Folia 只做画面。播放、队列、歌词、回响统计全部仍由主窗口的 `trackPlayer`
 * 负责 —— 这也是同窗口切换的另一个好处：模式内可以直接调 `trackPlayer`，
 * 不需要跨进程同步播放状态。
 */

import Store from "@/common/store";

/**
 * 进入 Folia 模式时**从哪里来**。
 *
 * 只影响退出时回到哪个壳：
 * - `main`：回到普通主页（侧栏 + 顶栏 + 播放条）；
 * - `shuffle`：回到刷歌页（`shuffleActiveStore` 一直保持 true，退出时把窗口
 *   变回竖屏，由 `mode-view` 调 `core/shuffle-window` 完成）。
 */
export type FoliaModeOrigin = "main" | "shuffle";

/** `true` = 当前整窗是 Folia 模式 */
export const foliaActiveStore = new Store<boolean>(false);

/**
 * Folia 舞台是否**已经画出第一帧**。
 *
 * 给「切换过渡」用：进 F 时先盖一层模糊，等这个为 `true` 再渐显 —— 首次启动要
 * 等 webview 拉完整个前端（几秒），之后切回来几乎是瞬时的，过渡时长因此天然
 * 跟着真实加载时间走，不需要写死。
 *
 * `mode-view` 在 `stage.loading` 变 false 时置 true；换页面/卸载时置回 false。
 */
export const foliaStageReadyStore = new Store<boolean>(false);

/** 进入 Folia 模式时所在的壳（退出时据此还原） */
export const foliaOriginStore = new Store<FoliaModeOrigin>("main");

/**
 * 大棚（外观设置面板）里点了「关闭」的信号。
 *
 * 面板是独立 `<webview>`，Folia 自己的关闭按钮只能收掉里面那层弹窗；外面那块 webview
 * 得由宿主（`mode-view`）卸掉。面板关掉的瞬间回传 `POST /melo/panel-closed`，
 * 主进程转发到这里，`mode-view` 订阅这个计数把 `panelOpen` 置 false。
 *
 * 用自增计数而不是布尔：连着关两次（用户以为没反应又点一次）也要各自触发一次。
 */
export const foliaPanelCloseStore = new Store<number>(0);

/** 面板自己关掉了 —— 让宿主把 webview 收走 */
export function requestFoliaPanelClose(): void {
    foliaPanelCloseStore.setValue((count) => count + 1);
}

/**
 * 「Folia 内部返回」的请求信号（右键 / 旧页面回传的 `melo-back`）。
 *
 * 用户 2026-11-18 的定义：左上角返回与右键是**同一条**逻辑，只在 F 内部循环
 * （书库分页 → 播放页、播放页 → 书库、详情 → 书库），永远不会直接回到 MeloDock；
 * 退出只走右上角那颗按钮。真正的规则与执行器在 Folia 页面里（`src/melo/back.ts`），
 * 宿主只负责「把这一下转给当前最上层的 webview」。
 *
 * 用自增计数而不是布尔：连按两次返回也要各触发一次。
 */
export const foliaBackRequestStore = new Store<number>(0);

/** 请求一次 F 内部返回（`mode-view` 把它转给最上层的 Folia webview） */
export function requestFoliaBack(): void {
    foliaBackRequestStore.setValue((count) => count + 1);
}

/**
 * 进入 Folia 模式。
 *
 * 纯状态切换：**不动窗口尺寸、不动刷歌状态**。
 * 重复调用是幂等的（只刷新 origin）。
 *
 * @param origin 来源壳；从刷歌页进入时必须传 `shuffle`，退出才能回到刷歌页
 */
export function enterFoliaMode(origin: FoliaModeOrigin = "main"): void {
    foliaOriginStore.setValue(origin);
    foliaActiveStore.setValue(true);
}

/**
 * 退出 Folia 模式，回到 `foliaOriginStore` 记录的那个壳。
 *
 * 只切状态。窗口处理交给调用方（`mode-view.tsx`）：从刷歌页进来时它会在切回来
 * 之前 `requestEnterShuffleWindow()` 把窗口变回 2:3 竖屏。
 */
export function exitFoliaMode(): void {
    foliaActiveStore.setValue(false);
}

/**
 * 当前是否在 Folia 模式（给非 React 上下文用，例如快捷键处理）。
 *
 * @returns 是否处于 Folia 模式
 */
export function isFoliaModeActive(): boolean {
    return foliaActiveStore.getValue();
}

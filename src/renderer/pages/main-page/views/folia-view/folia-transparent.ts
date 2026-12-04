/**
 * @file renderer/pages/main-page/views/folia-view/folia-transparent.ts
 * @description
 * 读 Folia「播放页透明背景」开关（`transparent_player_background`）。
 *
 * ## 为什么宿主需要自己读
 *
 * 这个开关是 **Folia 自己的**播放页设置，写在它那份 localStorage 里
 * （`usePlayerChromeSettingsStore` 的 `handleToggleTransparentPlayerBackground`
 * 会同步写 `transparent_player_background` = `"true" | "false"`）。
 *
 * 宿主页面与 webview **不同源**，既读不到那份 storage，也收不到 `storage` 事件；
 * 而 Folia 页面里把 `html / body` 变透明的代码又带 `!!window.electron` 前置条件，
 * 在 webview 里不成立（等价补丁见 `core/folia/use-folia-stage` 的桥接脚本）。
 *
 * 所以宿主只能**定期问页面**：用 `executeJavaScript` 回读这个键，再把结果同步成
 * `<html data-folia-transparent="1">`（{@link applyFoliaTransparentAttribute}），
 * 由 `app.scss` 收掉 `.app-container` 的皮肤底色 / 背景图、`mode-view.scss` 收掉
 * `html / body / #root` 的底色 —— 否则「透明」之后透出来的是 MeloDock 自己的主题背景图。
 */

/**
 * Folia 持久化这个开关用的键。
 *
 * ⚠️ 改了它，`core/folia/use-folia-stage.ts` 里的补丁脚本也要一起改
 * （两处读取的是同一份 storage，单测 `folia-transparent.test.ts` 钉住了字面量）。
 */
export const FOLIA_TRANSPARENT_STORAGE_KEY = "transparent_player_background";

/**
 * 在 webview 里执行的探针脚本。
 *
 * 只认字符串 `'true'`（与 Folia 的 `getStoredBoolean` 一致），读失败一律当关闭 ——
 * 页面正在导航时 `localStorage` 可能被拒，不能因此把整窗判成「未知」。
 */
export const FOLIA_TRANSPARENT_PROBE_SCRIPT = `(() => {
    try {
        return window.localStorage.getItem(${JSON.stringify(FOLIA_TRANSPARENT_STORAGE_KEY)}) === "true";
    } catch {
        return false;
    }
})()`;

/**
 * `readFoliaTransparentState` 需要的最小 webview 接口（Electron `<webview>` 的运行时形状）。
 */
export interface IFoliaTransparentWebview {
    executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
}

/**
 * 宿主侧承接「播放页透明背景」的属性名（写在 `<html>` 上，值为 `"1"`）。
 *
 * 选 `<html>` 而不是 `.folia-mode`：`app.scss` 里 `.app-container` 的皮肤底色 / 色斑渐变 /
 * 自定义背景图（`::before` 里的 `--bgImage`）与 `.folia-mode` 不在同一棵子树的选择器上，
 * 挂在根元素时任意层都能用 `:root[data-folia-transparent="1"] …` 一条规则收掉，
 * 也不依赖 `:has()`。
 */
export const FOLIA_TRANSPARENT_ATTRIBUTE = "foliaTransparent";

/** {@link applyFoliaTransparentAttribute} 需要的最小 `dataset` 形状（便于单测） */
export interface IFoliaTransparentRoot {
    dataset: Record<string, string | undefined>;
}

/**
 * 打开 / 关闭宿主侧的「整窗透明」标记。
 *
 * @param root 通常是 `document.documentElement`
 * @param enabled 是否为「播放页透明背景」打开状态
 *
 * 关闭时用 `delete` 而不是写 `"0"`：属性不存在才是「没有这个模式」，
 * CSS 里不会误命中 `[data-folia-transparent="0"]` 之类的残留选择器。
 */
export function applyFoliaTransparentAttribute(
    root: IFoliaTransparentRoot,
    enabled: boolean,
): void {
    if (enabled) {
        root.dataset[FOLIA_TRANSPARENT_ATTRIBUTE] = "1";
        return;
    }
    delete root.dataset[FOLIA_TRANSPARENT_ATTRIBUTE];
}

/**
 * 回读 Folia「播放页透明背景」的当前状态。
 *
 * @param view 舞台 `<webview>`（尚未挂载时传 `null`）
 * @returns `true` / `false` = 页面给出的确定值；`null` = **问不到**
 *          （元素未挂载 / 页面正在导航 / 执行被拒）。
 *          调用方遇到 `null` 应保留上一次的结论，避免加载过程中背景忽明忽暗。
 */
export async function readFoliaTransparentState(
    view: IFoliaTransparentWebview | null | undefined,
): Promise<boolean | null> {
    if (!view || typeof view.executeJavaScript !== "function") {
        return null;
    }
    try {
        return (await view.executeJavaScript(FOLIA_TRANSPARENT_PROBE_SCRIPT)) === true;
    } catch {
        return null;
    }
}
/**
 * @file main/folia/library-refresh.ts
 * @description 「让已经打开的资料库页重新读曲库」的**纯逻辑**（不 import electron，可离线单测）。
 *
 * ## 为什么需要它
 *
 * 缺陷 A 的修法之一是「先推本地歌单、虚拟歌单迟到再补推一份」：
 *
 * ```
 * 1.2s  → setLibrary(只有本地歌单)      ← 资料库立刻能看
 * 稍后  → setLibrary(本地 + 日推/刷歌)  ← 迟到补推
 * ```
 *
 * 但 `setLibrary()` 只是替换主进程里的 `this.library`，**没有任何通知送到页面**：
 * Folia 的资料库只在「打开 / 点刷新」时重新拉 `/rest/*`。所以补推虽然把主进程的快照
 * 换成了正确的那份，用户眼前的资料库还是空的 —— 必须手动刷一下才出现，
 * 等于缺陷 A 的用户可见症状没修完。
 *
 * 所以迟到补推之后要显式**通知资料库页刷新**。Folia 自己暴露了钩子（产物里查到的）：
 *
 * ```js
 * // res/folia/assets/bootstrap-*.js（`Lqe()` 里挂的）
 * window.__meloLibraryRefresh     = () => T_.getState().run();      // 触发重新拉曲库
 * window.__meloLibraryRefreshInfo = () => ({ available: ... });     // 探测是否可用
 * ```
 *
 * 这里只放「怎么找页面 + 脚本长什么样 + 结果怎么解读」三件纯事，
 * 真正调 `executeJavaScript` 的地方在 `now-playing.ts`。
 *
 * ## 为什么不用 reload
 *
 * `reload()` 会把整个资料库页重来一遍：丢滚动位置、丢当前页签，舞台上正在播的
 * 歌词动画也会黑一下。`__meloLibraryRefresh` 是 Folia 自己的刷新入口，只重取数据。
 */

/**
 * 资料库页 URL 的特征片段（文档 / 日志用）。
 *
 * 资料库是**主窗口里的一个 `<webview>`**（`?melo=library`），不是独立 BrowserWindow；
 * 所以要按 URL 在 `webContents.getAllWebContents()` 里找，而不是按窗口找
 * （见 `use-folia-stage.ts` 的 `buildFoliaStageParams`：`surface === "library"` 时
 * 参数就是 `{ melo: "library" }`）。
 */
export const FOLIA_LIBRARY_URL_HINT = "melo=library";

/**
 * 资料库页 URL 的精确判据。
 *
 * 必须带边界：单纯 `includes("melo=library")` 会把将来的 `melo=libraryX` 也算进来，
 * 那时就会去刷一个不是资料库的页面（脚本在那边只会返回 `unavailable`，
 * 但日志会误导排查）。这里要求 `melo=library` 后面紧跟 `&` / `#` 或字符串结尾。
 */
const FOLIA_LIBRARY_URL_PATTERN = /[?&]melo=library(?:[&#]|$)/;

/**
 * 判断一个 webContents 的 URL 是不是资料库页。
 *
 * @param url webContents 的 URL
 * @returns 是资料库页时 true
 */
export function isFoliaLibraryUrl(url: string | null | undefined): boolean {
    return FOLIA_LIBRARY_URL_PATTERN.test(String(url ?? ""));
}

/**
 * 在资料库页里执行的刷新脚本。
 *
 * 依据（产物里的实际实现，`res/folia/assets/bootstrap-*.js` 的 `Lqe()`）：
 *
 * ```js
 * window.__meloLibraryRefresh     = () => T_.getState().run();
 * window.__meloLibraryRefreshInfo = () => ({ available: T_.getState().handler !== null });
 * ```
 *
 * 两个都是**无参**、同步调用即可；`__meloLibraryRefreshInfo()` 的 `available`
 * 表示「资料库的刷新 handler 有没有挂上」（刚进资料库页时可能还是 null），
 * 先探一下再刷，才能在日志里说清「为什么没刷成」而不是假装成功。
 *
 * 返回一个**字符串**，由主进程据此判断结果（不靠异常，避免 `executeJavaScript`
 * 把页面里的异常包成不可读的栈）：
 *
 * | 返回值 | 含义 |
 * | --- | --- |
 * | `refreshed` | 调到了 `__meloLibraryRefresh` |
 * | `unavailable` | 页面上没有这个钩子（旧产物 / 页面还没跑完 bootstrap） |
 * | `unavailable:handler-missing` | 钩子在，但资料库 handler 还没挂上 |
 * | `failed:<原因>` | 钩子抛错 |
 */
export const FOLIA_LIBRARY_REFRESH_SCRIPT = [
    "(function () {",
    "    try {",
    "        var refresh = window.__meloLibraryRefresh;",
    "        if (typeof refresh !== 'function') {",
    "            return 'unavailable';",
    "        }",
    "        var info = null;",
    "        try {",
    "            if (typeof window.__meloLibraryRefreshInfo === 'function') {",
    "                info = window.__meloLibraryRefreshInfo();",
    "            }",
    "        } catch (probeError) {",
    // 探测失败不影响刷新：当作「不知道」，继续调
    "            info = null;",
    "        }",
    "        if (info && info.available === false) {",
    "            return 'unavailable:handler-missing';",
    "        }",
    "        refresh();",
    "        return 'refreshed';",
    "    } catch (error) {",
    "        return 'failed:' + String((error && error.message) || error);",
    "    }",
    "})()",
].join("\n");

/** 刷新结果 */
export type FoliaLibraryRefreshOutcome = "refreshed" | "unavailable" | "failed";

/** 解读后的刷新结果 */
export interface IFoliaLibraryRefreshResult {
    outcome: FoliaLibraryRefreshOutcome;
    /** 失败原因 / 附加信息（写日志用） */
    detail?: string;
}

/**
 * 解读 {@link FOLIA_LIBRARY_REFRESH_SCRIPT} 的返回值。
 *
 * @param raw `executeJavaScript` 的结果（脚本没返回时会拿到 `undefined`）
 * @returns 结构化结果
 */
export function interpretFoliaLibraryRefreshResult(raw: unknown): IFoliaLibraryRefreshResult {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "refreshed") {
        return { outcome: "refreshed" };
    }
    if (text === "unavailable") {
        return { outcome: "unavailable", detail: "页面上没有 __meloLibraryRefresh（旧产物 / 尚未就绪）" };
    }
    if (text.startsWith("unavailable:")) {
        return {
            outcome: "unavailable",
            detail: `资料库刷新 handler 未就绪（${text.slice("unavailable:".length)}）`,
        };
    }
    if (text.startsWith("failed:")) {
        return { outcome: "failed", detail: text.slice("failed:".length) };
    }
    return { outcome: "failed", detail: `脚本返回了意外的值：${String(raw)}` };
}

/**
 * 刷新目标需要的最小能力集（`WebContents` 天然满足；单测可以传假对象）。
 *
 * 只要这三个成员：`isDestroyed` / `getURL` / `executeJavaScript`。
 */
export interface IFoliaLibraryTarget {
    isDestroyed(): boolean;
    getURL(): string;
    executeJavaScript(script: string, userGesture?: boolean): Promise<unknown> | unknown;
}

/** 刷新过程需要的日志能力（宿主 logger 天然满足） */
export interface IFoliaLibraryRefreshLogger {
    logInfo(message: string, extra?: unknown): void;
    logError(message: string, error: Error, extra?: unknown): void;
}

/** 一轮通知的统计（写日志 / 单测断言用） */
export interface IFoliaLibraryRefreshReport {
    /** 收到的目标数 */
    total: number;
    /** 已经销毁、直接跳过的 */
    skipped: number;
    refreshed: number;
    unavailable: number;
    failed: number;
}

/**
 * 挨个通知资料库页刷新。
 *
 * ## 为什么先取 URL 再 `await`
 *
 * `executeJavaScript()` 是异步的：用户完全可能在这期间关掉资料库面板，`webContents`
 * 随即被销毁 —— 此时再调 `contents.getURL()` 会抛 `Object has been destroyed`。
 * 而这行代码在一个 `.then` 的兑现回调里，抛出去就是 **unhandledRejection**，
 * 顺带把「没生效」那条本该留痕的日志也丢掉（正好与留痕的初衷相反）。
 *
 * 所以循环一开始就把 `url` 读成字符串，之后**只**用这个闭包变量，不再碰 `target`；
 * 每个目标内部的失败都收敛在这里（返回统计，不向外抛）。
 *
 * @param targets 目标（webContents）
 * @param logger 日志
 * @returns 统计结果
 */
export async function refreshFoliaLibraryTargets(
    targets: readonly IFoliaLibraryTarget[],
    logger: IFoliaLibraryRefreshLogger,
): Promise<IFoliaLibraryRefreshReport> {
    const report: IFoliaLibraryRefreshReport = {
        total: targets.length,
        skipped: 0,
        refreshed: 0,
        unavailable: 0,
        failed: 0,
    };

    for (const target of targets) {
        /** 目标可能在上一轮 await 期间被销毁 */
        let url = "";
        try {
            if (target.isDestroyed()) {
                report.skipped += 1;
                continue;
            }
            url = String(target.getURL() ?? "");
        } catch (error) {
            /** 连 getURL 都抛：说明已经销毁，静默跳过（但计入统计） */
            report.skipped += 1;
            logger.logInfo("[folia][warn] 资料库页已销毁，跳过刷新", {
                detail: error instanceof Error ? error.message : String(error),
            });
            continue;
        }

        let raw: unknown;
        try {
            raw = await target.executeJavaScript(FOLIA_LIBRARY_REFRESH_SCRIPT, true);
        } catch (error) {
            report.failed += 1;
            logger.logError(
                "[folia] 在资料库页执行刷新脚本失败",
                error instanceof Error ? error : new Error(String(error)),
                { url },
            );
            continue;
        }

        const result = interpretFoliaLibraryRefreshResult(raw);
        if (result.outcome === "refreshed") {
            report.refreshed += 1;
            logger.logInfo("[folia] 虚拟歌单迟到补推后已通知 Folia 刷新曲库", { url });
            continue;
        }
        if (result.outcome === "unavailable") {
            report.unavailable += 1;
        } else {
            report.failed += 1;
        }
        /**
         * 钩子不可用 / 抛错都**必须留痕**：静默的话，下一次真机复验又只能看到
         * 「资料库还是空的」而不知道为什么。
         */
        logger.logInfo("[folia][warn] 资料库页刷新钩子未生效", {
            url,
            outcome: result.outcome,
            detail: result.detail ?? null,
        });
    }

    return report;
}

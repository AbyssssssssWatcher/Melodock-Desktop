/**
 * @file main/__tests__/folia-library-refresh.test.ts
 * @description 「迟到补推后通知资料库页刷新」的纯逻辑单测（`main/folia/library-refresh.ts`）。
 *
 * 背景（缺陷 A 的用户可见缺口）：`setLibrary()` 只换主进程里的快照，**页面不知道**；
 * Folia 的资料库只在「打开 / 点刷新」时拉 `/rest/*`。所以「虚拟歌单迟到补推」之后
 * 必须显式通知页面刷新，否则用户眼前还是空书库，要手动刷一次才出现。
 *
 * 守三件事：
 * 1. 只在**资料库页**（`melo=library`）上执行，别把舞台 / 大棚页也刷了；
 * 2. 脚本只调 Folia 自己的 `__meloLibraryRefresh`，**不做 reload**；
 * 3. 结果解读覆盖「刷新成功 / 钩子不存在 / 钩子抛错 / 脚本没返回值」四种，不许静默。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-library-refresh.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    FOLIA_LIBRARY_REFRESH_SCRIPT,
    FOLIA_LIBRARY_URL_HINT,
    interpretFoliaLibraryRefreshResult,
    isFoliaLibraryUrl,
    refreshFoliaLibraryTargets,
    type IFoliaLibraryRefreshLogger,
    type IFoliaLibraryTarget,
} from "../folia/library-refresh";

/** 收集日志的假 logger */
function makeLogger() {
    const infos: Array<{ message: string; extra?: unknown }> = [];
    const errors: Array<{ message: string; error: Error; extra?: unknown }> = [];
    const logger: IFoliaLibraryRefreshLogger = {
        logInfo: (message, extra) => {
            infos.push({ message, extra });
        },
        logError: (message, error, extra) => {
            errors.push({ message, error, extra });
        },
    };
    return { logger, infos, errors };
}

/**
 * 假 webContents。
 *
 * @param options.getURL 覆盖 getURL 的行为
 * @param options.execute 覆盖 executeJavaScript 的行为
 */
function makeTarget(options: {
    url?: string;
    destroyedAfterExecute?: boolean;
    execute?: (script: string) => Promise<unknown> | unknown;
} = {}) {
    const state = { destroyed: false, urlCalls: 0 };
    const target: IFoliaLibraryTarget = {
        isDestroyed: () => state.destroyed,
        getURL: () => {
            state.urlCalls += 1;
            if (state.destroyed) {
                /** 真机行为：Object has been destroyed */
                throw new Error("Object has been destroyed");
            }
            return options.url ?? "http://127.0.0.1:1/index.html?melo=library";
        },
        executeJavaScript: (script: string) => {
            if (options.execute) {
                return options.execute(script);
            }
            return Promise.resolve("refreshed");
        },
    };
    return { target, state };
}

test("URL 判定：命中资料库页（带与不带其它参数都算）", () => {
    const urls = [
        "http://127.0.0.1:31234/index.html?melo=library",
        "http://127.0.0.1:31234/index.html?melo=library&swCleared=1",
        "http://127.0.0.1:31234/index.html?swCleared=1&melo=library",
        "http://localhost:3000/?melo=library#/album/1",
    ];
    for (const url of urls) {
        assert.equal(isFoliaLibraryUrl(url), true, url);
    }
});

test("URL 判定：舞台 / 大棚 / 主窗口 / 空值都不算资料库页", () => {
    const urls = [
        "http://127.0.0.1:31234/index.html?melo=stage&obs=1",
        "http://127.0.0.1:31234/index.html?melo=settings",
        "http://localhost:3000/main_window#/main/home",
        "http://127.0.0.1:31234/index.html?melo=libraryX",
        "",
    ];
    for (const url of urls) {
        assert.equal(isFoliaLibraryUrl(url), false, url);
    }
    assert.equal(isFoliaLibraryUrl(null), false);
    assert.equal(isFoliaLibraryUrl(undefined), false);
});

test("刷新脚本：用 Folia 自己的钩子，不做整页 reload", () => {
    assert.ok(FOLIA_LIBRARY_REFRESH_SCRIPT.includes("__meloLibraryRefresh"));
    assert.equal(
        /location\s*\.\s*reload|location\.href\s*=/.test(FOLIA_LIBRARY_REFRESH_SCRIPT),
        false,
        "补推不能靠 reload（会丢滚动位置 / 页签，舞台还会黑一下）",
    );
});

test("刷新脚本：钩子不存在时返回 unavailable（不是抛错）", () => {
    /**
     * 用一个最小的假 window 跑一遍脚本本体。
     *
     * 注意脚本是「立即执行并返回字符串」的 IIFE，这里把它当函数体求值 ——
     * 不引入 jsdom，只用 `new Function` 注入假的 `window`。
     */
    const run = (fakeWindow: Record<string, unknown>): unknown => {
        const factory = new Function("window", `return ${FOLIA_LIBRARY_REFRESH_SCRIPT};`);
        return factory(fakeWindow);
    };

    assert.equal(run({}), "unavailable");
    assert.equal(run({ __meloLibraryRefresh: "not-a-function" }), "unavailable");
});

test("刷新脚本：钩子存在时被调用一次，并返回 refreshed", () => {
    const factory = new Function("window", `return ${FOLIA_LIBRARY_REFRESH_SCRIPT};`);
    let calls = 0;
    const result = factory({ __meloLibraryRefresh: () => { calls += 1; } });

    assert.equal(result, "refreshed");
    assert.equal(calls, 1);
});

test("刷新脚本：钩子抛错时返回 failed:<原因>（异常不逃出脚本）", () => {
    const factory = new Function("window", `return ${FOLIA_LIBRARY_REFRESH_SCRIPT};`);
    const result = factory({
        __meloLibraryRefresh: () => {
            throw new Error("boom");
        },
    });

    assert.equal(result, "failed:boom");
});

test("刷新脚本：__meloLibraryRefreshInfo 报 handler 未挂上时不硬刷，返回 unavailable 原因", () => {
    const factory = new Function("window", `return ${FOLIA_LIBRARY_REFRESH_SCRIPT};`);
    let calls = 0;
    const result = factory({
        __meloLibraryRefresh: () => {
            calls += 1;
        },
        __meloLibraryRefreshInfo: () => ({ available: false }),
    });

    assert.equal(result, "unavailable:handler-missing");
    assert.equal(calls, 0, "handler 没挂上时不该调刷新");
});

test("刷新脚本：探测函数抛错不影响刷新（当作不知道，继续调）", () => {
    const factory = new Function("window", `return ${FOLIA_LIBRARY_REFRESH_SCRIPT};`);
    let calls = 0;
    const result = factory({
        __meloLibraryRefresh: () => {
            calls += 1;
        },
        __meloLibraryRefreshInfo: () => {
            throw new Error("probe down");
        },
    });

    assert.equal(result, "refreshed");
    assert.equal(calls, 1);
});

test("刷新脚本：info 报 available=true 时正常刷新", () => {
    const factory = new Function("window", `return ${FOLIA_LIBRARY_REFRESH_SCRIPT};`);
    let calls = 0;
    const result = factory({
        __meloLibraryRefresh: () => {
            calls += 1;
        },
        __meloLibraryRefreshInfo: () => ({ available: true }),
    });

    assert.equal(result, "refreshed");
    assert.equal(calls, 1);
});

test("结果解读：四种返回都要能分辨，且不静默", () => {
    assert.deepEqual(interpretFoliaLibraryRefreshResult("refreshed"), { outcome: "refreshed" });

    const unavailable = interpretFoliaLibraryRefreshResult("unavailable");
    assert.equal(unavailable.outcome, "unavailable");
    assert.ok(unavailable.detail, "钩子不存在时必须给出可读原因");

    const noHandler = interpretFoliaLibraryRefreshResult("unavailable:handler-missing");
    assert.equal(noHandler.outcome, "unavailable");
    assert.ok(noHandler.detail?.includes("handler-missing"), "要能区分「没钩子」与「handler 没挂上」");

    const failed = interpretFoliaLibraryRefreshResult("failed:kaput");
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.detail, "kaput");

    /** 脚本没返回值（页面被导航走 / 极旧产物）也归到 failed，并带上原始值 */
    const unknown = interpretFoliaLibraryRefreshResult(undefined);
    assert.equal(unknown.outcome, "failed");
    assert.ok(unknown.detail?.includes("undefined"));
});

test("URL 特征片段与文档一致（改了这里要同步 now-playing 的过滤逻辑）", () => {
    assert.equal(FOLIA_LIBRARY_URL_HINT, "melo=library");
});

// ---------------------------------------------------------------------------
// refreshFoliaLibraryTargets：执行期容错
//
// 真机形态：`executeJavaScript` 是异步的，用户在这期间关掉资料库面板 → webContents
// 被销毁 → 回调里再读 `getURL()` 会抛 "Object has been destroyed"。异常发生在
// `.then` 的兑现回调里，抛出去就是 unhandledRejection，**并且那条"未生效"的日志正好丢掉**
// （与留痕初衷相反）。所以 URL 必须在 await 之前读成字符串。
// ---------------------------------------------------------------------------

test("refreshFoliaLibraryTargets：正常目标 → 通知成功并留日志", async () => {
    const { logger, infos } = makeLogger();
    const { target } = makeTarget();

    const report = await refreshFoliaLibraryTargets([target], logger);

    assert.equal(report.refreshed, 1);
    assert.equal(report.failed, 0);
    assert.ok(infos.some((item) => item.message.includes("已通知 Folia 刷新曲库")));
});

test("refreshFoliaLibraryTargets：executeJavaScript 之后目标被销毁 → 不抛错、日志仍输出、URL 只读一次", async () => {
    const { logger, infos, errors } = makeLogger();
    /** 目标在 executeJavaScript **进行中**被销毁（用户关了资料库面板） */
    const { target, state } = makeTarget({
        execute: () => {
            state.destroyed = true;
            return Promise.resolve("refreshed");
        },
    });

    const report = await refreshFoliaLibraryTargets([target], logger);

    assert.equal(report.refreshed, 1);
    assert.equal(errors.length, 0, "不能在回调里再读已销毁的 webContents");
    assert.equal(state.urlCalls, 1, "URL 必须在 await 之前读成字符串，只读一次");
    const notified = infos.find((item) => item.message.includes("已通知 Folia 刷新曲库"));
    assert.ok(notified, "即使目标随后被销毁，这一轮的日志也必须留下");
    assert.ok(String((notified?.extra as { url?: string })?.url ?? "").includes("melo=library"));
});

test("refreshFoliaLibraryTargets：目标在循环开始时已销毁 → 跳过，不调 executeJavaScript", async () => {
    const { logger } = makeLogger();
    let executed = 0;
    const { target, state } = makeTarget({
        execute: () => {
            executed += 1;
            return Promise.resolve("refreshed");
        },
    });
    state.destroyed = true;

    const report = await refreshFoliaLibraryTargets([target], logger);

    assert.equal(report.skipped, 1);
    assert.equal(executed, 0);
});

test("refreshFoliaLibraryTargets：executeJavaScript 抛错 → 记 failed 并留错误日志（不向外抛）", async () => {
    const { logger, errors } = makeLogger();
    const { target } = makeTarget({
        execute: () => Promise.reject(new Error("script boom")),
    });

    const report = await refreshFoliaLibraryTargets([target], logger);

    assert.equal(report.failed, 1);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].message.includes("执行刷新脚本失败"));
    assert.ok(String((errors[0].extra as { url?: string })?.url ?? "").includes("melo=library"));
});

test("refreshFoliaLibraryTargets：钩子不存在 → 记 unavailable 并留 warn 日志", async () => {
    const { logger, infos } = makeLogger();
    const { target } = makeTarget({ execute: () => Promise.resolve("unavailable") });

    const report = await refreshFoliaLibraryTargets([target], logger);

    assert.equal(report.unavailable, 1);
    assert.ok(infos.some((item) => item.message.includes("刷新钩子未生效")));
});

test("refreshFoliaLibraryTargets：多个目标逐个处理，一个失败不影响其它", async () => {
    const { logger } = makeLogger();
    const bad = makeTarget({ execute: () => Promise.reject(new Error("boom")) });
    const good = makeTarget();

    const report = await refreshFoliaLibraryTargets([bad.target, good.target], logger);

    assert.equal(report.total, 2);
    assert.equal(report.failed, 1);
    assert.equal(report.refreshed, 1);
});

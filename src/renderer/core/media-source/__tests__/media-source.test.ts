/**
 * @file MediaSourceService 单测（T08 Block C / D：C1–C6 + D1–D6）
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/media-source.test.ts`
 *
 * 靠 `createMediaSourceService(deps)` 的依赖注入在 Node 里裸跑：
 * 不碰 Dexie（`recordFailure` 注入）、不碰 plugin-manager（`plugins` 注入）、
 * 不碰 react-toastify（`toastWarn` 注入）、不碰真实 IPC（`resolveMusicUrl` / `probe` 注入）。
 *
 * **最值钱的两条**：
 * - C4 写库抛错仍要 Toast —— 手点永远测不出来，而它对应真实体验（库坏了、界面静默）
 * - D2 假成功 URL 必须判 `probeFailed` —— HelloWorld 那种 HEAD 200 但 GET 404
 */
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

import {
    createMediaSourceService,
    MediaSourceNoSourceError,
    MediaSourceUnavailableError,
    type IMediaSourceDeps,
} from "../index";
import { MediaSourceInputError, MediaSourcePreempted } from "../lx-bridge-errors";
import type { IRecordInput } from "../failure-core";
import { extractNoSourceGuard } from "./helpers/no-source-guard";

/** 造 attempts */
function attempt(verdict: IPlayFailure.ResolveVerdict, platform = "tx"): IPlayFailure.IResolveAttempt {
    return {
        scriptName: "星海",
        sourceId: `s1::${platform}`,
        sourceKey: platform,
        platform,
        quality: "320k",
        verdict,
        code: "WJ-1007",
        message: "mock",
        elapsedMs: 5,
    };
}

/** 造歌曲 */
function song(overrides: Partial<IMusic.IMusicItem> = {}): IMusic.IMusicItem {
    return {
        platform: "tx",
        id: "m1",
        title: "当世界年纪小",
        artist: "任素汐",
        ...overrides,
    } as IMusic.IMusicItem;
}

/** 探针桩 */
interface IHarness {
    deps: IMediaSourceDeps;
    /** 记录过的失败（`recordFailure` 入参） */
    recorded: IRecordInput[];
    /** Toast 文案 */
    toasts: string[];
    /** meta 写入历史（`null` = clear） */
    metaLog: Array<Record<string, unknown> | null>;
    /** probe 调用次数 */
    probeCalls: string[];
    /** logger 错误次数 */
    loggedErrors: number;
    /** 插件取源调用次数 */
    pluginCalls: number;
    /** `bumpRetryCount` 收到的 id */
    bumped: string[];
    /** `markResolved` 收到的 id */
    resolved: string[];
    /** `failures.clear` 调用次数 */
    cleared: number;
    /** 重试全过程的动作顺序（钩子/重跑/落状态混排，用来断言「顺序不可调」） */
    order: string[];
}

/**
 * 造一套可控依赖。
 *
 * @param overrides 覆盖项
 * @returns harness
 */
function harness(overrides: Partial<IMediaSourceDeps> = {}): IHarness {
    const recorded: IRecordInput[] = [];
    const toasts: string[] = [];
    const metaLog: Array<Record<string, unknown> | null> = [];
    const probeCalls: string[] = [];
    const bumped: string[] = [];
    const resolved: string[] = [];
    const order: string[] = [];
    const state = { loggedErrors: 0, pluginCalls: 0, cleared: 0 };

    const deps: IMediaSourceDeps = {
        resolveMusicUrl: async () => ({ ok: false, attempts: [attempt("error")], code: "WJ-1013", message: "全失败" }),
        probe: async (url) => {
            probeCalls.push(url);
            return { ok: true, verdict: "ok", fromCache: false, verifiedAt: 111 };
        },
        /**
         * 默认「**有**可用音源」。
         *
         * 取址前的守卫（`fetchMediaSource` ①.5）问的就是它；默认 `true` 才能让
         * 下面所有老用例走到它们各自要测的路径（守卫一拦就什么都测不到了）。
         * 想测「一个源都没有」显式覆盖成 `async () => false`（见 NOSRC 组）。
         */
        hasUsableMusicSource: async () => true,
        plugins: {
            /**
             * 默认注册**一条本地平台的 legacy MF 插件**，只有一个作用：
             * 本地平台在 MF 兜底里会被跳过（`isLocalPlatform` 命中 `continue`），
             * 老用例里 `attempts` 的条数不会被兜底额外污染。
             *
             * ⚠️ 它**不再**参与「有没有导入音源」的判定（那是 `hasUsableMusicSource` 的事）——
             * 这个列表读的是 legacy `musicfree-plugins` 目录，与实际音源注册表无关。
             */
            listMusicSourcePlugins: () => [{ platform: "本地" }],
            getMediaSource: async () => {
                state.pluginCalls += 1;
                return null;
            },
        },
        recordFailure: async (input) => {
            recorded.push(input);
        },
        failures: {
            markResolved: async (id) => {
                order.push("markResolved");
                resolved.push(id);
            },
            bumpRetryCount: async (id) => {
                order.push("bumpRetryCount");
                bumped.push(id);
            },
            clear: async () => {
                state.cleared += 1;
            },
        },
        retryHooks: {
            clearResolveCache: async () => {
                order.push("clearResolveCache");
            },
            resetBreaker: async () => {
                order.push("resetBreaker");
            },
        },
        toastWarn: (message) => toasts.push(message),
        meta: {
            set: (_item, result) => metaLog.push({ ...result }),
            clear: () => metaLog.push(null),
        },
        getWhenQualityMissing: () => "lower",
        isLocalPlatform: (platform) => platform === "本地",
        logger: {
            logError: () => {
                state.loggedErrors += 1;
            },
        },
        ...overrides,
    };

    return {
        deps,
        recorded,
        toasts,
        metaLog,
        probeCalls,
        bumped,
        resolved,
        order,
        get loggedErrors() {
            return state.loggedErrors;
        },
        get pluginCalls() {
            return state.pluginCalls;
        },
        get cleared() {
            return state.cleared;
        },
    };
}

test("[C1] 成功不落库、不 Toast、写 meta", async () => {
    const h = harness({
        resolveMusicUrl: async () => ({
            ok: true,
            url: "https://cdn.example/a.mp3",
            nativeQuality: "flac",
            sourceId: "s1::tx",
            sourceKey: "tx",
            scriptId: "s1",
            scriptName: "星海",
            actualPlatform: "tx",
            verifiedAt: 123,
            fromCache: false,
        }),
    });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song(), "high");
    // E27：`quality` 是**用户四档**，脚本实际给的原生档位（flac）只进 meta.nativeQuality
    assert.equal(result.quality, "high", "quality 必须是用户档位，不是脚本原生档位");
    assert.equal(result.mediaSource?.url, "https://cdn.example/a.mp3");
    assert.equal(h.recorded.length, 0, "成功不应落库");
    assert.equal(h.toasts.length, 0, "成功不应 Toast");
    assert.equal(h.metaLog.length, 1, "成功应写一次 meta");
});

test("[C2] 全失败：落库 1 次（attempts 原样透传）+ Toast 1 次", async () => {
    const h = harness({
        resolveMusicUrl: async () => ({
            ok: false,
            attempts: [attempt("error"), attempt("noUrl")],
            code: "WJ-1013",
            message: "全失败",
        }),
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(() => service.fetch(song(), "standard"), MediaSourceUnavailableError);
    assert.equal(h.recorded.length, 1);
    assert.equal(h.recorded[0].attempts.length, 2, "attempts 要原样透传");
    assert.equal(h.recorded[0].musicId, "m1");
    assert.equal(h.toasts.length, 1);
    // 失败必须清 meta，避免播放条继续显示上一首的来源
    assert.deepEqual(h.metaLog, [null]);
});

test("[C4] **写库抛错仍要 Toast**（手点测不出来的那条）", async () => {
    const h = harness({
        recordFailure: async () => {
            throw new Error("mock 写库失败");
        },
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(() => service.fetch(song(), "standard"), MediaSourceUnavailableError);
    assert.equal(h.toasts.length, 1, "库坏了也必须让用户知道播不了");
    assert.equal(h.loggedErrors, 1, "同时要记 error 日志");
});

test("[C5] attempts 为空：不落库、记 error、仍 Toast（用户不能白等）", async () => {
    const h = harness({
        resolveMusicUrl: async () => ({ ok: false, attempts: [], code: "WJ-1013", message: "空 attempts" }),
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(() => service.fetch(song(), "standard"), MediaSourceUnavailableError);
    assert.equal(h.recorded.length, 0);
    assert.equal(h.loggedErrors, 1);
    assert.equal(h.toasts.length, 1);
});

test("[C6] 静态断言：全仓 `failureStore.record(` 只出现在 singleton 装配里", () => {
    const roots = ["src/renderer", "src/shared"];
    let hits = 0;
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true })) {
            const relative = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(relative);
                continue;
            }
            if (!/\.(ts|tsx)$/.test(entry.name)) {
                continue;
            }
            // 跳过测试目录：断言文本本身会命中，不能把自己数进去
            if (relative.includes("__tests__")) {
                continue;
            }
            const content = fs.readFileSync(path.join(process.cwd(), relative), "utf-8");
            const needle = ["failureStore", ".record("].join("");
            hits += content.split(needle).length - 1;
        }
    };
    roots.forEach(walk);
    // 允许 1 处：singleton.ts 的装配（注入给 createMediaSourceService）
    assert.equal(hits, 1, `failureStore.record( 命中 ${hits} 处，只允许 singleton 装配那 1 处`);
});

test("[本地分支] 走插件、不探测、不落库", async () => {
    const h = harness();
    let probes = 0;
    h.deps.probe = async () => {
        probes += 1;
        return { ok: true, verdict: "ok", fromCache: false };
    };
    h.deps.plugins.getMediaSource = async () => ({ url: "file:///music/a.flac" });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song({ platform: "本地" }), "standard");
    assert.equal(result.mediaSource?.url, "file:///music/a.flac");
    assert.equal(probes, 0, "本地文件不探测");
    assert.equal(h.recorded.length, 0, "本地失败不写 playFailures");
});

// ---------------------------------------------------------------------------
// NOSRC 组：安装包「一个音源脚本都不带」的场景
//
// 真实环境是：全新安装后只有内置的平台元数据适配器（首页 / 排行榜 / 歌单漫游能看），
// 但没有任何音源脚本 → 网络歌曲必然取不到地址。
// 这组的价值：这种情况下不许走完整取址链路，也不许让用户看到
// 「所有音源均无法播放」这种既看不懂、又没有可执行动作的提示。
//
// ⚠️ 关键语义拆分（历史回归点）：
// - 「全局一个可用源都没有」→ 才拦，抛 `MediaSourceNoSourceError`；
// - 「有源、但当前这首的平台没有对应源」→ **不拦**，走既有失败链路（`WJ-1005`）。
// 并且判据只能来自**播放真正会用的注册表**（`hasUsableMusicSource`），
// 绝不能来自 legacy MF 插件列表（`listMusicSourcePlugins`）。
// ---------------------------------------------------------------------------

test("[NOSRC] 一个可用音源都没有：抛 MediaSourceNoSourceError、只弹一条提示、不落失败库", async () => {
    let resolveCalls = 0;
    const h = harness({
        // 关键：主进程说「启用中且支持 musicUrl 的源一个都没有」
        hasUsableMusicSource: async () => false,
        // 生产环境里 legacy 插件目录同样是空的，一并还原出来（它不该是判据，但也不能让断言失真）
        plugins: {
            listMusicSourcePlugins: () => [],
            getMediaSource: async () => null,
        },
        resolveMusicUrl: async () => {
            resolveCalls += 1;
            return { ok: false, attempts: [attempt("error")], code: "WJ-1013", message: "不该被调用" };
        },
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(
        () => service.fetch(song(), "standard"),
        (error: Error) => {
            assert.equal(error.name, "MediaSourceNoSourceError");
            assert.ok(error instanceof MediaSourceNoSourceError, "必须抛专用错误类型（播放器靠它停止跳歌）");
            // 继承关系是硬要求：`retryFailure` 等既有代码用 instanceof 父类判定「业务失败」
            assert.ok(
                error instanceof MediaSourceUnavailableError,
                "必须是 MediaSourceUnavailableError 的子类，否则会被当成结构性错误上抛",
            );
            assert.deepEqual((error as MediaSourceNoSourceError).attempts, [], "一次尝试都没发生");
            assert.match(error.message, /未导入可用音源/);
            return true;
        },
    );

    assert.equal(resolveCalls, 0, "没音源就不该走 lx 取址（走完也只会全失败）");
    assert.equal(h.toasts.length, 1, "只弹一条：不许再叠「所有音源均无法播放」");
    assert.match(h.toasts[0], /未导入可用音源/, "文案必须包含用户能看懂的那句原话");
    assert.match(h.toasts[0], /音源管理/, "要指向能解决问题的入口");
    assert.equal(h.recorded.length, 0, "没音源不是「这个源挂了」：不许写失败记录（否则列表堆满永远重试不成功的行）");
    assert.deepEqual(h.metaLog, [null], "首次播放失败要清掉上一首的取址元信息");
});

test("[NOSRC-REGRESSION] legacy 插件目录为空、但运行时**有源**：必须放行（导入前后表现不能一样）", async () => {
    // 这正是 adbf257 引入的回归现场：判据错用了 legacy `musicfree-plugins`
    // （用户通过「音源管理」导入的脚本落在 `wujie-sources`，这个目录永远空），
    // 于是导入 5 个脚本之后守卫仍恒为真 —— 点任何网络歌曲都是「未导入可用音源」。
    const h = harness({
        // 路由到真正注册表：有源
        hasUsableMusicSource: async () => true,
        // 旧判据的来源：空（必须**不再**影响播放）
        plugins: {
            listMusicSourcePlugins: () => [],
            getMediaSource: async () => null,
        },
        resolveMusicUrl: async () => ({
            ok: true,
            url: "https://cdn.example/after-import.mp3",
            nativeQuality: "320k",
            sourceId: "s1::tx",
            sourceKey: "tx",
            scriptId: "s1",
            scriptName: "星海",
            actualPlatform: "tx",
            verifiedAt: 999,
            fromCache: false,
        }),
    });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song(), "standard");

    assert.equal(result.mediaSource?.url, "https://cdn.example/after-import.mp3", "有源就必须真的去取址");
    assert.equal(h.toasts.length, 0, "导入音源之后不许再弹「未导入可用音源」");
    assert.equal(h.recorded.length, 0, "成功不落库");
});

test("[NOSRC] 有源但**当前平台没有对应源**：不拦，走编排的 WJ-1005 + commitFailure", async () => {
    // 用户只装了网易云的源，去播 QQ 的歌：
    // 说「未导入可用音源」是**假话**（他已经导入了），还会把他引去重复导入。
    // 正确行为是让编排层回 WJ-1005（平台 tx 下没有启用中且支持 musicUrl 的音源），
    // 再走既有的「所有音源均无法播放」失败提示。
    const h = harness({
        hasUsableMusicSource: async () => true,
        resolveMusicUrl: async () => ({
            ok: false,
            attempts: [
                {
                    scriptName: "-",
                    sourceId: "-",
                    sourceKey: "tx",
                    platform: "tx",
                    quality: "standard",
                    verdict: "noSource",
                    code: "WJ-1005",
                    message: "平台 tx 下没有启用中且支持 musicUrl 的音源",
                },
            ],
            code: "WJ-1013",
            message: "全部平台×档位×源均失败（1 次尝试）",
        }),
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(
        () => service.fetch(song(), "standard"),
        (error: Error) => {
            assert.ok(
                !(error instanceof MediaSourceNoSourceError),
                "有源就不能抛 NoSource —— 那会让播放器以为「换下一首也没用」而停在原地",
            );
            assert.ok(error instanceof MediaSourceUnavailableError, "仍要是业务失败（ok:false 语义）");
            return true;
        },
    );

    assert.equal(h.recorded.length, 1, "要落库：这是这一首的取址失败，不是「没装音源」");
    assert.equal(h.recorded[0].attempts[0].code, "WJ-1005", "attempts 要原样透传编排层的归因");
    assert.equal(h.toasts.length, 1);
    assert.match(h.toasts[0], /所有音源均无法播放/, "这是既有的失败提示，不是「未导入」");
    assert.doesNotMatch(h.toasts[0], /未导入/, "绝不能把用户引去重复导入已导入的脚本");
});

test("[NOSRC] 没音源也要能播**本地**歌曲（本地分支在拦截之前）", async () => {
    const h = harness({
        hasUsableMusicSource: async () => false,
        plugins: {
            listMusicSourcePlugins: () => [],
            getMediaSource: async () => ({ url: "file:///music/a.flac" }),
        },
    });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song({ platform: "本地" }), "standard");

    assert.equal(result.mediaSource?.url, "file:///music/a.flac", "本地文件不依赖任何音源脚本");
    assert.equal(h.toasts.length, 0, "本地歌曲不该被「未导入可用音源」拦住");
    assert.equal(h.recorded.length, 0, "本地失败不写 playFailures");
});

test("[NOSRC] 探测模式：没音源时静默失败（不弹 Toast、不动 meta）", async () => {
    const h = harness({
        hasUsableMusicSource: async () => false,
        plugins: {
            listMusicSourcePlugins: () => [],
            getMediaSource: async () => null,
        },
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(
        () => service.fetch(song(), "high", { probeMode: true }),
        MediaSourceNoSourceError,
    );

    assert.equal(h.toasts.length, 0, "预加载 / 档位探测每探一次弹一条会把界面刷满");
    assert.deepEqual(h.metaLog, [], "探测不写也不清「当前播放源」，免得播放页被探测结果刷掉");
    assert.equal(h.recorded.length, 0);
});

test("[D2] MF 兜底：假成功地址必须判 probeFailed", async () => {
    const h = harness({
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "tx" }],
            getMediaSource: async () => ({ url: "https://fake.example/x.mp3" }),
        },
        probe: async () => ({ ok: false, verdict: "badStatus", fromCache: false, detail: "HTTP 404" }),
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(() => service.fetch(song(), "standard"), MediaSourceUnavailableError);
    assert.equal(h.recorded.length, 1);
    const mfAttempt = h.recorded[0].attempts.find((item) => item.sourceId === "mf:tx");
    assert.equal(mfAttempt?.verdict, "probeFailed", "假成功地址必须判 probeFailed");
    assert.equal(mfAttempt?.code, "WJ-1007");
});

test("[D3] MF 兜底成功：写 meta 且 actualPlatform 是插件平台", async () => {
    const h = harness({
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "wy" }],
            getMediaSource: async () => ({ url: "https://cdn.example/mf.mp3" }),
        },
    });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song(), "standard");
    assert.equal(result.mediaSource?.url, "https://cdn.example/mf.mp3");
    assert.equal(h.recorded.length, 0, "兜底成功不落库");
    const meta = h.metaLog[h.metaLog.length - 1] as { actualPlatform?: string; sourceId?: string };
    assert.equal(meta?.actualPlatform, "wy");
    assert.equal(meta?.sourceId, "mf:wy");
});

test("[D3b] MF 兜底成功：meta.nativeQuality 必须用实测反推，不能写请求四档", async () => {
    const h = harness({
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "wy" }],
            getMediaSource: async () => ({ url: "https://cdn.example/mf.mp3" }),
        },
        // 服务端实际给的是 128k mp3（即使请求 standard/high）
        probe: async () => ({
            ok: true,
            verdict: "ok",
            fromCache: false,
            verifiedAt: 111,
            totalLength: 3_500_000,
            format: { codec: "mp3", lossless: false, bitrate: 128 },
        }),
    });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song(), "standard");
    assert.equal(result.mediaSource?.url, "https://cdn.example/mf.mp3");
    const meta = h.metaLog[h.metaLog.length - 1] as { nativeQuality?: string };
    assert.equal(meta?.nativeQuality, "128k", "必须用容器头实测反推真实档位");
    assert.notEqual(meta?.nativeQuality, "standard", "请求四档不能写进原生档位");
});

test("[D3c] MF 兜底成功但读不出实测：nativeQuality 不填（不回落请求档位）", async () => {
    const h = harness({
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "wy" }],
            getMediaSource: async () => ({ url: "https://cdn.example/mf.mp3" }),
        },
        // 默认 probe 不带 format / totalLength：推不出档位
    });
    const service = createMediaSourceService(h.deps);

    await service.fetch(song(), "high");
    const meta = h.metaLog[h.metaLog.length - 1] as { nativeQuality?: string };
    assert.equal(meta?.nativeQuality, undefined, "没有实测就不填，绝不回落到请求档位");
});

test("[D4] MF 插件抛错记 error，然后继续下一个插件", async () => {
    let calls = 0;
    const h = harness({
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "tx" }, { platform: "wy" }],
            getMediaSource: async (platform) => {
                calls += 1;
                if (platform === "tx") {
                    throw new Error("插件崩了");
                }
                return { url: "https://cdn.example/mf2.mp3" };
            },
        },
    });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song(), "standard");
    assert.equal(calls, 2, "第一个插件抛错后必须继续试第二个");
    assert.equal(result.mediaSource?.url, "https://cdn.example/mf2.mp3");
});

test("[E] 切档位/连续 fetch：inflight 去重后自动释放", async () => {
    /**
     * 外部闸门（而不是「在 mock 里把 resolve 存到变量里」）。
     *
     * 取址流程开头有一次 `await hasUsableMusicSource()`，`resolveMusicUrl`
     * 不再是**同步**进入的；靠「调完 fetch 立刻 `resolveOnce?.()`」会变成
     * 依赖微任务层数的脆弱写法（漏一拍就永久 pending）。
     * 闸门在 mock 外面创建，调用时序与它无关。
     */
    let release = (): void => {
        throw new Error("闸门未初始化");
    };
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let calls = 0;
    const h = harness({
        resolveMusicUrl: async () => {
            calls += 1;
            await gate;
            return {
                ok: true,
                url: "https://cdn.example/a.mp3",
                nativeQuality: "320k",
                sourceId: "s1::tx",
                sourceKey: "tx",
                scriptId: "s1",
                scriptName: "星海",
                actualPlatform: "tx",
                fromCache: false,
            };
        },
    });
    const service = createMediaSourceService(h.deps);

    const first = service.fetch(song(), "high");
    const second = service.fetch(song(), "high");
    assert.equal(service.getInflightCount(), 1, "同 key 只应有一个在飞请求");
    assert.equal(first, second, "并发调用必须复用同一个 Promise");

    release();
    await first;
    assert.equal(calls, 1, "去重后底层只调了 1 次");
    assert.equal(service.getInflightCount(), 0, "完成后必须从在飞表移除");
});

test("[E] 业务错误透传：MediaSourceInputError / MediaSourcePreempted 不落库、不 Toast", async () => {
    for (const error of [new MediaSourceInputError("WJ-1014 缺字段"), new MediaSourcePreempted()]) {
        const h = harness({
            resolveMusicUrl: async () => {
                throw error;
            },
        });
        const service = createMediaSourceService(h.deps);
        await assert.rejects(() => service.fetch(song(), "standard"), error.constructor as never);
        assert.equal(h.recorded.length, 0, `${error.name} 不应落库`);
        assert.equal(h.toasts.length, 0, `${error.name} 不应 Toast`);
    }
});

// ---------------------------------------------------------------------------
// F 组：T10 单条重试 / 清空（retryFailure / clearFailures）
// 顺序是这组测试的全部价值：「清缓存 → 重置熔断 → 重跑」写成别的顺序，代码照样跑通，
// 但用户点「重试」会没有任何反应。
// ---------------------------------------------------------------------------

test("[F1] retryFailure 成功：bump → 清缓存 → 重置熔断 → 重跑(skipCache) → markResolved", async () => {
    const skipped: Array<boolean | undefined> = [];
    const h = harness({
        resolveMusicUrl: async (_item, _quality, options) => {
            h.order.push("rerun");
            skipped.push(options?.skipCache);
            return {
                ok: true,
                url: "https://cdn.example/retry.mp3",
                nativeQuality: "flac",
                sourceId: "s1::tx",
                sourceKey: "tx",
                scriptId: "s1",
                scriptName: "星海",
                actualPlatform: "tx",
                verifiedAt: 456,
                fromCache: false,
            };
        },
    });
    const service = createMediaSourceService(h.deps);

    const outcome = await service.retryFailure(song(), "high");

    assert.equal(outcome.ok, true);
    if (outcome.ok) {
        // E27：重试成功也返回用户档位（原生 flac 只在 meta 里）
        assert.equal(outcome.quality, "high", "quality 必须是用户档位");
        assert.equal(outcome.mediaSource?.url, "https://cdn.example/retry.mp3");
    }
    assert.deepEqual(h.order, ["bumpRetryCount", "clearResolveCache", "resetBreaker", "rerun", "markResolved"]);
    assert.deepEqual(skipped, [true], "重跑必须带 skipCache，否则命中 10min 内的旧结果");
    assert.deepEqual(h.bumped, ["tx:m1"], "retryCount 记在 `${platform}:${musicId}`");
    assert.deepEqual(h.resolved, ["tx:m1"], "成功要置 resolvedAt（不删行）");
    assert.equal(h.recorded.length, 0, "重试成功不落库");
    assert.equal(h.toasts.length, 0, "重试成功不 Toast");
});

test("[F2] retryFailure 仍失败：返回 ok:false + 落库 1 次 + Toast 1 次 + **不** markResolved", async () => {
    const h = harness({
        resolveMusicUrl: async () => {
            h.order.push("rerun");
            return {
                ok: false,
                attempts: [attempt("probeFailed"), attempt("breakerOpen")],
                code: "WJ-1013",
                message: "所有音源均取址失败",
            };
        },
    });
    const service = createMediaSourceService(h.deps);

    const outcome = await service.retryFailure(song(), "standard");

    assert.equal(outcome.ok, false, "业务失败必须返回 ok:false，不能抛");
    if (!outcome.ok) {
        assert.equal(outcome.attempts.length, 2, "attempts 要原样透传给 T10 的列表行");
        // 文案来自 MediaSourceUnavailableError（含尝试次数），T10 直接展示
        assert.match(outcome.message, /无法播放/);
        assert.match(outcome.message, /2 次尝试/);
    }
    assert.equal(h.recorded.length, 1, "仍失败要继续落库（唯一入口 commitFailure）");
    assert.equal(h.toasts.length, 1, "仍失败要 Toast，不能让用户白等");
    assert.deepEqual(h.resolved, [], "失败绝不能置 resolvedAt");
    assert.deepEqual(h.bumped, ["tx:m1"], "即使失败，用户点过这次也要 +1");
    // 失败仍要把两个前置钩子跑完（否则下一次重试又会撞上同一个熔断）
    assert.deepEqual(h.order, ["bumpRetryCount", "clearResolveCache", "resetBreaker", "rerun"]);
});

test("[F3] 熔断重置必须**早于**重跑（顺序错了就是「点了没反应」）", async () => {
    const h = harness({
        resolveMusicUrl: async () => {
            h.order.push("rerun");
            return { ok: false, attempts: [attempt("error")], code: "WJ-1013", message: "全失败" };
        },
    });
    const service = createMediaSourceService(h.deps);

    await service.retryFailure(song(), "standard");

    const resetIndex = h.order.indexOf("resetBreaker");
    const rerunIndex = h.order.indexOf("rerun");
    assert.ok(resetIndex >= 0, "必须重置熔断");
    assert.ok(rerunIndex >= 0, "必须重跑");
    assert.ok(resetIndex < rerunIndex, `resetBreaker(${resetIndex}) 必须在 rerun(${rerunIndex}) 之前`);
});

test("[F4] 前置钩子抛错**不阻断**重试（按钮不能因为清缓存失败就点不动）", async () => {
    const h = harness({
        resolveMusicUrl: async () => {
            h.order.push("rerun");
            return {
                ok: true,
                url: "https://cdn.example/ok.mp3",
                nativeQuality: "320k",
                sourceId: "s1::tx",
                sourceKey: "tx",
                scriptId: "s1",
                scriptName: "星海",
                actualPlatform: "tx",
                fromCache: false,
            };
        },
    });
    h.deps.retryHooks.clearResolveCache = async () => {
        throw new Error("mock 清缓存失败");
    };
    const service = createMediaSourceService(h.deps);

    const outcome = await service.retryFailure(song(), "high");

    assert.equal(outcome.ok, true, "钩子失败不影响重试结果");
    assert.ok(h.order.includes("rerun"), "钩子抛错后仍必须重跑");
    assert.equal(h.loggedErrors, 1, "钩子失败要记 error 日志（不静默）");
    assert.deepEqual(h.resolved, ["tx:m1"]);
});

test("[F5] clearFailures 只清表：不动熔断、不动缓存、不取址", async () => {
    let resolveCalls = 0;
    const h = harness({
        resolveMusicUrl: async () => {
            resolveCalls += 1;
            return { ok: false, attempts: [attempt("error")], code: "WJ-1013", message: "不该被调用" };
        },
    });
    const service = createMediaSourceService(h.deps);

    await service.clearFailures();

    assert.equal(h.cleared, 1, "必须清一次表");
    assert.equal(resolveCalls, 0, "清列表不是「帮我修好」，不许触发取址");
    assert.deepEqual(h.order, [], "不许动熔断 / 解析缓存");
});

// ---------------------------------------------------------------------------
// NOSRC 组补充：[①.5 守卫的**位置**与**接线**]
//
// 上面几条钉的是「判据答什么」，这里钉两件更容易被悄悄改坏的事：
// 1. 位置 —— 守卫必须仍然在本地分支**之后**（本地歌不能因为没音源被拦）；
// 2. 接线 —— 生产单例注入的必须是落雪运行时那条查询，不能是 legacy 插件列表。
//    这条尤其重要：单元测试全部走依赖注入，接线错了**任何**行为用例都测不出来，
//    而它正是用户报的那个 bug 的唯一成因。
// ---------------------------------------------------------------------------

test("[NOSRC] 本地平台**不问**「有没有音源」（守卫必须在本地分支之后）", async () => {
    let asked = 0;
    const h = harness({
        hasUsableMusicSource: async () => {
            asked += 1;
            return false;
        },
    });
    h.deps.plugins.getMediaSource = async () => ({ url: "file:///music/b.flac" });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song({ platform: "本地" }), "standard");

    assert.equal(result.mediaSource?.url, "file:///music/b.flac", "本地文件不走网络，必须能播");
    assert.equal(asked, 0, "本地分支必须在守卫之前返回：否则清空音源脚本会让本地歌也播不了");
    assert.equal(h.toasts.length, 0);
});

test("[NOSRC] 守卫只在取址前问一次，且**不缓存**结论（用户刚导入音源就要生效）", async () => {
    let asked = 0;
    const answers = [false, true];
    const h = harness({
        hasUsableMusicSource: async () => {
            asked += 1;
            return answers[Math.min(asked - 1, answers.length - 1)];
        },
        /**
         * legacy 插件目录也必须**空**：①.5 的判据是「两个注册表都空」才算没音源
         * （R1：只装了 legacy 插件的用户要能靠 ④ 兜底播出）。默认 harness 里那条
         * 「本地」插件是非空的，留着它这条用例就永远走不到守卫里。
         */
        plugins: {
            listMusicSourcePlugins: () => [],
            getMediaSource: async () => null,
        },
        resolveMusicUrl: async () => ({
            ok: true,
            url: "https://cdn.example/just-imported.mp3",
            nativeQuality: "320k",
            sourceId: "s1::tx",
            sourceKey: "tx",
            scriptId: "s1",
            scriptName: "星海",
            actualPlatform: "tx",
            verifiedAt: 1,
            fromCache: false,
        }),
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(() => service.fetch(song(), "standard"), MediaSourceNoSourceError);
    assert.equal(asked, 1, "一次 fetch 只问一次，别在链路里反复打主进程");

    // 用户去「音源管理」导入脚本后立刻再点同一首：必须立刻放行（不能把 false 记在模块里）
    const result = await service.fetch(song(), "standard");
    assert.equal(result.mediaSource?.url, "https://cdn.example/just-imported.mp3", "导入之后必须真的取到地址");
    assert.equal(asked, 2, "每次播放都要重新问 —— 用户刚导入完音源就该能播");
    assert.equal(h.toasts.length, 1, "只该有第一次那条「未导入」，第二次不许再弹");
});

// ---------------------------------------------------------------------------
// R1 / R4：①.5 守卫的**判据组合**与**位置**（QA 回归项）
//
// R1（用户可见回归）：只装了 legacy MF 插件、没导入任何落雪脚本的用户，修复前
// ③ 失败后 ④ MF 兜底能播出；判据只看落雪运行时后，①.5 直接抛 `MediaSourceNoSourceError`，
// 连 ④ 都不试 —— 侧边栏「插件管理」那条路还活着，这是实打实的功能退化。
// 修法：两个注册表都空才算「一个源都没有」。
//
// R4（与注释对齐）：守卫原本在 ②.5 播放缓存之前，导致「已经落盘的歌」也被封掉。
// 已落盘的歌是本机文件、断网也能放，不该因为用户后来清空音源脚本就一起封。
// ---------------------------------------------------------------------------

test("[NOSRC][R1] 只装了 legacy MF 插件（落雪脚本 0 个）：必须走 ④ 兜底播出，不许抛 NoSource", async () => {
    let asked = 0;
    const h = harness({
        // 落雪运行时：一个脚本都没导入（这批用户从没打开过「音源管理」）
        hasUsableMusicSource: async () => {
            asked += 1;
            return false;
        },
        // legacy MF 插件目录：只有这一条插件，它正是 ④ 兜底的地址来源
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "tx" }],
            getMediaSource: async () => ({ url: "https://cdn.example/legacy-mf.mp3" }),
        },
        resolveMusicUrl: async () => ({
            ok: false,
            attempts: [attempt("noSource")],
            code: "WJ-1013",
            message: "落雪运行时没有源",
        }),
    });
    const service = createMediaSourceService(h.deps);

    const result = await service.fetch(song(), "standard");

    assert.equal(
        result.mediaSource?.url,
        "https://cdn.example/legacy-mf.mp3",
        "legacy 插件能给出可播地址就必须播出 —— 这是修复前用户本来有的能力",
    );
    assert.equal(asked, 1, "落雪运行时仍要问（它才是主判据），只是不能单独成判");
    assert.equal(h.toasts.length, 0, "能播就不许弹「未导入可用音源」");
    assert.equal(h.recorded.length, 0, "兜底成功不落库");
});

test("[NOSRC][R1] 只有 legacy 插件但 ④ 也取不到：走既有失败链路，不是「未导入可用音源」", async () => {
    // 「装了插件、但这首取不到」的语义是「这一首失败」，不是「没装音源」。
    // 说「未导入」会让他去重复装插件，而且播放器会以为换下一首也没用。
    const h = harness({
        hasUsableMusicSource: async () => false,
        plugins: {
            listMusicSourcePlugins: () => [{ platform: "tx" }],
            getMediaSource: async () => ({ url: "https://fake.example/x.mp3" }),
        },
        probe: async () => ({ ok: false, verdict: "badStatus", fromCache: false, detail: "HTTP 404" }),
    });
    const service = createMediaSourceService(h.deps);

    await assert.rejects(
        () => service.fetch(song(), "standard"),
        (error: Error) => {
            assert.ok(
                !(error instanceof MediaSourceNoSourceError),
                "有 legacy 插件就必须真的去试 ④，不能提前判「没音源」",
            );
            assert.ok(error instanceof MediaSourceUnavailableError, "仍是业务失败（ok:false 语义）");
            return true;
        },
    );

    assert.equal(h.recorded.length, 1, "这一首取址失败要落库");
    assert.match(h.toasts[0], /所有音源均无法播放/, "用既有的失败提示");
    assert.doesNotMatch(h.toasts[0], /未导入/, "他装了插件，不能把「未导入」当结论");
});

/** 播放缓存 preload 桥的桩（`media-cache/renderer` 每次调用都现取 window，随时可换） */
interface IMediaCacheBridgeStub {
    /** `lookup` 收到的缓存键 */
    keys: string[];
    /** 命中时返回的内容（`null` = 未命中） */
    hit: { url: string; native?: string; sourceId?: string } | null;
}

/**
 * 临时装上 `@shared/media-cache` 桥并跑一段逻辑，结束后**一定**拆掉。
 *
 * 拆掉是必须的：`media-source.test.ts` 里其余用例都跑在「没有桥」的环境下
 * （`isMediaCacheAvailable() === false`），残留桥会改变它们的调用时序。
 *
 * @param hit 命中内容（`null` = 未命中）
 * @param run 被测逻辑
 * @returns 桥桩（断言缓存键用）
 */
async function withMediaCacheBridge<T>(
    hit: IMediaCacheBridgeStub["hit"],
    run: (stub: IMediaCacheBridgeStub) => Promise<T>,
): Promise<{ result: T; stub: IMediaCacheBridgeStub }> {
    const stub: IMediaCacheBridgeStub = { keys: [], hit };
    const globalWithWindow = globalThis as { window?: unknown };
    globalWithWindow.window = {
        "@shared/media-cache": {
            lookup: async (key: string) => {
                stub.keys.push(key);
                return stub.hit;
            },
        },
    };
    try {
        return { result: await run(stub), stub };
    } finally {
        delete globalWithWindow.window;
    }
}

test("[NOSRC][R4] 播放缓存命中时**一次都不问**「有没有音源」（已落盘的歌断网也要能放）", async () => {
    let asked = 0;
    const h = harness({
        // 用户后来清空了所有音源脚本
        hasUsableMusicSource: async () => {
            asked += 1;
            return false;
        },
        plugins: {
            listMusicSourcePlugins: () => [],
            getMediaSource: async () => null,
        },
        resolveMusicUrl: async () => {
            throw new Error("缓存命中不该走网络取址");
        },
    });
    const service = createMediaSourceService(h.deps);

    const { result, stub } = await withMediaCacheBridge(
        { url: "melodock-cache://local/tx%3Am1%3Astandard", native: "flac", sourceId: "s1::tx" },
        () => service.fetch(song(), "standard"),
    );

    assert.equal(result.mediaSource?.url, "melodock-cache://local/tx%3Am1%3Astandard", "必须直接用本地缓存文件");
    // E27：缓存里记的是原生 flac，但返回给 currentQuality 的必须是用户档位 standard
    assert.equal(result.quality, "standard", "档位必须是用户四档，不是缓存里的原生档位");
    assert.deepEqual(stub.keys, ["tx:m1:standard"], "缓存键要带档位（不同档位是不同文件）");
    assert.equal(asked, 0, "缓存命中说明不用去网上取，守卫一次都不该问（问了也不影响播放）");
    assert.equal(h.toasts.length, 0, "缓存命中的歌不许弹「未导入可用音源」");
});

test("[NOSRC][R4] 缓存未命中 + 两个注册表都空 → 仍提示「未导入可用音源」（守卫没被挪飞）", async () => {
    const h = harness({
        hasUsableMusicSource: async () => false,
        plugins: {
            listMusicSourcePlugins: () => [],
            getMediaSource: async () => null,
        },
    });
    const service = createMediaSourceService(h.deps);

    const { stub } = await withMediaCacheBridge(null, async () => {
        await assert.rejects(() => service.fetch(song(), "standard"), MediaSourceNoSourceError);
    });

    assert.deepEqual(stub.keys, ["tx:m1:standard"], "先查缓存，确认没命中才拦");
    assert.equal(h.toasts.length, 1, "该提示的场景仍要提示，而且只提示一条");
    assert.match(h.toasts[0], /未导入可用音源/);
    assert.equal(h.recorded.length, 0, "没音源不落失败记录");
});

test("[WIRING] singleton 的 ①.5 判据接的是 lx-bridge，不是 legacy 插件列表", () => {
    const source = fs.readFileSync(path.join(process.cwd(), "src/renderer/core/media-source/singleton.ts"), "utf-8");

    // 装配处允许两种写法：简写属性 `hasUsableMusicSource,` 或显式 `hasUsableMusicSource: hasUsableMusicSource,`
    const wired =
        /^\s*hasUsableMusicSource,\s*$/m.exec(source) ??
        /^\s*hasUsableMusicSource:\s*([A-Za-z_$][\w$]*)\s*,\s*$/m.exec(source);
    assert.ok(wired, "singleton.ts 必须显式注入 hasUsableMusicSource（漏了就变成 undefined → fetch 时 TypeError）");
    if (wired[1] !== undefined) {
        assert.equal(wired[1], "hasUsableMusicSource", "注入的标识符必须就是 lx-bridge 导出的那个函数");
    }

    assert.match(
        source,
        /import\s*\{[^}]*\bhasUsableMusicSource\b[^}]*\}\s*from\s*"\.\/lx-bridge"/,
        "只能来自 ./lx-bridge（落雪运行时）；接回 PluginManager 就是 adbf257 的回归",
    );

    // 反向断言：不允许把 legacy 插件列表当判据（这正是原 bug 的写法）
    assert.doesNotMatch(
        source,
        /hasUsableMusicSource:\s*(async\s*)?\(\s*\)\s*=>[\s\S]{0,80}getSortedSupportedPlugin/,
        "①.5 判据绝不能退回 legacy `musicfree-plugins` 目录（那套注册表恒为空）",
    );
});

/**
 * 静态接线：①.5 的拦截条件必须**同时**引用两个注册表。
 *
 * ## 这条规则为什么被重写（QA 在 R1 回归里发现的问题）
 * 上一版的规则是全文正则 `/listMusicSourcePlugins\(\s*\)\s*\.\s*length/`（「不许就地拿
 * legacy 列表当判据」）。R1 之后正确写法变成了「两个注册表都空才拦」，于是：
 * - **绕行即可通过**：把列表先取到局部变量（`const pls = deps.plugins.listMusicSourcePlugins(); pls.length`）
 *   就再也匹配不上 —— 而这恰好是正确写法；同理，把逻辑改写成**同样形状的错误代码**也抓不到。
 *   一条「正确答案必须靠改形状才能过」的规则，奖励的是文风而不是语义。
 * - **注释即可误报**：正则读原始文本，注释里出现这段字符就命中。
 * 所以它已经从守卫退化成形式主义，必须换掉。换成什么：
 * - 语义（「两个都空才算没源」）→ 上面两条 `[NOSRC][R1]` 行为用例 + `[NOSRC]` 那组钉住，行为比文本可靠；
 * - 接线（「别把其中一个注册表整个删掉」）→ 就是下面这条，用 AST 抽 `throw MediaSourceNoSourceError`
 *   所在 `if` 的条件，并把同文件内的局部变量展开一层，于是
 *   `if (!hasAnyRegistrySource)` 这种间接写法也能追到真正引用的两个查询。
 *
 * 已实测这条规则的判别力：把 `a8b0d6e`（R1 回归版）的 `index.ts` 喂进去，它只解析出
 * `hasUsableMusicSource`，断言 `listMusicSourcePlugins` 时**必然失败**。
 */
test("[WIRING] ①.5 的拦截条件必须**同时**引用两个注册表（禁回「只看 legacy」/「只看落雪」）", () => {
    const source = fs.readFileSync(path.join(process.cwd(), "src/renderer/core/media-source/index.ts"), "utf-8");
    const guard = extractNoSourceGuard(source);

    assert.ok(
        guard.names.has("hasUsableMusicSource"),
        `①.5 必须问落雪运行时（用户从「音源管理」导入的脚本只在这里）。条件：${guard.conditionText}`,
    );
    assert.ok(
        guard.names.has("listMusicSourcePlugins"),
        "①.5 必须同时看 legacy MF 插件列表：「插件管理」那条路仍然活着，" +
            `只装了 legacy 插件的用户靠 ④ 兜底播出，漏判就让他们连 ④ 都不试（R1）。条件：${guard.conditionText}`,
    );
});

test("[F6] retryFailure 遇到结构化异常仍上抛（不伪装成「取不到地址」）", async () => {
    for (const error of [new MediaSourceInputError("WJ-1014 缺字段"), new MediaSourcePreempted()]) {
        const h = harness({
            resolveMusicUrl: async () => {
                throw error;
            },
        });
        const service = createMediaSourceService(h.deps);

        await assert.rejects(() => service.retryFailure(song(), "standard"), error.constructor as never);
        assert.equal(h.recorded.length, 0, `${error.name} 不应落库`);
        assert.equal(h.toasts.length, 0, `${error.name} 不应 Toast`);
        assert.deepEqual(h.resolved, [], `${error.name} 不应置 resolvedAt`);
    }
});

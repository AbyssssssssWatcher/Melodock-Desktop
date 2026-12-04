/**
 * @file renderer/core/shuffle-fm/__tests__/shuffle-fm.test.ts
 * @description
 * 刷歌「按平台个人 FM」取歌源的离线单测。运行：
 * `npx tsx --test src/renderer/core/shuffle-fm/__tests__/shuffle-fm.test.ts`
 *
 * 只测**纯函数 + 可注入依赖的取数**（不碰 Electron / 真实网络）：
 * - 指定平台时取歌走该平台 FM（不是本地池）；
 * - 无平台时源为空 → 刷歌落回本地推荐（行为不变的判定依据）；
 * - 续批按 id 去重；
 * - 切平台 / 退出清状态；
 * - 卡片点击应算出「带平台进刷歌」的目标平台。
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import type { IRemoteSong } from "@shared/platform-adapter/main/types";
import type { IAccountFeedRequest, IMergedAccountFeedPage } from "@renderer/core/account-feed";
import {
    clearShuffleFmSource,
    dedupeFmSongs,
    getShuffleFmSource,
    isShuffleFmPlatform,
    normalizeFmSongs,
    resolveCardFmTarget,
    setShuffleFmSource,
} from "../source";
import { fetchPlatformFmSongs, type IShuffleFmFetchDeps } from "../fetch";
import {
    consumeFmFallbackNotice,
    getFmCatalogUnavailableReason,
    isFmCatalogUnavailable,
    isFmSelectionUnavailable,
    resetFmSelectionAvailability,
} from "../mode-availability";

/** 造一首平台统一歌曲 */
function song(platform: string, id: string, title = `歌${id}`): IRemoteSong {
    return {
        platform: platform as IRemoteSong["platform"],
        id,
        title,
        artist: "歌手",
        duration: 180,
    };
}

/** 每个用例前把模块级源状态清干净（否则同进程用例互相污染） */
beforeEach(() => {
    clearShuffleFmSource();
    resetFmSelectionAvailability();
});

/* ------------------------------------------------------------ 平台判定 */

test("isShuffleFmPlatform：认 5 家个人 FM 平台，拒绝 kw / all / 脏值", () => {
    for (const p of ["wy", "tx", "kg", "qishui", "bodian"] as const) {
        assert.equal(isShuffleFmPlatform(p), true, `${p} 应有个人 FM`);
    }
    for (const bad of ["kw", "all", "", "wy ", "QQ", undefined, null, 123]) {
        assert.equal(isShuffleFmPlatform(bad), false, `${String(bad)} 不应被当成 FM 平台`);
    }
});

/* ------------------------------------------------ 源状态（无平台 = 不改行为） */

test("无平台时源为 null —— 刷歌取数会走本地推荐引擎（行为不变的前提）", () => {
    // 模块初始 / 清空后必须是 null：controller 里 `if (getShuffleFmSource())` 为假，
    // 首批 / 续批才会逐字落回改造前的本地池路径。
    assert.equal(getShuffleFmSource(), null);
});

test("setShuffleFmSource：合法平台写入并可读回，保留 mode / scene", () => {
    const source = setShuffleFmSource({ platform: "qishui", mode: "SCENE_RCMD", scene: "1001" });
    assert.deepEqual(source, { platform: "qishui", mode: "SCENE_RCMD", scene: "1001" });
    assert.deepEqual(getShuffleFmSource(), { platform: "qishui", mode: "SCENE_RCMD", scene: "1001" });
});

test("切平台：后一次覆盖前一次，不残留旧平台", () => {
    setShuffleFmSource({ platform: "wy" });
    setShuffleFmSource({ platform: "tx" });
    assert.equal(getShuffleFmSource()?.platform, "tx");
});

test("退出清状态：clear 后回到 null", () => {
    setShuffleFmSource({ platform: "kg" });
    clearShuffleFmSource();
    assert.equal(getShuffleFmSource(), null);
});

test("非法平台 / 空入参一律清空（不会卡在一个未知平台上）", () => {
    setShuffleFmSource({ platform: "wy" });
    assert.equal(setShuffleFmSource({ platform: "kw" }), null);
    assert.equal(getShuffleFmSource(), null);

    setShuffleFmSource({ platform: "wy" });
    assert.equal(setShuffleFmSource(null), null);
    assert.equal(getShuffleFmSource(), null);
});

/* ------------------------------------------------------------- 卡片点击 */

test("卡片点击：优先用被点歌曲的平台进刷歌（→ startShuffleMode，而不是固定队列）", () => {
    assert.equal(resolveCardFmTarget("wy", "kg"), "wy", "歌曲来源优先");
});

test("卡片点击：歌曲平台非法时退回当前筛选平台", () => {
    assert.equal(resolveCardFmTarget(undefined, "bodian"), "bodian");
    assert.equal(resolveCardFmTarget("kw", "qishui"), "qishui");
});

test("卡片点击：两边都不是合法 FM 平台时返回 null（调用方回落旧固定队列播放）", () => {
    assert.equal(resolveCardFmTarget(undefined, "all"), null);
    assert.equal(resolveCardFmTarget("kw", undefined), null);
});

/* --------------------------------------------------------------- 去重 */

test("dedupeFmSongs：批内按歌曲键去重、丢脏数据、保持原顺序", () => {
    const list = [song("wy", "1"), song("wy", "1"), song("wy", "2"), { platform: "wy" } as IRemoteSong, song("tx", "1")];
    const out = dedupeFmSongs(list, new Set(), undefined);
    assert.deepEqual(out.map((s) => `${s.platform}:${s.id}`), ["wy:1", "wy:2", "tx:1"]);
});

test("dedupeFmSongs：排除集合里的歌不会出现在结果里", () => {
    const list = [song("wy", "1"), song("wy", "2"), song("wy", "3")];
    const out = dedupeFmSongs(list, new Set(["wy|1", "wy|3"]), undefined);
    assert.deepEqual(out.map((s) => s.id), ["2"]);
});

test("dedupeFmSongs：limit 截断", () => {
    const list = [song("wy", "1"), song("wy", "2"), song("wy", "3")];
    assert.equal(dedupeFmSongs(list, new Set(), 2).length, 2);
});

test("normalizeFmSongs：过滤掉无 platform / 无 id 的脏数据", () => {
    const list = [song("wy", "1"), { platform: "wy" } as IRemoteSong, { id: "x" } as IRemoteSong];
    assert.equal(normalizeFmSongs(list).length, 1);
});

/* --------------------------------------------------------- 取数分支 */

interface IRecordedCalls {
    feed: IAccountFeedRequest[];
    fm: Array<{ platform: string; options?: { mode?: string; scene?: string | null; limit?: number } }>;
    /** QQ 猜你喜欢默认批次调用次数 */
    guess: number;
    /** QQ 猜你喜欢按 pool 取数（poolId + limit） */
    guessPool: Array<{ pool: string; limit: number }>;
}

/**
 * 造一组假依赖：记录调用、按平台返回不同数据（不碰网络）。
 */
function makeDeps(payload: {
    feedSongs?: IRemoteSong[];
    feedItemType?: "song" | "sheet";
    fmSongs?: IRemoteSong[];
    /**
     * 按**调用参数**给歌（优先于 `fmSongs`）：用于区分「指定场景」与「回落默认流」
     * 两次调用的返回，验证空批次后的回落链路。
     */
    fmSongsResolver?: (
        platform: string,
        options?: { mode?: string; scene?: string | null; limit?: number },
    ) => IRemoteSong[];
    guessSongs?: IRemoteSong[];
    feedThrows?: boolean;
    fmThrows?: boolean;
}): { deps: IShuffleFmFetchDeps; calls: IRecordedCalls } {
    const calls: IRecordedCalls = { feed: [], fm: [], guess: 0, guessPool: [] };
    const deps: IShuffleFmFetchDeps = {
        loadAccountFeed: async (request) => {
            calls.feed.push(request);
            if (payload.feedThrows) {
                throw new Error("feed boom");
            }
            const page: IMergedAccountFeedPage = {
                available: true,
                needLogin: false,
                itemType: payload.feedItemType ?? "song",
                items: (payload.feedSongs ?? []) as IMergedAccountFeedPage["items"],
                hasMore: false,
            };
            return page;
        },
        getPersonalFm: async (platform, options) => {
            calls.fm.push({ platform, options });
            if (payload.fmThrows) {
                throw new Error("fm boom");
            }
            if (payload.fmSongsResolver) {
                return payload.fmSongsResolver(platform, options);
            }
            return payload.fmSongs ?? [];
        },
        getGuessYouLike: async () => {
            calls.guess += 1;
            return {
                items: payload.guessSongs ?? [],
                hasMore: false,
                nextOffset: 0,
            } as unknown as QqApi.IMeloPage<QqApi.IMeloSong>;
        },
        getGuessYouLikeTracks: async (pool, limit) => {
            calls.guessPool.push({ pool, limit });
            return {
                items: payload.guessSongs ?? [],
                hasMore: false,
                nextOffset: 0,
            } as unknown as QqApi.IMeloPage<QqApi.IMeloSong>;
        },
    };
    return { deps, calls };
}

test("取数①指定 wy：走账号 radio（该平台个人 FM），不走本地池、不调 getPersonalFm", async () => {
    const { deps, calls } = makeDeps({ feedSongs: [song("wy", "11"), song("wy", "12")] });
    const out = await fetchPlatformFmSongs(
        { platform: "wy" },
        { limit: 30, exclude: new Set(), deps },
    );
    assert.equal(calls.feed.length, 1, "必须调账号聚合器一次");
    assert.equal(calls.feed[0]?.kind, "radio", "分类必须是 radio（个人 FM）");
    assert.equal(calls.feed[0]?.platform, "wy", "平台必须是被点的平台");
    assert.equal(calls.fm.length, 0, "wy 不该调 getPersonalFm");
    assert.deepEqual(out.map((s) => s.id), ["11", "12"]);
});

test("取数①指定 qishui：走平台自己的 getPersonalFm（默认无 scene 时也带默认 FM）", async () => {
    const { deps, calls } = makeDeps({ fmSongs: [song("qishui", "21")] });
    const out = await fetchPlatformFmSongs(
        { platform: "qishui" },
        { limit: 30, exclude: new Set(), deps },
    );
    assert.equal(calls.feed.length, 0, "汽水不该走账号聚合器");
    assert.equal(calls.fm.length, 1);
    assert.equal(calls.fm[0]?.platform, "qishui");
    // 默认 FM：卡片不带 scene，不应该凭空塞 mode / scene
    assert.equal(calls.fm[0]?.options?.scene, undefined);
    assert.equal(calls.fm[0]?.options?.mode, undefined);
    assert.deepEqual(out.map((s) => s.id), ["21"]);
});

test("取数②无平台：返回空数组（不上平台、不造数据）", async () => {
    const { deps, calls } = makeDeps({ feedSongs: [song("wy", "1")], fmSongs: [song("qishui", "1")] });
    // 故意传空平台，验证「无源」守卫（strictNullChecks 关闭，用 never 绕过类型）
    const out = await fetchPlatformFmSongs({ platform: "" as never }, { limit: 30, deps });
    assert.deepEqual(out, []);
    assert.equal(calls.feed.length, 0);
    assert.equal(calls.fm.length, 0);
});

test("取数③续批去重：与已播放队列键去重后只留新歌", async () => {
    const { deps } = makeDeps({
        feedSongs: [song("wy", "1"), song("wy", "2"), song("wy", "3")],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "wy" },
        { limit: 5, exclude: new Set(["wy|1", "wy|2"]), deps },
    );
    assert.deepEqual(out.map((s) => s.id), ["3"], "1、2 已在队列里，续批只该补 3");
});

test("取数：汽水 scene 原样透传（卡片带了 personalFm meta 时）", async () => {
    const { deps, calls } = makeDeps({ fmSongs: [song("qishui", "9")] });
    await fetchPlatformFmSongs(
        { platform: "qishui", mode: "SCENE_RCMD", scene: "1001" },
        { limit: 10, deps },
    );
    assert.equal(calls.fm[0]?.options?.mode, "SCENE_RCMD");
    assert.equal(calls.fm[0]?.options?.scene, "1001");
});

test("取数：账号聚合器回的是歌单类型（异常页）时当空处理，不硬塞", async () => {
    const { deps } = makeDeps({ feedSongs: [], feedItemType: "sheet" });
    const out = await fetchPlatformFmSongs(
        { platform: "wy" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.deepEqual(out, []);
});

test("取数：平台抛错时静默回空数组（刷歌主路径不能崩）", async () => {
    const { deps } = makeDeps({ feedThrows: true });
    const out = await fetchPlatformFmSongs(
        { platform: "wy" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.deepEqual(out, []);

    const { deps: fmDeps } = makeDeps({ fmThrows: true });
    const out2 = await fetchPlatformFmSongs(
        { platform: "qishui" },
        { limit: 10, exclude: new Set(), deps: fmDeps },
    );
    assert.deepEqual(out2, []);
});

test("取数：QQ 猜你喜欢带 poolId（scene）→ 走 tracks?pool，不走默认批次", async () => {
    const { deps, calls } = makeDeps({ guessSongs: [song("tx", "t1"), song("tx", "t2")] });
    const out = await fetchPlatformFmSongs(
        { platform: "tx", channel: "guessYouLike", scene: "123456" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.deepEqual(calls.guessPool, [{ pool: "123456", limit: 20 }], "必须按 pool 取一批");
    assert.equal(calls.guess, 0, "有 pool 时不该再走默认批次");
    assert.deepEqual(out.map((s) => s.id), ["t1", "t2"]);
});

test("取数：QQ 猜你喜欢没有 poolId → 保持默认批次（不因切模式而空）", async () => {
    const { deps, calls } = makeDeps({ guessSongs: [song("tx", "t1")] });
    const out = await fetchPlatformFmSongs(
        { platform: "tx", channel: "guessYouLike" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.guess, 1, "没 pool 时走默认 guess-you-like");
    assert.deepEqual(calls.guessPool, []);
    assert.deepEqual(out.map((s) => s.id), ["t1"]);
});

test("取数：QQ 入口是私人 FM 但选了猜你喜欢池 → 仍走 tracks?pool", async () => {
    const { deps, calls } = makeDeps({ guessSongs: [song("tx", "p1")] });
    const out = await fetchPlatformFmSongs(
        { platform: "tx", channel: "fm", scene: "999" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.deepEqual(calls.guessPool, [{ pool: "999", limit: 20 }]);
    assert.deepEqual(out.map((s) => s.id), ["p1"]);
});

test("取数：QQ 池整批都已在队列 → 回退默认批次（不断流）", async () => {
    const { deps, calls } = makeDeps({
        guessSongs: [song("tx", "t1"), song("tx", "t2"), song("tx", "t3")],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "tx", channel: "guessYouLike", scene: "123456" },
        { limit: 10, exclude: new Set(["tx|t1", "tx|t2", "tx|t3"]), deps },
    );
    assert.deepEqual(calls.guessPool, [{ pool: "123456", limit: 20 }], "先按池取一批");
    assert.equal(calls.guess, 1, "池里全是旧歌时必须回退默认批次");
    /**
     * 回退批次同样全在队列里 → 走安全阀**返回这些歌**（宁可重复也不返回空）。
     * 返回空会让上层弹「暂时没有返回歌曲」，而平台明明给了数据 ——
     * 这正是真机上「已登录却说没歌」的那类误报。
     */
    assert.deepEqual(out.map((s) => s.id), ["t1", "t2", "t3"], "宁可重复，也要让队列继续");
});

test("取数：网易云带模式 → 走平台 getPersonalFm（不再走账号 radio）", async () => {
    const { deps, calls } = makeDeps({ fmSongs: [song("wy", "w1")] });
    const out = await fetchPlatformFmSongs(
        { platform: "wy", mode: "FAMILIAR" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.feed.length, 0, "带模式时不该走账号聚合器");
    assert.equal(calls.fm.length, 1);
    assert.equal(calls.fm[0]?.platform, "wy");
    assert.equal(calls.fm[0]?.options?.mode, "FAMILIAR");
    assert.deepEqual(out.map((s) => s.id), ["w1"]);
});

test("取数：网易云带场景 → mode=SCENE_RCMD + scene 原样透传", async () => {
    const { deps, calls } = makeDeps({ fmSongs: [song("wy", "w2")] });
    await fetchPlatformFmSongs(
        { platform: "wy", mode: "SCENE_RCMD", scene: "CURE" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.fm[0]?.options?.mode, "SCENE_RCMD");
    assert.equal(calls.fm[0]?.options?.scene, "CURE");
});

test("取数：酷狗模式 / 池 id 原样透传给适配器", async () => {
    const { deps, calls } = makeDeps({ fmSongs: [song("kg", "k1")] });
    await fetchPlatformFmSongs(
        { platform: "kg", mode: "small", scene: "1" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.fm[0]?.options?.mode, "small");
    assert.equal(calls.fm[0]?.options?.scene, "1");
});

/* ------------------------------------------------- 酷狗空场景回落（QA 阻断） */

test("取数：酷狗场景回 0 首 → 回落默认私人 FM + 记下这一档（不把空数组交给上层）", async () => {
    /**
     * 真机（2026-12-01）取证：场景 9 广场舞 / 11 疗愈 / 13 母婴 直连上游恒空
     * （page 1–2、pagesize 3/10/30 均 `total=0`），不是限流也不是未登录。
     *
     * 修法要求（对齐网易云）：空批次 → 记下这一档 + 回落**酷狗默认私人 FM**。
     * 返回非空，controller 才不会弹「该平台暂时没有返回歌曲（可能未登录）」。
     */
    setShuffleFmSource({ platform: "kg", mode: "SCENE", scene: "9" });
    const { deps, calls } = makeDeps({
        fmSongsResolver: (_platform, options) =>
            options?.mode === "SCENE"
                ? []
                : [song("kg", "d1"), song("kg", "d2")],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "kg", mode: "SCENE", scene: "9" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.fm.length, 2, "先按场景打一次，取不到再回落默认流");
    assert.equal(calls.fm[0]?.options?.mode, "SCENE");
    assert.equal(calls.fm[0]?.options?.scene, "9");
    assert.equal(calls.fm[1]?.options?.mode, undefined, "回落默认流不带 mode");
    assert.equal(calls.fm[1]?.options?.scene, undefined, "回落默认流不带场景 id");
    assert.deepEqual(
        out.map((s) => s.id),
        ["d1", "d2"],
        "回落结果必须非空（空数组会让上层误报「没歌 / 未登录」）",
    );
    assert.equal(isFmSelectionUnavailable("kg", "SCENE", "9"), true, "这一档要记住，菜单不再展示");
    assert.equal(getShuffleFmSource()?.mode, undefined, "选择要清掉，续批不再打空转的档");
    assert.equal(getShuffleFmSource()?.scene, undefined);
    assert.equal(
        isFmCatalogUnavailable("kg"),
        false,
        "只藏这一档：酷狗其余场景 / 模式仍可用，不能整组收起",
    );
});

test("取数：酷狗场景回 0 首 → 给中性回落提示（不含「未登录」），且只消费一次", async () => {
    const { deps } = makeDeps({
        fmSongsResolver: (_platform, options) =>
            options?.mode === "SCENE" ? [] : [song("kg", "d1")],
    });
    await fetchPlatformFmSongs(
        { platform: "kg", mode: "SCENE", scene: "11" },
        { limit: 10, exclude: new Set(), deps },
    );
    const notice = consumeFmFallbackNotice("kg");
    assert.ok(notice, "必须给一条用户可见的中性说明");
    assert.ok(notice?.includes("默认"), "要说明已回到默认推荐");
    assert.equal(notice?.includes("未登录"), false, "不得把原因写成「未登录」");
    assert.equal(consumeFmFallbackNotice("kg"), null, "一次性消费，不重复弹");
});

test("取数：酷狗场景有歌时不回落、不标记（正常档位不受影响）", async () => {
    const { deps, calls } = makeDeps({
        fmSongsResolver: (_platform, options) =>
            options?.mode === "SCENE" ? [song("kg", "s1")] : [],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "kg", mode: "SCENE", scene: "3" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.fm.length, 1, "场景有歌时不该再打默认流");
    assert.deepEqual(out.map((s) => s.id), ["s1"]);
    assert.equal(isFmSelectionUnavailable("kg", "SCENE", "3"), false);
    assert.equal(consumeFmFallbackNotice("kg"), null, "没回落就不该有提示");
});

test("取数：酷狗未选档（默认流）仍走平台私人 FM，不被新分支吞掉", async () => {
    const { deps, calls } = makeDeps({ fmSongs: [song("kg", "n1")] });
    const out = await fetchPlatformFmSongs(
        { platform: "kg" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.fm.length, 1, "默认流只打一次");
    assert.equal(calls.fm[0]?.options?.mode, undefined);
    assert.equal(calls.fm[0]?.options?.scene, undefined);
    assert.deepEqual(out.map((s) => s.id), ["n1"]);
    assert.equal(isFmCatalogUnavailable("kg"), false, "默认流正常时不该标任何不可用");
});

/* ------------------------------------------------- 空批次 / 失败回落（真机报障） */

test("取数：网易云模式回 0 首 → 回落默认电台流，并记下这一档取不到歌", async () => {
    /**
     * 真机报障原型：已登录、切了模式，平台这一档没给歌，UI 却弹「可能未登录」。
     * 修法要求：**回落到默认流**（这一批仍然有歌）+ 记下这一档（菜单下次隐藏）。
     */
    setShuffleFmSource({ platform: "wy", mode: "FAMILIAR" });
    const { deps, calls } = makeDeps({
        fmSongs: [],
        feedSongs: [song("wy", "f1"), song("wy", "f2")],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "wy", mode: "FAMILIAR" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.fm.length, 1, "先按模式打一次平台 FM");
    assert.equal(calls.feed.length, 1, "取不到歌时必须回落默认电台流");
    assert.equal(calls.feed[0]?.kind, "radio");
    assert.deepEqual(out.map((s) => s.id), ["f1", "f2"], "回落的结果要能播（不能给空）");
    assert.equal(
        isFmSelectionUnavailable("wy", "FAMILIAR", null),
        true,
        "这一档要记住，菜单不再假装支持",
    );
    assert.equal(
        getShuffleFmSource()?.mode,
        undefined,
        "源的选择要清掉：后续续批不该继续打已知空转的档",
    );
});

test("取数：网易云模式回 0 首 → 整组模式 / 场景标记不可用（菜单只留默认）", async () => {
    /**
     * 真机（2026-12-01）原型：已登录、切**任何**模式 / 场景都只看到「这一档没歌」。
     * 逐项隐藏会让用户一个档一个档踩；取数层必须一次判定「整组不可兑现」。
     */
    const { deps } = makeDeps({
        fmSongs: [],
        feedSongs: [song("wy", "f1")],
    });
    await fetchPlatformFmSongs(
        { platform: "wy", mode: "SCENE_RCMD", scene: "CURE" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(isFmCatalogUnavailable("wy"), true, "整组标记不可用");
    assert.equal(getFmCatalogUnavailableReason("wy"), "mode-empty");
    assert.equal(isFmSelectionUnavailable("wy", "SCENE_RCMD", "CURE"), true);
});

test("取数：网易云模式**请求抛错** → 仍然回落默认电台，并整组标记（原因区分 error）", async () => {
    /**
     * 以前异常会冒到最外层 catch：只返回空数组，既不回落、也不标记 ——
     * 用户看到的是「切了模式没歌，且不知道为什么」。现在必须在分支内收敛。
     */
    const { deps, calls } = makeDeps({
        fmThrows: true,
        feedSongs: [song("wy", "f1")],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "wy", mode: "FAMILIAR" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.fm.length, 1, "先按模式打一次");
    assert.equal(calls.feed.length, 1, "抛错也必须回落默认电台流");
    assert.deepEqual(out.map((s) => s.id), ["f1"], "回落的结果要能播");
    assert.equal(isFmCatalogUnavailable("wy"), true);
    assert.equal(getFmCatalogUnavailableReason("wy"), "mode-error");
});

test("取数：网易云默认电台也空 → 同样整组标记（不留一个空转的模式菜单）", async () => {
    const { deps } = makeDeps({ feedSongs: [] });
    await fetchPlatformFmSongs({ platform: "wy" }, { limit: 10, exclude: new Set(), deps });
    assert.equal(isFmCatalogUnavailable("wy"), true);
    assert.equal(getFmCatalogUnavailableReason("wy"), "default-empty");
});

test("取数：QQ 池回 0 首 → 整组模式 / 场景标记不可用", async () => {
    const { deps, calls } = makeDeps({ guessSongs: [], fmSongs: [] });
    await fetchPlatformFmSongs(
        { platform: "tx", channel: "guessYouLike", scene: "1001" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.guessPool.length, 1, "按池取一次");
    assert.equal(isFmCatalogUnavailable("tx"), true);
    assert.equal(getFmCatalogUnavailableReason("tx"), "pool-empty");
});

test("取数：QQ 池有歌时不标记不可用（单池能兑现就不收起菜单）", async () => {
    const { deps } = makeDeps({ guessSongs: [song("tx", "q1")] });
    const out = await fetchPlatformFmSongs(
        { platform: "tx", channel: "guessYouLike", scene: "1001" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.deepEqual(out.map((s) => s.id), ["q1"]);
    assert.equal(isFmCatalogUnavailable("tx"), false);
});

test("取数：网易云模式有歌时不回落（不额外打账号聚合器）", async () => {
    const { deps, calls } = makeDeps({
        fmSongs: [song("wy", "w1")],
        feedSongs: [song("wy", "f1")],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "wy", mode: "EXPLORE" },
        { limit: 10, exclude: new Set(), deps },
    );
    assert.equal(calls.feed.length, 0, "模式本来就取到歌，不该再打默认流");
    assert.deepEqual(out.map((s) => s.id), ["w1"]);
    assert.equal(isFmSelectionUnavailable("wy", "EXPLORE", null), false);
});

test("取数：整批都在队列里时宁可重复也要返回（不能伪造成「没歌 / 未登录」）", async () => {
    /**
     * 平台确实回了歌、只是都在当前队列里（网易云每次只回 3 首，最容易撞上）。
     * 以前这里返回 `[]`，上层就弹「可能未登录」。现在必须把歌交出去。
     */
    const { deps } = makeDeps({
        feedSongs: [song("wy", "1"), song("wy", "2")],
    });
    const out = await fetchPlatformFmSongs(
        { platform: "wy" },
        { limit: 10, exclude: new Set(["wy|1", "wy|2"]), deps },
    );
    assert.deepEqual(out.map((s) => s.id), ["1", "2"], "重复也要返回，交给上层替换队列");
});

test("取数：平台真的一首都没回时仍然返回空（不造数据）", async () => {
    const { deps } = makeDeps({ feedSongs: [] });
    const out = await fetchPlatformFmSongs(
        { platform: "wy" },
        { limit: 10, exclude: new Set(["wy|1"]), deps },
    );
    assert.deepEqual(out, []);
});

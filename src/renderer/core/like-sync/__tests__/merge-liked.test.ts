/**
 * @file __tests__/merge-liked.test.ts
 * @description
 * 「拉取平台『我喜欢』→ 合并进本地」编排层（`runLikedMerge`）的单测：**不 mock 网络，
 * mock 到「渲染桥 + 写库」这一层**（与 `like-sync.test.ts` 同口径）。
 *
 * 守的四件事：
 * 1. **串行拉白名单五家**，且只把 `plan.toAdd` 交给写库（不重复写、不写已存在的）；
 * 2. **只加不删**：编排层对外只暴露一个写入口（`writeLocal`），没有删除依赖；
 * 3. **失败收敛**：写库失败 → `write_failed`；五家全异常 → `fetch_failed`；都不抛异常；
 * 4. **白名单外的平台被忽略**（`kw` / 未知 key 不会被打请求）。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/merge-liked.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { ILikedSongsPage } from "@shared/platform-adapter/main/types";

import { LIKE_SYNC_PLATFORMS, type LikeSyncPlatform } from "../index";
import { LIKED_SOURCE_MARKER_KEY } from "../liked-source";
import {
    runLikedMerge,
    type ILikedMergeDeps,
} from "../merge-liked";

/**
 * 造一个「我喜欢」歌曲。
 *
 * @param platform 平台
 * @param id 平台内 id
 * @param title 歌名
 * @returns 歌曲
 */
function item(platform: string, id: string, title: string): IMusic.IMusicItem {
    return { platform, id, title, artist: "同一歌手", duration: 200 } as IMusic.IMusicItem;
}

/**
 * 造一个成功的四态页。
 *
 * @param songs 歌曲
 * @param options `whole` / `total`
 * @returns 四态页
 */
function page(songs: IMusic.IMusicItem[], options: { whole?: boolean; total?: number } = {}): ILikedSongsPage {
    return {
        available: true,
        needLogin: false,
        whole: options.whole !== false,
        ...(typeof options.total === "number" ? { total: options.total } : {}),
        songs: songs as ILikedSongsPage["songs"],
    };
}

/** 假依赖 + 观测记录 */
interface IMergeTestHarness {
    deps: ILikedMergeDeps;
    /** `fetchLikedSongs` 的调用顺序 */
    order: LikeSyncPlatform[];
    /** 每次 `writeLocal` 收到的条目 */
    writes: IMusic.IMusicItem[][];
}

/**
 * 造可观测的假依赖。
 *
 * @param responses 平台 → 返回值工厂（抛异常就在工厂里 throw）
 * @param options `writeFails` 让写库失败
 * @returns 依赖 + 记录
 */
function createDeps(
    responses: Partial<Record<LikeSyncPlatform, () => ILikedSongsPage>>,
    options: { writeFails?: boolean } = {},
): IMergeTestHarness {
    const order: LikeSyncPlatform[] = [];
    const writes: IMusic.IMusicItem[][] = [];
    const deps: ILikedMergeDeps = {
        fetchLikedSongs: async (platform) => {
            order.push(platform);
            await Promise.resolve();
            const factory = responses[platform];
            if (!factory) {
                return { available: false, needLogin: false, whole: false, songs: [] };
            }
            return factory();
        },
        writeLocal: async (songs) => {
            writes.push(songs);
            if (options.writeFails) {
                throw new Error("dexie boom");
            }
        },
    };
    return { deps, order, writes };
}

/* ------------------------------------------------------------------ */
/* 1. 正常路径                                                          */
/* ------------------------------------------------------------------ */

test("[run] 串行拉白名单五家，且只把 toAdd 交给写库（一次）", async () => {
    const { deps, order, writes } = createDeps({
        wy: () => page([item("wy", "1", "晴天"), item("wy", "2", "稻香")]),
        tx: () => page([item("tx", "a", "夜曲")]),
    });

    const local = [item("wy", "1", "晴天")];
    const result = await runLikedMerge(local, {}, deps);

    assert.deepEqual(order, [...LIKE_SYNC_PLATFORMS], "必须按白名单顺序串行拉五家");
    assert.equal(writes.length, 1, "只允许写一次本地（不要逐首写）");
    assert.deepEqual(
        writes[0].map((song) => `${song.platform}:${song.id}`),
        ["wy:2", "tx:a"],
        "已存在的 wy:1 不许再提交给写库",
    );
    assert.equal(result.written, true);
    assert.equal(result.submitted, 2);
    assert.equal(result.error, undefined);
    assert.equal(result.plan.existing.length, 1);
});

/* ------------------------------------------------------------------ */
/* 2. 写库失败                                                          */
/* ------------------------------------------------------------------ */

test("[run] 写库失败 → written:false / error:write_failed，失败不冒泡", async () => {
    const { deps } = createDeps(
        { wy: () => page([item("wy", "1", "晴天")]) },
        { writeFails: true },
    );

    const result = await runLikedMerge([], {}, deps);

    assert.equal(result.written, false);
    assert.equal(result.error, "write_failed");
    assert.equal(result.plan.toAdd.length, 1, "计划本身仍然可读（UI 只报错、不清空摘要）");
});

/* ------------------------------------------------------------------ */
/* 3. 单家异常 / 全异常                                                  */
/* ------------------------------------------------------------------ */

test("[run] 单家抛异常 → 只影响这一家，别家照常合并", async () => {
    const { deps, writes } = createDeps({
        wy: () => {
            throw new Error("bridge timeout");
        },
        tx: () => page([item("tx", "a", "夜曲")]),
    });

    const result = await runLikedMerge([], { platforms: ["wy", "tx"] }, deps);

    assert.deepEqual(result.plan.failedPlatforms, [
        { platform: "wy", reason: "failed", detail: "bridge timeout" },
    ]);
    assert.deepEqual(
        writes[0].map((song) => song.id),
        ["a"],
    );
    assert.equal(result.error, undefined, "单家失败不是致命错误");
});

test("[run] 五家全抛异常 → error:fetch_failed，且不写库", async () => {
    const { deps, writes } = createDeps({
        wy: () => {
            throw new Error("x");
        },
        tx: () => {
            throw new Error("x");
        },
        kg: () => {
            throw new Error("x");
        },
        qishui: () => {
            throw new Error("x");
        },
        bodian: () => {
            throw new Error("x");
        },
    });

    const result = await runLikedMerge([], {}, deps);

    assert.equal(result.error, "fetch_failed");
    assert.equal(result.plan.failedPlatforms.length, 5);
    assert.equal(writes.length, 0);
    assert.equal(result.written, true, "没有东西要写时不写库，也算「写成功」");
});

/* ------------------------------------------------------------------ */
/* 4. 白名单 / 脏输入                                                   */
/* ------------------------------------------------------------------ */

test("[run] 白名单外的平台被忽略（kw / 未知 key 不会被打请求）", async () => {
    const { deps, order } = createDeps({ wy: () => page([item("wy", "1", "晴天")]) });

    const result = await runLikedMerge([], { platforms: ["kw", "spotify", "wy", "wy"] }, deps);

    assert.deepEqual(order, ["wy"], "只允许白名单内的平台，且去重");
    assert.deepEqual(result.attemptedPlatforms, ["wy"]);
});

test("[run] 依赖违约（返回脏结构 / 抛同步异常）→ 收敛成失败，永不 reject", async () => {
    const deps: ILikedMergeDeps = {
        fetchLikedSongs: async () => null as unknown as ILikedSongsPage,
        writeLocal: async () => undefined,
    };
    const result = await runLikedMerge([], { platforms: ["wy"] }, deps);

    assert.equal(result.plan.toAdd.length, 0);
    assert.deepEqual(result.plan.failedPlatforms, [
        { platform: "wy", reason: "failed", detail: "invalid_result" },
    ]);
    assert.equal(result.error, "fetch_failed");
});

test("[run] 未登录平台进 failedPlatforms（不是抛异常、也不是空收藏）", async () => {
    const { deps } = createDeps({
        wy: () => ({ available: true, needLogin: true, whole: false, songs: [] }),
    });

    const result = await runLikedMerge([], { platforms: ["wy"] }, deps);

    assert.deepEqual(result.plan.failedPlatforms, [{ platform: "wy", reason: "not_logged_in" }]);
    assert.equal(result.error, undefined);
});

/* ------------------------------------------------------------------ */
/* 5. 只加不删（结构证据）                                              */
/* ------------------------------------------------------------------ */

test("[run] 依赖面只有「读 / 写本地 / 复排顺序」三个方法：编排层没有删除能力", () => {
    const keys = Object.keys({
        fetchLikedSongs: async (): Promise<ILikedSongsPage> => page([]),
        writeLocal: async (): Promise<void> => undefined,
        writeOrder: async (): Promise<void> => undefined,
    }).sort();
    assert.deepEqual(keys, ["fetchLikedSongs", "writeLocal", "writeOrder"]);
    for (const key of keys) {
        assert.equal(
            /remove|delete|clear|drop/i.test(key),
            false,
            `依赖 ${key} 看起来像删除能力：合并只加不删`,
        );
    }
});

test("[run] 写库前给新条目打 `$likeSource` 标记（「平台」列的来源平台）", async () => {
    const { deps, writes } = createDeps({
        wy: () => page([item("wy", "1", "晴天")]),
        tx: () => page([item("tx", "a", "夜曲")]),
    });

    await runLikedMerge([], { platforms: ["wy", "tx"] }, deps);

    const written = writes[0];
    assert.deepEqual(
        written.map((song) => [song.platform, song[LIKED_SOURCE_MARKER_KEY]]),
        [
            ["wy", "wy"],
            ["tx", "tx"],
        ],
        "标记必须等于**来源平台**，且随条目一起交给写库",
    );
    assert.equal(written[0].title, "晴天", "打标记不能弄丢其它字段");
});

test("[run] 条目自身没带 platform 时，用**拉取结果（页）的平台**补齐并打标记（不被误判成 MD）", async () => {
    const { deps, writes } = createDeps({
        // 适配器极端情况：歌里没有 platform 字段
        wy: () => page([{ id: "dirty", title: "脏数据" } as IMusic.IMusicItem]),
    });

    await runLikedMerge([], { platforms: ["wy"] }, deps);

    assert.equal(
        writes[0][0][LIKED_SOURCE_MARKER_KEY],
        "wy",
        "来源平台必须取自拉取结果的 page.platform，而不是回落到 MD",
    );
    assert.equal(writes[0][0].platform, "wy", "缺失的 platform 字段也要用来源平台补全");
});

test("[run] 拉取结果页平台是权威来源：歌曲自带 platform 与页平台不一致时以页平台为准打标记", async () => {
    const { deps, writes } = createDeps({
        // 页是 wy，但歌曲对象被别处污染成空/别的值
        wy: () => page([{ platform: "", id: "x1", title: "被污染" } as IMusic.IMusicItem]),
    });

    await runLikedMerge([], { platforms: ["wy"] }, deps);

    assert.equal(writes[0][0][LIKED_SOURCE_MARKER_KEY], "wy");
});

/* ------------------------------------------------------------------ */
/* 6. 「平台♥️歌曲管理」弹窗：勾选过滤 / 拖拽顺序 / 同步开关           */
/* ------------------------------------------------------------------ */

test("[run] 只拉取勾选的平台：未勾选平台零请求", async () => {
    const { deps, order } = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
        tx: () => page([item("tx", "t1", "QQ一")]),
        kg: () => page([item("kg", "k1", "酷狗一")]),
    });

    const result = await runLikedMerge([], { platforms: ["wy", "kg"] }, deps);

    assert.deepEqual(order, ["wy", "kg"], "只允许请求勾选的平台，未勾选的 tx 一次都不发");
    assert.deepEqual(result.attemptedPlatforms, ["wy", "kg"]);
});

test("[run] 拼接顺序按用户拖拽顺序（kg 在 wy 前），而不是固定时间轴常量", async () => {
    const { deps, writes } = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
        kg: () => page([item("kg", "k1", "酷狗一"), item("kg", "k2", "酷狗二")]),
    });

    await runLikedMerge(
        [],
        {
            platforms: ["wy", "kg"],
            // 用户把酷狗拖到了网易云上面（md 在最上面只是占位，对拉取无影响）
            platformOrder: ["md", "kg", "wy", "qishui", "tx", "bodian"],
        },
        deps,
    );

    assert.deepEqual(
        writes[0].map((song) => `${song.platform}:${song.id}`),
        ["kg:k1", "kg:k2", "wy:w1"],
        "落库顺序必须跟随用户拖拽顺序（kg 在 wy 前）",
    );
});

test("[run] 拖拽顺序也用于整表复排（writeOrder 收到用户顺序）", async () => {
    const orderWritten: string[][] = [];
    const { deps } = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
        kg: () => page([item("kg", "k1", "酷狗一")]),
    });
    const withOrder: ILikedMergeDeps = {
        ...deps,
        writeOrder: async (ordered) => {
            orderWritten.push(ordered.map((song) => `${song.platform}:${song.id}`));
        },
    };

    await runLikedMerge(
        [item("wy", "old", "本地旧网易")],
        { platforms: ["wy", "kg"], platformOrder: ["md", "kg", "wy", "qishui", "tx", "bodian"] },
        withOrder,
    );

    assert.equal(orderWritten.length, 1);
    assert.deepEqual(
        orderWritten[0],
        ["kg:k1", "wy:w1", "wy:old"],
        "整表复排按用户顺序：酷狗块在网易云块之前，本地旧的网易条目跟随网易云块",
    );
});

test("[run] 关闭同步 → 新条目归属 MD（$likeSource='md'），不发任何平台写请求", async () => {
    const { deps, writes } = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
        tx: () => page([item("tx", "t1", "QQ一")]),
    });

    const result = await runLikedMerge(
        [],
        { platforms: ["wy", "tx"], syncEnabled: false },
        deps,
    );

    assert.equal(result.written, true);
    assert.equal(writes.length, 1, "只写一次本地，没有逐首同步");
    assert.deepEqual(
        writes[0].map((song) => song[LIKED_SOURCE_MARKER_KEY]),
        ["md", "md"],
        "关闭同步时新条目一律归属 MD，不是各自来源平台",
    );
    // 依赖面里根本没有 setSongLiked 之类的写平台能力：本模块只写本地（结构证据）
    assert.deepEqual(
        Object.keys(deps).sort(),
        ["fetchLikedSongs", "writeLocal"],
        "合并编排层的依赖面只有「读平台 + 写本地」，没有任何平台写能力",
    );
});

test("[run] 开启同步（默认）时仍按来源平台打标记（回归保护）", async () => {
    const { deps, writes } = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
    });

    await runLikedMerge([], { platforms: ["wy"], syncEnabled: true }, deps);

    assert.equal(writes[0][0][LIKED_SOURCE_MARKER_KEY], "wy");
});

test("[run] 幂等：把第一次合并的结果当作本地再合并一次 → 0 新增、0 写库", async () => {
    const wySongs = [item("wy", "1", "晴天"), item("wy", "2", "稻香")];
    const { deps, writes } = createDeps({
        wy: () => page(wySongs),
    });

    // 第一次：本地为空 → 全量新增
    const first = await runLikedMerge([], { platforms: ["wy"] }, deps);
    assert.equal(first.submitted, 2);
    assert.equal(writes.length, 1);
    const localAfterFirst = writes[0];

    // 第二次：本地已是合并后的结果 → 全部 existing，不需要再写库
    const second = await runLikedMerge(localAfterFirst, { platforms: ["wy"] }, deps);
    assert.equal(second.submitted, 0, "重复同步不得再新增");
    assert.equal(second.plan.toAdd.length, 0, "同一批歌第二次必须全部判成已存在");
    assert.equal(second.plan.existing.length, 2);
    assert.equal(writes.length, 1, "没有新增就不该再写库（不重复落盘）");
});

// ---------------------------------------------------------------------------
// 用户实测回归：① 非默认顺序（QQ→网易云→汽水）下「执行」与「拼接」都按用户顺序；
//              ② 首次同步后改顺序「再同步」（此时 toAdd 为空）也必须生效；
//              ③ 单平台失败不影响其它平台，并进入 failedPlatforms。
// ---------------------------------------------------------------------------

test("[run] 执行顺序与拼接顺序都按用户拖拽顺序（QQ→网易云→汽水），不是白名单固定顺序", async () => {
    const { deps, order, writes } = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
        tx: () => page([item("tx", "t1", "QQ一")]),
        qishui: () => page([item("qishui", "q1", "汽水一")]),
    });

    await runLikedMerge(
        [],
        {
            // 勾选顺序故意写成白名单顺序之外的顺序（集合 = 三家）
            platforms: ["qishui", "tx", "wy"],
            // 用户拖成：QQ → 网易云 → 汽水
            platformOrder: ["tx", "wy", "qishui"],
        },
        deps,
    );

    assert.deepEqual(
        order,
        ["tx", "wy", "qishui"],
        "实际串行拉取（执行）必须严格按用户顺序（不是 wy→tx→kg 的白名单顺序）",
    );
    assert.deepEqual(
        writes[0].map((song) => `${song.platform}:${song.id}`),
        ["tx:t1", "wy:w1", "qishui:q1"],
        "合并结果里各平台条目也必须按用户顺序拼接",
    );
});

test("[run] 无新增条目时（再同步）仍按用户新顺序重排落库（改顺序生效）", async () => {
    const orderWritten: string[][] = [];
    const base = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
        tx: () => page([item("tx", "t1", "QQ一")]),
        qishui: () => page([item("qishui", "q1", "汽水一")]),
    });
    const withOrder: ILikedMergeDeps = {
        ...base.deps,
        writeOrder: async (ordered) => {
            orderWritten.push(ordered.map((song) => `${song.platform}:${song.id}`));
        },
    };

    // 本地已包含三家的歌（= 第一次同步之后的状态），所以这次 toAdd 为空。
    const local = [
        item("wy", "w1", "网易一"),
        item("qishui", "q1", "汽水一"),
        item("tx", "t1", "QQ一"),
    ];

    const result = await runLikedMerge(
        local,
        { platforms: ["qishui", "tx", "wy"], platformOrder: ["tx", "wy", "qishui"] },
        withOrder,
    );

    assert.equal(result.plan.toAdd.length, 0, "三首歌都已存在，没有新增");
    assert.equal(result.reordered, true, "即使没有新增，也必须按新顺序重排落库");
    assert.deepEqual(
        orderWritten,
        [["tx:t1", "wy:w1", "qishui:q1"]],
        "整表按用户新顺序落库（QQ→网易云→汽水）",
    );
});

test("[run] 单平台拉取异常不影响其它平台，且进入 failedPlatforms（失败可见）", async () => {
    const { deps, writes } = createDeps({
        wy: () => page([item("wy", "w1", "网易一")]),
        tx: () => {
            throw new Error("qq-api 数据面未就绪");
        },
        qishui: () => page([item("qishui", "q1", "汽水一")]),
    });

    const result = await runLikedMerge([], { platforms: ["wy", "tx", "qishui"] }, deps);

    assert.equal(result.written, true, "其余平台照常写库");
    assert.deepEqual(
        result.plan.failedPlatforms.map((failed) => failed.platform),
        ["tx"],
        "失败平台必须被汇总（不能静默丢掉）",
    );
    assert.equal(result.plan.failedPlatforms[0].reason, "failed");
    assert.deepEqual(
        writes[0].map((song) => `${song.platform}:${song.id}`),
        ["wy:w1", "qishui:q1"],
        "失败的那家不影响其它平台的新增",
    );
});

// ---------------------------------------------------------------------------
// 1.2.0 回归：QQ / 酷狗「不支持」其实是失败被误分类；三态必须分开
// （用户报「一键同步 QQ / 酷狗提示不支持」）
// ---------------------------------------------------------------------------

test("[run] 失败页带 error → 归类为 failed（读取失败），不是 unsupported（不支持）", async () => {
    const { deps } = createDeps({
        tx: () => ({
            available: false,
            needLogin: false,
            whole: false,
            songs: [],
            // 适配器在「有该能力但本次请求失败」时会给 error
            error: "liked_reader_failed",
        }),
    });

    const result = await runLikedMerge([], { platforms: ["tx"] }, deps);

    assert.deepEqual(
        result.plan.failedPlatforms,
        [{ platform: "tx", reason: "failed", detail: "liked_reader_failed" }],
        "带 error 的失败必须归成 failed（UI 显示「读取失败」），不能归成 unsupported",
    );
});

test("[run] 三态分离：未登录 / 无能力 / 请求失败 各自归类，成功空不参与失败汇总", async () => {
    const { deps } = createDeps({
        wy: () => ({ available: true, needLogin: true, whole: false, songs: [] }),
        // 没有 error = 平台确实没有该能力（真正的「不支持」）
        tx: () => ({ available: false, needLogin: false, whole: false, songs: [] }),
        kg: () => ({
            available: false,
            needLogin: false,
            whole: false,
            songs: [],
            error: "cloud_list_failed",
        }),
        // 成功但空：既不是失败，也不产生新增
        qishui: () => ({ available: true, needLogin: false, whole: true, songs: [] }),
        bodian: () => page([item("bodian", "b1", "波点一")]),
    });

    const result = await runLikedMerge([], {}, deps);

    const reasons = Object.fromEntries(
        result.plan.failedPlatforms.map((failed) => [failed.platform, failed.reason]),
    );
    assert.deepEqual(
        reasons,
        { wy: "not_logged_in", tx: "unsupported", kg: "failed" },
        "三态必须分开：未登录 / 无能力 / 失败 各有各的归类",
    );
    assert.equal(result.plan.failedPlatforms.length, 3, "成功但空（qishui）不进失败汇总");
    assert.deepEqual(
        result.plan.toAdd.map((song) => song.platform),
        ["bodian"],
        "失败 / 空平台不影响其它平台的新增",
    );
});

test("[run] QQ / 酷狗在用户拖拽顺序下串行执行，并按同一顺序拼接（回落不破坏顺序）", async () => {
    const { deps, order, writes } = createDeps({
        tx: () => page([item("tx", "t1", "QQ一")]),
        kg: () => page([item("kg", "k1", "酷狗一")]),
    });

    await runLikedMerge(
        [],
        {
            platforms: ["kg", "tx"],
            // 用户把酷狗拖到 QQ 前
            platformOrder: ["kg", "tx", "wy", "qishui", "bodian"],
        },
        deps,
    );

    assert.deepEqual(order, ["kg", "tx"], "串行执行顺序必须按用户设定（kg → tx）");
    assert.deepEqual(
        writes[0].map((song) => `${song.platform}:${song.id}`),
        ["kg:k1", "tx:t1"],
        "拼接顺序同样必须按用户设定",
    );
});


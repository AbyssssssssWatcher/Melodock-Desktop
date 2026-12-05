/**
 * @file __tests__/order-liked.test.ts
 * @description
 * 「我喜欢」**顺序**（时间轴排序 + 拖拽结果应用）的单测。
 *
 * 守的五件事（与任务验收项逐条对应）：
 * 1. **稳定排序**：同一份输入调两次，结果逐位置相同；
 * 2. **跨平台拼接顺序**符合定义（平台按 `LIKED_TIMELINE_PLATFORM_ORDER` 拼接、平台内保留原始顺序、
 *    未知平台排在最后且保持入参相对顺序）；
 * 3. **拖拽后顺序持久化**：拖拽结果转成顺序键落库，重读后再应用仍是新顺序（幂等）；
 * 4. **拖拽不丢条目、不造新 id**：长度不变、元素引用逐个相同、id 集合不变；
 *    并锁住「搜索过滤状态下拖拽」这个历史隐患（隐藏项原地不动，不会被覆盖掉）；
 * 5. **时间轴常量与跨平台兜底顺序不是同一个东西**：本模块不导出、也不引用
 *    `LIKE_FALLBACK_ORDER`（T05 的兜底优先级），且时间轴首元素是 `wy` 而不是兜底的 `tx`。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/order-liked.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { ILikedSongsPage } from "@shared/platform-adapter/main/types";

import * as orderModule from "../order-liked";
import {
    LIKED_TIMELINE_ORDER_MODE,
    LIKED_TIMELINE_PLATFORM_ORDER,
    applyLikedDisplayOrder,
    orderLikedItemsByTimeline,
    orderLikedTimeline,
    readLikedOrderKeys,
    sortLikedTimelinePages,
} from "../order-liked";
import { LIKE_SYNC_PLATFORMS, type LikeSyncPlatform } from "../index";
import { runLikedMerge, type ILikedMergeDeps } from "../merge-liked";

/**
 * 造一首歌。
 *
 * @param platform 平台
 * @param id 平台内 id
 * @param title 歌名
 * @param likedAt 平台侧收藏时间（毫秒，可选）
 * @returns 歌曲
 */
function song(
    platform: string,
    id: string,
    title: string,
    likedAt?: number,
): IMusic.IMusicItem {
    return {
        platform,
        id,
        title,
        artist: "同一歌手",
        duration: 200,
        ...(typeof likedAt === "number" ? { likedAt } : {}),
    } as IMusic.IMusicItem;
}

/**
 * 造一个时间轴页。
 *
 * @param platform 平台
 * @param songs 歌曲（顺序 = 平台返回顺序）
 * @returns 页
 */
function page(platform: string, songs: IMusic.IMusicItem[]) {
    return { platform, songs };
}

/** 把条目压成 `platform:id`，方便断言顺序 */
function keysOf(items: readonly IMusic.IMusicItem[]): string[] {
    return items.map((item) => `${item.platform}:${item.id}`);
}

/* ------------------------------------------------------------------ */
/* 1. 稳定排序                                                          */
/* ------------------------------------------------------------------ */

test("[timeline] 同一份输入调两次，顺序逐位置一致（稳定 / 确定）", () => {
    const pages = [
        page("tx", [song("tx", "t1", "晚安"), song("tx", "t2", "夜曲")]),
        page("wy", [song("wy", "w1", "晴天"), song("wy", "w2", "稻香")]),
        page("kg", [song("kg", "k1", "海阔天空")]),
    ];

    const first = keysOf(orderLikedTimeline(pages));
    const second = keysOf(orderLikedTimeline(pages));

    assert.deepEqual(second, first, "两次排序必须完全一致");
    assert.deepEqual(
        first,
        ["wy:w1", "wy:w2", "tx:t1", "tx:t2", "kg:k1"],
        "平台按时间轴常量拼接，平台内保留原始顺序",
    );
});

test("[timeline] 平台顺序以外的入参顺序不影响结果（按常量定序）", () => {
    const ordered = [page("wy", [song("wy", "w1", "晴天")]), page("tx", [song("tx", "t1", "夜曲")])];
    const shuffled = [page("tx", [song("tx", "t1", "夜曲")]), page("wy", [song("wy", "w1", "晴天")])];

    assert.deepEqual(keysOf(orderLikedTimeline(shuffled)), keysOf(orderLikedTimeline(ordered)));
});

/* ------------------------------------------------------------------ */
/* 2. 跨平台拼接顺序                                                    */
/* ------------------------------------------------------------------ */

test("[timeline] 拼接顺序 = wy → tx → kg → qishui → bodian；未知平台排最后且保持入参相对顺序", () => {
    const pages = [
        page("zz", [song("zz", "z1", "未知平台甲")]),
        page("bodian", [song("bodian", "b1", "波点一")]),
        page("kw", [song("kw", "kw1", "酷我一")]),
        page("qishui", [song("qishui", "q1", "汽水一")]),
        page("kg", [song("kg", "k1", "酷狗一")]),
        page("tx", [song("tx", "t1", "QQ 一")]),
        page("wy", [song("wy", "w1", "网易一")]),
        page("aa", [song("aa", "a1", "未知平台乙")]),
    ];

    assert.deepEqual(
        keysOf(orderLikedTimeline(pages)),
        [
            "wy:w1",
            "tx:t1",
            "kg:k1",
            "qishui:q1",
            "bodian:b1",
            // 未知平台（不在常量里的 kw / zz / aa）：排在所有已知平台之后，
            // 彼此之间按入参顺序（zz 下标 0 → kw 下标 2 → aa 下标 7）
            "zz:z1",
            "kw:kw1",
            "aa:a1",
        ],
    );
});

test("[timeline] 平台顺序常量 = 同名白名单的拷贝，且与兜底顺序首元素不同", () => {
    assert.deepEqual(
        [...LIKED_TIMELINE_PLATFORM_ORDER],
        [...LIKE_SYNC_PLATFORMS],
        "时间轴顺序与白名单同源（拉取顺序即拼接顺序）",
    );
    assert.notDeepEqual(
        [...LIKED_TIMELINE_PLATFORM_ORDER],
        ["tx", "wy", "kg", "qishui", "bodian"],
        "时间轴顺序与跨平台兜底顺序（tx 打头）不是同一套",
    );
});

test("[timeline] 平台提供收藏时间时按时间倒序（最新收藏在前）；缺任意一条则整家回退原始顺序", () => {
    const timed = [
        page("wy", [
            song("wy", "old", "最早", 1_000),
            song("wy", "new", "最新", 3_000),
            song("wy", "mid", "中间", 2_000),
        ]),
    ];
    assert.deepEqual(
        keysOf(orderLikedTimeline(timed)),
        ["wy:new", "wy:mid", "wy:old"],
        "有时间字段时必须按时间倒序，而不是信平台给的顺序",
    );

    const partiallyTimed = [
        page("wy", [
            song("wy", "no-time", "没有时间", undefined),
            song("wy", "has-time", "有时间", 3_000),
        ]),
    ];
    assert.deepEqual(
        keysOf(orderLikedTimeline(partiallyTimed)),
        ["wy:no-time", "wy:has-time"],
        "一条缺时间就整家回退原始顺序（不许半排序 → 不稳定）",
    );
});

test("[timeline] respectLikedAt:false 时一律保留平台原始顺序", () => {
    const pages = [
        page("wy", [song("wy", "a", "甲", 1_000), song("wy", "b", "乙", 2_000)]),
    ];
    assert.deepEqual(keysOf(orderLikedTimeline(pages, { respectLikedAt: false })), ["wy:a", "wy:b"]);
});

test("[timeline] 空 / 脏输入不炸：null 页、空 songs、null 条目都被跳过", () => {
    const pages = [
        null,
        { platform: "wy", songs: null },
        { platform: "tx", songs: [null, song("tx", "t1", "夜曲"), undefined] },
    ];
    assert.deepEqual(keysOf(orderLikedTimeline(pages)), ["tx:t1"]);
    assert.deepEqual(orderLikedTimeline(null), []);
});

test("[timeline] sortLikedTimelinePages 只重排 songs，页上的其它字段原样保留", () => {
    const pages = [
        { platform: "tx", available: true, total: 9, songs: [song("tx", "t1", "夜曲")] },
        { platform: "wy", available: true, total: 2, songs: [song("wy", "w1", "晴天")] },
    ];
    const sorted = sortLikedTimelinePages(pages);

    assert.deepEqual(
        sorted.map((item) => item.platform),
        ["wy", "tx"],
    );
    assert.equal(sorted[0].total, 2);
    assert.equal(sorted[1].total, 9);
    assert.equal(sorted[0].available, true);
});

/* ------------------------------------------------------------------ */
/* 3. 拖拽后顺序持久化                                                  */
/* ------------------------------------------------------------------ */

test("[drag] 拖拽结果落库为顺序键，重读后再应用仍是新顺序（幂等）", () => {
    const items = [
        song("wy", "a", "甲"),
        song("wy", "b", "乙"),
        song("tx", "c", "丙"),
        song("kg", "d", "丁"),
    ];
    // 用户把 kg:d 拖到最前、tx:c 拖到第二位
    const dragged = applyLikedDisplayOrder(items, ["kg:d", "tx:c", "wy:a", "wy:b"]);
    assert.deepEqual(keysOf(dragged), ["kg:d", "tx:c", "wy:a", "wy:b"]);

    // 落库：歌单行只保存顺序键（与 `updateSheetMusicOrder` 的 thin refs 同口径）
    const persistedRow = { musicList: readLikedOrderKeys(dragged) };
    const persistedJson = JSON.stringify(persistedRow);
    assert.deepEqual(
        JSON.parse(persistedJson),
        { musicList: ["kg:d", "tx:c", "wy:a", "wy:b"] },
        "顺序键必须能被 JSON 序列化（IndexedDB 结构化克隆的前提）",
    );

    // 「重启」：把库里的顺序键套回（水合后的）完整条目
    const reloaded = applyLikedDisplayOrder(items, JSON.parse(persistedJson).musicList);
    assert.deepEqual(keysOf(reloaded), ["kg:d", "tx:c", "wy:a", "wy:b"], "重读后必须还是新顺序");

    // 幂等：再读一次也不该变
    const again = applyLikedDisplayOrder(items, readLikedOrderKeys(reloaded));
    assert.deepEqual(keysOf(again), keysOf(reloaded));
});

test("[drag] 顺序键里出现列表没有的条目时忽略，不会造出新 id", () => {
    const items = [song("wy", "a", "甲"), song("tx", "b", "乙")];
    const result = applyLikedDisplayOrder(items, ["tx:b", "ghost:999", "wy:a"]);

    assert.deepEqual(keysOf(result), ["tx:b", "wy:a"]);
    assert.equal(result.length, 2);
});

test("[drag] 空列表 / 空顺序：长度不变、不抛错", () => {
    assert.deepEqual(applyLikedDisplayOrder([], ["wy:a"]), []);
    assert.deepEqual(applyLikedDisplayOrder(null, null), []);
    const items = [song("wy", "a", "甲"), song("wy", "b", "乙")];
    assert.deepEqual(keysOf(applyLikedDisplayOrder(items, [])), ["wy:a", "wy:b"], "没有目标顺序 = 保持原样");
});

/* ------------------------------------------------------------------ */
/* 4. 拖拽不丢条目 / 不造新 id                                           */
/* ------------------------------------------------------------------ */

test("[drag] 拖拽只换位置：长度、引用、id 集合全部不变", () => {
    const items = [
        song("wy", "a", "甲"),
        song("tx", "b", "乙"),
        song("kg", "c", "丙"),
    ];
    const beforeKeys = keysOf(items).sort();
    const result = applyLikedDisplayOrder(items, ["kg:c", "wy:a", "tx:b"]);

    assert.equal(result.length, items.length, "条数不能变");
    assert.deepEqual(keysOf(result).sort(), beforeKeys, "id 集合不能变（不许造新 id / 不许丢条目）");
    for (let index = 0; index < result.length; index++) {
        assert.ok(
            result[index] === items.find((item) => item.id === result[index].id),
            "必须是原来那些对象（引用不变，条目内容不会被拖拽改写）",
        );
        // 条目自身的字段原样
        assert.equal(result[index].title, items.find((item) => item.id === result[index].id)?.title);
        assert.equal(result[index].artist, "同一歌手");
    }
});

test("[drag] 同名重复条目（同 key 两条）拖拽后一条都不能少", () => {
    const items = [
        song("wy", "dup", "同一首"),
        song("tx", "x", "别的歌"),
        song("wy", "dup", "同一首"),
    ];
    const result = applyLikedDisplayOrder(items, ["wy:dup", "wy:dup", "tx:x"]);

    assert.equal(result.length, 3, "重复条目也不许被折叠/丢弃");
    assert.deepEqual(keysOf(result), ["wy:dup", "wy:dup", "tx:x"]);
});

test("[drag] 搜索过滤状态下拖拽：只重排可见项，隐藏项原地不动（不许丢歌）", () => {
    /**
     * 真实链路：`Body` 把 `filterMusicList ?? musicList` 交给 `MusicList`，
     * 过滤状态下拖拽回调只拿到**可见的几行**。历史实现在这里会直接整体覆盖落库，
     * 于是「没被搜到的歌」会从这个歌单里消失。
     */
    const full = [
        song("wy", "1", "晴天"),
        song("wy", "2", "稻香"),
        song("wy", "3", "七里香"),
        song("tx", "9", "夜曲"),
    ];
    // 过滤「香」只有 wy:2 / wy:3 可见，用户把它们对调
    const visibleNewOrder = ["wy:3", "wy:2"];
    const result = applyLikedDisplayOrder(full, visibleNewOrder);

    assert.equal(result.length, full.length, "隐藏的 2 首必须还在");
    assert.deepEqual(
        keysOf(result),
        ["wy:1", "wy:3", "wy:2", "tx:9"],
        "可见项在自己原来的两个位置上对调，隐藏项（wy:1 / tx:9）位置不变",
    );
    assert.deepEqual(keysOf(result).sort(), keysOf(full).sort());
});

/* ------------------------------------------------------------------ */
/* 5. 时间轴常量 ≠ 跨平台兜底顺序                                        */
/* ------------------------------------------------------------------ */

test("[order] 时间轴常量独立：不是兜底顺序，也不会被当成兜底顺序用", () => {
    assert.equal(LIKED_TIMELINE_ORDER_MODE, "timeline", "排序模式常量必须是 timeline");

    // 兜底顺序（T05 才建）以 tx 打头；时间轴以 wy 打头 —— 首元素就不同，不可能被混用
    assert.equal(LIKED_TIMELINE_PLATFORM_ORDER[0], "wy");
    assert.notEqual(LIKED_TIMELINE_PLATFORM_ORDER[0], "tx");

    // 本模块**不导出**兜底顺序常量（防止有人 import 错一个名字就串味）
    assert.equal(
        Object.prototype.hasOwnProperty.call(orderModule, "LIKE_FALLBACK_ORDER"),
        false,
        "order-liked.ts 不得定义/导出兜底顺序常量",
    );

    // 时间轴顺序是白名单的**拷贝**（引用不同）：改其中一个不会牵动另一个
    assert.ok(
        (LIKED_TIMELINE_PLATFORM_ORDER as readonly string[]) !== (LIKE_SYNC_PLATFORMS as readonly string[]),
        "时间轴常量必须是独立数组，不能是白名单的同一个引用",
    );
    assert.ok(Object.isFrozen(LIKED_TIMELINE_PLATFORM_ORDER), "时间轴常量必须冻结，防止运行时被改写");
});

/* ------------------------------------------------------------------ */
/* 6. 与编排层联动：落库顺序就是时间轴顺序                                */
/* ------------------------------------------------------------------ */

test("[run] 调用方指定的平台子集只改变『拉谁』，不改变拼接顺序；结果标注 orderMode", async () => {
    const writes: IMusic.IMusicItem[][] = [];
    const pulled: LikeSyncPlatform[] = [];
    const deps: ILikedMergeDeps = {
        fetchLikedSongs: async (platform): Promise<ILikedSongsPage> => {
            pulled.push(platform);
            const songs =
                platform === "kg"
                    ? [song("kg", "k1", "酷狗一"), song("kg", "k2", "酷狗二")]
                    : platform === "wy"
                        ? [song("wy", "w1", "网易一")]
                        : [];
            return {
                available: platform === "kg" || platform === "wy",
                needLogin: false,
                whole: true,
                songs: songs as ILikedSongsPage["songs"],
            };
        },
        writeLocal: async (items) => {
            writes.push(items);
        },
    };

    const result = await runLikedMerge([], { platforms: ["kg", "wy"] }, deps);

    assert.deepEqual(pulled, ["kg", "wy"], "拉取顺序跟随调用方");
    assert.equal(writes.length, 1);
    assert.deepEqual(
        keysOf(writes[0]),
        ["wy:w1", "kg:k1", "kg:k2"],
        "落库顺序按时间轴常量（wy 在 kg 前），不受入参子集顺序影响",
    );
    assert.equal(result.orderMode, LIKED_TIMELINE_ORDER_MODE);
    assert.equal(result.written, true);
});

/* ------------------------------------------------------------------ */
/* 7. 整表复排（合并后「顺序变乱」的修复）                                */
/* ------------------------------------------------------------------ */

test("[order-items] 整表按平台拼接：平台内保留入参顺序，未知平台排最后且保序", () => {
    const input = [
        song("tx", "t1", "旧QQ一"),
        song("local", "l1", "本地一"),
        song("wy", "w1", "旧网易一"),
        song("tx", "t2", "旧QQ二"),
        song("wy", "w2", "旧网易二"),
        song("local", "l2", "本地二"),
        song("kg", "k1", "酷狗一"),
    ];

    const ordered = orderLikedItemsByTimeline(input);

    assert.deepEqual(
        keysOf(ordered),
        [
            "wy:w1",
            "wy:w2",
            "tx:t1",
            "tx:t2",
            "kg:k1",
            "local:l1",
            "local:l2",
        ],
        "平台按 wy → tx → kg → … 拼接；平台内保序；local 这类未知平台整块排最后",
    );
    assert.equal(ordered.length, input.length, "纯重排：长度不变");
    assert.deepEqual(
        ordered.map((item) => input.includes(item)),
        [true, true, true, true, true, true, true],
        "纯重排：元素引用逐个来自入参（不造新对象）",
    );
    assert.deepEqual(keysOf(orderLikedItemsByTimeline(input)), keysOf(ordered), "同一份输入两次结果一致");
});

test("[order-items] 空输入 / 脏值不抛异常", () => {
    assert.deepEqual(orderLikedItemsByTimeline([]), []);
    assert.deepEqual(orderLikedItemsByTimeline(null), []);
    assert.deepEqual(orderLikedItemsByTimeline(undefined), []);
    assert.deepEqual(keysOf(orderLikedItemsByTimeline([song("wy", "w1", "一"), null, undefined])), ["wy:w1"]);
});

test("[run] 合并后整表复排：本次新增整体置顶、旧条目相对顺序不变（★ 用户反馈的『同步进来的歌要置顶』）", async () => {
    const written: IMusic.IMusicItem[][] = [];
    const ordered: IMusic.IMusicItem[][] = [];
    const deps: ILikedMergeDeps = {
        fetchLikedSongs: async (platform): Promise<ILikedSongsPage> => ({
            available: platform === "wy" || platform === "kg",
            needLogin: false,
            whole: true,
            songs: (platform === "wy"
                ? [song("wy", "w2", "新网易")]
                : platform === "kg"
                    ? [song("kg", "k1", "新酷狗")]
                    : []) as ILikedSongsPage["songs"],
        }),
        writeLocal: async (items) => {
            written.push(items);
        },
        writeOrder: async (items) => {
            ordered.push(items);
        },
    };

    /**
     * 本地本来是「用户手动收藏」的混排（wy / tx 交错 —— 真实场景：
     * 用户在不同平台点过♥️，或者上一次合并后又手动收藏了几首）。
     */
    const local = [
        song("tx", "t1", "旧QQ一"),
        song("wy", "w1", "旧网易一"),
        song("tx", "t2", "旧QQ二"),
    ];

    const result = await runLikedMerge(local, { platforms: ["wy", "kg"] }, deps);

    assert.equal(written.length, 1);
    assert.deepEqual(keysOf(written[0]), ["wy:w2", "kg:k1"], "写库只写新增（且按平台顺序）");

    assert.equal(ordered.length, 1, "合并成功后必须复排一次（且只一次）");
    assert.deepEqual(
        keysOf(ordered[0]),
        ["wy:w2", "kg:k1", "tx:t1", "wy:w1", "tx:t2"],
        "本次新增（wy:w2, kg:k1）整体置顶；旧条目按原相对顺序 [tx:t1, wy:w1, tx:t2] 跟随，不再按平台分桶",
    );
    assert.deepEqual(
        [...keysOf(ordered[0])].sort(),
        [...keysOf(local), "wy:w2", "kg:k1"].sort(),
        "复排不能丢条目、也不能凭空多条目",
    );
    assert.equal(result.reordered, true);
    assert.equal(result.written, true);
});

test("[run] 没有 writeOrder 时行为与改造前一致（reordered:false，仍然只写 toAdd）", async () => {
    const written: IMusic.IMusicItem[][] = [];
    const deps: ILikedMergeDeps = {
        fetchLikedSongs: async () => ({
            available: true,
            needLogin: false,
            whole: true,
            songs: [song("wy", "w2", "新网易")] as ILikedSongsPage["songs"],
        }),
        writeLocal: async (items) => {
            written.push(items);
        },
    };

    const result = await runLikedMerge([song("tx", "t1", "旧QQ")], { platforms: ["wy"] }, deps);

    assert.equal(written.length, 1);
    assert.deepEqual(keysOf(written[0]), ["wy:w2"]);
    assert.equal(result.reordered, false);
    assert.equal(result.written, true, "没有复排能力不影响合并成功");
});

test("[run] writeOrder 抛异常 → 合并仍然成功（排序是赠品，不能反过来让合并失败）", async () => {
    const deps: ILikedMergeDeps = {
        fetchLikedSongs: async () => ({
            available: true,
            needLogin: false,
            whole: true,
            songs: [song("wy", "w2", "新网易")] as ILikedSongsPage["songs"],
        }),
        writeLocal: async () => undefined,
        writeOrder: async () => {
            throw new Error("dexie boom");
        },
    };

    const result = await runLikedMerge([song("wy", "w1", "旧网易")], { platforms: ["wy"] }, deps);

    assert.equal(result.written, true);
    assert.equal(result.error, undefined);
    assert.equal(result.reordered, false);
    assert.equal(result.submitted, 1);
});
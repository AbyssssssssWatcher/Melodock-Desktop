/**
 * @file 跨平台搜索调度器单测（R7）
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/social-search.test.ts`
 *
 * 只测**注入版** `SearchScheduler`（假 `performSearch` + 可控时钟），
 * 不碰 `PlatformAdapter` / `window`，也不需要起 Electron。
 *
 * 覆盖：
 * ② 失败负缓存 60s 生效（空结果 / 抛错两种来源）；
 * ③ 预加载歌词被当前曲抢占 / 取消；
 * ④ 歌词通道与社交通道互不阻塞（歌词不被社交数字堵住）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { SearchScheduler, SEARCH_NEGATIVE_CACHE_MS } from "../social-search";

/** 让出微任务队列，等「正在跑」的任务真正开始 */
function flush(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

test("[R7-2] 空结果进入 60s 负缓存：60s 内不再排队 / 不再请求", async () => {
    let t = 0;
    let calls = 0;
    const scheduler = new SearchScheduler({
        performSearch: async () => {
            calls += 1;
            return [];
        },
        now: () => t,
        minIntervalMs: 0,
        onEvent: () => undefined,
    });

    const first = await scheduler.enqueue("wy", "关键词A", { lane: "lyric" });
    assert.deepEqual(first, [], "空结果原样返回空数组");
    assert.equal(calls, 1, "第一次真正请求");

    t = 30_000;
    const second = await scheduler.enqueue("wy", "关键词A", { lane: "lyric" });
    assert.deepEqual(second, [], "60s 内命中负缓存，直接空");
    assert.equal(calls, 1, "60s 内不再发请求、不再排队");

    t = SEARCH_NEGATIVE_CACHE_MS + 1;
    await scheduler.enqueue("wy", "关键词A", { lane: "lyric" });
    assert.equal(calls, 2, "负缓存过期后重新请求");
});

test("[R7-2] 抛错（非限流）进入负缓存：60s 内不再重试", async () => {
    let t = 0;
    let calls = 0;
    const scheduler = new SearchScheduler({
        performSearch: async () => {
            calls += 1;
            throw new Error("网络抖了一下");
        },
        now: () => t,
        minIntervalMs: 0,
        onEvent: () => undefined,
    });

    await assert.rejects(scheduler.enqueue("tx", "关键词B", { lane: "lyric" }), /网络抖了一下/);
    assert.equal(calls, 1);

    t = 30_000;
    const cached = await scheduler.enqueue("tx", "关键词B", { lane: "lyric" });
    assert.deepEqual(cached, [], "失败被负缓存，60s 内直接空、不排队");
    assert.equal(calls, 1, "60s 内不再发请求");
});

test("[R7-3] 当前曲歌词抢占并取消排队中的预加载歌词", async () => {
    let releaseFirst: ((value: unknown[]) => void) | undefined;
    const searchCalls: string[] = [];
    const scheduler = new SearchScheduler({
        performSearch: (platform, keyword) => {
            searchCalls.push(`${platform}:${keyword}`);
            if (keyword === "当前曲1") {
                return new Promise<unknown[]>((resolve) => {
                    releaseFirst = resolve as (value: unknown[]) => void;
                }) as Promise<never[]>;
            }
            return Promise.resolve([]);
        },
        now: () => 0,
        minIntervalMs: 0,
        onEvent: () => undefined,
    });

    // 当前曲1 开跑，占住通道（in-flight）
    const pCurrent1 = scheduler.enqueue("wy", "当前曲1", { lane: "lyric", priority: "current" });
    await flush();
    assert.deepEqual(searchCalls, ["wy:当前曲1"], "第一首已开始");

    // 预加载下一首（排队）
    const pPreload = scheduler.enqueue("tx", "预加载", { lane: "lyric", priority: "preload" });
    const preloadOutcome = pPreload.then(
        () => "resolved",
        (error: Error) => error,
    );

    // 当前曲2 入队 → 抢占，取消排队中的预加载
    const pCurrent2 = scheduler.enqueue("wy", "当前曲2", { lane: "lyric", priority: "current" });

    const preloadResult = await preloadOutcome;
    assert.notEqual(preloadResult, "resolved", "预加载必须被取消（reject），不能被执行");
    assert.match((preloadResult as Error).message, /抢占/);

    releaseFirst?.([]);
    await pCurrent1;
    await pCurrent2;

    assert.deepEqual(searchCalls, ["wy:当前曲1", "wy:当前曲2"], "预加载一次都没发请求");
});

test("[R7-3] 当前曲排在预加载前面（同通道优先级）", async () => {
    let releaseFirst: ((value: unknown[]) => void) | undefined;
    const order: string[] = [];
    const scheduler = new SearchScheduler({
        performSearch: (platform, keyword) => {
            order.push(keyword);
            if (keyword === "占位") {
                return new Promise<unknown[]>((resolve) => {
                    releaseFirst = resolve as (value: unknown[]) => void;
                }) as Promise<never[]>;
            }
            return Promise.resolve([]);
        },
        now: () => 0,
        minIntervalMs: 0,
        onEvent: () => undefined,
    });

    const pHold = scheduler.enqueue("wy", "占位", { lane: "lyric", priority: "current" });
    await flush();

    // 先入队一个预加载，再入队一个当前曲：执行顺序必须是 当前曲 在前
    const pre = scheduler.enqueue("wy", "预", { lane: "lyric", priority: "preload" });
    const preOutcome = pre.then(() => "resolved", (e: Error) => e);
    const cur = scheduler.enqueue("wy", "当前", { lane: "lyric", priority: "current" });

    releaseFirst?.([]);
    await pHold;
    await cur;
    // 预加载会被当前曲抢占取消
    assert.match(((await preOutcome) as Error).message, /抢占/);
    assert.deepEqual(order, ["占位", "当前"], "当前曲先执行，预加载被取消");
});

test("[R7-4] 歌词通道不被社交通道阻塞（社交 in-flight 时歌词照常完成）", async () => {
    let lyricCalls = 0;
    let socialCalls = 0;
    const scheduler = new SearchScheduler({
        performSearch: (platform, keyword) => {
            if (keyword === "社交") {
                socialCalls += 1;
                // 永远不 resolve：模拟社交数字搜索卡住
                return new Promise<never[]>(() => undefined);
            }
            lyricCalls += 1;
            return Promise.resolve([]);
        },
        now: () => 0,
        minIntervalMs: 0,
        onEvent: () => undefined,
    });

    // 社交数字先发，一直挂着
    void scheduler.enqueue("wy", "社交", { lane: "social" });
    await flush();
    assert.equal(socialCalls, 1, "社交请求已发出并卡住");

    // 歌词搜索必须仍能立刻完成（不同通道、互不串行）
    const lyric = await scheduler.enqueue("wy", "歌词", { lane: "lyric", priority: "current" });
    assert.deepEqual(lyric, [], "歌词结果正常返回");
    assert.equal(lyricCalls, 1, "歌词没有排在社交后面");
});

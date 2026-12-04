/**
 * @file 首页 feed 加载入口的可选参数单测（平台覆盖 / 绕过缓存）
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/load-feed-options.test.ts`
 *
 * ## 为什么这两条要单独测
 * 「订阅 feed 每分钟同步」依赖 `loadFeed` 的两个新能力：
 * 1. `platforms`：订阅源自己声明要哪几家（`melodock://feed/daily/wy,tx/30`），
 *    不能沿用首页「按已导入歌单推断」的规则，否则订阅内容会随首页配置漂移；
 * 2. `bypassCache`：`loadFeed` 有 10 分钟内存缓存，不绕过的话「每分钟同步」
 *    实际上十分钟才换一次内容——而且**不会报任何错**，只能在真实环境盯歌单看半天。
 *
 * 两者都必须**不破坏既有的两参调用**（首页三张卡等）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { clearFeedCache, loadFeed, loadFeedWith, type IFeedLoaderDeps } from "../index";
import type { FeedPlatform } from "../platforms";

/**
 * 造一个计数桩：每次请求返回 `limit` 首**每次都不同**的歌（便于验证缓存是否被刷新）。
 *
 * 条数给满（`limit`）是刻意的：少于一半会触发跨平台兜底，
 * 兜底会额外请求 `wy`，干扰「到底请求了哪几家」的断言。
 *
 * @param platforms `getPlatforms()` 的返回
 */
function createDeps(platforms: FeedPlatform[] = ["wy", "tx", "kg"]) {
    const fetched: FeedPlatform[] = [];
    let version = 0;

    const deps: IFeedLoaderDeps = {
        getPlatforms: () => platforms,
        fetchFeed: async (platform, kind, limit) => {
            version += 1;
            fetched.push(platform);
            return Array.from({ length: limit }, (_, index) => ({
                platform,
                id: `${platform}-v${version}-${index}`,
                title: `${platform} ${kind} v${version} ${index}`,
                artist: "测试歌手",
                duration: 200,
            })) as IMusic.IMusicItem[];
        },
    };

    return { deps, fetched };
}

test("传 platforms 时只用传入的平台（不沿用首页的推断规则）", async () => {
    clearFeedCache();
    const { deps, fetched } = createDeps(["wy", "tx", "kg"]);

    const result = await loadFeedWith(deps, "hot", 10, { platforms: ["tx"] });

    assert.deepEqual([...new Set(fetched)], ["tx"]);
    assert.deepEqual(result.platforms, ["tx"]);
    assert.equal(result.songs.length, 10);
});

test("platforms 里夹着非法平台时按合法子集请求（不至于整批不打）", async () => {
    clearFeedCache();
    const { deps, fetched } = createDeps(["wy", "tx"]);

    // 运行时脏数据（比如历史订阅 URL 里写了个已下线的平台）
    const result = await loadFeedWith(deps, "new", 10, {
        platforms: ["kw" as FeedPlatform, "tx"],
    });

    assert.deepEqual([...new Set(fetched)], ["tx"]);
    assert.deepEqual(result.platforms, ["tx"]);
});

test("bypassCache 跳过旧缓存、重新请求并刷新缓存", async () => {
    clearFeedCache();
    const { deps, fetched } = createDeps();

    // 1) 首次：三个平台各请求一次
    const first = await loadFeedWith(deps, "daily", 30);
    assert.equal(fetched.length, 3);
    const firstId = first.songs[0]?.id;
    assert.equal(firstId, "wy-v1-0");

    // 2) 再来一次：命中 10 分钟缓存，一次请求都不该发
    const cached = await loadFeedWith(deps, "daily", 30);
    assert.equal(fetched.length, 3);
    assert.equal(cached.songs[0]?.id, firstId);

    // 3) bypassCache：必须重新请求
    const fresh = await loadFeedWith(deps, "daily", 30, { bypassCache: true });
    assert.equal(fetched.length, 6, "bypassCache 必须绕过缓存读取");
    assert.notEqual(fresh.songs[0]?.id, firstId);

    // 4) 新结果已经**写回**缓存：下一次普通调用不该再请求
    const afterRefresh = await loadFeedWith(deps, "daily", 30);
    assert.equal(fetched.length, 6);
    assert.equal(afterRefresh.songs[0]?.id, fresh.songs[0]?.id);
});

test("两参 / 三参调用保持向后兼容", async () => {
    clearFeedCache();
    const { deps, fetched } = createDeps();

    // `loadFeedWith(deps, kind, size)` 还是老行为
    const withTwoArgs = await loadFeedWith(deps, "new", 20);
    assert.equal(withTwoArgs.songs.length, 20);
    assert.equal(fetched.length, 3);

    // 生产入口 `loadFeed(kind, size)` 签名未变（用默认 deps，不在这里真发请求：
    // 只断言它是函数且有 2 个必填之外的默认值）
    assert.equal(typeof loadFeed, "function");
});

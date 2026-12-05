/**
 * @file renderer/core/home-feed/__tests__/daily-all.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/daily-all.test.ts`
 *
 * 只测 `loadDailyAll` 的**编排逻辑**与几个纯函数。平台、候选池、Dexie
 * 全部走注入的假实现 —— 本文件不连网络、不连 IndexedDB。
 *
 * 覆盖的规则：
 * 1. 登录了平台 → 每家「每日 30 首」，每平台最多 30；
 * 2. 日推剔除本地收藏；
 * 3. 跨平台同曲去重；
 * 4. 登录后追加本地池 10 首；
 * 5. 未登录只用本地池 30 首；
 * 6. 首次使用（无池 + 无本地资料）→ 各平台热榜各取前 10；
 * 7. 全空 → 公共日推兜底；
 * 8. 总数最多 100 首；
 * 9. 60 秒缓存。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    appendDeduped,
    assembleDailySongs,
    capPerPlatform,
    clearDailyAllCache,
    filterByPlatforms,
    filterOutIdentities,
    hasLocalLibrary,
    loadDailyAll,
    orderDailyPlatformsByBaseline,
    resolveDailySources,
    type IDailyAllDeps,
} from "../daily-all";
import { getSongIdentity } from "@renderer/core/music-sheet/aggregate-dedupe";
import type { FeedKind } from "../merge";

test("25. orderDailyPlatformsByBaseline：去重偏好按固定基线顺序，不随勾选顺序漂移", () => {
    // 用户先勾 tx 再勾 wy → 去重偏好仍按 wy → tx（同曲保留哪条稳定）
    assert.deepEqual(orderDailyPlatformsByBaseline(["tx", "wy"]), ["wy", "tx"]);
    assert.deepEqual(orderDailyPlatformsByBaseline(["bodian", "kg", "wy"]), ["wy", "kg", "bodian"]);
    assert.deepEqual(orderDailyPlatformsByBaseline([]), []);
});

/** 造一批歌 */
function makeSongs(
    platform: string,
    count: number,
    prefix = platform,
    album?: string,
): IMusic.IMusicItem[] {
    return Array.from({ length: count }, (_, index) => ({
        platform,
        id: `${platform}-${index}`,
        title: `${prefix} 第 ${index} 首`,
        artist: "测试歌手",
        album,
        duration: 200 + index,
    })) as IMusic.IMusicItem[];
}

/** 计数桩：记录每类请求被调了几次 */
interface ICallLog {
    daily: Array<{ platform: string; limit: number }>;
    feed: Array<{ kind: FeedKind; size: number; platforms?: readonly string[] }>;
    pool: Array<{ limit: number; exclude: ReadonlySet<string> }>;
    hasLocal: number;
}

/**
 * 造一份可控依赖。
 *
 * @param overrides 覆盖项
 * @returns 依赖 + 调用记录
 */
function makeDeps(
    overrides: Partial<IDailyAllDeps> & {
        log?: ICallLog;
    } = {},
): { deps: IDailyAllDeps; log: ICallLog } {
    const log: ICallLog = overrides.log ?? { daily: [], feed: [], pool: [], hasLocal: 0 };
    /** 注入的实现（不注入则用默认桩） */
    const hasLocalImpl = overrides.hasLocal;
    const deps: IDailyAllDeps = {
        getAccounts: overrides.getAccounts ?? (async () => []),
        fetchDaily:
            overrides.fetchDaily ??
            (async (platform, limit) => {
                log.daily.push({ platform, limit });
                return makeSongs(platform, 3);
            }),
        fetchFeed:
            overrides.fetchFeed ??
            (async (kind, size, platforms) => {
                log.feed.push({ kind, size, platforms });
                return makeSongs(platforms?.[0] ?? "wy", 5, `${kind}-hot`);
            }),
        pickPool:
            overrides.pickPool ??
            (async (limit, exclude) => {
                log.pool.push({ limit, exclude });
                return [];
            }),
        hasLocal:
            hasLocalImpl === undefined
                ? async () => {
                      log.hasLocal += 1;
                      return true;
                  }
                : async () => {
                      // 计数放在包装层：测试只关心「判定了几次、结果是什么」
                      log.hasLocal += 1;
                      return hasLocalImpl();
                  },
        getFavoriteIdentities: overrides.getFavoriteIdentities ?? (async () => new Set<string>()),
        now: overrides.now,
        getConfig: overrides.getConfig,
    };
    return { deps, log };
}

test("1. 登录两家 → 每平台最多 30 首（QQ 给 100 也只留 30）", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy", "tx"],
        fetchDaily: async (platform, limit) => {
            log.daily.push({ platform, limit });
            return platform === "wy" ? makeSongs("wy", 30) : makeSongs("tx", 100);
        },
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.songs.length, 60);
    assert.equal(result.songs.filter((song) => song.platform === "wy").length, 30);
    assert.equal(result.songs.filter((song) => song.platform === "tx").length, 30);
    assert.equal(result.personalized, true);
    assert.equal(result.fallback, false);
    assert.equal(result.localCount, 0);
    // 每家请求 40 首（多要余量，截断在产出侧做）
    assert.deepEqual(
        log.daily.map((item) => item.limit),
        [40, 40],
    );
});

test("2. 跨平台同曲被合并成一条（登录平台顺序决定留哪条）", async () => {
    clearDailyAllCache();
    const wySong = { platform: "wy", id: "wy-1", title: "晴天", artist: "周杰伦", album: "叶惠美" };
    const txSong = { platform: "tx", id: "tx-1", title: "晴天", artist: "周杰伦", album: "叶惠美" };
    const other = { platform: "tx", id: "tx-2", title: "稻香", artist: "周杰伦", album: "魔杰座" };

    const { deps } = makeDeps({
        getAccounts: async () => ["wy", "tx"],
        fetchDaily: async (platform) =>
            (platform === "wy" ? [wySong] : [txSong, other]) as IMusic.IMusicItem[],
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.songs.length, 2);
    // 代表项保留更优先的 wy（同曲合并，条数不变）
    assert.equal(result.songs[0].platform, "wy");
    assert.deepEqual(result.platforms, ["wy", "tx"]);
});

test("3. 登录账号后补 30 首本地池（默认 dailyLocalCount，排在平台日推尾部）", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy"],
        fetchDaily: async () => makeSongs("wy", 30),
        pickPool: async (limit, exclude) => {
            log.pool.push({ limit, exclude });
            return makeSongs("tx", 40, "pool");
        },
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.localCount, 30);
    assert.equal(result.songs.length, 60);
    // 前 30 首仍是平台日推
    assert.ok(result.songs.slice(0, 30).every((song) => song.platform === "wy"));
    assert.ok(result.songs.slice(30).every((song) => song.platform === "tx"));
    // 出池时把已存在的歌传成排除集，且默认要 30 首
    assert.equal(log.pool[0].limit, 30);
    assert.ok(log.pool[0].exclude.has("wy|wy-0"));
    assert.equal(result.usedHotFallback, false);
});

test("4. 首次使用（无账号 + 无池 + 无本地资料）→ 各平台热榜各 10 首", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => [],
        fetchFeed: async (kind, size, platforms) => {
            log.feed.push({ kind, size, platforms });
            const platform = platforms?.[0] ?? "wy";
            // 每个平台都给 20 首，取前 10
            return makeSongs(platform, 20, `hot-${platform}`);
        },
        pickPool: async () => [],
        hasLocal: async () => false,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.usedHotFallback, true);
    assert.equal(result.localCount, 30);
    assert.equal(result.songs.length, 30);
    assert.equal(result.fallback, true);
    assert.equal(result.personalized, false);
    // 三家各问一次，每次只要 10 首
    assert.deepEqual(
        log.feed.map((item) => item.platforms?.[0]),
        ["wy", "tx", "kg"],
    );
    assert.ok(log.feed.every((item) => item.kind === "hot" && item.size === 10));
    assert.deepEqual(result.platforms, ["wy", "tx", "kg"]);
});

test("5. 登录 + 池空但用户有本地资料（同步还在跑）→ 不补热歌", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy"],
        fetchDaily: async () => makeSongs("wy", 30),
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.localCount, 0);
    assert.equal(result.usedHotFallback, false);
    assert.equal(result.songs.length, 30);
    // 一次 hot 请求都不该发
    assert.equal(log.feed.filter((item) => item.kind === "hot").length, 0);
    assert.equal(log.hasLocal, 0);
});

test("6. 接口全失败 → 公共日推兜底，personalized=false", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy", "tx"],
        fetchDaily: async (platform) => {
            if (platform === "wy") {
                throw new Error("wy down");
            }
            return [];
        },
        fetchFeed: async (kind, size) => {
            log.feed.push({ kind, size });
            return makeSongs("wy", 31, "public");
        },
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.songs.length, 31);
    assert.equal(result.fallback, true);
    assert.equal(result.personalized, false);
    assert.equal(log.feed[0].kind, "daily");
});

test("7. 60 秒缓存：第二次调用不再打平台接口；clear 后可重取", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy"],
        fetchDaily: async (platform, limit) => {
            log.daily.push({ platform, limit });
            return makeSongs("wy", 30);
        },
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const first = await loadDailyAll(deps);
    const second = await loadDailyAll(deps);

    assert.equal(log.daily.length, 1);
    assert.equal(first, second); // 同一个对象（直接返回缓存）

    clearDailyAllCache();
    await loadDailyAll(deps);
    assert.equal(log.daily.length, 2);
});

test("8. hasLocalLibrary：三项任一 > 0 即有本地资料", () => {
    assert.equal(
        hasLocalLibrary({ favoriteCount: 0, playEventCount: 0, localMusicCount: 0 }),
        false,
    );
    assert.equal(
        hasLocalLibrary({ favoriteCount: 1, playEventCount: 0, localMusicCount: 0 }),
        true,
    );
    assert.equal(
        hasLocalLibrary({ favoriteCount: 0, playEventCount: 3, localMusicCount: 0 }),
        true,
    );
    assert.equal(
        hasLocalLibrary({ favoriteCount: 0, playEventCount: 0, localMusicCount: 2 }),
        true,
    );
    // 脏值当 0
    assert.equal(
        hasLocalLibrary({
            favoriteCount: Number.NaN,
            playEventCount: -5,
            localMusicCount: 0,
        }),
        false,
    );
});

test("9. appendDeduped：跨平台同曲不重复追加，且遵守上限", () => {
    const target: IMusic.IMusicItem[] = [
        { platform: "wy", id: "a", title: "晴天", artist: "周杰伦", album: "叶惠美" },
    ];
    const candidates: IMusic.IMusicItem[] = [
        // 与 target 同曲（不同平台）→ 不该追加
        { platform: "tx", id: "b", title: "晴天", artist: "周杰伦", album: "叶惠美" },
        { platform: "tx", id: "c", title: "稻香", artist: "周杰伦", album: "魔杰座" },
        { platform: "tx", id: "d", title: "七里香", artist: "周杰伦", album: "七里香" },
    ];

    const added = appendDeduped(target, candidates, 2);

    assert.equal(added, 2);
    assert.equal(target.length, 3);
    assert.deepEqual(
        target.map((song) => song.id),
        ["a", "c", "d"],
    );
});

test("10. 未登录 + 池空 + 有本地资料 → 空结果不崩", async () => {
    clearDailyAllCache();
    const { deps } = makeDeps({
        getAccounts: async () => [],
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.deepEqual(result.songs, []);
    assert.deepEqual(result.platforms, []);
    assert.equal(result.personalized, false);
    assert.equal(result.kind, "daily");
});

test("11. 未登录 → 只用本地池取 30 首，不请求任何平台 feed", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => [],
        pickPool: async (limit) => {
            log.pool.push({ limit, exclude: new Set() });
            return makeSongs("wy", 40, "pool");
        },
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.songs.length, 30);
    assert.equal(result.localCount, 30);
    assert.equal(result.usedHotFallback, false);
    assert.equal(result.fallback, true);
    assert.equal(result.personalized, false);
    assert.equal(log.pool[0].limit, 30);
    assert.equal(log.feed.length, 0);
});

test("12. 首次使用：某平台热榜挂掉不影响其它平台", async () => {
    clearDailyAllCache();
    const { deps } = makeDeps({
        getAccounts: async () => [],
        fetchFeed: async (kind, size, platforms) => {
            const platform = platforms?.[0] ?? "wy";
            if (platform === "tx") {
                throw new Error("tx hot down");
            }
            return makeSongs(platform, 20, `hot-${platform}`);
        },
        pickPool: async () => [],
        hasLocal: async () => false,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.songs.length, 20);
    assert.deepEqual(result.platforms, ["wy", "kg"]);
    assert.equal(result.usedHotFallback, true);
    assert.equal(result.fallback, true);
});

test("13. filterByPlatforms：只留指定平台，脏数据不炸", () => {
    const songs = [
        { platform: "wy", id: "w1", title: "A" },
        { platform: "tx", id: "t1", title: "B" },
        { platform: "kg", id: "k1", title: "C" },
        { platform: undefined, id: "x1", title: "D" },
    ] as unknown as IMusic.IMusicItem[];

    assert.deepEqual(
        filterByPlatforms(songs, ["wy", "tx"]).map((song) => song.id),
        ["w1", "t1"],
    );
    // 空平台白名单 → 空结果（不能退化成「全放行」）
    assert.deepEqual(filterByPlatforms(songs, []), []);
    // 空输入不炸
    assert.deepEqual(filterByPlatforms(undefined, ["wy"]), []);
});

test("14. filterOutIdentities：剔除已收藏（按跨平台身份）", () => {
    const favorite = {
        platform: "wy",
        id: "fav-1",
        title: "晴天",
        artist: "周杰伦",
        album: "叶惠美",
    };
    const other = {
        platform: "tx",
        id: "tx-9",
        title: "稻香",
        artist: "周杰伦",
        album: "魔杰座",
    };
    const identities = new Set([getSongIdentity(favorite as IMusic.IMusicItem)]);

    assert.deepEqual(
        filterOutIdentities([favorite, other] as IMusic.IMusicItem[], identities).map(
            (song) => song.id,
        ),
        ["tx-9"],
    );
    // 空收藏集合 → 原样返回
    assert.equal(filterOutIdentities([favorite, other] as IMusic.IMusicItem[], new Set()).length, 2);
});

test("15. capPerPlatform：每个平台最多保留 limit 首", () => {
    const songs = [
        ...makeSongs("wy", 5, "wy"),
        ...makeSongs("tx", 5, "tx"),
    ];
    const capped = capPerPlatform(songs, 3);
    assert.equal(capped.length, 6);
    assert.equal(capped.filter((song) => song.platform === "wy").length, 3);
    assert.equal(capped.filter((song) => song.platform === "tx").length, 3);
});

test("16. 平台给 31 首且其中 1 首已收藏 → 仍凑满 30 首（多取补位）", async () => {
    clearDailyAllCache();
    const batch = makeSongs("wy", 31, "wy-daily");
    // 第 1 首已在「我喜欢」里
    const favoriteIdentity = getSongIdentity(batch[0]);
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy"],
        fetchDaily: async (platform, limit) => {
            log.daily.push({ platform, limit });
            return batch;
        },
        getFavoriteIdentities: async () => new Set([favoriteIdentity]),
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(log.daily[0].limit, 40);
    assert.equal(result.songs.length, 30);
    // 被收藏的第 1 首不出现，第 31 首补位进来
    assert.equal(result.songs[0].id, "wy-1");
    assert.ok(result.songs.some((song) => song.id === "wy-30"));
});

test("17. 某平台整份都是已收藏 → 保留该平台（否则平台从日推消失）", async () => {
    clearDailyAllCache();
    // QQ 的 adapter 兜底读「我喜欢」：这 5 首天然全是收藏
    const txSongs = makeSongs("tx", 5, "tx-liked");
    const identities = new Set(txSongs.map((song) => getSongIdentity(song)));
    const { deps } = makeDeps({
        getAccounts: async () => ["wy", "tx"],
        fetchDaily: async (platform) =>
            platform === "wy" ? makeSongs("wy", 30) : txSongs,
        getFavoriteIdentities: async () => identities,
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.songs.filter((song) => song.platform === "wy").length, 30);
    // 全被收藏的 tx 仍然保留（保底），不是 0 首
    assert.equal(result.songs.filter((song) => song.platform === "tx").length, 5);
    assert.deepEqual(result.platforms, ["wy", "tx"]);
});

test("18. 三平台各 30 首 + 本地 30 首 = 120 首（总数上限随平台数放宽）", async () => {
    clearDailyAllCache();
    const { deps } = makeDeps({
        getAccounts: async () => ["wy", "tx", "kg"],
        fetchDaily: async (platform) => makeSongs(platform, 30, `${platform}-daily`),
        pickPool: async () => makeSongs("local", 40, "pool"),
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.localCount, 30);
    assert.equal(result.songs.length, 120);
    for (const platform of ["wy", "tx", "kg"]) {
        assert.equal(result.songs.filter((song) => song.platform === platform).length, 30);
    }
    assert.deepEqual(result.platforms, ["wy", "tx", "kg"]);
});

/* ------------------------------------------------------------------ */
/* U6：每日推荐来源勾选 + 本地条数                                        */
/* ------------------------------------------------------------------ */

test("19. resolveDailySources：勾选交集 / 未登录 / 无效 key / 去重", () => {
    // 合法且已登录 → 进入 platforms（按 dailySources 顺序）
    const a = resolveDailySources(["wy", "tx"], ["wy", "tx", "kg"]);
    assert.deepEqual(a.platforms, ["wy", "tx"]);
    assert.deepEqual(a.invalidKeys, []);
    assert.deepEqual(a.notLoggedInKeys, []);
    assert.equal(a.mdSelected, false);

    // 合法但未登录 → notLoggedInKeys（不算无效）
    const b = resolveDailySources(["wy", "tx", "kg"], ["wy"]);
    assert.deepEqual(b.platforms, ["wy"]);
    assert.deepEqual(b.invalidKeys, []);
    assert.deepEqual(b.notLoggedInKeys, ["tx", "kg"]);

    // 未知 / 无日推能力（汽水 qishui / 酷我 kw）→ invalidKeys
    const c = resolveDailySources(["wy", "qishui", "kw"], ["wy", "qishui"]);
    assert.deepEqual(c.platforms, ["wy"]);
    assert.deepEqual(c.invalidKeys, ["qishui", "kw"]);

    // 重复 key 只算一次；空串 / 非字符串忽略
    const d = resolveDailySources(["wy", "wy", "", 123 as unknown as string], ["wy"]);
    assert.deepEqual(d.platforms, ["wy"]);
    assert.deepEqual(d.invalidKeys, []);

    // 空配置 → 什么都不请求
    assert.deepEqual(resolveDailySources(undefined, ["wy"]).platforms, []);
});

test("19b. resolveDailySources：md 不需要登录，进 order 不进 platforms", () => {
    // md 排在最前 → order 里也在最前（列表顺序跟着拖动走）
    const a = resolveDailySources(["md", "wy"], ["wy"]);
    assert.deepEqual(a.platforms, ["wy"]);
    assert.equal(a.mdSelected, true);
    assert.deepEqual(a.order, ["md", "wy"]);
    assert.deepEqual(a.invalidKeys, []);

    // 没登录任何平台但勾了 md → 仍然可用（本地候选池）
    const b = resolveDailySources(["md", "wy"], []);
    assert.deepEqual(b.platforms, []);
    assert.equal(b.mdSelected, true);
    assert.deepEqual(b.order, ["md"]);
    assert.deepEqual(b.notLoggedInKeys, ["wy"]);

    // 只勾平台、没勾 md → 本地池一首都不补
    const c = resolveDailySources(["wy"], ["wy"]);
    assert.equal(c.mdSelected, false);
    assert.deepEqual(c.order, ["wy"]);
});

test("19c. assembleDailySongs：按来源顺序分块拼接，MD 可以夹在平台中间", () => {
    const wy = makeSongs("wy", 2);
    const tx = makeSongs("tx", 2);
    const md = makeSongs("local", 2, "pool");

    // md 拖到 wy 与 tx 之间
    assert.deepEqual(
        assembleDailySongs(["wy", "md", "tx"], [...wy, ...tx], md).map((song) => song.platform),
        ["wy", "wy", "local", "local", "tx", "tx"],
    );
    // md 拖到最后
    assert.deepEqual(
        assembleDailySongs(["wy", "tx", "md"], [...wy, ...tx], md).map((song) => song.platform),
        ["wy", "wy", "tx", "tx", "local", "local"],
    );
    // order 之外的平台（公共兜底带进来的）按原顺序附在末尾，绝不丢歌
    assert.deepEqual(
        assembleDailySongs(["wy"], [...wy, ...tx], []).map((song) => song.platform),
        ["wy", "wy", "tx", "tx"],
    );
    // 同一个 order 之外平台的**全部**歌曲都要附上（推一首就标记已放置会整段丢歌）
    assert.deepEqual(
        assembleDailySongs([], [...wy, ...tx], []).map((song) => song.platform),
        ["wy", "wy", "tx", "tx"],
    );
});

test("20. 未勾选的平台一个请求都不发（勾选交集）", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy", "tx"],
        getConfig: () => ({ dailySources: ["wy"], dailyLocalCount: 30 }),
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.deepEqual(log.daily.map((item) => item.platform), ["wy"]);
    assert.deepEqual(result.platforms, ["wy"]);
});

test("21. 勾选但未登录的平台被剔除，不发请求", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy"],
        getConfig: () => ({ dailySources: ["wy", "tx"], dailyLocalCount: 30 }),
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.deepEqual(log.daily.map((item) => item.platform), ["wy"]);
    assert.deepEqual(result.platforms, ["wy"]);
});

test("22. 登录态本地池条数读 recommend.dailyLocalCount（可配置，非写死 30）", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy"],
        getConfig: () => ({ dailySources: ["wy", "md"], dailyLocalCount: 12 }),
        fetchDaily: async (platform) => makeSongs(platform, 30, "wy"),
        pickPool: async (limit, exclude) => {
            log.pool.push({ limit, exclude });
            return makeSongs("local", 40, "pool");
        },
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(log.pool[0].limit, 12);
    assert.equal(result.localCount, 12);
    assert.equal(result.songs.length, 42);
});

test("22b. 没勾 MD → 本地池一首都不补（连出池请求都不发）", async () => {
    clearDailyAllCache();
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy"],
        getConfig: () => ({ dailySources: ["wy"], dailyLocalCount: 30 }),
        fetchDaily: async (platform) => makeSongs(platform, 30, "wy"),
        pickPool: async (limit, exclude) => {
            log.pool.push({ limit, exclude });
            return makeSongs("local", 40, "pool");
        },
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(log.pool.length, 0);
    assert.equal(result.localCount, 0);
    assert.equal(result.songs.length, 30);
    // 没贡献歌曲的来源不进 sources
    assert.deepEqual(result.sources, ["wy"]);
});

test("22c. 一个可用来源都没有（平台未登录 + 未勾 MD）→ 空结果并告警，不偷偷换默认", async () => {
    clearDailyAllCache();
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map((item) => String(item)).join(" "));
    };
    try {
        const { deps, log } = makeDeps({
            getAccounts: async () => [],
            getConfig: () => ({ dailySources: ["wy"], dailyLocalCount: 30 }),
            pickPool: async () => makeSongs("local", 40, "pool"),
            hasLocal: async () => true,
        });

        const result = await loadDailyAll(deps);

        assert.deepEqual(result.songs, []);
        assert.deepEqual(result.sources, []);
        assert.equal(log.daily.length, 0);
        assert.equal(log.pool.length, 0);
        assert.ok(
            warnings.some((line) => line.includes("没有任何可用来源")),
            `期望出现「没有可用来源」告警，实际: ${JSON.stringify(warnings)}`,
        );
    } finally {
        console.warn = originalWarn;
    }
});

test("22d. 拖动顺序决定列表顺序：MD 拖到平台前面，MD 块就排在前面", async () => {
    clearDailyAllCache();
    const { deps } = makeDeps({
        getAccounts: async () => ["wy"],
        getConfig: () => ({ dailySources: ["md", "wy"], dailyLocalCount: 5 }),
        fetchDaily: async (platform) => makeSongs(platform, 3, "wy"),
        pickPool: async () => makeSongs("local", 5, "pool"),
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    assert.equal(result.localCount, 5);
    // 前 5 首是本地池（md 块），后 3 首才是网易云
    assert.ok(result.songs.slice(0, 5).every((song) => song.platform === "local"));
    assert.ok(result.songs.slice(5).every((song) => song.platform === "wy"));
    // sources 按勾选顺序，且只列真正出了歌的来源
    assert.deepEqual(result.sources, ["md", "wy"]);
});

test("22e. sources 只列真正贡献了歌曲的来源（勾了但没出歌的不算）", async () => {
    clearDailyAllCache();
    const { deps } = makeDeps({
        getAccounts: async () => ["wy", "tx"],
        getConfig: () => ({ dailySources: ["wy", "tx", "md"], dailyLocalCount: 30 }),
        fetchDaily: async (platform) => (platform === "wy" ? makeSongs("wy", 3) : []),
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    const result = await loadDailyAll(deps);

    // tx 一首没出、md 池子空 → 都不进 sources
    assert.deepEqual(result.sources, ["wy"]);
});

test("23. 残留无效 key（无日推能力）不请求且计数告警", async () => {
    clearDailyAllCache();
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map((item) => String(item)).join(" "));
    };
    try {
        const { deps, log } = makeDeps({
            getAccounts: async () => ["wy"],
            getConfig: () => ({ dailySources: ["wy", "qishui"], dailyLocalCount: 30 }),
            pickPool: async () => [],
            hasLocal: async () => true,
        });

        const result = await loadDailyAll(deps);

        // 汽水无日推能力 → 不请求
        assert.deepEqual(log.daily.map((item) => item.platform), ["wy"]);
        assert.deepEqual(result.platforms, ["wy"]);
        // 必须计数告警，且点出无效 key
        assert.ok(
            warnings.some((line) => line.includes("1 个无效平台 key") && line.includes("qishui")),
            `期望出现无效 key 告警，实际: ${JSON.stringify(warnings)}`,
        );
    } finally {
        console.warn = originalWarn;
    }
});

test("24. 配置指纹变化 → 60 秒缓存立即失效（改来源不用等 / 换一批）", async () => {
    clearDailyAllCache();
    let config: { dailySources: string[]; dailyLocalCount: number } = {
        dailySources: ["wy"],
        dailyLocalCount: 30,
    };
    const { deps, log } = makeDeps({
        getAccounts: async () => ["wy", "tx"],
        getConfig: () => ({ ...config, dailySources: [...config.dailySources] }),
        pickPool: async () => [],
        hasLocal: async () => true,
    });

    await loadDailyAll(deps);
    assert.deepEqual(log.daily.map((item) => item.platform), ["wy"]);

    // 改配置后（TTL 内）应重新取数，命中 tx
    config = { dailySources: ["tx"], dailyLocalCount: 30 };
    await loadDailyAll(deps);
    assert.deepEqual(log.daily.map((item) => item.platform), ["wy", "tx"]);
});

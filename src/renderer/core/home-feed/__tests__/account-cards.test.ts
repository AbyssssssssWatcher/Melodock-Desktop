/**
 * @file renderer/core/home-feed/__tests__/account-cards.test.ts
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/account-cards.test.ts`
 *
 * 只测**纯函数**（映射 + 状态收敛 + 缓存判定）：
 * `loadAccountCards` 依赖 IPC 桥与真实账号，放到真机验收。
 *
 * 重点覆盖「未登录排在失败前面」：上游未登录时常常同时带鉴权错误，
 * 若把 `error` 判在前面，用户看到的是「加载失败 / 整区消失」，
 * 而正确表现是「去登录」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IAccountFeedPage } from "@shared/platform-adapter/main/types";
import {
    ACCOUNT_CARD_LIMIT,
    ACCOUNT_REFRESH_COOLDOWN_MS,
    accountCardCacheKey,
    buildAccountAlbumRequest,
    buildAccountFeedRequest,
    clearAccountCardsCache,
    computeAccountRefreshCooldown,
    cooldownSecondsFromRetryAfter,
    createLoadingState,
    demoteNeedLoginToError,
    isCacheFresh,
    loadAccountCards,
    markAccountRefreshDone,
    mergeAccountFeedSheets,
    needsForcedLoginReverify,
    forceReverifyLogin,
    normalizeAccountCardPlatform,
    performManualRefresh,
    pickDefaultAccountCardPlatform,
    preferLastGoodSection,
    resolveAccountCardPlatform,
    resolveManualRefreshGate,
    shouldCheckAccountLogin,
    shouldLoadAccountCardModule,
    shouldSkipAccountRefresh,
    toAccountAlbumItem,
    toAccountCardSection,
    toAccountFeedSection,
    toAlbumBrief,
    toMusicItem,
    toMusicSheetItem,
    verifyAccountPlatformLogin,
    type IMainRefreshBridge,
} from "../account-cards";

test("33. forceReverifyLogin：一次点击内共用回流时间戳，最多一次 checkLogin", async () => {
    const checkLoginCalls: string[] = [];
    const restore = installFakePlatformBridges({
        accounts: [{ platform: "kg", status: "loggedIn" }],
        checkLogin: (platform) => checkLoginCalls.push(platform),
    });
    try {
        // 模拟 retry：先校验（respectThrottle:false → 总是发一次并写时间戳）
        const first = forceReverifyLogin("kg", ["kg"], { respectThrottle: false });
        // 紧随其后的 loadAccountCards 回流闸（respectThrottle:true）应看到刚写的时间戳而跳过
        const second = forceReverifyLogin("kg", ["kg"], { respectThrottle: true });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(first, true, "retry 路径必须真的校验一次");
        assert.equal(second, false, "同一次点击里回流闸不得重复校验");
        assert.equal(
            checkLoginCalls.filter((p) => p === "kg").length,
            1,
            "一次点击最多一次 checkLogin（不再双发）",
        );
    } finally {
        restore();
    }
});

/** 造一首归一的 QQ 歌曲 */
function makeSong(mid: string, index = 0): QqApi.IMeloSong {
    return {
        platform: "tx",
        id: mid,
        name: `歌曲 ${index}`,
        singer: "歌手A / 歌手B",
        album: "专辑",
        duration: 213,
        cover: "https://example.com/c.jpg",
    };
}

test("1. toMusicItem：songmid 保留为 id，字段一一映射", () => {
    const item = toMusicItem(makeSong("003OUlho2HcRHC"));
    assert.equal(item.platform, "tx");
    assert.equal(item.id, "003OUlho2HcRHC", "播放取址要 songmid，不能换成数字 songid");
    assert.equal(item.title, "歌曲 0");
    assert.equal(item.artist, "歌手A / 歌手B");
    assert.equal(item.album, "专辑");
    assert.equal(item.duration, 213, "IMusic.duration 单位是秒，不要乘 1000");
    assert.equal(item.artwork, "https://example.com/c.jpg");
});

test("2. toMusicSheetItem：disstid 保留为 id，creator → artist", () => {
    const sheet = toMusicSheetItem({
        id: "8768409528",
        name: "我喜欢",
        cover: "https://example.com/s.jpg",
        songCount: 253,
        playCount: 12,
        creator: "Obsidian",
    });
    assert.equal(sheet.platform, "tx");
    assert.equal(sheet.id, "8768409528");
    assert.equal(sheet.title, "我喜欢");
    assert.equal(sheet.artist, "Obsidian");
    assert.equal(sheet.worksNum, 253);
    assert.equal(sheet.playCount, 12);
});

test("3. toAlbumBrief：albumMid 保留为 id，publishTime → publishDate", () => {
    const album = toAlbumBrief({
        albumMid: "002fRO0N4FftzY",
        name: "叶惠美",
        singer: "周杰伦",
        cover: "https://example.com/a.jpg",
        publishTime: "2003-07-31",
        trackCount: 11,
    });
    assert.equal(album.platform, "tx");
    assert.equal(album.id, "002fRO0N4FftzY", "专辑页路由用 albummid");
    assert.equal(album.title, "叶惠美");
    assert.equal(album.artist, "周杰伦");
    assert.equal(album.publishDate, "2003-07-31");
    assert.equal(album.songCount, 11);
});

test("4. toAccountCardSection：needLogin 优先于 error", () => {
    const section = toAccountCardSection(
        { items: [], hasMore: false, nextOffset: 0, needLogin: true, error: "鉴权失败" },
        toMusicItem,
    );
    assert.equal(section.status, "needLogin");
    assert.deepEqual(section.items, []);
});

test("5. toAccountCardSection：error / 空列表 → hidden", () => {
    assert.equal(
        toAccountCardSection(
            { items: [], hasMore: false, nextOffset: 0, error: "boom" },
            toMusicItem,
        ).status,
        "hidden",
    );
    assert.equal(
        toAccountCardSection(
            { items: [], hasMore: false, nextOffset: 0 },
            toMusicItem,
        ).status,
        "hidden",
    );
    assert.equal(toAccountCardSection(null, toMusicItem).status, "hidden");
});

test("6. toAccountCardSection：有数据 → ready，且截断到 10 条", () => {
    const page: QqApi.IMeloPage<QqApi.IMeloSong> = {
        items: Array.from({ length: 15 }, (_, index) => makeSong(`mid-${index}`, index)),
        hasMore: true,
        nextOffset: 15,
    };
    const section = toAccountCardSection(page, toMusicItem);
    assert.equal(section.status, "ready");
    assert.equal(section.items.length, ACCOUNT_CARD_LIMIT);
    assert.equal(section.items[0]?.id, "mid-0");
    assert.equal(section.items[9]?.id, "mid-9");
});

test("7. toAccountCardSection：脏条目被过滤，过滤后为空仍 hidden", () => {
    const section = toAccountCardSection(
        {
            // 模拟 IPC 里混进 null（上游结构异常时可能发生）
            items: [null, undefined] as unknown as QqApi.IMeloSong[],
            hasMore: false,
            nextOffset: 0,
        },
        toMusicItem,
    );
    assert.equal(section.status, "hidden");
    assert.deepEqual(section.items, []);
});

test("8. isCacheFresh：TTL 内命中，超时 / 空条目不命中", () => {
    const entry = { at: 1_000, ttl: 5_000, items: [{ id: "a" }] };
    assert.equal(isCacheFresh(entry, 5_999), true);
    assert.equal(isCacheFresh(entry, 6_000), false, "到点即失效（半开区间）");
    assert.equal(isCacheFresh(null, 1_000), false);
    assert.equal(isCacheFresh({ ...entry, items: undefined } as never, 1_000), false);
});

test("9. createLoadingState：四区都是 loading，且数组互不共享", () => {
    const state = createLoadingState();
    const keys = ["guessYouLike", "userPlaylists", "userAlbums", "personalFm"] as const;
    for (const key of keys) {
        assert.equal(state[key].status, "loading");
        assert.deepEqual(state[key].items, []);
    }
    assert.notEqual(state.guessYouLike.items, state.personalFm.items);
});

test("9b. shouldLoadAccountCardModule：汽水不加载「推荐 / 收藏专辑」，其它平台按矩阵", () => {
    // 汽水：只加载 radio（个人 FM）与 playlists（收藏歌单）
    assert.equal(shouldLoadAccountCardModule("qishui", "radio"), true);
    assert.equal(shouldLoadAccountCardModule("qishui", "playlists"), true);
    assert.equal(
        shouldLoadAccountCardModule("qishui", "recommended"),
        false,
        "汽水首页已取消「推荐」，不应再发 featured 请求",
    );
    assert.equal(shouldLoadAccountCardModule("qishui", "albumCollections"), false);

    // wy / tx / kg / bodian 四栏全开
    for (const platform of ["wy", "tx", "kg", "bodian"] as const) {
        for (const module of [
            "radio",
            "recommended",
            "playlists",
            "albumCollections",
        ] as const) {
            assert.equal(
                shouldLoadAccountCardModule(platform, module),
                true,
                `${platform}/${module} 应当加载`,
            );
        }
    }

    // 「all」（还没落到具体平台）保持全量取数，与改造前一致
    assert.equal(shouldLoadAccountCardModule("all", "recommended"), true);
    assert.equal(shouldLoadAccountCardModule("all", "albumCollections"), true);
});
// ---------------------------------------------------------------------------
// 账号 5 分类：新数据源（featured / liked / playlists / radio）的纯映射
// ---------------------------------------------------------------------------

/** 造一页账号源数据 */
function feedPage(over: Partial<IAccountFeedPage> = {}): IAccountFeedPage {
    return {
        available: true,
        needLogin: false,
        itemType: "song" as const,
        items: [] as IAccountFeedPage["items"],
        hasMore: false,
        ...over,
    };
}

test("10. toAccountFeedSection：needLogin 优先；不可用 / 空列表 → hidden", () => {
    assert.equal(toAccountFeedSection(feedPage({ needLogin: true })).status, "needLogin");
    assert.equal(toAccountFeedSection(feedPage({ available: false })).status, "hidden");
    assert.equal(toAccountFeedSection(null).status, "hidden");
    assert.equal(toAccountFeedSection(feedPage()).status, "hidden");
});

test("11. toAccountFeedSection：歌曲页 → song 卡片，歌单页 → sheet 卡片", () => {
    const songs = toAccountFeedSection(
        feedPage({
            items: [
                { platform: "kg", id: "h1", title: "歌", artist: "歌手", duration: 200 },
            ],
        }),
    );
    assert.equal(songs.status, "ready");
    assert.equal(songs.items[0]?.cardKind, "song");
    assert.equal(songs.items[0]?.id, "h1");

    const sheets = toAccountFeedSection(
        feedPage({
            itemType: "sheet",
            items: [{ platform: "wy", id: "p1", title: "推荐歌单", songCount: 8 }],
        }),
    );
    assert.equal(sheets.status, "ready");
    assert.equal(sheets.items[0]?.cardKind, "sheet");
});

test("12. toAccountFeedSection：onlyItemType 挡住错误类型（电台只吃歌曲）", () => {
    const page = feedPage({ itemType: "sheet", items: [{ platform: "wy", id: "p1", title: "单" }] });
    assert.equal(toAccountFeedSection(page, "song").status, "hidden");
    assert.equal(toAccountFeedSection(page, "sheet").status, "ready");
});

test("13. mergeAccountFeedSheets：liked + playlists 合并、跨平台去重", () => {
    const section = mergeAccountFeedSheets([
        feedPage({
            itemType: "sheet",
            items: [{ platform: "wy", id: "liked", title: "我喜欢" }],
        }),
        feedPage({
            itemType: "sheet",
            items: [
                { platform: "wy", id: "liked", title: "我喜欢" },
                { platform: "tx", id: "tx-1", title: "收藏" },
            ],
        }),
    ]);
    assert.equal(section.status, "ready");
    assert.deepEqual(section.items.map((item) => item.id), ["liked", "tx-1"]);
});

test("14. mergeAccountFeedSheets：两边都 needLogin 才显示登录引导", () => {
    assert.equal(
        mergeAccountFeedSheets([
            feedPage({ needLogin: true }),
            feedPage({ needLogin: true }),
        ]).status,
        "needLogin",
    );
    const partial = mergeAccountFeedSheets([
        feedPage({ needLogin: true }),
        feedPage({ itemType: "sheet", items: [{ platform: "kg", id: "1", title: "单" }] }),
    ]);
    assert.equal(partial.status, "ready");
});

test("15. accountCardCacheKey：带已登录平台 + 筛选平台两个维度，且顺序无关", () => {
    assert.equal(accountCardCacheKey("personalFm", ["wy", "tx"]), "personalFm|tx,wy|all");
    assert.equal(accountCardCacheKey("personalFm", ["tx", "wy"]), "personalFm|tx,wy|all");
    assert.notEqual(
        accountCardCacheKey("personalFm", ["wy"]),
        accountCardCacheKey("personalFm", ["wy", "kg"]),
    );
    assert.equal(accountCardCacheKey("userAlbums"), "userAlbums|none|all");
});

// ---------------------------------------------------------------------------
// 平台筛选（2026-11 用户需求：猜你喜欢上方一排平台图标，选中后四区只看那一家）
// ---------------------------------------------------------------------------

test("16. accountCardCacheKey：筛选平台隔离（all / wy / tx 互不命中）", () => {
    const loggedIn = ["wy", "tx"];
    const all = accountCardCacheKey("guessYouLike", loggedIn, "all");
    const wy = accountCardCacheKey("guessYouLike", loggedIn, "wy");
    const tx = accountCardCacheKey("guessYouLike", loggedIn, "tx");
    assert.notEqual(all, wy, "「全部」的轮转合并结果不能顶替单平台结果");
    assert.notEqual(wy, tx);
    assert.equal(
        wy,
        accountCardCacheKey("guessYouLike", ["tx", "wy"], "wy"),
        "登录顺序不影响命中",
    );
    assert.notEqual(
        accountCardCacheKey("guessYouLike", ["wy"], "wy"),
        accountCardCacheKey("userPlaylists", ["wy"], "wy"),
        "不同区块仍然独立缓存",
    );
});

test("17. normalizeAccountCardPlatform：非法值一律回落到 all", () => {
    assert.equal(normalizeAccountCardPlatform("wy"), "wy");
    assert.equal(normalizeAccountCardPlatform(" TX "), "tx", "大小写 / 空白都要容错");
    assert.equal(normalizeAccountCardPlatform("kg"), "kg");
    assert.equal(normalizeAccountCardPlatform("qq"), "all", "下游不认识的平台会查成空列表");
    assert.equal(normalizeAccountCardPlatform("all"), "all");
    assert.equal(normalizeAccountCardPlatform(""), "all");
    assert.equal(normalizeAccountCardPlatform(undefined), "all");
    assert.equal(normalizeAccountCardPlatform(null), "all");
    assert.equal(normalizeAccountCardPlatform(1), "all");
});

test("18. 请求组装：platform 非 all 时必须透传，all 时不能带该字段", () => {
    // featured 会注入日种子；传固定 dayIndex 让断言可复现
    const allFeed = buildAccountFeedRequest("featured", "all", ACCOUNT_CARD_LIMIT, 42);
    assert.deepEqual(allFeed, { kind: "featured", limit: ACCOUNT_CARD_LIMIT, dayIndex: 42 });
    assert.equal(
        "platform" in allFeed,
        false,
        "传 undefined 才算「全部已登录平台」，带 platform 字段会被当成只取某家",
    );
    assert.deepEqual(buildAccountFeedRequest("radio", "wy"), {
        kind: "radio",
        limit: ACCOUNT_CARD_LIMIT,
        platform: "wy",
    });
    assert.equal(buildAccountFeedRequest("liked", "kg").platform, "kg");

    const allAlbums = buildAccountAlbumRequest("all");
    assert.deepEqual(allAlbums, { limit: ACCOUNT_CARD_LIMIT });
    assert.equal("platform" in allAlbums, false);
    assert.deepEqual(buildAccountAlbumRequest("kg", 5), { limit: 5, platform: "kg" });
});

test("18c. 推荐请求注入日种子、缓存 key 带日期（同日稳定 / 跨天不同，其它区块不受影响）", () => {
    // 日种子只注入 featured，其它分类不注入（避免改变既有语义）
    assert.equal(buildAccountFeedRequest("featured", "wy", ACCOUNT_CARD_LIMIT, 100).dayIndex, 100);
    assert.equal("dayIndex" in buildAccountFeedRequest("liked", "wy"), false);
    assert.equal("dayIndex" in buildAccountFeedRequest("radio", "wy"), false);
    assert.equal("dayIndex" in buildAccountFeedRequest("playlists", "wy"), false);

    const loggedIn = ["wy", "tx"];
    // 「推荐」的缓存 key：同一天两次相同、相邻两天不同
    const d100 = accountCardCacheKey("guessYouLike", loggedIn, "wy", 100);
    const d100Again = accountCardCacheKey("guessYouLike", loggedIn, "wy", 100);
    const d101 = accountCardCacheKey("guessYouLike", loggedIn, "wy", 101);
    assert.equal(d100, d100Again, "同一天「推荐」缓存 key 必须一致");
    assert.notEqual(d100, d101, "跨天「推荐」缓存 key 必须不同（不命中昨日缓存）");

    // 其它区块不带 day 维度：即使传了的 day 值不同也一致，且与历史 key 逐字相同
    assert.equal(
        accountCardCacheKey("userPlaylists", loggedIn, "wy"),
        "userPlaylists|tx,wy|wy",
        "非推荐区块 key 与改造前逐字一致",
    );
    assert.equal(
        accountCardCacheKey("userPlaylists", loggedIn, "wy", 100),
        "userPlaylists|tx,wy|wy",
        "非推荐区块忽略 dayIndex，不会因日期抖动而丢缓存",
    );
});

test("18b. resolveAccountCardPlatform：UI 去掉「全部」后的落值规则", () => {
    assert.equal(
        pickDefaultAccountCardPlatform(["tx", "wy"]),
        "tx",
        "默认值 = 第一个已登录平台（顺序由 getLoggedInAccountPlatforms 固定为 wy→tx→kg）",
    );
    assert.equal(
        pickDefaultAccountCardPlatform([]),
        "all",
        "一家都没登录时只剩 all：此时筛选器不渲染，四区走登录引导",
    );

    assert.equal(
        resolveAccountCardPlatform("all", ["wy", "tx"]),
        "wy",
        "旧 localStorage 里的「全部」必须落到第一个已登录平台，不能留在没有图标可亮的 all",
    );
    assert.equal(
        resolveAccountCardPlatform("wy", ["wy", "tx"]),
        "wy",
        "上次选的平台还在线 → 用户的记忆优先，不许被默认值顶掉",
    );
    assert.equal(
        resolveAccountCardPlatform("wy", ["tx", "kg"]),
        "tx",
        "上次选的平台已退出登录 → 落到第一个已登录平台，否则四区永远是空的",
    );
    assert.equal(
        resolveAccountCardPlatform("tx", []),
        "all",
        "全登出时没有可选项，只能回 all（筛选器不渲染）",
    );
});

test("19. 刷新冷却：60 秒内跳过请求，到点才放开", () => {
    // 时间戳 0 = 从未手动刷新（复位用；now 显然已远超 60 秒）
    markAccountRefreshDone(0);
    assert.equal(shouldSkipAccountRefresh(ACCOUNT_REFRESH_COOLDOWN_MS + 1), false);

    const refreshedAt = 1_000_000;
    markAccountRefreshDone(refreshedAt);
    assert.equal(shouldSkipAccountRefresh(refreshedAt), true, "刚刷新完立刻再点必须被拦");
    assert.equal(computeAccountRefreshCooldown(refreshedAt), 60);
    assert.equal(computeAccountRefreshCooldown(refreshedAt + 500), 60, "不足 1 秒要向上取整");
    assert.equal(computeAccountRefreshCooldown(refreshedAt + 30_000), 30);
    assert.equal(computeAccountRefreshCooldown(refreshedAt + 59_999), 1);
    assert.equal(
        shouldSkipAccountRefresh(refreshedAt + ACCOUNT_REFRESH_COOLDOWN_MS),
        false,
        "到点即放开（半开区间，与 isCacheFresh 同口径）",
    );
    assert.equal(computeAccountRefreshCooldown(refreshedAt + 120_000), 0);
    assert.equal(
        shouldSkipAccountRefresh(refreshedAt - 1_000),
        true,
        "系统时间往回调也不能放开，宁可多等一轮也别撞风控",
    );

    markAccountRefreshDone(0); // 收尾复位，别影响其它用例
});

test("20. toAccountAlbumItem：platform 必须保留（角标与路由都读它）", () => {
    const album = toAccountAlbumItem({
        platform: "wy",
        feedPlatform: "wy",
        id: "32311",
        title: "范特西",
        artwork: "https://example.com/a.jpg",
        artist: "周杰伦",
        publishDate: "2001-09-14",
        songCount: 10,
    });
    assert.equal(album?.platform, "wy", "丢了 platform，卡片角标和 /main/album/:platform/:id 都会坏");
    assert.equal(album?.id, "32311");
    assert.equal(album?.title, "范特西");
    assert.equal(album?.artwork, "https://example.com/a.jpg");
    assert.equal(album?.artist, "周杰伦");
    assert.equal(album?.publishDate, "2001-09-14");
    assert.equal(album?.songCount, 10);

    assert.equal(
        toAccountAlbumItem({ feedPlatform: "kg", id: "x1", title: "t" })?.platform,
        "kg",
        "platform 缺失时用 feedPlatform 兜底",
    );
    assert.equal(toAccountAlbumItem({ platform: "wy", title: "无 id" }), null, "没 id 点不进去");
    assert.equal(toAccountAlbumItem({ id: "no-platform" }), null, "平台未知的专辑直接跳过");
    assert.equal(toAccountAlbumItem(null), null);
    assert.equal(toAccountAlbumItem(undefined), null);
});

// ---------------------------------------------------------------------------
// 主进程刷新闸门（MD 与 F 共用一份 60 秒计时）
// ---------------------------------------------------------------------------

/** 造一个主进程闸门桥 */
function makeBridge(result: unknown): IMainRefreshBridge {
    return {
        manual: async () => result as Awaited<ReturnType<IMainRefreshBridge["manual"]>>,
    };
}

test("21. 主进程说 throttled：不取数、不清缓存、不打点（一个请求都不发）", async () => {
    let loads = 0;
    let resets = 0;
    let marks = 0;

    const outcome = await performManualRefresh({
        load: async () => {
            loads += 1;
        },
        reset: () => {
            resets += 1;
        },
        mark: () => {
            marks += 1;
        },
        gate: async () => ({ allowed: false, retryAfterMs: 42_000, source: "main" }),
    });

    assert.equal(outcome.refreshed, false);
    assert.equal(outcome.retryAfterMs, 42_000, "要把主进程的剩余时间原样交给 UI 倒计时");
    assert.equal(loads, 0, "被节流时不能调取数（loadAccountCards）");
    assert.equal(resets, 0, "被节流时连缓存都不能清，否则用户会看到「刷了个寂寞」的骨架屏");
    assert.equal(marks, 0, "没刷新成功就不能打点，否则倒计时会被自己推到下一分钟");
});

test("22. 闸门放行：清缓存 → 取数 → 打点，顺序与次数都对", async () => {
    const order: string[] = [];

    const outcome = await performManualRefresh({
        load: async () => {
            order.push("load");
        },
        reset: () => {
            order.push("reset");
        },
        mark: () => {
            order.push("mark");
        },
        gate: async () => {
            order.push("gate");
            return { allowed: true, retryAfterMs: 0, source: "main" };
        },
    });

    assert.equal(outcome.refreshed, true);
    assert.deepEqual(
        order,
        ["gate", "reset", "load", "mark"],
        "必须先问闸门再动缓存，否则被节流时缓存已经被清了",
    );
});

test("23. resolveManualRefreshGate：主进程权威 / 桥缺失或抛错回落本地", async () => {
    markAccountRefreshDone(0); // 复位：本地「从未刷新」= 放行

    // 1) 主进程明确说节流 → 拦，并带上剩余毫秒
    assert.deepEqual(
        await resolveManualRefreshGate(1_000_000, () =>
            makeBridge({ ok: false, throttled: true, retryAfterMs: 30_000 }),
        ),
        { allowed: false, retryAfterMs: 30_000, source: "main" },
    );

    // 2) 主进程放行 → 即使本地还在冷却也要放行（本地只是 UI 倒计时）
    markAccountRefreshDone(1_000_000);
    assert.equal(shouldSkipAccountRefresh(1_000_000), true);
    assert.deepEqual(
        await resolveManualRefreshGate(1_000_000, () => makeBridge({ ok: true })),
        { allowed: true, retryAfterMs: 0, source: "main" },
        "两者冲突时以主进程为准",
    );

    // 3) 桥缺失 → 回落本地 60 秒判定（同一个 now 下本地还在冷却 → 拦）
    const fallback = await resolveManualRefreshGate(1_000_000, () => undefined);
    assert.equal(fallback.allowed, false);
    assert.equal(fallback.source, "local");
    assert.equal(fallback.retryAfterMs, 60_000, "本地兜底要给出剩余时间");

    // 4) 桥抛错 → 吞掉并继续（刷新不能因为节流查询失败而不可用）
    markAccountRefreshDone(0);
    const afterThrow = await resolveManualRefreshGate(1_000_000, () => ({
        manual: async () => {
            throw new Error("IPC 挂了");
        },
    }));
    assert.equal(afterThrow.allowed, true, "节流查询失败必须放行");
    assert.equal(afterThrow.source, "local");

    // 5) `retryAfterMs` 脏值（NaN / 负数 / 缺失）→ 0，不能算出 NaN 秒
    const dirty = await resolveManualRefreshGate(1_000_000, () =>
        makeBridge({ throttled: true, retryAfterMs: "abc" }),
    );
    assert.equal(dirty.allowed, false);
    assert.equal(dirty.retryAfterMs, 0);

    markAccountRefreshDone(0); // 收尾复位
});

test("24. retryAfterMs（毫秒）→ cooldownLeft（秒）：必须 ceil，且夹在 0~60", () => {
    assert.equal(cooldownSecondsFromRetryAfter(42_000), 42, "42000ms 要显示 42 秒，不是 42000");
    assert.equal(cooldownSecondsFromRetryAfter(1), 1, "还剩 1ms 也要显示 1（否则「0 秒却能拦住」）");
    assert.equal(cooldownSecondsFromRetryAfter(0), 0);
    assert.equal(cooldownSecondsFromRetryAfter(999), 1);
    assert.equal(cooldownSecondsFromRetryAfter(60_000), 60);
    assert.equal(
        cooldownSecondsFromRetryAfter(120_000),
        ACCOUNT_REFRESH_COOLDOWN_MS / 1000,
        "超过本地常量时夹住，避免 UI 出现 120 秒这种和主进程不符的文案",
    );
    assert.equal(cooldownSecondsFromRetryAfter(-5_000), 0, "负数归 0，不能变成负倒计时");
    assert.equal(cooldownSecondsFromRetryAfter(Number.NaN), 0, "NaN 归 0，不能显示「NaN 秒」");
});

test("25. 桥抛错时刷新照常继续（节流查询失败不能把按钮锁死）", async () => {
    markAccountRefreshDone(0); // 本地兜底：从未刷新 = 放行
    let loads = 0;

    const outcome = await performManualRefresh({
        load: async () => {
            loads += 1;
        },
        reset: () => undefined,
        mark: () => undefined,
        // 这里用的是**真实**闸门函数，只把桥换成会抛错的那个
        gate: () =>
            resolveManualRefreshGate(1_000_000, () => ({
                manual: async () => {
                    throw new Error("IPC down");
                },
            })),
    });

    assert.equal(outcome.refreshed, true, "桥挂了也必须能刷新");
    assert.equal(loads, 1);

    markAccountRefreshDone(0);
});

// ------------------------------------------------ 未登录 ≠ 读取失败（2026-12 真机 bug）
// 现象：5 平台全登录，切到汽水时先闪一下收藏歌单、不到 1 秒变成「登录后显示」。
// 修法核心之一：已登录平台的 needLogin 必须降级成 error，绝不导流去登录。

test("26. demoteNeedLoginToError：已登录平台的 needLogin → error（不再导流去登录）", () => {
    const section = { status: "needLogin" as const, items: [] as { id: string }[] };
    assert.equal(demoteNeedLoginToError(section, true).status, "error");
    // 没登录时保持 needLogin（用户确实该去登录）
    assert.equal(demoteNeedLoginToError(section, false).status, "needLogin");
});

test("27. demoteNeedLoginToError：非 needLogin 状态一律原样返回", () => {
    const statuses = ["ready", "error", "hidden", "loading"] as const;
    for (const status of statuses) {
        const section = {
            status,
            items: status === "ready" ? [{ id: "x" }] : ([] as { id: string }[]),
        };
        const out = demoteNeedLoginToError(section, true);
        assert.equal(out.status, status, `${status} 不应被改动`);
        assert.equal(out, section, "非 needLogin 时返回同一引用（零分配）");
    }
});

test("28. preferLastGoodSection：失败不击穿已展示的内容（保住上一份好数据）", () => {
    const lastGood = { items: [{ id: "a" }, { id: "b" }] };
    // 本次是 needLogin（上游抖动误报）→ 保住上一份好数据
    const keptFromNeedLogin = preferLastGoodSection({ status: "needLogin", items: [] }, lastGood);
    assert.equal(keptFromNeedLogin.status, "ready");
    assert.equal(keptFromNeedLogin.items.length, 2);
    // 本次是 error → 同样保住
    const keptFromError = preferLastGoodSection({ status: "error", items: [] }, lastGood);
    assert.equal(keptFromError.status, "ready");
    // 本次是 hidden（失败静默）→ 保住
    const keptFromHidden = preferLastGoodSection({ status: "hidden", items: [] }, lastGood);
    assert.equal(keptFromHidden.status, "ready");
});

test("29. preferLastGoodSection：ready 直接采用最新，空/无历史时不被保底", () => {
    const freshReady = { status: "ready" as const, items: [{ id: "new" }] };
    const out = preferLastGoodSection(freshReady, { items: [{ id: "old" }] });
    assert.equal(out, freshReady, "有新数据就用新数据，不回落旧缓存");

    // 没有历史好数据 → 该 error 就是 error（真失败要能看见）
    assert.equal(preferLastGoodSection({ status: "error", items: [] }, undefined).status, "error");
    assert.equal(preferLastGoodSection({ status: "needLogin", items: [] }, { items: [] }).status, "needLogin");
    // loading 永远不覆盖
    assert.equal(preferLastGoodSection({ status: "loading", items: [] }, { items: [{ id: "old" }] }).status, "loading");
});

test("30. 汽水切平台时序：先 ready 后一次误报 needLogin，最终仍是 ready（不闪退）", () => {
    const lastGood = { items: [{ id: "qishui-sheet-1" }] };
    // 第一次成功（写缓存后展示）
    const first = preferLastGoodSection({ status: "ready", items: [{ id: "qishui-sheet-1" }] }, lastGood);
    assert.equal(first.status, "ready");
    // 第二次请求返回 needLogin（user_playlists 短暂 auth-required）
    // 已登录 → 先降级 error，再被 lastGood 保底成 ready
    const demoted = demoteNeedLoginToError({ status: "needLogin", items: [] }, true);
    assert.equal(demoted.status, "error");
    const kept = preferLastGoodSection(demoted, lastGood);
    assert.equal(kept.status, "ready", "最终不能从「有卡片」变成登录提示/读取失败");
    assert.equal(kept.items.length, 1);
});

// ------------------------------------------------ 登录态检测回流（A+B 需求 1）
// 背景：已登录平台被上游误报 needLogin（auth-required 抖动）时，不能当成真未登录。
// A. loadAccountCards 应触发一次**强制**登录态校验，并最终把区块降级成 error（真失败）。
// B. 「重试 / 重新登录」路径用的 force 校验必须能绕过 30 秒节流（否则用户点了没反应）。

/** 给测试注入一个只带必要方法的假 window 桥，返回还原函数 */
function installFakePlatformBridges(options: {
    accounts: Array<{ platform: string; status: string }>;
    checkLogin: (platform: string) => void;
    feedNeedLogin?: boolean;
}): () => void {
    const fakeWindow = {
        "@shared/platform-auth": {
            getAccounts: async () => options.accounts,
            checkLogin: async (platform: string) => {
                options.checkLogin(platform);
                return { platform, status: "loggedIn" };
            },
        },
        "@shared/platform-adapter": {
            getAccountFeed: async () => ({
                available: false,
                needLogin: options.feedNeedLogin === true,
                itemType: "song",
                items: [] as unknown[],
                hasMore: false,
            }),
            getAccountAlbums: async () => ({
                available: false,
                needLogin: options.feedNeedLogin === true,
                items: [] as unknown[],
            }),
        },
    };
    (globalThis as unknown as { window?: unknown }).window = fakeWindow;
    return () => {
        delete (globalThis as unknown as { window?: unknown }).window;
    };
}

test("31. 已登录却 needLogin → loadAccountCards 触发一次强制登录校验并降级为 error", async () => {
    // 纯判定边界：已登录 + needLogin 才回流；未登录 / all / 非 needLogin 都不回流
    assert.equal(needsForcedLoginReverify([{ status: "needLogin", items: [] }], "wy", ["wy"]), true);
    assert.equal(
        needsForcedLoginReverify([{ status: "needLogin", items: [] }], "wy", []),
        false,
        "平台未登录时 needLogin 是真的，不该回流",
    );
    assert.equal(needsForcedLoginReverify([{ status: "needLogin", items: [] }], "all", ["wy"]), false);
    assert.equal(needsForcedLoginReverify([{ status: "ready", items: [] }], "wy", ["wy"]), false);

    const checkLoginCalls: string[] = [];
    const restore = installFakePlatformBridges({
        accounts: [{ platform: "wy", status: "loggedIn" }],
        checkLogin: (platform) => checkLoginCalls.push(platform),
        feedNeedLogin: true,
    });
    try {
        clearAccountCardsCache();
        const state = await loadAccountCards({ platform: "wy", force: true });
        assert.equal(
            state.guessYouLike.status,
            "error",
            "已登录却 needLogin 必须降级成「读取失败」，不能显示登录引导",
        );
        assert.equal(state.userPlaylists.status, "error");
        assert.ok(
            checkLoginCalls.includes("wy"),
            "已登录平台被误报未登录时，必须触发一次强制登录态校验",
        );
    } finally {
        clearAccountCardsCache();
        restore();
    }
});

test("32. 重试路径：force 校验绕过 30 秒节流，即便刚校验过也会再次触发", async () => {
    const checkLoginCalls: string[] = [];
    const restore = installFakePlatformBridges({
        accounts: [{ platform: "tx", status: "loggedIn" }],
        checkLogin: (platform) => checkLoginCalls.push(platform),
    });
    try {
        // 先来一次普通校验（记录该平台最近校验时间）
        verifyAccountPlatformLogin("tx", ["tx"]);
        // 让 fire-and-forget 的 finally 清掉「在途」标记
        await new Promise((resolve) => setTimeout(resolve, 0));
        // 30 秒内的普通校验应被节流
        assert.equal(
            shouldCheckAccountLogin("tx", Date.now(), 30_000, false),
            false,
            "普通校验在 30 秒内应被节流",
        );
        assert.equal(checkLoginCalls.filter((p) => p === "tx").length, 1, "第一次普通校验只发一次");
        // force（retry 用）应绕过 30 秒节流，再校验一次
        verifyAccountPlatformLogin("tx", ["tx"], { force: true });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(
            checkLoginCalls.filter((p) => p === "tx").length,
            2,
            "force 校验必须绕过节流再次触发（重试按钮不能被 30 秒节流挡住）",
        );
    } finally {
        restore();
    }
});

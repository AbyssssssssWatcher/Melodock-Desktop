/**
 * @file 「收藏 / 订阅」落点编排单测（`saveSongsAsLocalSheet` / `saveSongsAsSubscribedSheet`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/save-as.test.ts`
 *
 * ## 为什么这组测试要存在
 * 「收藏」落点是三步写库（`addSheet → updateSheet → replaceSheetMusicList`）：
 * - 顺序错了会留下没有封面/简介的空壳歌单，或者元信息被后续写入覆盖；
 * - `addSheet` 静默失败（真实实现 `catch {}` 后返回 `undefined`）时若不拦，
 *   后面两步会拿 `undefined` 当 id 去写，报出莫名其妙的 Dexie 错误。
 *
 * 这里用注入桩验证**调用顺序**与**返回值**，不碰真实 Dexie
 * （`backend/index.ts` 依赖 `window`，Node 里加载不了，见 `aggregate-hydrate.test.ts` 的说明）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildDatedSheetTitle,
    buildFeedSourceListId,
    buildToplistSourceListId,
    buildToplistSourceUrl,
    fetchToplistSongs,
    normalizeToplistSubscribePlatform,
    saveDatedSnapshotAsLocalSheet,
    saveSongsAsLocalSheet,
    saveSongsAsSubscribedSheet,
    TOPLIST_SOURCE_URL_PREFIX,
    type IFetchToplistSongsDeps,
    type ISaveAsApi,
} from "../save-as";
import { localPluginName } from "@/common/constant";

/** 造一首最小曲目 */
function song(id: string): IMusic.IMusicItem {
    return {
        platform: "wy",
        id,
        title: `歌 ${id}`,
        artist: "歌手",
        album: "专辑",
        duration: 100,
    } as IMusic.IMusicItem;
}

/** 调用记录 */
interface ICalls {
    order: string[];
    updatePayload: Record<string, unknown> | null;
    replaceList: IMusic.IMusicItem[] | null;
    upsertPayload: Record<string, unknown> | null;
}

/**
 * 造一份记录调用顺序的假 API。
 *
 * @param options.addSheetId `addSheet` 的返回值（`null` 模拟"新建失败"）
 * @param options.upsertCreated `upsertSubscribedSheet` 返回的 `created`
 * @param options.existingSheets `getAllSheets` 返回的已有歌单（测同日复用用）
 * @returns API 桩与调用记录
 */
function createStubApi(
    options: {
        addSheetId?: string | null;
        upsertCreated?: boolean;
        existingSheets?: IMusic.IDBMusicSheetItem[];
    } = {},
) {
    const calls: ICalls = {
        order: [],
        updatePayload: null,
        replaceList: null,
        upsertPayload: null,
    };
    const addSheetId = options.addSheetId === undefined ? "new-sheet-id" : options.addSheetId;

    const api = {
        getAllSheets: (): IMusic.IDBMusicSheetItem[] => {
            calls.order.push("getAllSheets");
            return options.existingSheets ?? [];
        },
        addSheet: async (sheetName: string): Promise<IMusic.IMusicSheetItem | undefined> => {
            calls.order.push(`addSheet:${sheetName}`);
            return addSheetId ? ({ id: addSheetId } as IMusic.IMusicSheetItem) : undefined;
        },
        updateSheet: async (
            _sheetId: string,
            newData: Partial<IMusic.IMusicSheetItem>,
        ): Promise<void> => {
            calls.order.push("updateSheet");
            calls.updatePayload = newData as Record<string, unknown>;
            return undefined;
        },
        replaceSheetMusicList: async (
            _sheetId: string,
            list: IMusic.IMusicItem[],
        ): Promise<{ ok: boolean; reason: string }> => {
            calls.order.push("replaceSheetMusicList");
            calls.replaceList = list;
            return { ok: true, reason: "ok" };
        },
        upsertSubscribedSheet: async (input: Record<string, unknown>) => {
            calls.order.push("upsertSubscribedSheet");
            calls.upsertPayload = input;
            return {
                sheetId: "subscribed-sheet-id",
                created: options.upsertCreated ?? true,
            };
        },
    } as unknown as ISaveAsApi;

    return { api, calls };
}

test("saveSongsAsLocalSheet：严格按 addSheet → updateSheet → replaceSheetMusicList 顺序执行", async () => {
    const { api, calls } = createStubApi();
    const sheetId = await saveSongsAsLocalSheet(
        {
            title: "每日推荐",
            cover: "cover.jpg",
            description: "来自 feed",
            songs: [song("1"), song("2")],
        },
        api,
    );

    assert.equal(sheetId, "new-sheet-id");
    assert.deepEqual(calls.order, [
        "addSheet:每日推荐",
        "updateSheet",
        "replaceSheetMusicList",
    ]);
});

test("saveSongsAsLocalSheet：封面与简介补写到新歌单，曲目按传入顺序写入", async () => {
    const { api, calls } = createStubApi();
    await saveSongsAsLocalSheet(
        {
            title: "热歌速递",
            cover: "hot.jpg",
            description: "wy,tx",
            songs: [song("b"), song("a")],
        },
        api,
    );

    assert.deepEqual(calls.updatePayload, {
        artwork: "hot.jpg",
        description: "wy,tx",
    });
    assert.deepEqual(
        calls.replaceList?.map((item) => item.id),
        ["b", "a"],
    );
});

test("saveSongsAsLocalSheet：写入的曲目是副本，后续改动原数组不会污染歌单", async () => {
    const { api, calls } = createStubApi();
    const songs = [song("1"), song("2")];
    await saveSongsAsLocalSheet({ title: "新歌推荐", songs }, api);

    // 写库收到的是浅拷贝
    assert.notEqual(calls.replaceList, songs);
    songs.push(song("3"));
    assert.equal(calls.replaceList?.length, 2);
});

test("saveSongsAsLocalSheet：addSheet 返回空（新建失败）时抛错且不继续写库", async () => {
    const { api, calls } = createStubApi({ addSheetId: null });
    await assert.rejects(
        () => saveSongsAsLocalSheet({ title: "失败用例", songs: [song("1")] }, api),
        /新建收藏歌单失败/,
    );
    assert.deepEqual(calls.order, ["addSheet:失败用例"]);
});

test("saveSongsAsSubscribedSheet：透传源信息并固定 allowEmpty=false", async () => {
    const { api, calls } = createStubApi({ upsertCreated: false });
    const result = await saveSongsAsSubscribedSheet(
        {
            sourceUrl: "melodock://feed/daily/wy,tx/30",
            sourcePlatform: "wy",
            sourceListId: "daily|wy,tx",
            title: "每日推荐",
            cover: "daily.jpg",
            description: "wy,tx",
            songs: [song("1"), song("2"), song("3")],
        },
        api,
    );

    assert.deepEqual(result, { sheetId: "subscribed-sheet-id", created: false });
    assert.equal(calls.upsertPayload?.sourceUrl, "melodock://feed/daily/wy,tx/30");
    assert.equal(calls.upsertPayload?.sourceListId, "daily|wy,tx");
    assert.equal(calls.upsertPayload?.songCount, 3);
    assert.equal(calls.upsertPayload?.allowEmpty, false);
    assert.equal((calls.upsertPayload?.musicList as IMusic.IMusicItem[]).length, 3);
});

/**************************** 每日推荐快照命名 + 同日复用 ****************
 *
 * 为什么单独测这一组：
 * - 「收藏每日推荐」的标题必须带**本地日期**，否则跨天快照会堆成同名歌单；
 * - 同一天重复点收藏必须**复用同名歌单并整份刷新**，不能越点越多；
 * - 只按 `(title, platform, type)` 精确匹配 —— 订阅 / 聚合 / 我喜欢同名也不该被覆盖。
 */

/** 造一张歌单（默认本地收藏形态） */
function makeSheet(
    id: string,
    title: string,
    overrides: Partial<IMusic.IDBMusicSheetItem> = {},
): IMusic.IDBMusicSheetItem {
    return {
        id,
        title,
        platform: localPluginName,
        type: "local",
        musicList: [],
        ...overrides,
    } as IMusic.IDBMusicSheetItem;
}

test("buildDatedSheetTitle：生成「base(YYYY-MM-DD)」，空日期不留下空括号", () => {
    assert.equal(buildDatedSheetTitle("每日推荐", "2026-12-05"), "每日推荐(2026-12-05)");
    assert.equal(buildDatedSheetTitle("每日推荐", ""), "每日推荐");
    assert.equal(buildDatedSheetTitle("每日推荐", "   "), "每日推荐");
    // base 原样保留（不做 trim 以外的改写），这是纯拼接函数
    assert.equal(buildDatedSheetTitle("前缀", "2026-01-02"), "前缀(2026-01-02)");
});

test("saveDatedSnapshotAsLocalSheet：命中同名本地歌单时复用并整份刷新（不新建）", async () => {
    const existing = makeSheet("daily-1", "每日推荐(2026-12-05)");
    const { api, calls } = createStubApi({ existingSheets: [existing] });

    const result = await saveDatedSnapshotAsLocalSheet(
        {
            title: "每日推荐(2026-12-05)",
            cover: "cover.jpg",
            description: "wy,tx",
            songs: [song("1"), song("2")],
        },
        api,
    );

    assert.deepEqual(result, { id: "daily-1", reused: true });
    assert.deepEqual(
        calls.order,
        ["getAllSheets", "updateSheet", "replaceSheetMusicList"],
        "复用路径不能调 addSheet（否则会多出一张同名歌单）",
    );
    assert.deepEqual(calls.updatePayload, { artwork: "cover.jpg", description: "wy,tx" });
    assert.deepEqual(
        calls.replaceList?.map((item) => item.id),
        ["1", "2"],
        "整份刷新：写库的曲目就是当前快照",
    );
});

test("saveDatedSnapshotAsLocalSheet：未命中时走新建流程并返回 reused=false", async () => {
    const { api, calls } = createStubApi();

    const result = await saveDatedSnapshotAsLocalSheet(
        {
            title: "每日推荐(2026-12-05)",
            cover: "cover.jpg",
            description: "wy",
            songs: [song("1")],
        },
        api,
    );

    assert.deepEqual(result, { id: "new-sheet-id", reused: false });
    assert.deepEqual(calls.order, [
        "getAllSheets",
        "addSheet:每日推荐(2026-12-05)",
        "updateSheet",
        "replaceSheetMusicList",
    ]);
});

test("saveDatedSnapshotAsLocalSheet：同名但不是本地收藏（在线平台 / 订阅类型）不复用", async () => {
    const existingSheets = [
        // 同名但平台是在线平台
        makeSheet("online-1", "每日推荐(2026-12-05)", { platform: "wy", type: "local" }),
        // 同名、本地平台，但类型是订阅
        makeSheet("sub-1", "每日推荐(2026-12-05)", { type: "subscribed" }),
    ];
    const { api, calls } = createStubApi({ existingSheets });

    const result = await saveDatedSnapshotAsLocalSheet(
        { title: "每日推荐(2026-12-05)", songs: [song("9")] },
        api,
    );

    assert.deepEqual(result, { id: "new-sheet-id", reused: false });
    assert.deepEqual(calls.order, [
        "getAllSheets",
        "addSheet:每日推荐(2026-12-05)",
        "updateSheet",
        "replaceSheetMusicList",
    ]);
});

test("saveDatedSnapshotAsLocalSheet：多张同名本地歌单时复用第一张（结果稳定）", async () => {
    const existingSheets = [
        makeSheet("first", "每日推荐(2026-12-05)"),
        makeSheet("second", "每日推荐(2026-12-05)"),
    ];
    const { api, calls } = createStubApi({ existingSheets });

    const result = await saveDatedSnapshotAsLocalSheet(
        { title: "每日推荐(2026-12-05)", songs: [song("1")] },
        api,
    );

    assert.equal(result.id, "first");
    assert.equal(result.reused, true);
    assert.equal(calls.order.includes("addSheet:每日推荐(2026-12-05)"), false);
});

test("buildFeedSourceListId：去重键只到栏目粒度（feed:<kind>）", () => {
    assert.equal(buildFeedSourceListId("new"), "feed:new");
    // 同一栏目永远同一个键：换平台组合、列表变长都不会多建一条订阅歌单
    assert.equal(buildFeedSourceListId("daily"), buildFeedSourceListId("daily"));
    // 跨栏目必须区分开
    assert.notEqual(buildFeedSourceListId("daily"), buildFeedSourceListId("hot"));
});

test("buildFeedSourceListId：不会被平台组合或条数分出第二个键", () => {
    // 换平台组合、列表从 30 涨到 100，键必须还是同一个
    assert.equal(buildFeedSourceListId("hot"), "feed:hot");
    assert.equal(buildFeedSourceListId("hot"), buildFeedSourceListId("hot"));
    // 也不应该和源地址混为一谈（源地址里带平台与条数）
    assert.notEqual(buildFeedSourceListId("hot"), "melodock://feed/hot/wy/100");
});

/**************************** 榜单全量拉取（fetchToplistSongs） ****************
 *
 * 为什么单独测这一组：榜单详情页首屏只有第一页，收藏 / 订阅都要**翻到底再落库**。
 * 翻页逻辑一旦退化（多翻一次 / 少翻一次 / 一页失败就整体抛错），
 * 用户拿到的是「悄悄少了一半歌」的歌单 —— 界面上完全看不出异常。
 */

/** 造一个按页返回的假 loader，并记录每次调用的 page 与 topListItem */
function createPageLoader(
    pages: Array<{ musicList?: IMusic.IMusicItem[]; isEnd?: boolean } | null | Error>,
) {
    const calls: Array<{ topListItem: unknown; page: number }> = [];
    const deps: IFetchToplistSongsDeps = {
        callTopListDetail: async (topListItem, page) => {
            calls.push({ topListItem, page });
            const pageResult = pages[page - 1];
            if (pageResult === undefined) {
                return { musicList: [], isEnd: true };
            }
            if (pageResult instanceof Error) {
                throw pageResult;
            }
            return pageResult;
        },
    };
    return { deps, calls };
}

test("fetchToplistSongs：从 page=1 逐页累加，isEnd 时停止", async () => {
    const { deps, calls } = createPageLoader([
        { musicList: [song("a1"), song("a2")], isEnd: false },
        { musicList: [song("b1")], isEnd: false },
        { musicList: [song("c1")], isEnd: true },
    ]);

    const songs = await fetchToplistSongs({ platform: "wy", id: "3778678" }, deps);

    assert.deepEqual(
        songs.map((item) => item.id),
        ["a1", "a2", "b1", "c1"],
        "多页曲目必须按页顺序累积",
    );
    assert.deepEqual(
        calls.map((call) => call.page),
        [1, 2, 3],
        "必须从 page=1 开始，命中 isEnd 后立刻停（不多翻第 4 页）",
    );
    assert.deepEqual(calls[0].topListItem, { platform: "wy", id: "3778678" });
});

test("fetchToplistSongs：isEnd 提前为 true 时只取一页", async () => {
    const { deps, calls } = createPageLoader([
        { musicList: [song("only")], isEnd: true },
        { musicList: [song("never")], isEnd: false },
    ]);

    const songs = await fetchToplistSongs({ platform: "tx", id: "26" }, deps);

    assert.deepEqual(
        songs.map((item) => item.id),
        ["only"],
    );
    assert.equal(calls.length, 1);
});

test("fetchToplistSongs：某页抛错时返回已拿到的部分（不整体失败）", async () => {
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map((item) => String(item)).join(" "));
    };

    const { deps, calls } = createPageLoader([
        { musicList: [song("p1"), song("p2")], isEnd: false },
        new Error("插件挂了，第 2 页"),
    ]);

    let songs: IMusic.IMusicItem[] = [];
    try {
        songs = await fetchToplistSongs({ platform: "kg", id: "6666" }, deps);
    } finally {
        console.warn = warn;
    }

    assert.deepEqual(
        songs.map((item) => item.id),
        ["p1", "p2"],
        "第 2 页失败不能把第 1 页的成果也丢掉（否则用户点收藏只看到「失败」）",
    );
    assert.equal(calls.length, 2, "失败后立即停止，不再继续翻页");
    assert.match(
        warnings.join("\n"),
        /page=2/,
        "告警必须带 page 号，方便定位是插件哪一页的问题",
    );
});

test("fetchToplistSongs：maxPages 上限生效（插件 isEnd 不可信时别无限翻）", async () => {
    const { deps, calls } = createPageLoader([
        { musicList: [song("1")], isEnd: false },
        { musicList: [song("2")], isEnd: false },
        { musicList: [song("3")], isEnd: false },
        { musicList: [song("4")], isEnd: false },
    ]);

    const songs = await fetchToplistSongs({ platform: "wy", id: "1", maxPages: 2 }, deps);

    assert.equal(songs.length, 2);
    assert.equal(calls.length, 2);
});

test("fetchToplistSongs：空页立即停止（空页再翻只会重复打请求）", async () => {
    const { deps, calls } = createPageLoader([
        { musicList: [song("1")], isEnd: false },
        { musicList: [], isEnd: false },
        { musicList: [song("3")], isEnd: false },
    ]);

    const songs = await fetchToplistSongs({ platform: "kw", id: "9" }, deps);

    assert.deepEqual(
        songs.map((item) => item.id),
        ["1"],
    );
    assert.equal(calls.length, 2, "空页之后不该再翻第三页");
});

test("fetchToplistSongs：缺平台或缺 id 时不发任何请求", async () => {
    const { deps, calls } = createPageLoader([{ musicList: [song("1")], isEnd: true }]);

    assert.deepEqual(await fetchToplistSongs({ platform: "", id: "1" }, deps), []);
    assert.deepEqual(await fetchToplistSongs({ platform: "wy", id: "   " }, deps), []);
    assert.equal(calls.length, 0);
});

test("buildToplistSourceUrl / buildToplistSourceListId：格式与 id 编码", () => {
    assert.equal(buildToplistSourceUrl("wy", "3778678"), `${TOPLIST_SOURCE_URL_PREFIX}wy/3778678`);
    // id 里带 `/` 必须编码，否则解析侧会被切成三段
    assert.equal(buildToplistSourceUrl("tx", "a/b"), `${TOPLIST_SOURCE_URL_PREFIX}tx/a%2Fb`);
    // 去重键带上平台：网易云和 QQ 的榜单 id 可能撞号
    assert.equal(buildToplistSourceListId("wy", "3778678"), "toplist:wy:3778678");
    assert.notEqual(
        buildToplistSourceListId("wy", "3778678"),
        buildToplistSourceListId("tx", "3778678"),
    );
});

test("normalizeToplistSubscribePlatform：白名单内原样返回，白名单外退化成 wy", () => {
    assert.equal(normalizeToplistSubscribePlatform("wy"), "wy");
    assert.equal(normalizeToplistSubscribePlatform("qishui"), "qishui");
    assert.equal(normalizeToplistSubscribePlatform("kg"), "kg");

    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map((item) => String(item)).join(" "));
    };
    try {
        assert.equal(normalizeToplistSubscribePlatform("unknown-platform"), "wy");
        assert.equal(normalizeToplistSubscribePlatform(""), "wy");
    } finally {
        console.warn = warn;
    }
    assert.equal(warnings.length, 2, "退化必须有告警，否则线上查不出「平台标签怎么变成网易云了」");
});

/**
 * @file 歌单广场（分类标签 + 按分类取歌单）四平台单测
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/sheet-square.test.ts`
 *
 * 约定：
 * 1. **全离线**，`request` 注入桩，不打真实网络；
 * 2. 断言的是**契约口径**（字段映射 / 分页换算 / hasMore 判据 / 失败回空），
 *    而不是响应原文 —— 接口字段一变，这里就该红。
 *
 * 真实接口探测结论（本适配器亲自 curl 过，写在这里方便对照）：
 * | 平台 | 分类 | 每页 | hasMore 判据 |
 * | --- | --- | --- | --- |
 * | wy | 5 组 70 标签（+1 组「全部」） | 默认 50，上限 100 | `offset + 本页条数 < total` |
 * | tx | 6 组 65 标签 | 默认 30，硬顶 60 | `sin + 本页条数 < sum` |
 * | kw | 8 组（1 组空 → 7 组）85 标签 | 默认 50，上限 200 | `page * limit < total` |
 * | kg | 无真实分类 → 1 组伪标签 | 固定 30 | `has_next && page < 20` |
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createWyAdapter, WY_SQUARE_MAX_PAGE_SIZE } from "../wy";
import { createTxAdapter, TX_SQUARE_MAX_PAGE_SIZE, TX_SQUARE_SORT_ID } from "../tx";
import { createKwAdapter, KW_SQUARE_EMPTY_PRONE_GROUP_ID } from "../kw";
import { createKgAdapter, KG_SQUARE_MAX_PAGES, KG_SQUARE_PAGE_SIZE } from "../kg";
import type { AdapterRequest, IAdapterRequestOptions, IAdapterResponse } from "../../types";

/** 造一条成功响应（数据已解析成对象） */
function ok(data: unknown): IAdapterResponse<unknown> {
    return { data, status: 200, url: "", rawText: "", verdict: "ok", elapsedMs: 1 };
}

/**
 * 造一条成功响应：`data` 是已解析对象，`rawText` 同时给出文本形态。
 *
 * 这是 `parse: "json"` 的真实形态（`platform-http` 先按 charset 把 GBK 字节解成文本，
 * 再 `JSON.parse`）。tx 的歌单广场接口当初踩过的坑就是「用 `parse: "text"` →
 * payload 是字符串 → verdict 恒为 unknown → 每次都走 catch 返回空」，所以这里刻意
 * 让 fake 与真实路径同形。
 */
function okJson(payload: unknown): IAdapterResponse<unknown> {
    const text = JSON.stringify(payload);
    return { data: payload, url: "", status: 200, rawText: text, verdict: "ok", elapsedMs: 1 };
}

/** 造请求桩：按 `match` 命中第一条，记录全部调用 */
function createRequest(
    handlers: Array<{
        match: (options: IAdapterRequestOptions) => boolean;
        handle: (options: IAdapterRequestOptions) => IAdapterResponse<unknown>;
    }>,
) {
    const calls: IAdapterRequestOptions[] = [];
    const request: AdapterRequest = async (options) => {
        calls.push(options);
        const handler = handlers.find((item) => item.match(options));
        if (!handler) {
            throw new Error(`未覆盖的请求：${options.url}`);
        }
        return handler.handle(options);
    };
    return { request, calls };
}

/** wy 的一个假歌单 */
function wyPlaylist(index: number, overrides: Record<string, unknown> = {}) {
    return {
        id: 1000 + index,
        name: `歌单 ${index}`,
        coverImgUrl: `http://p1.music.126.net/abc${index}.jpg?imageView=1`,
        description: `描述 ${index}`,
        trackCount: 20 + index,
        playCount: 300 + index,
        creator: { nickname: `作者 ${index}` },
        ...overrides,
    };
}

/* ------------------------------- wy ------------------------------- */

test("wy-1. 分类：首组「全部」+ 按 categories 分 5 组，tag.id 是中文名", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/api/playlist/catalogue"),
            handle: () =>
                ok({
                    code: 200,
                    categories: { "0": "语种", "1": "风格", "2": "场景", "3": "情感", "4": "主题" },
                    all: { name: "全部歌单", resourceCount: 1000, category: 4 },
                    sub: [
                        { name: "华语", category: 0 },
                        { name: "欧美", category: 0 },
                        { name: "流行", category: 1 },
                        { name: "摇滚", category: 1 },
                        { name: "清晨", category: 2 },
                        { name: "怀旧", category: 3 },
                        { name: "综艺", category: 4 },
                    ],
                }),
        },
    ]);
    const groups = await createWyAdapter({ request }).getSheetTags!();

    assert.equal(groups.length, 6, "1 组「全部」+ 5 个真实分类");
    assert.equal(groups[0].id, "all");
    assert.deepEqual(groups[0].tags, [{ id: "全部", name: "全部" }], "全部组的 id 必须是中文「全部」");

    // 组顺序按 categories 的 key 升序
    assert.deepEqual(
        groups.slice(1).map((group) => group.name),
        ["语种", "风格", "场景", "情感", "主题"],
    );
    // tag.id = 中文名（列表接口的 cat 参数要名字，不是数字）
    assert.deepEqual(groups[1].tags, [
        { id: "华语", name: "华语" },
        { id: "欧美", name: "欧美" },
    ]);
    assert.deepEqual(groups[2].tags.map((tag) => tag.id), ["流行", "摇滚"]);
    assert.equal(groups[5].tags[0].id, "综艺");
    console.log("  \u2713 [wy-1] 分类 — 6 组、tag.id=中文名");
});

test("wy-2. 列表字段映射：封面去 query 拼 param=300y300、脏数值给 undefined", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/api/playlist/list"),
            handle: () =>
                ok({
                    code: 200,
                    total: 690,
                    more: true,
                    playlists: [
                        wyPlaylist(1),
                        // 脏值防御：trackCount 不是数字 → songCount 必须是 undefined，不是 NaN/0
                        wyPlaylist(2, { trackCount: "abc", playCount: null, creator: null }),
                        // 没有 id 的条目要被剔除
                        { name: "没有 id" },
                    ],
                }),
        },
    ]);
    const page = await createWyAdapter({ request }).getSheetSquare!({ tagId: "全部", page: 1 });

    assert.equal(page.sheets.length, 2, "缺 id 的条目必须剔除");
    const first = page.sheets[0];
    assert.equal(first.platform, "wy");
    assert.equal(first.id, "1001");
    assert.equal(first.title, "歌单 1");
    // 原 query 已丢弃，且 https 化
    assert.equal(first.artwork, "https://p1.music.126.net/abc1.jpg?param=300y300");
    assert.equal(first.songCount, 21);
    assert.equal(first.playCount, 301);
    assert.equal(first.creator, "作者 1");
    assert.equal(first.description, "描述 1");

    const dirty = page.sheets[1];
    assert.equal(dirty.songCount, undefined, "脏 trackCount 必须给 undefined");
    assert.equal(dirty.playCount, undefined, "null playCount 必须给 undefined");
    assert.equal(dirty.creator, undefined);
    assert.equal(page.total, 690);
    assert.equal(page.hasMore, true);
    console.log("  \u2713 [wy-2] 映射 — 封面 param=300y300、脏值 undefined");
});

test("wy-3. 分页换算：page=3&limit=50 → offset=100，hasMore 由 total 算", async () => {
    const pages: Array<{ total?: number; count: number }> = [
        { total: 160, count: 50 },
        { total: 150, count: 50 },
    ];
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("/api/playlist/list"),
            handle: () => {
                const current = pages.shift() ?? { total: 0, count: 0 };
                return ok({
                    code: 200,
                    total: current.total,
                    more: true,
                    playlists: Array.from({ length: current.count }, (_, index) => wyPlaylist(index)),
                });
            },
        },
    ]);
    const adapter = createWyAdapter({ request });

    const first = await adapter.getSheetSquare!({ tagId: "华语", page: 3, limit: 50 });
    assert.equal(calls[0].params?.offset, 100, "offset = (page-1)*limit = 100");
    assert.equal(calls[0].params?.limit, 50);
    assert.equal(calls[0].params?.cat, "华语", "cat 必须是中文标签名");
    assert.equal(calls[0].params?.order, "hot");
    assert.equal(first.hasMore, true, "100 + 50 = 150 < 160");

    const second = await adapter.getSheetSquare!({ tagId: "华语", page: 3, limit: 50 });
    assert.equal(second.hasMore, false, "100 + 50 = 150，不小于 total=150 → 到头了");
    console.log("  \u2713 [wy-3] 分页 — offset=(page-1)*limit、hasMore 用 total");
});

test("wy-4. limit 钳制到 100；total 缺失时退回「本页是否满」", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("/api/playlist/list"),
            handle: () =>
                ok({
                    // 故意不给 total
                    playlists: Array.from({ length: 100 }, (_, index) => wyPlaylist(index)),
                }),
        },
    ]);
    const page = await createWyAdapter({ request }).getSheetSquare!({ tagId: "全部", page: 1, limit: 500 });

    assert.equal(calls[0].params?.limit, WY_SQUARE_MAX_PAGE_SIZE, "limit 必须钳到 100");
    assert.equal(page.total, undefined);
    assert.equal(page.hasMore, true, "total 缺失 + 本页满 → 认为还有下一页");
    console.log("  \u2713 [wy-4] limit 钳到 100、total 缺失时的 hasMore 兜底");
});

test("wy-5. 异常：code!=200 与 request 抛错都返回空，不 reject", async () => {
    const bad = createRequest([
        { match: (o) => o.url.includes("/api/playlist/list"), handle: () => ok({ code: 500 }) },
        { match: (o) => o.url.includes("/api/playlist/catalogue"), handle: () => ok({ code: 500 }) },
    ]);
    const adapter = createWyAdapter({ request: bad.request });
    assert.deepEqual(await adapter.getSheetSquare!({ tagId: "全部", page: 1 }), {
        sheets: [],
        hasMore: false,
    });
    assert.deepEqual(await adapter.getSheetTags!(), []);

    const boom: AdapterRequest = async () => {
        throw new Error("network down");
    };
    const broken = createWyAdapter({ request: boom });
    assert.deepEqual(await broken.getSheetSquare!({ tagId: "全部", page: 1 }), {
        sheets: [],
        hasMore: false,
    });
    assert.deepEqual(await broken.getSheetTags!(), []);
    console.log("  \u2713 [wy-5] 异常 — 返回空而非 reject");
});

test("wy-6. 越界空页：即使 total 还说有，hasMore 也必须为 false（防无限下拉）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("/api/playlist/list"),
            // total 很大，但这一页已经空了（平台真实可分页深度小于 total）
            handle: () => ok({ code: 200, total: 690, playlists: [] }),
        },
    ]);
    const page = await createWyAdapter({ request }).getSheetSquare!({
        tagId: "全部",
        page: 99,
        limit: 50,
    });
    assert.equal(page.sheets.length, 0);
    assert.equal(page.hasMore, false, "空页必须终止下拉");
    console.log("  \u2713 [wy-6] 空页终止");
});

/* ------------------------------- tx ------------------------------- */

test("tx-1. 分类：GBK 文本路径 + 分组名当 id + tag.id=categoryId + 忽略 allsorts", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("fcg_get_diss_tag_conf"),
            handle: () =>
                okJson({
                    code: 0,
                    data: {
                        categories: [
                            {
                                categoryGroupName: "热门",
                                items: [
                                    {
                                        categoryId: 10000000,
                                        categoryName: "全部",
                                        allsorts: [{ sortId: 3, sortName: "最热" }],
                                    },
                                ],
                            },
                            {
                                categoryGroupName: "语种",
                                items: [
                                    { categoryId: 165, categoryName: "国语" },
                                    { categoryId: 167, categoryName: "英语" },
                                ],
                            },
                            {
                                categoryGroupName: "流派",
                                // 实测接口给的是转义实体：必须解码成 R&B
                                items: [{ categoryId: 8, categoryName: "R&#38;B" }],
                            },
                        ],
                    },
                }),
        },
    ]);
    const groups = await createTxAdapter({ request }).getSheetTags!();

    // parse=json：payload 必须是对象，否则 classifyResponse 判不出 verdict（恒 unknown）
    assert.equal(calls[0].parse, "json", "tx 广场接口必须用 parse=json，不能用 parse=text");
    assert.equal(groups.length, 3);
    assert.equal(groups[0].id, "热门", "分组 id 用平台给的分组名");
    assert.equal(groups[0].name, "热门");
    assert.deepEqual(groups[0].tags, [{ id: "10000000", name: "全部" }]);
    assert.deepEqual(groups[1].tags, [
        { id: "165", name: "国语" },
        { id: "167", name: "英语" },
    ]);
    // `R&#38;B` → `R&B`（接口给的是转义实体，不解码就是脏数据）
    assert.deepEqual(groups[2].tags, [{ id: "8", name: "R&B" }]);
    console.log("  \u2713 [tx-1] 分类 — parse=json、tag.id=categoryId、实体解码");
});

test("tx-2. 列表字段映射：songCount 恒 undefined、封面 https、播放量转数字", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("fcg_get_diss_by_tag"),
            handle: () =>
                okJson({
                    code: 0,
                    subcode: 0,
                    data: {
                        sum: 11616,
                        list: [
                            {
                                dissid: "7707261125",
                                dissname: "甜度爆表",
                                imgurl: "http://qpic.y.qq.com/music_cover/abc/300?n=1",
                                introduction: "简介",
                                listennum: 8557759,
                                creator: { name: "我想要两颗西柚" },
                            },
                            { dissid: 42, dissname: "第二张", listennum: "not-a-number" },
                            { dissname: "没有 dissid" },
                        ],
                    },
                }),
        },
    ]);
    const page = await createTxAdapter({ request }).getSheetSquare!({
        tagId: "10000000",
        page: 1,
    });

    assert.equal(page.sheets.length, 2, "缺 dissid 的条目必须剔除");
    const first = page.sheets[0];
    assert.equal(first.platform, "tx");
    assert.equal(first.id, "7707261125");
    assert.equal(first.title, "甜度爆表");
    assert.equal(first.artwork, "https://qpic.y.qq.com/music_cover/abc/300?n=1");
    assert.equal(first.description, "简介");
    assert.equal(first.playCount, 8557759);
    assert.equal(first.creator, "我想要两颗西柚");
    // 列表接口不返回歌曲数 → 必须 undefined，**不能填 0**
    assert.equal(first.songCount, undefined);
    assert.equal(page.sheets[1].id, "42");
    assert.equal(page.sheets[1].playCount, undefined, "脏 listennum 必须给 undefined");
    assert.equal(page.total, 11616);
    assert.equal(page.hasMore, true);
    console.log("  \u2713 [tx-2] 映射 — songCount=undefined、封面 https");
});

test("tx-3. 分页换算：page=2&limit=30 → sin=30/ein=59，sortId 固定 3", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("fcg_get_diss_by_tag"),
            handle: () => okJson({ code: 0, data: { sum: 500, list: [{ dissid: "1", dissname: "x" }] } }),
        },
    ]);
    await createTxAdapter({ request }).getSheetSquare!({ tagId: "165", page: 2, limit: 30 });

    assert.equal(calls[0].params?.categoryId, "165");
    assert.equal(calls[0].params?.sortId, TX_SQUARE_SORT_ID, "sortId 固定最热（3）");
    assert.equal(calls[0].params?.sin, 30, "sin 是偏移：(page-1)*limit");
    assert.equal(calls[0].params?.ein, 59, "ein 是闭区间右端：sin + limit - 1");
    console.log("  \u2713 [tx-3] 分页 — sin/ein 偏移、sortId=3");
});

test("tx-4. limit 钳制到 60（平台单页硬顶），hasMore 用 sum 算", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("fcg_get_diss_by_tag"),
            handle: () => okJson({ code: 0, data: { sum: 120, list: [{ dissid: "1", dissname: "x" }] } }),
        },
    ]);
    const page = await createTxAdapter({ request }).getSheetSquare!({
        tagId: "165",
        page: 1,
        limit: 100,
    });

    assert.equal(calls[0].params?.ein, TX_SQUARE_MAX_PAGE_SIZE - 1, "ein 必须按钳制后的 60 算");
    // sum=120，本页只回 1 条 → 1 < 120 → 还有下一页
    assert.equal(page.hasMore, true);
    console.log("  \u2713 [tx-4] limit 钳到 60");
});

test("tx-5. 异常：code=101（缺 Referer 的经典响应）与抛错都返回空", async () => {
    const { request } = createRequest([
        { match: (o) => o.url.includes("fcg_get_diss_tag_conf"), handle: () => okJson({ code: 101 }) },
        {
            match: (o) => o.url.includes("fcg_get_diss_by_tag"),
            handle: () => okJson({ code: 101, msg: "invalid referer" }),
        },
    ]);
    const adapter = createTxAdapter({ request });
    assert.deepEqual(await adapter.getSheetTags!(), []);
    assert.deepEqual(await adapter.getSheetSquare!({ tagId: "165", page: 1 }), {
        sheets: [],
        hasMore: false,
    });

    // 响应体不是 JSON（接口变更 / 网关错误页）
    const garbage = createRequest([
        { match: (o) => o.url.includes("fcg_get_diss_tag_conf"), handle: () => okJson("<html>502</html>") },
    ]);
    assert.deepEqual(await createTxAdapter({ request: garbage.request }).getSheetTags!(), []);
    console.log("  \u2713 [tx-5] 异常 — code=101 / 非 JSON 都回空");
});

/* ------------------------------- kw ------------------------------- */

test("kw-1. 分类：丢掉空组、id 转字符串、把「专区」组挪到末尾（首屏默认不踩空）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("getTagList"),
            handle: () =>
                ok({
                    code: 200,
                    data: [
                        { id: 68, name: "专区", type: "list", data: [{ id: "211", name: "经典老歌专区" }] },
                        { id: 8, name: "曲风流派", type: "list", data: [{ id: "393", name: "流行" }] },
                        // 实测这组是空数组 → 必须丢弃，否则 UI 出现空分组
                        { id: 103, name: "有声系列", type: "list", data: [] },
                    ],
                }),
        },
    ]);
    const groups = await createKwAdapter({ request }).getSheetTags!();

    assert.equal(groups.length, 2, "空组必须被丢弃");
    // 专区（id 68）实测 17 个标签里 12 个 total=0，UI 会把 groups[0].tags[0] 当默认分类，
    // 所以它必须排在后面 —— 否则酷我首屏直接空态。
    assert.deepEqual(groups[0], {
        id: "8",
        name: "曲风流派",
        tags: [{ id: "393", name: "流行" }],
    });
    assert.equal(groups[1].id, KW_SQUARE_EMPTY_PRONE_GROUP_ID, "专区组保留但排到末尾");
    assert.deepEqual(groups[1].tags, [{ id: "211", name: "经典老歌专区" }], "标签一个都不能少");
    console.log("  \u2713 [kw-1] 分类 — 空组丢弃、专区挪末尾、id 字符串化");
});

test("kw-2. 列表字段映射：字符串数字转 number（total→songCount、listencnt→playCount）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("getTagPlayList"),
            handle: () =>
                ok({
                    code: 200,
                    data: {
                        total: 573118,
                        data: [
                            {
                                id: "3712731317",
                                name: "K-POP｜你的心动狙击已就位",
                                img: "http://img1.kuwo.cn/star/userpl2015/a.jpg",
                                desc: "",
                                info: "",
                                total: "25",
                                listencnt: "45274",
                                uname: "脚后跟♚",
                            },
                            { id: "2", name: "脏值", total: "x", listencnt: "", uname: 123 },
                            { name: "没有 id" },
                        ],
                    },
                }),
        },
    ]);
    const page = await createKwAdapter({ request }).getSheetSquare!({ tagId: "393", page: 1 });

    assert.equal(page.sheets.length, 2, "缺 id 的条目必须剔除");
    const first = page.sheets[0];
    assert.equal(first.platform, "kw");
    assert.equal(first.id, "3712731317");
    assert.equal(first.title, "K-POP｜你的心动狙击已就位");
    assert.equal(first.artwork, "https://img1.kuwo.cn/star/userpl2015/a.jpg", "封面 https 化");
    assert.equal(first.songCount, 25, "字符串 \"25\" → 25");
    assert.equal(first.playCount, 45274, "字符串 \"45274\" → 45274");
    assert.equal(first.creator, "脚后跟♚");
    assert.equal(first.description, undefined, "desc/info 都是空串 → undefined");

    const dirty = page.sheets[1];
    assert.equal(dirty.songCount, undefined);
    assert.equal(dirty.playCount, undefined);
    assert.equal(dirty.creator, undefined, "非字符串 uname → undefined");
    assert.equal(page.total, 573118);
    console.log("  \u2713 [kw-2] 映射 — 字符串数字转 number");
});

test("kw-3. 分页换算：参数名必须是 id + pn + rn（写 page/tagId 会静默空）", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("getTagPlayList"),
            handle: () => ok({ code: 200, data: { total: 1000, data: [{ id: "1", name: "x" }] } }),
        },
    ]);
    await createKwAdapter({ request }).getSheetSquare!({ tagId: "393", page: 3, limit: 20 });

    assert.equal(calls[0].params?.id, "393", "标签参数名必须是 id");
    assert.equal(calls[0].params?.pn, 3, "页码参数名必须是 pn");
    assert.equal(calls[0].params?.rn, 20, "条数参数名必须是 rn");
    assert.equal(calls[0].params?.page, undefined, "不能出现 page（会被忽略并静默返回空）");
    assert.equal(calls[0].params?.tagId, undefined, "不能出现 tagId（同上）");
    console.log("  \u2713 [kw-3] 分页 — id/pn/rn");
});

test("kw-4. hasMore = page*limit < total；limit 钳到 200", async () => {
    const totals = [1000, 40];
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("getTagPlayList"),
            handle: () =>
                ok({
                    code: 200,
                    data: { total: totals.shift() ?? 0, data: [{ id: "1", name: "x" }] },
                }),
        },
    ]);
    const adapter = createKwAdapter({ request });

    const more = await adapter.getSheetSquare!({ tagId: "393", page: 2, limit: 500 });
    assert.equal(calls[0].params?.rn, 200, "rn 钳到 200");
    assert.equal(more.hasMore, true, "2*200 = 400 < 1000");

    const last = await adapter.getSheetSquare!({ tagId: "393", page: 2, limit: 20 });
    assert.equal(last.hasMore, false, "2*20 = 40，不小于 total=40 → 到头了");
    console.log("  \u2713 [kw-4] hasMore 判据 + rn 上限");
});

test("kw-5. 异常：code!=200 与抛错都返回空页", async () => {
    const { request } = createRequest([
        { match: (o) => o.url.includes("getTagList"), handle: () => ok({ code: 500, msg: "boom" }) },
        { match: (o) => o.url.includes("getTagPlayList"), handle: () => ok({ code: 500 }) },
    ]);
    const adapter = createKwAdapter({ request });
    assert.deepEqual(await adapter.getSheetTags!(), []);
    assert.deepEqual(await adapter.getSheetSquare!({ tagId: "393", page: 1 }), {
        sheets: [],
        hasMore: false,
    });

    const boom: AdapterRequest = async () => {
        throw new Error("network down");
    };
    assert.deepEqual(await createKwAdapter({ request: boom }).getSheetSquare!({ tagId: "393", page: 1 }), {
        sheets: [],
        hasMore: false,
    });
    console.log("  \u2713 [kw-5] 异常 — 返回空而非 reject");
});

test("kw-6. 越界空页：total 五十万级也一样要终止（防无限下拉）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("getTagPlayList"),
            handle: () => ok({ code: 200, data: { total: 573118, data: [] } }),
        },
    ]);
    const page = await createKwAdapter({ request }).getSheetSquare!({
        tagId: "393",
        page: 999,
        limit: 50,
    });
    assert.equal(page.sheets.length, 0);
    assert.equal(page.hasMore, false, "空页必须终止下拉，不能因为 total 巨大就一直 true");
    console.log("  \u2713 [kw-6] 空页终止");
});

/* ------------------------------- kg ------------------------------- */

test("kg-1. 分类：只有一个伪标签（酷狗未开放分类）", async () => {
    const { request, calls } = createRequest([]);
    const groups = await createKgAdapter({ request }).getSheetTags!();

    assert.equal(calls.length, 0, "伪标签必须是本地生成，不能打网络");
    assert.deepEqual(groups, [
        { id: "recommend", name: "推荐歌单", tags: [{ id: "recommend", name: "推荐歌单" }] },
    ]);
    console.log("  \u2713 [kg-1] 分类 — 单伪标签、零请求");
});

test("kg-2. 列表字段映射：{size} 必须替换成 240（否则是坏链）", async () => {
    const { request } = createRequest([
        {
            match: (o) => o.url.includes("plist/index"),
            handle: () =>
                ok({
                    plist: {
                        pagesize: 30,
                        list: {
                            total: 600,
                            has_next: 1,
                            info: [
                                {
                                    specialid: 9126490,
                                    specialname: "2026流行热歌大全",
                                    imgurl:
                                        "https://imgessl.kugou.com/soft/collection/{size}/20251125/20251125172356611904.jpg",
                                    intro: "简介",
                                    songcount: 134,
                                    playcount: 14681619,
                                    username: "酷狗文化",
                                },
                                { specialid: 2, specialname: "脏值", songcount: "x", playcount: null },
                                { specialname: "没有 specialid" },
                            ],
                        },
                    },
                }),
        },
    ]);
    const page = await createKgAdapter({ request }).getSheetSquare!({
        tagId: "recommend",
        page: 1,
    });

    assert.equal(page.sheets.length, 2, "缺 specialid 的条目必须剔除");
    const first = page.sheets[0];
    assert.equal(first.platform, "kg");
    assert.equal(first.id, "9126490");
    assert.equal(first.title, "2026流行热歌大全");
    assert.equal(
        first.artwork,
        "https://imgessl.kugou.com/soft/collection/240/20251125/20251125172356611904.jpg",
        "{size} 必须替换成 240",
    );
    assert.ok(!first.artwork?.includes("{size}"), "不允许残留 {size} 占位符");
    assert.equal(first.songCount, 134);
    assert.equal(first.playCount, 14681619);
    assert.equal(first.creator, "酷狗文化");
    assert.equal(first.description, "简介");
    assert.equal(page.sheets[1].songCount, undefined);
    assert.equal(page.sheets[1].playCount, undefined);
    assert.equal(page.total, 600);
    console.log("  \u2713 [kg-2] 映射 — {size}→240");
});

test("kg-3. 分页：page 直接透传；超过 20 页钳到 20（page=21 会回垃圾数据）", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("plist/index"),
            handle: () =>
                ok({
                    plist: {
                        list: { total: 600, has_next: 1, info: [{ specialid: 1, specialname: "x" }] },
                    },
                }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    await adapter.getSheetSquare!({ tagId: "recommend", page: 2 });
    assert.equal(calls[0].params?.page, 2, "kg 的 page 直接透传");
    assert.equal(calls[0].params?.json, "true");

    await adapter.getSheetSquare!({ tagId: "recommend", page: 25 });
    assert.equal(calls[1].params?.page, KG_SQUARE_MAX_PAGES, "越界页码必须钳到 20");
    console.log("  \u2713 [kg-3] 分页 — page 透传 + 20 页硬顶");
});

test("kg-4. hasMore = has_next && page < 20 && 未超 total；limit 只本地截断", async () => {
    const { request, calls } = createRequest([
        {
            match: (o) => o.url.includes("plist/index"),
            handle: () =>
                ok({
                    plist: {
                        list: {
                            total: 600,
                            has_next: 1,
                            info: Array.from({ length: KG_SQUARE_PAGE_SIZE }, (_, index) => ({
                                specialid: index + 1,
                                specialname: `歌单 ${index}`,
                            })),
                        },
                    },
                }),
        },
    ]);
    const adapter = createKgAdapter({ request });

    const first = await adapter.getSheetSquare!({ tagId: "recommend", page: 1 });
    assert.equal(first.sheets.length, KG_SQUARE_PAGE_SIZE, "平台固定 30 条/页");
    assert.equal(first.hasMore, true, "1*30 = 30 < 600");

    const limited = await adapter.getSheetSquare!({ tagId: "recommend", page: 1, limit: 10 });
    assert.equal(limited.sheets.length, 10, "调用方要 10 条就本地截断，不参与请求");
    assert.equal(calls.length, 2);

    const last = await adapter.getSheetSquare!({ tagId: "recommend", page: KG_SQUARE_MAX_PAGES });
    assert.equal(last.hasMore, false, "20*30 = 600，不小于 total=600 → 到头了");
    console.log("  \u2713 [kg-4] hasMore 判据 + limit 本地截断");
});

test("kg-5. 异常：request 抛错返回空页（不 reject）", async () => {
    const boom: AdapterRequest = async () => {
        throw new Error("network down");
    };
    assert.deepEqual(
        await createKgAdapter({ request: boom }).getSheetSquare!({ tagId: "recommend", page: 1 }),
        { sheets: [], hasMore: false },
    );
    console.log("  \u2713 [kg-5] 异常 — 返回空而非 reject");
});

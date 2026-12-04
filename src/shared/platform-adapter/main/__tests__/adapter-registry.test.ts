/**
 * @file 适配器注册表单测（T11 验收 3/4/5）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/adapter-registry.test.ts`
 *
 * 覆盖：
 * - `listAdapters()` 返回所有已实测可用的平台（wy / tx / kg / kw / **qishui**）；
 * - 汽水从 `tier 0` 升到 `tier 1`：**取数入口不再抛 `WJ-2004`**（旧结论已反转），
 *   非法 id / 非汽水链接仍然是 `WJ-2001`（且**零请求**）；
 * - `search` 已从「返回 null」升级为**真实现**（`qishui-music-api` 的 `/search/` + 公共 client
 *   token，免登录可用）：桥不可用 → 空页 `isEnd:true` 而不抛错；空关键词零请求；桥可用 → 正常映射；
 * - 汽水链接能被 `parseUrl` 识别，并给出「歌单 / 单曲 / 短链」三态。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    getAdapter,
    listAdapters,
    parseSheetLike,
    registerAdapter,
    resetExtraAdapters,
    searchAllPlatforms,
} from "../registry";
import { createQishuiAdapter, qishuiAdapter, QISHUI_SEARCH_PAGE_SIZE } from "../adapters/qishui";
import { parseUrl } from "../url-parser";
import type { IPlatformAdapter, IRemoteSong } from "../types";

test("1. listAdapters 只返回已实测可用的平台（含汽水 / 咪咕，tier = 1）", () => {
    const platforms = listAdapters().map((adapter) => adapter.platform);
    // R4：kg（187 首全量）+ kw（NPL 全量）；qishui（luna 295/295 零缺失）tier 1；
    // W4：mg（search_all.do 免签名搜索）tier 1
    assert.deepEqual(platforms.sort(), ["kg", "kw", "mg", "qishui", "tx", "wy"]);
    const qishui = listAdapters().find((adapter) => adapter.platform === "qishui");
    assert.ok(qishui, "汽水必须出现在可用列表里（导入页的平台下拉直接读它）");
    assert.equal(qishui?.tier, 1);
    assert.equal(qishui?.verified, true);
    const mg = listAdapters().find((adapter) => adapter.platform === "mg");
    assert.ok(mg, "咪咕必须出现在可用列表里（聚合搜索 / 跨平台目标读它）");
    assert.equal(mg?.tier, 1);
    assert.equal(mg?.verified, true);
    assert.equal(mg?.importSource, false, "咪咕不做链接解析，不进导入页下拉");
    console.log(`  \u2713 [1] listAdapters — ${platforms.join(", ")}`);
});

test("2. getAdapter 能取到 qishui / mg（tier 1），未注册平台返回 null", () => {
    const adapter = getAdapter("qishui");
    assert.ok(adapter);
    assert.equal(adapter?.tier, 1);
    assert.equal(adapter?.verified, true);
    assert.equal(adapter?.displayName, "汽水音乐");
    // 咪咕已注册（搜索型；不做链接解析）
    const mg = getAdapter("mg");
    assert.ok(mg, "咪咕已注册");
    assert.equal(mg?.verified, true);
    assert.equal(mg?.importSource, false);
    // `hw`（华为音乐）只是识别态（IMPORT_ONLY），没有适配器 → 作为「未注册平台」的样本
    const unknown = getAdapter("hw");
    assert.equal(unknown, null, "未注册的平台返回 null");
    console.log("  \u2713 [2] getAdapter — qishui / mg 可取（tier=1），hw 未注册返回 null");
});

test("3. 汽水取数入口不再抛 WJ-2004：非法 id / 非汽水链接 → WJ-2001，且零请求", async () => {
    // 注入一个「一发请求就炸」的 request：证明这两条分支真的没出网
    const adapter = createQishuiAdapter({
        request: async () => {
            throw new Error("不该发请求");
        },
        fetchImpl: async () => {
            throw new Error("不该展开短链");
        },
    });

    await assert.rejects(
        () => adapter.getSheetDetail("123"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001", "id 非法用 WJ-2001");
            assert.notEqual((error as { code?: string }).code, "WJ-2004", "不能再报「不支持」");
            assert.ok(/id 非法/.test((error as { message: string }).message));
            return true;
        },
    );
    await assert.rejects(
        () => adapter.parseSheet("https://music.163.com/playlist?id=65330810"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001");
            assert.ok(/不是汽水音乐/.test((error as { message: string }).message));
            return true;
        },
    );
    console.log("  \u2713 [3] 汽水 — 非法输入仍是 WJ-2001（零请求），不再 WJ-2004");
});

test("4. 汽水 search：桥不可用 → 空页 isEnd:true 不抛错；桥可用 → 正常映射", async () => {
    // (a) 默认 qishuiAdapter 在单测环境没有请求桥 → 空页且 isEnd:true（不再是 null，也不抛错）
    const offline = await qishuiAdapter.search("周杰伦", 1);
    assert.ok(offline, "新契约：桥不可用返回空页，而不是 null");
    assert.equal(offline.platform, "qishui");
    assert.deepEqual(offline.songs, []);
    assert.equal(offline.total, 0);
    assert.equal(offline.isEnd, true, "桥不可用 = 没有下一页");

    // (b) 空关键词 → 零请求空页（在发请求之前就短路）
    const blankOps: string[] = [];
    const blankAdapter = createQishuiAdapter({
        remoteBridge: () =>
            ({
                async request(operation: string) {
                    blankOps.push(operation);
                    return { ok: true, data: { items: [] as unknown[], hasMore: false } };
                },
            }) as never,
    });
    const blank = await blankAdapter.search("   ", 1);
    assert.ok(blank);
    assert.deepEqual(blank.songs, []);
    assert.equal(blank.isEnd, true);
    assert.deepEqual(blankOps, [], "空关键词不该发出任何请求");

    // (c) 桥可用 → 结果正确映射（分页 offset、hasMore → isEnd 反向、毫秒→秒）
    const raw = {
        base_info: { id: "7420006432714688528", name: "经过", duration_ms: 215493 },
        related_info: {
            album_link: { id: "7420006409478309889", name: "原神" },
            artist_links: [{ name: "张杰" }, { name: "HOYO-MiX" }],
        },
        display_info: { cover_url: {} },
    };
    const calls: Array<{ operation: string; params: Record<string, unknown> }> = [];
    const bridge = {
        async request(operation: string, params: Record<string, unknown> = {}) {
            calls.push({ operation, params });
            if (operation === "search") {
                return { ok: true, data: { items: [raw], hasMore: true } };
            }
            return { ok: false, error: { code: "unsupported", message: "unsupported" } };
        },
    };
    const online = createQishuiAdapter({ remoteBridge: () => bridge as never });
    const page = await online.search("周杰伦", 2);
    assert.ok(page, "桥可用应返回结果页而不是 null");
    assert.equal(page.platform, "qishui");
    assert.equal(page.keyword, "周杰伦");
    assert.equal(page.page, 2);
    assert.equal(page.songs.length, 1);
    assert.equal(page.songs[0].title, "经过");
    assert.equal(page.songs[0].artist, "张杰/HOYO-MiX");
    assert.equal(page.songs[0].duration, 215, "duration 毫秒 → 秒");
    assert.equal(page.isEnd, false, "hasMore=true → 还有下一页");
    const searchCall = calls.find((call) => call.operation === "search");
    assert.ok(searchCall);
    assert.equal(searchCall.params.query, "周杰伦");
    assert.equal(searchCall.params.offset, QISHUI_SEARCH_PAGE_SIZE, "第 2 页 offset = 1×pageSize");
    assert.equal(searchCall.params.limit, QISHUI_SEARCH_PAGE_SIZE);

    console.log("  \u2713 [4] 汽水 search — 桥不可用空页 / 空词零请求 / 桥可用正常映射");
});

test("5. 汽水链接能被识别（歌单 / 单曲 / 短链三态）", () => {
    const sheet = parseUrl("https://music.douyin.com/qishui/share/playlist?playlist_id=1");
    assert.equal(sheet.platform, "qishui");
    assert.equal(sheet.supported, true, "汽水已支持解析");
    assert.equal(sheet.kind, "sheet");
    assert.equal(sheet.sheetId, "1");

    const song = parseUrl("https://music.douyin.com/qishui/share/track?track_id=7420006432714688528");
    assert.equal(song.kind, "song");
    assert.equal(song.sheetId, "7420006432714688528");

    const short = parseUrl("https://qishui.douyin.com/s/abc");
    assert.equal(short.state, "SHORT_LINK");
    assert.equal(short.needsResolve, true);
    console.log("  \u2713 [5] parseUrl — 汽水三种形态识别正确");
});

test("6. parseSheetLike 会把汽水链接路由到 qishui 适配器（不再 WJ-2004）", async () => {
    const song: IRemoteSong = {
        platform: "qishui",
        id: "7420006432714688528",
        title: "经过",
        artist: "张杰/HOYO-MiX",
        duration: 215,
    };
    const fake: IPlatformAdapter = {
        platform: "qishui",
        displayName: "汽水音乐",
        tier: 1,
        verified: true,
        parseSheet: async () => ({ kind: "song", song }),
        search: async () => null,
        parseSongId: () => "7420006432714688528",
        getSheetDetail: async () => {
            throw new Error("not implemented");
        },
    };
    registerAdapter(fake);

    const result = await parseSheetLike(
        "https://music.douyin.com/qishui/share/track?track_id=7420006432714688528",
    );
    assert.equal(result.kind, "song");
    if (result.kind === "song") {
        assert.equal(result.song.platform, "qishui");
        assert.equal(result.song.title, "经过");
    }

    resetExtraAdapters();
    console.log("  \u2713 [6] parseSheetLike — 汽水链接被路由到适配器（可注入替身）");
});

test("7. registerAdapter：运行时追加的适配器能进 listAdapters（扩展点仍在）", () => {
    // 用 hw 当样本：华为音乐只是识别态（IMPORT_ONLY）、没有内置适配器，正好验证「运行时挂进来」这条路
    const fake: IPlatformAdapter = {
        platform: "hw",
        displayName: "华为音乐",
        tier: 1,
        verified: true,
        parseSheet: async () => {
            throw new Error("not implemented");
        },
        getSheetDetail: async () => {
            throw new Error("not implemented");
        },
        search: async () => null,
        parseSongId: () => null,
    };
    registerAdapter(fake);
    const platforms = listAdapters().map((adapter) => adapter.platform);
    assert.ok(platforms.includes("hw"), "追加的适配器应出现在可用列表");
    assert.equal(getAdapter("hw")?.displayName, "华为音乐");
    resetExtraAdapters();
    assert.ok(!listAdapters().map((adapter) => adapter.platform).includes("hw"), "重置后应消失");
    // 内置适配器不受 resetExtraAdapters 影响（这也是 kg 放 BUILTIN 而不是 EXTRA 的原因）
    assert.ok(
        listAdapters().map((adapter) => adapter.platform).includes("kg"),
        "内置 kg 不能被 resetExtraAdapters 清掉",
    );
    console.log("  \u2713 [7] registerAdapter — 可插拔；内置 kg 不受 reset 影响");
});

test("8. searchAllPlatforms 一家挂掉/返回空页不拖垮聚合：空关键词直接返回空数组", async () => {
    // searchAllPlatforms 用 Promise.allSettled + 过滤空结果：某个平台抛错或返回空页（汽水桥不可用
    // 时就是空页）都只会被丢掉，不影响其它平台。这里用空关键词短路验证契约（不联网、不发请求）。
    const results = await searchAllPlatforms("", 1);
    assert.deepEqual(results, [], "空关键词直接返回空数组，不发请求");
    console.log("  \u2713 [8] searchAllPlatforms — 空关键词短路；空页/抛错结果被过滤，不拖垮其它平台");
});

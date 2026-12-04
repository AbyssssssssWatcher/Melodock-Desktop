/**
 * @file 酷我适配器单测（离线，`request` 注入桩）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/kw.test.ts`
 *
 * 真实网络验证在 `scripts/verify-kw.ts`（三个真实歌单 45/240/16），
 * 单测只保证**映射与错误分支**，不打网络。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createKwAdapter, KW_PAGE_SIZE, KW_SONG_LINK_MESSAGE } from "../kw";
import { parseUrl } from "../../url-parser";
import type { AdapterRequest, IAdapterResponse } from "../../types";

/** 造一条 kw 响应 */
function kwResponse(body: unknown, status = 200): IAdapterResponse<unknown> {
    return {
        data: body,
        status,
        url: "https://nplserver.kuwo.cn/pl.svc",
        rawText: JSON.stringify(body),
        verdict: "ok",
    };
}

/** 造 3 首的假歌单 */
function fakeList() {
    return {
        title: "测试歌单",
        info: "描述",
        total: 3,
        musiclist: [
            {
                id: "239082",
                name: "爱情转移",
                artist: "陈奕迅",
                album: "认了吧",
                albumid: "10157",
                albumpic: "http://img2.kuwo.cn/star/albumcover/120/a.jpg",
                duration: "260",
            },
            { id: 1002, name: "第二首", artist: "A&B", album: "专辑", albumid: 9, duration: 199 },
            { id: "1003", name: "第三首", artist: "C", duration: "180", albumpic: "https://x/y.jpg" },
        ],
    };
}

/**
 * 造请求桩。
 *
 * @param bodies 依次返回的响应体
 * @param calls 记录调用
 */
function createRequest(bodies: unknown[], calls: Array<Record<string, unknown>> = []): AdapterRequest {
    return async (options) => {
        calls.push({ url: options.url, params: options.params, dedupeKey: options.dedupeKey });
        const body = bodies.length > 1 ? bodies.shift() : bodies[0];
        return kwResponse(body);
    };
}

test("1. getSheetDetail：字段映射正确（id=rid、duration 是秒、封面升 https）", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const adapter = createKwAdapter({ request: createRequest([fakeList()], calls) });

    const sheet = await adapter.getSheetDetail("2780723818");

    assert.equal(sheet.platform, "kw");
    assert.equal(sheet.id, "2780723818");
    assert.equal(sheet.title, "测试歌单");
    assert.equal(sheet.description, "描述");
    assert.equal(sheet.declaredTotal, 3);
    assert.equal(sheet.songCount, 3);
    assert.equal(sheet.degraded, false);
    // 无歌单封面 → 用第一首专辑封面兜底，且 http → https
    assert.equal(sheet.artwork, "https://img2.kuwo.cn/star/albumcover/120/a.jpg");

    const first = sheet.songs[0];
    assert.equal(first.id, "239082", "id 必须用 rid（字符串）");
    assert.equal(first.title, "爱情转移");
    assert.equal(first.artist, "陈奕迅");
    assert.equal(first.duration, 260, "duration 是秒，不能当毫秒");
    assert.equal(first.album, "认了吧");
    assert.equal(first.albumId, "10157");
    assert.equal(first.artwork, "https://img2.kuwo.cn/star/albumcover/120/a.jpg");

    // 多歌手按 & 拆开
    assert.deepEqual(sheet.songs[1].artists, ["A", "B"]);
    // 数字 id / 数字 duration 也要能处理
    assert.equal(sheet.songs[1].id, "1002");
    assert.equal(sheet.songs[1].duration, 199);

    // 请求参数正确（一次拿 1000 条，pn=0）
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://nplserver.kuwo.cn/pl.svc");
    assert.deepEqual(calls[0].params, {
        op: "getlistinfo",
        pid: "2780723818",
        pn: 0,
        rn: KW_PAGE_SIZE,
        encode: "utf8",
        keyset: "pl2012",
        identity: "kuwo",
        pcmp4: 1,
        vipver: "MUSIC_9.1.0.0_W1",
        newver: 1,
    });
    assert.equal(calls[0].dedupeKey, "kw:sheet:2780723818");
});

test("2. 伪成功（total:0 + 空列表）→ WJ-2003，不是空歌单", async () => {
    const adapter = createKwAdapter({ request: createRequest([{ title: "x", total: 0, musiclist: [] }]) });
    await assert.rejects(
        () => adapter.getSheetDetail("999999"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2003");
            return true;
        },
    );
});

test("3. parseSheet：酷我歌单链接 → kind=sheet", async () => {
    const adapter = createKwAdapter({ request: createRequest([fakeList()]) });
    const parsed = await adapter.parseSheet("https://www.kuwo.cn/playlist_detail/2780723818");
    assert.equal(parsed.kind, "sheet");
    if (parsed.kind === "sheet") {
        assert.equal(parsed.sheet.id, "2780723818");
        assert.equal(parsed.sheet.songCount, 3);
    }
});

test("4. parseSheet：不是酷我链接 → WJ-2001；酷我单曲 → WJ-2001 + 单曲文案", async () => {
    const adapter = createKwAdapter({ request: createRequest([fakeList()]) });

    await assert.rejects(
        () => adapter.parseSheet("https://y.qq.com/n/ryqq/playlist/1"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001");
            return true;
        },
    );

    await assert.rejects(
        () => adapter.parseSheet("https://www.kuwo.cn/play_detail/98765"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001");
            assert.equal((error as { message: string }).message, KW_SONG_LINK_MESSAGE);
            return true;
        },
    );
});

test("5. parseUrl 识别酷我 + parseSongId", () => {
    const adapter = createKwAdapter({ request: createRequest([fakeList()]) });
    const parsed = parseUrl("https://m.kuwo.cn/newh5app/playlist_detail/1234567?from=share");
    assert.equal(parsed.platform, "kw");
    assert.equal(parsed.kind, "sheet");
    assert.equal(parsed.sheetId, "1234567");

    assert.equal(adapter.parseSongId("https://www.kuwo.cn/play_detail/98765"), "98765");
    assert.equal(adapter.parseSongId("https://www.kuwo.cn/playlist_detail/123"), null);
    assert.equal(adapter.tier, 1);
    assert.equal(adapter.verified, true);
    assert.equal(adapter.displayName, "酷我音乐");
});

test("6. search() 走 ft=music：单引号 JSON 解析 + pn 换算 + 字段映射", async () => {
    const calls: Array<Record<string, unknown>> = [];
    /**
     * 真实的 `ft=music` 响应是**单引号伪 JSON**，两个细节必须覆盖：
     * - `ARTIST` 里的 `&` 被双重转义成 `\\u0026`（`decodeKwText` 要还原）；
     * - `ALBUMID: "0"` 表示没有专辑，不能当专辑 id。
     */
    const rawText = `{'TOTAL':'3600','SHOW':'2','PN':'0','RN':'100','abslist':[
        {'DC_TARGETID':'51685512','MUSICRID':'MUSIC_51685512','NAME':'晴天&nbsp;(KTV版伴奏)',
         'SONGNAME':'晴天','ARTIST':'周杰伦\\\\u0026五月天','AARTIST':'Jay&nbsp;Chou',
         'ALBUM':'叶惠美','ALBUMID':'12025522','DURATION':'269',
         'web_albumpic_short':'120/54/93/1964735275.jpg'},
        {'DC_TARGETID':'152809941','NAME':'没有专辑的歌','ARTIST':'某歌手',
         'ALBUM':'','ALBUMID':'0','DURATION':'180'}
    ]}`;
    const request: AdapterRequest = async (options) => {
        calls.push({ url: options.url, params: options.params });
        return {
            data: rawText,
            status: 200,
            url: "https://search.kuwo.cn/r.s",
            rawText,
            verdict: "ok",
        };
    };
    const adapter = createKwAdapter({ request });

    const page1 = await adapter.search("周杰伦", 1);
    assert.ok(page1, "kw 现在有歌曲搜索能力，不该再返回 null");
    // `pn` 必须是 0-based
    assert.equal(calls[0]?.params && (calls[0].params as Record<string, unknown>).pn, 0);
    assert.equal((calls[0].params as Record<string, unknown>).ft, "music");
    assert.equal(page1.total, 3600);
    assert.equal(page1.pageSize, 100);
    assert.equal(page1.songs.length, 2);

    const first = page1.songs[0];
    assert.equal(first.id, "51685512");
    // `&nbsp;` 要还原成空格
    assert.equal(first.title, "晴天 (KTV版伴奏)");
    // 双重转义的 `&` 要还原，且不能留下 `\u0026` 字面量
    assert.equal(first.artist, "周杰伦&五月天");
    assert.equal(first.album, "叶惠美");
    assert.equal(first.albumId, "12025522");
    assert.equal(first.duration, 269);
    // 相对路径要拼 `KW_ALBUM_COVER_BASE` 并 https 化
    assert.equal(first.artwork, "https://img1.kuwo.cn/star/albumcover/120/54/93/1964735275.jpg");

    const second = page1.songs[1];
    assert.equal(second.album, undefined);
    // `ALBUMID: "0"` = 没有专辑，绝不能变成 albumId "0"
    assert.equal(second.albumId, undefined);
    assert.equal(second.artwork, undefined);

    // 第 2 页：`pn = page - 1` = 1
    await adapter.search("周杰伦", 2);
    assert.equal((calls[1].params as Record<string, unknown>).pn, 1);

    // 空关键词不发请求
    const empty = await adapter.search("  ", 1);
    assert.deepEqual(empty?.songs, []);
    assert.equal(empty?.isEnd, true);
    assert.equal(calls.length, 2);

    console.log("  \u2713 [6] search — ft=music、pn 0-based、单引号解析、ALBUMID=0 归一全部正确");
});

test("6b. search() 响应不可解析 → 空页且 isEnd:true（不抛错）", async () => {
    const request: AdapterRequest = async () => ({
        data: "这不是任何 JSON{}[]",
        status: 200,
        url: "https://search.kuwo.cn/r.s",
        rawText: "这不是任何 JSON{}[]",
        verdict: "ok",
    });
    const adapter = createKwAdapter({ request });
    const result = await adapter.search("周杰伦", 1);
    assert.ok(result, "不该返回 null");
    assert.deepEqual(result.songs, []);
    assert.equal(result.isEnd, true);
    assert.equal(result.total, 0);
});

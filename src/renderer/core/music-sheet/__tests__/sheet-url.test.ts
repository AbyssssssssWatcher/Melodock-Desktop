/**
 * @file 歌单链接拼接单测（`buildSheetUrl` / `canBuildSheetUrl`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/sheet-url.test.ts`
 *
 * ## 为什么这组测试要存在
 * 网络歌单页曾自己拼源地址（「wy 用网易云，其它一律 QQ 音乐」），导致
 * kg / kw / qishui 的订阅存成了 `y.qq.com/n/ryqq/playlist/<id>`：
 * - kw / qishui 的歌单 id 也是纯数字 → 每分钟同步拉到**另一平台的另一张歌单**
 *   并整份盖掉本地内容（连标题一起变）；
 * - kg 的 id 非纯数字 → 每次都 `parseFailed`，订阅永远同步不上。
 *
 * 所以断言分两层：
 * 1. **形状**：五个平台各拼出正确的链接形态，未知平台返回 `null`；
 * 2. **往返**：拼出来的串必须能被 `url-parser` 解回**同一个平台同一个 id**。
 *    只测形状不够 —— 拼得再漂亮，解不回来照样是「能订阅但永远同步失败」。
 *
 * `url-parser.ts` 是纯函数（零 import、不发请求），可以在 Node 里直接加载；
 * 这里用相对路径引用，避免依赖 `@shared` 别名的运行时解析。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildDirectSheetSourceUrl,
    buildSheetUrl,
    canBuildSheetUrl,
    DIRECT_SHEET_SOURCE_PREFIX,
    isDirectSheetSourceUrl,
    parseDirectSheetSourceUrl,
    resolveSheetSubscribeSource,
    SHEET_URL_PLATFORMS,
} from "../sheet-url";
import { parseSheetLink } from "../../../../shared/platform-adapter/main/url-parser";

test("buildSheetUrl：网易云拼 query 式长链", () => {
    assert.equal(
        buildSheetUrl("wy", "65330810"),
        "https://music.163.com/playlist?id=65330810",
    );
});

test("buildSheetUrl：QQ 音乐拼路径式长链", () => {
    assert.equal(
        buildSheetUrl("tx", "8768409528"),
        "https://y.qq.com/n/ryqq/playlist/8768409528",
    );
});

test("buildSheetUrl：酷狗拼 special/single 歌单页", () => {
    assert.equal(
        buildSheetUrl("kg", "709458"),
        "https://www.kugou.com/yy/special/single/709458.html",
    );
});

test("buildSheetUrl：酷我拼 playlist_detail 歌单页", () => {
    assert.equal(
        buildSheetUrl("kw", "1234567"),
        "https://www.kuwo.cn/playlist_detail/1234567",
    );
});

test("buildSheetUrl：汽水拼 share/playlist?playlist_id= 长链", () => {
    assert.equal(
        buildSheetUrl("qishui", "7288999999999999999"),
        "https://music.douyin.com/qishui/share/playlist?playlist_id=7288999999999999999",
    );
});

test("buildSheetUrl：未知平台返回 null（不许瞎猜成 QQ 音乐）", () => {
    assert.equal(buildSheetUrl("mg", "123"), null);
    assert.equal(buildSheetUrl("hw", "123"), null);
    assert.equal(buildSheetUrl("", "123"), null);
    // 历史故障就出在这里：非 wy 曾被一律当成 tx
    assert.equal(buildSheetUrl("kg", "123"), "https://www.kugou.com/yy/special/single/123.html");
});

test("buildSheetUrl：空 id 返回 null（不拼出 `?id=` 这种残链）", () => {
    assert.equal(buildSheetUrl("wy", ""), null);
    assert.equal(buildSheetUrl("tx", "   "), null);
});

test("canBuildSheetUrl：与 buildSheetUrl 完全一致", () => {
    for (const platform of SHEET_URL_PLATFORMS) {
        assert.equal(canBuildSheetUrl(platform), true, `${platform} 应可拼链接`);
    }
    assert.equal(canBuildSheetUrl("mg"), false);
    assert.equal(canBuildSheetUrl("unknown"), false);
    assert.equal(canBuildSheetUrl(""), false);
    assert.equal(canBuildSheetUrl(undefined), false);
});

test("往返：网易云链接能被 url-parser 解回 wy + 同一个 id", () => {
    const url = buildSheetUrl("wy", "65330810");
    assert.ok(url);
    const parsed = parseSheetLink(url);
    assert.equal(parsed.platform, "wy");
    assert.equal(parsed.kind, "sheet");
    assert.equal(parsed.sheetId, "65330810");
});

test("往返：QQ 音乐链接能被 url-parser 解回 tx + 同一个 id", () => {
    const url = buildSheetUrl("tx", "8768409528");
    assert.ok(url);
    const parsed = parseSheetLink(url);
    assert.equal(parsed.platform, "tx");
    assert.equal(parsed.kind, "sheet");
    assert.equal(parsed.sheetId, "8768409528");
});

test("往返：酷狗链接能被 url-parser 解回 kg + 同一个 id", () => {
    const url = buildSheetUrl("kg", "709458");
    assert.ok(url);
    const parsed = parseSheetLink(url);
    assert.equal(parsed.platform, "kg");
    assert.equal(parsed.kind, "sheet");
    assert.equal(parsed.sheetId, "709458");
});

test("往返：酷我链接能被 url-parser 解回 kw + 同一个 id", () => {
    const url = buildSheetUrl("kw", "1234567");
    assert.ok(url);
    const parsed = parseSheetLink(url);
    // 这一条是历史故障的核心：纯数字 id 的 kw 歌单曾被拼成 tx 链接
    assert.equal(parsed.platform, "kw");
    assert.equal(parsed.kind, "sheet");
    assert.equal(parsed.sheetId, "1234567");
});

test("往返：汽水链接能被 url-parser 解回 qishui + 同一个 id", () => {
    const url = buildSheetUrl("qishui", "7288999999999999999");
    assert.ok(url);
    const parsed = parseSheetLink(url);
    assert.equal(parsed.platform, "qishui");
    assert.equal(parsed.kind, "sheet");
    assert.equal(parsed.sheetId, "7288999999999999999");
});

test("直取平台（波点）伪协议：拼接 / 解析 / 判定 / 白名单", () => {
    // ① 拼接：只有直取平台才有伪协议（其余平台仍返回 null，走公开链接）
    assert.equal(
        buildDirectSheetSourceUrl("bodian", "8002"),
        `${DIRECT_SHEET_SOURCE_PREFIX}bodian/8002`,
    );
    assert.equal(
        buildDirectSheetSourceUrl("bodian", "discover-3"),
        "melodock://sheet/bodian/discover-3",
    );
    assert.equal(buildDirectSheetSourceUrl("wy", "1"), null, "网易云不该有直取伪协议");
    assert.equal(buildDirectSheetSourceUrl("bodian", "   "), null, "空 id 不拼残链");

    // ② 解析：往返一致 + 脏地址一律 null（不抛错）
    assert.deepEqual(parseDirectSheetSourceUrl("melodock://sheet/bodian/8002"), {
        platform: "bodian",
        id: "8002",
    });
    assert.equal(parseDirectSheetSourceUrl("melodock://sheet/unknown/8002"), null);
    assert.equal(parseDirectSheetSourceUrl("melodock://sheet/bodian/1/2"), null);
    assert.equal(parseDirectSheetSourceUrl("melodock://sheet/bodian/"), null);
    assert.equal(parseDirectSheetSourceUrl("https://music.163.com/playlist?id=1"), null);

    // ③ 判定（同步决策层靠它区分「在用直取」与「历史停用伪协议」）
    assert.equal(isDirectSheetSourceUrl("melodock://sheet/bodian/8002"), true);
    assert.equal(isDirectSheetSourceUrl("  MELODOCK://SHEET/bodian/8002"), true);
    assert.equal(isDirectSheetSourceUrl("melodock://feed/daily/wy/30"), false);
    assert.equal(isDirectSheetSourceUrl(undefined), false);
});

test("resolveSheetSubscribeSource：直取平台优先，其它平台回落顺序与旧实现一致", () => {
    // 波点：伪协议优先（即使卡片带了 sourceUrl）
    assert.equal(
        resolveSheetSubscribeSource({
            platform: "bodian",
            listId: "8002",
            sourceUrl: "https://example.com/whatever",
        }),
        "melodock://sheet/bodian/8002",
    );
    // 其余平台：卡片 sourceUrl 优先
    assert.equal(
        resolveSheetSubscribeSource({
            platform: "tx",
            listId: "8768409528",
            sourceUrl: "https://y.qq.com/n/ryqq/playlist/1",
        }),
        "https://y.qq.com/n/ryqq/playlist/1",
    );
    // 没有 sourceUrl：拼标准链接
    assert.equal(
        resolveSheetSubscribeSource({ platform: "kw", listId: "1234567" }),
        buildSheetUrl("kw", "1234567"),
    );
    // 既不能拼、也不能直取：null（页面不渲染订阅按钮）
    assert.equal(resolveSheetSubscribeSource({ platform: "mg", listId: "1" }), null);
    // 旧 `??` 语义：空串保持空串（不会被悄悄换成拼出来的链接）
    assert.equal(
        resolveSheetSubscribeSource({ platform: "wy", listId: "1", sourceUrl: "" }),
        "",
    );
});

test("往返：五个平台全部解回原平台（防单点漏改）", () => {
    const ids: Record<string, string> = {
        wy: "65330810",
        tx: "8768409528",
        kg: "709458",
        kw: "1234567",
        qishui: "7288999999999999999",
    };
    for (const platform of SHEET_URL_PLATFORMS) {
        const url = buildSheetUrl(platform, ids[platform]);
        assert.ok(url, `${platform} 应能拼出链接`);
        const parsed = parseSheetLink(url);
        assert.equal(parsed.platform, platform, `${platform} 的平台必须能解回自己`);
        assert.equal(parsed.sheetId, ids[platform], `${platform} 的 id 必须原样解回`);
        assert.equal(parsed.supported, true, `${platform} 应被判定为可解析`);
    }
});

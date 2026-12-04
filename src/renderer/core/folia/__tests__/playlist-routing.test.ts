/**
 * @file renderer/core/folia/__tests__/playlist-routing.test.ts
 * @description
 * 「推荐卡 / 账号歌单卡 → 曲目」的 **id 口径** 单测（纯函数）。
 *
 * 本轮用户反馈「汽水 / 波点猜你喜欢里的歌单点开没有内容」。F 侧链路是
 * `playlist:<platform>:<id>` → `parseCollectionRef` → `getSheetDetail`；
 * 这里锁定三件事：
 *
 * 1. 汽水场景（`scene-*`）与波点为你推荐（`discover-*`）的**虚拟 id 能原样穿过**
 *    解析器，不会被当成「未知平台 / 空值」丢掉（那是「点开无内容」的另一条路径）；
 * 2. 可播平台集合包含 qishui / bodian（否则 `parseCollectionRef` 直接返回 null，
 *    上层只看到空页）；
 * 3. 形状不对的 id 返回 `null` —— 调用方必须回**空页**而不是抛错（空结果不白屏）。
 *
 * 运行：`npx tsx --test src/renderer/core/folia/__tests__/playlist-routing.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    isPlayablePlatform,
    parseCollectionRef,
    playlistRefId,
} from "../provider-search";
import { planSheetChannels, shouldFetchSheetDirect } from "../../music-sheet/sheet-source";

/** 推荐卡 id → 曲目解析：汽水场景 */
test("汽水推荐场景卡 id 能解析回平台 + scene，并判定为直取", () => {
    const id = playlistRefId("qishui", "scene-7300000000000001");
    assert.equal(id, "playlist:qishui:scene-7300000000000001");

    const ref = parseCollectionRef(id, "playlist");
    assert.deepEqual(ref, { platform: "qishui", value: "scene-7300000000000001" });
    assert.equal(shouldFetchSheetDirect(ref!.platform, ref!.value), true);
});

/** 推荐卡 id → 曲目解析：波点为你推荐 */
test("波点为你推荐卡 id 能解析回平台 + discover index，并判定为直取", () => {
    const id = playlistRefId("bodian", "discover-3");
    const ref = parseCollectionRef(id, "playlist");
    assert.deepEqual(ref, { platform: "bodian", value: "discover-3" });
    assert.equal(shouldFetchSheetDirect(ref!.platform, ref!.value), true);
});

/** 波点真实歌单（纯数字）同样必须直取 */
test("波点真实歌单 id 也走直取（没有可拼接的分享链接）", () => {
    const ref = parseCollectionRef(playlistRefId("bodian", "880123"), "playlist");
    assert.deepEqual(ref, { platform: "bodian", value: "880123" });
    assert.deepEqual(planSheetChannels(ref!.platform, ref!.value), ["direct", "url"]);
});

test("qishui / bodian 属于可播平台（否则解析器会把卡片 id 判成无效）", () => {
    assert.equal(isPlayablePlatform("qishui"), true);
    assert.equal(isPlayablePlatform("bodian"), true);
    // 反向：未知平台不能被接受
    assert.equal(isPlayablePlatform("nope"), false);
});

test("形状不对的 id 返回 null —— 调用方必须回空页，不抛错（空结果不白屏）", () => {
    for (const bad of [
        "",
        "playlist:",
        "playlist::123",
        "playlist:qishui:",
        "playlist:nope:123",
        "sheet:local-sheet-id",
        "album:qishui:123",
    ]) {
        assert.equal(parseCollectionRef(bad, "playlist"), null, bad);
    }
});
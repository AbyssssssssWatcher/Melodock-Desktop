/**
 * @file artist-view · 平台页签单测
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/artist-view/hooks/__tests__/artist-platforms.test.ts`
 *
 * 覆盖三条需求口径：
 * 1. **搜到几个平台就显示几个页签**（`toPlatformTabs` 的顺序 / 去重 / 清洗）；
 * 2. **一个都没匹配上时退回地址里的 `platform + id`**（`buildFallbackTab`）；
 * 3. **默认选中 `songCount` 最大的平台**，且「还没全部落地时先不决定」
 *    （`resolveDefaultPlatform` —— 否则页头会先显示 tx、几百毫秒后跳到 wy）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IResolvedArtist } from "@/renderer/core/artist";
import {
    buildFallbackTab,
    findPlatformTab,
    resolveActivePlatform,
    resolveDefaultPlatform,
    toPlatformTabs,
} from "../artist-platforms";

/**
 * 造一个解析结果。
 *
 * @param platform 平台
 * @param id 歌手 id
 * @param name 歌手名
 * @returns 解析结果
 */
function resolved(
    platform: IResolvedArtist["platform"],
    id: string,
    name = "周杰伦",
): IResolvedArtist {
    return { platform, id, name, avatar: `https://example.com/${platform}.jpg` };
}

test("页签：搜到几个平台就有几个，顺序沿用解析结果（tx → kw → wy）", () => {
    const tabs = toPlatformTabs([
        resolved("tx", "0025NhlN2yWrP4"),
        resolved("kw", "336"),
        resolved("wy", "6452"),
    ]);

    assert.deepEqual(
        tabs.map((tab) => tab.platform),
        ["tx", "kw", "wy"],
    );
    // 头像 / 名字原样带过来（页头在详情没回来时会先用它渲染）
    assert.equal(tabs[0].name, "周杰伦");
    assert.equal(tabs[0].avatar, "https://example.com/tx.jpg");
});

test("页签：同一平台只留第一条，非法平台 / 空 id 直接丢", () => {
    const tabs = toPlatformTabs([
        resolved("tx", "first"),
        resolved("tx", "second"),
        // 不认识 / 不受支持的平台（插件平台 key 之类）：点下去也拉不到数据
        { platform: "migu" as IResolvedArtist["platform"], id: "x", name: "咪咕" },
        resolved("kw", "  "),
        resolved("kw", "336"),
    ] as IResolvedArtist[]);

    assert.deepEqual(
        tabs.map((tab) => `${tab.platform}:${tab.id}`),
        ["tx:first", "kw:336"],
    );
});

test("页签：解析结果为空 / null 时返回空数组（由调用方决定是否兜底）", () => {
    assert.deepEqual(toPlatformTabs([]), []);
    assert.deepEqual(toPlatformTabs(null), []);
    assert.deepEqual(toPlatformTabs(undefined), []);
});

test("兜底页签：用地址里的 platform + id 撑起唯一一个页签", () => {
    const tab = buildFallbackTab({
        platform: "wy",
        id: "6452",
        name: "周杰伦",
        avatar: "https://example.com/wy.jpg",
    });
    assert.deepEqual(tab, {
        platform: "wy",
        id: "6452",
        name: "周杰伦",
        avatar: "https://example.com/wy.jpg",
    });
});

test("兜底页签：平台非法 / id 为空时不造页签（返回 null）", () => {
    // `kg` / `qishui` 是受支持的 key（老链接还要能进页面），只是不会出现在页签里
    assert.equal(buildFallbackTab({ platform: "migu", id: "1" }), null);
    assert.equal(buildFallbackTab({ platform: "", id: "1" }), null);
    assert.equal(buildFallbackTab({ platform: "wy", id: "   " }), null);
    assert.equal(buildFallbackTab({ platform: "wy" }), null);
});

test("默认页签：取 songCount 最大的平台", () => {
    const tabs = toPlatformTabs([
        resolved("tx", "0025NhlN2yWrP4"),
        resolved("kw", "336"),
        resolved("wy", "6452"),
    ]);

    // tx 979 / kw 100 / wy 589 → tx
    assert.equal(resolveDefaultPlatform(tabs, { tx: 979, kw: 100, wy: 589 }), "tx");
    // 反过来 wy 最多 → wy
    assert.equal(resolveDefaultPlatform(tabs, { tx: 30, kw: 100, wy: 589 }), "wy");
});

test("默认页签：歌曲数并列时取页签顺序靠前的（保持平台优先级）", () => {
    const tabs = toPlatformTabs([resolved("tx", "a"), resolved("kw", "b")]);
    assert.equal(resolveDefaultPlatform(tabs, { tx: 100, kw: 100 }), "tx");
});

test("默认页签：还有平台没落地时先不定（避免页头闪一下再跳）", () => {
    const tabs = toPlatformTabs([resolved("tx", "a"), resolved("wy", "b")]);

    // wy 还没落地 → 不决定，页面继续显示「正在获取歌手信息」
    assert.equal(resolveDefaultPlatform(tabs, { tx: 979 }), "");
    // 全部落地（0 首也是有效信息）→ 可以定了
    assert.equal(resolveDefaultPlatform(tabs, { tx: 979, wy: 0 }), "tx");
    // 全都 0 首 → 第一个（并列取靠前）
    assert.equal(resolveDefaultPlatform(tabs, { tx: 0, wy: 0 }), "tx");
});

test("默认页签：没有页签时返回空串", () => {
    assert.equal(resolveDefaultPlatform([], {}), "");
});

test("生效平台：用户手动选过就锁定它，不再被歌曲数抢走", () => {
    const tabs = toPlatformTabs([resolved("tx", "a"), resolved("wy", "b")]);
    const counts = { tx: 979, wy: 100 };

    assert.equal(resolveActivePlatform(tabs, counts, "wy"), "wy", "手动选择优先");
    // 没选过 → 默认规则
    assert.equal(resolveActivePlatform(tabs, counts, ""), "tx");
    // 选过一个已经不在页签里的平台（换了歌手）→ 退回默认规则
    assert.equal(resolveActivePlatform(tabs, counts, "kw"), "tx");
});

test("找页签：按平台 key 取，找不到返回 undefined", () => {
    const tabs = toPlatformTabs([resolved("tx", "a")]);
    assert.equal(findPlatformTab(tabs, "tx")?.id, "a");
    assert.equal(findPlatformTab(tabs, "wy"), undefined);
});

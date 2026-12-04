/**
 * @file core/artist 单测：歌手页「平台页签」的候选挑选
 * @description
 * 运行：`npx tsx --test src/renderer/core/artist/__tests__/artist-tabs.test.ts`
 *
 * ## 为什么专测 `pickBestArtistPerPlatform`
 *
 * 歌手页顶部的平台页签**完全由它决定**：哪个平台出现、每个平台用哪个 id。
 * 它错了不会抛错，只会静默少一个页签 —— 用户点「酷狗」歌手卡进来时，
 * 页面拿到的是别家平台的数据（或者整页空态），这正是「酷狗歌手页为空」的形态之一。
 *
 * `resolveArtistAllPlatforms` 本体要打四个平台的网络请求，单测里跑不起来，
 * 所以把「挑哪一条」抽成纯函数在这里钉死；`resolveArtistAllPlatforms` 只负责
 * 并发取数 + 兜异常（见实现里的 `console.warn`）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    ARTIST_PLATFORM_PRIORITY,
    ARTIST_TAB_SEARCH_LIMIT,
    pickBestArtistPerPlatform,
} from "../index";
import type { IRemoteArtistBrief } from "@shared/platform-adapter/main/types";

/**
 * 造一条平台候选。
 *
 * @param name 歌手名
 * @param id 平台侧 id
 * @returns 远端歌手摘要
 */
function brief(name: string, id: string): IRemoteArtistBrief {
    return { platform: "kg", id, name };
}

test("页签候选：每个平台最多一条，输出顺序恒等于入参顺序", () => {
    const picked = pickBestArtistPerPlatform(
        [
            { platform: "tx", briefs: [brief("周杰伦", "0025NhlN2yWrP4")] },
            { platform: "kw", briefs: [brief("周杰伦", "336")] },
            { platform: "wy", briefs: [brief("周杰伦", "6452")] },
            { platform: "kg", briefs: [brief("周杰伦", "3520")] },
        ],
        "周杰伦",
    );

    assert.deepEqual(
        picked.map((item) => `${item.platform}:${item.id}`),
        ["tx:0025NhlN2yWrP4", "kw:336", "wy:6452", "kg:3520"],
    );
});

test("页签候选：精确同名优先于「名字包含」的候选（酷狗山寨号不会顶掉真身）", () => {
    const picked = pickBestArtistPerPlatform(
        [
            {
                platform: "kg",
                /**
                 * 真身排在**后面**：酷狗 `search/singer` 常年把粉丝号 / 文案号排前面，
                 * 第 1 条是「十分想见周杰伦」（包含匹配），第 3 条才是本人。
                 */
                briefs: [
                    brief("十分想见周杰伦", "7351282"),
                    brief("情敌周杰伦", "720479"),
                    brief("周杰伦", "3520"),
                ],
            },
        ],
        "周杰伦",
    );

    assert.equal(picked.length, 1);
    assert.equal(picked[0].id, "3520");
    assert.equal(picked[0].platform, "kg");
});

test("页签候选：一个平台有多条精确同名时取平台顺序里的第一条（不按任何启发式重排）", () => {
    const picked = pickBestArtistPerPlatform(
        [{ platform: "kg", briefs: [brief("周杰伦", "3520"), brief("周杰伦", "999999")] }],
        "周杰伦",
    );

    assert.equal(picked.length, 1);
    assert.equal(picked[0].id, "3520");
});

test("页签候选：一个候选都对不上 / id 为空的平台直接不出页签", () => {
    const picked = pickBestArtistPerPlatform(
        [
            { platform: "tx", briefs: [] },
            { platform: "kw", briefs: [{ platform: "kw", id: "", name: "周杰伦" }] },
            // 完全无关的名字：不猜（点进去会是别人）
            { platform: "wy", briefs: [brief("蔡徐坤", "1"), brief("林俊杰", "2")] },
            { platform: "kg", briefs: [brief("周杰伦", "3520")] },
        ],
        "周杰伦",
    );

    assert.deepEqual(
        picked.map((item) => item.platform),
        ["kg"],
    );
});

test("页签候选：空入参 / 空数组不出页签（调用方据此走地址兜底）", () => {
    assert.deepEqual(pickBestArtistPerPlatform([], "周杰伦"), []);
    assert.deepEqual(pickBestArtistPerPlatform([] as never, ""), []);
});

test("页签候选：没有名字的候选不参与匹配（不会拿关键词硬凑一个页签）", () => {
    /**
     * 平台脏数据里 `singername` 可能为空。空名字既不可能等于关键词、也不包含关键词，
     * `classifyMatch` 直接判 null —— 这里锁住「宁可少一个页签，也不用关键词猜 id」。
     * （页面还有地址兜底：`buildFallbackTab` 会用 URL 里的 platform + id 撑起一个页签。）
     */
    const picked = pickBestArtistPerPlatform(
        [{ platform: "kg", briefs: [{ platform: "kg", id: "3520", name: "" }] }],
        "周杰伦",
    );

    assert.deepEqual(picked, []);
});

test("页签候选：名字原样透传，头像原样带过来", () => {
    const picked = pickBestArtistPerPlatform(
        [
            {
                platform: "kg",
                briefs: [{ platform: "kg", id: "3520", name: "周杰伦", avatar: "https://a/b.jpg" }],
            },
        ],
        "周杰伦",
    );

    assert.equal(picked.length, 1);
    assert.equal(picked[0].name, "周杰伦");
    assert.equal(picked[0].avatar, "https://a/b.jpg");
});

test("页签解析的平台清单包含酷狗，且取数条数足够覆盖酷狗的前十条", () => {
    assert.ok(
        ARTIST_PLATFORM_PRIORITY.includes("kg"),
        "酷狗必须在页签平台清单里，否则酷狗歌手页签永远不会出现",
    );
    /**
     * 酷狗 `search/singer` 一次固定给 10 条；页签解析只取 5 条时，
     * 排在第 6~10 位的正主会被漏掉（搜索结果里全是山寨号）。
     */
    assert.ok(
        ARTIST_TAB_SEARCH_LIMIT >= 10,
        `页签解析每平台至少要取 10 条（当前 ${ARTIST_TAB_SEARCH_LIMIT}）`,
    );
});
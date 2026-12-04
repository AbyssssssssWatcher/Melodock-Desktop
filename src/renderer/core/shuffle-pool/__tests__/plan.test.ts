/**
 * @file renderer/core/shuffle-pool/__tests__/plan.test.ts
 * @description
 * 抓取计划 / 标签权重的纯函数单测（**零 IO**）：
 * 标签拍平与伪标签剔除、三级排序与轮转、种子累加、归一化、
 * 与用户反馈的混合（绝不覆盖反馈）。
 *
 * 运行：`npx tsx --test src/renderer/core/shuffle-pool/__tests__/plan.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    accumulateTagWeights,
    clampWeight,
    flattenTagGroups,
    interleaveTagCandidates,
    isPseudoTag,
    mergeSeeds,
    normalizeTagWeights,
    orderTagCandidates,
    planTagWeights,
    seedWeightOfPlayCount,
    type ITagCandidate,
} from "../plan";
import { splitTagKey, tagKeyOf, type ITagWeightRow } from "../types";
import type { ISheetTagGroup } from "@shared/platform-adapter/main/types";

/** 造一个标签候选 */
function candidate(platform: "wy" | "tx", tagId: string, name = tagId, group = "语种"): ITagCandidate {
    return { key: tagKeyOf(platform, tagId), platform, tagId, name, group };
}

/** 造一行已有权重 */
function weightRow(
    platform: "wy" | "tx",
    tagId: string,
    weight: number,
    seedHits: number,
    updatedAt = 0,
): ITagWeightRow {
    return {
        key: tagKeyOf(platform, tagId),
        platform,
        tagId,
        name: tagId,
        group: "语种",
        weight,
        seedHits,
        updatedAt,
    };
}

test("tagKeyOf / splitTagKey：只按第一个冒号劈", () => {
    assert.equal(tagKeyOf("wy", "华语"), "wy:华语");
    assert.deepEqual(splitTagKey("wy:华语"), { platform: "wy", tagId: "华语" });
    assert.deepEqual(splitTagKey("tx:1"), { platform: "tx", tagId: "1" });
    assert.deepEqual(splitTagKey("weird:id:more"), { platform: "weird", tagId: "id:more" });
    assert.deepEqual(splitTagKey("nosep"), { platform: "", tagId: "nosep" });
});

test("isPseudoTag：「全部」类伪标签要剔除，正常标签保留", () => {
    assert.equal(isPseudoTag("全部"), true);
    assert.equal(isPseudoTag("全部歌单"), true);
    assert.equal(isPseudoTag("  "), true);
    assert.equal(isPseudoTag("华语"), false);
    assert.equal(isPseudoTag("摇滚"), false);
});

test("flattenTagGroups：拍平、剔除伪标签、跨分组去重", () => {
    const groups: ISheetTagGroup[] = [
        {
            id: "g1",
            name: "语种",
            tags: [
                { id: "全部", name: "全部" },
                { id: "华语", name: "华语" },
                { id: "", name: "空id" },
            ],
        },
        {
            id: "g2",
            name: "风格",
            tags: [
                // 与 g1 同 id：只留第一次出现的那条，避免同一标签吃两份预算
                { id: "华语", name: "华语" },
                { id: "摇滚", name: "摇滚" },
            ],
        },
    ];
    const out = flattenTagGroups("wy", groups);
    assert.deepEqual(
        out.map((item) => item.name),
        ["华语", "摇滚"],
    );
    assert.equal(out[0].key, "wy:华语");
    assert.equal(out[0].group, "语种");
    assert.equal(out[1].group, "风格");
});

test("flattenTagGroups：空 / 未知输入返回空数组（不抛错）", () => {
    assert.deepEqual(flattenTagGroups("wy", undefined), []);
    assert.deepEqual(flattenTagGroups("wy", []), []);
});

test("orderTagCandidates：权重降序 → 最久没抓优先 → 同段按 key 升序", () => {
    const a = candidate("wy", "A");
    const b = candidate("wy", "B");
    const c = candidate("wy", "C");
    const d = candidate("wy", "D");
    const hints = new Map([
        [a.key, { weight: 1.5, updatedAt: 300 }],
        [b.key, { weight: 1.5, updatedAt: 100 }],
        [c.key, { weight: -0.5, updatedAt: 0 }],
        // d 没有任何提示 → 视为 0 权重、从未抓过
    ]);
    const out = orderTagCandidates([a, b, c, d], hints);
    assert.deepEqual(
        out.map((item) => item.tagId),
        ["B", "A", "D", "C"],
    );
});

test("orderTagCandidates：游标只影响同权重同时间的段（不破坏权重优先级）", () => {
    const a = candidate("wy", "A");
    const b = candidate("wy", "B");
    const c = candidate("wy", "C");
    const heavy = candidate("wy", "Z");
    const hints = new Map([[heavy.key, { weight: 1.2, updatedAt: 0 }]]);
    // 游标在 B：B 之后是 C，所以 B 这一段轮转成 C, A, B
    const out = orderTagCandidates([a, b, c, heavy], hints, "wy:B");
    assert.deepEqual(
        out.map((item) => item.tagId),
        ["Z", "C", "A", "B"],
    );
    // 高权重标签永远在第一个（游标在它身上也不会被顶下去）
    const rotated = orderTagCandidates([a, b, c, heavy], hints, "wy:Z");
    assert.equal(rotated[0].tagId, "Z");
});

test("orderTagCandidates：空输入 / 游标不存在时顺序确定", () => {
    assert.deepEqual(orderTagCandidates([], undefined), []);
    const a = candidate("wy", "A");
    const b = candidate("wy", "B");
    const out = orderTagCandidates([b, a], undefined, "wy:不存在");
    assert.deepEqual(
        out.map((item) => item.tagId),
        ["A", "B"],
    );
});

test("interleaveTagCandidates：两家交叉，短的一家不饿死长的", () => {
    const wy = [candidate("wy", "w1"), candidate("wy", "w2"), candidate("wy", "w3")];
    const tx = [candidate("tx", "t1")];
    assert.deepEqual(
        interleaveTagCandidates([wy, tx]).map((item) => item.tagId),
        ["w1", "t1", "w2", "w3"],
    );
    assert.deepEqual(interleaveTagCandidates([[], []]), []);
});

test("seedWeightOfPlayCount：听 3 次封顶 1.0，非法输入为 0", () => {
    assert.equal(seedWeightOfPlayCount(0), 0);
    assert.equal(seedWeightOfPlayCount(-2), 0);
    assert.equal(seedWeightOfPlayCount(Number.NaN), 0);
    assert.equal(seedWeightOfPlayCount(1), 1 / 3);
    assert.equal(seedWeightOfPlayCount(3), 1);
    assert.equal(seedWeightOfPlayCount(100), 1);
});

test("mergeSeeds：同一首歌重复出现取较大权重（不叠加）", () => {
    const out = mergeSeeds([
        { key: "wy|1", weight: 0.4 },
        { key: "wy|1", weight: 1 },
        { key: "wy|2", weight: 0 },
        { key: "", weight: 1 },
    ]);
    assert.equal(out.size, 1);
    assert.equal(out.get("wy|1"), 1);
});

test("accumulateTagWeights：种子权重累加到它带的每个标签", () => {
    const raw = accumulateTagWeights(
        [
            { key: "wy|1", weight: 1 },
            { key: "wy|2", weight: 1 / 3 },
        ],
        [
            { key: "wy|1", tags: ["wy:华语", "wy:摇滚"] },
            { key: "wy|2", tags: ["wy:华语"] },
            { key: "wy|3", tags: ["wy:流行"] }, // 不是种子，不计
        ],
    );
    assert.equal(raw.get("wy:华语")?.raw, 1 + 1 / 3);
    assert.equal(raw.get("wy:华语")?.hits, 2);
    assert.equal(raw.get("wy:摇滚")?.raw, 1);
    assert.equal(raw.get("wy:摇滚")?.hits, 1);
    assert.equal(raw.has("wy:流行"), false);
});

test("accumulateTagWeights：0 输入返回空 Map", () => {
    assert.equal(accumulateTagWeights([], [{ key: "wy|1", tags: ["wy:华语"] }]).size, 0);
    assert.equal(accumulateTagWeights([{ key: "wy|1", weight: 1 }], []).size, 0);
});

test("accumulateTagWeights：同歌手兜底 —— 精确没命中时拿同歌手的标签 × 0.5", () => {
    const rows = [
        { key: "wy|1", tags: ["wy:华语"], song: { artist: "周杰伦" } },
        { key: "wy|2", tags: ["wy:摇滚"], song: { artist: "周杰伦" } },
    ];
    // 种子的歌没被抓到（首轮的常态），只能靠歌手
    const raw = accumulateTagWeights([{ key: "wy|999", weight: 1, artist: "周杰伦" }], rows);
    assert.equal(raw.get("wy:华语")?.raw, 0.5);
    assert.equal(raw.get("wy:摇滚")?.raw, 0.5);
    assert.equal(raw.get("wy:华语")?.hits, 1);
});

test("accumulateTagWeights：精确命中优先，不再叠加同歌手兜底", () => {
    const rows = [{ key: "wy|1", tags: ["wy:华语"], song: { artist: "周杰伦" } }];
    // 种子同时命中 key 和歌手 → 只按精确口径加 1，不是 1 + 0.5
    const raw = accumulateTagWeights(
        [{ key: "wy|1", weight: 1, artist: "周杰伦" }],
        rows,
    );
    assert.equal(raw.get("wy:华语")?.raw, 1);
    assert.equal(raw.get("wy:华语")?.hits, 1);
});

test("accumulateTagWeights：同歌手兜底按标签去重（多产歌手不会刷爆权重）", () => {
    const rows = [
        { key: "wy|1", tags: ["wy:华语"], song: { artist: "周杰伦" } },
        { key: "wy|2", tags: ["wy:华语"], song: { artist: "周杰伦" } },
        { key: "wy|3", tags: ["wy:华语"], song: { artist: "周杰伦" } },
    ];
    const raw = accumulateTagWeights([{ key: "wy|9", weight: 1, artist: "周杰伦" }], rows);
    // 3 首歌都带「华语」，兜底只加一次 0.5
    assert.equal(raw.get("wy:华语")?.raw, 0.5);
    assert.equal(raw.get("wy:华语")?.hits, 1);
});

test("accumulateTagWeights：多歌手拆分后任一人命中都算", () => {
    const rows = [{ key: "wy|1", tags: ["wy:流行"], song: { artist: "A / B" } }];
    // 池子里的歌手串是 `A / B`，种子只有 `B`（或 `A`）都能命中
    assert.equal(
        accumulateTagWeights([{ key: "wy|9", weight: 1, artist: "B" }], rows).get("wy:流行")?.raw,
        0.5,
    );
    assert.equal(
        accumulateTagWeights([{ key: "wy|9", weight: 1, artist: "a" }], rows).get("wy:流行")?.raw,
        0.5,
    );
    // 全角 / 大小写差异也能归一（NFKC + 小写由 splitArtists 负责）
    assert.equal(
        accumulateTagWeights([{ key: "wy|9", weight: 1, artist: "Ａ" }], rows).get("wy:流行")?.raw,
        0.5,
    );
});

test("accumulateTagWeights：种子没歌手名时不做兜底", () => {
    const rows = [{ key: "wy|1", tags: ["wy:华语"], song: { artist: "周杰伦" } }];
    assert.equal(accumulateTagWeights([{ key: "wy|9", weight: 1 }], rows).size, 0);
});

test("accumulateTagWeights：种子数组里同一个 key 出现两次也只兜底一次", () => {
    const rows = [{ key: "wy|1", tags: ["wy:华语"], song: { artist: "周杰伦" } }];
    const raw = accumulateTagWeights(
        [
            { key: "wy|9", weight: 0.4, artist: "周杰伦" },
            { key: "wy|9", weight: 0.4, artist: "周杰伦" },
        ],
        rows,
    );
    assert.equal(raw.get("wy:华语")?.raw, 0.2);
});

test("accumulateTagWeights：精确与兜底同时存在时各组独立累加", () => {
    const rows = [
        { key: "wy|1", tags: ["wy:华语"], song: { artist: "周杰伦" } },
        { key: "wy|2", tags: ["wy:摇滚"], song: { artist: "周杰伦" } },
    ];
    const raw = accumulateTagWeights(
        [
            { key: "wy|1", weight: 1, artist: "周杰伦" },
            { key: "wy|9", weight: 0.6, artist: "周杰伦" },
        ],
        rows,
    );
    // 精确：华语 +1；兜底：周杰伦名下 {华语,摇滚} 各 +0.3
    assert.equal(raw.get("wy:华语")?.raw, 1.3);
    assert.equal(raw.get("wy:摇滚")?.raw, 0.3);
});

test("normalizeTagWeights：raw 最高的拿 +2，其余按比例", () => {
    const out = normalizeTagWeights(
        new Map([
            ["wy:A", { raw: 4, hits: 4 }],
            ["wy:B", { raw: 2, hits: 2 }],
            ["wy:C", { raw: 1, hits: 1 }],
        ]),
    );
    assert.equal(out.get("wy:A"), 2);
    assert.equal(out.get("wy:B"), 1);
    assert.equal(out.get("wy:C"), 0.5);
});

test("normalizeTagWeights：maxRaw 为 0 时返回空 Map", () => {
    assert.equal(normalizeTagWeights(new Map([["wy:A", { raw: 0, hits: 0 }]])).size, 0);
    assert.equal(normalizeTagWeights(new Map()).size, 0);
});

test("planTagWeights：没有历史行时直接取种子权重", () => {
    const plan = planTagWeights(new Map([["wy:A", { raw: 3, hits: 2 }]]), []);
    assert.deepEqual(plan.get("wy:A"), { weight: 2, seedHits: 2 });
});

test("planTagWeights：上一轮也是种子算的 → 0.6 新 + 0.4 旧", () => {
    const plan = planTagWeights(
        new Map([["wy:A", { raw: 1, hits: 1 }]]),
        [weightRow("wy", "A", 2, 5)],
    );
    // seedWeight = 2 * 1 / 1 = 2 → 0.6*2 + 0.4*2 = 2
    assert.equal(plan.get("wy:A")?.weight, 2);
    // 旧权重比新种子低时才看得出混合
    const diluted = planTagWeights(
        new Map([
            ["wy:A", { raw: 2, hits: 2 }],
            ["wy:B", { raw: 1, hits: 1 }],
        ]),
        [weightRow("wy", "B", -1, 3)],
    );
    // B 的 seedWeight = 2*1/2 = 1 → 0.6*1 + 0.4*(-1) = 0.2
    assert.ok(Math.abs((diluted.get("wy:B")?.weight as number) - 0.2) < 1e-9);
});

test("planTagWeights：只有用户反馈的行（seedHits=0）一个字节都不动", () => {
    const plan = planTagWeights(
        new Map([["wy:A", { raw: 1, hits: 1 }]]),
        [weightRow("wy", "A", -1.4, 0)],
    );
    assert.deepEqual(plan.get("wy:A"), { weight: -1.4, seedHits: 0 });
});

test("planTagWeights：历史行权重为 0（从未反馈）时取种子权重", () => {
    const plan = planTagWeights(
        new Map([["wy:A", { raw: 1, hits: 1 }]]),
        [weightRow("wy", "A", 0, 0)],
    );
    assert.deepEqual(plan.get("wy:A"), { weight: 2, seedHits: 1 });
});

test("clampWeight：钳进 [-2, 2]，非有限数为 0", () => {
    assert.equal(clampWeight(3), 2);
    assert.equal(clampWeight(-3), -2);
    assert.equal(clampWeight(0.4), 0.4);
    assert.equal(clampWeight(Number.NaN), 0);
    assert.equal(clampWeight(Number.POSITIVE_INFINITY), 0);
});

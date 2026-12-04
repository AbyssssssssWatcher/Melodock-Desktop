/**
 * @file __tests__/cross-match-r3.test.ts
 * @description
 * R3「跨平台匹配 + 酷我入池 + 歌手别名」的验收用例（对应任务书 6 条验收）。
 *
 * 1. 多歌手：第一位歌手搜不到时，用第二位歌手能搜到；
 * 2. 歌名带括号 / 后缀不影响（核心名相同 + 时长接近 → 命中）；
 * 3. 徐化文 vs 四熹丸子（歌名相同、时长相近、歌手不同）→ 弱匹配命中；
 * 4. Live / 伴奏 版本词不一致 → 硬拒绝；
 * 5. 酷我 `kw` 在候选池，且自身平台失败后可命中；
 * 6. 强匹配优先于弱匹配（同一批候选里弱在前、强在后，取强）。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/cross-match-r3.test.ts`
 */
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
    clearCrossMatchCache,
    matchMusicItem,
    WJ_ERROR_NO_CROSS_MATCH,
    type ICrossMatchDeps,
} from "../cross-match";
import { getPlatformPriority } from "../platform-priority";
import {
    resolveMusicUrl,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
} from "../resolve-orchestrator";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";
import { toMusicInfo } from "../music-info";

beforeEach(() => {
    clearCrossMatchCache();
});

test("[R3-①] 多歌手：第一位歌手搜不到时，第二位歌手能搜到", async () => {
    const keywords: string[] = [];
    const search: NonNullable<ICrossMatchDeps["search"]> = async (_platform, keyword) => {
        keywords.push(keyword);
        if (keyword.includes("王馨悦")) {
            return [{ id: "tx-jiewang", title: "戒网", artist: "村西/王馨悦", duration: 240 }];
        }
        return [];
    };
    const result = await matchMusicItem(
        { platform: "qishui", id: "q", title: "戒网", artist: "村西/王馨悦", duration: 240 },
        "tx",
        { search },
    );
    assert.deepEqual(result.matched, { platform: "tx", id: "tx-jiewang" });
    assert.equal(result.matchLevel, "strong");
    assert.deepEqual(keywords, ["戒网 村西", "戒网 王馨悦"], "第一位歌手空结果后应回退到第二位歌手");
});

test("[R3-②] 歌名带括号 / 后缀不影响（核心名相同 + 时长接近 → 命中）", async () => {
    const result = await matchMusicItem(
        { platform: "qishui", id: "q", title: "摘（Leaves fall, dreams rise）", artist: "陈抒妮", duration: 200 },
        "wy",
        {
            search: async () => [{ id: "wy-zhai", title: "摘", artist: "陈抒妮", duration: 202 }],
        },
    );
    assert.deepEqual(result.matched, { platform: "wy", id: "wy-zhai" });
    assert.equal(result.matchLevel, "strong");
});

test("[R3-③] 徐化文 vs 四熹丸子：歌名相同、时长相近、歌手不同 → 弱匹配命中", async () => {
    const result = await matchMusicItem(
        { platform: "qishui", id: "q", title: "秋风", artist: "徐化文", duration: 200 },
        "kg",
        {
            search: async () => [{ id: "kg-qiufeng", title: "秋风", artist: "四熹丸子", duration: 201 }],
        },
    );
    assert.deepEqual(result.matched, { platform: "kg", id: "kg-qiufeng" });
    assert.equal(result.matchLevel, "weak", "真名 / 艺名应视为同一歌手，走弱匹配");
});

test("[R3-④] Live / 伴奏 版本词不一致 → 硬拒绝（不得放宽）", async () => {
    for (const variant of ["晴天 (Live)", "晴天【伴奏】"]) {
        const result = await matchMusicItem(
            { platform: "qishui", id: "q", title: "晴天", artist: "周杰伦", duration: 269 },
            "wy",
            {
                search: async () => [{ id: "wy-live", title: variant, artist: "周杰伦", duration: 269 }],
            },
        );
        assert.equal(result.matched, null, `${variant} 不应命中`);
        assert.equal(result.code, WJ_ERROR_NO_CROSS_MATCH);
    }
});

test("[R3-⑤] 酷我 kw 进入候选池，且自身平台失败后可命中", async () => {
    // 候选池：wy 在最前，且包含 kw（R3 要求纳入酷我）
    const pool = getPlatformPriority({ platform: "wy" });
    assert.equal(pool[0], "wy");
    assert.ok(pool.includes("kw"), `候选池应包含 kw，实际 ${pool.join(",")}`);

    // 端到端：wy 源全部失败 → 继续尝试 → kw 源出地址
    const deps = makeOrchestratorDeps(
        [
            { ...makeSource("wy"), sourceId: "s1::wy" },
            { ...makeSource("kw"), sourceId: "s1::kw" },
        ],
        async (_source, params) => {
            if (params.platform === "wy") {
                throw new Error("wy 源取址失败");
            }
            return "https://cdn.example/kw.mp3";
        },
    );
    const result = await resolveMusicUrl(
        {
            item: { platform: "wy", id: "100", title: "戒网", artist: "村西/王馨悦", duration: 240 },
            quality: "standard",
            crossPlatformResolve: true,
        },
        deps,
    );
    assert.equal(result.ok, true, "wy 失败后应能跨到 kw 命中");
    if (result.ok) {
        assert.equal(result.actualPlatform, "kw");
    }
});

test("[R3-⑥] 强匹配优先于弱匹配（弱候选排在前面也不选它）", async () => {
    const result = await matchMusicItem(
        { platform: "qishui", id: "q", title: "晴天", artist: "周杰伦", duration: 269 },
        "wy",
        {
            search: async () => [
                { id: "weak-first", title: "晴天", artist: "翻唱歌手", duration: 269 },
                { id: "strong-second", title: "晴天", artist: "周杰伦", duration: 270 },
            ],
        },
    );
    assert.deepEqual(result.matched, { platform: "wy", id: "strong-second" });
    assert.equal(result.matchLevel, "strong");
});

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------

/**
 * 造一个源。
 *
 * @param sourceKey 平台 key
 * @returns 源
 */
function makeSource(sourceKey: string): IOrchestratorSource {
    return {
        sourceId: `s1::${sourceKey}`,
        sourceKey,
        scriptId: "s1",
        scriptName: `脚本-${sourceKey}`,
        enabled: true,
        order: 0,
        qualities: ["standard", "high"],
        supportsMusicUrl: true,
    };
}

/**
 * 造编排依赖（探测 / 脚本调用 / 匹配全部 mock，只留真实的平台循环）。
 *
 * @param sources 可用源
 * @param callMusicUrl 取址实现
 * @returns 编排依赖
 */
function makeOrchestratorDeps(
    sources: IOrchestratorSource[],
    callMusicUrl: IResolveOrchestratorDeps["callMusicUrl"],
): IResolveOrchestratorDeps {
    return {
        getSources: (platform) => sources.filter((source) => source.sourceKey === platform),
        callMusicUrl,
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        matchMusicItem: async (_item, target) => ({
            matched: { platform: target, id: `cross-${target}` },
            message: "mock 命中",
        }),
        probe: async () => ({ ok: true, verdict: "ok", fromCache: false }),
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
    };
}

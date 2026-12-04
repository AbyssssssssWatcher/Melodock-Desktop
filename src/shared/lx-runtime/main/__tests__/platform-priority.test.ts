/**
 * @file 平台优先级 + 跨平台三级匹配 单测（T07 验收 11 / 13 + R3）
 * @description
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/platform-priority.test.ts`
 *
 * - 平台优先级写反会导致"tx 歌先去 wy 搜"，静默多花一次跨平台请求；
 * - `isSameSong` 只判强匹配，弱匹配置信度更低，不进这个"严格"判据。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { getPlatformPriority, needsCrossMatch, UNIVERSAL_POOL } from "../platform-priority";
import {
    isSameSong,
    splitArtists,
    isPlaceholderArtist,
    matchMusicItem,
    clearCrossMatchCache,
    crossMatchCacheSize,
    getNormTitle,
} from "../cross-match";

/** R3 + T5a 通用池完整顺序（顺序即优先级，mg 末尾追加；W4 起 mg 同时是跨平台匹配目标） */
const POOL = ["wy", "tx", "kg", "kw", "qishui", "bodian", "mg"];

test("[11] 通用池顺序被锁定：mg 只在末尾追加，既有六家顺序不动", () => {
    assert.deepEqual([...UNIVERSAL_POOL], POOL);
    assert.equal(UNIVERSAL_POOL.includes("mg"), true, "T5a 要求通用池纳入咪咕");
    assert.equal(UNIVERSAL_POOL[UNIVERSAL_POOL.length - 1], "mg", "mg 必须只在末尾追加");
});

test("[11] 平台优先级：wy 歌 → wy 最前，其余按通用池", () => {
    assert.deepEqual(getPlatformPriority({ platform: "wy" }), ["wy", ...POOL.filter((p) => p !== "wy")]);
});

test("[11] 平台优先级：tx 歌 → **tx 必须最前**（写反 = bug）", () => {
    assert.deepEqual(getPlatformPriority({ platform: "tx" }), ["tx", ...POOL.filter((p) => p !== "tx")]);
});

test("[11] 平台优先级：kg 歌 → kg 最前，其余按通用池", () => {
    assert.deepEqual(getPlatformPriority({ platform: "kg" }), ["kg", ...POOL.filter((p) => p !== "kg")]);
});

test("[11] 平台优先级：**酷我 kw 在通用池内**，且自身恒在第一", () => {
    assert.ok(UNIVERSAL_POOL.includes("kw"), "R3 要求通用池纳入酷我");
    assert.deepEqual(getPlatformPriority({ platform: "kw" }), ["kw", ...POOL.filter((p) => p !== "kw")]);
    // 外部平台（汽水 / 波点 / 咪咕 / 自定义）同样拥有完整通用池
    for (const platform of ["qishui", "bodian", "mg", "some-custom"]) {
        const order = getPlatformPriority({ platform });
        assert.deepEqual(order, [platform, ...POOL.filter((p) => p !== platform)], `${platform} 的兜底顺序不对`);
        assert.equal(new Set(order).size, order.length, `${platform} 出现重复平台`);
    }
});

test("[11] 平台优先级：关闭跨平台时外部平台只返回自身", () => {
    assert.deepEqual(getPlatformPriority({ platform: "qishui" }, { crossPlatformResolve: false }), ["qishui"]);
    assert.deepEqual(getPlatformPriority({ platform: "wy" }, { crossPlatformResolve: false }), ["wy"]);
});

test("[11] 平台优先级：enabledPlatforms 白名单只保留已启用平台；关闭自身平台则跳过自身", () => {
    // 自身在启用列表 → 自身第一
    assert.deepEqual(
        getPlatformPriority({ platform: "wy" }, { enabledPlatforms: ["wy", "tx"] }),
        ["wy", "tx"],
    );
    // 自身被关闭（qishui 属通用池但不在白名单）→ 跳过自身，从白名单顺序开始
    assert.deepEqual(
        getPlatformPriority({ platform: "qishui" }, { enabledPlatforms: ["wy", "tx"] }),
        ["wy", "tx"],
    );
    // 关闭自身 wy → 从第一个启用平台开始
    assert.deepEqual(
        getPlatformPriority({ platform: "wy" }, { enabledPlatforms: ["tx", "kg"] }),
        ["tx", "kg"],
    );
    // 通用池之外的**自定义平台**不受白名单约束（兼容旧自定义源）
    assert.deepEqual(
        getPlatformPriority({ platform: "some-custom" }, { enabledPlatforms: ["wy", "tx"] }),
        ["some-custom", "wy", "tx"],
    );
    // T5a：mg 已属通用池 → 与其它池内平台同语义：不在白名单里就跳过自身
    assert.deepEqual(
        getPlatformPriority({ platform: "mg" }, { enabledPlatforms: ["wy", "tx"] }),
        ["wy", "tx"],
    );
    assert.deepEqual(
        getPlatformPriority({ platform: "mg" }, { enabledPlatforms: ["mg", "wy"] }),
        ["mg", "wy"],
    );
});

test("[P3] 全部平台关闭（enabledPlatforms=[]）→ 返回空候选，绝不回退全部启用（§7.4 零请求）", () => {
    // 空数组 ≠ 不传：必须是「全关」语义
    assert.deepEqual(getPlatformPriority({ platform: "wy" }, { enabledPlatforms: [] }), []);
    assert.deepEqual(getPlatformPriority({ platform: "qishui" }, { enabledPlatforms: [] }), []);
    // 反例对照：不传 options 仍是全平台基线（历史行为不受影响）
    assert.deepEqual(getPlatformPriority({ platform: "wy" }), ["wy", ...POOL.filter((p) => p !== "wy")]);
});

test("[11] 平台优先级：platformOrder 生效（未列出的按基线追加末尾）", () => {
    assert.deepEqual(
        getPlatformPriority(
            { platform: "wy" },
            { platformOrder: ["kg", "tx", "wy", "kw", "qishui", "bodian"] },
        ),
        ["wy", "kg", "tx", "kw", "qishui", "bodian", "mg"],
    );
    // 只给部分顺序 → 缺项按 UNIVERSAL_POOL 追加（含末尾的 mg）
    assert.deepEqual(
        getPlatformPriority({ platform: "wy" }, { platformOrder: ["kg"] }),
        ["wy", "kg", "tx", "kw", "qishui", "bodian", "mg"],
    );
});

test("[11] 平台优先级：去重（自定义平台等于 wy 时不许出现两次）", () => {
    const order = getPlatformPriority({ platform: "wy" });
    assert.equal(new Set(order).size, order.length);
});

test("[11] 平台优先级：空 platform → 通用池且记 warning，不抛错", () => {
    const warnings: string[] = [];
    const order = getPlatformPriority({ platform: "  " }, { onWarn: (message) => warnings.push(message) });
    assert.deepEqual(order, [...POOL]);
    assert.equal(warnings.length, 1);
});

test("[11] 同平台不需要跨平台匹配，跨平台才需要", () => {
    assert.equal(needsCrossMatch("tx", "tx"), false);
    assert.equal(needsCrossMatch("tx", "wy"), true);
});

test("[13] 强匹配：歌名+歌手+时长全中才算同一首", () => {
    const source = { title: "晴天", artist: "周杰伦", duration: 269 };
    assert.equal(isSameSong(source, { title: "晴天", artist: "周杰伦", duration: 271 }).matched, true);
});

test("[13] 只差一个字 → `isSameSong` 不算强匹配（弱匹配另判）", () => {
    const result = isSameSong({ title: "晴天", artist: "周杰伦", duration: 269 }, {
        title: "晴夭",
        artist: "周杰伦",
        duration: 269,
    });
    assert.equal(result.matched, false);
});

test("[13] 同名不同版本（Live）→ 不匹配", () => {
    const result = isSameSong({ title: "晴天", artist: "周杰伦", duration: 269 }, {
        title: "晴天 (Live)",
        artist: "周杰伦",
        duration: 269,
    });
    assert.equal(result.matched, false);
});

test("[13] 时长差 > 强匹配阈值 → 不匹配", () => {
    const result = isSameSong({ title: "晴天", artist: "周杰伦", duration: 269 }, {
        title: "晴天",
        artist: "周杰伦",
        duration: 300,
    });
    assert.equal(result.matched, false);
    assert.match(String(result.reason), /时长差/);
});

test("[13] 歌手交集：多位歌手里有一个完全相等即可", () => {
    assert.deepEqual(splitArtists("周杰伦/费玉清"), ["周杰伦", "费玉清"]);
    const result = isSameSong(
        { title: "千里之外", artist: "周杰伦/费玉清", duration: 275 },
        { title: "千里之外", artist: "费玉清", duration: 275 },
    );
    assert.equal(result.matched, true);
});

test("[13] 占位歌手（群星/未知/见封面）不参与匹配", () => {
    assert.equal(isPlaceholderArtist("群星"), true);
    assert.equal(isPlaceholderArtist("见封面"), true);
    assert.equal(isPlaceholderArtist("周杰伦"), false);
    const result = isSameSong({ title: "某合辑曲", artist: "群星", duration: 200 }, {
        title: "某合辑曲",
        artist: "群星",
        duration: 200,
    });
    assert.equal(result.matched, false);
});

test("[13] 歌名归一化保留括号（版本信息不能丢）", () => {
    assert.equal(getNormTitle("晴天 (Live)"), "晴天(live)");
    assert.notEqual(getNormTitle("晴天 (Live)"), getNormTitle("晴天"));
});

test("[13] 命中缓存 24h；null 不缓存（一次抖动不能把歌永久判死）", async () => {
    clearCrossMatchCache();
    let calls = 0;
    const deps = {
        search: async () => {
            calls += 1;
            return [{ id: "c1", title: "晴天", artist: "周杰伦", duration: 269 }];
        },
    };
    const item = { platform: "tx", id: "m1", title: "晴天", artist: "周杰伦", duration: 269 };

    const first = await matchMusicItem(item, "wy", deps);
    assert.equal(first.matched?.id, "c1");
    assert.equal(calls, 1);

    const second = await matchMusicItem(item, "wy", deps);
    assert.equal(second.fromCache, true);
    assert.equal(calls, 1, "命中缓存后不应再搜索");

    const emptyDeps = { search: async () => [] as Array<{ id: string; title: string; artist: string }> };
    const missItem = { platform: "tx", id: "m2", title: "不存在", artist: "无人", duration: 100 };
    const miss1 = await matchMusicItem(missItem, "wy", emptyDeps);
    const miss2 = await matchMusicItem(missItem, "wy", emptyDeps);
    assert.equal(miss1.matched, null);
    assert.equal(miss1.code, "WJ-1011");
    assert.equal(miss2.fromCache, false, "null 结果不得缓存");
    assert.equal(crossMatchCacheSize(), 1, "缓存里只应有命中那条");
});

/**
 * @file common/__tests__/platform-alias.test.ts
 * @description
 * `canonicalPlatformKey` 单测（T5b，计划 §3.5-J）。
 *
 * 这条纯函数是「汽水两首歌播不出来」的根因修复点之一：
 * 脚本声明 `qs`、歌曲 `platform` 是 `qishui`，精确字符串比较必然匹配不到源。
 *
 * 验收口径：
 * 1. 已知别名全部映射正确（qs/netEase/qq/kugou/kuwo/migu）；
 * 2. 大小写 / 首尾空白归一（`" QS "` → `qishui`）；
 * 3. **未知 key 原样返回**（不猜测、不误伤自定义平台）；
 * 4. 空串原样返回空串。
 *
 * 运行：`npx tsx --test src/common/__tests__/platform-alias.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { PLATFORM_KEY_ALIASES, canonicalPlatformKey } from "../platform-alias";

test("[T5b] 已知官方别名：qs → qishui（汽水根因）及其余别名", () => {
    assert.equal(canonicalPlatformKey("qs"), "qishui");
    assert.equal(canonicalPlatformKey("netease"), "wy");
    assert.equal(canonicalPlatformKey("qq"), "tx");
    assert.equal(canonicalPlatformKey("kugou"), "kg");
    assert.equal(canonicalPlatformKey("kuwo"), "kw");
    assert.equal(canonicalPlatformKey("migu"), "mg");
});

test("[T5b] 大小写 / 首尾空白归一（查表不区分大小写）", () => {
    assert.equal(canonicalPlatformKey(" QS "), "qishui");
    assert.equal(canonicalPlatformKey("NetEase"), "wy");
    assert.equal(canonicalPlatformKey("\tQQ\n"), "tx");
    // 已经规范的 key 原样（小写后仍是自己）
    assert.equal(canonicalPlatformKey("  qishui "), "qishui");
    assert.equal(canonicalPlatformKey("wy"), "wy");
});

test("[T5b] 未知 key 不做任何映射（绝不猜测，避免误伤自定义平台）", () => {
    // 白名单里没有的官方 key / 自定义平台必须原样返回
    assert.equal(canonicalPlatformKey("bodian"), "bodian");
    assert.equal(canonicalPlatformKey("local"), "local");
    assert.equal(canonicalPlatformKey("bilibili"), "bilibili");
    assert.equal(canonicalPlatformKey("mycustom"), "mycustom");
    assert.equal(canonicalPlatformKey("s-1796182203592-3z4v"), "s-1796182203592-3z4v");
});

test("[T5b] 空串原样返回空串（调用方据此判定「没有平台」）", () => {
    assert.equal(canonicalPlatformKey(""), "");
    assert.equal(canonicalPlatformKey("   "), "");
});

test("[T5b] 白名单只包含 6 个已知别名（防止被悄悄扩充成猜测表）", () => {
    assert.deepEqual(Object.keys(PLATFORM_KEY_ALIASES).sort(), [
        "kugou",
        "kuwo",
        "migu",
        "netease",
        "qq",
        "qs",
    ]);
    assert.deepEqual(Object.values(PLATFORM_KEY_ALIASES).sort(), ["kg", "kw", "mg", "qishui", "tx", "wy"]);
    // 值必须已经是归一形态（避免别名指向另一个别名，产生二次映射）
    for (const value of Object.values(PLATFORM_KEY_ALIASES)) {
        assert.equal(canonicalPlatformKey(value), value, "别名值必须自洽（不可再被映射）");
    }
});
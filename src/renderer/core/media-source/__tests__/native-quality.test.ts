/**
 * @file renderer/core/media-source/__tests__/native-quality.test.ts
 * @description
 * R8 音质体系（脚本档位）：
 * ① 面板行来自脚本声明（未知 key 原样、按 9 档高低排序）；
 * ② 颜色 9 类 + 其余灰；
 * ③ 未设置偏好默认最高档；
 * ④ 选择走 exactNative（声明内 key）；
 * ⑤ 偏好映射往返（按 platform::scriptId）；
 * ⑥ 切歌不再自动全档位探测；
 * ⑦ 旧 currentQuality 兼容（原生 key → 合法四档）。
 *
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/native-quality.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
    buildNativeQualityPick,
    buildNativeQualityRows,
    pickDefaultNativeQuality,
    getNativeQualityPreference,
    readNativeQualityPreferenceFrom,
    resolveNativeQualitySelection,
    setNativeQualityPreference,
    upsertNativeQualityPreference,
} from "../native-quality";
import {
    NATIVE_QUALITY_COLOR,
    NATIVE_QUALITY_FALLBACK_COLOR,
    nativeQualityColor,
    nativeQualityToUserQuality,
    resolveQualityBadgeLabel,
} from "@/common/quality-meta";
import { AUTO_TIER_PROBE_ENABLED, maybeProbeNextTier } from "../next-tier-probe";

test("[R8-1] 面板行来自脚本声明：key 原文、未知 key 追加在后", () => {
    const rows = buildNativeQualityRows(["320k", "flac", "custom_x", "master", "flac"]);
    assert.deepEqual(
        rows.map((row) => row.key),
        ["master", "flac", "320k", "custom_x"],
        "已知 key 按 9 档从高到低，未知 key 原样追加且去重",
    );
    for (const row of rows) {
        assert.equal(row.label, row.key, "名称必须是 key 原文，不做中文映射");
    }
});

test("[R8-2] 颜色映射：9 类 + 其余灰", () => {
    assert.equal(nativeQualityColor("128k"), "#ffffff");
    assert.equal(nativeQualityColor("192k"), "#ffffff");
    assert.equal(nativeQualityColor("320k"), "#22c55e");
    assert.equal(nativeQualityColor("flac"), "#3b82f6");
    assert.equal(nativeQualityColor("flac24bit"), "#3b82f6");
    assert.equal(nativeQualityColor("hires"), "#a855f7");
    assert.equal(nativeQualityColor("atmos"), "#f97316");
    assert.equal(nativeQualityColor("master"), "#eab308");
    assert.equal(nativeQualityColor("jymaster"), "#ef4444");
    assert.equal(nativeQualityColor("custom_x"), NATIVE_QUALITY_FALLBACK_COLOR);
    assert.equal(nativeQualityColor(undefined), NATIVE_QUALITY_FALLBACK_COLOR);
    assert.equal(Object.keys(NATIVE_QUALITY_COLOR).length, 9, "恰好 9 个已知 key");
});

test("[R8-3] 未设置偏好时默认最高档；偏好命中用它", () => {
    assert.equal(pickDefaultNativeQuality(["128k", "flac", "master"]), "master");
    assert.equal(pickDefaultNativeQuality(["custom_low", "custom_high"]), "custom_low", "无已知 key 取首个");
    assert.equal(pickDefaultNativeQuality([]), undefined);

    assert.equal(resolveNativeQualitySelection(["128k", "flac", "master"], undefined), "master");
    assert.equal(resolveNativeQualitySelection(["128k", "flac", "master"], "flac"), "flac");
    assert.equal(
        resolveNativeQualitySelection(["128k", "flac", "master"], "320k"),
        "master",
        "偏好不在声明列表时回落最高档",
    );
});

test("[R8-4] 选择走 exactNative（声明内 key）", () => {
    assert.deepEqual(buildNativeQualityPick(["flac", "320k"], "flac"), {
        nativeQuality: "flac",
        userQuality: "high",
    });
    // 不在声明内（兜底四档行）：不传 exactNative，保留旧四档行为
    assert.deepEqual(buildNativeQualityPick(["flac", "320k"], "128k"), {
        nativeQuality: undefined,
        userQuality: "low",
    });
});

test("[R8-5] 原生档位偏好按 platform::scriptId 往返", () => {
    let map: Record<string, string> = {};
    map = upsertNativeQualityPreference(map, "tx", "script-a", "flac");
    map = upsertNativeQualityPreference(map, "tx", "script-b", "master");
    map = upsertNativeQualityPreference(map, "wy", "script-a", "320k");

    assert.equal(readNativeQualityPreferenceFrom(map, "tx", "script-a"), "flac");
    assert.equal(readNativeQualityPreferenceFrom(map, "tx", "script-b"), "master");
    assert.equal(readNativeQualityPreferenceFrom(map, "wy", "script-a"), "320k");
    assert.equal(readNativeQualityPreferenceFrom(map, "wy", "script-b"), undefined);
    // 不覆盖其它平台/脚本
    assert.equal(Object.keys(map).length, 3);
});

test("[R8-5b] 持久化往返：走 localStorage 的 nativeQualityPreference", () => {
    const store = new Map<string, string>();
    const original = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
        getItem: (key: string): string | null => (store.has(key) ? store.get(key)! : null),
        setItem: (key: string, value: string): void => void store.set(key, value),
        removeItem: (key: string): void => void store.delete(key),
    };
    try {
        setNativeQualityPreference("tx", "script-a", "flac");
        setNativeQualityPreference("tx", "script-b", "master");
        setNativeQualityPreference("wy", "script-a", "320k");

        assert.equal(getNativeQualityPreference("tx", "script-a"), "flac");
        assert.equal(getNativeQualityPreference("tx", "script-b"), "master");
        assert.equal(getNativeQualityPreference("wy", "script-a"), "320k");
        assert.equal(getNativeQualityPreference("wy", "script-b"), undefined);

        // 真正落盘为 JSON（与 currentQuality 同一偏好通道，重启后可直接读回）
        const raw = store.get("nativeQualityPreference");
        assert.ok(raw, "必须写入 nativeQualityPreference");
        assert.deepEqual(JSON.parse(raw!), {
            "tx::script-a": "flac",
            "tx::script-b": "master",
            "wy::script-a": "320k",
        });
    } finally {
        (globalThis as any).localStorage = original;
    }
});

test("[R8-6] 切歌默认不再自动全档位探测（可注入 spy 断言）", () => {
    assert.equal(AUTO_TIER_PROBE_ENABLED, false, "R8 默认关闭");
    const item = { platform: "tx", id: "m1", title: "t", artist: "a" } as IMusic.IMusicItem;
    const calls: IMusic.IMusicItem[] = [];
    maybeProbeNextTier(item, (next) => calls.push(next));
    assert.equal(calls.length, 0, "默认开关关闭时不应调用探测");
    // 证明守卫不是死代码：打开后确实会调用
    maybeProbeNextTier(item, (next) => calls.push(next), true);
    assert.equal(calls.length, 1);
    // 空下一首也不调用
    maybeProbeNextTier(null, (next) => calls.push(next), true);
    assert.equal(calls.length, 1);
});

test("[R8-7] 旧 currentQuality 兼容：原生 key 映射为合法四档", () => {
    const allowed = new Set(["low", "standard", "high", "super"]);
    for (const key of ["128k", "192k", "320k", "flac", "flac24bit", "hires", "atmos", "master", "jymaster", "custom_x"]) {
        const userQuality = nativeQualityToUserQuality(key);
        assert.ok(allowed.has(userQuality), `${key} 映射出的 ${userQuality} 必须是四档之一`);
    }
    // 原生 key 绝不会被当作四档展示：四档值本身不作为原生 key 返回
    assert.equal(resolveQualityBadgeLabel("high", "高品"), "高品");
});

test("[R8] 生产 UI 接线（静态契约，防「纯函数写了没接」）", () => {
    const hook = fs.readFileSync(
        path.resolve(process.cwd(), "src/renderer/core/media-source/useQualityMenu.ts"),
        "utf-8",
    );
    assert.match(hook, /buildNativeQualityRows\(declared\)/, "面板行必须来自脚本声明");
    assert.match(hook, /buildNativeQualityPick\(/, "选择必须计算 exactNative");
    assert.match(hook, /setNativeQualityPreference\(/, "选择必须持久化偏好");
    assert.match(hook, /setQuality\(target\.request!, native\)/, "必须走 setQuality + exactNative");
    assert.doesNotMatch(hook, /probeTiersForSong\(/, "R8 面板不再触发全档位探测");

    const bootstrap = fs.readFileSync(
        path.resolve(process.cwd(), "src/renderer/document/bootstrap.ts"),
        "utf-8",
    );
    assert.match(bootstrap, /maybeProbeNextTier\(next\)/, "切歌必须走带开关的探测入口");
    assert.doesNotMatch(bootstrap, /probeTiersForSong\(next\)/, "不得再直接自动探测下一首");
});
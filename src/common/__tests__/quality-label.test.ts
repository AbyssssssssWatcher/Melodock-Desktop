/**
 * @file common/__tests__/quality-label.test.ts
 * @description
 * R4-4/⑤：音质徽标展示真实 `nativeQuality`（原生档位），不是用户四档。
 *
 * 判据：
 * - `flac` → 无损、`master` → 母带、`320k` → 高品质、`128k` → 标准；
 * - 非法/四档脏值（`high`）→ 退回实测档位名，**绝不把 four-tier 当原生档位显示**；
 * - 生产 hook 真的调用该判据（静态契约），回退即红。
 *
 * 运行：`npx tsx --test src/common/__tests__/quality-label.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { nativeQualityLabel, resolveQualityBadgeLabel } from "../quality-meta";

test("[R4-5] 徽标显示 nativeQuality 原文（R8：不做中文映射）", () => {
    // R8 语义变更：面板/徽标直接显示脚本 key 原文
    assert.equal(resolveQualityBadgeLabel("128k", "未知"), "128k");
    assert.equal(resolveQualityBadgeLabel("320k", "未知"), "320k");
    assert.equal(resolveQualityBadgeLabel("flac", "未知"), "flac");
    assert.equal(resolveQualityBadgeLabel("flac24bit", "未知"), "flac24bit");
    assert.equal(resolveQualityBadgeLabel("hires", "未知"), "hires");
    assert.equal(resolveQualityBadgeLabel("master", "未知"), "master");
    assert.equal(resolveQualityBadgeLabel("jymaster", "未知"), "jymaster");
    // 未知原生 key 也原样显示（脚本自定义档位）
    assert.equal(resolveQualityBadgeLabel("custom-key", "未知"), "custom-key");
});

test("[R4-5] 不是已知原生 key（含四档脏值）→ 退回实测档位名", () => {
    assert.equal(nativeQualityLabel("high"), undefined, "四档值不是原生档位");
    assert.equal(nativeQualityLabel("super"), undefined);
    assert.equal(nativeQualityLabel(""), undefined);
    assert.equal(nativeQualityLabel(undefined), undefined);
    assert.equal(resolveQualityBadgeLabel("high", "高品"), "高品", "不能把 high 当原生档位显示");
    assert.equal(resolveQualityBadgeLabel(undefined, "未知"), "未知");
});

test("[R8] 生产音质菜单确实使用脚本档位/nativeQuality 判据（静态契约）", () => {
    const file = path.resolve(process.cwd(), "src/renderer/core/media-source/useQualityMenu.ts");
    const source = fs.readFileSync(file, "utf-8");
    // R8：面板行来自脚本声明；徽标只认**实测**（format/bytes 反推）
    assert.match(source, /buildNativeQualityRows\(declared\)/, "面板行必须来自脚本声明");
    assert.match(
        source,
        /inferNativeQualityFromMeasured\(/,
        "徽标必须用实测反推档位，不能读 meta.nativeQuality 旧值",
    );
    assert.doesNotMatch(source, /resolveMetaNative/, "不得再优先读 resolve meta 的 nativeQuality");
    assert.match(source, /label:\s*row\.label/, "原生行名称必须是 key 原文");
});
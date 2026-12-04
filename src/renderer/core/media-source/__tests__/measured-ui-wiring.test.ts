/**
 * @file renderer/core/media-source/__tests__/measured-ui-wiring.test.ts
 * @description
 * 音质标识失真修复（UI 侧静态契约）：
 * ① 面板不再用内置 6 档兜底；
 * ② 徽标/选中只认实测（`inferNativeQualityFromMeasured`），不读 `meta.nativeQuality` 旧脏值；
 * ③ 无实测时显示“未知”，不回落到脚本最高档。
 *
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/measured-ui-wiring.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const hook = fs.readFileSync(
    path.resolve(process.cwd(), "src/renderer/core/media-source/useQualityMenu.ts"),
    "utf-8",
);

test("[实测档位] 面板不再用 QUALITY_TIERS / 内置 6 档兜底", () => {
    assert.doesNotMatch(hook, /QUALITY_TIERS/, "不得再从内置 6 档生成兜底行");
    assert.match(hook, /label: "未知"/, "无脚本档位时必须显示“未知”");
    assert.match(hook, /disabled: true/, "“未知”行不可点");
});

test("[实测档位] 徽标只认实测，不读 meta.nativeQuality", () => {
    assert.match(hook, /inferNativeQualityFromMeasured\(/, "必须用实测参数反推档位");
    assert.doesNotMatch(hook, /resolveMetaNative/, "不得再优先读 resolve meta 的旧 nativeQuality");
    assert.doesNotMatch(
        hook,
        /resolveNativeQualitySelection\(declared, undefined\)/,
        "无实测时不得回落到脚本最高档",
    );
});
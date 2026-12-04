/**
 * @file renderer/core/downloader/__tests__/quality-plan.test.ts
 * @description
 * 「下载音质 → 取源请求计划」的换算规则。
 * 运行：`npx tsx --test src/renderer/core/downloader/__tests__/quality-plan.test.ts`
 *
 * ## 为什么这组断言值得写
 * 用户的原话是「下载音质档位和播放页的档位没有同步」，所以要钉住三件事：
 * 1. **「自动」必须真的等于播放**：起始档是最高档、退让策略取播放那份配置。
 *    这两条任一条写错，下载拿到的第一个档位就和播放不一样，用户立刻能感知。
 * 2. **显式档位要守住用户的选择**：起始档就是选的那一档，不能被悄悄抬高。
 * 3. **脏数据不许抛**：配置可能来自老备份 / 手改文件，最坏也只是回落「自动」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    QUALITY_TIERS,
    resolveDownloadQualityPlan,
} from "../quality-plan";
import { qualityKeys } from "@/common/constant";

test("档位顺序必须与 common/constant.ts 的 qualityKeys 一致（否则降档方向会反）", () => {
    assert.deepEqual([...QUALITY_TIERS], [...qualityKeys]);
    // 最高档是 super —— 自动模式的起点依赖这一点
    assert.equal(QUALITY_TIERS[QUALITY_TIERS.length - 1], "super");
});

test("auto：起始最高档 + 沿用播放的 whenQualityMissing", () => {
    const plan = resolveDownloadQualityPlan({
        defaultQuality: "auto",
        playWhenQualityMissing: "skip",
    });

    assert.equal(plan.auto, true);
    assert.equal(plan.startQuality, "super");
    assert.equal(plan.whenQualityMissing, "skip");
});

test("缺省（undefined）：等同 auto", () => {
    const plan = resolveDownloadQualityPlan({
        playWhenQualityMissing: "lower",
    });

    assert.equal(plan.auto, true);
    assert.equal(plan.startQuality, "super");
    assert.equal(plan.whenQualityMissing, "lower");
});

test("显式 high：起始就是 high，降档策略同样取播放那份", () => {
    const plan = resolveDownloadQualityPlan({
        defaultQuality: "high",
        playWhenQualityMissing: "skip",
    });

    assert.equal(plan.auto, false);
    assert.equal(plan.startQuality, "high");
    // 下载侧没有自己的「取不到时」了：显式档位也必须和播放一致
    assert.equal(plan.whenQualityMissing, "skip");
});

test("显式 low：不许被抬高成更高档（守住用户的选择）", () => {
    const plan = resolveDownloadQualityPlan({
        defaultQuality: "low",
        playWhenQualityMissing: "higher",
    });

    assert.equal(plan.auto, false);
    assert.equal(plan.startQuality, "low");
    // 起始档不被抬高，但降档/升档方向仍按播放设置走
    assert.equal(plan.whenQualityMissing, "higher");
});

test("非法值（脏数据 foo）：回落 auto 且不抛", () => {
    let plan: ReturnType<typeof resolveDownloadQualityPlan> | undefined;
    assert.doesNotThrow(() => {
        plan = resolveDownloadQualityPlan({
            // 配置文件被手改 / 老版本遗留的脏值
            defaultQuality: "foo" as unknown as IMusic.IQualityKey,
            playWhenQualityMissing: "baz",
        });
    });

    assert.equal(plan?.auto, true);
    assert.equal(plan?.startQuality, "super");
    // 播放配置也脏了 → 回落到最保守的 lower，而不是抛或变成 skip
    assert.equal(plan?.whenQualityMissing, "lower");
});

test("空字符串 / null 也按 auto 处理", () => {
    const empty = resolveDownloadQualityPlan({
        defaultQuality: "" as unknown as IMusic.IQualityKey,
    });
    assert.equal(empty.auto, true);
    assert.equal(empty.startQuality, "super");

    const nullish = resolveDownloadQualityPlan({
        defaultQuality: null as unknown as IMusic.IQualityKey,
    });
    assert.equal(nullish.auto, true);
    assert.equal(nullish.startQuality, "super");
});

test("播放配置缺失时 auto 的退让策略默认 lower", () => {
    const plan = resolveDownloadQualityPlan({ defaultQuality: "auto" });

    assert.equal(plan.auto, true);
    assert.equal(plan.whenQualityMissing, "lower");
});

test("每个合法档位都能原样作为起始档（不允许悄悄换成别的）", () => {
    for (const tier of QUALITY_TIERS) {
        const plan = resolveDownloadQualityPlan({
            defaultQuality: tier,
            playWhenQualityMissing: "lower",
        });
        assert.equal(plan.auto, false, `${tier} 应被视为显式档位`);
        assert.equal(plan.startQuality, tier);
    }
});

test("签名里不再有下载侧的 whenQualityMissing（死开关已删除）", () => {
    // 传了也必须是「被忽略的多余字段」，不能影响结果 —— 防止有人把死开关又接回来
    const plan = resolveDownloadQualityPlan({
        defaultQuality: "high",
        whenQualityMissing: "higher",
        playWhenQualityMissing: "lower",
    } as Parameters<typeof resolveDownloadQualityPlan>[0]);

    assert.equal(plan.startQuality, "high");
    assert.equal(plan.whenQualityMissing, "lower");
});

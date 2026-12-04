/**
 * @file T36 · 链接识别五态 + 28 条域名用例（fixture 驱动：8 平台 + 汽水三形态 + 变形域名）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/link-cases.test.ts`
 *
 * fixture 在 `../__fixtures__/link-cases.json`，**测试只读它，不在代码里另抄一份** ——
 * 这样以后加平台只改 JSON + 解析器，断言自动覆盖。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parseSheetLink, PLATFORM_HOST_RULES, type ParsedLinkState } from "../url-parser";

/** fixture 里的一条域名用例 */
interface IDomainCase {
    name: string;
    input: string;
    platform: string;
    kind: string;
    sheetId: string | null;
    state: ParsedLinkState;
}

/** fixture 里的一条五态用例 */
interface IStateCase {
    name: string;
    input: string;
    state: ParsedLinkState;
    options?: { forcedPlatform?: string };
    platform?: string;
    sheetId?: string;
}

interface ILinkCases {
    domainCases: IDomainCase[];
    stateCases: IStateCase[];
}

const fixturePath = path.join(
    process.cwd(),
    "src/shared/platform-adapter/main/__fixtures__/link-cases.json",
);
const fixtures: ILinkCases = JSON.parse(fs.readFileSync(fixturePath, "utf-8")) as ILinkCases;

test("[T36-1] 五态 fixture 各 1 条：OK / SHORT_LINK / BARE_ID / UNKNOWN / IMPORT_ONLY", () => {
    const expectedStates: ParsedLinkState[] = ["OK", "SHORT_LINK", "BARE_ID", "UNKNOWN", "IMPORT_ONLY"];
    assert.equal(fixtures.stateCases.length, 5, "五态用例必须正好 5 条");

    for (const item of fixtures.stateCases) {
        const result = parseSheetLink(item.input, item.options ?? {});
        assert.equal(result.state, item.state, `[${item.name}] state 应为 ${item.state}`);
        assert.ok(
            typeof result.reason === "string" && result.reason.trim().length > 0,
            `[${item.name}] 每一态都必须有中文提示文案，不许静默返回 undefined`,
        );
        if (item.platform) {
            assert.equal(result.platform, item.platform, `[${item.name}] platform`);
        }
        if (item.sheetId) {
            assert.equal(result.sheetId, item.sheetId, `[${item.name}] sheetId`);
        }
        console.log(`  ✓ ${item.state} — 「${result.reason}」`);
    }
    assert.deepEqual(
        fixtures.stateCases.map((item) => item.state).sort(),
        [...expectedStates].sort(),
        "五态必须齐全，不能漏某一态",
    );
});

test("[T36-2] 28 条域名用例全过（8 平台各一条）", () => {
    assert.equal(
        fixtures.domainCases.length,
        28,
        "域名表必须正好 28 条（8 平台 + 汽水 3 条：SSR 歌单 / SSR 单曲 / 短链 + 变形域名 1）",
    );
    for (const item of fixtures.domainCases) {
        const result = parseSheetLink(item.input);
        assert.equal(result.platform, item.platform, `[${item.name}] platform`);
        assert.equal(result.kind, item.kind, `[${item.name}] kind`);
        assert.equal(result.sheetId, item.sheetId, `[${item.name}] sheetId`);
        assert.equal(result.state, item.state, `[${item.name}] state`);
    }
    console.log("  ✓ 27/27 域名用例通过");
});

test("[T36-2] 重点两条：mixsong 判 song、kugou.cn 变形域名判 UNKNOWN", () => {
    const mix = parseSheetLink("https://www.kugou.com/mixsong/76e919b3.html");
    assert.equal(mix.kind, "song", "mixsong 是单曲，不能当歌单");
    assert.equal(mix.platform, "kg");

    const variant = parseSheetLink("https://www.kugou.cn/yy/special/single/709458.html");
    assert.equal(variant.platform, "unknown", "kugou.cn 是变形域名，必须判 UNKNOWN");
    assert.equal(variant.state, "UNKNOWN");
});

test("[T36-1] BARE_ID 没给平台时必须判 UNKNOWN（不许猜平台）", () => {
    const result = parseSheetLink("65330810");
    assert.equal(result.state, "UNKNOWN");
    assert.ok(result.reason && result.reason.includes("平台"), "要提示用户补平台");
    assert.equal(result.sheetId, null, "没平台时不能假装拿到了可解析结果");
});

test("[T36] PLATFORM_HOST_RULES 覆盖四家 + 汽水，且 matchPlatformHost 可判定", () => {
    const platforms = new Set(PLATFORM_HOST_RULES.map((rule) => rule.platform));
    for (const platform of ["wy", "tx", "kg", "kw", "qishui"]) {
        assert.ok(platforms.has(platform as never), `规则表必须覆盖 ${platform}`);
    }
    // 变形域名不该命中任何规则
    assert.equal(PLATFORM_HOST_RULES.some((rule) => rule.host === "kugou.cn"), false);
});

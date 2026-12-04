/**
 * @file 首页账号筛选 / 导入源 / 搜索筛选的**平台清单边界**守卫
 * @description
 * 运行：`npx tsx --test src/renderer/core/home-feed/__tests__/account-platform-scope.test.ts`
 *
 * ## 这一组用例守的是「顺手加进去」这类事故
 *
 * 用户 2026-11 拍板的边界：
 * 1. **首页账号筛选**（`ACCOUNT_CARD_PLATFORMS`）与**账号聚合**（`ACCOUNT_FEED_PLATFORMS`）
 *    加 `qishui` / `bodian`（1.2.0 起按上游映射接「我喜欢 + 我的歌单 + 推荐 + 电台」，
 *    波点还有收藏专辑；汽水专辑如实不支持）；
 * 2. **排行榜**（`toplist-view`）、**歌单漫游**（`recommend-sheets-view`）、
 *    **搜索结果筛选**（`search-platform.ts`）、**F 页搜索**（`FOLIA_SEARCH_PLATFORMS`）
 *    **一个都不能加**这两家（两家都没有榜单 / 歌单广场；搜索结果筛选明确不做）；
 * 3. **导入选择器**（`PlatformPicker`）要能看到波点 —— 但它读的是
 *    `listImportAdapters()`，不是 `listAdapters()`（后者是搜索 / 聚合的数据源），
 *    两边靠 `importSource` 能力位解耦（见 `shared/platform-adapter/main/registry.ts`）。
 *
 * 榜单 / 歌单漫游的平台清单是页面内的局部常量（没有导出），所以用**源码扫描**守卫；
 * 其余清单直接 import 断言，避免为了测试把常量提升成公共 API。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
    ACCOUNT_CARD_PLATFORMS,
    getLoggedInAccountPlatforms,
    resolveAccountCardPlatform,
} from "../account-cards";
import { ACCOUNT_FEED_PLATFORMS } from "@renderer/core/account-feed";
import {
    ALL_SEARCH_PLATFORMS,
    SEARCH_PLATFORM_OPTIONS,
} from "@renderer/pages/main-page/views/search-view/store/search-platform";
import { FOLIA_SEARCH_PLATFORMS } from "@renderer/core/folia/provider-search";

/** 本次新增的两家（任何「结果筛选」清单都不许出现） */
const NEW_ACCOUNT_PLATFORMS = ["qishui", "bodian"] as const;

/**
 * 读仓库内的源码文件（`run-tests.mjs` 以 `mf-desktop` 为 cwd 启动）。
 *
 * @param relativePath 相对 `mf-desktop` 的路径
 * @returns 文件内容
 */
function readSource(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf-8");
}

/* ------------------------------------------------------------------ */
/* 1. 首页筛选 / 账号聚合：必须包含两家                                   */
/* ------------------------------------------------------------------ */

test("[scope] 首页平台筛选清单包含汽水 / 波点", () => {
    for (const platform of NEW_ACCOUNT_PLATFORMS) {
        assert.ok(
            (ACCOUNT_CARD_PLATFORMS as readonly string[]).includes(platform),
            `ACCOUNT_CARD_PLATFORMS 缺少 ${platform}`,
        );
    }
    assert.deepEqual([...ACCOUNT_CARD_PLATFORMS], ["wy", "tx", "kg", "qishui", "bodian"]);
});

test("[scope] 账号聚合平台清单包含汽水 / 波点", () => {
    for (const platform of NEW_ACCOUNT_PLATFORMS) {
        assert.ok(
            (ACCOUNT_FEED_PLATFORMS as readonly string[]).includes(platform),
            `ACCOUNT_FEED_PLATFORMS 缺少 ${platform}`,
        );
    }
});

test("[scope] 只登录波点时，首页筛选能落到波点（不是 all、不是别的平台）", async () => {
    // 依赖注入不了 `getAccounts` 时走真实桥 → 直接断言纯函数口径
    assert.equal(resolveAccountCardPlatform("all", ["bodian"]), "bodian");
    assert.equal(resolveAccountCardPlatform("all", ["qishui"]), "qishui");
    // 不传桥时 `getLoggedInAccountPlatforms` 返回空数组（不崩）
    const list = await getLoggedInAccountPlatforms();
    assert.ok(Array.isArray(list));
});

/* ------------------------------------------------------------------ */
/* 2. 搜索结果筛选 / F 页搜索：必须不包含两家                             */
/* ------------------------------------------------------------------ */

test("[scope] 搜索结果筛选清单不含汽水 / 波点（汽水本来就只在导入源）", () => {
    for (const platform of NEW_ACCOUNT_PLATFORMS) {
        assert.equal(
            (ALL_SEARCH_PLATFORMS as readonly string[]).includes(platform),
            false,
            `搜索结果筛选清单不许包含 ${platform}`,
        );
    }
    // 兜底：UI 顺序表同样不含
    assert.deepEqual(
        SEARCH_PLATFORM_OPTIONS.map((option) => option.platform),
        ["tx", "wy", "kw", "kg"],
    );
});

test("[scope] F 页搜索来源清单不含汽水 / 波点", () => {
    for (const platform of NEW_ACCOUNT_PLATFORMS) {
        assert.equal(
            (FOLIA_SEARCH_PLATFORMS as readonly string[]).includes(platform),
            false,
            `FOLIA_SEARCH_PLATFORMS 不许包含 ${platform}`,
        );
    }
});

test("[scope] 排行榜 / 歌单漫游的平台分页不含汽水 / 波点（源码级守卫）", () => {
    const files = [
        "src/renderer/pages/main-page/views/toplist-view/index.tsx",
        "src/renderer/pages/main-page/views/recommend-sheets-view/index.tsx",
    ];
    for (const file of files) {
        const source = readSource(file);
        const line = source
            .split(/\r?\n/)
            .find((item) => item.includes("const PLATFORM_TABS") && item.includes("SheetPlatform"));
        assert.ok(line, `${file} 里找不到 PLATFORM_TABS 定义（本守卫需要更新）`);
        for (const platform of NEW_ACCOUNT_PLATFORMS) {
            assert.equal(
                line?.includes(`"${platform}"`) ?? false,
                false,
                `${file} 的 PLATFORM_TABS 不许包含 ${platform}`,
            );
        }
    }
});

/* ------------------------------------------------------------------ */
/* 3. 图标：筛选器要覆盖新增两家（否则 PlatformFilter 会抛错）            */
/* ------------------------------------------------------------------ */

test("[scope] 首页筛选器图标表已登记汽水 / 波点", () => {
    const source = readSource("src/renderer/components/PlatformFilter/platformLogos.ts");
    assert.ok(source.includes('accountLogo("qishui")'), "缺少汽水图标登记");
    assert.ok(source.includes('accountLogo("bodian")'), "缺少波点图标登记（用户确认用自绘近似图）");
});

/* ------------------------------------------------------------------ */
/* 4. 导入选择器：走 listImportAdapters（与搜索链路解耦）                 */
/* ------------------------------------------------------------------ */

test("[scope] 导入选择器读 listImportAdapters，而不是 listAdapters（源码级守卫）", () => {
    const source = readSource(
        "src/renderer/pages/main-page/views/import-sheet-view/components/PlatformPicker/index.tsx",
    );
    assert.ok(
        source.includes("PlatformAdapter.listImportAdapters()"),
        "导入选择器必须读 listImportAdapters()，否则波点进不来",
    );
    assert.equal(
        source.includes("PlatformAdapter.listAdapters()"),
        false,
        "导入选择器不能再读 listAdapters()（那是搜索 / 聚合的数据源）",
    );
});
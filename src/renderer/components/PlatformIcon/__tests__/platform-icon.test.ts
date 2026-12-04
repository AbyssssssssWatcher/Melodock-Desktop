/**
 * @file renderer/components/PlatformIcon/__tests__/platform-icon.test.ts
 * @description `PlatformIcon` 的图标取值口径单测。
 *
 * ## 为什么这么测
 *
 * `PlatformIcon/index.tsx`、`nativeLogos.ts`、`nativePngLogos.ts` 都依赖 scss / svg / png
 * （node 的 `tsx --test` 里 import 不了这些资源），所以取值判定被抽到纯模块
 * `platformIconModel.ts` —— 本测试 import 它跑逻辑断言；
 * 「PNG / SVG 资源到底有没有登记、文件是否真实存在、有没有拿别家顶替、PNG 是否优先于 SVG」
 * 再用**源码 + 文件存在性扫描**兜住。
 *
 * ## 本轮（W5）新增
 *
 * - 7 家平台接入官方 **PNG** app icon（`migu` 是唯一新增的一家，`mg` 从文字兜底升级为 native）；
 * - 渲染优先级 `md` → **PNG** → SVG → 文字兜底，PNG 的 `<img onError>` 降级到 SVG；
 * - `spotify` 只有 SVG，必须仍然走 SVG（不能被误判为 fallback，也不能被塞进 PNG 表）。
 *
 * 运行：`npx tsx --test src/renderer/components/PlatformIcon/__tests__/platform-icon.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
    NATIVE_LOGO_PLATFORM_KEYS,
    NATIVE_PNG_PLATFORM_KEYS,
    PLATFORM_STYLE,
    getPlatformLabel,
    isNativeLogoPlatform,
    isNativePngPlatform,
    resolvePlatformIcon,
} from "../platformIconModel";

/** 本轮要求必须显示真图标的 6 家（3 老 + 汽水 / 波点 + 酷我） */
const REQUIRED_PLATFORMS = ["wy", "tx", "kg", "kw", "qishui", "bodian"] as const;

/** `nativeLogos.ts` 里每个平台应引用哪张 svg、哪个变量（防「拿别家图标顶替」） */
const EXPECTED_SVG_BINDING: Record<string, { file: string; varName: string }> = {
    wy: { file: "netease.svg", varName: "neteaseSvg" },
    tx: { file: "qq.svg", varName: "qqSvg" },
    kg: { file: "kugou-mark.svg", varName: "kugouMarkSvg" },
    kw: { file: "kuwo.svg", varName: "kuwoSvg" },
    qishui: { file: "qishui.svg", varName: "qishuiSvg" },
    spotify: { file: "spotify.svg", varName: "spotifySvg" },
    bodian: { file: "bodian.svg", varName: "bodianSvg" },
};

/** 本轮 PNG 清单（7 家，含咪咕）—— 与 `NATIVE_PNG_PLATFORM_KEYS` 必须逐字一致 */
const EXPECTED_PNG_PLATFORM_KEYS = ["wy", "tx", "kg", "kw", "mg", "qishui", "bodian"] as const;

/**
 * `nativePngLogos.ts` 里每个平台应 import 哪张 png、绑定到哪个变量。
 *
 * 文件名全部 **ASCII**（源文件在 `icons/平台icon/` 是中文名，拷入渲染层时已改名）。
 */
const EXPECTED_PNG_BINDING: Record<string, { file: string; varName: string }> = {
    wy: { file: "netease.png", varName: "neteasePng" },
    tx: { file: "qq.png", varName: "qqPng" },
    kg: { file: "kugou.png", varName: "kugouPng" },
    kw: { file: "kuwo.png", varName: "kuwoPng" },
    mg: { file: "migu.png", varName: "miguPng" },
    qishui: { file: "qishui.png", varName: "qishuiPng" },
    bodian: { file: "bodian.png", varName: "bodianPng" },
};

/** 读仓库内源码（`run-tests.mjs` 以 `mf-desktop` 为 cwd 启动） */
function readSource(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf-8");
}

/* ------------------------------------------------------------------ */
/* 1. 6 家账号平台：都能拿到原生图标                                    */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] 6 家账号平台都能拿到原生图标（非空）", () => {
    for (const platform of REQUIRED_PLATFORMS) {
        const resolved = resolvePlatformIcon(platform);
        assert.equal(resolved.kind, "native", `${platform} 应走原生图标`);
        assert.equal(resolved.hasNativeLogo, true, `${platform} hasNativeLogo 应为 true`);
        assert.ok(resolved.short.length > 0, `${platform} 短名不能为空`);
        assert.ok(resolved.label.length > 0, `${platform} 全名不能为空`);
    }
});

test("[PlatformIcon] NATIVE_LOGO_PLATFORM_KEYS 里每个平台都走原生图标（SVG 表）", () => {
    for (const platform of NATIVE_LOGO_PLATFORM_KEYS) {
        const resolved = resolvePlatformIcon(platform);
        assert.equal(resolved.kind, "native", `${platform} 应走原生图标`);
    }
});

test("[PlatformIcon] NATIVE_PNG_PLATFORM_KEYS 里每个平台都走原生图标（PNG 表）", () => {
    for (const platform of NATIVE_PNG_PLATFORM_KEYS) {
        const resolved = resolvePlatformIcon(platform);
        assert.equal(resolved.kind, "native", `${platform} 应走 PNG 原生图标`);
        assert.equal(isNativePngPlatform(platform), true, `${platform} 应命中 PNG 表`);
    }
});

/* ------------------------------------------------------------------ */
/* 2. PNG key 清单 + 文件真实存在（防「tsc 绿、打包白屏」）             */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] NATIVE_PNG_PLATFORM_KEYS === 本轮 7 家，且与 SVG 表的口径正确", () => {
    assert.equal(NATIVE_PNG_PLATFORM_KEYS.length, 7, "PNG 表应正好 7 家");
    assert.deepEqual(
        [...NATIVE_PNG_PLATFORM_KEYS].sort(),
        [...EXPECTED_PNG_PLATFORM_KEYS].sort(),
        "PNG key 清单必须是 wy/tx/kg/kw/mg/qishui/bodian",
    );

    /* mg 只在 PNG 表里（没有 SVG 素材），不要为了「凑齐」塞进 SVG 表 */
    assert.ok(!(NATIVE_LOGO_PLATFORM_KEYS as readonly string[]).includes("mg"), "mg 不应登记 SVG");
    assert.ok(isNativePngPlatform("mg"), "mg 必须命中 PNG");
    assert.ok(!isNativeLogoPlatform("mg"), "mg 不应命中 SVG");

    /* spotify 没有 PNG，只能靠 SVG */
    assert.ok(!isNativePngPlatform("spotify"), "spotify 不应命中 PNG");
    assert.ok(isNativeLogoPlatform("spotify"), "spotify 必须命中 SVG");
});

test("[PlatformIcon] 7 张 PNG 资源真实存在且非空", () => {
    for (const [platform, { file }] of Object.entries(EXPECTED_PNG_BINDING)) {
        const pngPath = join(process.cwd(), "src/renderer/assets/platforms-png", file);
        assert.ok(existsSync(pngPath), `${platform} 的 PNG 资源不存在：${pngPath}`);
        assert.ok(statSync(pngPath).size > 0, `${platform} 的 PNG 资源是空文件：${pngPath}`);
    }
});

/* ------------------------------------------------------------------ */
/* 3. 兜底：真正没有原生素材的平台不能空白                             */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] 完全未知的平台返回非空文字兜底（不空白）", () => {
    const resolved = resolvePlatformIcon("zzz_unknown_platform");
    assert.equal(resolved.kind, "fallback");
    assert.equal(resolved.hasNativeLogo, false);
    assert.ok(resolved.short.length > 0, "未知平台短名不能为空");
    assert.ok(resolved.label.length > 0, "未知平台全名不能为空");
});

test("[PlatformIcon] 已登记但无原生素材的平台（B站 / 本地）也有非空兜底", () => {
    for (const platform of ["bilibili", "local"]) {
        const resolved = resolvePlatformIcon(platform);
        assert.equal(resolved.kind, "fallback", `${platform} 无原生素材，应为 fallback`);
        assert.ok(resolved.short.length > 0, `${platform} 兜底文字不能为空`);
        // 用登记过的汉字短名，而不是首字
        assert.equal(resolved.short, PLATFORM_STYLE[platform].short);
    }
});

/**
 * 咪咕（`mg`）本轮接入官方 PNG 素材：从「文字徽章」升级为 `native`。
 * 不能再退化成文字（旧用例已作废），也不能拿别家图标顶替（`platform` 原样回显）。
 */
test("[PlatformIcon] mg 走 PNG native（不再是文字兜底）", () => {
    const resolved = resolvePlatformIcon("mg");
    assert.equal(resolved.kind, "native");
    assert.equal(resolved.hasNativeLogo, true);
    assert.equal(resolved.short, "咪咕");
    assert.equal(resolved.label, "咪咕音乐");
    assert.equal(resolved.platform, "mg", "不得被替换成别家平台");
    assert.equal(isNativePngPlatform("mg"), true);
});

test("[PlatformIcon] 没传 platform 时返回 none（不渲染，字段为空）", () => {
    for (const empty of [undefined, "", null as unknown as string]) {
        const resolved = resolvePlatformIcon(empty);
        assert.equal(resolved.kind, "none");
        assert.equal(resolved.label, "");
        assert.equal(resolved.short, "");
    }
});

/* ------------------------------------------------------------------ */
/* 4. 不拿别家图标顶替：platform 原样回显                              */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] resolvePlatformIcon 原样回显 platform（不被换成别家）", () => {
    for (const platform of [...REQUIRED_PLATFORMS, "mg", "zzz_unknown_platform"]) {
        assert.equal(resolvePlatformIcon(platform).platform, platform);
    }
});

test("[PlatformIcon] 大小写不敏感：QISHUI / Bodian / MG 与全小写解析一致", () => {
    const a = resolvePlatformIcon("QISHUI");
    const b = resolvePlatformIcon("qishui");
    assert.equal(a.kind, b.kind);
    assert.equal(a.short, b.short);
    assert.equal(resolvePlatformIcon("Bodian").kind, "native");
    assert.equal(resolvePlatformIcon("MG").kind, "native");
    assert.equal(isNativePngPlatform("Mg"), true);
});

/* ------------------------------------------------------------------ */
/* 5. getPlatformLabel：已知/未知都非空（未知回显 key）                 */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] getPlatformLabel 已知平台用短/全名，未知平台回显 key", () => {
    assert.equal(getPlatformLabel("qishui"), "汽水");
    assert.equal(getPlatformLabel("bodian", false), "波点音乐");
    assert.equal(getPlatformLabel("mg"), "咪咕");
    assert.equal(getPlatformLabel("zzz_unknown_platform"), "zzz_unknown_platform");
    assert.equal(getPlatformLabel(undefined), "");
});

/* ------------------------------------------------------------------ */
/* 6. 源码级：nativeLogos(SVG) 登记集合与真源一致、引用自己的 svg       */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] nativeLogos 登记的 platform 集合 === NATIVE_LOGO_PLATFORM_KEYS", () => {
    const source = readSource("src/renderer/components/PlatformIcon/nativeLogos.ts");
    const found = new Set<string>();
    for (const match of source.matchAll(/platform:\s*"([a-z0-9_]+)"/g)) {
        found.add(match[1]);
    }
    const expected = new Set<string>(NATIVE_LOGO_PLATFORM_KEYS);
    assert.deepEqual(
        [...found].sort(),
        [...expected].sort(),
        "nativeLogos.ts 的 platform 登记必须与 platformIconModel.ts 的 NATIVE_LOGO_PLATFORM_KEYS 完全一致",
    );
});

test("[PlatformIcon] 每个平台在 nativeLogos 里引用自己的 svg 且文件真实存在", () => {
    const source = readSource("src/renderer/components/PlatformIcon/nativeLogos.ts");

    for (const [platform, { file, varName }] of Object.entries(EXPECTED_SVG_BINDING)) {
        // a) 必须真的 require 这张 svg
        assert.ok(
            source.includes(`require("@renderer/assets/platforms/${file}")`),
            `${platform} 应 require @renderer/assets/platforms/${file}`,
        );

        // b) 该平台的 Logo 必须用它自己的变量（块内 240 字符内出现 Logo: toSvgComponent(xxx)）
        const blockMatch = source.match(
            new RegExp(`platform:\\s*"${platform}"[\\s\\S]{0,240}?toSvgComponent\\((\\w+)\\)`),
        );
        assert.ok(blockMatch, `${platform} 的图标块应含 Logo: toSvgComponent(...)`);
        assert.equal(
            blockMatch?.[1],
            varName,
            `${platform} 不能用别家的图标顶替（期望 ${varName}，实际 ${blockMatch?.[1]}）`,
        );

        // c) 资源文件真实存在（防止「tsc 不报错但 webpack 白屏」那类坑）
        assert.ok(
            existsSync(join(process.cwd(), "src/renderer/assets/platforms", file)),
            `svg 资源不存在：src/renderer/assets/platforms/${file}`,
        );
    }
});

/* ------------------------------------------------------------------ */
/* 7. 源码级：nativePngLogos 登记集合与真源一致、引用自己的 png         */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] nativePngLogos 登记的 platform 集合 === NATIVE_PNG_PLATFORM_KEYS", () => {
    const source = readSource("src/renderer/components/PlatformIcon/nativePngLogos.ts");
    const found = new Set<string>();
    for (const match of source.matchAll(/platform:\s*"([a-z0-9_]+)"/g)) {
        found.add(match[1]);
    }
    assert.deepEqual(
        [...found].sort(),
        [...NATIVE_PNG_PLATFORM_KEYS].sort(),
        "nativePngLogos.ts 的 platform 登记必须与 platformIconModel.ts 的 NATIVE_PNG_PLATFORM_KEYS 完全一致",
    );
});

test("[PlatformIcon] 每个平台在 nativePngLogos 里静态 import 自己的 png（不用模板字符串）", () => {
    const source = readSource("src/renderer/components/PlatformIcon/nativePngLogos.ts");

    /* 「静态」是关键：模板字符串会让 webpack 为整个目录建 context */
    assert.ok(
        !source.includes("\u0060@renderer/assets/platforms-png"),
        "PNG 引用禁止使用模板字符串（必须静态 import）",
    );

    for (const [platform, { file, varName }] of Object.entries(EXPECTED_PNG_BINDING)) {
        // a) 必须真的静态 import 这张 png
        assert.ok(
            source.includes(`from "@renderer/assets/platforms-png/${file}"`),
            `${platform} 应 import @renderer/assets/platforms-png/${file}`,
        );

        // b) 该平台的 Logo 必须用它自己的变量（块内 160 字符内出现 Logo: xxx）
        const blockMatch = source.match(
            new RegExp(`platform:\\s*"${platform}"[\\s\\S]{0,160}?Logo:\\s*(\\w+)`),
        );
        assert.ok(blockMatch, `${platform} 的图标块应含 Logo: xxx`);
        assert.equal(
            blockMatch?.[1],
            varName,
            `${platform} 不能用别家的图顶替（期望 ${varName}，实际 ${blockMatch?.[1]}）`,
        );
    }
});

/* ------------------------------------------------------------------ */
/* 8. 源码级：渲染优先级 PNG 在 SVG 之前 + onError 降级                 */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] index.tsx 的 PNG 分支在 SVG 分支之前（md 特例除外）", () => {
    const source = readSource("src/renderer/components/PlatformIcon/index.tsx");

    const pngAt = source.indexOf("getNativePngPlatformLogo(platform)");
    const svgAt = source.indexOf("getNativePlatformLogo(platform)");
    assert.ok(pngAt >= 0, "index.tsx 必须调用 getNativePngPlatformLogo(platform)");
    assert.ok(svgAt >= 0, "index.tsx 必须保留 getNativePlatformLogo(platform)");
    assert.ok(pngAt < svgAt, "PNG 分支必须在 SVG 分支之前");

    /* md 特例仍是第一优先级：它的分支出现在 PNG 调用之前 */
    const mdAt = source.indexOf('platform.toLowerCase() === "md"');
    assert.ok(mdAt >= 0 && mdAt < pngAt, "md 特例必须仍是第一优先级");

    /* PNG tile / 图标 class 与 onError 降级链必须存在 */
    assert.ok(source.includes("platform-icon--tile-png"), "PNG tile 应带 --tile-png");
    assert.ok(source.includes("platform-icon--png-logo"), "PNG 图标应带 --png-logo");
    assert.match(
        source,
        /onError=\{\(\)\s*=>\s*setFailedPngSrc\(/,
        "PNG <img> 必须有 onError 降级到 SVG",
    );
    assert.ok(source.includes('from "./nativePngLogos"'), "index.tsx 必须从 nativePngLogos 取 PNG");
});

/* ------------------------------------------------------------------ */
/* 9. 源码级：index.scss 的 PNG 规则（透明 tile + 100%），SVG 68% 保留   */
/* ------------------------------------------------------------------ */

test("[PlatformIcon] index.scss：PNG tile 透明无描边、图标 100%，SVG 仍是 68%", () => {
    const scss = readSource("src/renderer/components/PlatformIcon/index.scss");

    const tilePngBlock = scss.match(/\.platform-icon--tile-png\s*\{([\s\S]*?)\}/);
    assert.ok(tilePngBlock, "index.scss 应有 .platform-icon--tile-png 规则");
    assert.match(tilePngBlock[1], /background:\s*transparent/, "PNG tile 必须透明底");
    assert.match(tilePngBlock[1], /box-shadow:\s*none/, "PNG tile 必须去掉内描边");

    const pngLogoBlock = scss.match(/\.platform-icon--png-logo\s*\{([\s\S]*?)\}/);
    assert.ok(pngLogoBlock, "index.scss 应有 .platform-icon--png-logo 规则");
    assert.match(pngLogoBlock[1], /width:\s*100%/, "PNG 图标应铺满 100%");
    assert.match(pngLogoBlock[1], /object-fit:\s*contain/, "PNG 图标应 contain 不拉伸");

    /* SVG 的 68% 内缩必须原样保留（spotify 仍走它） */
    assert.match(
        scss,
        /\.platform-icon--logo\s*\{[\s\S]*?width:\s*68%/,
        "SVG 的 68% 内缩规则不能被 PNG 改动",
    );
});
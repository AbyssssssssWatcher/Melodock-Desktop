/**
 * @file renderer/components/glass/__tests__/chrome-effect.test.ts
 * @description 顶栏 / 播放条效果选择的取值与夹取逻辑单测（纯函数，无 DOM）。
 *
 * 钉住四件事：
 * 1. **默认是「原模糊」**：`undefined` / 拼错 / 老配置缺 key 都必须落回 `blur`，
 *    否则老用户升级上来会看到「突然变玻璃」以为坏了；
 * 2. 越界与非法数字被夹取 / 回落，绝不能让 `NaN`、`112%`、负数进样式表；
 * 3. 纸色三条变量由**一条**滑杆驱动（顶栏 / 顶栏浮起 / 播放条），
 *    默认 28 推出 28 / 46 / 76（与引入可调参数前的观感一致）；
 * 4. 折射只夹取、不出 CSS 变量（它喂的是 SVG 的 `scale` 属性）。
 *
 * 运行：`npx tsx --test src/renderer/components/glass/__tests__/chrome-effect.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    GLASS_DEFAULTS,
    GLASS_PAPER_BAR_OFFSET,
    GLASS_PAPER_STUCK_OFFSET,
    buildGlassCssVars,
    clampNumber,
    normalizeGlassParams,
    resolveChromeEffect,
} from "../chrome-effect";

test("效果取值：只有 'glass' 才切玻璃，其它一律回落到默认的 'blur'", () => {
    assert.equal(resolveChromeEffect("glass"), "glass");
    assert.equal(resolveChromeEffect("blur"), "blur");
    // 老配置没有这个 key / 手改错 / 大小写不对，都必须回落到「原模糊」
    assert.equal(resolveChromeEffect(undefined), "blur");
    assert.equal(resolveChromeEffect(null), "blur");
    assert.equal(resolveChromeEffect(""), "blur");
    assert.equal(resolveChromeEffect("Glass"), "blur", "大小写不同不算，避免半开半不开");
    assert.equal(resolveChromeEffect("liquid"), "blur");
    assert.equal(resolveChromeEffect(1), "blur");
});

test("clampNumber：夹取上下界，非法值取 fallback", () => {
    assert.equal(clampNumber(5, 0, 20, 8), 5);
    assert.equal(clampNumber(-3, 0, 20, 8), 0);
    assert.equal(clampNumber(999, 0, 20, 8), 20);
    assert.equal(clampNumber(Number.NaN, 0, 20, 8), 8);
    assert.equal(clampNumber(Number.POSITIVE_INFINITY, 0, 20, 8), 8);
    assert.equal(clampNumber(undefined, 0, 20, 8), 8);
    // 数字字符串（手改 JSON 时常见）按数字处理
    assert.equal(clampNumber("12", 0, 20, 8), 12);
    assert.equal(clampNumber("abc", 0, 20, 8), 8);
});

test("normalizeGlassParams：缺项取默认值，越界被夹取", () => {
    const empty = normalizeGlassParams({});
    assert.deepEqual(empty, { ...GLASS_DEFAULTS });

    const wild = normalizeGlassParams({
        blur: 99,
        saturate: 0.2,
        refraction: -4,
        paper: 140,
    });
    assert.equal(wild.blur, 20, "模糊上限 20px");
    assert.equal(wild.saturate, 1, "饱和度下限 1.0");
    assert.equal(wild.refraction, 0, "折射下限 0");
    assert.equal(wild.paper, 100, "纸色上限 100%");

    const valid = normalizeGlassParams({
        blur: 0,
        saturate: 2,
        refraction: 24,
        paper: 0,
    });
    assert.deepEqual(valid, { blur: 0, saturate: 2, refraction: 24, paper: 0 });
});

test("normalizeGlassParams：旧版遗留在配置里的 edge / chroma 被忽略，不污染返回值", () => {
    // 上一版透镜改造写进 config.json 的两项，回退后既不该报错也不该漏进参数对象
    const legacy = normalizeGlassParams({
        blur: 8,
        saturate: 1.4,
        refraction: 14,
        paper: 28,
        edge: 18,
        chroma: 1,
    } as {
        blur?: unknown;
        saturate?: unknown;
        refraction?: unknown;
        paper?: unknown;
    });
    assert.deepEqual(legacy, { blur: 8, saturate: 1.4, refraction: 14, paper: 28 });
    assert.deepEqual(Object.keys(legacy).sort(), [
        "blur",
        "paper",
        "refraction",
        "saturate",
    ]);
});

test("buildGlassCssVars：默认纸色 28 推出 28 / 46 / 76", () => {
    const vars = buildGlassCssVars({ ...GLASS_DEFAULTS });
    assert.equal(vars["--md-glass-blur"], "8px");
    assert.equal(vars["--md-glass-saturate"], "1.4");
    assert.equal(vars["--md-glass-paper-header"], "28%");
    assert.equal(
        vars["--md-glass-paper-header-stuck"],
        `${GLASS_DEFAULTS.paper + GLASS_PAPER_STUCK_OFFSET}%`,
    );
    assert.equal(vars["--md-glass-paper-bar"], `${GLASS_DEFAULTS.paper + GLASS_PAPER_BAR_OFFSET}%`);
    assert.equal(vars["--md-glass-paper-header-stuck"], "46%");
    assert.equal(vars["--md-glass-paper-bar"], "76%");
});

test("buildGlassCssVars：纸色三条一起被同一条滑杆驱动，且封顶 100%", () => {
    const atZero = buildGlassCssVars({ ...GLASS_DEFAULTS, paper: 0 });
    assert.equal(atZero["--md-glass-paper-header"], "0%");
    assert.equal(atZero["--md-glass-paper-header-stuck"], "18%");
    assert.equal(atZero["--md-glass-paper-bar"], "48%");

    const atMax = buildGlassCssVars({ ...GLASS_DEFAULTS, paper: 100 });
    assert.equal(atMax["--md-glass-paper-header"], "100%");
    // 相加会超过 100，必须封顶，否则 color-mix 权重非法
    assert.equal(atMax["--md-glass-paper-header-stuck"], "100%");
    assert.equal(atMax["--md-glass-paper-bar"], "100%");
});

test("buildGlassCssVars：折射不进 CSS 变量（它喂 SVG 的 scale 属性）", () => {
    const vars = buildGlassCssVars({ ...GLASS_DEFAULTS, refraction: 24 });
    assert.deepEqual(Object.keys(vars).sort(), [
        "--md-glass-blur",
        "--md-glass-paper-bar",
        "--md-glass-paper-header",
        "--md-glass-paper-header-stuck",
        "--md-glass-saturate",
    ]);
});
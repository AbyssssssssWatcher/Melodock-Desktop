/**
 * @file renderer/utils/__tests__/format-count.test.ts
 * @description
 * 数字短文案单测（**纯离线**）：万 / 亿的进位边界、`1.0万` 去零、脏值一律空串。
 *
 * 运行：`npx tsx --test src/renderer/utils/__tests__/format-count.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { formatBadgeCount, formatCount, parseCountText } from "../format-count";

test("一万以下原样输出", () => {
    assert.equal(formatCount(0), "0");
    assert.equal(formatCount(1), "1");
    assert.equal(formatCount(999), "999");
    assert.equal(formatCount(9999), "9999");
});

test("一万到一亿之间用「万」，并去掉多余的 .0", () => {
    assert.equal(formatCount(10_000), "1万");
    assert.equal(formatCount(12_000), "1.2万");
    assert.equal(formatCount(15_000), "1.5万");
    assert.equal(formatCount(12_345), "1.2万");
    // 四舍五入到一位小数：8.76万 而不是 8.7万（toFixed 会进位）
    assert.equal(formatCount(87_600), "8.8万");
    // 差一点到一亿：万档四舍五入成 10000.0万（「一万万」），必须降级成 1亿
    assert.equal(formatCount(99_999_999), "1亿");
});

test("进位边界：10001 舍成 1万，99999 舍成 10万", () => {
    // 一万零一：一位小数下就是 1.0万，去零后 1万（向下看不出损失）
    assert.equal(formatCount(10_001), "1万");
    // 九万九千九百九十九：9.9999万 → toFixed(1) 进位成 10.0万 → 10万
    // 跨了「万」这一档的整数边界，但误差 < 0.01%，比 9.9万（少算 999 条）更接近真值
    assert.equal(formatCount(99_999), "10万");
    // 亿这一档同理
    assert.equal(formatCount(99_999_999_999), "1000亿");
});

test("一万以下的非整数原样输出（不做取整）", () => {
    assert.equal(formatCount(1.5), "1.5");
    assert.equal(formatCount(9_999.9), "9999.9");
});

test("万档进位到 10000万 时降级成亿（不出现「一万万」）", () => {
    assert.equal(formatCount(99_999_999), "1亿");
    assert.equal(formatCount(100_000_000), "1亿");
    // 亿档同理不能被顶成「10000亿」以外的东西（这里是万 → 亿的降级边界）
    assert.equal(formatCount(99_999_999_999), "1000亿");
});

test("整数值不带 .0（1万 不能变成 1.0万）", () => {
    assert.equal(formatCount(10_000), "1万");
    assert.equal(formatCount(100_000_000), "1亿");
    assert.equal(formatCount(20_000), "2万");
    // 非整数值仍保留一位小数
    assert.equal(formatCount(12_000), "1.2万");
    assert.ok(
        !formatCount(10_000).includes("."),
        "整万不该出现小数点：实际是 " + formatCount(10_000),
    );
});

test("纯格式化语义：0 仍然返回 \"0\"，要不要显示由调用方决定", () => {
    // 展示层用 `count > 0` 判断（见 MusicInfo / shuffle-view 的注释），
    // 这一层不能替业务决定「0 不显示」，否则「0 条评论」这个真实值就没法表达
    assert.equal(formatCount(0), "0");
});

test("一亿以上用「亿」", () => {
    assert.equal(formatCount(100_000_000), "1亿");
    assert.equal(formatCount(150_000_000), "1.5亿");
    assert.equal(formatCount(123_456_789), "1.2亿");
});

test("负数 / 非有限数 / 缺值一律返回空串", () => {
    assert.equal(formatCount(-1), "");
    assert.equal(formatCount(-12_000), "");
    assert.equal(formatCount(Number.NaN), "");
    assert.equal(formatCount(Number.POSITIVE_INFINITY), "");
    assert.equal(formatCount(Number.NEGATIVE_INFINITY), "");
    assert.equal(formatCount(undefined), "");
    assert.equal(formatCount(null), "");
});

/* ───────────────────────── 角标文案（图标右上角） ───────────────────────── */

test("formatBadgeCount：一万以下原样，不压缩", () => {
    assert.equal(formatBadgeCount(0), "0");
    assert.equal(formatBadgeCount(187), "187");
    assert.equal(formatBadgeCount(9999), "9999");
    // 1 万整是分界线：从这一档开始才有 w+
    assert.equal(formatBadgeCount(10_000), "1w+");
});

test("formatBadgeCount：万位向下取整 + w+（不四舍五入）", () => {
    // 向下取整：999999 不能被舍成 100w+ —— 那是「超过 99w+」的写法
    assert.equal(formatBadgeCount(12_345), "1w+");
    assert.equal(formatBadgeCount(123_456), "12w+");
    assert.equal(formatBadgeCount(999_999), "99w+");
});

test("formatBadgeCount：100 万以上一律封顶 99w+", () => {
    assert.equal(formatBadgeCount(1_000_000), "99w+");
    assert.equal(formatBadgeCount(5_700_000), "99w+");
    assert.equal(formatBadgeCount(57_000_000), "99w+");
    // 再高也不涨：角标只有 4 个字符的位置
    assert.equal(formatBadgeCount(Number.MAX_SAFE_INTEGER), "99w+");
});

test("formatBadgeCount：脏值返回空串（调用方不渲染角标）", () => {
    assert.equal(formatBadgeCount(-1), "");
    assert.equal(formatBadgeCount(Number.NaN), "");
    assert.equal(formatBadgeCount(Number.POSITIVE_INFINITY), "");
    assert.equal(formatBadgeCount(undefined), "");
    assert.equal(formatBadgeCount(null), "");
});

test("parseCountText：w+ / 万 / 亿 / 纯数字都能还原", () => {
    assert.equal(parseCountText("187"), 187);
    assert.equal(parseCountText("5w+"), 50_000);
    assert.equal(parseCountText("5w"), 50_000);
    assert.equal(parseCountText("5700w+"), 57_000_000);
    assert.equal(parseCountText("1.2亿"), 120_000_000);
    assert.equal(parseCountText("1.2万"), 12_000);
    // 空格 / 大写 W / 结尾 + 都要容忍：平台文案格式并不统一
    assert.equal(parseCountText(" 12 W + "), 120_000);
});

test("parseCountText：解析不了返回 null（而不是 0）", () => {
    assert.equal(parseCountText(""), null);
    assert.equal(parseCountText("   "), null);
    assert.equal(parseCountText(undefined), null);
    assert.equal(parseCountText(null), null);
    assert.equal(parseCountText("--"), null);
    assert.equal(parseCountText("暂无"), null);
    assert.equal(parseCountText("w+"), null);
});

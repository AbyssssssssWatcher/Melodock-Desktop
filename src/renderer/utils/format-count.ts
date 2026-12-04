/**
 * @file renderer/utils/format-count.ts
 * @description
 * 把「评论数 / 收藏数」这类大数字收敛成中文习惯的短文案（`1.2万` / `1.5亿`）。
 *
 * ## 为什么要单独一个纯函数
 *
 * 播放条和刷歌页都要显示评论数，两处必须**一模一样**（同一首歌在两个位置显示
 * `12000` 和 `1.2万` 会让人以为数据不同）。判断逻辑放在组件里就只能复制粘贴，
 * 而这套取舍（几位小数、什么时候进位、空值怎么办）恰恰是最容易两边写歪的部分。
 *
 * ## 为什么负数 / 非有限数一律返回空串，而 0 返回 "0"
 *
 * 调用方用「返回值非空」判断要不要渲染这块数字，所以**不可展示**的输入必须给空串：
 * 负数、`NaN`、`Infinity`（接口字段解析失败时会变成 `NaN`）。
 * 但 `0` 是一个**真实的值**（0 条评论），格式化的职责只是把数字写短，
 * 没有权力替调用方决定「0 要不要显示」—— 那个决定由展示层按 `count > 0` 做。
 * 早期把 0 也吞掉会让「纯函数」这一层隐含一条业务规则，测试也没法表达真实语义。
 *
 * ## 为什么不是 `Math.round` 到整数
 *
 * `12000` 用整数表示就是 `1万`，但用户看到的是 `1.2万` —— 量级差 2000 条评论，
 * 信息损失在这个尺度上是看得出来的。所以万 / 亿以下保留一位小数，并去掉多余的 `.0`
 * （`10000` 显示 `1万` 而不是 `1.0万`）。
 */

/** 一万 */
const TEN_THOUSAND = 10_000;

/** 一亿 */
const HUNDRED_MILLION = 100_000_000;

/**
 * 按单位缩放并保留一位小数（去掉多余的 `.0`）。
 *
 * `toFixed(1)` 对 `9.9999` 会给出 `"10.0"` —— 这没问题：`99999` 显示 `10万`
 * 在实际量级上仍然是准确的（误差 < 0.01%），比显示 `9.9万`（少算 999 条）更接近真实值。
 *
 * @param value 原始数字（非负）
 * @param unitValue 单位量级（一万 / 一亿）
 * @param unit 单位文案（`万` / `亿`）
 * @returns 带单位的文案
 */
function formatWithUnit(value: number, unitValue: number, unit: string): string {
    const scaled = roundToTenth(value / unitValue);
    // 一位小数：`1.2万` 好读，`1.23万` 在这个量级上属于假精确
    const text = Number.isInteger(scaled) ? String(scaled) : scaled.toFixed(1);
    return `${text}${unit}`;
}

/**
 * 保留一位小数（四舍五入）。
 *
 * @param value 原始值
 * @returns 一位小数的值
 */
function roundToTenth(value: number): number {
    return Math.round(value * 10) / 10;
}

/**
 * 数字 → 展示文案。
 *
 * @param value 原始数字（可能是 `undefined` / `NaN` / 负数：平台没给或解析失败）
 * @returns 文案；不可展示时返回空串（调用方据此不渲染）
 *
 * @example
 * formatCount(0);          // "0"（真实值，显示与否由调用方决定）
 * formatCount(999);        // "999"
 * formatCount(10000);      // "1万"
 * formatCount(12000);      // "1.2万"
 * formatCount(99999999);   // "1亿"（万档进位到 10000万，降级）
 * formatCount(150000000);  // "1.5亿"
 * formatCount(-1);         // ""
 */
export function formatCount(value?: number | null): string {
    // `Number.isFinite` 同时挡住 NaN / Infinity：接口字段偶尔是字符串转出来的 `NaN`
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        return "";
    }
    if (value < TEN_THOUSAND) {
        // 原样输出（含小数）：评论数在这个量级上是精确值，压缩它反而丢信息
        return String(value);
    }
    if (value < HUNDRED_MILLION) {
        /**
         * 差一点到一亿的值（如 `99_999_999`）在万档会被四舍五入成 `10000.0万` ——
         * 那是「一万万」，中文里不存在这种写法。进位到顶时直接降级成 `1亿`。
         *
         * 注意判据要看**进位之后**的值：`99_000_000` 是 `9900万`（合法），
         * 只有 `>= 9999.95万` 才会被顶到 `10000万`。
         */
        if (roundToTenth(value / TEN_THOUSAND) >= 10_000) {
            return formatWithUnit(value, HUNDRED_MILLION, "亿");
        }
        return formatWithUnit(value, TEN_THOUSAND, "万");
    }
    return formatWithUnit(value, HUNDRED_MILLION, "亿");
}

/**
 * 角标上的数字（图标右上角那串小字）的封顶值。
 *
 * 用户原话：「当数字大于 100 万的时候，就写 99+W，最高就写这个数字，
 * 再高就不显示了」—— 角标只有 4 个字符的宽度（`99w+`），再长就会压到
 * 相邻图标上（刷歌页的功能行槽位是固定宽度的，见 `shuffle-view/index.scss`）。
 */
const BADGE_MAX_WAN = 99;

/**
 * 角标文案：数字 → 图标右上角的小字。
 *
 * 和 `formatCount` 的区别是**必须封顶**：`formatCount` 追求准确（`1.2亿`），
 * 而角标只有几个字符的位置，量的精确度在这种情况下没有意义，能读出「很多」就够了。
 *
 * - `< 1万` 原样（`187` / `9999`）
 * - `1万 ~ 100万` → 万位向下取整 + `w+`（`123456` → `12w+`）
 * - `>= 100万` → 固定 `99w+`（封顶，不再增长）
 *
 * 向下取整而不是四舍五入：`999999` 舍成 `100w+` 就超过了「最高 99w+」这条线，
 * 用户看到的应该是「顶格」，不是一个更大的数字。
 *
 * @param value 原始数字（可能是平台解析出来的脏值）
 * @returns 角标文案；不可展示时返回空串（调用方据此不渲染角标）
 *
 * @example
 * formatBadgeCount(187);       // "187"
 * formatBadgeCount(10000);     // "1w+"
 * formatBadgeCount(123456);    // "12w+"
 * formatBadgeCount(1000000);   // "99w+"
 */
export function formatBadgeCount(value?: number | null): string {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        return "";
    }
    if (value < TEN_THOUSAND) {
        return String(Math.floor(value));
    }
    const wan = Math.min(Math.floor(value / TEN_THOUSAND), BADGE_MAX_WAN);
    return `${wan}w+`;
}

/**
 * 平台给的收藏数文案 → 数字（用来再走一遍 `formatBadgeCount` 做封顶）。
 *
 * 平台（目前只有 QQ 音乐）返回的是**已经压缩过的字符串**：`"5700w+"` / `"5w+"` /
 * `"1.2亿"`。刷歌页原来直接原样展示，于是 `5700w+` 这种 6 个字符的文案会把
 * 固定宽度的功能行槽位撑爆；角标只有 4 个字符的位置，所以要先还原成数字再封顶。
 *
 * 解析不了（空串 / `"--"` / 别的语言）返回 `null`：调用方据此**不显示角标**，
 * 而不是显示一个 0。
 *
 * @param text 平台文案（大小写、空格、结尾 `+` 都容忍）
 * @returns 数字（无法解析 → `null`）
 *
 * @example
 * parseCountText("5w+");     // 50000
 * parseCountText("1.2亿");   // 120000000
 * parseCountText("187");     // 187
 * parseCountText("");        // null
 */
export function parseCountText(text?: string | null): number | null {
    if (typeof text !== "string") {
        return null;
    }
    // 全角数字 / 全角句点在这里不出现（平台文案都是半角），不做多余兼容
    const match = /^(\d+(?:\.\d+)?)\s*([wW万]|亿)?\s*\+?$/.exec(text.trim());
    if (!match) {
        return null;
    }
    const base = Number(match[1]);
    if (!Number.isFinite(base)) {
        return null;
    }
    const unit = match[2];
    const multiplier = unit === "亿" ? HUNDRED_MILLION : unit ? TEN_THOUSAND : 1;
    // `1.2 * 1e8` 在浮点下是 120000000.00000001，四舍五入回整数
    return Math.round(base * multiplier);
}

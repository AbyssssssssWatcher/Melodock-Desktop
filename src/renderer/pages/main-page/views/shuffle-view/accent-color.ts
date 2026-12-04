/**
 * @file pages/main-page/views/shuffle-view/accent-color.ts
 * @description
 * 刷歌页的强调色推导（纯函数，无副作用、无 DOM，可离线单测）。
 *
 * 颜色本身来自封面取色（`@shared/image-color/renderer` 的 `getCoverColor`），
 * 这里只负责两件取色模块不管的事：
 * 1. 取色失败 / 没有封面时用哪个兜底色；
 * 2. 按钮图标压在取到的颜色上，到底该用白还是近黑。
 */

/** 刷歌页的一对强调色 */
export interface IShuffleAccent {
    /** 圆形按钮 / 进度条 / 音量条的底色 */
    color: string;
    /** 压在 `color` 之上的图标颜色 */
    on: string;
}

/**
 * 取色结果里我们关心的字段。
 *
 * 故意用结构化类型而不是 import `ICoverColor`：那个模块在导入时就会取
 * `window["@shared/image-color"]`，在 node 里跑单测会直接炸。这里只需要两个字段。
 */
export interface ICoverColorLike {
    primary: string;
    ok: boolean;
}

/** 近黑图标（不用纯黑：纯黑在彩色底上显脏，也更容易看出色偏） */
const ON_DARK = "#111114";

/** 白图标 */
const ON_LIGHT = "#ffffff";

/** 亮度分界点，见 `pickOnColor` 的注释 */
const LUMA_THRESHOLD = 0.55;

/**
 * 把 `#rgb` / `#rrggbb` 解析成 0~255 的分量。
 *
 * @param value 颜色字符串
 * @returns 三个分量；格式不合法时返回 `null`
 */
function parseHexColor(value: string): [number, number, number] | null {
    if (typeof value !== "string") {
        return null;
    }
    const hex = value.trim().replace(/^#/, "");
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
        return [
            parseInt(hex[0] + hex[0], 16),
            parseInt(hex[1] + hex[1], 16),
            parseInt(hex[2] + hex[2], 16),
        ];
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
        return [
            parseInt(hex.slice(0, 2), 16),
            parseInt(hex.slice(2, 4), 16),
            parseInt(hex.slice(4, 6), 16),
        ];
    }
    return null;
}

/**
 * 按背景色相对亮度选前景色。
 *
 * 取色模块给的 primary 可能偏亮（浅色封面的主色常常接近白），
 * 白图标压在浅色按钮上等于没有图标。
 *
 * ### 分界点为什么是 0.55 而不是 0.62
 *
 * 套用 `0.299R + 0.587G + 0.114B`：
 * - `#808080` → 0.502，必须给白字（灰底白字，浅灰底才是深字）；
 * - `#1ed760`（兜底绿）→ 0.573，必须给深字 —— 这是设计稿里那颗绿按钮的颜色，
 *   白图标在它上面会糊成一团（对，白字的对比度只比 3:1 高一点点）。
 *
 * 两个必须同时成立，分界点就只能落在 (0.502, 0.573) 之间，0.55 是正中。
 * （0.62 会把 `#1ed760` 判成「深底」→ 白图标，和设计稿不符。）
 *
 * 用 sRGB 的相对亮度近似，不用 WCAG 的线性化公式 —— 这里只需要「肉眼够不够
 * 对比」，多一层 pow(2.4) 对 8 位色深没有实际差别（线性化后 `#1ed760` 是 0.497，
 * 结论相同，但要多写 10 行）。
 *
 * @param background 背景色，`#rgb` 或 `#rrggbb`
 * @returns 亮底 → `#111114`，暗底 → `#ffffff`；入参非法按「深底」处理给白字
 */
export function pickOnColor(background: string): typeof ON_DARK | typeof ON_LIGHT {
    const rgb = parseHexColor(background);
    if (!rgb) {
        // 拿不准就用白：深色沉浸页是默认场景，白字最不容易翻车
        return ON_LIGHT;
    }
    const [r, g, b] = rgb;
    const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luma > LUMA_THRESHOLD ? ON_DARK : ON_LIGHT;
}

/**
 * 兜底强调色：原来的绿。
 *
 * 没有封面（搜索页还没回数据）或取色失败时用它 —— 比中性灰好：
 * 灰按钮在深底上看着像禁用态。
 */
export const FALLBACK_ACCENT: IShuffleAccent = {
    color: "#1ed760",
    on: pickOnColor("#1ed760"),
};

/**
 * 取色结果 → 页面用的一对强调色。
 *
 * @param result `getCoverColor` 的返回值（可能为空 / 失败）
 * @returns 主色 + 压在上面的图标色
 */
export function resolveAccent(
    result: ICoverColorLike | null | undefined,
): IShuffleAccent {
    if (!result || !result.ok || !parseHexColor(result.primary)) {
        // 失败兜底；主色不是合法 hex 也走兜底，否则 pickOnColor 会给白图标配一个
        // 浏览器解析不出来的背景（按钮变成透明、图标悬空）
        return FALLBACK_ACCENT;
    }
    return { color: result.primary, on: pickOnColor(result.primary) };
}

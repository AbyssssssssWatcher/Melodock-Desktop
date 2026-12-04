/**
 * 封面取色
 *
 * 播放页的主色和磨砂背景色都跟着当前歌曲封面走，所以需要在主进程里
 * 把封面下下来、解码、算出一个有代表性的主色。
 *
 * 为什么放主进程：
 * - QQ音乐（y.gtimg.cn）的封面**没有 CORS 头**，渲染进程 canvas 会被污染，
 *   拿不到像素；主进程没有这个限制。
 * - Electron 的 `nativeImage` 自带解码，不需要额外图像库。
 */

import { nativeImage } from "electron";

/** 取色结果 */
export interface ICoverColor {
    /** 主色，`#rrggbb` */
    primary: string;
    /** 主色的暗一档版本，用于磨砂背景底色 */
    dark: string;
    /** 是否成功取到；失败时前端用兜底色 */
    ok: boolean;
}

/** 取色失败时的兜底（中性深灰，不会突兀） */
const FALLBACK: ICoverColor = {
    primary: "#4a4a4a",
    dark: "#1b1b1b",
    ok: false,
};

/**
 * RGB → hex。
 *
 * @param r 红 0-255
 * @param g 绿 0-255
 * @param b 蓝 0-255
 * @returns `#rrggbb`
 */
function toHex(r: number, g: number, b: number): string {
    const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
    return `#${[clamp(r), clamp(g), clamp(b)]
        .map((v) => v.toString(16).padStart(2, "0"))
        .join("")}`;
}

/**
 * 把一个颜色压暗。
 *
 * @param hex 原色
 * @param factor 压暗系数（0-1，越小越暗）
 * @returns 压暗后的 hex
 */
function darken(hex: string, factor: number): string {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return toHex(r * factor, g * factor, b * factor);
}

/**
 * 把颜色按比例提升饱和度（保持色相与亮度不变）。
 *
 * @param r 红 0-255
 * @param g 绿 0-255
 * @param b 蓝 0-255
 * @param factor 倍数，1.1 = 提 10%
 * @returns 调整后的 rgb
 */
function bumpSaturation(
    r: number,
    g: number,
    b: number,
    factor: number,
): { r: number; g: number; b: number } {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const light = (max + min) / 2;
    if (max === min) {
        return { r, g, b };
    }
    // 用 HSL 思路：围绕亮度把各通道往外推
    const gray = (max + min) / 2;
    return {
        r: Math.max(0, Math.min(255, gray + (r - gray) * factor)),
        g: Math.max(0, Math.min(255, gray + (g - gray) * factor)),
        b: Math.max(0, Math.min(255, gray + (b - gray) * factor)),
    };
    // light 只用于说明，不参与计算
}

/**
 * 黑白灰封面用：按画面平均色相生成一个高饱和色。
 *
 * 做法：先把所有像素的平均色相作为基调（保证不跑偏），
 * 再固定高饱和度、中高亮度，得到一个鲜艳但不刺眼的颜色。
 * 这样纯黑白封面也能有稳定的强调色，而不是每次随机跳一个不相干的色。
 *
 * @param pixels 像素列表
 * @returns rgb
 */
function pickVividFromSeed(
    pixels: Array<{ r: number; g: number; b: number; sat: number; light: number }>,
): { r: number; g: number; b: number } | null {
    if (!pixels.length) {
        return null;
    }

    // 平均色相：用 cos/sin 累加避免 0/360 断裂
    let sumSin = 0;
    let sumCos = 0;
    let weight = 0;
    for (const px of pixels) {
        const r = px.r / 255;
        const g = px.g / 255;
        const b = px.b / 255;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const delta = max - min;
        if (delta < 0.02) {
            continue;
        }
        let hue = 0;
        if (max === r) {
            hue = ((g - b) / delta) % 6;
        } else if (max === g) {
            hue = (b - r) / delta + 2;
        } else {
            hue = (r - g) / delta + 4;
        }
        hue *= 60;
        const rad = (hue * Math.PI) / 180;
        sumSin += Math.sin(rad);
        sumCos += Math.cos(rad);
        weight += 1;
    }

    // 没有任何偏色信息：给一个稳定的默认色相（青蓝），而不是随机跳
    let hue = weight > 0 ? (Math.atan2(sumSin, sumCos) * 180) / Math.PI : 200;
    if (hue < 0) {
        hue += 360;
    }
    // 整体接近中性时，色相会不稳，固定成一个好看的冷色
    if (weight < pixels.length * 0.02) {
        hue = 200;
    }

    // HSL → RGB：饱和度 82%、亮度 58%（深色背景上足够跳，又不刺眼）
    const sat = 0.82;
    const light = 0.58;
    const c = (1 - Math.abs(2 * light - 1)) * sat;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = light - c / 2;
    let r = 0;
    let g = 0;
    let b = 0;
    if (hue < 60) {
        r = c;
        g = x;
    } else if (hue < 120) {
        r = x;
        g = c;
    } else if (hue < 180) {
        g = c;
        b = x;
    } else if (hue < 240) {
        g = x;
        b = c;
    } else if (hue < 300) {
        r = x;
        b = c;
    } else {
        r = c;
        b = x;
    }

    return {
        r: (r + m) * 255,
        g: (g + m) * 255,
        b: (b + m) * 255,
    };
}

/**
 * 从封面图里挑一个主色。
 *
 * 做法：
 * 1. 缩到 32×32 再读像素（原图太大没必要，也慢）
 * 2. 颜色量化到每通道 32 级，统计出现最多的桶
 * 3. 跳过太暗、太亮、太灰的颜色（黑白灰当主色会很难看）
 * 4. 对选中的颜色做一次提亮/提饱和，保证在深色背景上够显眼
 *
 * @param imageUrl 封面地址
 * @returns 主色与暗色版本
 */
export async function extractCoverColor(imageUrl: string): Promise<ICoverColor> {
    if (!imageUrl) {
        return FALLBACK;
    }

    try {
        const response = await fetch(imageUrl);
        if (!response.ok) {
            return FALLBACK;
        }
        const buffer = Buffer.from(await response.arrayBuffer());

        let image = nativeImage.createFromBuffer(buffer);
        if (image.isEmpty()) {
            return FALLBACK;
        }

        // 缩小后再采样，速度快且抗噪
        // 分辨率要够高：黑白封面上的彩色往往只占很小的面积，
        // 缩到 32×32 会被平均成灰色，64×64 才能留住那一点红
        image = image.resize({ width: 64, height: 64, quality: "good" });
        const { width, height } = image.getSize();
        if (!width || !height) {
            return FALLBACK;
        }

        const bitmap = image.toBitmap(); // BGRA，每像素 4 字节

        /** 一个像素的解析结果 */
        interface IPixel {
            r: number;
            g: number;
            b: number;
            /** 饱和度 0-1 */
            sat: number;
            /** 亮度 0-255 */
            light: number;
        }

        const pixels: IPixel[] = [];
        for (let i = 0; i + 3 < bitmap.length; i += 4) {
            const b = bitmap[i];
            const g = bitmap[i + 1];
            const r = bitmap[i + 2];
            const a = bitmap[i + 3];
            if (a < 128) {
                continue;
            }
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const light = (max + min) / 2;
            const sat =
                max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
            pixels.push({ r, g, b, sat, light });
        }

        /**
         * 按「色彩明显程度」挑主色。
         *
         * 关键点：黑白灰封面（比如整张黑白人像、只在一角有一点红）
         * 不能直接判定失败——那样就退化成主题色，看不出跟封面的关系。
         * 所以分三档降级：
         * 1) 有明显彩色（sat >= 0.28）→ 取出现最多的那一簇
         * 2) 只有一点点彩色（sat >= 0.06）→ 直接取**饱和度最高**的那一点
         * 3) 真的全无彩色 → 返回 ok:false，交给前端用主题色
         */
        const pickCluster = (minSat: number, minLight: number, maxLight: number) => {
            const buckets = new Map<
                string,
                { count: number; r: number; g: number; b: number }
            >();
            for (const px of pixels) {
                if (px.sat < minSat || px.light < minLight || px.light > maxLight) {
                    continue;
                }
                const key = `${px.r >> 5}-${px.g >> 5}-${px.b >> 5}`;
                const bucket = buckets.get(key);
                if (bucket) {
                    bucket.count += 1;
                    bucket.r += px.r;
                    bucket.g += px.g;
                    bucket.b += px.b;
                } else {
                    buckets.set(key, { count: 1, r: px.r, g: px.g, b: px.b });
                }
            }
            if (buckets.size === 0) {
                return null;
            }
            const best = [...buckets.values()].sort((a, b) => b.count - a.count)[0];
            return {
                r: best.r / best.count,
                g: best.g / best.count,
                b: best.b / best.count,
            };
        };

        // 第 1 档：色彩明显
        let picked = pickCluster(0.28, 40, 225);

        /**
         * 第 2 档：整张图基本都是黑白灰。
         *
         * 这种情况从图里抠颜色效果很差——原图本身就没几个彩色像素，
         * 抠出来要么发灰、要么是压缩噪点。
         * 直接按封面主色相生成一个**高饱和**的颜色，保证和封面氛围不冲突。
         */
        if (!picked) {
            picked = pickVividFromSeed(pixels);
        }

        if (!picked) {
            return FALLBACK;
        }

        // 饱和度提升 10%：封面主色直接用在按钮上常常偏灰，提一提更精神
        const boosted = bumpSaturation(picked.r, picked.g, picked.b, 1.1);

        // 亮度校验：太暗会让按钮看不清，太亮会泛白刺眼
        const luminance =
            (0.2126 * boosted.r + 0.7152 * boosted.g + 0.0722 * boosted.b) / 255;
        if (luminance < 0.2 || luminance > 0.88) {
            return FALLBACK;
        }

        const primary = toHex(boosted.r, boosted.g, boosted.b);
        return {
            primary,
            dark: darken(primary, 0.32),
            ok: true,
        };
    } catch {
        return FALLBACK;
    }
}

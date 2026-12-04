/**
 * 封面取色 —— 渲染进程侧封装。
 *
 * 桥由 `preload.ts` 挂在 `window["@shared/image-color"]`，
 * 主进程用 `nativeImage` 解码取色（QQ CDN 没 CORS，渲染进程 canvas 取不到）。
 */

/** 取色结果 */
export interface ICoverColor {
    primary: string;
    dark: string;
    ok: boolean;
}

/** preload 暴露的桥 */
interface IImageColorBridge {
    extract: (url: string) => Promise<ICoverColor>;
}

const bridge = window["@shared/image-color" as any] as unknown as IImageColorBridge;

/** 兜底色：中性深灰，取不到色时不会突兀 */
const FALLBACK: ICoverColor = { primary: "#4a4a4a", dark: "#1b1b1b", ok: false };

/** 内存缓存：同一张封面不重复取色 */
const colorCache = new Map<string, ICoverColor>();

/**
 * 取封面主色。
 *
 * 结果会缓存（封面 URL 基本不变），同一首歌唱多久都只算一次。
 *
 * @param url 封面地址
 * @returns 主色；失败时返回兜底色（`ok: false`）
 */
export async function getCoverColor(url?: string): Promise<ICoverColor> {
    if (!url || !bridge) {
        return FALLBACK;
    }

    const cached = colorCache.get(url);
    if (cached) {
        return cached;
    }

    try {
        const result = await bridge.extract(url);
        if (colorCache.size > 200) {
            colorCache.clear();
        }
        colorCache.set(url, result);
        return result;
    } catch {
        return FALLBACK;
    }
}

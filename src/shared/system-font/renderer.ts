/**
 * 系统字体列表 —— 渲染进程侧封装。
 */

/** 字体项（与主进程 ISystemFont 一致） */
export interface ISystemFont {
    /** 传给 CSS 的字体族名 */
    value: string;
    /** 给人看的名字 */
    label: string;
    /** 是否含中文字形 */
    cjk: boolean;
}

/** preload 暴露的桥 */
interface ISystemFontBridge {
    list: () => Promise<ISystemFont[]>;
}

const bridge = window["@shared/system-font" as any] as unknown as ISystemFontBridge;

/** 缓存 */
let cache: ISystemFont[] | null = null;

/**
 * 取系统已安装字体。
 *
 * @returns 字体列表；失败返回空数组
 */
export async function getSystemFonts(): Promise<ISystemFont[]> {
    if (cache) {
        return cache;
    }
    try {
        cache = await bridge.list();
        return cache;
    } catch {
        return [];
    }
}

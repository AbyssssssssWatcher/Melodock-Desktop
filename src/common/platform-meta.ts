/**
 * 平台标识 → 中文名
 *
 * 界面上不要再直接显示 `wy` / `tx` 这种代号，统一走这里。
 * 同时给出品牌主色，需要给标签上色时用。
 */

/** 一个平台的展示信息 */
export interface IPlatformMeta {
    /** 中文名 */
    name: string;
    /** 缩写（图标或窄标签里用） */
    short: string;
    /** 品牌主色 */
    color: string;
}

/** 平台表 */
const PLATFORM_META: Record<string, IPlatformMeta> = {
    wy: { name: "网易云", short: "网易", color: "#e60026" },
    tx: { name: "QQ音乐", short: "QQ", color: "#31c27c" },
    kg: { name: "酷狗", short: "酷狗", color: "#1a9bff" },
    kw: { name: "酷我", short: "酷我", color: "#ffcc00" },
    mg: { name: "咪咕", short: "咪咕", color: "#ff5a5f" },
    qishui: { name: "汽水", short: "汽水", color: "#fe2c55" },
    bodian: { name: "波点", short: "波点", color: "#04e3b4" },
    local: { name: "本地", short: "本地", color: "#8e8e93" },
    bilibili: { name: "哔哩哔哩", short: "B站", color: "#fb7299" },
    netease: { name: "网易云", short: "网易", color: "#e60026" },
};

/**
 * 拿平台展示信息。
 *
 * 不认识的平台退回原始 key，至少不会显示空白。
 *
 * @param platform 平台 key（如 wy / tx）
 * @returns 展示信息
 */
export function getPlatformMeta(platform?: string): IPlatformMeta {
    if (!platform) {
        return { name: "未知", short: "?", color: "#8e8e93" };
    }
    return (
        PLATFORM_META[platform.toLowerCase()] ?? {
            name: platform,
            short: platform,
            color: "#8e8e93",
        }
    );
}

/**
 * 拿平台中文名。
 *
 * @param platform 平台 key
 * @returns 中文名
 */
export function getPlatformName(platform?: string): string {
    return getPlatformMeta(platform).name;
}

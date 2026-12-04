/**
 * @file components/PlatformIcon/platformIconModel.ts
 * @description `PlatformIcon` 的**纯逻辑层**（无 SVG / 无样式依赖，可在 node 单测里直接 import）。
 *
 * ## 为什么要单独拆一个纯模块
 *
 * `PlatformIcon/index.tsx` 会 `import "./index.scss"`，`nativeLogos.ts` 顶层 `require(... *.svg)`
 * —— 这两件事在 node 的 `tsx --test` 环境里都跑不起来（scss 没有 loader、xml 会被当 JS 解析）。
 * 于是把「这个 platform 该渲染什么」的判定逻辑抽到这里：不引入任何资源，测试可以随便 import。
 *
 * ## 三层结果（{@link resolvePlatformIcon}）
 *
 * 1. `none`      —— 没传 platform，不渲染任何东西（调用方本来就该跳过）；
 * 2. `native`    —— 有**原生图标**：PNG（`nativePngLogos.ts` 七家，含咪咕）**或** SVG
 *                   （`nativeLogos.ts`，如 spotify），渲染真图标；
 * 3. `fallback`  —— **两种原生素材都没有**（B站 / 本地 / 插件音源 / 完全未知的 key），
 *                   退化成「汉字 / 首字」文字兜底，**绝不允许空白**（用户明确要求）。
 *
 * `native` / `fallback` 的 `short` / `label` 都保证非空；只有 `none` 允许空串。
 *
 * ## 单一真源（两张表，各管一种素材）
 *
 * - {@link NATIVE_PNG_PLATFORM_KEYS}：有哪些平台有**官方 PNG app icon**（7 家，含 mg）；
 *   由 `nativePngLogos.ts` 在模块初始化时对账，不一致直接抛错。
 * - {@link NATIVE_LOGO_PLATFORM_KEYS}：有哪些平台有**原生 SVG**（不含 mg —— 咪咕没有 SVG 素材）；
 *   由 `nativeLogos.ts` 对账。
 *
 * `native` = 两张表**任一**命中。两张表各自独立、绝不「拿别家的图顶替」，
 * 也绝不把一个平台的 key 塞进另一张表来凑数。
 */

/** 平台展示信息（**只用于取名字**，不参与图标绘制） */
export interface IPlatformStyle {
    /** 全名（如「网易云音乐」） */
    label: string;
    /** 短名（如「网易云」） */
    short: string;
}

/**
 * 各平台展示名。
 *
 * ⚠️ 与 `src/common/platform-meta.ts` 是**两份表**（那份给「文字 + 品牌色」用）。
 * 这里只回答「叫什么」，颜色 / 图标全部来自 `nativeLogos.ts`，所以不放 `color` / `glyph`。
 */
export const PLATFORM_STYLE: Record<string, IPlatformStyle> = {
    wy: { label: "网易云音乐", short: "网易云" },
    tx: { label: "QQ音乐", short: "QQ" },
    kg: { label: "酷狗音乐", short: "酷狗" },
    kw: { label: "酷我音乐", short: "酷我" },
    mg: { label: "咪咕音乐", short: "咪咕" },
    qishui: { label: "汽水音乐", short: "汽水" },
    bodian: { label: "波点音乐", short: "波点" },
    bilibili: { label: "哔哩哔哩", short: "B站" },
    local: { label: "本地音乐", short: "本地" },
};

/**
 * 有**官方 PNG app icon** 的平台 key（**唯一真源**）。
 *
 * 七家 = 账号平台三家（wy/tx/kg）+ 酷我 / **咪咕** / 汽水 / 波点。
 * **咪咕（mg）只有 PNG、没有 SVG** —— 它是本轮从「文字徽章」升级为真图标的唯一一家，
 * 所以只登记在这里，**不要**再塞进 {@link NATIVE_LOGO_PLATFORM_KEYS}。
 *
 * `nativePngLogos.ts` 会校验自己的 PNG 表与这里完全一致。
 */
export const NATIVE_PNG_PLATFORM_KEYS = [
    "wy",
    "tx",
    "kg",
    "kw",
    "mg",
    "qishui",
    "bodian",
] as const;

/** 有 PNG 原生图标的平台 key 的字面量类型 */
export type NativePngPlatform = (typeof NATIVE_PNG_PLATFORM_KEYS)[number];

/** 快速查表用的 Set（大小写统一小写） */
const NATIVE_PNG_PLATFORM_SET: ReadonlySet<string> = new Set(NATIVE_PNG_PLATFORM_KEYS);

/**
 * 有原生 SVG 图标的平台 key（**唯一真源**）。
 *
 * 顺序无关紧要；`nativeLogos.ts` 会校验自己的登记集合与这里完全一致。
 *
 * ⚠️ **不含 `mg`**：咪咕没有 SVG 素材（走 `NATIVE_PNG_PLATFORM_KEYS` 的 PNG）。
 * `spotify` 没有 PNG、只有 SVG，因此只在这张表里。
 */
export const NATIVE_LOGO_PLATFORM_KEYS = [
    "wy",
    "tx",
    "kg",
    "kw",
    "qishui",
    "spotify",
    "bodian",
] as const;

/** 有原生图标的平台 key 的字面量类型 */
export type NativeLogoPlatform = (typeof NATIVE_LOGO_PLATFORM_KEYS)[number];

/** 快速查表用的 Set（大小写统一小写） */
const NATIVE_LOGO_PLATFORM_SET: ReadonlySet<string> = new Set(NATIVE_LOGO_PLATFORM_KEYS);

/** 平台图标的三种渲染结果 */
export type PlatformIconKind = "none" | "native" | "fallback";

/** {@link resolvePlatformIcon} 的返回值 */
export interface IResolvedPlatformIcon {
    /** 渲染类型 */
    kind: PlatformIconKind;
    /** 原始 platform key（原样回显，便于测试断言「没被换成别家」） */
    platform: string;
    /** 展示全名（`fallback` / `native` 时非空） */
    label: string;
    /** 展示短名（`fallback` / `native` 时非空） */
    short: string;
    /** 是否有原生图标（等价于 `kind === "native"`） */
    hasNativeLogo: boolean;
}

/**
 * 该平台是否有原生 SVG 图标（大小写不敏感）。
 *
 * @param platform 平台 key
 * @returns 有原生 SVG 返回 `true`
 */
export function isNativeLogoPlatform(platform?: string): boolean {
    if (!platform) {
        return false;
    }
    return NATIVE_LOGO_PLATFORM_SET.has(platform.toLowerCase());
}

/**
 * 该平台是否有**原生 PNG app icon**（大小写不敏感）。
 *
 * 与 {@link isNativeLogoPlatform}（SVG）并列；`mg` 只命中这一个。
 *
 * @param platform 平台 key
 * @returns 有 PNG 返回 `true`
 */
export function isNativePngPlatform(platform?: string): boolean {
    if (!platform) {
        return false;
    }
    return NATIVE_PNG_PLATFORM_SET.has(platform.toLowerCase());
}

/**
 * 决定某个平台该渲染什么（**纯函数，无副作用**）。
 *
 * `native` = 有 PNG **或** SVG 任一素材（具体画哪张由 `index.tsx` 决定：PNG 优先）；
 * 因此咪咕（`mg`）从上一版的 `fallback` 升级为 `native`。
 *
 * @param platform 平台 key（大小写不敏感）
 * @returns 渲染判定；`none` 时全部字段为空串，其余情况 `label` / `short` 保证非空
 */
export function resolvePlatformIcon(platform?: string): IResolvedPlatformIcon {
    if (!platform) {
        return { kind: "none", platform: "", label: "", short: "", hasNativeLogo: false };
    }

    const key = platform.toLowerCase();
    const style = PLATFORM_STYLE[key];

    if (NATIVE_PNG_PLATFORM_SET.has(key) || NATIVE_LOGO_PLATFORM_SET.has(key)) {
        return {
            kind: "native",
            platform,
            /* 原生平台理论上都在 PLATFORM_STYLE 里；兜一手 raw key 防止「有图标没名字」 */
            label: style?.label ?? platform,
            short: style?.short ?? platform,
            hasNativeLogo: true,
        };
    }

    /*
     * 两张素材表都没命中：退化文字兜底。
     * - 已登记但无图标（bilibili / local）：用它的汉字短名；
     * - 完全未知的 key：取首字符，保证非空。
     * **绝不返回空串**，也绝不拿别家图标顶替。
     */
    const label = style?.label ?? platform;
    const short = style?.short ?? (platform.charAt(0) || platform);
    return { kind: "fallback", platform, label, short, hasNativeLogo: false };
}

/**
 * 取平台展示名（供非图标场景使用）。
 *
 * @param platform 平台 key
 * @param short 是否返回短名
 * @returns 展示名；平台未登记时原样返回 key（可能为空）
 */
export function getPlatformLabel(platform?: string, short = true): string {
    if (!platform) {
        return "";
    }
    const style = PLATFORM_STYLE[platform] ?? PLATFORM_STYLE[platform.toLowerCase()];
    if (!style) {
        return platform;
    }
    return short ? style.short : style.label;
}

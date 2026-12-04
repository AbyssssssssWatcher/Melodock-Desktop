/**
 * @file components/PlatformFilter/platformLogos.ts
 * @description 平台筛选器用到的图标顺序表 —— **资源本体在 `PlatformIcon/nativeLogos.ts`**。
 *
 * 这个文件只回答一个问题：筛选器要按什么顺序、铺哪几家平台。
 * 图标 / 底色 / 描边色一律从原生图标表里取，不再自己写色值 ——
 * 改造前这里存了第二份色值（`#EA3E3C` / `#F8C913` / `#3D8BFA`），
 * 和 `PlatformIcon` 里的自绘圆点色形成两套，同一个平台两处长得不一样。
 *
 * 目录里一共 8 个 SVG，这里铺**账号侧真正支持**的五家：wy / tx / kg / qishui / bodian
 * （汽水 / 波点只支持「我喜欢 + 我的歌单」两类，其余区自动隐藏）。
 * spotify / kuwo 留给别的页面（排行榜 / 歌单漫游 / 搜索用的是 `PlatformFilterBar`）。
 * **不要拿别的平台图标顶替缺失的平台**。
 */

import type { AccountCardPlatform } from "@renderer/core/home-feed/account-cards";
import {
    getNativePlatformLogo,
    type INativePlatformLogo,
} from "../PlatformIcon/nativeLogos";

/**
 * 筛选器里能出现的平台 key。
 *
 * 从 `AccountCardPlatform` 里去掉 `all`：`all` 不是平台（没有图标、没有底色），
 * UI 上也不再渲染「全部」这一项。
 */
export type AccountPlatformKey = Exclude<AccountCardPlatform, "all">;

/** 一个筛选器图标的完整描述（= 原生图标描述 + 收窄的 platform 字面量） */
export interface IPlatformLogo extends INativePlatformLogo {
    /** MD 平台 key（与 `ACCOUNT_CARD_PLATFORMS` 一致） */
    platform: AccountPlatformKey;
}

/**
 * 取某个账号平台的原生图标。
 *
 * @param platform 账号平台 key
 * @returns 图标描述
 * @throws 平台图标资源缺失时抛错 —— 这是打包/资源登记错误，必须在开发期炸出来，
 *         否则线上表现为「筛选器少一个图标」而没有任何提示。
 */
function accountLogo(platform: AccountPlatformKey): IPlatformLogo {
    const logo = getNativePlatformLogo(platform);
    if (!logo) {
        throw new Error(
            `[platformLogos] 缺少 ${platform} 的原生图标，请检查 PlatformIcon/nativeLogos.ts`,
        );
    }
    return { ...logo, platform };
}

/**
 * 筛选器渲染顺序 = 账号平台顺序（wy → tx → kg），与聚合器一致。
 *
 * 这里**不含「全部」**：平台筛选在 UI 上是一次只铺一家的互斥选择，
 * 没有「合并四家」的语义（LiziAir 也是这么做的）。
 */
export const ACCOUNT_PLATFORM_LOGOS: readonly IPlatformLogo[] = [
    accountLogo("wy"),
    accountLogo("tx"),
    accountLogo("kg"),
    /* 汽水：账号面只出「我喜欢 + 我的歌单」，图标用官方彩色字形（黑底） */
    accountLogo("qishui"),
    /* 波点：自绘近似图（用户已确认不阻塞，见 `PlatformIcon/nativeLogos.ts`） */
    accountLogo("bodian"),
];
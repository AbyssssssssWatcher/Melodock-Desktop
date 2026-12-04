/**
 * @file components/PlatformFilter/index.tsx
 * @description
 * **平台筛选器（账号语义）**：一排原生 app 图标，只铺账号侧支持的 wy / tx / kg。
 *
 * 两个调用方共用这一份（**不要复制第二份**）：
 * - 首页「猜你喜欢」上方 —— 选中后四区（猜你喜欢 / 收藏歌单 / 私藏专辑 / 电台）只看那一家；
 * - 「专辑」页（`/main/account-albums`）顶部 —— 选中后只显示该平台的收藏专辑。
 * 两处的选中值各存各的 localStorage key，互不影响（见 `ACCOUNT_PLATFORM_STORAGE_KEYS`）。
 *
 * 视觉与弹簧在 `./rail.tsx`（`PlatformFilterRail`）里实现，**四处平台筛选共用**；
 * 本文件只负责「账号登录态」这层语义：未登录的平台画灰态、点击直接开登录弹窗。
 * 不带账号语义的页面（排行榜 / 歌单漫游 / 搜索）请用 `components/PlatformFilterBar`。
 *
 * ## 交互（照抄 LiziAir `app.js:9441` / `app.css:6282`）
 *
 * - **没有「全部」**：平台筛选是一次只铺一家的互斥选择，没有「四家合并」的语义。
 *   默认选中第一个已登录平台（状态层负责落位，见 `core/home-feed/account-cards.ts`）。
 * - **所有平台都渲染**：未登录的加灰态（`opacity: .45`），点击直接打开登录弹窗，
 *   `title` 追加「未登录，点它去登录」—— 与 LiziAir 的 `.is-off` 一致。
 *   （一个都没登录时调用方不渲染本组件：那时四区本来就是登录引导，排一排全灰的砖没意义。）
 * - 指针靠近 → 图标按 `cos²` 曲线放大并上浮、邻居被挤开（`useDockMagnify`，真 rAF + 弹簧）。
 * - 选中态 = `0 0 0 2px var(--i-ink)` 外环（环色 = 该平台的 ink 色）+ 一层 `.16` 柔光。
 * - tooltip = 原生 `title`（LiziAir 也不自绘，别为这个引浮层）。
 * - 整条在父级里**水平居中**（首页要求；`.platform-filter` 的 `margin: … auto` 负责）。
 */

import { useMemo } from "react";

import type { AccountCardPlatform } from "@renderer/core/home-feed/account-cards";
import { showModal } from "../Modal";
import { ACCOUNT_PLATFORM_LOGOS, type AccountPlatformKey } from "./platformLogos";
import { PlatformFilterRail } from "./rail";

/** 筛选器属性 */
export interface IPlatformFilterProps {
    /**
     * 当前选中的筛选平台。
     *
     * 正常情况下一定是具体平台；只在「还没问到登录态」或「一个平台都没登录」时是
     * `all`（状态层的中间态），此时按第一个已登录平台画选中环，见 `activePlatform`。
     */
    value: AccountCardPlatform;
    /** 已登录平台（只用来区分灰态 / 正常态，未登录的平台也会渲染） */
    platforms: AccountCardPlatform[];
    /** 切换筛选（只会收到已登录的平台） */
    onChange: (platform: AccountCardPlatform) => void;
    /** 外层附加类名（调用方控制外边距） */
    className?: string;
}

/**
 * 平台筛选器（账号语义）。
 *
 * @param props 组件属性
 * @returns 筛选器
 */
export default function PlatformFilter(props: IPlatformFilterProps) {
    const { value, platforms, onChange, className } = props;

    /** 已登录平台集合（数组 → Set：每个图标都要查一次） */
    const loggedIn = useMemo(() => new Set(platforms), [platforms]);

    /**
     * 画选中环用的平台。
     *
     * `value === "all"` 是状态层的中间态（旧 localStorage 存的是「全部」）。这里先按第一个
     * 已登录平台画，等状态层在同一批渲染里落位后就是同一个值 —— 用户**不会**看到
     * 「一排图标没有一个亮的」。
     */
    const activePlatform = value === "all" ? platforms[0] : value;

    return (
        <PlatformFilterRail
            className={className}
            ariaLabel="按平台筛选"
            logos={ACCOUNT_PLATFORM_LOGOS}
            isSelected={(platform) =>
                loggedIn.has(platform as AccountCardPlatform) && platform === activePlatform
            }
            isDisabled={(platform) => !loggedIn.has(platform as AccountCardPlatform)}
            disabledHint="未登录，点它去登录"
            onSelect={(platform) => {
                /* rail 只会用 `ACCOUNT_PLATFORM_LOGOS` 里的 key 回调，这里收窄是安全的 */
                onChange(platform as AccountCardPlatform);
            }}
            onDisabledClick={(platform) => {
                showModal("PlatformAuth", {
                    /* rail 只会用 `ACCOUNT_PLATFORM_LOGOS` 里的 key 回调（wy / tx / kg） */
                    initialPlatform: platform as AccountPlatformKey,
                });
            }}
        />
    );
}